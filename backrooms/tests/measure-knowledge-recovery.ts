/** Measure fresh reference-host startup plus recovery of a previously accepted selected object. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReferenceHost } from '../reference-host/host.js';
import type { KnowledgeDeliveryRequest } from '../reference-host/knowledge-delivery.js';
import type { SourceScopedKnowledgeReleaseKeys } from '../client/knowledge-release-attestation.js';
import { KNOWLEDGE_EPOCH_POLICY_VERSION } from '../experiments/knowledge-epoch-policy.js';
import { workflowDeliveryFixture, verifyFixtureSignatures, sha256 } from './fixtures/knowledge-delivery.js';

interface Recovery {
  request: KnowledgeDeliveryRequest;
  now: string;
  identity: string;
  ed: string;
  ml: string;
  binding: SourceScopedKnowledgeReleaseKeys['binding'];
}
const transport = {
  request: async (): Promise<never> => {
    throw Error('unexpected chain operation');
  },
};

if (process.argv[2] === '--read') {
  const start = performance.now();
  const host = await ReferenceHost.open({ directory: process.argv[3]!, transport });
  try {
    const data = (await host.records.read<Recovery>('custody/benchmark'))!.value;
    const trustedKeys = {
      source: data.request.scope.source,
      binding: data.binding,
      ed25519PublicKey: Buffer.from(data.ed, 'base64'),
      mlDsa65PublicKey: Buffer.from(data.ml, 'base64'),
    };
    const [object] = await host
      .knowledgeDeliveries(() => data.now)
      .use(data.request, { identity: data.identity, trustedKeys, verifyDualRelease: verifyFixtureSignatures });
    console.log(JSON.stringify({ bytes: object!.bytes.length, ms: performance.now() - start }));
  } finally {
    await host.close();
  }
} else {
  const filler = Number(process.argv[2] ?? '0');
  if (!Number.isSafeInteger(filler) || filler < 0 || filler > 2 * 1024 * 1024) throw Error('invalid benchmark size');
  const f = await workflowDeliveryFixture(filler),
    scope = f.scope;
  const directory = await mkdtemp(join(tmpdir(), 'rings-recovery-'));
  try {
    const host = await ReferenceHost.open({ directory, transport });
    try {
      const use = {
        version: KNOWLEDGE_EPOCH_POLICY_VERSION,
        ownerId: scope.recipient.ownerId,
        projectId: scope.recipient.projectId,
        roomId: 'b'.repeat(64),
        actorId: 'reader',
        installationId: 'local-app',
        grantId: 'receiver-grant',
        audienceId: scope.recipient.audienceId,
        selectionId: f.objects[0]!.selectionId,
        releaseDigest: scope.manifestSha256,
        recordDigest: sha256(f.objects[0]!.bytes),
        purpose: scope.purpose,
        operation: 'read',
        grantEpoch: '3',
        policyEpoch: '5',
        keyEpoch: '8',
        recordEpoch: '8',
      } as const;
      const request = { scope, uses: [use] };
      const journal = host.knowledgeDeliveries(() => f.now);
      await journal.setAuthority(
        {
          scope,
          observations: [
            {
              use,
              state: 'current',
              membership: 'active',
              correction: 'current',
              expiresAt: '18446744073709551615',
              historyReadEpochs: [],
            },
          ],
        },
        null,
      );
      const packet = await journal.prepare(request, f);
      await journal.receive(request, packet, f);
      const recovery: Recovery = {
        request,
        now: f.now,
        identity: f.identity,
        binding: f.trustedKeys.binding,
        ed: Buffer.from(f.trustedKeys.ed25519PublicKey).toString('base64'),
        ml: Buffer.from(f.trustedKeys.mlDsa65PublicKey).toString('base64'),
      };
      await host.records.create('custody/benchmark', recovery);
    } finally {
      await host.close();
    }
    const ms: number[] = [];
    for (let i = 0; i < 5; i++) {
      const output = execFileSync(
        process.execPath,
        ['--import', 'tsx', fileURLToPath(import.meta.url), '--read', directory],
        { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } },
      );
      const row = JSON.parse(output.trim().split('\n').at(-1)!) as { bytes: number; ms: number };
      assert.equal(row.bytes, f.objects[0]!.bytes.length);
      ms.push(row.ms);
    }
    console.log(
      JSON.stringify({ selectedBytes: f.objects[0]!.bytes.length, ms, medianMs: [...ms].sort((a, b) => a - b)[2] }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
