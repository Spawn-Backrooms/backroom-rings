import { assertDigest, base64, canonicalJson, digest, digestBytes, utf8 } from '../client/codec.js';
import {
  encodeKnowledgeReleaseSelection, verifyKnowledgeCorrectionNotice,
  type KnowledgeBinding, type KnowledgeOpening, type KnowledgeReleaseSelection, type VerifiedReleasedObject,
} from '../client/knowledge.js';
import {
  openKnowledgeDelivery, sealKnowledgeDelivery,
  type DeliveryScope, type KnowledgeDeliveryPacket,
} from '../client/knowledge-release-delivery.js';
import { checkKnowledgeEpoch, type CurrentEpochObservation, type KnowledgeEpochUse } from '../experiments/knowledge-epoch-policy.js';
import { EncryptedSqliteRecords } from './records.js';

/** Installed by the local authenticated control plane, never taken from a delivered packet. */
export interface DeliveryAuthority {
  scope: DeliveryScope;
  observations: CurrentEpochObservation[];
}

interface AuthorityEntry extends DeliveryAuthority {
  correctionDigest: string | null;
  invalidatedGrantEpoch: string;
  recipientKeyDigests: string[];
}

export interface KnowledgeDeliveryReceipt {
  scope: DeliveryScope;
  packetSha256: string;
  attestationSha256: string;
  ciphertextSha256: string;
  expiresAt: string;
  authorizationVersion: number;
  authorizedUsesSha256: string;
  objects: { selectionId: string; sha256: string }[];
}

export interface RetrievedKnowledgePreference {
  source: KnowledgeReleaseSelection['source'];
  recipient: KnowledgeReleaseSelection['recipient'];
  operationId: string;
  releaseId: string;
  selectionId: string;
  purpose: 'retrieve';
  mediaType: 'text/plain';
  manifestSha256: string;
  /** Blinded reference to the complete authenticated revision. */
  revisionBindingDigest: string;
  /** SHA-256 of the exact UTF-8 text bytes. */
  objectSha256: string;
  text: string;
}

interface Original {
  receipt: KnowledgeDeliveryReceipt;
  packet: KnowledgeDeliveryPacket;
}

/** Host-resolved action and exact requested records. Authenticate the actor before constructing this input. */
export interface KnowledgeDeliveryRequest {
  scope: DeliveryScope;
  uses: KnowledgeEpochUse[];
}

type SealOptions = Omit<Parameters<typeof sealKnowledgeDelivery>[0], 'scope' | 'now'>;
type OpenOptions = Omit<Parameters<typeof openKnowledgeDelivery>[0], 'scope' | 'packet' | 'now'>;

function denied(): never { throw new Error('delivery_authority_denied'); }
function authorityKey(manifest: string): string {
  assertDigest(manifest);
  return 'delivery/authority/' + manifest;
}
async function operationKey(side: 'source' | 'recipient', operationId: string): Promise<string> {
  return 'delivery/' + side + '/' + await digest(operationId);
}

function allowed(request: KnowledgeDeliveryRequest, entry: AuthorityEntry, now: string): boolean {
  const { scope, uses } = request;
  const observations = entry.observations;
  if (entry.correctionDigest !== null || canonicalJson(entry.scope) !== canonicalJson(scope) ||
      !uses.length || uses.length > 128 || uses.length !== observations.length) return false;
  const ids = new Set(uses.map(use => use.selectionId));
  if (ids.size !== uses.length || new Set(observations.map(o => o.use.selectionId)).size !== uses.length) return false;
  const principal = uses[0]!;
  return uses.every(use => {
    const current = observations.find(o => o.use.selectionId === use.selectionId);
    return use.operation === 'read' &&
      use.actorId === principal.actorId && use.installationId === principal.installationId && use.roomId === principal.roomId &&
      use.grantId === principal.grantId && use.grantEpoch === principal.grantEpoch && use.ownerId === scope.recipient.ownerId && use.projectId === scope.recipient.projectId &&
      use.audienceId === scope.recipient.audienceId &&
      use.purpose === scope.purpose && use.releaseDigest === scope.manifestSha256 &&
      checkKnowledgeEpoch(use, current, now) === 'allow';
  });
}

