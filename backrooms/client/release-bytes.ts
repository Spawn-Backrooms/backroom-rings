/** Private opening for exact transferred bytes. A descriptor is data, not authority. */
export const KNOWLEDGE_RELEASE_BYTES_VERSION = 'backrooms.knowledge.release-bytes.v1' as const;
export const MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES = 16 * 1024 * 1024;
export type KnowledgeReleaseMediaType = 'text/plain' | 'application/json' | 'application/octet-stream';
export type KnowledgeReleaseBytesDescriptor = Readonly<{
  schemaVersion: typeof KNOWLEDGE_RELEASE_BYTES_VERSION;
  mediaType: KnowledgeReleaseMediaType;
  sizeBytes: number;
  sha256: string;
}>;
export type VerifiedKnowledgeReleaseBytes = Readonly<KnowledgeReleaseBytesDescriptor & { bytes: Uint8Array<ArrayBuffer> }>;
const mediaTypes = new Set(['text/plain', 'application/json', 'application/octet-stream']);
function fail(): never { throw Error('release_object_bytes_mismatch'); }
function mediaType(value: unknown): value is KnowledgeReleaseMediaType {
  return typeof value === 'string' && mediaTypes.has(value);
}
function size(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= 0 && value <= MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES;
}
export function snapshotReleaseBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(bytes instanceof Uint8Array) || !size(bytes.byteLength)) return fail();
  return new Uint8Array(bytes);
}
export function decodeReleaseBytesDescriptor(raw: unknown): KnowledgeReleaseBytesDescriptor {
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) return fail();
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 4 || !['schemaVersion','mediaType','sizeBytes','sha256'].every(key => keys.includes(key))) return fail();
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(raw,key);
    if (!d || !d.enumerable || !('value' in d)) return fail();
  }
  const x = raw as Record<string,unknown>;
  if (x.schemaVersion !== KNOWLEDGE_RELEASE_BYTES_VERSION || !mediaType(x.mediaType) || !size(x.sizeBytes) || typeof x.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(x.sha256)) return fail();
  return { schemaVersion: KNOWLEDGE_RELEASE_BYTES_VERSION, mediaType: x.mediaType, sizeBytes: x.sizeBytes, sha256: x.sha256 };
}
async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(result,b => b.toString(16).padStart(2,'0')).join('');
}
export async function describeReleaseBytes(type: KnowledgeReleaseMediaType, input: Uint8Array): Promise<KnowledgeReleaseBytesDescriptor> {
  if (!mediaType(type)) return fail();
  const bytes = snapshotReleaseBytes(input);
  return { schemaVersion: KNOWLEDGE_RELEASE_BYTES_VERSION, mediaType: type, sizeBytes: bytes.length, sha256: await sha256(bytes) };
}
/** Verify raw bytes, without parsing or silently normalizing JSON or binary content. */
export async function verifyReleaseBytes(raw: unknown, input: Uint8Array): Promise<VerifiedKnowledgeReleaseBytes> {
  const descriptor = decodeReleaseBytesDescriptor(raw);
  const bytes = snapshotReleaseBytes(input);
  if (bytes.length !== descriptor.sizeBytes || await sha256(bytes) !== descriptor.sha256) return fail();
  return { ...descriptor, bytes };
}
