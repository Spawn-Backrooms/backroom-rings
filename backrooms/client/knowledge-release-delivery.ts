import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';
import { assertDigest, assertIdentifier, assertU64, base64, canonicalJson, digestBytes, utf8 } from './codec.js';
import {
  decodeKnowledgeEnvelope, verifyReleasedObjectBytes, type KnowledgeRevisionReference, type KnowledgeReleaseObjectOpenings, type KnowledgeReleaseSelection,
  type VerifiedReleasedObject,
} from './knowledge.js';
import {
  KNOWLEDGE_RELEASE_DUAL_PROFILE, signKnowledgeReleasePayload, verifyAttestedKnowledgeRelease,
  type AttestedKnowledgeRelease, type KnowledgeReleaseDualEvidence, type KnowledgeReleaseSigner,
  type KnowledgeReleaseVerifier, type SourceScopedKnowledgeReleaseKeys,
} from './knowledge-release-attestation.js';

export const KNOWLEDGE_DELIVERY_PROFILE = 'backrooms.knowledge.delivery.age-mlkem768x25519.v1' as const;
export const MAX_DELIVERY_OBJECT_BYTES = 4 * 1024 * 1024; // aggregate raw selected bytes
const MAX_PLAINTEXT = 8 * 1024 * 1024; // includes private openings, signatures and base64-expanded objects
const MAX_CIPHERTEXT = MAX_PLAINTEXT + 8192;

export type DeliveryScope = Pick<KnowledgeReleaseSelection, 'releaseId' | 'source' | 'recipient' | 'purpose'> & {
  operationId: string;
  predecessorOperationId: string | null;
  grantId: string;
  recipientEpoch: string;
  recipientKey: string;
  manifestSha256: string;
};
export type DeliveryObject = { selectionId: string; openings: KnowledgeReleaseObjectOpenings; bytes: Uint8Array };
type EncodedEvidence = Omit<KnowledgeReleaseDualEvidence, 'ed25519' | 'mlDsa65'> & { ed25519: string; mlDsa65: string };
export type KnowledgeDeliveryPacket = { profile: typeof KNOWLEDGE_DELIVERY_PROFILE; ciphertext: string; evidence: EncodedEvidence };
type Verification = { scope: DeliveryScope; trustedKeys: SourceScopedKnowledgeReleaseKeys; verifyDualRelease: KnowledgeReleaseVerifier; now: string };

function reject(reason: string): never { throw new Error('delivery_' + reason); }
function hasFields(value: unknown, fields: readonly string[]): boolean {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function decodeBytes(value: string, limit: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limit / 3)) return reject('invalid_encoding');
  const decoded = atob(value);
  const result = new Uint8Array(decoded.length);
  for (let i = 0; i < result.length; i++) result[i] = decoded.charCodeAt(i);
  if (result.byteLength > limit || base64(result) !== value) return reject('invalid_encoding');
  return result;
}

function encodeEvidence(e: KnowledgeReleaseDualEvidence): EncodedEvidence {
  return { profile: e.profile, binding: { ...e.binding }, ed25519: base64(new Uint8Array(e.ed25519)), mlDsa65: base64(new Uint8Array(e.mlDsa65)) };
}
function decodeEvidence(e: EncodedEvidence): KnowledgeReleaseDualEvidence {
  if (!hasFields(e, ['profile', 'binding', 'ed25519', 'mlDsa65']) || e?.profile !== KNOWLEDGE_RELEASE_DUAL_PROFILE || e.ed25519?.length !== 88 || e.mlDsa65?.length !== 4412) return reject('invalid_evidence');
  return { profile: e.profile, binding: { ...e.binding }, ed25519: decodeBytes(e.ed25519, 64), mlDsa65: decodeBytes(e.mlDsa65, 3309) };
}

// The selected profile admits exactly one native hybrid stanza. Reject passphrases, additional
// recipients, armor, padding/tag profiles and unknown stanza types even when a supplied identity
// could otherwise decrypt the file. The age implementation verifies the header MAC and body.
function assertNativeHybridFile(file: Uint8Array): void {
  const headerLength = 1627;
  if (file.length < headerLength + 32 || file.length > MAX_CIPHERTEXT) return reject('invalid_ciphertext_size');
  const header = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.subarray(0, headerLength));
  if (!/^age-encryption\.org\/v1\n-> mlkem768x25519 [A-Za-z0-9+/]{1494}\n[A-Za-z0-9+/]{43}\n--- [A-Za-z0-9+/]{43}\n$/.test(header)) return reject('invalid_recipient_stanzas');
}