function attestationDigest(attested: SealOptions['attested']): Promise<string> {
  const { canonicalRelease, evidence } = attested;
  return digest({ canonicalRelease, evidence: { ...evidence,
    ed25519: base64(Uint8Array.from(evidence.ed25519)), mlDsa65: base64(Uint8Array.from(evidence.mlDsa65)) } });
}

function exactObjects(uses: KnowledgeEpochUse[], objects: KnowledgeDeliveryReceipt['objects']): void {
  if (uses.length !== objects.length || !uses.every(use => objects.some(object =>
    object.selectionId === use.selectionId && object.sha256 === use.recordDigest))) denied();
}

/** One encrypted database per independently controlled host. These methods are host-local capabilities. */
export class KnowledgeDeliveryJournal {
  constructor(private readonly records: EncryptedSqliteRecords, private readonly now = () => String(Date.now())) {}

  /** CAS version starts at zero. A terminal correction is retained for every rewrap of this immutable manifest. */
  async setAuthority(authority: DeliveryAuthority, expectedVersion: number | null): Promise<number> {
    const next = structuredClone(authority);
    const key = authorityKey(next.scope.manifestSha256);
    if (!next.observations.length || next.observations.length > 128 ||
        new Set(next.observations.map(o => o.use.selectionId)).size !== next.observations.length) denied();
    // An inactive observation invalidates its grant epoch, including across intermediate unknown states.
    const invalidated = next.observations.filter(o => o.membership === 'removed' || o.state === 'revoked')
      .reduce((max, o) => BigInt(o.use.grantEpoch) > max ? BigInt(o.use.grantEpoch) : max, 0n);
    const recipientKeyDigest = await digest(next.scope.recipientKey);
    const current = await this.records.read<AuthorityEntry>(key);
    if (expectedVersion === null && !current) {
      if (await this.records.create(key, { ...next, correctionDigest: null, invalidatedGrantEpoch: String(invalidated), recipientKeyDigests: [recipientKeyDigest] })) return 0;
    } else if (current && expectedVersion === current.version) {
      if (next.observations.length !== current.value.observations.length) denied();
      const invalidatedGrantEpoch = String(invalidated > BigInt(current.value.invalidatedGrantEpoch) ? invalidated : current.value.invalidatedGrantEpoch);
      for (const observation of next.observations) {
        const old = current.value.observations.find(o => o.use.selectionId === observation.use.selectionId);
        if (!old) denied();
        for (const epoch of ['grantEpoch', 'policyEpoch', 'keyEpoch'] as const) {
          if (BigInt(observation.use[epoch]) < BigInt(old.use[epoch])) denied();
        }
        if (observation.membership === 'active' && observation.state === 'current' &&
            BigInt(observation.use.grantEpoch) <= BigInt(current.value.invalidatedGrantEpoch)) denied();
      }
      const prior = current.value.scope;
      if (next.scope.operationId === prior.operationId) {
        if (canonicalJson(next.scope) !== canonicalJson(prior)) denied();
      } else if (next.scope.predecessorOperationId !== prior.operationId) denied();
      const rotated = next.scope.recipientKey !== prior.recipientKey;
      if (rotated ? BigInt(next.scope.recipientEpoch) <= BigInt(prior.recipientEpoch)
        : next.scope.recipientEpoch !== prior.recipientEpoch) denied();
      const recipientKeyDigests = current.value.recipientKeyDigests;
      if (rotated) {
        if (recipientKeyDigests.includes(recipientKeyDigest)) denied();
        recipientKeyDigests.push(recipientKeyDigest);
      }
      if (await this.records.replace(key, expectedVersion, { ...next, correctionDigest: current.value.correctionDigest, invalidatedGrantEpoch, recipientKeyDigests })) return expectedVersion + 1;
    }
    throw new Error('delivery_authority_changed');
  }

  /** The decision binding comes from the local authenticated correction authority. */
  async correct(manifestSha256: string, expectedVersion: number, release: KnowledgeReleaseSelection,
    notice: unknown, opening: KnowledgeOpening, authorizedDecision: KnowledgeBinding): Promise<number> {
    const key = authorityKey(manifestSha256);
    const manifest = structuredClone(release), candidate = structuredClone(notice);
    const referenceOpening = structuredClone(opening), decision = structuredClone(authorizedDecision);
    if (await digestBytes(utf8(encodeKnowledgeReleaseSelection(manifest))) !== manifestSha256) denied();
    const correction = await verifyKnowledgeCorrectionNotice(candidate, manifest, referenceOpening);
    if (canonicalJson(decision) !== canonicalJson(correction.authorityDecision)) denied();
    const valueDigest = await digest(correction);
    const row = await this.records.read<AuthorityEntry>(key);
    if (!row) denied();
    if (row.value.correctionDigest === valueDigest) return row.version;
    if (row.value.correctionDigest !== null || row.version !== expectedVersion ||
        !await this.records.replace(key, expectedVersion, { ...row.value, correctionDigest: valueDigest })) {
      throw new Error('delivery_authority_changed');
    }
    return expectedVersion + 1;
  }

