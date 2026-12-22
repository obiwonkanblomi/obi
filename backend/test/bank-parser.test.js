// Bank summaries feed the budget view; an off-by-one or a sign flip here
// would misreport someone's spending.
const test = require('node:test');
const assert = require('node:assert');
const { summarize } = require('../adam/bank-parser');

const tx = (amount, direction, category) => ({ amount, direction, category });

test('separates outgoing and incoming totals', () => {
  const s = summarize([tx(10, 'out', 'food'), tx(5, 'out', 'food'), tx(100, 'in', null)]);
  assert.equal(s.total, 3);
  assert.equal(s.outgoing, 2);
  assert.equal(s.incoming, 1);
  assert.equal(s.total_spent, 15);
  assert.equal(s.total_received, 100);
});

test('ranks categories by spend, highest first', () => {
  const s = summarize([
    tx(30, 'out', 'rent'),
    tx(10, 'out', 'food'),
    tx(20, 'out', 'food'),
    tx(5, 'out', 'gas'),
  ]);
  assert.deepEqual(s.top_categories, [
    { cat: 'rent', amt: 30 },
    { cat: 'food', amt: 30 },
    { cat: 'gas', amt: 5 },
  ]);
});

test('floating point sums are rounded to cents', () => {
  const s = summarize([tx(0.1, 'out', 'misc'), tx(0.2, 'out', 'misc')]);
  assert.equal(s.total_spent, 0.3);
});

test('incoming transactions are excluded from category spend', () => {
  const s = summarize([tx(50, 'in', 'refund')]);
  assert.equal(s.total_spent, 0);
  assert.deepEqual(s.top_categories, []);
});
