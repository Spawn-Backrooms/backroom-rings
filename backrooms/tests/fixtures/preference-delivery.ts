import {
  attestKnowledgeReleaseSelection,
  createKnowledgeBinding,
  describeReleaseBytes,
  KNOWLEDGE_RELEASE_EXCLUSIONS,
  KNOWLEDGE_RELEASE_VERSION,
  KNOWLEDGE_SCHEMA_VERSION,
  utf8,
  type KnowledgeEnvelope,
  type KnowledgeReleaseSelection,
  type KnowledgeRevisionReference,
  type KnowledgeReleaseMediaType,
} from '../../client/index.js';
import type { DeliveryScope } from '../../client/knowledge-release-delivery.js';
import type { DeliveryAuthority, KnowledgeDeliveryRequest } from '../../reference-host/knowledge-delivery.js';
import { deliveryFixtureCustody, sha256 } from './knowledge-delivery.js';

type Custody = Awaited<ReturnType<typeof deliveryFixtureCustody>>;
type FixtureOptions = {
  text?: string;
  kind?: 'preference' | 'observation';
  mediaType?: KnowledgeReleaseMediaType;
  purpose?: 'retrieve' | 'evaluate';
  rightsPurposes?: ('retrieve' | 'evaluate')[];
  rightsExpiresAt?: string;
  retainUntil?: string;
  operationId?: string;
  previousRevision?: KnowledgeRevisionReference;
  custody?: Custody;
};

