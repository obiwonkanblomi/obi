// Bit-level Hamming distance between two equal-length hex strings.
// Returns null when either is missing or lengths disagree.
//
// Used by:
//   • routes/wifighter.js   — manual creator-initiated scan
//   • jobs/wifighter-nightly.js — nightly background scan
//   • (logical mirror of verify.js — kept identical so threshold
//     semantics stay aligned across both surfaces)
//
// MATCH_THRESHOLD is the single source of truth for "this hash pair
// is close enough to count as a match." It lives here so the manual
// scanner, the nightly scanner, and the verdict tiers can't silently
// drift apart. pHash is 64 bits; the probability of two random hashes
// landing inside threshold k is roughly P(Binomial(64, 0.5) ≤ k).
// At k=10 that's ~10⁻⁷ per comparison — essentially zero false
// positives even with millions of candidates — while still catching
// edits, recompressions, and light crops, which typically land in
// the 4–10 range.

const MATCH_THRESHOLD = 10;

function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    dist += ((x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1));
  }
  return dist;
}

function verdictFor(dist) {
  if (dist <= 3)  return 'identical';
  return 'edited';
}

module.exports = { hammingHex, verdictFor, MATCH_THRESHOLD };
