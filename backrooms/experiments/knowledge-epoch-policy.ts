/** Reference fence for knowledge access. Not a grant store or a circuit rule. */
export const KNOWLEDGE_EPOCH_POLICY_VERSION = 'backrooms.knowledge.epoch-policy.v1';
const ids = ['ownerId', 'projectId', 'actorId', 'installationId', 'grantId', 'audienceId', 'selectionId'] as const;
const hashes = ['roomId', 'releaseDigest', 'recordDigest'] as const;
const epochs = ['grantEpoch', 'policyEpoch', 'keyEpoch', 'recordEpoch'] as const;
const fields = ['version', ...ids, ...hashes, ...epochs, 'purpose', 'operation'] as const;
const purposes = ['derive', 'evaluate', 'retrieve', 'review'] as const;
export type KnowledgeEpochUse = Record<typeof ids[number] | typeof hashes[number] | typeof epochs[number], string> & {
  version: typeof KNOWLEDGE_EPOCH_POLICY_VERSION;
  purpose: typeof purposes[number];
  operation: 'read' | 'write';
};
/** Resolved by the authenticated host for this exact use, at the effect boundary.
 * expiresAt is the earliest applicable release, grant or policy deadline.
 * Historical access is explicitly granted under CURRENT membership and policy.
 */
export interface CurrentEpochObservation {
  use: KnowledgeEpochUse;
  state: 'current' | 'revoked' | 'unknown';
  membership: 'active' | 'removed';
  correction: 'current' | 'blocked' | 'unknown';
  expiresAt: string;
  historyReadEpochs: string[];
}
export type EpochDecision = 'allow' | 'deny';

function plain(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length && keys.every(k => Object.hasOwn(descriptors, k) && 'value' in descriptors[k]! && descriptors[k]!.enumerable);
}
function u64(value: unknown, positive = false): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 18446744073709551615n && (!positive || value !== '0');
}
function id(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value); }
function hash(value: unknown): value is string { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }
function validUse(value: unknown): value is KnowledgeEpochUse {
  return plain(value, fields) && value.version === KNOWLEDGE_EPOCH_POLICY_VERSION && ids.every(k => id(value[k])) && hashes.every(k => hash(value[k])) && epochs.every(k => u64(value[k], true)) && purposes.some(p => p === value.purpose) && (value.operation === 'read' || value.operation === 'write');
}
function validHistory(value: unknown): value is string[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > 64 || Reflect.ownKeys(value).length !== value.length + 1) return false;
  let previous = 0n;
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d?.enumerable || !('value' in d) || !u64(d.value, true) || BigInt(d.value) <= previous) return false;
    previous = BigInt(d.value);
  }
  return true;
}
/** The caller must use a fresh trusted observation, not one supplied by the client
 * or cached from preview. Check again after awaits and bind to the final commit.
 * This predicate NEVER creates a grant, review, key, or task admission. */
export function checkKnowledgeEpoch(expected: unknown, observation: unknown, now: unknown): EpochDecision {
  if (!validUse(expected) || !u64(now) || !plain(observation, ['use', 'state', 'membership', 'correction', 'expiresAt', 'historyReadEpochs'])) return 'deny';
  const current = observation.use;
  if (!validUse(current) || !fields.every(k => current[k] === expected[k]) || observation.state !== 'current' || observation.membership !== 'active' || observation.correction !== 'current' || !u64(observation.expiresAt) || BigInt(now) >= BigInt(observation.expiresAt) || !validHistory(observation.historyReadEpochs)) return 'deny';
  const key = BigInt(current.keyEpoch), record = BigInt(current.recordEpoch);
  if (record > key || observation.historyReadEpochs.some(epoch => BigInt(epoch) >= key)) return 'deny';
  if (record === key) return 'allow';
  return current.operation === 'read' && observation.historyReadEpochs.includes(current.recordEpoch) ? 'allow' : 'deny';
}
