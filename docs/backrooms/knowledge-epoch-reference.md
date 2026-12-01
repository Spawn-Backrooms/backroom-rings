# Receiving, correction and membership-epoch reference fence

Refs #10 #12 #14 #15. This isolated experiment builds on #40's selected-release and receiving-review contracts. It changes neither the v0 membership rule nor any existing signing bytes, ciphertext format, key derivation, package export or release identity.

At the native effect boundary bind the selected release and record digests, selection ID, recipient owner/project/room, actor/installation, audience, fresh grant ID/epoch, current policy/key epochs, record epoch, purpose and exact operation. Only a trusted current observation can confirm the matching use. A preview or historical receipt cannot serve as that observation. Unknown authority, removal, revocation, correction, expiry, or unresolved lineage fails closed. Old ciphertext requires an explicit current historical-read entitlement; historical writes and future records are refused. Rejoining must obtain fresh membership/grant authority; historical entitlement is not restored automatically. Append correction/revocation evidence, do not rewrite prior receipts. Reading a historical receipt is a distinct metadata/audit operation, not a plaintext grant.

The host must independently resolve original release rights and exact bytes, authenticate receiving review, enforce inactive child creation and separate task admission, recheck after async resolution, and consume authority/fence in the actual commit. This pure predicate neither resolves a current observation nor creates a new authority registry. In particular, it cannot detect a stale snapshot if the caller incorrectly supplies one as current. Never send keys or live source state with a release.

## Key-management decision gate

Two candidate mechanisms remain to be reviewed: owner-managed independent random epoch secrets with fresh per-recipient key delivery (simpler custody, explicit membership rotation, centralized trust/recovery); MLS as specified by RFC 9420 (standard group state evolution and forward secrecy/post-compromise security under its assumptions, additional authenticated membership, commit sequencing, persistence and recovery complexity). Neither is implemented by this fence. Do not derive every future epoch from a donor key disclosed to removed members. Select a maintained MLS implementation or a reviewed owner-managed design only after comparing custody, offline/rejoin/recovery, authenticated epoch transitions and cryptographic tests. No erasure of previously obtained plaintext is promised. A future protocol/circuit/key-management change needs separate review and versioning; this experiment does not make a v0 proof authorize rotated membership.

## Local qualification

`cd backrooms && node --experimental-strip-types --test tests/knowledge-epoch-policy.node.test.mjs`

Exact standalone tests passed 9/9 on Node 22.16.0 and strict isolated TypeScript 5.8.3. Removing revocation/membership/correction and explicit history checks fails five test groups; restored candidate passes all nine. Full pinned SDK/package, cryptographic membership transition, authenticated receiving/recipient project integration, and independent review remain open. Keep #40 and this stacked experiment in draft until their respective checks and genuine contributor certification pass.
