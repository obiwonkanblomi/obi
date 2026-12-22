#!/usr/bin/env node
// CLI for services/pk3-normalize — make a Doom/UZDoom .pk3 web-safe for
// uzdoom-wasm (browser playback). Also the manual/ops entry point.
//
//   node scripts/normalize-pk3.js <input.pk3> [output.pk3]
//
// If output is omitted, writes "<input>-websafe.pk3" next to the input.
// The input file is never modified.

const fs = require('fs');
const path = require('path');
const { normalizePk3 } = require('../src/services/pk3-normalize');

async function main() {
  const [, , inPath, outArg] = process.argv;
  if (!inPath) {
    console.error('usage: node scripts/normalize-pk3.js <input.pk3> [output.pk3]');
    process.exit(2);
  }
  if (!fs.existsSync(inPath)) {
    console.error(`input not found: ${inPath}`);
    process.exit(2);
  }
  const outPath = outArg || inPath.replace(/(\.pk3|\.wad|\.zip)?$/i, '') + '-websafe.pk3';

  const inBuf = fs.readFileSync(inPath);
  console.log(`in : ${inPath} (${(inBuf.length / 1048576).toFixed(1)} MB)`);

  const t0 = Date.now();
  const { buffer, changed, report } = await normalizePk3(inBuf, {
    onProgress: (m) => console.log(`  · ${m}`),
    verify: true,
  });

  if (!changed) {
    console.log('nothing needed conversion — already web-safe. No output written.');
    return;
  }

  fs.writeFileSync(outPath, buffer);

  // grouped summary
  const byKind = {};
  for (const c of report.converted) byKind[c.from] = (byKind[c.from] || 0) + 1;
  console.log('\nconverted by kind:');
  for (const [k, v] of Object.entries(byKind).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(3)}  ${k} -> 16-bit WAV`);
  }
  console.log(`\nscanned=${report.scanned}  safe=${report.safe}  converted=${report.converted.length}  errors=${report.errors.length}`);
  if (report.errors.length) {
    console.log('errors:');
    for (const e of report.errors) console.log(`  !! ${e.name}: ${e.error}`);
  }
  if (report.remaining != null) {
    console.log(`self-check: ${report.remaining} audio lumps still non-web-safe ${report.remaining === 0 ? '✅' : '❌'}`);
  }
  console.log(`\nout: ${outPath} (${(buffer.length / 1048576).toFixed(1)} MB)  in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
