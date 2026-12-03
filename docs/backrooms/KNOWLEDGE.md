# Accepted-knowledge envelope

`backrooms.knowledge.v1` is a portable metadata contract for accepted observations, hypotheses, procedures, failures, preferences and policy context. It describes records retained in existing workflow, research and artifact stores. It does not introduce a second canonical store or change the v0 bridge, circuit, checkpoint or acceptance protocol.

The [client module](../../backrooms/client/knowledge.ts) exports `KnowledgeRecord`, `KnowledgeRights`, `KnowledgeEvaluation` and `KnowledgeEnvelope`, their Valibot schemas, canonical wire helpers and blinded-reference helpers. Use `decodeKnowledgeEnvelope` for objects and `decodeCanonicalKnowledgeEnvelope` for wire input. The exported schemas check shape; the decoders also check revision lineage, evidence subjects, set ordering and duplicate references.

## Keep content and authority outside the metadata

Every record has a room, opaque record identity, exact revision, creation time, immutable content binding, original source references, producer, derivation references and correction state. Run references bind both the run and its original result. Artifact references support existing work that does not have a run identifier. The adapter must resolve and authenticate these references against the original records; a syntactically valid digest alone does not establish provenance.

Public envelopes contain blinded bindings for content, source runs, original results, evidence receipts, policy and licenses. They have no plaintext content, URL, arbitrary metadata, credential or private-opening field. Identifiers must be opaque ASCII tokens. Validation cannot detect a secret disguised as an allowed identifier, so producers must apply the existing public-export allowlist before releasing metadata. Source contents and openings remain in their existing protected stores under the applicable access and retention policy.

Every envelope declares `authority: "context_only"`. A policy record additionally declares `enforcement: "native_grant_contract"` and identifies its policy binding. This states where enforcement belongs; it does not prove that a native grant exists. Rights declare audience, allowed knowledge purposes, policy, license reference, expiry and retention constraints. They must be intersected with current native authority before any use. Neither a signed envelope nor an accepted policy record can grant tools, spending, publication, delegation or fresh access. Unknown fields are rejected at every schema object, including nested rights and bindings.

## Keep acceptance and evidence distinct

An accepted envelope requires an owner-acceptance claim and keeps other evidence in separate channels:

| Channel | Meaning | Required verification outside this decoder |
| --- | --- | --- |
| `ownerAcceptance` | The identified owner accepted this exact record revision and content commitment. | Authenticate the receipt and owner identity; check the referenced acceptance authority. |
| `deterministicChecks` | A named checker reported `pass`, `fail` or `inconclusive`. | Resolve the immutable checker and receipt; verify the actual check and its scope. |
| `modelOpinions` | A model offered `supports`, `opposes` or `uncertain`. | Authenticate the report and preserve its status as an opinion. |
| `externalAcceptances` | A separate system reported `accepted`, `rejected` or `pending`. | Verify the external receipt against that system's acceptance rules. |

Each entry binds room, record, revision and content commitment. The decoder rejects evidence for a different subject. Owner acceptance may coexist with a failed deterministic check or a supportive model opinion; neither result is silently promoted into the other channel. An empty external-acceptance array makes no external-success claim.

Decoding establishes a well-formed contract, not authenticated owner acceptance, observed checker execution, native policy enforcement, chain acceptance or delivery. Authenticating a signature establishes the signed bytes under a separately trusted key. The consuming adapter still verifies each referenced receipt and authority against its actual trust roots. Do not render an unverified envelope as observed or qualified evidence.

## Encode one wire representation

`encodeKnowledgeEnvelope` produces one exact UTF-8 representation. The wire decoder rejects duplicate keys, extra whitespace, alternate escapes, unsorted object keys, a byte-order mark and invalid UTF-8. It checks that the parsed envelope re-encodes to exactly the input bytes. A caller receiving wire data must use this decoder before verifying a signature; parsing JSON independently loses duplicate-key evidence.

The restricted canonical JSON profile uses the existing client codec without changing v0 behavior:

