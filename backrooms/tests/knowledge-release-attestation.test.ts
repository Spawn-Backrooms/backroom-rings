import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  attestKnowledgeReleaseSelection, verifyAttestedKnowledgeRelease, KNOWLEDGE_RELEASE_DUAL_PROFILE,
  decodeCanonicalKnowledgeReleaseSelection, encodeKnowledgeReleaseSelection,
  type KnowledgeReleaseKeyBinding, type KnowledgeReleaseVerifier,
} from '../client/index.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/knowledge-release-dual-v1.json', import.meta.url), 'utf8'));
const release = decodeCanonicalKnowledgeReleaseSelection(fixture.canonicalRelease);
const binding = {
  issuerId: 'example-issuer', installationId: null, keyEpoch: 1,
  ed25519KeyId: 'room-ed-1', mlDsa65KeyId: 'room-pq-1',
};
const expected = {
  releaseId: 'example-release-1', source: { ownerId: 'example-issuer', projectId: 'example-origin', roomId: 'a'.repeat(64) },
  recipient: { ownerId: 'example-recipient', projectId: 'example-destination', audienceId: 'example-audience' },
  purpose: 'evaluate' as const,
  manifestSha256: 'de068f125e7cfcd9e98b18149c45dd91de8dc3e424548eb5918f42f7f08320fc',
};
const bytes = (s: string) => Buffer.from(s, 'base64');
const attested = { canonicalRelease: fixture.canonicalRelease, evidence: {
  profile: fixture.profile, binding: fixture.binding, ed25519: bytes(fixture.ed25519), mlDsa65: bytes(fixture.mlDsa65),
} };
const trusted = { binding, source: expected.source, ed25519PublicKey: bytes(fixture.ed25519PublicKey), mlDsa65PublicKey: bytes(fixture.mlDsa65PublicKey) };

// An independent profile reader for the portable vector. Its ML-DSA signature came from the
// pq-crystals C reference, and Ed25519 from the OpenSSL CLI. Production uses the shared Core verifier.
function profileBytes(payload: Uint8Array, b: KnowledgeReleaseKeyBinding) {
  const fields = [KNOWLEDGE_RELEASE_DUAL_PROFILE, b.issuerId, b.installationId, b.keyEpoch, b.ed25519KeyId, b.mlDsa65KeyId];
  return Buffer.concat([Buffer.from(JSON.stringify(fields)), Buffer.from([0]), payload]);
}
const referenceVerify: KnowledgeReleaseVerifier = ({ payload, evidence, trustedBinding }) => {
  if (evidence.profile !== KNOWLEDGE_RELEASE_DUAL_PROFILE ||
      !Buffer.from(profileBytes(payload, evidence.binding)).equals(profileBytes(payload, trustedBinding.binding))) {
    return { ok: false, reason: 'binding' };
  }
  const message = profileBytes(payload, trustedBinding.binding);
  const spki = (key: Uint8Array) => createPublicKey({ key: Buffer.from(key), format: 'der', type: 'spki' });
  return verify(null, message, spki(trustedBinding.ed25519PublicKey), evidence.ed25519) &&
    verify(null, message, spki(trustedBinding.mlDsa65PublicKey), evidence.mlDsa65)
    ? { ok: true } : { ok: false, reason: 'signature' };
};

test('receiving scope and canonical selection are checked before using the verifier', async () => {
  const never = (): never => assert.fail('unexpected verifier call');
  for (const wrong of [
    { ...expected, releaseId: 'another-release' }, { ...expected, purpose: 'derive' as const },
    { ...expected, source: { ...expected.source, roomId: 'b'.repeat(64) } },
    { ...expected, recipient: { ...expected.recipient, projectId: 'other-project' } },
  ]) await assert.rejects(verifyAttestedKnowledgeRelease(attested, wrong, trusted, never), /release_scope_mismatch/);
  await assert.rejects(verifyAttestedKnowledgeRelease(attested, expected,
    { ...trusted, source: { ...trusted.source, roomId: 'b'.repeat(64) } }, never), /release_untrusted_source/);
  await assert.rejects(verifyAttestedKnowledgeRelease({ ...attested, canonicalRelease: ' '+attested.canonicalRelease },
    expected, trusted, never), /knowledge_noncanonical_encoding/);
  for (const bad of [{ profile: 'classical-only' }, { ed25519: new Uint8Array() }, { mlDsa65: new Uint8Array() }]) {
    await assert.rejects(verifyAttestedKnowledgeRelease({ ...attested, evidence: { ...attested.evidence, ...bad } },
      expected, trusted, never), /release_invalid_signature_profile/);
  }
});

