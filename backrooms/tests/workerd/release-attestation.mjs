import source from 'fixture';
import { verifyAttestedKnowledgeRelease } from 'release/knowledge-release-attestation.js';

// The published synthetic keys are trusted inputs to this compatibility test.
const fixture = JSON.parse(source);
const profile = 'spawn.knowledge-release.ed25519-ml-dsa-65.v1';
const text = new TextEncoder();
const decode = (encoded) => Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));

function message(release, binding) {
  const header = JSON.stringify([profile, binding.issuerId, binding.installationId,
    binding.keyEpoch, binding.ed25519KeyId, binding.mlDsa65KeyId]);
  return text.encode(header + '\0backrooms.knowledge.release-selection.signature.v1\n' + release);
}

function check(result, label) {
  if (!result) throw new Error(label);
}

export default {
  async test() {
    const keys = await Promise.all([
      crypto.subtle.importKey('spki', decode(fixture.ed25519PublicKey), 'Ed25519', false, ['verify']),
      crypto.subtle.importKey('spki', decode(fixture.mlDsa65PublicKey), 'ML-DSA-65', false, ['verify']),
    ]);
    async function verifyBoth(bytes, edSignature, pqSignature) {
      const [ed, pq] = await Promise.all([
        crypto.subtle.verify('Ed25519', keys[0], edSignature, bytes),
        crypto.subtle.verify('ML-DSA-65', keys[1], pqSignature, bytes),
      ]);
      return ed && pq;
    }
    const ed = decode(fixture.ed25519);
    const pq = decode(fixture.mlDsa65);
    const original = message(fixture.canonicalRelease, fixture.binding);
    check(fixture.profile === profile && await verifyBoth(original, ed, pq), 'original release');
    // Call the built public receiver with an independently retained selection.
    const expected = {
      releaseId: 'example-release-1', purpose: 'evaluate',
      source: { ownerId: 'example-issuer', projectId: 'example-origin', roomId: 'a'.repeat(64) },
      recipient: { ownerId: 'example-recipient', projectId: 'example-destination', audienceId: 'example-audience' },
      manifestSha256: 'de068f125e7cfcd9e98b18149c45dd91de8dc3e424548eb5918f42f7f08320fc',
    };
    const evidence = { profile, binding: fixture.binding, ed25519: ed, mlDsa65: pq };
    const envelope = { canonicalRelease: fixture.canonicalRelease, evidence };
    const trusted = { source: expected.source, binding: fixture.binding,
      ed25519PublicKey: decode(fixture.ed25519PublicKey), mlDsa65PublicKey: decode(fixture.mlDsa65PublicKey) };
    const checkFixture = async ({ payload, evidence }) => {
      const header = text.encode(JSON.stringify([profile, fixture.binding.issuerId, fixture.binding.installationId,
        fixture.binding.keyEpoch, fixture.binding.ed25519KeyId, fixture.binding.mlDsa65KeyId]));
      const input = new Uint8Array(header.length + 1 + payload.length);
      input.set(header);
      input.set(payload, header.length + 1);
      return { ok: await verifyBoth(input, evidence.ed25519, evidence.mlDsa65) };
    };
    const accepted = await verifyAttestedKnowledgeRelease(envelope, expected, trusted, checkFixture);
    check(accepted.releaseId === expected.releaseId, 'public Worker receiver verified authorized manifest');
    let mismatch;
    try {
      // The release and signatures are still valid. The receiver expects a different selection.
      await verifyAttestedKnowledgeRelease(envelope, { ...expected, manifestSha256: '0'.repeat(64) }, trusted, checkFixture);
    } catch (error) { mismatch = error.message; }
    check(mismatch === 'release_manifest_mismatch', 'Worker receiver rejected unselected manifest');
    const changedAudience = fixture.canonicalRelease.replace('example-audience', 'changed-audience');
    check(changedAudience !== fixture.canonicalRelease, 'fixture audience');
    check(!await verifyBoth(message(changedAudience, fixture.binding), ed, pq), 'changed audience');
    const rotated = { ...fixture.binding, keyEpoch: fixture.binding.keyEpoch + 1 };
    check(!await verifyBoth(message(fixture.canonicalRelease, rotated), ed, pq), 'changed issuer key epoch');

    const changedEd = ed.slice();
    changedEd[0] ^= 1;
    check(!await verifyBoth(original, changedEd, pq), 'damaged Ed25519 signature');
    const changedPq = pq.slice();
    changedPq[0] ^= 1;
    check(!await verifyBoth(original, ed, changedPq), 'damaged ML-DSA-65 signature');

    const signer = await crypto.subtle.generateKey('ML-DSA-65', false, ['sign', 'verify']);
    const signed = await crypto.subtle.sign('ML-DSA-65', signer.privateKey, original);
    check(await crypto.subtle.verify('ML-DSA-65', signer.publicKey, signed, original), 'Worker signer');
  },
};
