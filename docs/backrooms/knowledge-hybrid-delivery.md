# Hybrid-encrypted knowledge release delivery

Use the package subpath `@spawn-backrooms/backroom-rings/delivery` to seal a signed selection for one enrolled recipient. The receiver supplies its own current delivery scope and verifies the source's signature on the ciphertext, the original release signatures and the exact transferred bytes. The opt-in adapter uses the published age hybrid recipient format with ML-KEM-768 and X25519. The encrypted SQLite reference host supplies operation identity, current authority, retry, correction and recovery. [Reference-host journal](knowledge-delivery-journal.md)

## Wire and trust inputs

1. The host authenticates the recipient owner, project and audience, and independently enrolls their native `age1pq1...` public key for a positive decimal recipient epoch. Keep the corresponding `AGE-SECRET-KEY-PQ-1...` identity in receiver custody. Separately resolve the source room and its enrolled Ed25519 and ML-DSA-65 verification keys. Resolve the current grant and permitted selection from local policy.
2. Pass `sealKnowledgeDelivery` the canonical signed release, its ordered, complete set of selected objects, private openings, current time, trusted signing policy and current delivery scope. The scope includes source, recipient, release ID, purpose, grant ID, canonical manifest SHA-256, recipient public key, recipient epoch, operation ID and optional predecessor operation ID. The existing exact-byte opening verifier checks every object, including workflow JSON with fractional values, and enforces the release validity window.
3. The sender encrypts a private canonical UTF-8 JSON bundle consisting of `canonicalRelease`, `evidence` and `objects`. Signatures and object bytes use standard padded base64. The sender then signs UTF-8 `backrooms.knowledge.delivery.age-mlkem768x25519.v1\n` followed by canonical JSON of `{scope,ciphertextSha256}` through the existing Core dual-signature framing and its source-room signing operations. The SHA-256 covers the exact binary age file. Changing any signed field or any ciphertext byte invalidates that delivery record. The outer JSON packet consists of `profile`, `evidence` and the base64 `ciphertext`.
4. Pass `openKnowledgeDelivery` the retained packet, local scope, receiver identity, current time, trusted keys and Core verifier. It checks the delivery signatures and exact recipient enrollment, decrypts the packet, then verifies the release and every selected opening. The host checks its current authorization again when committing or using the result. A fresh, authorized re-encryption links a new operation to the prior operation and preserves the exact original release signatures. A retry returns the host's first retained ciphertext.

This profile allows one unarmored native hybrid stanza. The sender generates it through typage, and the receiver checks the clear age header's fixed native shape before calling typage to authenticate and decrypt. An encrypted file with an additional recipient, a tag/key plugin, a passphrase or an unknown stanza falls outside this policy. The packet cap is 4 MiB of aggregate selected raw bytes and 8 MiB for the complete private bundle. These are in-memory reference-host limits. Treat sender custody, the recipient directory and current authorization as separate trust decisions.

## Who can see the data

| Participant or retained record | Information visible |
| --- | --- |
| Source authorization and encryption host | Original bytes, full selection and openings, operation history, declared target, recipient public key and timing. A custody-backed signer receives the domain-separated signed message. |
| Relay or unencrypted packet archive | Transfer timing, routing metadata supplied by the transport, exact packet size, age hybrid suite, and source signing identity, key IDs and epoch from the outer evidence. Identical retries are linkable. The encryption layer does not expose the recipient public key, item IDs, manifest digest or openings. |
| Authorized receiver and execution environment | Decryption identity, source signatures, release metadata, selected bytes and openings. The recipient can copy plaintext. The receiver's execution policy governs later use. |
| Removed recipient | Any plaintext or keys already acquired remain available to that recipient. Their previous key cannot open a fresh delivery for an independently generated replacement key. Access to an earlier ciphertext and the corresponding old identity permits decryption outside the reference host. |

## Reproduce the qualification

The reference implementation was Go age v1.4.0 for Linux amd64, archive SHA-256 `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd`, executable SHA-256 `6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af`. The independent TypeScript implementation was `age-encryption@0.3.1` at commit `38b8b10cb22409de0eaa8a617a01f16dc2e3f9f4`, with npm tarball and transitive versions locked in `backrooms/package-lock.json`. Both implementations opened the same published CCTV `hybrid` vector at commit `b88c4b206254ac543df240097e0f1fcc6a664821`. The repository carries the original vector as base64, including its upstream public test identity, and verifies its decoded SHA-256. [Go release](https://github.com/FiloSottile/age/releases/tag/v1.4.0) · [typage source](https://github.com/FiloSottile/typage/tree/38b8b10cb22409de0eaa8a617a01f16dc2e3f9f4) · [CCTV vector](https://github.com/C2SP/CCTV/blob/b88c4b206254ac543df240097e0f1fcc6a664821/age/testdata/hybrid) · [recipient specification](https://c2sp.org/age)

From `backrooms/`, set the path to the Go executable from the verified archive. The native fixture uses temporary synthetic keys.

```sh
npm ci
npm run check
npm run build
BACKROOM_AGE_EXECUTABLE=/path/to/age node --import tsx --test tests/knowledge-release-delivery.test.ts
node --import tsx tests/measure-knowledge-delivery.ts 0
node --import tsx tests/measure-knowledge-delivery.ts 1048576
```

The Go executable opened a TypeScript-produced signed selection. Go then encrypted that exact private bundle for a fresh authorized operation, and the TypeScript receiver authenticated the new delivery record and the original source signatures and opened the selected bytes. The additional tests exercised a wrong or removed identity, a changed grant, epoch, predecessor, target key or operation, swapped and corrupted ciphertext, an extra decryption recipient, expiry, unsupported recipient keys, and missing, duplicate or damaged selected bytes.

## Measured CPU, memory and overhead

Each row used a fresh Linux x86-64 Node v24.22.3 process and seven seal/open iterations over one byte-exact JSON workflow, with source and recipient keys generated once per process. Seal and open are wall-clock medians. Combined CPU counts user and system CPU during the seven pairs divided by seven. Peak RSS covers the entire process, including Node, the TypeScript loader and test fixture. Packet size includes both signature layers, private openings, base64 and the age header.

| Selected bytes | Binary age file | JSON packet | Median seal | Median open | Mean combined CPU | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 60 B | 8,791 B | 16,525 B | 9.2 ms | 9.3 ms | 37.4 ms | 116.1 MiB |
| 1,048,636 B | 1,407,236 B | 1,881,117 B | 207.6 ms | 153.0 ms | 394.4 ms | 328.5 MiB |

The underlying single-recipient native age format adds 1,627 bytes for this header, a 16-byte nonce and a 16-byte authentication tag per 64 KiB plaintext chunk, including the final chunk. The complete JSON packet adds 16,465 bytes over the small selected object and 832,481 bytes over the larger one. The measurement covers local cryptography and object verification. Independent physical custody, production deployment, network latency, group membership key agreement and continuous group sessions require separate qualification.
