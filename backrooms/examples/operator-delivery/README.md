# Two-operator knowledge transfer qualification

Two operators can run this offline exchange on their own installations. The source releases a synthetic work preference. The recipient admits and opens its exact bytes, rotates its native hybrid age key and receives the corrected preference. A reviewer can verify both operators’ signed receipts and the ciphertext commitments without either host database.

| Operation | Original | Correction |
| --- | --- | --- |
| Selected UTF-8 text | `Prefer a written handoff.` plus LF | `Prefer a written, numbered handoff.` plus LF |
| Knowledge revision | 0 with a null predecessor | 1 with the exact original blinded revision as its predecessor |
| Transport key | Recipient-generated ML-KEM-768 + X25519 key, epoch 1 | Independently generated replacement key, epoch 2 |
| What the recipient checks | Its approved manifest, source signatures, complete selection, object opening and current local grant | All original checks for the new release, plus the prior source and recipient witnesses, old-key decryption failure, supersession of the original and refusal of a new read under the old grant |

Both roles use the public `ReferenceHost`, the retained release journal and the actual Core Ed25519 + ML-DSA-65 verifier. Each host creates a dedicated qualification enrollment with its own signing keys. The recipient also creates its two private decryption identities. The scenario permits only the fixed public sample and expires each release and grant after 24 hours. This version reproduces initial transfer and an explicitly approved correction with transport key rotation. The existing host suite covers unchanged-manifest rewrapping, membership removal, rejoin and concurrent admission under a single controller. [Host lifecycle coverage](../../../docs/backrooms/knowledge-delivery-journal.md)

## Before starting

Each operator needs the same reviewed Rings checkout, Node 24 with ML-DSA-65 support, and a reviewed Core checkout containing the dual-release profile and verifier. The included rehearsal used Node 24.22.3 and the Core verifier files from merge `e445c8b0c2c4e2e694e9c514d867bbf19343dc34`. Run `npm ci && npm run build` from `backrooms/`. Commands below run in that directory. Set `CORE` to the local Core checkout. Define this shell function on each participating host.

```sh
tool() { node examples/operator-delivery/exchange.mjs "$@"; }
```

Each operator creates a fresh, owner-controlled directory with permissions `0700` and sets `PRIVATE_DIR` to its path. The tool stores its records beneath `PRIVATE_DIR/operator-delivery-v1`. The reference host uses a local development encryption key. Protect the full directory and its parent against access or path redirection by others. Keep the state available across restart and retries. Do not send a database, WAL, development key, identity, or release opening to the other operator or the reviewer.

Before each exchange, the operators agree on the named installations, source and recipient roles, scope of this public sample, and an authenticated channel for confirming card and plan fingerprints. Record each operator’s organizational authorization to act for that installation separately. The seven reviewer pins below must come from that approval record. A matching pair of signatures proves control of two signing key pairs; organization, host ownership and physical administration require independent evidence.

## Original release

1. **Source operator.** Choose stable operator and installation identifiers and create the public contact card.

   ```sh
   tool init "$PRIVATE_DIR" source "$OPERATOR_ID" "$INSTALLATION_ID" > source-card.json
   tool pin source-card.json
   ```

2. **Recipient operator.** Create the recipient card and a fresh 32-byte challenge. Exchange only the public cards and challenge. Confirm the independently displayed card fingerprints over the agreed channel as `SOURCE_PIN` and `RECIPIENT_PIN`. Use the same `FIRST_CHALLENGE` on both machines.

   ```sh
   tool init "$PRIVATE_DIR" recipient "$OPERATOR_ID" "$INSTALLATION_ID" > recipient-card.json
   tool pin recipient-card.json
   tool challenge
   ```

3. **Source operator.** Execute the approved send and give the recipient `offer.json`. Communicate the displayed plan fingerprint over the authenticated channel as `FIRST_PLAN`. It binds the challenge, code fingerprint, exact manifest, deadline, and public operator cards.

   ```sh
   tool send "$CORE" "$PRIVATE_DIR" recipient-card.json "$RECIPIENT_PIN" "$FIRST_CHALLENGE" > offer.json
   tool plan-pin offer.json
   ```

4. **Recipient operator.** Confirm the plan and grant locally. The command below explicitly authorizes this one synthetic operation. It authenticates the ciphertext, checks exact bytes through the journal and signs its acknowledgment. Send `ack.json` to the source and reviewer. Both parties can verify the two signatures from each role and the source’s two delivery signatures with the independent pins.

   ```sh
   tool receive "$CORE" "$PRIVATE_DIR" offer.json "$FIRST_CHALLENGE" "$SOURCE_PIN" "$FIRST_PLAN" > ack.json
   tool verify "$CORE" offer.json ack.json "$FIRST_CHALLENGE" "$SOURCE_PIN" "$RECIPIENT_PIN" "$FIRST_PLAN"
   ```

## Correct the preference and rotate recipient custody

