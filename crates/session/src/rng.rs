//! Randomness as an injected dependency.

/// Source of cryptographically secure random bytes in production, and of
/// reproducible bytes in tests.
pub trait Rng: Send + Sync {
    /// Fills `out` with random bytes.
    fn fill(&mut self, out: &mut [u8]);

    /// Returns an independent generator, for a sub-machine that must own one
    /// (the handshake keeps its generator for its whole lifetime).
    fn split(&mut self) -> Box<dyn Rng>;
}

impl dyn Rng + '_ {
    /// Returns a random `i64`.
    pub fn next_i64(&mut self) -> i64 {
        let mut bytes = [0; 8];
        self.fill(&mut bytes);
        i64::from_le_bytes(bytes)
    }

    /// Returns a random `u32`.
    pub fn next_u32(&mut self) -> u32 {
        let mut bytes = [0; 4];
        self.fill(&mut bytes);
        u32::from_le_bytes(bytes)
    }
}

/// Operating-system randomness.
#[cfg(feature = "os-rng")]
#[derive(Clone, Copy, Debug, Default)]
pub struct OsRng;

#[cfg(feature = "os-rng")]
impl Rng for OsRng {
    fn fill(&mut self, out: &mut [u8]) {
        // An OS without a working CSPRNG cannot run a secure session at all.
        getrandom::fill(out).expect("operating system random source failed");
    }

    fn split(&mut self) -> Box<dyn Rng> {
        Box::new(OsRng)
    }
}

/// Deterministic generator for tests and simulations. Not secure.
#[derive(Clone, Debug)]
pub struct SeededRng {
    state: u64,
}

impl SeededRng {
    /// Creates a generator from a seed; equal seeds give equal streams.
    pub fn new(seed: u64) -> Self {
        Self {
            state: seed ^ 0x9e37_79b9_7f4a_7c15,
        }
    }

    fn next_u64(&mut self) -> u64 {
        // SplitMix64.
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

impl Rng for SeededRng {
    fn fill(&mut self, out: &mut [u8]) {
        for chunk in out.chunks_mut(8) {
            let bytes = self.next_u64().to_le_bytes();
            chunk.copy_from_slice(&bytes[..chunk.len()]);
        }
    }

    fn split(&mut self) -> Box<dyn Rng> {
        Box::new(SeededRng::new(self.next_u64()))
    }
}