test('the independently generated release fixture verifies, while changed epoch, target or signature refuses', async () => {
  assert.deepEqual(await verifyAttestedKnowledgeRelease(attested, expected, trusted, referenceVerify), release);
  const target = { ...expected.recipient, audienceId: 'other-audience' };
  const changed = encodeKnowledgeReleaseSelection({ ...release, recipient: target });
  await assert.rejects(verifyAttestedKnowledgeRelease({
    ...attested, canonicalRelease: changed,
  }, { ...expected, recipient: target, manifestSha256: createHash('sha256').update(changed).digest('hex') }, trusted, referenceVerify), /release_dual_signature_invalid/);
  await assert.rejects(verifyAttestedKnowledgeRelease(attested, expected,
    { ...trusted, binding: { ...binding, keyEpoch: 2 } }, referenceVerify), /release_dual_signature_invalid/);
  for (const field of ['ed25519', 'mlDsa65'] as const) {
    const invalid = Uint8Array.from(attested.evidence[field]);
    invalid[0] = invalid[0]! ^ 1;
    await assert.rejects(verifyAttestedKnowledgeRelease({ ...attested, evidence: { ...attested.evidence, [field]: invalid } },
      expected, trusted, referenceVerify), /release_dual_signature_invalid/);
  }
});

test('sender uses its two enrolled keys over identical bytes and receiver verifies the result', async () => {
  const ed = generateKeyPairSync('ed25519');
  const pq = generateKeyPairSync('ml-dsa-65');
  const current = { binding, source: expected.source,
    ed25519PublicKey: ed.publicKey.export({ type: 'spki', format: 'der' }),
    mlDsa65PublicKey: pq.publicKey.export({ type: 'spki', format: 'der' }),
  };
  const source = structuredClone(release);
  const pending = attestKnowledgeReleaseSelection(source, binding, {
    dualReleaseSigningBytes: profileBytes,
    signEd25519: (input, keyId) => {
      assert.equal(keyId, binding.ed25519KeyId);
      const sig = sign(null, input, ed.privateKey);
      input.fill(0);
      return sig;
    },
    signMlDsa65: (input, keyId) => {
      assert.equal(keyId, binding.mlDsa65KeyId);
      return sign(null, input, pq.privateKey);
    },
  });
  source.recipient.projectId = 'changed-after-signing';
  const original = await pending;
  assert.equal(original.canonicalRelease, fixture.canonicalRelease);
  assert.deepEqual(await verifyAttestedKnowledgeRelease(original, expected, current, referenceVerify), release);
  await assert.rejects(verifyAttestedKnowledgeRelease(original, expected, trusted, referenceVerify), /release_dual_signature_invalid/);
});

test('two validly signed releases for the same scope cannot replace the authorized selection', async () => {
  const ed = generateKeyPairSync('ed25519');
  const pq = generateKeyPairSync('ml-dsa-65');
  const signer = {
    dualReleaseSigningBytes: profileBytes,
    signEd25519: (input: Uint8Array) => sign(null, input, ed.privateKey),
    signMlDsa65: (input: Uint8Array) => sign(null, input, pq.privateKey),
  };
  const keys = { ...trusted, ed25519PublicKey: ed.publicKey.export({ type: 'spki', format: 'der' }),
    mlDsa65PublicKey: pq.publicKey.export({ type: 'spki', format: 'der' }) };
  const original = await attestKnowledgeReleaseSelection(release, binding, signer);
  const revised = await attestKnowledgeReleaseSelection({
    ...release, selection: release.selection.map(s => ({ ...s, selectionId: 'example-selection-2' })),
  }, binding, signer);
  assert.deepEqual(await verifyAttestedKnowledgeRelease(original, expected, keys, referenceVerify), release);
  await assert.rejects(verifyAttestedKnowledgeRelease(revised, expected, keys, referenceVerify), /release_manifest_mismatch/);
  const newPin = createHash('sha256').update(revised.canonicalRelease).digest('hex');
  const result = await verifyAttestedKnowledgeRelease(revised, { ...expected, manifestSha256: newPin }, keys, referenceVerify);
  assert.equal(result.selection[0]!.selectionId, 'example-selection-2');
});
