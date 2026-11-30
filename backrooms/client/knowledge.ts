import * as v from 'valibot';
import { canonicalJson, digest, randomHex, utf8 } from './codec.js';
import { describeReleaseBytes, decodeReleaseBytesDescriptor, snapshotReleaseBytes, verifyReleaseBytes, type KnowledgeReleaseBytesDescriptor, type VerifiedKnowledgeReleaseBytes } from './release-bytes.js';
export { KNOWLEDGE_RELEASE_BYTES_VERSION, MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES, describeReleaseBytes, decodeReleaseBytesDescriptor, verifyReleaseBytes } from './release-bytes.js';
export type { KnowledgeReleaseBytesDescriptor, KnowledgeReleaseMediaType, VerifiedKnowledgeReleaseBytes } from './release-bytes.js';


export const KNOWLEDGE_SCHEMA_VERSION = 'backrooms.knowledge.v1' as const;
export const KNOWLEDGE_BINDING_SCHEME = 'sha256-blinded-v1' as const;
export const MAX_KNOWLEDGE_ENVELOPE_BYTES = 65_536;
export const MAX_KNOWLEDGE_OPENING_BYTES = 1_048_576;

function strictFields<const TEntries extends v.ObjectEntries>(entries: TEntries) {
  // Valibot tests membership with "in"; only declared wire fields belong in this table.
  return v.strictObject(Object.assign(Object.create(null), entries) as TEntries);
}

const hash = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/));
const u64 = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,19})$/), v.check(value => BigInt(value) <= 18_446_744_073_709_551_615n));
const purpose = v.picklist(['content', 'source_run', 'artifact', 'evidence', 'policy', 'license', 'record_revision']);
const bindingContextSchema = strictFields({ purpose, id: identifier });
export const knowledgeBindingSchema = strictFields({
  scheme: v.literal(KNOWLEDGE_BINDING_SCHEME),
  context: bindingContextSchema,
  digest: hash,
});

function bindingFor(expected: v.InferOutput<typeof purpose>) {
  return v.pipe(knowledgeBindingSchema, v.check(binding => binding.context.purpose === expected));
}

const revisionReferenceSchema = strictFields({
  roomId: hash,
  recordId: identifier,
  revision: u64,
  binding: bindingFor('record_revision'),
});
const sourceSchema = v.variant('kind', [
  strictFields({ kind: v.literal('run'), runId: identifier, run: bindingFor('source_run'), originalResult: bindingFor('artifact') }),
  strictFields({ kind: v.literal('artifact'), artifact: bindingFor('artifact') }),
]);
const lifecycleSchema = v.variant('state', [
  strictFields({ state: v.literal('retained') }),
  strictFields({ state: v.literal('superseded'), replacement: revisionReferenceSchema, reason: bindingFor('evidence') }),
  strictFields({ state: v.literal('retracted'), reason: bindingFor('evidence') }),
]);
const recordFields = {
  roomId: hash,
  recordId: identifier,
  revision: u64,
  previousRevision: v.nullable(revisionReferenceSchema),
  createdAt: u64,
  content: strictFields({ mediaType: v.picklist(['text/plain', 'application/json', 'application/octet-stream']), binding: bindingFor('content') }),
  sources: v.pipe(v.array(sourceSchema), v.minLength(1), v.maxLength(64)),
  provenance: strictFields({ producerId: identifier, derivedFrom: v.pipe(v.array(revisionReferenceSchema), v.maxLength(64)) }),
  lifecycle: lifecycleSchema,
};

export const knowledgeRecordSchema = v.variant('kind', [
  strictFields({ ...recordFields, kind: v.literal('observation') }),
  strictFields({ ...recordFields, kind: v.literal('hypothesis') }),
  strictFields({ ...recordFields, kind: v.literal('procedure') }),
  strictFields({ ...recordFields, kind: v.literal('failure') }),
  strictFields({ ...recordFields, kind: v.literal('preference') }),
  strictFields({ ...recordFields, kind: v.literal('policy'), enforcement: v.literal('native_grant_contract'), policy: bindingFor('policy') }),
]);

