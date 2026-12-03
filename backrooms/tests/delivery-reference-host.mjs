/** Run after building Rings: node tests/delivery-reference-host.mjs /path/to/spawn-core */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Decrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption';
import * as sdk from '../dist/client/index.js';
import { sealKnowledgeDelivery } from '../dist/client/knowledge-release-delivery.js';
import { digestBytes, utf8 } from '../dist/client/codec.js';
import { ReferenceHost } from '../dist/reference-host/index.js';

const here = fileURLToPath(import.meta.url),
  root = dirname(dirname(here)),
  now = '1795435202000';
const binding = {
  issuerId: 'source-owner',
  installationId: 'source-install',
  keyEpoch: 1,
  ed25519KeyId: 'release-ed',
  mlDsa65KeyId: 'release-ml',
};

async function fixture() {
  const { baseEnvelope: env, bindings } = JSON.parse(
    await readFile(join(root, 'tests/fixtures/knowledge-v1.vectors.json'), 'utf8'),
  );
  const bound = (purpose, id, value) => sdk.createKnowledgeBinding({ purpose, id }, value);
  const revision = await bound('record_revision', 'record-001-r0', env);
  const grant = await bound('policy', 'grant', 'synthetic-grant'),
    decision = await bound('policy', 'decision', 'synthetic-release');
  const selected = {
    kind: 'knowledge',
    selectionId: 'record-a',
    dependencies: [],
    ownerId: binding.issuerId,
    revision: {
      roomId: env.record.roomId,
      recordId: env.record.recordId,
      revision: env.record.revision,
      binding: revision.binding,
    },
    rightsDecision: decision.binding,
    attribution: env.evaluation.ownerAcceptance.receipt,
    license: env.rights.license,
    content: env.record.content.binding,
    sourcePolicy: env.rights.policy,
  };
  const release = {
    schemaVersion: sdk.KNOWLEDGE_RELEASE_VERSION,
    authority: 'context_only',
    releaseId: 'release-a',
    source: { ownerId: binding.issuerId, projectId: 'donor-project', roomId: env.record.roomId },
    recipient: { ownerId: 'receiver-owner', projectId: 'receiver-project', audienceId: 'owner-001' },
    purpose: 'derive',
    grant: grant.binding,
    releaseDecision: decision.binding,
    issuedAt: '1795435201000',
    expiresAt: '1795435300000',
    forkMode: 'accepted_knowledge',
    childState: 'inactive',
    selection: [selected],
    exclusions: [...sdk.KNOWLEDGE_RELEASE_EXCLUSIONS],
  };
  const reference = await bound('artifact', release.releaseId, release);
  const correction = {
    release,
    opening: reference.opening,
    notice: {
      schemaVersion: 'backrooms.knowledge.correction-notice.v1',
      authority: 'context_only',
      noticeId: 'correction-1',
      release: reference.binding,
      affected: selected.revision,
      replacement: null,
      kind: 'retracted',
      reason: env.evaluation.ownerAcceptance.receipt,
      authorityDecision: decision.binding,
      recordedAt: now,
    },
  };
  return {
    release,
    correction,
    openings: {
      kind: 'knowledge',
      revision: revision.opening,
      content: bindings.find((x) => x.id === 'content-001').opening,
    },
  };
}

