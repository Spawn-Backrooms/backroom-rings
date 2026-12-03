import { canonicalJson, digestBytes, utf8 } from './codec.js';
import {
  decodeCanonicalKnowledgeReleaseSelection, encodeKnowledgeReleaseSelection, knowledgeReleaseSigningBytes,
  type KnowledgeReleaseSelection,
} from './knowledge.js';

export const KNOWLEDGE_RELEASE_DUAL_PROFILE = 'spawn.knowledge-release.ed25519-ml-dsa-65.v1' as const;

/** The host resolves the two enrolled key IDs together for the issuing installation and epoch. */
export interface KnowledgeReleaseKeyBinding {
  issuerId: string;
  installationId: string | null;
  keyEpoch: number;
  ed25519KeyId: string;
  mlDsa65KeyId: string;
}

export interface KnowledgeReleaseDualEvidence {
  profile: typeof KNOWLEDGE_RELEASE_DUAL_PROFILE;
  binding: KnowledgeReleaseKeyBinding;
  ed25519: Uint8Array;
  mlDsa65: Uint8Array;
}

/** Keep the original canonical string, even when the transport serializes the detached signatures. */
export interface AttestedKnowledgeRelease {
  canonicalRelease: string;
  evidence: KnowledgeReleaseDualEvidence;
}

export interface TrustedKnowledgeReleaseKeys {
  binding: KnowledgeReleaseKeyBinding;
  ed25519PublicKey: Uint8Array;
  mlDsa65PublicKey: Uint8Array;
}

type PossiblyAsync<T> = T | Promise<T>;
type SignedReleaseScope = Pick<KnowledgeReleaseSelection, 'releaseId' | 'source' | 'recipient' | 'purpose'> & {
  /** Independently retained SHA-256 of the exact canonical manifest (lowercase hex). */
  manifestSha256: string;
};
export type SourceScopedKnowledgeReleaseKeys = TrustedKnowledgeReleaseKeys & { source: KnowledgeReleaseSelection['source'] };

/** Supply the Core profile's signing-input encoder and custody-backed operations for these exact key IDs. */
export interface KnowledgeReleaseSigner {
  dualReleaseSigningBytes(payload: Uint8Array, binding: KnowledgeReleaseKeyBinding): Uint8Array;
  signEd25519(bytes: Uint8Array, keyId: string): PossiblyAsync<Uint8Array>;
  signMlDsa65(bytes: Uint8Array, keyId: string): PossiblyAsync<Uint8Array>;
}

export type KnowledgeReleaseVerifier = (input: {
  payload: Uint8Array;
  evidence: KnowledgeReleaseDualEvidence;
  trustedBinding: TrustedKnowledgeReleaseKeys;
}) => PossiblyAsync<{ ok: true } | { ok: false; reason: string }>;

function hasDualSignatures(value: unknown): value is KnowledgeReleaseDualEvidence {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<KnowledgeReleaseDualEvidence>;
  return candidate.profile === KNOWLEDGE_RELEASE_DUAL_PROFILE &&
    !!candidate.binding && typeof candidate.binding === 'object' &&
    candidate.ed25519 instanceof Uint8Array && candidate.ed25519.byteLength === 64 &&
    candidate.mlDsa65 instanceof Uint8Array && candidate.mlDsa65.byteLength === 3309;
}

export async function attestKnowledgeReleaseSelection(
  manifest: unknown, enrolledKeys: KnowledgeReleaseKeyBinding, signer: KnowledgeReleaseSigner,
): Promise<AttestedKnowledgeRelease> {
  const canonicalRelease = encodeKnowledgeReleaseSelection(manifest);
  const release = decodeCanonicalKnowledgeReleaseSelection(canonicalRelease);
  return { canonicalRelease, evidence: await signKnowledgeReleasePayload(knowledgeReleaseSigningBytes(release), enrolledKeys, signer) };
}

/** Sign an already domain-separated Rings release or delivery statement with both enrolled keys. */
export async function signKnowledgeReleasePayload(
  payload: Uint8Array, enrolledKeys: KnowledgeReleaseKeyBinding, signer: KnowledgeReleaseSigner,
): Promise<KnowledgeReleaseDualEvidence> {
  const binding = { ...enrolledKeys };
  const bytes = signer.dualReleaseSigningBytes(payload, binding);
  const [ed25519, mlDsa65] = await Promise.all([
    signer.signEd25519(Uint8Array.from(bytes), binding.ed25519KeyId),
    signer.signMlDsa65(Uint8Array.from(bytes), binding.mlDsa65KeyId),
  ]);
  if (ed25519.byteLength !== 64 || mlDsa65.byteLength !== 3309) throw new Error('release_invalid_signature_length');
  return { profile: KNOWLEDGE_RELEASE_DUAL_PROFILE, binding, ed25519: Uint8Array.from(ed25519), mlDsa65: Uint8Array.from(mlDsa65) };
}

/**
 * Authenticates a selected manifest in an independently supplied receiving scope. Check current
 * grant, epochs and correction state at admission; historical verification grants no permission.
 */
export async function verifyAttestedKnowledgeRelease(
  attested: { canonicalRelease: string; evidence: unknown }, expected: SignedReleaseScope, trustedKeys: SourceScopedKnowledgeReleaseKeys,
  verifyDualRelease: KnowledgeReleaseVerifier,
): Promise<KnowledgeReleaseSelection> {
  const canonical = attested.canonicalRelease;
  const release = decodeCanonicalKnowledgeReleaseSelection(canonical);
  if (release.releaseId !== expected.releaseId || release.purpose !== expected.purpose ||
      canonicalJson(release.source) !== canonicalJson(expected.source) ||
      canonicalJson(release.recipient) !== canonicalJson(expected.recipient)) throw new Error('release_scope_mismatch');
  if (canonicalJson(trustedKeys.source) !== canonicalJson(release.source)) throw new Error('release_untrusted_source');
  const { evidence } = attested;
  if (!hasDualSignatures(evidence)) throw new Error('release_invalid_signature_profile');
  const expectedDigest = expected.manifestSha256;
  if (typeof expectedDigest !== 'string' || !/^[0-9a-f]{64}$/.test(expectedDigest) ||
      await digestBytes(utf8(canonical)) !== expectedDigest) throw new Error('release_manifest_mismatch');
  const verdict = await verifyDualRelease({ payload: knowledgeReleaseSigningBytes(release), evidence, trustedBinding: trustedKeys });
  if (verdict.ok !== true) throw new Error('release_dual_signature_invalid');
  return release;
}