export const knowledgeRightsSchema = strictFields({
  policy: bindingFor('policy'),
  audience: v.pipe(v.array(identifier), v.minLength(1), v.maxLength(64)),
  purposes: v.pipe(v.array(v.picklist(['derive', 'evaluate', 'retrieve', 'review'])), v.minLength(1), v.maxLength(4)),
  license: v.nullable(bindingFor('license')),
  expiresAt: v.nullable(u64),
  retainUntil: v.nullable(u64),
});

const subjectSchema = strictFields({ roomId: hash, recordId: identifier, revision: u64, contentCommitment: hash });
const evidenceFields = { subject: subjectSchema, evaluatorId: identifier, recordedAt: u64, receipt: bindingFor('evidence') };
export const knowledgeEvaluationSchema = strictFields({
  ownerAcceptance: strictFields({ ...evidenceFields, kind: v.literal('owner_acceptance'), decision: v.literal('accepted'), authority: bindingFor('policy') }),
  deterministicChecks: v.pipe(v.array(strictFields({ ...evidenceFields, kind: v.literal('deterministic_check'), checker: bindingFor('artifact'), result: v.picklist(['pass', 'fail', 'inconclusive']) })), v.maxLength(64)),
  modelOpinions: v.pipe(v.array(strictFields({ ...evidenceFields, kind: v.literal('model_opinion'), modelId: identifier, result: v.picklist(['supports', 'opposes', 'uncertain']) })), v.maxLength(64)),
  externalAcceptances: v.pipe(v.array(strictFields({ ...evidenceFields, kind: v.literal('external_acceptance'), systemId: identifier, result: v.picklist(['accepted', 'rejected', 'pending']) })), v.maxLength(64)),
});

export const knowledgeEnvelopeSchema = strictFields({
  schemaVersion: v.literal(KNOWLEDGE_SCHEMA_VERSION),
  authority: v.literal('context_only'),
  record: knowledgeRecordSchema,
  rights: knowledgeRightsSchema,
  evaluation: knowledgeEvaluationSchema,
});

export type KnowledgeBindingContext = v.InferOutput<typeof bindingContextSchema>;
export type KnowledgeBinding = v.InferOutput<typeof knowledgeBindingSchema>;
export type KnowledgeRevisionReference = v.InferOutput<typeof revisionReferenceSchema>;
export type KnowledgeRecord = v.InferOutput<typeof knowledgeRecordSchema>;
export type KnowledgeRights = v.InferOutput<typeof knowledgeRightsSchema>;
export type KnowledgeEvaluation = v.InferOutput<typeof knowledgeEvaluationSchema>;
export type KnowledgeEnvelope = v.InferOutput<typeof knowledgeEnvelopeSchema>;
export interface KnowledgeOpening { blinding: string; value: unknown }

function assertJsonTree(value: unknown, ancestors = new Set<object>(), depth = 0): void {
  if (depth > 64) throw new Error('knowledge_json_too_deep');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new Error('knowledge_invalid_unicode');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('knowledge_noncanonical_number');
    return;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)) throw new Error('knowledge_invalid_json');
  if (ancestors.has(value)) throw new Error('knowledge_cyclic_json');
  ancestors.add(value);
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1) throw new Error('knowledge_noncanonical_array');
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('knowledge_noncanonical_array');
      assertJsonTree(descriptor.value, ancestors, depth + 1);
    }
  } else {
    for (const key of keys) {
      if (typeof key !== 'string' || !key.isWellFormed()) throw new Error('knowledge_invalid_json_key');
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!descriptor.enumerable || !('value' in descriptor)) throw new Error('knowledge_noncanonical_property');
      assertJsonTree(descriptor.value, ancestors, depth + 1);
    }
  }
  ancestors.delete(value);
}

function canonical(value: unknown, maximumBytes: number): string {
  assertJsonTree(value);
  const encoded = canonicalJson(value);
  if (utf8(encoded).byteLength > maximumBytes) throw new Error('knowledge_encoding_too_large');
  return encoded;
}

function assertSortedSet(values: readonly string[]): void {
  for (let index = 1; index < values.length; index++) {
    if (values[index - 1]! >= values[index]!) throw new Error('knowledge_noncanonical_set');
  }
}