function nativeRecipient(key: string): Encrypter {
  if (typeof key !== 'string' || key.length !== 1959 || !key.startsWith('age1pq1')) return reject('invalid_hybrid_recipient');
  const encrypter = new Encrypter();
  encrypter.addRecipient(key); // age validates Bech32 checksum, type and public-key size
  return encrypter;
}

function validateScope(input: DeliveryScope): DeliveryScope {
  const scope = structuredClone(input);
  if (!hasFields(scope, ['operationId', 'predecessorOperationId', 'grantId', 'recipientEpoch', 'recipientKey', 'manifestSha256',
    'releaseId', 'source', 'recipient', 'purpose'])) return reject('invalid_scope');
  for (const id of [scope.operationId, scope.releaseId, scope.grantId]) assertIdentifier(id);
  if (scope.predecessorOperationId !== null) assertIdentifier(scope.predecessorOperationId);
  if (scope.predecessorOperationId === scope.operationId) return reject('invalid_predecessor');
  assertDigest(scope.manifestSha256);
  assertU64(scope.recipientEpoch);
  if (scope.recipientEpoch === '0') return reject('invalid_recipient_epoch');
  nativeRecipient(scope.recipientKey);
  return scope;
}

/** A verifier reconstructs this private statement from independent policy and the exact retained ciphertext. */
export function knowledgeDeliverySigningBytes(scope: DeliveryScope, ciphertextSha256: string): Uint8Array<ArrayBuffer> {
  assertDigest(ciphertextSha256);
  return utf8(KNOWLEDGE_DELIVERY_PROFILE + '\n' + canonicalJson({ scope, ciphertextSha256 }));
}

function checkObjectSet(release: KnowledgeReleaseSelection, objects: readonly { selectionId: string }[]) {
  if (objects.length !== release.selection.length ||
      !objects.every((object, index) => object.selectionId === release.selection[index]!.selectionId)) return reject('selection_mismatch');
}

type WireObject = Omit<DeliveryObject, 'bytes'> & { bytes: string };
type Bundle = { canonicalRelease: string; evidence: EncodedEvidence; objects: WireObject[] };

async function checkBundle(bundle: Bundle, policy: Verification) {
  const attested = { canonicalRelease: bundle.canonicalRelease, evidence: decodeEvidence(bundle.evidence) };
  const release = await verifyAttestedKnowledgeRelease(attested, policy.scope, policy.trustedKeys, policy.verifyDualRelease);
  if (release.grant.context.id !== policy.scope.grantId) return reject('grant_mismatch');
  if (!Array.isArray(bundle.objects)) return reject('selection_mismatch');
  checkObjectSet(release, bundle.objects);
  let remaining = MAX_DELIVERY_OBJECT_BYTES;
  const objects: VerifiedReleasedObject[] = [];
  for (const item of bundle.objects) {
    if (!hasFields(item, ['selectionId', 'openings', 'bytes'])) return reject('invalid_object');
    const bytes = decodeBytes(item.bytes, remaining);
    remaining -= bytes.length;
    objects.push(await verifyReleasedObjectBytes(release, item.selectionId, item.openings, bytes, policy.now));
  }
  return { attested, release, objects };
}

/** Caller obtains scope, grant and key enrollment from its current authority before sending. */
export async function sealKnowledgeDelivery(input: Verification & {
  attested: AttestedKnowledgeRelease; objects: readonly DeliveryObject[]; signer: KnowledgeReleaseSigner;
}): Promise<KnowledgeDeliveryPacket> {
  const scope = validateScope(input.scope);
  const { verifyDualRelease, signer, now } = input;
  const trustedKeys = structuredClone(input.trustedKeys);
  if (!Array.isArray(input.objects) || input.objects.length > 128) return reject('selection_mismatch');
  let remaining = MAX_DELIVERY_OBJECT_BYTES;
  const bundle: Bundle = { canonicalRelease: input.attested.canonicalRelease, evidence: encodeEvidence(input.attested.evidence),
    objects: input.objects.map(item => {
      if (!(item.bytes instanceof Uint8Array) || item.bytes.length > remaining) return reject('objects_too_large');
      remaining -= item.bytes.length;
      return { selectionId: item.selectionId, openings: structuredClone(item.openings), bytes: base64(new Uint8Array(item.bytes)) };
    }) };
  const plaintext = utf8(canonicalJson(bundle));
  if (plaintext.length > MAX_PLAINTEXT) return reject('plaintext_too_large');
  await checkBundle(bundle, { scope, trustedKeys, verifyDualRelease, now });
  const ciphertext = new Uint8Array(await nativeRecipient(scope.recipientKey).encrypt(plaintext));
  assertNativeHybridFile(ciphertext);
  const record = knowledgeDeliverySigningBytes(scope, await digestBytes(ciphertext));
  const evidence = await signKnowledgeReleasePayload(record, trustedKeys.binding, signer);
  return { profile: KNOWLEDGE_DELIVERY_PROFILE, ciphertext: base64(ciphertext), evidence: encodeEvidence(evidence) };
}