1. **Recipient operator.** After admitting the original, generate the replacement transport key and a fresh challenge. Give the source only the new public card. Confirm its displayed fingerprint as `SECOND_RECIPIENT_PIN` and agree on `SECOND_CHALLENGE` separately. The operator witness keys remain enrolled across this transport rotation.

   ```sh
   tool rotate "$PRIVATE_DIR" "$FIRST_CHALLENGE" > rotated-card.json
   tool pin rotated-card.json
   tool challenge
   ```

2. **Source operator.** This command checks the original recipient’s signed acknowledgment, verifies continuity of both operator identities, retires use of the original at the source, and prepares a distinct signed release for the corrected revision. Give the recipient `correction.json` and independently confirm its plan fingerprint as `SECOND_PLAN`.

   ```sh
   tool send-correction "$CORE" "$PRIVATE_DIR" rotated-card.json "$SECOND_RECIPIENT_PIN" \
     "$SECOND_CHALLENGE" "$FIRST_CHALLENGE" ack.json > correction.json
   tool plan-pin correction.json
   ```

3. **Recipient operator.** Explicitly approve the correction and sign its outcome. The host verifies the replacement under its own present consent before modifying the original. It checks the full predecessor reference inside the privately opened knowledge envelope, supersedes the old release and confirms that a fresh read of the original fails. It proves locally that its old identity fails to decrypt this new file. It then retains and uses the new selected bytes. A crash during supersession can temporarily leave both revisions unavailable; repeating the same command resumes the retained operation.

   ```sh
   tool receive-correction "$CORE" "$PRIVATE_DIR" correction.json "$SECOND_CHALLENGE" \
     "$SOURCE_PIN" "$SECOND_PLAN" > corrected-ack.json
   ```

4. **Reviewer.** Collect all four JSON files and the two challenges, common source card fingerprint, two recipient card fingerprints and two plan fingerprints from independently authenticated records.

   ```sh
   tool verify-chain "$CORE" offer.json ack.json correction.json corrected-ack.json \
     "$FIRST_CHALLENGE" "$SECOND_CHALLENGE" "$SOURCE_PIN" "$RECIPIENT_PIN" \
     "$SECOND_RECIPIENT_PIN" "$FIRST_PLAN" "$SECOND_PLAN"
   ```

A passing run returns `matching_signed_correction_chain`. The reviewer checks both source and recipient witnesses, original delivery signatures, exact packet and ciphertext hashes, known output digests, old/new key distinction, and the correction’s link to the original signed acknowledgment. Private decryption, refusal under the old key and local grant checks are facts attested by the recipient. The retained report does not reveal the private keys or let a reviewer rerun decryption.

A sender or recipient retries using the same command, approved parameters, state and challenge. While the corresponding release remains current, it recovers the first ciphertext or acknowledgment. After supersession, the original’s historical evidence stays independently verifiable and a request for fresh use fails. Retraction cannot revoke bytes or keys that a former recipient already copied.

The contact cards and plans intentionally disclose operator labels, installation labels, public signing and encryption keys, manifest digest, validity window and challenges to the reviewer. The wire archives also reveal message size, public signed receipt metadata, sample digests and the relationship between the two operations. The selected revision openings stay inside the age ciphertext.

## Replay the local rehearsal

The included files came from separate local processes and separate protected directories on one machine, under one test controller. Their signed operator labels explicitly identify a rehearsal. They do not establish independently administered installations. The plan fingerprint includes the exact qualification code and compiled journal. To replay this historical transcript, use the Rings merge `d86d84f6c1861f5d74068d035cc3e84f0e5798be` and the Core version above. Build that Rings checkout with `npm ci && npm run build`, then run the following from its `backrooms/` directory. Fresh runs on updated builds produce their own plan fingerprints.


```sh
D=examples/operator-delivery/rehearsal
tool verify-chain "$CORE" "$D/offer.json" "$D/ack.json" "$D/correction.json" "$D/corrected-ack.json" \
 c13fa8a8f1aebe6790a0d9ee37f31cffef0ddaf22a69ea7f6364ed7f280d0da8 \
 fd5f9874aa778f50f71dd9cd37d8098442c8933eafc967a405d8e054ba326e42 \
 3aaf1cfbffa6aa3b45964e50bb1ad1354000bf69759a0a855ec4530fac86fb0c \
 2ec4ffd19ea8562a424aeaad685757e987f3890a58b322bde40e1d63f5b1b89f \
 2862362559dc7117649c934ddbc9fb5ba23cde06c1811cb3bcc9896b8ddae7eb \
 18cc24eb7b12d4a4e769316cb85279097ab2b51bc00a239787c33268ecaf28de \
 22a9dfd8a11ecf9f8591cc7c82f63fed6a6d916f9c6eff6cc4028120136b886d
```

The four wire artifacts total 79,008 bytes. The testing controller destroyed both synthetic private directories after generating the files. To regenerate the scenario with fresh keys, exercise retries, and test a genuinely dual-signed correction that points to the wrong blinded predecessor, run the cross-repository test from `backrooms/`. It uses a fresh process for each operator action.

```sh
BACKROOM_QUALIFICATION_CORE="$CORE" node --test examples/operator-delivery/exchange.test.mjs
```