async function runHost(core, op, input, host) {
  const records = host.records;
  const profile = await import(
    pathToFileURL(join(core, 'protocol/spawn-backend/src/backroom-privacy/knowledge-release-verify.ts'))
  );
  const journal = host.knowledgeDeliveries(() => input.now ?? now);
  const read = async (key) => {
    const row = await records.read(key);
    assert.ok(row);
    return row.value;
  };
  if (op === 'probe') {
    await assert.rejects(readFile(input.other), { code: 'ERR_ACCESS_DENIED' });
    return 'isolated';
  }
  if (op === 'key') {
    const identity = await generateHybridIdentity();
    assert.ok(await records.create('custody/epoch/' + input.epoch, identity));
    return identityToRecipient(identity);
  }
  if (op === 'setup') {
    const ed = generateKeyPairSync('ed25519'),
      pq = generateKeyPairSync('ml-dsa-65');
    const pub = (pair) => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const priv = (pair) => pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const data = await fixture(),
      publicKeys = { ed: pub(ed), pq: pub(pq), source: data.release.source };
    await records.create('custody/private', { ed: priv(ed), pq: priv(pq) });
    await records.create('custody/trust', publicKeys);
    await records.create('fixture', data);
    return {
      publicKeys,
      source: data.release.source,
      recipient: data.release.recipient,
      authorizedCorrection: data.correction.notice.authorityDecision,
      manifestSha256: await digestBytes(utf8(sdk.encodeKnowledgeReleaseSelection(data.release))),
    };
  }
  if (op === 'enroll') return records.create('custody/trust', input.publicKeys);
  if (op === 'authority') return journal.setAuthority(input.policy, input.expected);
  if (op === 'receipt') return (await journal.receipt(input.side, input.id)) ?? null;
  if (op === 'notice') return (await read('fixture')).correction;
  if (op === 'correct') {
    const { release, opening, notice } = input.correction;
    return journal.correct(input.hash, input.expected, release, notice, opening, input.decision);
  }
  const pub = await read('custody/trust');
  const trustedKeys = {
    source: pub.source,
    binding,
    ed25519PublicKey: Buffer.from(pub.ed, 'base64'),
    mlDsa65PublicKey: Buffer.from(pub.pq, 'base64'),
  };
  if (op === 'prepare') {
    const { release, openings } = await read('fixture'),
      priv = await read('custody/private');
    const key = (field) => createPrivateKey({ key: Buffer.from(priv[field], 'base64'), format: 'der', type: 'pkcs8' });
    const ed = key('ed'),
      pq = key('pq');
    const signer = {
      dualReleaseSigningBytes: profile.dualReleaseSigningBytes,
      signEd25519: (b) => sign(null, b, ed),
      signMlDsa65: (b) => sign(null, b, pq),
    };
    let retained = (await records.read('fixture/original-attestation'))?.value;
    let attested;
    if (!retained || input.resign) {
      attested = await sdk.attestKnowledgeReleaseSelection(release, binding, signer);
      if (!retained) {
        const { evidence } = attested;
        await records.create('fixture/original-attestation', {
          ...attested,
          evidence: {
            ...evidence,
            ed25519: Buffer.from(evidence.ed25519).toString('base64'),
            mlDsa65: Buffer.from(evidence.mlDsa65).toString('base64'),
          },
        });
      }
    } else {
      attested = {
        ...retained,
        evidence: {
          ...retained.evidence,
          ed25519: Buffer.from(retained.evidence.ed25519, 'base64'),
          mlDsa65: Buffer.from(retained.evidence.mlDsa65, 'base64'),
        },
      };
    }
    const material = {
      signer,
      trustedKeys,
      verifyDualRelease: profile.verifyDualRelease,
      attested,
      objects: [{ selectionId: 'record-a', bytes: utf8('yes'), openings }],
    };
    if (input.bypassJournal) return sealKnowledgeDelivery({ ...material, scope: input.request.scope, now });
    return journal.prepare(input.request, material);
  }
  const identity = await read('custody/epoch/' + (input.asEpoch ?? input.request.scope.recipientEpoch));
  if (op === 'attempt-raw') {
    const d = new Decrypter();
    d.addIdentity(identity);
    await assert.rejects(d.decrypt(Buffer.from(input.packet.ciphertext, 'base64')));
    return 'unreadable';
  }
  let changed = false;
  const verifyDualRelease = async (args) => {
    if (input.revokeDuringVerification && !changed) {
      changed = true;
      await journal.setAuthority(input.revokeDuringVerification.policy, input.revokeDuringVerification.expected);
    }
    return profile.verifyDualRelease(args);
  };
  const options = { identity, trustedKeys, verifyDualRelease };
  if (op === 'receive') return journal.receive(input.request, input.packet, options);
  if (op === 'use') return (await journal.use(input.request, options)).map((o) => new TextDecoder().decode(o.bytes));
  throw Error('unexpected command');
}

