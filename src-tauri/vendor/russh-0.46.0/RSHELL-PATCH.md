# R-Shell compression compatibility backport

This directory contains russh 0.46.0 published by its upstream authors under
Apache-2.0. The original crates.io archive SHA-256 is
`c536b90d8e2468d8dedc8de2369383c101325e23fffa3a30de713032862a11d4`.
Source release: https://crates.io/crates/russh/0.46.0 ;
release source tag: https://github.com/Eugeny/russh/tree/v0.46.0 .

R-Shell pins this release to preserve its existing public API and the strict
key-exchange interoperability fix. Modified Rust source: `src/compression.rs`, adapting the upstream packet compression/decompression
loop fixes (https://github.com/Eugeny/russh/commit/24e2c374e65dbe92093a7c0bd858b616a206ce22 ;
first released in v0.63.2). The inflater is bounded using the upstream
256-KiB packet baseline plus protocol overhead, and both loops fail rather
than return partial input on stalled processing. The client-side packet path in
`src/client/kex.rs`, `src/client/mod.rs` and `src/client/encrypted.rs` is also
adapted so rekey control packets use the already-active compression stream;
the negotiated compression state resets after NEWKEYS as in upstream
https://github.com/Eugeny/russh/commit/98b7e913e1b2700128f3c3a284b230346004095f .
The original initial-KEX and uncompressed paths are unchanged.
These changes concern packet encoding and integrity, not cipher selection, host
verification, strict KEX, key derivation, or rekey thresholds.

The published standalone development Cargo.lock is omitted; R-Shell's own
Cargo.lock controls dependency resolution. Remove this override after a planned
migration to an upstream release carrying these fixes.
