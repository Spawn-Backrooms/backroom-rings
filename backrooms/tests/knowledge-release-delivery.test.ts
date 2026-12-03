import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Decrypter, Encrypter, generateHybridIdentity, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { openKnowledgeDelivery, sealKnowledgeDelivery } from '../client/knowledge-release-delivery.js';
import { authenticateFixtureCiphertext, sha256, workflowDeliveryFixture } from './fixtures/knowledge-delivery.js';

const vector = Buffer.from(await readFile(new URL('./fixtures/cctv-age-hybrid.b64', import.meta.url), 'utf8'), 'base64');
assert.equal(sha256(vector), '59127c69fd24f64b3173ec9ffaf9c33614e7f0a6ae84fb1eff551cde8e0022fa');
const marker = vector.indexOf('\n\n');
const hints = vector.subarray(0, marker).toString();
const publicIdentity = /^identity: (.+)$/m.exec(hints)![1]!;
const vectorPayload = /^payload: (.+)$/m.exec(hints)![1]!;
const vectorFile = vector.subarray(marker + 2);

test('typage opens the upstream CCTV public native hybrid vector', async () => {
  const decrypter = new Decrypter();
  decrypter.addIdentity(publicIdentity);
  assert.equal(sha256(await decrypter.decrypt(vectorFile)), vectorPayload);
});

test('only the authenticated selected bytes, current enrolled destination and release window are accepted', async () => {
  const f = await workflowDeliveryFixture();
  const packet = await sealKnowledgeDelivery(f);
  const opened = await openKnowledgeDelivery({ ...f, packet });
  assert.deepEqual(opened.objects[0]!.bytes, f.objects[0]!.bytes);
  assert.deepEqual(opened.attested, f.attested);
  const visible = JSON.stringify(packet);
  for (const privateField of [f.scope.recipientKey, f.scope.manifestSha256, f.scope.releaseId, f.objects[0]!.selectionId, 'resize']) {
    assert.ok(!visible.includes(privateField));
  }
  const other = await generateHybridIdentity();
  await assert.rejects(openKnowledgeDelivery({ ...f, packet, identity: other }), /recipient_mismatch/);
  for (const overrides of [{ recipientKey: await identityToRecipient(other) }, { operationId: 'other' },
    { recipientEpoch: '2' }, { predecessorOperationId: 'previous' }, { grantId: 'other-grant' }, { manifestSha256: 'f'.repeat(64) }]) {
    await assert.rejects(openKnowledgeDelivery({ ...f, packet, scope: { ...f.scope, ...overrides } }), /unauthenticated_record/);
  }
  await assert.rejects(openKnowledgeDelivery({ ...f, packet, now: opened.release.expiresAt }), /outside_window/);
  for (const key of [await identityToRecipient(await generateX25519Identity()), 'age1pq1broken']) {
    await assert.rejects(sealKnowledgeDelivery({ ...f, scope: { ...f.scope, recipientKey: key } }), /invalid_hybrid_recipient/);
  }
  await assert.rejects(sealKnowledgeDelivery({ ...f, objects: [] }), /selection_mismatch/);
  await assert.rejects(sealKnowledgeDelivery({ ...f, objects: [...f.objects, ...f.objects] }), /selection_mismatch/);
  const item = f.objects[0]!;
  await assert.rejects(sealKnowledgeDelivery({ ...f, objects: [{ ...item, bytes: Uint8Array.of(0) }] }), /object_bytes_mismatch/);
});

test('re-encryption gets a fresh authenticated record and cannot replace the retained delivery', async () => {
  const f = await workflowDeliveryFixture();
  const first = await sealKnowledgeDelivery(f);
  const identity = await generateHybridIdentity();
  const scope = { ...f.scope, recipientKey: await identityToRecipient(identity), operationId: 'synthetic-delivery-02',
    predecessorOperationId: f.scope.operationId, recipientEpoch: '2' };
  const next = await sealKnowledgeDelivery({ ...f, scope });
  assert.notEqual(next.ciphertext, first.ciphertext);
  const opened = await openKnowledgeDelivery({ ...f, scope, packet: next, identity });
  assert.deepEqual(opened.attested, f.attested);
  await assert.rejects(openKnowledgeDelivery({ ...f, scope, packet: next }), /recipient_mismatch/);
  await assert.rejects(openKnowledgeDelivery({ ...f, packet: { ...first, ciphertext: next.ciphertext } }), /unauthenticated_record/);
  const edited = Buffer.from(first.ciphertext, 'base64');
  edited[edited.length - 1] = edited[edited.length - 1]! ^ 1;
  await assert.rejects(openKnowledgeDelivery({ ...f, packet: { ...first, ciphertext: edited.toString('base64') } }), /unauthenticated_record/);
  // A well-signed ciphertext carrying an extra recipient is outside the single-recipient policy.
  const multi = new Encrypter();
  multi.addRecipient(f.scope.recipientKey);
  multi.addRecipient(scope.recipientKey);
  const bad = await authenticateFixtureCiphertext(f.scope, await multi.encrypt('irrelevant'), f.signer);
  await assert.rejects(openKnowledgeDelivery({ ...f, packet: bad }), /invalid_recipient_stanzas/);
});

test('Go age v1.4.0 opens CCTV and a Rings delivery; Rings opens the Go-produced authenticated delivery', {
  skip: !process.env.BACKROOM_AGE_EXECUTABLE && 'set BACKROOM_AGE_EXECUTABLE to the Go age v1.4.0 binary',
}, async t => {
  const age = process.env.BACKROOM_AGE_EXECUTABLE!;
  assert.equal(execFileSync(age, ['--version'], { encoding: 'utf8' }).trim(), 'v1.4.0');
  const dir = await mkdtemp(join(tmpdir(), 'rings-age-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const idPath = join(dir, 'synthetic.identity');
  await writeFile(idPath, publicIdentity + '\n', { mode: 0o600 });
  assert.equal(sha256(execFileSync(age, ['-d', '-i', idPath], { input: vectorFile })), vectorPayload);
  const f = await workflowDeliveryFixture();
  await writeFile(idPath, f.identity + '\n');
  const original = await sealKnowledgeDelivery(f);
  const bundle = execFileSync(age, ['--decrypt', '--identity', idPath], { input: Buffer.from(original.ciphertext, 'base64') });
  const content = JSON.parse(bundle.toString());
  assert.equal(content.canonicalRelease, f.attested.canonicalRelease);
  assert.deepEqual(Buffer.from(content.objects[0].bytes, 'base64'), Buffer.from(f.objects[0]!.bytes));
  const ciphertext = execFileSync(age, ['--encrypt', '--recipient', f.scope.recipientKey], { input: bundle });
  const scope = { ...f.scope, operationId: 'go-delivery', predecessorOperationId: f.scope.operationId };
  const independent = await authenticateFixtureCiphertext(scope, ciphertext, f.signer);
  const opened = await openKnowledgeDelivery({ ...f, scope, packet: independent });
  assert.deepEqual(opened.objects[0]!.bytes, f.objects[0]!.bytes);
  assert.equal(opened.ciphertextSha256, sha256(ciphertext));
});