async function qualify(core) {
  const temp = await mkdtemp(join(tmpdir(), 'rings-custody-')),
    donor = join(temp, 'source'),
    receiver = join(temp, 'receiver');
  await Promise.all([mkdir(donor), mkdir(receiver)]);
  function invoke(dir, op, input = {}, error) {
    const proc = spawnSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=' + root,
        '--allow-fs-read=' + core,
        '--allow-fs-read=' + dir,
        '--allow-fs-write=' + dir,
        here,
        '--host',
        core,
        dir,
        op,
      ],
      { input: JSON.stringify(input), encoding: 'utf8', env: { NODE_NO_WARNINGS: '1' }, maxBuffer: 4 * 1024 * 1024 },
    );
    if (error) {
      assert.notEqual(proc.status, 0, op);
      assert.match(proc.stderr, error);
      return;
    }
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  }
  const policy = (req, change = {}) => ({
    scope: req.scope,
    observations: req.uses.map((use) => ({
      use,
      state: 'current',
      membership: 'active',
      correction: 'current',
      expiresAt: '1795435300000',
      historyReadEpochs: ['7'],
      ...change,
    })),
  });
  const set = (dir, req, expected) => invoke(dir, 'authority', { expected, policy: policy(req) });
  const audit = (side, id) => invoke(side === 'source' ? donor : receiver, 'receipt', { side, id });
  try {
    const pub = invoke(donor, 'setup'),
      key1 = invoke(receiver, 'key', { epoch: '1' });
    invoke(receiver, 'enroll', { publicKeys: pub.publicKeys });
    invoke(donor, 'probe', { other: join(receiver, 'development.key') });
    invoke(receiver, 'probe', { other: join(donor, 'development.key') });
    const scope = {
      operationId: 'original',
      predecessorOperationId: null,
      recipientKey: key1,
      recipientEpoch: '1',
      releaseId: 'release-a',
      grantId: 'grant',
      purpose: 'derive',
      source: pub.source,
      recipient: pub.recipient,
      manifestSha256: pub.manifestSha256,
    };
    const request = {
      scope,
      uses: [
        {
          version: 'backrooms.knowledge.epoch-policy.v1',
          ownerId: pub.recipient.ownerId,
          projectId: pub.recipient.projectId,
          roomId: 'b'.repeat(64),
          actorId: 'host-user',
          installationId: 'host-app',
          grantId: 'fresh-local-grant',
          audienceId: pub.recipient.audienceId,
          selectionId: 'record-a',
          releaseDigest: pub.manifestSha256,
          recordDigest: await digestBytes(utf8('yes')),
          purpose: 'derive',
          operation: 'read',
          grantEpoch: '1',
          policyEpoch: '1',
          keyEpoch: '9',
          recordEpoch: '7',
        },
      ],
    };
    set(donor, request, null);
    set(receiver, request, null);
    const packet = invoke(donor, 'prepare', { request });
    assert.deepEqual(invoke(donor, 'prepare', { request }), packet);
    const removed = { expected: 0, policy: policy(request, { membership: 'removed' }) };
    invoke(receiver, 'receive', { request, packet, revokeDuringVerification: removed }, /delivery_authority_denied/);
    assert.equal(audit('recipient', 'original'), null);
    invoke(receiver, 'receive', { request, packet }, /delivery_authority_denied/);
    invoke(receiver, 'authority', { expected: 1, policy: policy(request) }, /delivery_authority_denied/);
    request.uses[0].grantEpoch = '2';
    set(receiver, request, 1);
    const oldReceipt = invoke(receiver, 'receive', { request, packet });
    assert.deepEqual(invoke(receiver, 'receive', { request, packet }), oldReceipt);
    assert.equal(audit('source', 'original').packetSha256, oldReceipt.packetSha256);
    assert.equal(oldReceipt.authorizationVersion, 2);
    assert.notEqual(audit('source', 'original').authorizedUsesSha256, oldReceipt.authorizedUsesSha256);
    assert.deepEqual(invoke(receiver, 'use', { request }), ['yes']);
    invoke(
      receiver,
      'use',
      { request: { ...request, uses: [{ ...request.uses[0], actorId: 'unrelated' }] } },
      /delivery_authority_denied/,
    );
    invoke(receiver, 'use', { request, now: '1795435300000' }, /delivery_authority_denied/);
    const key2 = invoke(receiver, 'key', { epoch: '2' });
    assert.notEqual(key1, key2);
    const rotated = {
      scope: {
        ...scope,
        operationId: 'rewrap-2',
        predecessorOperationId: 'original',
        recipientKey: key2,
        recipientEpoch: '2',
      },
      uses: [{ ...request.uses[0], policyEpoch: '2', keyEpoch: '10', recordEpoch: '7' }],
    };
    set(donor, rotated, 0);
    set(receiver, rotated, 2);
    invoke(donor, 'prepare', { request: rotated, resign: true }, /delivery_predecessor_mismatch/);
    const resigned = invoke(donor, 'prepare', { request: rotated, resign: true, bypassJournal: true });
    invoke(receiver, 'receive', { request: rotated, packet: resigned }, /delivery_predecessor_mismatch/);
    const next = invoke(donor, 'prepare', { request: rotated });
    assert.notEqual(next.ciphertext, packet.ciphertext);
    invoke(receiver, 'attempt-raw', { request: rotated, packet: next, asEpoch: '1' });
    invoke(receiver, 'receive', { request: rotated, packet: next, asEpoch: '1' }, /delivery_recipient_mismatch/);
    invoke(
      receiver,
      'receive',
      { request: rotated, packet: { ...next, ciphertext: packet.ciphertext } },
      /unauthenticated_record/,
    );
    invoke(receiver, 'use', { request }, /delivery_authority_denied/);
    const newReceipt = invoke(receiver, 'receive', { request: rotated, packet: next });
    const recycled = {
      ...rotated,
      scope: {
        ...rotated.scope,
        operationId: 'rewrap-3',
        predecessorOperationId: 'rewrap-2',
        recipientKey: key1,
        recipientEpoch: '3',
      },
    };
    invoke(receiver, 'authority', { expected: 3, policy: policy(recycled) }, /delivery_authority_denied/);
    assert.equal(oldReceipt.scope.manifestSha256, newReceipt.scope.manifestSha256);
    assert.notEqual(oldReceipt.ciphertextSha256, newReceipt.ciphertextSha256);
    assert.equal(oldReceipt.attestationSha256, newReceipt.attestationSha256);
    const correction = invoke(donor, 'notice'),
      correctionInput = { correction, expected: 3, hash: pub.manifestSha256, decision: pub.authorizedCorrection };
    invoke(
      receiver,
      'correct',
      { ...correctionInput, decision: correction.notice.reason },
      /delivery_authority_denied/,
    );
    invoke(receiver, 'correct', correctionInput);
    invoke(receiver, 'correct', correctionInput);
    invoke(receiver, 'receive', { request: rotated, packet: next }, /delivery_authority_denied/);
    invoke(receiver, 'use', { request: rotated }, /delivery_authority_denied/);
    set(receiver, rotated, 4);
    invoke(receiver, 'use', { request: rotated }, /delivery_authority_denied/);
    assert.deepEqual(audit('recipient', 'original'), oldReceipt);
    assert.deepEqual(audit('recipient', 'rewrap-2'), newReceipt);
    console.log(
      'PASS: separate custody, restart and retry, authority race, rejoin, rotation, swapped ciphertext, correction and historical receipts.',
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--host') {
  const [, , , core, dir, op] = process.argv;
  const host = await ReferenceHost.open({
    directory: dir,
    transport: {
      request: async () => {
        throw Error('unexpected chain operation');
      },
    },
  });
  try {
    console.log(JSON.stringify(await runHost(core, op, JSON.parse(readFileSync(0, 'utf8')), host)));
  } finally {
    await host.close();
  }
} else {
  if (!process.argv[2]) throw Error('usage: node tests/delivery-reference-host.mjs /path/to/spawn-core');
  await qualify(resolve(process.argv[2]));
}