function assertUnique(values: readonly unknown[]): void {
  const encoded = values.map(canonicalJson);
  if (new Set(encoded).size !== encoded.length) throw new Error('knowledge_duplicate_reference');
}

export function decodeKnowledgeEnvelope(value: unknown): KnowledgeEnvelope {
  canonical(value, MAX_KNOWLEDGE_ENVELOPE_BYTES);
  const envelope = v.parse(knowledgeEnvelopeSchema, value);
  const { record, rights, evaluation } = envelope;
  const previous = record.previousRevision;
  if (record.revision === '0') {
    if (previous !== null) throw new Error('knowledge_invalid_predecessor');
  } else if (previous === null || previous.roomId !== record.roomId || previous.recordId !== record.recordId || BigInt(previous.revision) + 1n !== BigInt(record.revision)) {
    throw new Error('knowledge_invalid_predecessor');
  }
  assertSortedSet(rights.audience);
  assertSortedSet(rights.purposes);
  assertUnique(record.sources);
  assertUnique(record.sources.filter(source => source.kind === 'run').map(source => source.runId));
  assertUnique(record.provenance.derivedFrom.map(source => [source.roomId, source.recordId, source.revision]));
  for (const source of record.provenance.derivedFrom) {
    if (source.roomId === record.roomId && source.recordId === record.recordId && BigInt(source.revision) >= BigInt(record.revision)) throw new Error('knowledge_invalid_lineage');
  }
  if (record.lifecycle.state === 'superseded') {
    const replacement = record.lifecycle.replacement;
    if (replacement.roomId === record.roomId && replacement.recordId === record.recordId && BigInt(replacement.revision) <= BigInt(record.revision)) throw new Error('knowledge_invalid_replacement');
  }
  for (const evidence of [evaluation.ownerAcceptance, ...evaluation.deterministicChecks, ...evaluation.modelOpinions, ...evaluation.externalAcceptances]) {
    const subject = evidence.subject;
    if (subject.roomId !== record.roomId || subject.recordId !== record.recordId || subject.revision !== record.revision || subject.contentCommitment !== record.content.binding.digest) throw new Error('knowledge_evidence_subject_mismatch');
  }
  for (const group of [evaluation.deterministicChecks, evaluation.modelOpinions, evaluation.externalAcceptances]) assertUnique(group);
  return envelope;
}

export function encodeKnowledgeEnvelope(value: unknown): string {
  return canonicalJson(decodeKnowledgeEnvelope(value));
}

export function decodeCanonicalKnowledgeEnvelope(input: string | Uint8Array<ArrayBuffer>): KnowledgeEnvelope {
  if ((typeof input === 'string' ? utf8(input).byteLength : input.byteLength) > MAX_KNOWLEDGE_ENVELOPE_BYTES) throw new Error('knowledge_encoding_too_large');
  const text = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
  const envelope = decodeKnowledgeEnvelope(JSON.parse(text));
  if (text !== canonicalJson(envelope)) throw new Error('knowledge_noncanonical_encoding');
  return envelope;
}

export function knowledgeSigningBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return utf8(`backrooms.knowledge.signature.v1\n${encodeKnowledgeEnvelope(value)}`);
}

export async function createKnowledgeBinding(context: KnowledgeBindingContext, value: unknown): Promise<{ binding: KnowledgeBinding; opening: KnowledgeOpening }> {
  canonical(context, MAX_KNOWLEDGE_ENVELOPE_BYTES);
  const approvedContext = v.parse(bindingContextSchema, context);
  const opening: KnowledgeOpening = { blinding: randomHex(), value: JSON.parse(canonical(value, MAX_KNOWLEDGE_OPENING_BYTES)) };
  canonical(opening, MAX_KNOWLEDGE_OPENING_BYTES);
  const binding: KnowledgeBinding = {
    scheme: KNOWLEDGE_BINDING_SCHEME,
    context: approvedContext,
    digest: await digest({ domain: 'backrooms.knowledge.binding.v1', context: approvedContext, opening }),
  };
  return { binding, opening };
}