- Object keys are ordered lexicographically by UTF-16 code units. String quoting follows `JSON.stringify`; strings and keys must contain well-formed Unicode. No Unicode normalization is performed.
- Arrays preserve order. Sparse arrays, extended arrays, array subclasses, custom object prototypes, accessors, symbols, hidden properties and cycles are rejected.
- Numbers in private opening values must be safe integers. Fractional numbers, negative zero, non-finite numbers and `BigInt` are rejected. Use an explicitly defined string representation if a source record needs exact decimals or larger integers. This profile does not claim to support every JSON number or every JCS input.
- Revisions and timestamps use canonical unsigned decimal strings in the full u64 range. Timestamps are Unix milliseconds. Revision zero has no predecessor; every later revision identifies the previous revision of the same room and record.
- `audience` and `purposes` are sorted unique sets. Other arrays retain their stated order. Duplicate sources, duplicate run identities, duplicate derivation identities and duplicate identical evaluation entries are rejected.
- Envelopes are limited to 65,536 UTF-8 bytes. Private openings are limited to 1,048,576 UTF-8 bytes. The JSON tree may be at most 64 levels deep. Collection limits also apply in the schemas.

The exact signing input is the UTF-8 encoding of `backrooms.knowledge.signature.v1`, one LF byte, and the canonical envelope. `knowledgeSigningBytes` supplies this domain-separated input. A signature container and signer trust policy belong to the adapter; a signature is deliberately not a field of the envelope.

## Bind low-entropy private values

Plain hashes of short answers, preferences or common procedures can be guessed. `createKnowledgeBinding` uses 32 fresh cryptographically random bytes for every binding. It returns a public binding and a separate private opening:

```text
binding = { scheme: "sha256-blinded-v1", context: { purpose, id }, digest }
opening = { blinding: <64 lowercase hex characters>, value: <canonical JSON value> }
digest = SHA256(canonical JSON of {
  domain: "backrooms.knowledge.binding.v1",
  context,
  opening
})
```

The purpose separates content, source runs, artifacts, evidence, policy, license and record-revision references. The opaque context identity prevents reuse under a different reference identity. Keep the random blinding and value together in an approved encrypted store; neither helper automatically stores or exports them. Do not publish a production opening or derive its blinding from the content.

`verifyKnowledgeBinding` requires the expected context from the caller, verifies the digest against the private opening, and returns a stable snapshot of the verified value. Both helpers snapshot values before asynchronous cryptography so later caller mutation cannot change what was verified. A raw `sha256` scheme is rejected, and a raw unblinded hash relabeled with the supported scheme fails opening verification.

A digest cannot reveal whether its creator used secret random blinding. Validation of public metadata alone therefore cannot certify entropy or secrecy. Qualified producers must use the helper or a conforming CSPRNG implementation and preserve evidence of the production boundary. Deterministic blinding in the public vectors is synthetic test data only and must never be reused for production.

## Retain history without granting fresh access

The revision chain records the exact predecessor; `derivedFrom` identifies other immutable source revisions. A same-record derivation must point backward. A same-record supersession must point forward. Revision bindings must ultimately resolve to the referenced immutable record, not merely to an unverified identity label. A fork uses its own identity and current authority while retaining authorized source lineage.

Lifecycle states are `retained`, `superseded` with a replacement and reason binding, and `retracted` with a reason binding. Rights separately carry `expiresAt` and `retainUntil`; `null` expresses no bound declared in this envelope, not unlimited native permission. These fields describe the accepted historical record. The adapter must authenticate later corrections, revocations and retention decisions through the authoritative current state rather than trust an old snapshot as current.

Expired and retracted records remain decodable for authorized historical receipt verification. Decoding does not authorize retrieval, continued retention, reuse or execution. The native boundary checks current grants, audience, purpose, revocation, expiry, retention and correction state when serving or using knowledge. This module intentionally provides no `canExecute`, `canSpend`, `canPublish` or current-access decision API.

## Adopt through an explicit adapter