export async function preferenceDeliveryFixture(options: FixtureOptions = {}) {
  const custody = options.custody ?? (await deliveryFixtureCustody({
    ownerId: 'example-issuer', projectId: 'example-origin', roomId: 'a'.repeat(64),
  }));
  const { signer, trustedKeys, verifyDualRelease, identity } = custody;
  const source = trustedKeys.source;
  const recipient = { ownerId: 'recipient-owner', projectId: 'recipient-project', audienceId: 'handoff-audience' };
  const operationId = options.operationId ?? 'retrieve-preference-1';
  const selectionId = 'handoff-preference';
  const text = options.text ?? 'Prefer a written handoff.\n';
  const purpose = options.purpose ?? 'retrieve';
  const mediaType = options.mediaType ?? 'text/plain';
  const now = String(Date.now());
  const expiresAt = String(Number(now) + 86400000);
  const policy = (
    await createKnowledgeBinding({ purpose: 'policy', id: 'source-grant' }, 'recipient access for this purpose')
  ).binding;
  const acceptance = (
    await createKnowledgeBinding({ purpose: 'evidence', id: 'source-review' }, 'synthetic source acceptance')
  ).binding;
  const original = (
    await createKnowledgeBinding({ purpose: 'artifact', id: 'source-observation' }, 'synthetic sample')
  ).binding;
  const bytes = utf8(mediaType === 'application/json' ? JSON.stringify(text) : text);
  const value = mediaType === 'application/octet-stream' ? await describeReleaseBytes(mediaType, bytes) : text;
  const content = await createKnowledgeBinding({ purpose: 'content', id: selectionId }, value);
  const previousRevision = options.previousRevision ?? null;
  const revision = previousRevision === null ? '0' : String(BigInt(previousRevision.revision) + 1n);
  const subject = {
    roomId: source.roomId,
    recordId: 'preference-record',
    revision,
    contentCommitment: content.binding.digest,
  };
  const envelope: KnowledgeEnvelope = {
    schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    authority: 'context_only',
    record: {
      kind: options.kind ?? 'preference',
      roomId: subject.roomId,
      recordId: subject.recordId,
      revision,
      previousRevision,
      createdAt: now,
      content: { mediaType, binding: content.binding },
      sources: [{ kind: 'artifact', artifact: original }],
      provenance: { producerId: source.ownerId, derivedFrom: [] },
      lifecycle: { state: 'retained' },
    },
    rights: {
      policy,
      audience: [recipient.audienceId],
      purposes: options.rightsPurposes ?? [purpose],
      license: null,
      expiresAt: options.rightsExpiresAt ?? expiresAt,
      retainUntil: options.retainUntil ?? null,
    },
    evaluation: {
      ownerAcceptance: {
        kind: 'owner_acceptance',
        decision: 'accepted',
        subject,
        evaluatorId: source.ownerId,
        recordedAt: now,
        receipt: acceptance,
        authority: policy,
      },
      deterministicChecks: [],
      modelOpinions: [],
      externalAcceptances: [],
    },
  };
  const sealed = await createKnowledgeBinding({ purpose: 'record_revision', id: 'record-' + revision }, envelope);
  const revisionRef = { roomId: source.roomId, recordId: subject.recordId, revision, binding: sealed.binding };
  const release: KnowledgeReleaseSelection = {
    schemaVersion: KNOWLEDGE_RELEASE_VERSION,
    authority: 'context_only',
    releaseId: 'release-' + operationId,
    source,
    recipient,
    purpose,
    grant: policy,
    releaseDecision: policy,
    issuedAt: now,
    expiresAt,
    forkMode: 'accepted_knowledge',
    childState: 'inactive',
    selection: [
      {
        kind: 'knowledge',
        selectionId,
        dependencies: [],
        ownerId: source.ownerId,
        rightsDecision: policy,
        license: null,
        attribution: acceptance,
        revision: revisionRef,
        content: content.binding,
        sourcePolicy: policy,
      },
    ],
    exclusions: [...KNOWLEDGE_RELEASE_EXCLUSIONS],
  };
  const attested = await attestKnowledgeReleaseSelection(release, trustedKeys.binding, signer);
  const scope: DeliveryScope = {
    source,
    recipient,
    purpose,
    releaseId: release.releaseId,
    grantId: policy.context.id,
    operationId,
    predecessorOperationId: null,
    recipientEpoch: '1',
    recipientKey: custody.scope.recipientKey,
    manifestSha256: sha256(attested.canonicalRelease),
  };
  const request: KnowledgeDeliveryRequest = {
    scope,
    uses: [
      {
        version: 'backrooms.knowledge.epoch-policy.v1',
        ownerId: recipient.ownerId,
        projectId: recipient.projectId,
        roomId: 'b'.repeat(64),
        actorId: 'recipient-user',
        installationId: 'recipient-installation',
        grantId: 'local-grant',
        audienceId: recipient.audienceId,
        selectionId,
        releaseDigest: scope.manifestSha256,
        recordDigest: sha256(bytes),
        purpose,
        operation: 'read',
        grantEpoch: '1',
        policyEpoch: '1',
        keyEpoch: '1',
        recordEpoch: '1',
      },
    ],
  };
  const authority: DeliveryAuthority = {
    scope,
    observations: request.uses.map((use) => ({
      use,
      state: 'current',
      membership: 'active',
      correction: 'current',
      expiresAt,
      historyReadEpochs: [],
    })),
  };
  const objects = [
    {
      selectionId,
      bytes,
      openings: { kind: 'knowledge' as const, revision: sealed.opening, content: content.opening },
    },
  ];
  return {
    scope,
    identity,
    signer,
    trustedKeys,
    verifyDualRelease,
    attested,
    objects,
    now,
    request,
    authority,
    release,
    envelope,
    revisionRef,
    selectionId,
    text,
  };
}

export async function preferenceCorrection(
  first: Awaited<ReturnType<typeof preferenceDeliveryFixture>>,
  replacement?: Awaited<ReturnType<typeof preferenceDeliveryFixture>>,
) {
  const ref = await createKnowledgeBinding({ purpose: 'artifact', id: first.release.releaseId }, first.release);
  const authorizedDecision = first.release.releaseDecision;
  const notice = {
    schemaVersion: 'backrooms.knowledge.correction-notice.v1' as const,
    authority: 'context_only' as const,
    noticeId: 'correct-' + first.scope.operationId,
    release: ref.binding,
    affected: first.revisionRef,
    replacement: replacement?.revisionRef ?? null,
    kind: replacement ? ('superseded' as const) : ('retracted' as const),
    reason: first.envelope.evaluation.ownerAcceptance.receipt,
    authorityDecision: authorizedDecision,
    recordedAt: first.now,
  };
  return {
    manifestSha256: first.scope.manifestSha256,
    expectedVersion: 0,
    release: first.release,
    notice,
    opening: ref.opening,
    authorizedDecision,
  };
}
