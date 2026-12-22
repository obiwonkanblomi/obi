// Hamming distance and verdict thresholds underpin the copy-detection
// pipeline, so a silent change here would loosen every match decision.
const test = require('node:test');
const assert = require('node:assert');
const { hammingHex, verdictFor, MATCH_THRESHOLD } = require('../src/utils/hamming');

test('identical hashes have distance 0', () => {
  assert.equal(hammingHex('ffffffffffffffff', 'ffffffffffffffff'), 0);
  assert.equal(hammingHex('0', '0'), 0);
});

test('distance counts differing bits, not characters', () => {
  assert.equal(hammingHex('0', 'f'), 4);
  assert.equal(hammingHex('00', 'ff'), 8);
  assert.equal(hammingHex('0000', 'ffff'), 16);
});

test('mismatched or missing hashes return null rather than a number', () => {
  assert.equal(hammingHex('abc', 'abcd'), null);
  assert.equal(hammingHex(null, 'ab'), null);
  assert.equal(hammingHex('ab', undefined), null);
  assert.equal(hammingHex('', 'ab'), null);
});

test('verdict tiers: up to 3 identical, above that edited', () => {
  assert.equal(verdictFor(0), 'identical');
  assert.equal(verdictFor(3), 'identical');
  assert.equal(verdictFor(4), 'edited');
  assert.equal(verdictFor(10), 'edited');
});

test('match threshold is the documented value', () => {
  assert.equal(MATCH_THRESHOLD, 10);
});