| Source or consumer | Compatibility behavior | Adoption requirement |
| --- | --- | --- |
| Existing v0 bounded lesson and checkpoint | Unchanged; the new envelope is not implicitly a v0 circuit input. | Keep existing v0 hashing, proofs and release gates intact. |
| Existing workflow, research and artifact records | Adapt their identities, immutable originals, rights and evidence into this envelope. | Resolve the original canonical stores and authenticate each mapping; do not copy them into a new authority store. |
| Legacy plaintext knowledge without sufficient provenance or rights | No automatic upgrade into accepted knowledge. | Perform an explicit protected migration and obtain missing acceptance or rights evidence; do not invent history. |
| `backrooms.knowledge.v1` envelope | Strict shape, semantic checks and exact canonical encoding. | Verify openings, acceptance receipts and current native policy through a qualified adapter. |
| Unknown schema version, kind, field or commitment scheme | Reject; no silent stripping or permissive fallback. | Introduce a reviewed version and explicit compatibility adapter when semantics change. |
| Future circuit-committed envelope or manifest | Not supplied or proven by this module. | Qualify its own circuit/setup, binding, release manifest and acceptance path; a v0 checkpoint does not commit this entire envelope. |

Public schemas and synthetic vectors can ship independently. Production adoption remains gated on a native adapter that decodes these same vectors, authenticates the mapped evidence, exercises current authority decisions and pins the exact compatible public/native artifacts in a release manifest. This contract does not claim that gate has passed.

## Run the conformance checks

Use the pinned dependencies and Node.js 24 or newer:

```sh
cd backrooms
npm ci
npm run check
node --import tsx --test tests/knowledge.test.ts
npm run build
```

The [portable vector pack](../../backrooms/tests/fixtures/knowledge-v1.vectors.json) contains a complete accepted observation, exact canonical encoding, a signing-input SHA256, blinded-reference examples and positive/negative mutations. The positive cases cover all six record kinds, an accepted revision with its predecessor, separate external acceptance and a historical retraction. The base observation deliberately combines owner acceptance, a failed check and a supportive model opinion. A Unicode binding checks UTF-16 ordering independently of ASCII envelope keys.

Each vector in `validEnvelopes` or `invalidEnvelopes` starts with a fresh copy of `baseEnvelope` and applies its ordered `changes`. A change addresses a property with its `path` array and either sets `value` (`op: "set"`) or removes the property (`op: "remove"`). The resulting object must be accepted or rejected, respectively, by the full envelope decoder. Negative cases cover authority escalation, wrong subjects, unknown fields, unblinded schemes, invalid revision encoding, duplicate references and rights ambiguity. Tests also exercise real WebCrypto signatures, random low-entropy commitments, mutation during asynchronous crypto, wire ambiguity, historical decoding and encoding bounds.

This is synthetic contract and cryptography evidence. It does not establish native authorization, storage lifecycle enforcement, provider behavior, chain proofs, confidential execution or production readiness. Native consumers must run the same vectors and their own authority/integration checks before adopting the format.

## Versioned release selection (F01 / F03 / K06)

The proposed `backrooms.knowledge.release-selection.v1` is a separately signed selection manifest over existing `backrooms.knowledge.v1` revisions; the original envelope and its signing bytes remain unchanged. It is not a new memory or workflow store. The manifest records source owner/project/room, recipient owner/project/audience, purpose, exact grant and release-decision bindings, issue/expiry window, fork mode, a sorted selection of immutable knowledge/asset/workflow/agent-definition references with per-item ownership, rights, license, attribution and selected dependencies. The exclusions list is fixed; workflows and children start inactive. Workflow references point to immutable revisions of the existing library. Agent definitions are inert descriptions, not installed/resident identities or authority.

Use `decodeCanonicalKnowledgeReleaseSelection` for wire input and `knowledgeReleaseSigningBytes` for the domain-separated signing bytes. For selected knowledge, the revision binding opens to the complete canonical accepted envelope; `verifyReleasedKnowledge` verifies the original, declared audience/purpose/expiry/retention and matching content/policy/license. Native release admission must additionally resolve actual source ownership, acceptance, grant and rights at commitment (and on any later disclosure), including all underlying source owners and media dependencies. It must verify actual asset/workflow/agent bytes and deny missing, corrupt, revoked or unselected objects. A synthetic binding is not a rights decision. A disclosure of identifiers or even a digest is subject to the release allowlist.

