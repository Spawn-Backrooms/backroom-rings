import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPrivateKey, sign } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import * as sdk from '../../dist/client/index.js';
import { ReferenceHost } from '../../dist/reference-host/index.js';
import { sealKnowledgeDelivery } from '../../dist/client/knowledge-release-delivery.js';
const core = process.env.BACKROOM_QUALIFICATION_CORE;
const cli = fileURLToPath(new URL('./exchange.mjs', import.meta.url));
const code = fileURLToPath(new URL('../../', import.meta.url));
// A synthetic source signs an individually valid successor that names a different blinded predecessor.
// This subprocess receives permission to its own rehearsal custody directory only.
if (process.argv[2] === '--wrong-lineage') {
  const [, , , dir, originalFile] = process.argv;
  const proof = JSON.parse(readFileSync(originalFile, 'utf8'));
  const p = await import(
    pathToFileURL(join(resolve(core), 'protocol/spawn-backend/src/backroom-privacy/knowledge-release-verify.ts'))
  );
  const h = await ReferenceHost.open({
    directory: join(dir, 'operator-delivery-v1'),
    transport: {
      request: async () => {
        throw Error('network');
      },
    },
  });
  try {
    const own = (await h.records.read('qualification/operator-v1')).value;
    const data = (await h.records.read('qualification/selection/' + proof.plan.challenge)).value;
    const digest = data.attested.evidence.binding;
    const key = (field) =>
      createPrivateKey({ key: Buffer.from(own[field], 'base64'), format: 'der', type: 'pkcs8' });
    const signer = {
      dualReleaseSigningBytes: p.dualReleaseSigningBytes,
      signEd25519: (b) => sign(null, b, key('ed25519')),
      signMlDsa65: (b) => sign(null, b, key('mlDsa65')),
    };
    const wire = (e) => ({
      ...e,
      ed25519: Buffer.from(e.ed25519).toString('base64'),
      mlDsa65: Buffer.from(e.mlDsa65).toString('base64'),
    });
    const envelope = data.openings.revision.value;
    envelope.record.previousRevision.binding.digest = '0'.repeat(64);
    const item = data.release.selection[0];
    const revised = await sdk.createKnowledgeBinding(item.revision.binding.context, envelope);
    item.revision.binding = revised.binding;
    data.openings.revision = revised.opening;
    const attested = await sdk.attestKnowledgeReleaseSelection(data.release, digest, signer);
    const prior = await h.knowledgeDeliveries().receipt('source', 'qualification-' + proof.plan.challenge);
    const manifestSha256 = await sdk.digestBytes(sdk.utf8(attested.canonicalRelease)),
      scope = { ...prior.scope, manifestSha256 };
    const packet = await sealKnowledgeDelivery({
      scope,
      now: String(Date.now()),
      attested,
      objects: [
        { selectionId: item.selectionId, openings: data.openings, bytes: sdk.utf8(data.openings.content.value) },
      ],
      signer,
      verifyDualRelease: p.verifyDualRelease,
      trustedKeys: {
        binding: digest,
        source: scope.source,
        ed25519PublicKey: Buffer.from(own.card.ed25519, 'base64'),
        mlDsa65PublicKey: Buffer.from(own.card.mlDsa65, 'base64'),
      },
    });
    const plan = { ...proof.plan, manifestSha256 };
    const fields = {
      ...proof.sourceWitness.fields,
      planSha256: await sdk.digest(plan),
      scopeSha256: await sdk.digest(scope),
      packetSha256: await sdk.digest(packet),
      ciphertextSha256: await sdk.digestBytes(Buffer.from(packet.ciphertext, 'base64')),
      attestationSha256: await sdk.digest({
        canonicalRelease: attested.canonicalRelease,
        evidence: wire(attested.evidence),
      }),
    };
    const sig = await sdk.signKnowledgeReleasePayload(
      sdk.utf8('backrooms.operator-exchange.v1.witness\n' + sdk.canonicalJson(fields)),
      digest,
      signer,
    );
    console.log(JSON.stringify({ plan, packet, sourceWitness: { fields, evidence: wire(sig) } }));
  } finally {
    await h.close();
  }
} else
  test(
    'independent command roles exchange signed receipts under pinned enrollment and local policy',
    {
      skip: !core && 'set BACKROOM_QUALIFICATION_CORE to the public Core checkout and build Rings',
    },
    (t) => {
      const tmp = mkdtempSync(join(tmpdir(), 'rings-operator-'));
      t.after(() => rmSync(tmp, { recursive: true, force: true }));
      const source = join(tmp, 'source'),
        recipient = join(tmp, 'recipient'),
        wire = join(tmp, 'wire');
      for (const d of [source, recipient, wire]) mkdirSync(d);
      function call(own, args, expectedError, program = cli) {
        const access = [
          '--permission',
          '--allow-fs-read=' + code,
          '--allow-fs-read=' + resolve(core),
          '--allow-fs-read=' + wire,
        ];
        if (own) access.push('--allow-fs-read=' + own, '--allow-fs-write=' + own);
        const p = spawnSync(process.execPath, [...access, program, ...args], {
          encoding: 'utf8',
          maxBuffer: 512 * 1024,
        });
        if (expectedError) {
          assert.notEqual(p.status, 0);
          assert.match(p.stderr, expectedError);
          return;
        }
        assert.equal(p.status, 0, p.stderr);
        return p.stdout.trim();
      }
      const write = (name, value) => {
        const path = join(wire, name);
        writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
        return path;
      };
      const s = write('source.json', call(source, ['init', source, 'source', 'alpha', 'alpha-install']));
      const r = write('recipient.json', call(recipient, ['init', recipient, 'recipient', 'beta', 'beta-install']));
      const sPin = call(null, ['pin', s]),
        rPin = call(null, ['pin', r]);
      const challenge = call(null, ['challenge']),
        other = call(null, ['challenge']);
      const send = ['send', core, source, r, rPin, challenge];
      const offer = JSON.parse(call(source, send));
      const file = write('offer.json', offer);
      const pPin = call(null, ['plan-pin', file]);
      const recv = ['receive', core, recipient, file, challenge, sPin, pPin];
      const ack = JSON.parse(call(recipient, recv)),
        ackFile = write('ack.json', ack);
      const check = ['verify', core, file, ackFile, challenge, sPin, rPin, pPin];
      assert.equal(JSON.parse(call(null, check)).verdict, 'matching_signed_operator_receipts');
      assert.deepEqual(JSON.parse(call(source, send)), offer);
      assert.deepEqual(JSON.parse(call(recipient, recv)), ack);
      call(recipient, ['receive', core, recipient, file, other, sPin, pPin], /challenge mismatch/);
      call(recipient, ['receive', core, recipient, file, challenge, rPin, pPin], /pins or challenge mismatch/);
      call(source, ['send', core, source, r, sPin, other], /recipient card pin mismatch/);
      call(null, ['verify', core, file, ackFile, challenge, sPin, rPin, other], /pins or challenge mismatch/);
      const changed = structuredClone(ack);
      changed.fields.authorizationVersion++;
      call(
        null,
        ['verify', core, file, write('changed.json', changed), challenge, sPin, rPin, pPin],
        /qualification signatures/,
      );
      call(
        null,
        ['verify', core, file, write('reflected.json', offer.sourceWitness), challenge, sPin, rPin, pPin],
        /recipient reference mismatch/,
      );
      const damaged = structuredClone(offer);
      damaged.packet.ciphertext = 'AA==';
      call(
        recipient,
        ['receive', core, recipient, write('damaged.json', damaged), challenge, sPin, pPin],
        /source receipt mismatch/,
      );
      const rotatedCard = write('rotated.json', call(recipient, ['rotate', recipient, challenge]));
      const rotatedPin = call(null, ['pin', rotatedCard]);
      assert.notEqual(rotatedPin, rPin);
      const sendNext = ['send-correction', core, source, rotatedCard, rotatedPin, other, challenge, ackFile];
      const next = JSON.parse(call(source, sendNext)),
        nextPath = write('correction.json', next),
        nextPin = call(null, ['plan-pin', nextPath]);
      const receiveNext = ['receive-correction', core, recipient, nextPath, other, sPin, nextPin];
      const malformed = write(
        'wrong-lineage.json',
        call(source, ['--wrong-lineage', source, nextPath], null, fileURLToPath(import.meta.url)),
      );
      const wrongPin = call(null, ['plan-pin', malformed]);
      call(
        recipient,
        ['receive-correction', core, recipient, malformed, other, sPin, wrongPin],
        /unexpected_knowledge_predecessor/,
      );
      assert.deepEqual(JSON.parse(call(recipient, recv)), ack); // still usable; next correct offer uses the same operation
      const nextAck = JSON.parse(call(recipient, receiveNext)),
        nextAckFile = write('corrected-ack.json', nextAck);
      const chain = [
        'verify-chain',
        core,
        file,
        ackFile,
        nextPath,
        nextAckFile,
        challenge,
        other,
        sPin,
        rPin,
        rotatedPin,
        pPin,
        nextPin,
      ];
      assert.equal(JSON.parse(call(null, chain)).verdict, 'matching_signed_correction_chain');
      assert.deepEqual(JSON.parse(call(source, sendNext)), next);
      assert.deepEqual(JSON.parse(call(recipient, receiveNext)), nextAck);
      call(recipient, recv, /delivery_authority_denied/);
      call(source, send, /delivery_authority_denied/);
      call(recipient, ['receive', core, recipient, nextPath, other, sPin, nextPin], /explicit correction command/);
      call(
        null,
        [
          'verify-chain',
          core,
          file,
          nextAckFile,
          nextPath,
          ackFile,
          challenge,
          other,
          sPin,
          rPin,
          rotatedPin,
          pPin,
          nextPin,
        ],
        /recipient reference mismatch/,
      );
      assert.ok(!JSON.stringify(offer).includes('AGE-SECRET-KEY'));
    },
  );