export async function verifyKnowledgeBinding(value: unknown, expectedContext: KnowledgeBindingContext, opening: KnowledgeOpening): Promise<unknown> {
  const snapshot = JSON.parse(canonical({ value, expectedContext }, MAX_KNOWLEDGE_ENVELOPE_BYTES)) as { value: unknown; expectedContext: unknown };
  const binding = v.parse(knowledgeBindingSchema, snapshot.value);
  const context = v.parse(bindingContextSchema, snapshot.expectedContext);
  const parsed = v.parse(strictFields({ blinding: hash, value: v.unknown() }), JSON.parse(canonical(opening, MAX_KNOWLEDGE_OPENING_BYTES)));
  if (canonicalJson(binding.context) !== canonicalJson(context)) throw new Error('knowledge_binding_context_mismatch');
  if (binding.digest !== await digest({ domain: 'backrooms.knowledge.binding.v1', context, opening: parsed })) throw new Error('knowledge_binding_mismatch');
  return parsed.value;
}

/** Portable release selection; native authority must authenticate every binding. */
export const KNOWLEDGE_RELEASE_VERSION = 'backrooms.knowledge.release-selection.v1' as const;
const releasePartySchema = strictFields({ ownerId: identifier, projectId: identifier });
const releaseSourceSchema = strictFields({ ownerId: identifier, projectId: identifier, roomId: hash });
const releaseRecipientSchema = strictFields({ ownerId: identifier, projectId: identifier, audienceId: identifier });
const releasePurposeSchema = v.picklist(['derive', 'evaluate', 'retrieve', 'review']);
const releaseRightsFields = {
  ownerId: identifier,
  rightsDecision: bindingFor('policy'),
  license: v.nullable(bindingFor('license')),
  attribution: bindingFor('evidence'),
};
const selectionFields = {
  selectionId: identifier,
  ...releaseRightsFields,
  dependencies: v.pipe(v.array(identifier), v.maxLength(128)),
};
const selectionSchema = v.variant('kind', [
  strictFields({ ...selectionFields, kind: v.literal('knowledge'), revision: revisionReferenceSchema, content: bindingFor('content'), sourcePolicy: bindingFor('policy') }),
  strictFields({ ...selectionFields, kind: v.literal('asset'), object: bindingFor('artifact') }),
  strictFields({ ...selectionFields, kind: v.literal('workflow'), libraryId: identifier, revision: u64, definition: bindingFor('artifact') }),
  strictFields({ ...selectionFields, kind: v.literal('agent_definition'), definitionId: identifier, revision: u64, definition: bindingFor('artifact') }),
]);
export const KNOWLEDGE_RELEASE_EXCLUSIONS = [
  'balances', 'credentials', 'leases', 'liabilities', 'live_jobs', 'payer_authority', 'pending_effects',
  'positions', 'reservations', 'resident_identities', 'sessions',
] as const;
export const knowledgeReleaseSelectionSchema = strictFields({
  schemaVersion: v.literal(KNOWLEDGE_RELEASE_VERSION),
  authority: v.literal('context_only'),
  releaseId: identifier,
  source: releaseSourceSchema,
  recipient: releaseRecipientSchema,
  purpose: releasePurposeSchema,
  grant: bindingFor('policy'),
  releaseDecision: bindingFor('policy'),
  issuedAt: u64,
  expiresAt: u64,
  forkMode: v.picklist(['team_workflow', 'accepted_knowledge']),
  childState: v.literal('inactive'),
  selection: v.pipe(v.array(selectionSchema), v.minLength(1), v.maxLength(128)),
  exclusions: v.pipe(v.array(v.picklist(KNOWLEDGE_RELEASE_EXCLUSIONS)), v.length(KNOWLEDGE_RELEASE_EXCLUSIONS.length)),
});
export type KnowledgeReleaseSelection = v.InferOutput<typeof knowledgeReleaseSelectionSchema>;
export type KnowledgeReleaseItem = v.InferOutput<typeof selectionSchema>;
export type KnowledgeReleaseRecord = Extract<KnowledgeReleaseItem, { kind: 'knowledge' }>;

