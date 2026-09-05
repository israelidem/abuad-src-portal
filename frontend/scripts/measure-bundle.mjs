/**
 * Measures the critical-path payload of a production build.
 *
 * WHY THIS EXISTS
 * ------------------------------------------------------------
 * `vite build` prints every emitted chunk, which answers "how big is the app"
 * but not the question that matters to a student on mobile data: *how many
 * bytes must arrive before the first paint*. Those are two very different
 * numbers here — the largest chunk in the build is the analytics page, which
 * almost nobody loads.
 *
 * The critical path is what `dist/index.html` asks for eagerly:
 *
 *   - the entry `<script type="module">`
 *   - every `<link rel="modulepreload">`  (a high-priority fetch, not a hint)
 *   - every `<link rel="stylesheet">`
 *
 * Reading it from the built HTML rather than from the config is deliberate.
 * A `manualChunks` group can silently promote a lazy dependency into the
 * preload set, which is exactly the defect this script was written to catch:
 * naming `charts` as a manual chunk added a modulepreload for ~116 kB gzipped
 * of Recharts to every page load, including for signed-out visitors who cannot
 * reach the only route that uses it. The config comment asserted the opposite.
 * Only the output tells the truth.
 *
 * USAGE
 * ------------------------------------------------------------
 *   npm run build && node scripts/measure-bundle.mjs
 *
 *   node scripts/measure-bundle.mjs --json
 *       Machine-readable, for recording a baseline.
 *
 *   node scripts/measure-bundle.mjs --baseline <path.json>
 *       Compares against a previously recorded baseline and exits non-zero if
 *       the critical path has grown. Suitable for CI.
 *
 * Sizes are gzipped, because that is what crosses the network. Brotli would be
 * a little smaller again; gzip is the conservative figure and is what Vite
 * reports, so the two are comparable.
 */

import { gzipSync } from 'node:zlib';
import { readFile, stat } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', 'dist');

const asJson = process.argv.includes('--json');
const baselineIdx = process.argv.indexOf('--baseline');
const baselinePath = baselineIdx === -1 ? null : process.argv[baselineIdx + 1];

const kb = (bytes) => Number((bytes / 1024).toFixed(2));

/**
 * Extracts the eagerly-fetched asset URLs from the built HTML.
 *
 * `modulepreload` is included and `preload`/`prefetch` are not: the former is a
 * committed high-priority fetch of a module the browser will execute, while the
 * latter two are hints the browser may defer or ignore. Conflating them would
 * overstate the critical path.
 */
const criticalAssets = (html) => {
  const found = new Map();

  const add = (url, kind) => {
    if (!url || !url.startsWith('/assets/')) return;
    // A URL can legitimately appear as both the entry and a preload; the first
    // classification wins so the report does not double-count bytes.
    if (!found.has(url)) found.set(url, kind);
  };

  for (const m of html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)) {
    add(m[1], 'entry');
  }
  for (const m of html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)) {
    add(m[1], 'modulepreload');
  }
  for (const m of html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)) {
    add(m[1], 'stylesheet');
  }

  return found;
};

async function main() {
  try {
    await stat(DIST);
  } catch {
    console.error(`No build found at ${DIST}. Run "npm run build" first.`);
    process.exitCode = 1;
    return;
  }

  const htmlPath = resolve(DIST, 'index.html');
  const html = await readFile(htmlPath, 'utf8');
  const htmlRaw = Buffer.byteLength(html);
  const htmlGzip = gzipSync(html).byteLength;

  const assets = criticalAssets(html);
  const rows = [];

  for (const [url, kind] of assets) {
    const filePath = resolve(DIST, url.replace(/^\//, ''));
    let raw = 0;
    let gzip = 0;
    try {
      const buf = await readFile(filePath);
      raw = buf.byteLength;
      gzip = gzipSync(buf).byteLength;
    } catch {
      console.error(`  WARNING: ${url} is referenced by index.html but missing from dist/`);
      process.exitCode = 1;
      continue;
    }
    rows.push({ file: basename(filePath), url, kind, rawBytes: raw, gzipBytes: gzip });
  }

  rows.sort((a, b) => b.gzipBytes - a.gzipBytes);

  const totalGzip = htmlGzip + rows.reduce((sum, r) => sum + r.gzipBytes, 0);
  const totalRaw = htmlRaw + rows.reduce((sum, r) => sum + r.rawBytes, 0);

  const result = {
    measuredAt: new Date().toISOString(),
    criticalPath: {
      assetCount: rows.length + 1,
      totalRawKb: kb(totalRaw),
      totalGzipKb: kb(totalGzip),
    },
    assets: [
      { file: 'index.html', url: '/index.html', kind: 'document', rawKb: kb(htmlRaw), gzipKb: kb(htmlGzip) },
      ...rows.map((r) => ({
        file: r.file,
        url: r.url,
        kind: r.kind,
        rawKb: kb(r.rawBytes),
        gzipKb: kb(r.gzipBytes),
      })),
    ],
  };

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('\nCritical-path payload (what arrives before first paint)');
    console.log('='.repeat(74));
    console.log(`  ${'gzip'.padStart(9)} ${'raw'.padStart(9)}  kind            file`);
    for (const a of result.assets) {
      console.log(
        `  ${String(a.gzipKb).padStart(9)} ${String(a.rawKb).padStart(9)}  ` +
          `${a.kind.padEnd(15)} ${a.file}`
      );
    }
    console.log('-'.repeat(74));
    console.log(
      `  ${String(result.criticalPath.totalGzipKb).padStart(9)} ` +
        `${String(result.criticalPath.totalRawKb).padStart(9)}  TOTAL (${result.criticalPath.assetCount} assets)`
    );
    console.log(
      '\n  Everything else in dist/ is lazy: fetched on the route that needs it.\n' +
        '  If a chunk appears above that only one lazy route uses, a manualChunks\n' +
        '  group is promoting it onto the critical path. That is a regression.\n'
    );
  }

  if (baselinePath) {
    /*
     * BOM stripped before parsing. A baseline recorded on Windows with
     * `... --json | Out-File -Encoding UTF8` gets a UTF-8 BOM, and JSON.parse
     * rejects it with "Unexpected token" — an unhelpful failure for a file that
     * is otherwise perfectly valid.
     */
    const text = (await readFile(resolve(process.cwd(), baselinePath), 'utf8')).replace(/^\uFEFF/, '');
    const previous = JSON.parse(text);
    const before = previous.criticalPath.totalGzipKb;
    const after = result.criticalPath.totalGzipKb;
    const delta = Number((after - before).toFixed(2));
    const pct = before === 0 ? 0 : Number(((delta / before) * 100).toFixed(1));

    console.log(
      `Baseline ${baselinePath}: ${before} kB -> ${after} kB ` +
        `(${delta >= 0 ? '+' : ''}${delta} kB, ${pct >= 0 ? '+' : ''}${pct}%)`
    );

    // 2% of tolerance absorbs hash-length and minifier jitter without letting a
    // real regression through.
    if (delta > before * 0.02) {
      console.error('\nCritical path grew by more than 2%. Investigate before shipping.\n');
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
