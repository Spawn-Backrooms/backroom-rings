import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createKnowledgeBinding, decodeCanonicalKnowledgeReleaseSelection, decodeKnowledgeReleaseSelection,
  encodeKnowledgeReleaseSelection, decodeKnowledgeReceivingReview, verifyKnowledgeReceivingReview,
  verifyKnowledgeCorrectionNotice, decodeKnowledgeCorrectionNotice, verifyReleasedKnowledge,
  KNOWLEDGE_RELEASE_VERSION, KNOWLEDGE_RELEASE_EXCLUSIONS,
} from '../client/knowledge.js';
import type { KnowledgeEnvelope, KnowledgeReleaseSelection, KnowledgeBindingContext } from '../client/knowledge.js';

const source = JSON.parse(await readFile(new URL('./fixtures/knowledge-v1.vectors.json', import.meta.url), 'utf8')).baseEnvelope as KnowledgeEnvelope;
interface Change { path: (string | number)[]; value?: unknown; valueFrom?: 'workflowOnly' | 'first' | 'alias' }
interface Vector { id: string; changes: Change[] }
const vectors = JSON.parse(await readFile(new URL('./fixtures/knowledge-release-v1.vectors.json', import.meta.url), 'utf8')) as { valid: Vector[]; invalid: Vector[] };
const now = '1795435202000';
async function bound(purpose: KnowledgeBindingContext['purpose'], id: string, value: unknown) {
  return (await createKnowledgeBinding({ purpose, id }, value)).binding;
}
async function fixture() {
  const envelope = structuredClone(source);
  const revision = await createKnowledgeBinding({ purpose: 'record_revision', id: 'record-001-r0' }, envelope);
  const rights = {
    ownerId: 'donor-owner',
    rightsDecision: await bound('policy', 'rights-decision', 'synthetic-current-decision'),
    license: envelope.rights.license,
    attribution: envelope.evaluation.ownerAcceptance.receipt,
  };
  const release: KnowledgeReleaseSelection = {
    schemaVersion: KNOWLEDGE_RELEASE_VERSION, authority: 'context_only', releaseId: 'release-001',
    source: { ownerId: 'donor-owner', projectId: 'project-a', roomId: envelope.record.roomId },
    recipient: { ownerId: 'recipient-owner', projectId: 'project-b', audienceId: 'owner-001' },
    purpose: 'derive', grant: await bound('policy', 'grant', 'synthetic-grant'),
    releaseDecision: await bound('policy', 'release-decision', 'synthetic-release'),
    issuedAt: '1795435201000', expiresAt: '1795435300000', forkMode: 'accepted_knowledge', childState: 'inactive',
    exclusions: [...KNOWLEDGE_RELEASE_EXCLUSIONS],
    selection: [
      { ...rights, kind: 'knowledge', selectionId: 'a-record', dependencies: [],
        revision: { roomId: envelope.record.roomId, recordId: envelope.record.recordId, revision: envelope.record.revision, binding: revision.binding },
        content: envelope.record.content.binding, sourcePolicy: envelope.rights.policy },
      { ...rights, kind: 'workflow', selectionId: 'b-workflow', dependencies: [], libraryId: 'existing-library-entry', revision: '3',
        definition: await bound('artifact', 'workflow-v3', { steps: ['select', 'review'] }) },
    ],
  };
  return { envelope, release, opening: revision.opening };
}
function changed(release: KnowledgeReleaseSelection, vector: Vector): unknown {
  const first = structuredClone(release.selection[0]!);
  const replacement = {
    workflowOnly: [structuredClone(release.selection[1]!)], first, alias: { ...first, selectionId: 'b-workflow' },
  };
  const copy = structuredClone(release);
  for (const change of vector.changes) {
    let parent: unknown = copy;
    for (const key of change.path.slice(0, -1)) parent = (parent as Record<string | number, unknown>)[key];
    Object.defineProperty(parent, change.path.at(-1)!, {
      value: change.valueFrom ? replacement[change.valueFrom] : change.value, enumerable: true, configurable: true, writable: true,
    });
  }
  return copy;
}

for (const vector of vectors.valid) test(`release positive: ${vector.id}`, async () => {
  const { release } = await fixture();
  const input = changed(release, vector);
  assert.deepEqual(decodeCanonicalKnowledgeReleaseSelection(encodeKnowledgeReleaseSelection(input)), input);
});
for (const vector of vectors.invalid) test(`release negative: ${vector.id}`, async () => {
  const { release } = await fixture();
  assert.throws(() => decodeKnowledgeReleaseSelection(changed(release, vector)));
});