export function decodeKnowledgeReleaseSelection(input: unknown): KnowledgeReleaseSelection {
  canonical(input, MAX_KNOWLEDGE_ENVELOPE_BYTES);
  const release = v.parse(knowledgeReleaseSelectionSchema, input);
  if (BigInt(release.issuedAt) >= BigInt(release.expiresAt)) throw new Error('release_invalid_window');
  if (canonicalJson(release.exclusions) !== canonicalJson(KNOWLEDGE_RELEASE_EXCLUSIONS)) throw new Error('release_invalid_exclusions');
  assertSortedSet(release.selection.map(item => item.selectionId));
  const byId = new Map(release.selection.map(item => [item.selectionId, item]));
  const semanticIds = release.selection.map(item => {
    if (item.kind === 'knowledge') {
      if (item.revision.roomId !== release.source.roomId) throw new Error('release_source_room_mismatch');
      return [item.kind, item.revision.roomId, item.revision.recordId, item.revision.revision];
    }
    if (item.kind === 'workflow') return [item.kind, item.libraryId, item.revision];
    if (item.kind === 'agent_definition') return [item.kind, item.definitionId, item.revision];
    return [item.kind, item.object.digest];
  });
  assertUnique(semanticIds);
  if (release.forkMode === 'team_workflow' && release.selection.some(item => item.kind === 'knowledge')) throw new Error('release_template_has_knowledge');
  if (release.forkMode === 'accepted_knowledge' && !release.selection.some(item => item.kind === 'knowledge')) throw new Error('release_missing_knowledge');
  if (release.forkMode === 'team_workflow' && !release.selection.some(item => item.kind === 'workflow' || item.kind === 'agent_definition')) throw new Error('release_missing_definition');
  for (const item of release.selection) {
    assertSortedSet(item.dependencies);
    if (item.dependencies.some(id => !byId.has(id))) throw new Error('release_missing_dependency');
  }
  const done = new Set<string>(), active = new Set<string>();
  function visit(id: string): void {
    if (done.has(id)) return;
    if (active.has(id)) throw new Error('release_cyclic_dependency');
    active.add(id);
    for (const dependency of byId.get(id)!.dependencies) visit(dependency);
    active.delete(id);
    done.add(id);
  }
  for (const id of byId.keys()) visit(id);
  return release;
}
export function encodeKnowledgeReleaseSelection(input: unknown): string {
  return canonicalJson(decodeKnowledgeReleaseSelection(input));
}
export function decodeCanonicalKnowledgeReleaseSelection(input: string | Uint8Array<ArrayBuffer>): KnowledgeReleaseSelection {
  if ((typeof input === 'string' ? utf8(input).byteLength : input.byteLength) > MAX_KNOWLEDGE_ENVELOPE_BYTES) throw new Error('knowledge_encoding_too_large');
  const text = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
  const release = decodeKnowledgeReleaseSelection(JSON.parse(text));
  if (canonicalJson(release) !== text) throw new Error('knowledge_noncanonical_encoding');
  return release;
}
export function knowledgeReleaseSigningBytes(input: unknown): Uint8Array<ArrayBuffer> {
  return utf8(`backrooms.knowledge.release-selection.signature.v1\n${encodeKnowledgeReleaseSelection(input)}`);
}

/**
 * Check the selected opening against the exact accepted envelope, NOT a current
 * mutable parent pointer. This proves binding/declared constraints only. The
 * native adapter still authenticates source ownership, acceptance, grant, all
 * rights/dependencies and correction state before any release or child commit.
 */
export async function verifyReleasedKnowledge(
  input: unknown, selectionId: string, opening: KnowledgeOpening, now: string,
): Promise<KnowledgeEnvelope> {
  const release = decodeKnowledgeReleaseSelection(input);
  const instant = BigInt(v.parse(u64, now));
  if (instant < BigInt(release.issuedAt) || instant >= BigInt(release.expiresAt)) throw new Error('release_outside_window');
  const item = release.selection.find(value => value.selectionId === selectionId);
  if (!item || item.kind !== 'knowledge') throw new Error('release_not_selected');
  const envelope = decodeKnowledgeEnvelope(await verifyKnowledgeBinding(item.revision.binding, item.revision.binding.context, opening));
  const { record, rights } = envelope;
  if (record.roomId !== item.revision.roomId || record.recordId !== item.revision.recordId || record.revision !== item.revision.revision ||
      canonicalJson(record.content.binding) !== canonicalJson(item.content) || canonicalJson(rights.policy) !== canonicalJson(item.sourcePolicy) ||
      canonicalJson(rights.license) !== canonicalJson(item.license)) throw new Error('release_revision_mismatch');
  if (!rights.audience.includes(release.recipient.audienceId) || !rights.purposes.includes(release.purpose) ||
      (rights.expiresAt !== null && instant >= BigInt(rights.expiresAt)) ||
      (rights.retainUntil !== null && instant >= BigInt(rights.retainUntil)) ||
      record.lifecycle.state !== 'retained') throw new Error('release_declared_rights_refused');
  return envelope;
}

