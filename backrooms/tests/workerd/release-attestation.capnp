using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [(name = "release-attestation", worker = (
    compatibilityDate = "2026-12-01",
    compatibilityFlags = ["webcrypto_modern_algorithms"],
    modules = [
      (name = "release-attestation.mjs", esModule = embed "release-attestation.mjs"),
      (name = "fixture", text = embed "../fixtures/knowledge-release-dual-v1.json"),
      (name = "release/knowledge-release-attestation.js", esModule = embed "../../dist/client/knowledge-release-attestation.js"),
      (name = "release/knowledge.js", esModule = embed "../../dist/client/knowledge.js"),
      (name = "release/codec.js", esModule = embed "../../dist/client/codec.js"),
      (name = "release/contracts.js", esModule = embed "../../dist/client/contracts.js"),
      (name = "release/release-bytes.js", esModule = embed "../../dist/client/release-bytes.js"),
      (name = "release/valibot", esModule = embed "../../node_modules/valibot/dist/index.js")
    ]
  ))]
);