  private async gate(request: KnowledgeDeliveryRequest) {
    const key = authorityKey(request.scope.manifestSha256);
    const row = await this.records.read<AuthorityEntry>(key);
    if (!row || !allowed(request, row.value, this.now())) denied();
    return {
      key, version: row.version,
      permits: (expiresAt: string) => {
        const now = this.now();
        return allowed(request, row.value, now) && BigInt(now) < BigInt(expiresAt);
      },
    };
  }

  private async predecessor(side: 'source' | 'recipient', scope: DeliveryScope, attestationSha256: string): Promise<void> {
    if (scope.predecessorOperationId === null) return;
    if (scope.predecessorOperationId === scope.operationId) denied();
    const prior = await this.receipt(side, scope.predecessorOperationId);
    if (!prior || prior.scope.manifestSha256 !== scope.manifestSha256 || prior.attestationSha256 !== attestationSha256) throw new Error('delivery_predecessor_mismatch');
  }

  /** Retain randomized ciphertext before returning it. Concurrent sealers converge on the first committed packet. */
  async prepare(input: KnowledgeDeliveryRequest, options: SealOptions): Promise<KnowledgeDeliveryPacket> {
    const request = structuredClone(input);
    const { scope } = request;
    const gate = await this.gate(request);
    const key = await operationKey('source', scope.operationId);
    const existing = await this.records.read<Original>(key);
    const objects = structuredClone(options.objects), attested = structuredClone(options.attested);
    const attestationSha256 = await attestationDigest(attested);
    await this.predecessor('source', scope, attestationSha256);
    const descriptors = await Promise.all(objects.map(async object =>
      ({ selectionId: object.selectionId, sha256: await digestBytes(Uint8Array.from(object.bytes)) })));
    exactObjects(request.uses, descriptors);
    if (await digestBytes(utf8(attested.canonicalRelease)) !== scope.manifestSha256) denied();
    if (!existing) {
      const packet = await sealKnowledgeDelivery({ ...options, attested, objects, scope, now: this.now() });
      // sealKnowledgeDelivery authenticated this exact canonical release and its committed object bytes.
      const release: KnowledgeReleaseSelection = JSON.parse(attested.canonicalRelease);
      const receipt = { scope, attestationSha256, objects: descriptors, packetSha256: await digest(packet),
        authorizationVersion: gate.version, authorizedUsesSha256: await digest(request.uses),
        ciphertextSha256: await digestBytes(Uint8Array.from(Buffer.from(packet.ciphertext, 'base64'))), expiresAt: release.expiresAt };
      await this.records.createWhileCurrent(key, { packet, receipt }, gate.key, gate.version, () => gate.permits(receipt.expiresAt));
    }
    const original = existing ?? await this.records.read<Original>(key);
    if (!original) denied();
    const { receipt, packet } = original.value;
    if (canonicalJson(receipt.scope) !== canonicalJson(scope)) throw new Error('delivery_operation_conflict');
    exactObjects(request.uses, receipt.objects);
    if (!this.records.isCurrent(gate.key, gate.version) || !gate.permits(receipt.expiresAt)) denied();
    return packet;
  }

  private async authorizedOpening(request: KnowledgeDeliveryRequest, packet: KnowledgeDeliveryPacket, options: OpenOptions) {
    const { scope } = request;
    const gate = await this.gate(request);
    const opened = await openKnowledgeDelivery({ ...options, packet, scope, now: this.now() });
    const attestationSha256 = await attestationDigest(opened.attested);
    await this.predecessor('recipient', scope, attestationSha256);
    const objects = opened.objects.map(({ selectionId, sha256 }) => ({ selectionId, sha256 }));
    exactObjects(request.uses, objects);
    if (!this.records.isCurrent(gate.key, gate.version) || !gate.permits(opened.release.expiresAt)) denied();
    return { gate, opened, attestationSha256, objects };
  }

