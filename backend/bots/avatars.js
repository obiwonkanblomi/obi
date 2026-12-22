// Avatar URLs.
//
// DiceBear is free, returns deterministic SVGs from a seed, and supports
// many styles. We map each persona category to a style that suits its
// vibe (institutional accounts get logo-style identicons; people get
// portrait styles). Stored as the avatar URL directly — no MinIO upload.

const STYLE_BY_CATEGORY = {
  cel: 'avataaars',
  ath: 'big-smile',
  mus: 'lorelei',
  str: 'micah',
  pol: 'personas',
  inf: 'adventurer',
  gov: 'identicon',
  std: 'shapes',
  adt: 'lorelei',
  usr: 'thumbs',
};

function urlFor(categoryCode, seed) {
  const style = STYLE_BY_CATEGORY[categoryCode] || 'thumbs';
  const safeSeed = encodeURIComponent(seed);
  return `https://api.dicebear.com/9.x/${style}/svg?seed=${safeSeed}&size=256`;
}

module.exports = { urlFor };
