import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { generateHybridIdentity, identityToRecipient } from 'age-encryption';
import {
  attestKnowledgeReleaseSelection, createKnowledgeBinding, decodeCanonicalKnowledgeReleaseSelection,
  describeReleaseBytes, KNOWLEDGE_RELEASE_DUAL_PROFILE, type KnowledgeReleaseKeyBinding,
  type KnowledgeReleaseVerifier, type KnowledgeReleaseSigner, signKnowledgeReleasePayload,
} from '../../client/index.js';
import { knowledgeDeliverySigningBytes, KNOWLEDGE_DELIVERY_PROFILE, type DeliveryScope } from '../../client/knowledge-release-delivery.js';

const binding = { issuerId: 'synthetic-source', installationId: null, keyEpoch: 1, ed25519KeyId: 'ed-key', mlDsa65KeyId: 'ml-key' };
const spki = (der: Uint8Array) => createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
function profileBytes(payload: Uint8Array, key: KnowledgeReleaseKeyBinding) {
  const prefix = [KNOWLEDGE_RELEASE_DUAL_PROFILE, key.issuerId, key.installationId, key.keyEpoch, key.ed25519KeyId, key.mlDsa65KeyId];
  return Buffer.concat([Buffer.from(JSON.stringify(prefix)), Buffer.from([0]), payload]);
}
export const verifyFixtureSignatures: KnowledgeReleaseVerifier = ({ payload, evidence, trustedBinding }) => {
  const expected = profileBytes(payload, trustedBinding.binding);
  const success = expected.equals(profileBytes(payload, evidence.binding)) &&
    verify(null, expected, spki(trustedBinding.ed25519PublicKey), evidence.ed25519) &&
    verify(null, expected, spki(trustedBinding.mlDsa65PublicKey), evidence.mlDsa65);
  return success ? { ok: true } : { ok: false, reason: 'invalid signature' };
};
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function deliveryFixtureCustody(source: DeliveryScope['source']) {
  const ed = generateKeyPairSync('ed25519'), ml = generateKeyPairSync('ml-dsa-65');
  const signer: KnowledgeReleaseSigner = {
    dualReleaseSigningBytes: profileBytes,
    signEd25519: b => sign(null, b, ed.privateKey), signMlDsa65: b => sign(null, b, ml.privateKey),
  };
  const identity = await generateHybridIdentity();
  const recipientKey = await identityToRecipient(identity);
  const trustedKeys = { binding, source, ed25519PublicKey: ed.publicKey.export({ type: 'spki', format: 'der' }),
    mlDsa65PublicKey: ml.publicKey.export({ type: 'spki', format: 'der' }) };
  return { scope: { recipientKey }, identity, signer, trustedKeys, verifyDualRelease: verifyFixtureSignatures };
}

export async function workflowDeliveryFixture(filler = 0) {
  const fixture = JSON.parse(await readFile(new URL('./knowledge-release-dual-v1.json', import.meta.url), 'utf8'));
  const release = decodeCanonicalKnowledgeReleaseSelection(fixture.canonicalRelease);
  const item = release.selection[0]!;
  if (item.kind !== 'workflow') throw Error('expected workflow fixture');
  const bytes = new TextEncoder().encode(JSON.stringify({ nodes: [{ kind: 'resize', scale: 0.125 }], annotation: 'x'.repeat(filler) }) + '\n');
  const { binding: definition, opening } = await createKnowledgeBinding(item.definition.context, await describeReleaseBytes('application/json', bytes));
  item.definition = definition;
  const custody = await deliveryFixtureCustody(release.source);
  const attested = await attestKnowledgeReleaseSelection(release, binding, custody.signer);
  const scope: DeliveryScope = {
    manifestSha256: sha256(attested.canonicalRelease), source: release.source, recipient: release.recipient,
    purpose: release.purpose, grantId: release.grant.context.id, releaseId: release.releaseId,
    operationId: 'synthetic-delivery-01', predecessorOperationId: null, recipientKey: custody.scope.recipientKey, recipientEpoch: '1',
  };
  return { ...custody, scope, attested, now: release.issuedAt,
    objects: [{ selectionId: item.selectionId, openings: { kind: 'artifact' as const, object: opening }, bytes }] };
}

// Alternate publisher for the Go-to-TypeScript direction. A fresh operation must authorize a new file.
export async function authenticateFixtureCiphertext(scope: DeliveryScope, ciphertext: Uint8Array, signer: KnowledgeReleaseSigner) {
  const evidence = await signKnowledgeReleasePayload(knowledgeDeliverySigningBytes(scope, sha256(ciphertext)), binding, signer);
  return { profile: KNOWLEDGE_DELIVERY_PROFILE, ciphertext: Buffer.from(ciphertext).toString('base64'), evidence: {
    profile: evidence.profile, binding: evidence.binding,
    ed25519: Buffer.from(evidence.ed25519).toString('base64'), mlDsa65: Buffer.from(evidence.mlDsa65).toString('base64'),
  } };
}
