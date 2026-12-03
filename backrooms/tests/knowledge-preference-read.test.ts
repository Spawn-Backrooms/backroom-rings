import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EncryptedSqliteRecords, KnowledgeDeliveryJournal } from '../reference-host/index.js';
import { preferenceCorrection, preferenceDeliveryFixture } from './fixtures/preference-delivery.js';
import { sha256 } from './fixtures/knowledge-delivery.js';

type PreferenceFixture = Awaited<ReturnType<typeof preferenceDeliveryFixture>>;
async function pair(t: { after(fn: () => Promise<void>): void }, now: () => string) {
  const path = await mkdtemp(join(tmpdir(), 'rings-preference-'));
  const source = await EncryptedSqliteRecords.open(
    join(path, 'source.db'),
    crypto.getRandomValues(new Uint8Array(32)),
    'source',
  );
  const receiver = await EncryptedSqliteRecords.open(
    join(path, 'recipient.db'),
    crypto.getRandomValues(new Uint8Array(32)),
    'recipient',
  );
  t.after(async () => {
    source.close();
    receiver.close();
    await rm(path, { recursive: true, force: true });
  });
  return {
    source: new KnowledgeDeliveryJournal(source, now),
    receiver: new KnowledgeDeliveryJournal(receiver, now),
  };
}
async function transfer(hosts: Awaited<ReturnType<typeof pair>>, f: PreferenceFixture) {
  await hosts.source.setAuthority(f.authority, null);
  const packet = await hosts.source.prepare(f.request, f);
  await hosts.receiver.setAuthority(f.authority, null);
  await hosts.receiver.receive(f.request, packet, f);
}

test('a retained preference requires explicit retrieve and returns only its exact text and typed source pins', async (t) => {
  const text = '\uFEFF  Prefer a written handoff.\r\n  \n';
  const f = await preferenceDeliveryFixture({ text });
  let clock = f.now;
  const hosts = await pair(t, () => clock);
  await transfer(hosts, f);
  const result = await hosts.receiver.readPreference(f.request, f.selectionId, f);
  assert.deepEqual(result, {
    source: f.release.source,
    recipient: f.release.recipient,
    operationId: f.scope.operationId,
    releaseId: f.release.releaseId,
    selectionId: f.selectionId,
    purpose: 'retrieve',
    mediaType: 'text/plain',
    manifestSha256: sha256(f.attested.canonicalRelease),
    revisionBindingDigest: f.revisionRef.binding.digest,
    objectSha256: sha256(Buffer.from(text)),
    text,
  });
  await assert.rejects(hosts.receiver.readPreference(f.request, 'not-selected', f), /denied/);
  await assert.rejects(
    hosts.receiver.readPreference(
      { ...f.request, scope: { ...f.scope, recipient: { ...f.scope.recipient, projectId: 'other' } } },
      f.selectionId,
      f,
    ),
    /denied/,
  );
  clock = f.release.expiresAt;
  await assert.rejects(hosts.receiver.readPreference(f.request, f.selectionId, f), /denied/);
});

test('an identical authenticated observation, an evaluation-only preference and structured content refuse', async (t) => {
  const hosts = await pair(t, () => String(Date.now()));
  for (const [i, change] of [
    { kind: 'observation' as const },
    { purpose: 'evaluate' as const },
    { mediaType: 'application/json' as const },
    { mediaType: 'application/octet-stream' as const },
  ].entries()) {
    const f = await preferenceDeliveryFixture({ ...change, operationId: 'candidate-' + i });
    await transfer(hosts, f);
    assert.equal((await hosts.receiver.use(f.request, f))[0]!.sha256, sha256(f.objects[0]!.bytes));
    await assert.rejects(
      hosts.receiver.readPreference(f.request, f.selectionId, f),
      /preference_refused|authority_denied/,
    );
  }
  const incompatible = await preferenceDeliveryFixture({
    rightsPurposes: ['evaluate'],
    operationId: 'incompatible',
  });
  await hosts.source.setAuthority(incompatible.authority, null);
  await assert.rejects(hosts.source.prepare(incompatible.request, incompatible), /declared_rights_refused/);
});

test('correction quarantines the original and a separately granted successor returns new bytes and provenance', async (t) => {
  const first = await preferenceDeliveryFixture();
  const next = await preferenceDeliveryFixture({
    text: 'Prefer a written, numbered handoff.\n',
    custody: first,
    operationId: 'retrieve-preference-2',
    previousRevision: first.revisionRef,
  });
  const hosts = await pair(t, () => String(Date.now()));
  await transfer(hosts, first);
  const old = await hosts.receiver.readPreference(first.request, first.selectionId, first);
  const c = await preferenceCorrection(first, next);
  await hosts.receiver.correct(
    c.manifestSha256,
    c.expectedVersion,
    c.release,
    c.notice,
    c.opening,
    c.authorizedDecision,
  );
  await assert.rejects(hosts.receiver.readPreference(first.request, first.selectionId, first), /authority_denied/);
  await assert.rejects(hosts.receiver.readPreference(next.request, next.selectionId, next), /authority_denied/);
  await transfer(hosts, next);
  const updated = await hosts.receiver.readPreference(next.request, next.selectionId, {
    ...next,
    expectedKnowledgePredecessor: { selectionId: next.selectionId, previousRevision: first.revisionRef },
  });
  assert.equal(updated.text, next.text);
  assert.notEqual(updated.objectSha256, old.objectSha256);
  assert.notEqual(updated.revisionBindingDigest, old.revisionBindingDigest);
  assert.notEqual(updated.manifestSha256, old.manifestSha256);
});

test('revocation during signature verification refuses an otherwise valid projection', async (t) => {
  const f = await preferenceDeliveryFixture();
  const hosts = await pair(t, () => f.now);
  await transfer(hosts, f);
  let changed = false;
  await assert.rejects(
    hosts.receiver.readPreference(f.request, f.selectionId, {
      ...f,
      verifyDualRelease: async (args) => {
        if (!changed) {
          changed = true;
          await hosts.receiver.setAuthority(
            { ...f.authority, observations: f.authority.observations.map((o) => ({ ...o, state: 'revoked' })) },
            0,
          );
        }
        return f.verifyDualRelease(args);
      },
    }),
    /authority_denied/,
  );
});

test('the authenticated record expiry and retention deadline each fence the final preference read', async (t) => {
  for (const field of ['rightsExpiresAt', 'retainUntil'] as const) {
    const deadline = String(Date.now() + 60000);
    const f = await preferenceDeliveryFixture({ [field]: deadline });
    let now = f.now;
    const hosts = await pair(t, () => now);
    await transfer(hosts, f);
    assert.equal((await hosts.receiver.readPreference(f.request, f.selectionId, f)).text, f.text);
    await assert.rejects(hosts.receiver.readPreference(f.request, f.selectionId, {
      ...f,
      verifyDualRelease: async args => {
        const verified = await f.verifyDualRelease(args);
        now = deadline;
        return verified;
      },
    }), /authority_denied/);
    assert.ok(BigInt(now) < BigInt(f.release.expiresAt));
  }
});
