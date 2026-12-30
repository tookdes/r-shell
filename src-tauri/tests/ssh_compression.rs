//! Regression for partial SSH packet compression and decompression.
//! Runs without a server, with R-Shell's actual dependency lock.
use russh::compression::{Compress, Compression, Decompress};
use russh::CryptoVec;

#[test]
fn incompressible_packets_round_trip_without_truncation() {
    let mut comp = Compress::None;
    let mut decomp = Decompress::None;
    Compression::Zlib.init_compress(&mut comp);
    Compression::Zlib.init_decompress(&mut decomp);
    let mut cbuf = CryptoVec::new();
    let mut dbuf = CryptoVec::new();
    let mut seed = 42u32;
    // Continuous compression stream, like a real sequence of SSH packets.
    for size in [1, 100, 4096, 32777, 65536, 200000, 262144] {
        for _ in 0..16 {
            let payload: Vec<u8> = (0..size)
                .map(|_| {
                    seed ^= seed << 13;
                    seed ^= seed >> 17;
                    seed ^= seed << 5;
                    seed as u8
                })
                .collect();
            let compressed = comp.compress(&payload, &mut cbuf).unwrap();
            let actual = decomp.decompress(compressed, &mut dbuf).unwrap();
            assert_eq!(actual.len(), payload.len(), "packet length={size}");
            assert!(actual == payload, "packet data differs for size={size}");
        }
    }
}

#[test]
fn highly_compressible_packets_round_trip_without_truncation() {
    let mut comp = Compress::None;
    let mut decomp = Decompress::None;
    Compression::Zlib.init_compress(&mut comp);
    Compression::Zlib.init_decompress(&mut decomp);
    let mut cbuf = CryptoVec::new();
    let mut dbuf = CryptoVec::new();
    for size in [1, 100, 4096, 32777, 65536, 262144] {
        let payload = vec![b'a'; size];
        let compressed = comp.compress(&payload, &mut cbuf).unwrap();
        let actual = decomp.decompress(compressed, &mut dbuf).unwrap();
        assert_eq!(actual, payload.as_slice());
    }
}

#[test]
fn rejects_oversized_decompressed_packets() {
    let mut comp = Compress::None;
    let mut decomp = Decompress::None;
    Compression::Zlib.init_compress(&mut comp);
    Compression::Zlib.init_decompress(&mut decomp);
    let mut cbuf = CryptoVec::new();
    let mut dbuf = CryptoVec::new();
    let payload = vec![b'a'; 512 * 1024];
    let compressed = comp.compress(&payload, &mut cbuf).unwrap();
    assert!(decomp.decompress(compressed, &mut dbuf).is_err());
}
