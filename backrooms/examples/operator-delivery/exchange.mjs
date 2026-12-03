/** Offline, single-operator commands for a synthetic knowledge-delivery acceptance run. */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { Decrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption';
import * as sdk from '../../dist/client/index.js';
import {
  knowledgeDeliverySigningBytes,
  openKnowledgeDelivery,
} from '../../dist/client/knowledge-release-delivery.js';
import { ReferenceHost } from '../../dist/reference-host/index.js';

const VERSION = 'backrooms.operator-exchange.v1';
const DOMAIN = VERSION + '.witness\n';
const sampleText = (corrected) =>
  corrected ? 'Prefer a written, numbered handoff.\n' : 'Prefer a written handoff.\n';
const sampleBytes = (plan) => sdk.utf8(sampleText(plan.kind === 'correction'));
const selected = 'public-sample';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (value) => hash(sdk.canonicalJson(value));
const same = (a, b) => sdk.canonicalJson(a) === sdk.canonicalJson(b);
function check(ok, message) {
  if (!ok) throw Error(message);
}
function pin(text) {
  check(typeof text === 'string' && /^[a-f0-9]{64}$/.test(text), 'expected a 32-byte lowercase hex pin');
}
function identifier(text) {
  check(
    typeof text === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(text),
    'invalid operator or installation identifier',
  );
}
function roleName(role) {
  check(role === 'source' || role === 'recipient', 'expected source or recipient');
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const der = (text) => Buffer.from(text, 'base64');

async function readJson(path) {
  const f = await open(path, 'r');
  try {
    const stat = await f.stat();
    check(stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024, 'invalid qualification file size');
    const buffer = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < buffer.length) {
      const { bytesRead } = await f.read(buffer, pos, buffer.length - pos);
      check(bytesRead > 0, 'incomplete qualification file');
      pos += bytesRead;
    }
    check((await f.read(Buffer.alloc(1), 0, 1)).bytesRead === 0, 'qualification file changed size');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } finally {
    await f.close();
  }
}

async function coreAt(path) {
  const dir = join(resolve(path), 'protocol/spawn-backend/src/backroom-privacy');
  const core = await import(pathToFileURL(join(dir, 'knowledge-release-verify.ts')));
  const files = [
    join(dir, 'knowledge-release-verify.ts'),
    join(dir, 'knowledge-release-profile.ts'),
    fileURLToPath(import.meta.url),
    ...[
      'client/knowledge-release-delivery.js',
      'client/knowledge-release-attestation.js',
      'reference-host/knowledge-delivery.js',
    ].map((name) => fileURLToPath(new URL('../../dist/' + name, import.meta.url))),
  ];
  const codeSha256 = digest(await Promise.all(files.map(async (path) => hash(await readFile(path)))));
  return { ...core, codeSha256 };
}

async function withHost(dir, fn) {
  const host = await ReferenceHost.open({
    directory: join(resolve(dir), 'operator-delivery-v1'),
    transport: {
      request: async () => {
        throw Error('unexpected network call');
      },
    },
  });
  try {
    return await fn(host);
  } finally {
    await host.close();
  }
}
async function retain(host, key, create) {
  const prior = await host.records.read(key);
  if (prior) return prior.value;
  const value = await create();
  if (await host.records.create(key, value)) return value;
  const winner = await host.records.read(key);
  check(winner, 'concurrent enrollment failed');
  return winner.value;
}
const localKey = 'qualification/operator-v1';
async function local(host, role) {
  const row = await host.records.read(localKey);
  check(row?.value.card.role === role, 'wrong or uninitialized local operator role');
  return row.value;
}
function encodeEvidence(e) {
  return { ...e, ed25519: b64(e.ed25519), mlDsa65: b64(e.mlDsa65) };
}
function decodeEvidence(e) {
  return { ...e, ed25519: der(e.ed25519), mlDsa65: der(e.mlDsa65) };
}
function binding(card) {
  return {
    issuerId: card.operator,
    installationId: card.installation,
    keyEpoch: 1,
    ed25519KeyId: 'qualification-ed25519',
    mlDsa65KeyId: 'qualification-ml-dsa-65',
  };
}
function trusted(card) {
  return { binding: binding(card), ed25519PublicKey: der(card.ed25519), mlDsa65PublicKey: der(card.mlDsa65) };
}
function signer(core, own) {
  const key = (encoded) => createPrivateKey({ key: der(encoded), format: 'der', type: 'pkcs8' });
  const ed = key(own.ed25519),
    ml = key(own.mlDsa65);
  return {
    dualReleaseSigningBytes: core.dualReleaseSigningBytes,
    signEd25519: (b) => sign(null, b, ed),
    signMlDsa65: (b) => sign(null, b, ml),
  };
}
function cardPair(source, recipient) {
  check(
    source.version === VERSION &&
      recipient.version === VERSION &&
      source.role === 'source' &&
      recipient.role === 'recipient',
    'invalid operator cards',
  );
  for (const c of [source, recipient]) {
    identifier(c.operator);
    identifier(c.installation);
  }
  check(
    source.operator !== recipient.operator &&
      source.installation !== recipient.installation &&
      source.ed25519 !== recipient.ed25519 &&
      source.mlDsa65 !== recipient.mlDsa65,
    'distinct operator enrollments required',
  );
}
async function initialize(dir, role, operator, installation) {
  roleName(role);
  identifier(operator);
  identifier(installation);
  return withHost(dir, async (host) => {
    const own = await retain(host, localKey, async () => {
      const ed = generateKeyPairSync('ed25519'),
        ml = generateKeyPairSync('ml-dsa-65');
      const pub = (pair) => b64(pair.publicKey.export({ format: 'der', type: 'spki' }));
      const priv = (pair) => b64(pair.privateKey.export({ format: 'der', type: 'pkcs8' }));
      const identity = role === 'recipient' ? await generateHybridIdentity() : null;
      const card = {
        version: VERSION,
        role,
        operator,
        installation,
        ed25519: pub(ed),
        mlDsa65: pub(ml),
        recipientKey: identity ? await identityToRecipient(identity) : null,
      };
      return { card, identity, ed25519: priv(ed), mlDsa65: priv(ml) };
    });
    check(
      own.card.role === role && own.card.operator === operator && own.card.installation === installation,
      'local enrollment conflict',
    );
    return own.card;
  });
}

function parties(source, recipient) {
  return {
    source: {
      ownerId: source.operator,
      projectId: source.installation,
      roomId: digest(['qualification-room', source.installation]),
    },
    recipient: {
      ownerId: recipient.operator,
      projectId: recipient.installation,
      audienceId: 'qualification-audience',
    },
  };
}
async function sample(source, recipient, challenge, previous = null) {
  const bind = (purpose, id, value) => sdk.createKnowledgeBinding({ purpose, id }, value);
  const policy = (await bind('policy', 'qual-grant', 'explicit synthetic preference transfer')).binding;
  const recordId = 'synthetic-preference',
    revision = previous ? '1' : '0',
    partiesHere = parties(source, recipient);
  const content = await bind('content', selected, sampleText(!!previous));
  const evidence = (await bind('evidence', 'qual-owner-review', 'operator sample')).binding;
  const original = (await bind('artifact', recordId, 'synthetic source observation')).binding;
  const createdAt = String(Date.now()),
    expiresAt = String(Number(createdAt) + 86400000);
  const roomId = partiesHere.source.roomId;
  const envelope = {
    schemaVersion: sdk.KNOWLEDGE_SCHEMA_VERSION,
    authority: 'context_only',
    record: {
      kind: 'preference',
      roomId,
      recordId,
      revision,
      previousRevision: previous,
      createdAt,
      content: { mediaType: 'text/plain', binding: content.binding },
      sources: [{ kind: 'artifact', artifact: original }],
      provenance: { producerId: source.operator, derivedFrom: [] },
      lifecycle: { state: 'retained' },
    },
    rights: {
      policy,
      audience: [partiesHere.recipient.audienceId],
      purposes: ['evaluate'],
      license: null,
      expiresAt,
      retainUntil: null,
    },
    evaluation: {
      ownerAcceptance: {
        kind: 'owner_acceptance',
        decision: 'accepted',
        subject: { roomId, recordId, revision, contentCommitment: content.binding.digest },
        evaluatorId: source.operator,
        recordedAt: createdAt,
        receipt: evidence,
        authority: policy,
      },
      deterministicChecks: [],
      modelOpinions: [],
      externalAcceptances: [],
    },
  };
  const sealed = await bind('record_revision', recordId + '-' + revision, envelope);
  const release = {
    schemaVersion: sdk.KNOWLEDGE_RELEASE_VERSION,
    authority: 'context_only',
    releaseId: 'qualification-' + challenge,
    ...partiesHere,
    purpose: 'evaluate',
    grant: policy,
    releaseDecision: policy,
    issuedAt: createdAt,
    expiresAt,
    forkMode: 'accepted_knowledge',
    childState: 'inactive',
    selection: [
      {
        kind: 'knowledge',
        selectionId: selected,
        dependencies: [],
        ownerId: source.operator,
        rightsDecision: policy,
        license: null,
        attribution: evidence,
        revision: { roomId, recordId, revision, binding: sealed.binding },
        content: content.binding,
        sourcePolicy: policy,
      },
    ],
    exclusions: [...sdk.KNOWLEDGE_RELEASE_EXCLUSIONS],
  };
  return { release, openings: { kind: 'knowledge', content: content.opening, revision: sealed.opening } };
}
function scopeFor(plan) {
  return {
    operationId: 'qualification-' + plan.challenge,
    predecessorOperationId: null,
    recipientKey: plan.recipient.recipientKey,
    recipientEpoch: plan.kind === 'correction' ? '2' : '1',
    grantId: 'qual-grant',
    releaseId: 'qualification-' + plan.challenge,
    ...parties(plan.source, plan.recipient),
    purpose: 'evaluate',
    manifestSha256: plan.manifestSha256,
  };
}
function localRequest(plan, side) {
  const scope = scopeFor(plan);
  const use = {
    version: 'backrooms.knowledge.epoch-policy.v1',
    ownerId: scope.recipient.ownerId,
    projectId: scope.recipient.projectId,
    roomId: digest(['qualification-local-room', plan[side].installation]),
    actorId: plan[side].operator,
    installationId: plan[side].installation,
    grantId: 'local-qualification-grant',
    audienceId: scope.recipient.audienceId,
    selectionId: selected,
    releaseDigest: scope.manifestSha256,
    recordDigest: hash(sampleBytes(plan)),
    purpose: scope.purpose,
    operation: 'read',
    grantEpoch: '1',
    policyEpoch: '1',
    keyEpoch: plan.kind === 'correction' ? '2' : '1',
    recordEpoch: plan.kind === 'correction' ? '2' : '1',
  };
  return { scope, uses: [use] };
}
async function authorize(journal, req, deadline) {
  // A retry can use the originally installed grant. It can never overwrite a revocation or correction.
  const observations = req.uses.map((use) => ({
    use,
    state: 'current',
    membership: 'active',
    correction: 'current',
    expiresAt: deadline,
    historyReadEpochs: [],
  }));
  try {
    await journal.setAuthority({ scope: req.scope, observations }, null);
  } catch (e) {
    if (e.message !== 'delivery_authority_changed') throw e;
  }
}
function signedFields(side, plan, receipt, sourceWitness) {
  return {
    version: VERSION,
    side,
    planSha256: digest(plan),
    scopeSha256: digest(receipt.scope),
    packetSha256: receipt.packetSha256,
    ciphertextSha256: receipt.ciphertextSha256,
    attestationSha256: receipt.attestationSha256,
    objects: receipt.objects,
    authorizationVersion: receipt.authorizationVersion,
    authorizedUsesSha256: receipt.authorizedUsesSha256,
    sourceWitnessSha256: sourceWitness ? digest(sourceWitness) : null,
    lifecycle:
      plan.kind === 'correction'
        ? side === 'recipient'
          ? 'superseded_old_use_denied_old_key_refused'
          : 'superseded'
        : 'initial',
  };
}
async function witness(host, core, own, plan, receipt, sourceWitness = null) {
  const fields = signedFields(own.card.role, plan, receipt, sourceWitness);
  const retained = await retain(host, 'qualification/witness/' + plan.challenge, async () => {
    const signature = await sdk.signKnowledgeReleasePayload(
      sdk.utf8(DOMAIN + sdk.canonicalJson(fields)),
      binding(own.card),
      signer(core, own),
    );
    return { fields, evidence: encodeEvidence(signature) };
  });
  check(same(retained.fields, fields), 'conflicting retained qualification');
  return retained;
}
function verifyWitness(core, card, witness) {
  const r = core.verifyDualRelease({
    payload: sdk.utf8(DOMAIN + sdk.canonicalJson(witness.fields)),
    evidence: decodeEvidence(witness.evidence),
    trustedBinding: trusted(card),
  });
  check(r.ok === true, 'invalid ' + card.role + ' qualification signatures');
}
function inspect(core, offer, challenge, sourcePin, recipientPin, planPin) {
  for (const p of [challenge, sourcePin, recipientPin, planPin]) pin(p);
  const { plan, packet, sourceWitness } = offer;
  cardPair(plan.source, plan.recipient);
  check(
    plan.version === VERSION &&
      plan.challenge === challenge &&
      plan.codeSha256 === core.codeSha256 &&
      digest(plan.source) === sourcePin &&
      digest(plan.recipient) === recipientPin &&
      digest(plan) === planPin,
    'qualification pins or challenge mismatch',
  );
  pin(plan.manifestSha256);
  check(
    (plan.kind === 'initial' && plan.previous === null) ||
      (plan.kind === 'correction' &&
        plan.previous?.challenge !== challenge &&
        /^[a-f0-9]{64}$/.test(plan.previous?.ackSha256)),
    'invalid lifecycle',
  );
  const f = sourceWitness.fields,
    scope = scopeFor(plan);
  check(
    f.version === VERSION &&
      f.side === 'source' &&
      f.lifecycle === (plan.kind === 'correction' ? 'superseded' : 'initial') &&
      f.sourceWitnessSha256 === null &&
      f.planSha256 === planPin &&
      f.scopeSha256 === digest(scope) &&
      f.packetSha256 === digest(packet) &&
      f.ciphertextSha256 === hash(der(packet.ciphertext)) &&
      same(f.objects, [{ selectionId: selected, sha256: hash(sampleBytes(plan)) }]),
    'source receipt mismatch',
  );
  pin(f.attestationSha256);
  pin(f.authorizedUsesSha256);
  check(
    Number.isSafeInteger(f.authorizationVersion) && f.authorizationVersion >= 0,
    'invalid source authorization version',
  );
  verifyWitness(core, plan.source, sourceWitness);
  const signedDelivery = core.verifyDualRelease({
    payload: knowledgeDeliverySigningBytes(scope, f.ciphertextSha256),
    evidence: decodeEvidence(packet.evidence),
    trustedBinding: trusted(plan.source),
  });
  check(signedDelivery.ok === true, 'invalid original delivery signatures');
  return scope;
}
async function getLocal(host, key) {
  const row = await host.records.read(key);
  check(row, 'required local original missing');
  return row.value;
}
async function rotate(dir, challenge) {
  pin(challenge);
  return withHost(dir, async (host) => {
    const own = await local(host, 'recipient'),
      original = await getLocal(host, 'qualification/accepted/' + challenge);
    check(original.plan.kind === 'initial', 'expected an initial admission');
    const next = await retain(host, 'qualification/rotation/' + challenge, async () => {
      const identity = await generateHybridIdentity();
      return { identity, card: { ...own.card, recipientKey: await identityToRecipient(identity) } };
    });
    return next.card;
  });
}
function priorReference(offer, ack) {
  return {
    challenge: offer.plan.challenge,
    planSha256: digest(offer.plan),
    ackSha256: digest(ack),
    sourceWitnessSha256: digest(offer.sourceWitness),
    manifestSha256: offer.plan.manifestSha256,
    ciphertextSha256: offer.sourceWitness.fields.ciphertextSha256,
  };
}
function checkRotation(previous, updated) {
  check(
    previous.recipient.recipientKey !== updated.recipient.recipientKey &&
      same({ ...previous.recipient, recipientKey: updated.recipient.recipientKey }, updated.recipient) &&
      same(previous.source, updated.source) &&
      previous.challenge !== updated.challenge &&
      previous.kind === 'initial' &&
      updated.kind === 'correction',
    'invalid rotation lineage',
  );
}
async function supersede(host, side, oldOffer, oldRelease, nextRelease) {
  const old = oldRelease.selection[0],
    fresh = nextRelease.selection[0],
    key = 'qualification/correction/' + oldOffer.plan.challenge;
  check(
    old.kind === 'knowledge' &&
      fresh.kind === 'knowledge' &&
      old.revision.roomId === fresh.revision.roomId &&
      old.revision.recordId === fresh.revision.recordId &&
      old.revision.revision === '0' &&
      fresh.revision.revision === '1',
    'invalid corrected revision',
  );
  const command = await retain(host, key, async () => {
    const ref = await sdk.createKnowledgeBinding({ purpose: 'artifact', id: oldRelease.releaseId }, oldRelease);
    return {
      opening: ref.opening,
      notice: {
        schemaVersion: 'backrooms.knowledge.correction-notice.v1',
        authority: 'context_only',
        noticeId: 'supersede-' + oldOffer.plan.challenge,
        release: ref.binding,
        affected: old.revision,
        replacement: fresh.revision,
        kind: 'superseded',
        reason: fresh.attribution,
        authorityDecision: oldRelease.releaseDecision,
        recordedAt: String(Date.now()),
      },
    };
  });
  check(same(command.notice.replacement, fresh.revision), 'competing correction');
  const journal = host.knowledgeDeliveries(),
    receipt = await journal.receipt(side, scopeFor(oldOffer.plan).operationId);
  check(
    receipt && receipt.attestationSha256 === oldOffer.sourceWitness.fields.attestationSha256,
    'local original receipt mismatch',
  );
  await journal.correct(
    oldOffer.plan.manifestSha256,
    receipt.authorizationVersion,
    oldRelease,
    command.notice,
    command.opening,
    oldRelease.releaseDecision,
  );
}
function openingOptions(core, plan, identity) {
  return {
    identity,
    trustedKeys: { ...trusted(plan.source), source: scopeFor(plan).source },
    verifyDualRelease: core.verifyDualRelease,
  };
}
async function send(core, dir, recipient, recipientPin, challenge, oldChallenge = null, oldAck = null) {
  pin(challenge);
  pin(recipientPin);
  check(digest(recipient) === recipientPin, 'recipient card pin mismatch');
  return withHost(dir, async (host) => {
    const own = await local(host, 'source'),
      source = own.card;
    cardPair(source, recipient);
    let oldOffer = null,
      oldData = null;
    if (oldChallenge !== null) {
      pin(oldChallenge);
      oldOffer = await getLocal(host, 'qualification/sent/' + oldChallenge);
      verify(
        core,
        oldOffer,
        oldAck,
        oldChallenge,
        digest(source),
        digest(oldOffer.plan.recipient),
        digest(oldOffer.plan),
      );
      oldData = await getLocal(host, 'qualification/selection/' + oldChallenge);
    }
    const previous = oldOffer ? priorReference(oldOffer, oldAck) : null;
    const data = await retain(host, 'qualification/selection/' + challenge, async () => {
      const { release, openings } = await sample(
        source,
        recipient,
        challenge,
        oldData?.release.selection[0].revision,
      );
      const signed = await sdk.attestKnowledgeReleaseSelection(release, binding(source), signer(core, own));
      return {
        recipientPin,
        previous,
        release,
        openings,
        attested: { canonicalRelease: signed.canonicalRelease, evidence: encodeEvidence(signed.evidence) },
      };
    });
    check(data.recipientPin === recipientPin && same(data.previous, previous), 'challenge already assigned');
    const { release, openings, attested } = data;
    const plan = {
      version: VERSION,
      kind: previous ? 'correction' : 'initial',
      previous,
      challenge,
      source,
      recipient,
      codeSha256: core.codeSha256,
      manifestSha256: hash(attested.canonicalRelease),
      expiresAt: release.expiresAt,
    };
    if (oldOffer) {
      checkRotation(oldOffer.plan, plan);
      await supersede(host, 'source', oldOffer, oldData.release, release);
    }
    const req = localRequest(plan, 'source'),
      journal = host.knowledgeDeliveries();
    await authorize(journal, req, plan.expiresAt);
    const packet = await journal.prepare(req, {
      attested: { ...attested, evidence: decodeEvidence(attested.evidence) },
      objects: [{ selectionId: selected, bytes: sampleBytes(plan), openings }],
      signer: signer(core, own),
      trustedKeys: { ...trusted(source), source: req.scope.source },
      verifyDualRelease: core.verifyDualRelease,
    });
    const receipt = await journal.receipt('source', req.scope.operationId);
    return retain(host, 'qualification/sent/' + challenge, async () => ({
      plan,
      packet,
      sourceWitness: await witness(host, core, own, plan, receipt),
    }));
  });
}
async function receive(core, dir, offer, challenge, sourcePin, planPin, allowCorrection = false) {
  return withHost(dir, async (host) => {
    const own = await local(host, 'recipient'),
      plan = offer.plan;
    check(plan.kind === (allowCorrection ? 'correction' : 'initial'), 'explicit correction command required');
    if (allowCorrection) pin(plan.previous?.challenge);
    const rotated = allowCorrection
      ? await getLocal(host, 'qualification/rotation/' + plan.previous.challenge)
      : null;
    const recipient = rotated?.card ?? own.card;
    inspect(core, offer, challenge, sourcePin, digest(recipient), planPin);
    const req = localRequest(plan, 'recipient'),
      journal = host.knowledgeDeliveries(),
      material = openingOptions(core, plan, rotated?.identity ?? own.identity);
    const prior = allowCorrection
      ? await getLocal(host, 'qualification/accepted/' + plan.previous.challenge)
      : null;
    if (prior) {
      checkRotation(prior.plan, plan);
      check(same(priorReference(prior, prior.ack), plan.previous), 'original receiver acknowledgment mismatch');
      check(BigInt(Date.now()) < BigInt(prior.plan.expiresAt), 'original qualification expired before correction');
    }
    material.expectedKnowledgePredecessor = {
      selectionId: selected,
      previousRevision: prior?.release.selection[0].revision ?? null,
    };
    await authorize(journal, req, plan.expiresAt);
    const release = await journal.inspectRelease(req, offer.packet, material);
    if (prior) {
      const oldMaterial = openingOptions(core, prior.plan, own.identity);
      const d = new Decrypter();
      d.addIdentity(own.identity);
      let oldKeyRefused = false;
      try {
        await d.decrypt(der(offer.packet.ciphertext));
      } catch (e) {
        if (!/no identity matched/i.test(e.message)) throw e;
        oldKeyRefused = true;
      }
      check(oldKeyRefused, 'retired identity still opens corrected delivery');
      await supersede(host, 'recipient', prior, prior.release, release);
      let oldUseRefused = false;
      try {
        await journal.use(localRequest(prior.plan, 'recipient'), oldMaterial);
      } catch (e) {
        if (e.message !== 'delivery_authority_denied') throw e;
        oldUseRefused = true;
      }
      check(oldUseRefused, 'superseded original still admissible');
    }
    const receipt = await journal.receive(req, offer.packet, material),
      objects = await journal.use(req, material);
    check(
      objects.length === 1 &&
        objects[0].selectionId === selected &&
        Buffer.from(objects[0].bytes).equals(sampleBytes(plan)),
      'wrong admitted sample',
    );
    const ack = await witness(host, core, own, plan, receipt, offer.sourceWitness);
    await retain(host, 'qualification/accepted/' + challenge, async () => ({ ...offer, release, ack }));
    return ack;
  });
}
function verify(core, offer, ack, challenge, sourcePin, recipientPin, planPin) {
  inspect(core, offer, challenge, sourcePin, recipientPin, planPin);
  const { fields: f } = ack,
    source = offer.sourceWitness.fields;
  check(
    f.version === VERSION &&
      f.side === 'recipient' &&
      f.lifecycle ===
        (offer.plan.kind === 'correction' ? 'superseded_old_use_denied_old_key_refused' : 'initial') &&
      f.sourceWitnessSha256 === digest(offer.sourceWitness),
    'recipient reference mismatch',
  );
  for (const k of [
    'planSha256',
    'scopeSha256',
    'packetSha256',
    'ciphertextSha256',
    'attestationSha256',
    'objects',
  ])
    check(same(f[k], source[k]), 'recipient receipt mismatch');
  pin(f.authorizedUsesSha256);
  check(
    Number.isSafeInteger(f.authorizationVersion) && f.authorizationVersion >= 0,
    'invalid recipient authorization version',
  );
  verifyWitness(core, offer.plan.recipient, ack);
  return {
    version: VERSION,
    verdict: 'matching_signed_operator_receipts',
    challenge,
    lifecycle: f.lifecycle,
    sourceCardSha256: sourcePin,
    recipientCardSha256: recipientPin,
    planSha256: planPin,
    packetSha256: f.packetSha256,
    attestationSha256: f.attestationSha256,
    objects: f.objects,
  };
}

export async function main([cmd, ...args]) {
  if (cmd === 'challenge' && args.length === 0) return randomBytes(32).toString('hex');
  if (cmd === 'pin' && args.length === 1) return digest(await readJson(args[0]));
  if (cmd === 'plan-pin' && args.length === 1) return digest((await readJson(args[0])).plan);
  if (cmd === 'init' && args.length === 4) return initialize(...args);
  if (cmd === 'send' && args.length === 5)
    return send(await coreAt(args[0]), args[1], await readJson(args[2]), args[3], args[4]);
  if (cmd === 'receive' && args.length === 6)
    return receive(await coreAt(args[0]), args[1], await readJson(args[2]), args[3], args[4], args[5]);
  if (cmd === 'rotate' && args.length === 2) return rotate(...args);
  if (cmd === 'send-correction' && args.length === 7)
    return send(
      await coreAt(args[0]),
      args[1],
      await readJson(args[2]),
      args[3],
      args[4],
      args[5],
      await readJson(args[6]),
    );
  if (cmd === 'receive-correction' && args.length === 6)
    return receive(await coreAt(args[0]), args[1], await readJson(args[2]), args[3], args[4], args[5], true);
  if (cmd === 'verify-chain' && args.length === 12) {
    const [
      corePath,
      initialPath,
      ackPath,
      updatePath,
      updatedAckPath,
      firstChallenge,
      secondChallenge,
      sourcePin,
      firstRecipient,
      secondRecipient,
      firstPlan,
      secondPlan,
    ] = args;
    const core = await coreAt(corePath),
      initial = await readJson(initialPath),
      ack = await readJson(ackPath),
      update = await readJson(updatePath);
    const first = verify(core, initial, ack, firstChallenge, sourcePin, firstRecipient, firstPlan);
    const next = verify(
      core,
      update,
      await readJson(updatedAckPath),
      secondChallenge,
      sourcePin,
      secondRecipient,
      secondPlan,
    );
    checkRotation(initial.plan, update.plan);
    check(same(priorReference(initial, ack), update.plan.previous), 'wrong original evidence chain');
    return { verdict: 'matching_signed_correction_chain', first, next };
  }
  if (cmd === 'verify' && args.length === 7)
    return verify(await coreAt(args[0]), await readJson(args[1]), await readJson(args[2]), ...args.slice(3));
  throw Error(
    'usage: see examples/operator-delivery/README.md for rotation and correction commands; challenge | pin CARD | plan-pin OFFER | init DIR ROLE OPERATOR INSTALLATION | send CORE DIR RECIPIENT_CARD RECIPIENT_PIN CHALLENGE | receive CORE DIR OFFER CHALLENGE SOURCE_PIN PLAN_PIN | verify CORE OFFER ACK CHALLENGE SOURCE_PIN RECIPIENT_PIN PLAN_PIN',
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const value = await main(process.argv.slice(2));
    console.log(typeof value === 'string' ? value : JSON.stringify(value));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