The receiving-review and correction-notice contracts bind to a private opening of the exact release manifest, under artifact context ID equal to releaseId. A receiving-review receipt requires a distinct review and authenticated local acceptance/authority for an accepted decision. The contract does not authenticate them or create a child. A correction notice targets one selected revision; recipient-local delivery and forwarding must preserve historical release/receipt bytes and prevent discovery of unrelated descendants. A replacement reference is not permission to fetch replacement contents.

### Required native coordinator boundary (not implemented by this SDK)

- Recheck source acceptance and current rights, grant, recipient approval and fresh project authority transactionally; import content as untrusted context, never as permissions.
- Reserve one operation under the source release and recipient owner/project; bind the request digest and return the same original operation/child on identical retry, refuse changed terms and cross-owner replay. Reserve fresh inactive child identity and custody before staging selected object bytes. Do not allocate another child after an unknown outcome. Keep pending until verified original object availability and atomic commit; refuse on permanent mismatches. A new release/version needs a new authorization.
- Reconcile the operation after restart; fence claims and hold child inactive until locally configured authority and separate acceptance. The recipient cannot inherit credentials, sessions, resident identities, jobs, leases, balances, positions, pending effects, payer authority, reservations or liabilities. Explicitly check nested workflow/agent/asset definitions for excluded content; the manifest alone cannot inspect opaque openings.
- Separate restart (same identity), replacement (new resident; old grants revoked/fenced), setup fork (fresh empty child), team/workflow fork (inert selected definitions), accepted-knowledge fork (selected accepted snapshot), and stewardship transfer (existing identity, explicit authority change). No implicit transfer or execution.
- Keep accepted-memory and existing library canonical. Recheck receiving review and consume a local predecessor once; authenticate correction and retain historical evidence while quarantining affected derived records pending local review. Deliver only recipient-specific notices to authorized descendants, with durable deduplication and recovery; never disclose a descendant graph or assert erasure of already disclosed plaintext.
- Qualify on a different task in a second independently authorized project with fresh actors, grants and payer. Demonstrate useful reuse and correction delivery after restart, then obtain independent review and Cloudflare qualification.

The portable mutation vectors and focused tests cover schema, binding and receipt-link behavior, not the native coordinator, child deduplication, actual object stores, real authorizations or end-to-end usefulness. Run `npm run check` and `node --import tsx --test tests/knowledge-release.test.ts` at the exact branch head with pinned Node/dependencies.

### Exact object bytes at the fork boundary

A decoded release selection alone does not establish that a downloaded object matches its selected source. The new `verifyReleasedObjectBytes` verifies the original selected binding openings and returns the raw bytes, their media type, byte length, and SHA-256. The caller separately authenticates the manifest, original acceptance, rights, recipient, purpose, dependencies, current correction state, and actual object provenance.

- A selected knowledge record retains its original v1 content commitment. Its revision opening must match the frozen accepted envelope. The separately verified content opening must match the actual UTF-8 string for text/plain, or the restricted canonical JSON encoding for application/json. For application/octet-stream, the supported private content opening is a versioned byte descriptor; ambiguous historical binary encodings are not guessed.
- An asset, workflow or agent definition opens its selected artifact binding to `{schemaVersion:"backrooms.knowledge.release-bytes.v1",mediaType,sizeBytes,sha256}`. The media type is one of text/plain, application/json and application/octet-stream. Definitions must be application/json. The descriptor binds raw bytes without reserializing or normalizing them; fractional numbers in a saved workflow do not enter the restricted canonical JSON of the binding itself.
- The descriptor is **private** opening content. It must not publish an unblinded digest of low-entropy private material. A byte hash is not an authorization receipt. The actual definition, rights, embedded secrets, excluded state, dependencies and media references require host-side schema and content admission.
- The native coordinator receives `{selectionId, sha256, bytes: sizeBytes}` and the verified raw byte snapshot. It must bind these to the retained authenticated release, verify every required object, enforce the aggregate bound and stage under fresh recipient custody. A retry must use retained bytes, never re-read the current parent. The initial per-object bound is 16 MiB, aligned with the native helper's provisional 64 MiB aggregate cap; these require actual resource qualification before mounting.