export const knowledgeReceivingReviewSchema = strictFields({
  schemaVersion: v.literal('backrooms.knowledge.receiving-review.v1'),
  authority: v.literal('context_only'),
  release: bindingFor('artifact'),
  recipient: releasePartySchema,
  operationId: identifier,
  childId: identifier,
  candidate: bindingFor('artifact'),
  predecessor: v.nullable(revisionReferenceSchema),
  review: bindingFor('evidence'),
  acceptance: v.nullable(bindingFor('evidence')),
  decision: v.picklist(['pending', 'accepted', 'refused']),
  authorityDecision: v.nullable(bindingFor('policy')),
  childState: v.literal('inactive'),
});
export type KnowledgeReceivingReview = v.InferOutput<typeof knowledgeReceivingReviewSchema>;
export function decodeKnowledgeReceivingReview(input: unknown): KnowledgeReceivingReview {
  canonical(input, MAX_KNOWLEDGE_ENVELOPE_BYTES);
  const result = v.parse(knowledgeReceivingReviewSchema, input);
  if (result.decision === 'accepted' ? (!result.acceptance || !result.authorityDecision) : result.acceptance !== null) {
    throw new Error('receiving_acceptance_mismatch');
  }
  if (result.acceptance && canonicalJson(result.acceptance) === canonicalJson(result.review)) throw new Error('receiving_review_is_not_acceptance');
  return result;
}

/** A recipient-local notice; never publish a descendant graph or overwrite a historical receipt. */
export const knowledgeCorrectionNoticeSchema = strictFields({
  schemaVersion: v.literal('backrooms.knowledge.correction-notice.v1'),
  authority: v.literal('context_only'),
  noticeId: identifier,
  release: bindingFor('artifact'),
  affected: revisionReferenceSchema,
  replacement: v.nullable(revisionReferenceSchema),
  kind: v.picklist(['superseded', 'retracted']),
  reason: bindingFor('evidence'),
  authorityDecision: bindingFor('policy'),
  recordedAt: u64,
});
export type KnowledgeCorrectionNotice = v.InferOutput<typeof knowledgeCorrectionNoticeSchema>;
export function decodeKnowledgeCorrectionNotice(input: unknown): KnowledgeCorrectionNotice {
  canonical(input, MAX_KNOWLEDGE_ENVELOPE_BYTES);
  const result = v.parse(knowledgeCorrectionNoticeSchema, input);
  if ((result.kind === 'superseded') !== (result.replacement !== null)) throw new Error('correction_replacement_mismatch');
  const next = result.replacement;
  if (next && next.roomId === result.affected.roomId && next.recordId === result.affected.recordId &&
      BigInt(next.revision) <= BigInt(result.affected.revision)) throw new Error('correction_nonforward_replacement');
  return result;
}

