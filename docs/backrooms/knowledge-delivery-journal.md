# Authorized delivery in the reference host

A source and receiver each open their own `ReferenceHost` and obtain a host-local `host.knowledgeDeliveries()` journal. Each has a separate private-record SQLite database, encryption key and policy authority. Use a separately authenticated control channel to provision the signing-key pair, a native hybrid recipient key and the exact approved manifest digest. The journal accepts no authority from a delivered packet. New signing and encryption keys belong to different custody roles.

## Host integration

1. The local authority calls `journal.setAuthority({ scope, observations }, null)` on each participating host. The scope identifies the original signed release, source grant reference, recipient public key and delivery operation. The observations bind that exact source scope to the recipient's independently approved receiving room, local grant, installation, actor, audience, selection IDs, payload digests, purpose, deadlines and epochs. These are trusted control-plane inputs. Callers resolving a read must supply the current authenticated request, including its own complete ordered set of selected uses. Permission to change enrollment and retrieve audit receipts belongs only to host administrators.
2. The source calls `prepare(request, { attested, objects, signer, trustedKeys, verifyDualRelease })` and forwards the returned packet. It records the first authenticated packet before returning it. A repeat with the original operation, manifest and object bytes returns the same packet even after restart or a lost acknowledgement. Concurrent preparations converge on the committed packet.
3. The receiver calls `receive(request, packet, { identity, trustedKeys, verifyDualRelease })`. It verifies the ciphertext, recipient, original dual-signed manifest and exact selected bytes. It commits a local receipt only under the same current authorization version, after acquiring the SQLite write lock and checking expiry. A competing, independently valid packet for the same operation is rejected. The receipt records ciphertext and packet hashes, object hashes, local authorization version and digest of the approved uses. Each host keeps its own authorization history.
4. For each read, call `use(request, { identity, trustedKeys, verifyDualRelease })`. The host checks current permission, verifies the retained packet again, and returns only its selected bytes and descriptors. The caller must reauthorize any separate downstream effect at that effect's own boundary. A source grant ID and receiving grant ID can differ, as can the source room and receiving room. A wrong grant on either side fails its corresponding binding. The native record/key epoch is checked against the receiving observation and any explicit history-read entitlement. The delivery recipient epoch independently identifies which transport key was enrolled.
5. Removal or revocation is an authenticated compare-and-swap update to the authority version. A rejoin requires a newer local grant epoch. Historical native records require a current explicit history grant even after rejoin. For re-encryption, authorize a new operation pointing to the previous original, with the original canonical manifest and the identical two detached source signatures. The journal checks the predecessor’s attestation digest. A fresh signature over the same manifest fails that check. A transport key rotation requires a new public key at a strictly greater recipient epoch. The journal rejects recycling a previously enrolled key within this manifest. The enrollment authority must enforce key provenance and retirement across manifests.
6. For a retraction or supersession call `correct(manifestSha256, expectedVersion, release, notice, opening, authorizedDecision)`. The local correction authority independently supplies the decision binding. The library verifies the release opening, notice and affected revision and records a terminal correction digest for that immutable release. It denies future receipt and reads of the corrected release, including rewraps. Request a new selection and current approval for unaffected objects. `receipt('recipient', operationId)` returns historical metadata without ciphertext, private openings or selected bytes. Correction cannot erase bytes or keys already copied by an earlier recipient.

Operation IDs are unique across the entire host for each side (source or recipient). Reusing an ID from a different release is a conflict. The reference journal supports one current authorization for the exact selection of a manifest per host. A grant revocation affecting several manifests must be applied to every affected authorization by its native control plane. A failed authority-version update requires the host to resolve current policy again. A receipt proves that the host checked the supplied authority observation. It cannot establish that an operator signing an enrollment has permission in another system.

## Read a transferred work preference

A receiving host can call `journal.readPreference(request, selectionId, options)` on a retained operation. The host resolves the authenticated actor, installation, local grant and complete set of permitted records exactly as it does for `use`. The selected manifest and current grant must both permit `retrieve`. The private, authenticated knowledge envelope must identify the selected record as a `preference` with `text/plain` content. The journal rechecks its authorization version, release expiry, private record expiry and retention deadline, and correction state before returning the result.

