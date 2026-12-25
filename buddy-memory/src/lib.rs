//! Collective Knowledge Graph engine library (ledger, snapshot, hybrid recall).
//! The JSON-RPC sidecar lives in `src/main.rs`; the Phase-4 bench is `src/bin/ckg-bench.rs`.

pub mod ann;
pub mod ann_f16;
#[cfg(feature = "embeddings")]
pub mod embed;

/// Literal scanned by the TypeScript resolver. Present only in an embeddings build,
/// and referenced from `Store::ensure_embedder` so the linker keeps the bytes.
#[cfg(feature = "embeddings")]
pub fn embeddings_build_marker() -> &'static str {
    "buddy-memory-embeddings-onnx"
}
pub mod model;
pub mod store;
pub mod vindex;
pub mod synth;