/** Bind the recipient's receipt or correction to the complete immutable release. */
async function verifyReleaseReference(binding: KnowledgeBinding, release: KnowledgeReleaseSelection, opening: KnowledgeOpening): Promise<void> {
  const value = await verifyKnowledgeBinding(binding, { purpose: 'artifact', id: release.releaseId }, opening);
  if (encodeKnowledgeReleaseSelection(value) !== encodeKnowledgeReleaseSelection(release)) throw new Error('release_reference_mismatch');
}
export async function verifyKnowledgeReceivingReview(
  input: unknown, releaseInput: unknown, opening: KnowledgeOpening,
): Promise<KnowledgeReceivingReview> {
  const result = decodeKnowledgeReceivingReview(input), release = decodeKnowledgeReleaseSelection(releaseInput);
  if (result.recipient.ownerId !== release.recipient.ownerId || result.recipient.projectId !== release.recipient.projectId) throw new Error('receiving_recipient_mismatch');
  await verifyReleaseReference(result.release, release, opening);
  return result;
}
export async function verifyKnowledgeCorrectionNotice(
  input: unknown, releaseInput: unknown, opening: KnowledgeOpening,
): Promise<KnowledgeCorrectionNotice> {
  const result = decodeKnowledgeCorrectionNotice(input), release = decodeKnowledgeReleaseSelection(releaseInput);
  if (!release.selection.some(item => item.kind === 'knowledge' && canonicalJson(item.revision) === canonicalJson(result.affected))) throw new Error('correction_not_selected');
  await verifyReleaseReference(result.release, release, opening);
  return result;
}

/**
 * Private openings for an exact selected object. A knowledge record retains
 * its original v1 content encoding. Asset and definition bindings open to the
 * versioned byte descriptor, never a parsed or reserialized approximation.
 */
const releaseOpeningSchema = strictFields({ blinding: hash, value: v.unknown() });
const releaseObjectOpeningsSchema = v.variant('kind', [
  strictFields({ kind: v.literal('knowledge'), revision: releaseOpeningSchema, content: releaseOpeningSchema }),
  strictFields({ kind: v.literal('artifact'), object: releaseOpeningSchema }),
]);
export type KnowledgeReleaseObjectOpenings = v.InferOutput<typeof releaseObjectOpeningsSchema>;
export type VerifiedReleasedObject = VerifiedKnowledgeReleaseBytes & { selectionId: string };

/**
 * Verify the exact selected raw bytes and return the coordinator's byte pins.
 * The caller MUST separately authenticate the manifest, original acceptance,
 * object ownership and current recipient rights and enforce aggregate limits.
 * Descriptor validity never authorizes release, use or execution.
 */
export async function verifyReleasedObjectBytes(
  input: unknown, selectionId: string, openings: unknown, inputBytes: Uint8Array, now: string,
): Promise<VerifiedReleasedObject> {
  const release = decodeKnowledgeReleaseSelection(input);
  const instant = BigInt(v.parse(u64, now));
  if (instant < BigInt(release.issuedAt) || instant >= BigInt(release.expiresAt)) throw new Error('release_outside_window');
  const item = release.selection.find(value => value.selectionId === selectionId);
  if (!item) throw new Error('release_not_selected');
  const bytes = snapshotReleaseBytes(inputBytes);
  const selected = v.parse(releaseObjectOpeningsSchema, JSON.parse(canonical(openings, 2 * MAX_KNOWLEDGE_OPENING_BYTES + 256)));
  let descriptor: KnowledgeReleaseBytesDescriptor;
  if (item.kind === 'knowledge') {
    if (selected.kind !== 'knowledge') throw new Error('release_object_opening_kind');
    const envelope = await verifyReleasedKnowledge(release, selectionId, selected.revision, now);
    const value = await verifyKnowledgeBinding(item.content, item.content.context, selected.content);
    const media = envelope.record.content.mediaType;
    if (media === 'text/plain') {
      if (typeof value !== 'string') throw new Error('release_object_encoding_unsupported');
      descriptor = await describeReleaseBytes(media, utf8(value));
    } else if (media === 'application/json') {
      descriptor = await describeReleaseBytes(media, utf8(canonicalJson(value)));
    } else {
      descriptor = decodeReleaseBytesDescriptor(value);
      if (descriptor.mediaType !== media) throw new Error('release_object_media_mismatch');
    }
  } else {
    if (selected.kind !== 'artifact') throw new Error('release_object_opening_kind');
    const binding = item.kind === 'asset' ? item.object : item.definition;
    const value = await verifyKnowledgeBinding(binding, binding.context, selected.object);
    descriptor = decodeReleaseBytesDescriptor(value);
    if (item.kind !== 'asset' && descriptor.mediaType !== 'application/json') throw new Error('release_object_media_mismatch');
  }
  return { selectionId, ...await verifyReleaseBytes(descriptor, bytes) };
}