The result carries the exact decoded UTF-8 text, source and recipient, release, operation and selection identifiers, and three lowercase SHA-256 values. `manifestSha256` pins the canonical signed release, `revisionBindingDigest` identifies the blinded reference to the complete knowledge revision, and `objectSha256` pins the exact text bytes. Leading U+FEFF, line endings and trailing whitespace are preserved. Callers can render the text as attributed recipient context after independent local review and acceptance. The source review and transfer acknowledgment establish provenance. A replacement requires its own current grant and local decision.

The public operator rehearsal used `evaluate`. Its historical receipts do not grant retrieval. The preference-read tests generate new Ed25519 and ML-DSA-65 keys, independently encrypt each release to its recipient using hybrid age, then exercise actual `retrieve` grants and stale-read refusal.

## Qualification

From `backrooms/`, use the pinned package lock and a Core checkout containing the dual release verifier in `protocol/spawn-backend/src/backroom-privacy/knowledge-release-verify.ts`.

```sh
npm ci
npm run build
node tests/delivery-reference-host.mjs /path/to/spawn-core
npm test
```

The cross-repository script uses the public reference host, actual Core verifier, fresh source signing keys, two independently generated recipient keys and the published synthetic accepted-knowledge opening. Every action runs in a fresh Node process. Each subprocess can read common public code and its own host directory, and can write only its own directory. Each tries and fails to read the other host's private key file. No private signing or recipient key crosses the subprocess boundary. The tests cover lost acknowledgements, concurrent operations, wrong principals and grants, a removal during verification, fresh enrollment on rejoin, transport key rotation, independent history epochs, source substitution, expiry, exact correction and historical receipts.

The local test uses one physical machine and one operating-system account under a common test controller. Processes and private stores are isolated in the tested runtime. Separate physical administration, organizational custody, availability of remote revocation delivery, storage backup and independent operator review require additional deployment evidence. The reference host uses local development keys. Never publish its private records, identities or openings.

| Observer | Visible during this flow |
| --- | --- |
| Source and recipient execution hosts | Their local policy mappings, original scope, selected plaintext, protected openings and local timestamps. The source knows intended destination and transport key. |
| Relay forwarding only the packet | Encrypted payload size and delivery timing, public protocol profile, source signing-key identifiers and binding. Transport-level addressing can reveal the endpoints. |
| Local database or filesystem observer | Private record names include the manifest digest and hashed operation IDs. Encrypted record sizes and file activity are observable. Host custody of the master key controls access to the records. |
| Previously authorized recipient | Any plaintext, openings or private keys it retained. Withdrawal blocks subsequent compliant admissions; a fresh independently generated transport key prevents use of an old key on a new file. |

See [hybrid format and interoperability](knowledge-hybrid-delivery.md) and [receiving epoch fence](knowledge-epoch-reference.md).

## Recovery latency

On Linux x86-64 with Node v24.22.3, five fresh receiver processes reopened a persisted reference host and verified one authorized workflow apiece. Median elapsed time from the call to `ReferenceHost.open` to returning the verified original bytes was **76.2 ms for 60 B** and **545.1 ms for 1,048,636 B**. Startup of the Node executable and module loader, network time and remote custody calls are outside the measurement. This local smoke measurement uses the synthetic fixture's real Ed25519 and ML-DSA-65 operations. The independent process qualification above uses Core's public verifier.

```sh
node --import tsx tests/measure-knowledge-recovery.ts 0
node --import tsx tests/measure-knowledge-recovery.ts 1048576
```

## Operator-run exchange

Two authorized operators can exchange the fixed synthetic preference, acknowledge its original release, rotate receiver custody and verify the linked correction using separate local commands. The operator guide includes a replayable, explicitly local rehearsal and specifies the independent authorization and evidence needed for an externally administered run. [Two-operator qualification](../../backrooms/examples/operator-delivery/README.md)