/** Admission still requires the receiver to fence its local consent, epochs and correction state at commit. */
export async function openKnowledgeDelivery(input: Verification & {
  packet: KnowledgeDeliveryPacket; identity: string;
  /** Optional host pin for the full blinded predecessor of one selected knowledge record. */
  expectedKnowledgePredecessor?: { selectionId: string; previousRevision: KnowledgeRevisionReference | null };
  /** Authenticate this selection as a text preference under an explicit retrieve release. */
  expectedPreferenceSelectionId?: string;
}) {
  const expected = structuredClone(input.expectedKnowledgePredecessor);
  const preferenceId = input.expectedPreferenceSelectionId;
  if (preferenceId !== undefined) assertIdentifier(preferenceId);
  const scope = validateScope(input.scope);
  const { verifyDualRelease, identity, now } = input;
  const trustedKeys = structuredClone(input.trustedKeys);
  if (!hasFields(input.packet, ['profile', 'ciphertext', 'evidence']) || input.packet?.profile !== KNOWLEDGE_DELIVERY_PROFILE) return reject('invalid_profile');
  const ciphertext = decodeBytes(input.packet.ciphertext, MAX_CIPHERTEXT);
  const evidence = decodeEvidence(input.packet.evidence);
  assertNativeHybridFile(ciphertext);
  const ciphertextSha256 = await digestBytes(ciphertext);
  const authenticated = await verifyDualRelease({ payload: knowledgeDeliverySigningBytes(scope, ciphertextSha256), evidence, trustedBinding: trustedKeys });
  if (authenticated.ok !== true) return reject('unauthenticated_record');
  if (typeof identity !== 'string' || !identity.startsWith('AGE-SECRET-KEY-PQ-1') ||
      await identityToRecipient(identity) !== scope.recipientKey) return reject('recipient_mismatch');
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const plaintext = await decrypter.decrypt(ciphertext);
  if (plaintext.length > MAX_PLAINTEXT) return reject('plaintext_too_large');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext);
  const bundle = JSON.parse(text) as Bundle;
  if (canonicalJson(bundle) !== text || !hasFields(bundle, ['canonicalRelease', 'evidence', 'objects'])) return reject('invalid_bundle');
  const checked = await checkBundle(bundle, { scope, trustedKeys, verifyDualRelease, now });
  if (expected !== undefined) {
    const item = bundle.objects.find(object => object.selectionId === expected.selectionId);
    if (item?.openings.kind !== 'knowledge' ||
        canonicalJson(decodeKnowledgeEnvelope(item.openings.revision.value).record.previousRevision) !==
          canonicalJson(expected.previousRevision)) return reject('unexpected_knowledge_predecessor');
  }
  let validUntil = checked.release.expiresAt;
  if (preferenceId !== undefined) {
    const object = bundle.objects.find(item => item.selectionId === preferenceId);
    if (checked.release.purpose !== 'retrieve' || object?.openings.kind !== 'knowledge') return reject('preference_refused');
    // checkBundle verified the complete private revision and its byte-exact content opening.
    const { record, rights } = decodeKnowledgeEnvelope(object.openings.revision.value);
    for (const cutoff of [rights.expiresAt, rights.retainUntil]) {
      if (cutoff !== null && BigInt(cutoff) < BigInt(validUntil)) validUntil = cutoff;
    }
    if (record.kind !== 'preference' || record.content.mediaType !== 'text/plain') return reject('preference_refused');
  }
  return { scope, ...checked, ciphertextSha256, validUntil };
}
