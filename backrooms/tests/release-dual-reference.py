"""Verify a fresh Rings/Node release against OpenSSL and the portable ML-DSA-65 C implementation.

Build the companion Rings package first. Pass the Core checkout and a local
pq-crystals/dilithium portable mode-3 shared library (reference revision
d35ba3fe5449bee3e6d43e1f296c3ca818bd36be) as the two positional arguments.
Private keys are generated inside the Node subprocess and never exported.
"""
import argparse
import base64
import ctypes
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
PROFILE = "spawn.knowledge-release.ed25519-ml-dsa-65.v1"
KEY_BINDING = {
    "issuerId": "example-issuer", "installationId": None, "keyEpoch": 2,
    "ed25519KeyId": "reverse-ed", "mlDsa65KeyId": "reverse-pq",
}

NODE_SENDER = """
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [sdkFile, coreFile] = process.argv.slice(1);
const sdk = await import(pathToFileURL(sdkFile).href);
const core = await import(pathToFileURL(coreFile).href);
const { canonical, binding } = JSON.parse(readFileSync(0, 'utf8'));
const ed = generateKeyPairSync('ed25519');
const pq = generateKeyPairSync('ml-dsa-65');
const { canonicalRelease, evidence } = await sdk.attestKnowledgeReleaseSelection(
  sdk.decodeCanonicalKnowledgeReleaseSelection(canonical), binding, {
    dualReleaseSigningBytes: core.dualReleaseSigningBytes,
    signEd25519: (bytes, id) => {
      if (id !== binding.ed25519KeyId) throw Error('wrong Ed25519 key ID');
      return sign(null, bytes, ed.privateKey);
    },
    signMlDsa65: (bytes, id) => {
      if (id !== binding.mlDsa65KeyId) throw Error('wrong ML-DSA key ID');
      return sign(null, bytes, pq.privateKey);
    },
  });
const spki = key => key.export({format:'der', type:'spki'}).toString('base64');
console.log(JSON.stringify({ canonicalRelease, binding: evidence.binding, profile: evidence.profile,
  edKey: spki(ed.publicKey), pqKey: spki(pq.publicKey),
  edSignature: Buffer.from(evidence.ed25519).toString('base64'),
  pqSignature: Buffer.from(evidence.mlDsa65).toString('base64') }));
"""


def framed(canonical, binding):
    header = [PROFILE, binding["issuerId"], binding["installationId"], binding["keyEpoch"],
              binding["ed25519KeyId"], binding["mlDsa65KeyId"]]
    return (json.dumps(header, separators=(",", ":")).encode("ascii") +
            b"\x00backrooms.knowledge.release-selection.signature.v1\n" + canonical.encode("utf-8"))


def run(core, library):
    fixture = json.loads((HERE / "fixtures/knowledge-release-dual-v1.json").read_text())
    canonical = fixture["canonicalRelease"]
    result = subprocess.run([
        "node", "--input-type=module", "-e", NODE_SENDER, "--",
        str(HERE.parent / "dist/client/index.js"),
        str(core.resolve() / "protocol/spawn-backend/src/backroom-privacy/knowledge-release-profile.ts"),
    ], input=json.dumps({"canonical": canonical, "binding": KEY_BINDING}), text=True,
       capture_output=True, check=True)
    signed = json.loads(result.stdout)
    if (signed["canonicalRelease"], signed["profile"], signed["binding"]) != (canonical, PROFILE, KEY_BINDING):
        raise ValueError("Unexpected sender profile, key scope or canonical bytes")
    binary = {k: base64.b64decode(signed[k], validate=True) for k in
              ("edKey", "pqKey", "edSignature", "pqSignature")}
    # RFC 9881 ML-DSA-65 SPKI with absent parameters, zero unused bits and a 1952-byte public key.
    prefix = bytes.fromhex("308207b2300b0609608648016503040312038207a100")
    if not binary["pqKey"].startswith(prefix) or len(binary["pqKey"]) != len(prefix) + 1952:
        raise ValueError("Unexpected ML-DSA-65 SPKI encoding")
    pq_key = binary["pqKey"][len(prefix):]
    pq_sig = binary["pqSignature"]
    if len(pq_sig) != 3309 or len(binary["edSignature"]) != 64:
        raise ValueError("Unexpected signature size")
    dll = ctypes.CDLL(str(library.resolve()))
    ref_verify = dll.pqcrystals_dilithium3_ref_verify
    ref_verify.argtypes = [ctypes.c_char_p, ctypes.c_size_t] * 3 + [ctypes.c_char_p]
    ref_verify.restype = ctypes.c_int
    changed = canonical.replace("example-selection-1", "example-selection-2")
    if changed == canonical:
        raise ValueError("Fixture has no selected object to change")
    cases = [("original", canonical, KEY_BINDING, True), ("changed selection", changed, KEY_BINDING, False),
             ("changed epoch", canonical, dict(KEY_BINDING, keyEpoch=3), False)]
    with TemporaryDirectory() as directory:
        root = Path(directory)
        key, sig, msg = root / "public.der", root / "signature", root / "message"
        key.write_bytes(binary["edKey"])
        sig.write_bytes(binary["edSignature"])
        for case, release, binding, expected in cases:
            message = framed(release, binding)
            msg.write_bytes(message)
            ed = subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform",
                                 "DER", "-inkey", str(key), "-sigfile", str(sig), "-in", str(msg)],
                                capture_output=True, text=True)
            if ed.returncode != 0 and (ed.returncode != 1 or "Signature Verification Failure" not in ed.stdout):
                raise RuntimeError(ed.stderr or ed.stdout)
            pq_result = ref_verify(pq_sig, len(pq_sig), message, len(message), b"", 0, pq_key)
            if pq_result not in (0, -1) or (ed.returncode == 0) != expected or (pq_result == 0) != expected:
                raise SystemExit(f"FAIL {case}: OpenSSL {ed.returncode}, C reference {pq_result}")
            outcome = "accept" if expected else "reject"
            print(f"PASS {case}: OpenSSL Ed25519 {outcome}, C reference ML-DSA-65 {outcome}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("core", type=Path)
    parser.add_argument("reference_library", type=Path)
    args = parser.parse_args()
    run(args.core, args.reference_library)
