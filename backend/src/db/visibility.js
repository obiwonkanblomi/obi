// Shared SQL fragments for user-to-user visibility checks.
//
// Block semantic: if A blocks B (row blocks(A,B)), then EVERY
// discovery / content / messaging surface treats B as invisible to
// A and A as invisible to B. The one exception is that A keeps
// access to B's profile *shell* so they can find and lift the block.
// That exception is implemented inline at the profile-fetch site,
// not here.

// notBlockedSql(viewerExpr, targetExpr) → SQL fragment that is TRUE
// when neither side has blocked the other.
//
// Pass SQL expressions (column refs or parameter placeholders) — the
// helper does not parameterize anything itself, it just inlines the
// expressions you give it. Typical call:
//   `AND ${notBlockedSql('$1', 'u.id')}`
function notBlockedSql(viewerExpr, targetExpr) {
  return `NOT EXISTS (
    SELECT 1 FROM blocks _b
    WHERE (_b.blocker_id = ${viewerExpr} AND _b.blocked_id = ${targetExpr})
       OR (_b.blocker_id = ${targetExpr} AND _b.blocked_id = ${viewerExpr})
  )`;
}

module.exports = { notBlockedSql };