  /** Check a proposed correction under current local consent, before retiring its predecessor or retaining a receipt. */
  async inspectRelease(input: KnowledgeDeliveryRequest, incoming: KnowledgeDeliveryPacket, options: OpenOptions): Promise<KnowledgeReleaseSelection> {
    const result = await this.authorizedOpening(structuredClone(input), structuredClone(incoming), options);
    return result.opened.release;
  }

  /** Receive into the private store; the historical receipt contains only identifiers and digests. */
  async receive(input: KnowledgeDeliveryRequest, incoming: KnowledgeDeliveryPacket, options: OpenOptions): Promise<KnowledgeDeliveryReceipt> {
    const request = structuredClone(input), packet = structuredClone(incoming);
    const { scope } = request;
    const key = await operationKey('recipient', scope.operationId);
    const { gate, opened, attestationSha256, objects } = await this.authorizedOpening(request, packet, options);
    const receipt = { scope, attestationSha256, packetSha256: await digest(packet), ciphertextSha256: opened.ciphertextSha256,
      authorizationVersion: gate.version, authorizedUsesSha256: await digest(request.uses),
      expiresAt: opened.release.expiresAt, objects };
    await this.records.createWhileCurrent(key, { packet, receipt }, gate.key, gate.version, () => gate.permits(receipt.expiresAt));
    const original = await this.records.read<Original>(key);
    if (!original || !this.records.isCurrent(gate.key, gate.version) || !gate.permits(receipt.expiresAt)) denied();
    if (original.value.receipt.packetSha256 !== receipt.packetSha256 || canonicalJson(original.value.receipt.scope) !== canonicalJson(scope)) throw new Error('delivery_operation_conflict');
    return original.value.receipt;
  }

  private async useCurrent<T>(input: KnowledgeDeliveryRequest, options: OpenOptions,
    project: (opened: Awaited<ReturnType<typeof openKnowledgeDelivery>>) => T): Promise<T> {
    const request = structuredClone(input);
    const gate = await this.gate(request);
    const row = await this.records.read<Original>(await operationKey('recipient', request.scope.operationId));
    if (!row || canonicalJson(request.scope) !== canonicalJson(row.value.receipt.scope)) denied();
    const opened = await openKnowledgeDelivery({ ...options, packet: row.value.packet, scope: request.scope, now: this.now() });
    exactObjects(request.uses, opened.objects);
    const result = project(opened);
    if (!this.records.isCurrent(gate.key, gate.version) || !gate.permits(opened.validUntil)) denied();
    return result;
  }

  /** Deliver verified selected bytes to this authenticated caller under a newly resolved read decision. */
  use(input: KnowledgeDeliveryRequest, options: OpenOptions): Promise<VerifiedReleasedObject[]> {
    return this.useCurrent(input, options, opened => opened.objects);
  }

  /** Read one authenticated preference as recipient context. The receiving owner decides local acceptance separately. */
  async readPreference(input: KnowledgeDeliveryRequest, selectionId: string, options: OpenOptions): Promise<RetrievedKnowledgePreference> {
    if (input.scope.purpose !== 'retrieve' || !input.uses.some(use => use.selectionId === selectionId)) denied();
    return this.useCurrent<RetrievedKnowledgePreference>(input, { ...options, expectedPreferenceSelectionId: selectionId }, opened => {
      const selection = opened.release.selection.find(item => item.selectionId === selectionId);
      const object = opened.objects.find(item => item.selectionId === selectionId);
      if (selection?.kind !== 'knowledge' || object?.mediaType !== 'text/plain') return denied();
      return {
        source: opened.release.source, recipient: opened.release.recipient, operationId: opened.scope.operationId,
        releaseId: opened.release.releaseId, selectionId, purpose: 'retrieve', mediaType: 'text/plain',
        manifestSha256: opened.scope.manifestSha256, revisionBindingDigest: selection.revision.binding.digest,
        objectSha256: object.sha256, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(object.bytes),
      };
    });
  }

  /** Host-local audit access. Never returns ciphertext, openings, or selected bytes. */
  async receipt(side: 'source' | 'recipient', operationId: string): Promise<KnowledgeDeliveryReceipt | undefined> {
    return (await this.records.read<Original>(await operationKey(side, operationId)))?.value.receipt;
  }
}