test('selected accepted revision remains frozen when parent changes; missing/corrupt openings fail', async () => {
  const { release, opening, envelope } = await fixture();
  const original = structuredClone(envelope);
  envelope.rights.audience = ['new-owner'];
  envelope.record.recordId = 'changed-parent';
  assert.deepEqual(await verifyReleasedKnowledge(release, 'a-record', opening, now), original);
  await assert.rejects(verifyReleasedKnowledge(release, 'missing', opening, now), /release_not_selected/);
  await assert.rejects(verifyReleasedKnowledge(release, 'a-record', { ...opening, value: envelope }, now), /knowledge_binding_mismatch/);
  await assert.rejects(verifyReleasedKnowledge(release, 'a-record', { ...opening, blinding: '0'.repeat(64) }, now), /knowledge_binding_mismatch/);
  await assert.rejects(verifyReleasedKnowledge(release, 'a-record', { blinding: opening.blinding, value: null }, now));
  await assert.rejects(verifyReleasedKnowledge(release, 'a-record', opening, release.expiresAt), /release_outside_window/);
  const substituted = structuredClone(release);
  substituted.recipient.audienceId = 'unapproved-recipient';
  await assert.rejects(verifyReleasedKnowledge(substituted, 'a-record', opening, now), /release_declared_rights_refused/);
  const item = substituted.selection[0]!;
  if (item.kind !== 'knowledge') throw new Error('fixture');
  item.sourcePolicy = await bound('policy', 'other-policy', 'changed');
  await assert.rejects(verifyReleasedKnowledge(substituted, 'a-record', opening, now), /release_revision_mismatch/);
});
test('canonical release wire rejects alternate representation and duplicate keys', async () => {
  const { release } = await fixture();
  const encoded = encodeKnowledgeReleaseSelection(release);
  assert.throws(() => decodeCanonicalKnowledgeReleaseSelection(encoded + '\n'));
  assert.throws(() => decodeCanonicalKnowledgeReleaseSelection(encoded.replace('"authority":"context_only"', '"authority":"context_only","authority":"context_only"')));
});
test('receiving review cannot substitute for acceptance or cross-owner receipt', async () => {
  const { release } = await fixture();
  const ref = await createKnowledgeBinding({ purpose: 'artifact', id: release.releaseId }, release);
  const review = await bound('evidence', 'critic', 'supports');
  const receipt = {
    schemaVersion: 'backrooms.knowledge.receiving-review.v1', authority: 'context_only', release: ref.binding,
    recipient: { ownerId: release.recipient.ownerId, projectId: release.recipient.projectId },
    operationId: 'operation-001', childId: 'child-001', candidate: await bound('artifact', 'candidate', 'exact-candidate'),
    predecessor: null, review, acceptance: null, decision: 'pending', authorityDecision: null, childState: 'inactive',
  };
  assert.equal((await verifyKnowledgeReceivingReview(receipt, release, ref.opening)).decision, 'pending');
  assert.throws(() => decodeKnowledgeReceivingReview({ ...receipt, decision: 'accepted' }), /receiving_acceptance_mismatch/);
  assert.throws(() => decodeKnowledgeReceivingReview({ ...receipt, decision: 'accepted', acceptance: review, authorityDecision: release.releaseDecision }), /receiving_review_is_not_acceptance/);
  const accepted = { ...receipt, decision: 'accepted', acceptance: await bound('evidence', 'recipient-acceptance', 'synthetic-acceptance'), authorityDecision: await bound('policy', 'recipient-authority', 'synthetic-local-authority') };
  assert.equal((await verifyKnowledgeReceivingReview(accepted, release, ref.opening)).childState, 'inactive');
  await assert.rejects(verifyKnowledgeReceivingReview({ ...accepted, recipient: { ...accepted.recipient, ownerId: 'other' } }, release, ref.opening), /receiving_recipient_mismatch/);
  await assert.rejects(verifyKnowledgeReceivingReview(accepted, { ...release, purpose: 'review' }, ref.opening), /release_reference_mismatch/);
});
test('correction targets exact released revision and preserves historic release bytes', async () => {
  const { release } = await fixture();
  const ref = await createKnowledgeBinding({ purpose: 'artifact', id: release.releaseId }, release);
  const before = encodeKnowledgeReleaseSelection(release);
  const item = release.selection[0]!;
  if (item.kind !== 'knowledge') throw new Error('fixture');
  const notice = {
    schemaVersion: 'backrooms.knowledge.correction-notice.v1', authority: 'context_only', noticeId: 'notice-001',
    release: ref.binding, affected: item.revision, replacement: null, kind: 'retracted',
    reason: await bound('evidence', 'reason', 'synthetic-correction'), authorityDecision: release.releaseDecision,
    recordedAt: now,
  };
  assert.equal((await verifyKnowledgeCorrectionNotice(notice, release, ref.opening)).kind, 'retracted');
  assert.equal(encodeKnowledgeReleaseSelection(release), before);
  assert.throws(() => decodeKnowledgeCorrectionNotice({ ...notice, kind: 'superseded' }), /correction_replacement_mismatch/);
  assert.throws(() => decodeKnowledgeCorrectionNotice({ ...notice, kind: 'superseded', replacement: item.revision }), /correction_nonforward_replacement/);
  await assert.rejects(verifyKnowledgeCorrectionNotice({ ...notice, affected: { ...item.revision, recordId: 'other' } }, release, ref.opening), /correction_not_selected/);
  assert.throws(() => decodeKnowledgeCorrectionNotice({ ...notice, descendants: ['other-private-child'] }));
});