Standalone byte-verifier evidence: the exact source blob `d7497c355e0989830803b666ac287ee37143b8db` and test blob `a9eaeedfc13a2174b13e2cb16ca776393a40ade2` were mirrored, compiled with TypeScript 5.8.3 and executed on Node 22.16.0. All five byte-verifier tests pass (binary/empty/fractional JSON, changed formatting/corruption, caller mutation, strict descriptors and size cap). The complete manifest-to-opening tests in `knowledge-release.test.ts` are added but unexecuted; pinned Valibot and the Node 24+ package toolchain are unavailable in that runner. This does not establish native integration, full package qualification, or actual release rights.

## Dual signatures for selected releases

The client exports `attestKnowledgeReleaseSelection` and `verifyAttestedKnowledgeRelease`. The sender supplies the Core profile's `dualReleaseSigningBytes` function and two signing operations for an enrolled Ed25519 and ML-DSA-65 key pair. Both algorithms sign the same bytes under profile `spawn.knowledge-release.ed25519-ml-dsa-65.v1`. The inner payload uses the existing `knowledgeReleaseSigningBytes` domain and canonical selection. The outer profile binds the issuer, optional installation, key epoch and both key IDs. The resulting evidence uses raw detached signatures.

Persist the canonical release and both signatures at the original operation's durable commit. On receipt, independently resolve the expected release ID, SHA-256 of its exact canonical UTF-8 manifest (`manifestSha256`), source, recipient and purpose, the source-scoped enrollment with both DER/SPKI public keys, and the expected epoch. Use the Core `verifyDualRelease` verifier or an independently qualified implementation of that profile. Transport encodings such as base64 must be decoded to byte arrays before verification. Historical signature verification establishes the integrity and issuer of this selection. Admission and later use still require current grant, correction, expiry and epoch checks; selected objects still need the existing blinded opening and byte verification. Durable commit, private signer custody and current-authority resolution belong to the host.

The portable test vector is `backrooms/tests/fixtures/knowledge-release-dual-v1.json`. The example public keys are fixture trust anchors only. Its Ed25519 signature was generated by OpenSSL 3.5.9, and its ML-DSA-65 signature by the pq-crystals portable C reference at commit `d35ba3fe5449bee3e6d43e1f296c3ca818bd36be`, with an empty ML-DSA context. It contains only synthetic selection data, public keys and signatures. To reproduce the Node verification and signing tests, use a supported Node build with native ML-DSA-65 (qualified on v24.22.3), run `npm ci` in `backrooms/`, then `node --import tsx --test tests/knowledge-release-attestation.test.ts`.

For an independent local Worker runtime check, first run `npm run build` in `backrooms/`, then run `workerd test tests/workerd/release-attestation.capnp` from `backrooms/`. This harness was qualified with npm `workerd@1.20261201.1`, compatibility date `2026-12-01`, and the `webcrypto_modern_algorithms` flag. It uses the same public fixture as the Node tests.

To check signatures in the reverse direction, build this client, check out the companion Core release profile, and build the portable C verifier from the pinned revision. Run from the Rings repository root with Node 24.22.3, Python 3, a C compiler and OpenSSL 3.5.9 available.

```sh
git clone https://github.com/pq-crystals/dilithium ../dilithium-release-check
git -C ../dilithium-release-check checkout --detach d35ba3fe5449bee3e6d43e1f296c3ca818bd36be
(
  cd ../dilithium-release-check/ref
  cc -O2 -fPIC -shared -DDILITHIUM_MODE=3 sign.c packing.c polyvec.c poly.c ntt.c \
    reduce.c rounding.c fips202.c symmetric-shake.c randombytes.c -o libreference.so
)
python3 backrooms/tests/release-dual-reference.py ../spawn ../dilithium-release-check/ref/libreference.so
```

The Rings sender uses fresh Node keys and the Core framing. A second implementation reconstructs the signed message. OpenSSL verifies Ed25519 and the C reference verifies ML-DSA-65, including reversed decisions for a changed selection and a changed epoch.

## Delivering signed selections privately

The opt-in single-recipient delivery adapter encrypts the signed manifest, every selected object's verified bytes and its private opening. Its independent receiver checks an authenticated commitment to the exact ciphertext, destination key and delivery operation. [Hybrid wire, interoperability and measurements](knowledge-hybrid-delivery.md) · [Durable reference-host admission](knowledge-delivery-journal.md)
