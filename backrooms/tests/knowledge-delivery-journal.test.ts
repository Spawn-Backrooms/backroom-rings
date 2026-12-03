import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EncryptedSqliteRecords } from '../reference-host/records.js';
import {
  KnowledgeDeliveryJournal,
  type DeliveryAuthority,
  type KnowledgeDeliveryRequest,
} from '../reference-host/knowledge-delivery.js';
import { KNOWLEDGE_EPOCH_POLICY_VERSION } from '../experiments/knowledge-epoch-policy.js';
import { sealKnowledgeDelivery } from '../client/knowledge-release-delivery.js';
import { sha256, workflowDeliveryFixture } from './fixtures/knowledge-delivery.js';

test('independent store connections retain exactly one original, reject conflicts and fence withdrawal', async () => {
  const f = await workflowDeliveryFixture();
  const directory = await mkdtemp(join(tmpdir(), 'delivery-journal-'));
  const path = join(directory, 'host.sqlite'),
    key = crypto.getRandomValues(new Uint8Array(32));
  const one = await EncryptedSqliteRecords.open(path, key, 'receiver');
  const two = await EncryptedSqliteRecords.open(path, key, 'receiver');
  const a = new KnowledgeDeliveryJournal(one, () => f.now),
    b = new KnowledgeDeliveryJournal(two, () => f.now);
  const { scope } = f;
  const request: KnowledgeDeliveryRequest = {
    scope,
    uses: [
      {
        version: KNOWLEDGE_EPOCH_POLICY_VERSION,
        ownerId: scope.recipient.ownerId,
        projectId: scope.recipient.projectId,
        roomId: 'b'.repeat(64),
        actorId: 'receiver',
        installationId: 'receiver-install',
        grantId: 'local-grant',
        audienceId: scope.recipient.audienceId,
        selectionId: f.objects[0]!.selectionId,
        releaseDigest: scope.manifestSha256,
        recordDigest: sha256(f.objects[0]!.bytes),
        purpose: scope.purpose,
        operation: 'read',
        grantEpoch: '3',
        policyEpoch: '5',
        keyEpoch: '9',
        recordEpoch: '7',
      },
    ],
  };
  const policy: DeliveryAuthority = {
    scope,
    observations: request.uses.map((use) => ({
      use,
      state: 'current',
      membership: 'active',
      correction: 'current',
      expiresAt: '18446744073709551615',
      historyReadEpochs: ['7'],
    })),
  };
  try {
    await a.setAuthority(policy, null);
    const [first, retry] = await Promise.all([a.prepare(request, f), b.prepare(request, f)]);
    assert.deepEqual(first, retry);
    const alternative = await sealKnowledgeDelivery(f);
    assert.notEqual(first.ciphertext, alternative.ciphertext);
    const contenders = await Promise.allSettled([a.receive(request, first, f), b.receive(request, alternative, f)]);
    assert.equal(contenders.filter((x) => x.status === 'fulfilled').length, 1);
    const conflict = contenders.find((x) => x.status === 'rejected');
    assert.match(String(conflict?.reason), /delivery_operation_conflict/);
    const original = await a.receipt('recipient', scope.operationId);
    assert.ok(original);
    for (const change of [
      { roomId: scope.source.roomId },
      { grantId: scope.grantId },
      { recordDigest: 'c'.repeat(64) },
    ]) {
      await assert.rejects(
        b.use({ scope, uses: [{ ...request.uses[0]!, ...change }] }, f),
        /delivery_authority_denied/,
      );
    }
    await assert.rejects(
      b.use({ ...request, scope: { ...scope, grantId: 'wrong-source-grant' } }, f),
      /delivery_authority_denied/,
    );
    const restored = await b.use(request, f);
    assert.deepEqual(restored[0]!.bytes, f.objects[0]!.bytes);
    const gate = { ...policy, observations: [{ ...policy.observations[0]!, state: 'revoked' as const }] };
    let updated = false;
    await assert.rejects(
      a.use(request, {
        ...f,
        verifyDualRelease: async (args) => {
          if (!updated) {
            updated = true;
            await b.setAuthority(gate, 0);
          }
          return f.verifyDualRelease(args);
        },
      }),
      /delivery_authority_denied/,
    );
    assert.deepEqual(await b.receipt('recipient', scope.operationId), original);
    await b.setAuthority({ ...policy, observations: [{ ...policy.observations[0]!, state: 'unknown' }] }, 1);
    await assert.rejects(b.setAuthority(policy, 2), /delivery_authority_denied/);
    const fresh = { ...policy.observations[0]!, use: { ...request.uses[0]!, grantEpoch: '4' }, historyReadEpochs: [] };
    await b.setAuthority({ scope, observations: [fresh] }, 2);
    await assert.rejects(a.use({ scope, uses: [fresh.use] }, f), /delivery_authority_denied/);
    await assert.rejects(a.setAuthority(policy, 0), /delivery_authority_changed/);
  } finally {
    one.close();
    two.close();
    await rm(directory, { recursive: true, force: true });
  }
});
