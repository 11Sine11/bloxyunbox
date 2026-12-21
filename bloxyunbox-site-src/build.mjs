// Refresh the deployable copy of the site from the main bloxyunbox.html.
// Run: node bloxyunbox-site-src/build.mjs
// Then deploy with manifestPath "bloxyunbox-site-src/manifest.json".
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, '..');
const htmlPath = join(root, 'bloxyunbox.html');
const workerPath = join(dir, 'worker.js');
const html = readFileSync(htmlPath, 'utf8');
const worker = readFileSync(workerPath, 'utf8');

const problems = [];
const metaCount = (html.match(/<meta\s+name="site-version"\s+content="[^"]*">/gi) || []).length;
const htmlVersion = (html.match(/<meta\s+name="site-version"\s+content="([^"]+)">/i) || [])[1];
const workerVersion = (worker.match(/const SITE_VERSION\s*=\s*'([^']+)'/) || [])[1];
const changelogBlock = (html.match(/const SITE_CHANGELOG=\[([\s\S]*?)\n\];/) || [])[1] || '';
const changelogEntries = [...changelogBlock.matchAll(/\{\s*version:\s*'([^']+)'\s*,\s*date:\s*'([^']+)'\s*,\s*summary:\s*'([^']*)'\s*\}/g)];
const changelogVersions = changelogEntries.map(m => m[1]);

if (metaCount !== 1 || !htmlVersion) problems.push(`page meta site-version must exist once (found ${metaCount})`);
if (!workerVersion) problems.push('worker SITE_VERSION is missing');
if (htmlVersion && workerVersion && htmlVersion !== workerVersion) problems.push(`page meta is "${htmlVersion}" but worker SITE_VERSION is "${workerVersion}"`);
if (!changelogVersions.length) problems.push('SITE_CHANGELOG entries could not be read from bloxyunbox.html');
if (htmlVersion && changelogVersions[0] !== htmlVersion) problems.push(`newest SITE_CHANGELOG version is "${changelogVersions[0] || 'missing'}" but page/worker version is "${htmlVersion}"`);
if (htmlVersion && !html.includes(`id="changelogCur">v${htmlVersion}<`)) problems.push(`static changelog badge must show v${htmlVersion}`);
const changelogStarts = (changelogBlock.match(/\{\s*version\s*:/g) || []).length;
if (changelogStarts !== changelogEntries.length) problems.push(`every SITE_CHANGELOG entry must be {version:'...',date:'...',summary:'...'} (found ${changelogStarts} entries, parsed ${changelogEntries.length})`);
if (/\bchanges\s*:/.test(changelogBlock)) problems.push('SITE_CHANGELOG must use short summary lines only (no changes lists)');
changelogEntries.forEach(m => {
  const s = m[3].trim();
  if (!s) problems.push(`changelog ${m[1]} summary is empty`);
  if (s.length > 60) problems.push(`changelog ${m[1]} summary is too long (${s.length} chars, max 60): "${s}"`);
  if (/[\r\n]/.test(m[3])) problems.push(`changelog ${m[1]} summary must be one line`);
});

const seen = new Set();
const parsed = changelogVersions.map(v => {
  const parts = String(v).split('.').map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0)) problems.push(`changelog version "${v}" is not a dotted number`);
  return parts;
});
changelogVersions.forEach(v => {
  if (seen.has(v)) problems.push(`duplicate changelog version "${v}"`);
  seen.add(v);
});
for (let i = 1; i < parsed.length; i++) {
  const a = parsed[i - 1], b = parsed[i];
  let newer = false;
  for (let j = 0; j < Math.max(a.length, b.length); j++) {
    const x = a[j] || 0, y = b[j] || 0;
    if (x !== y) { newer = x > y; break; }
  }
  if (!newer) problems.push(`SITE_CHANGELOG must be ordered newest first (${changelogVersions[i - 1]} before ${changelogVersions[i]})`);
}

if (problems.length) {
  problems.forEach(p => console.error('Version check failed: ' + p));
  process.exit(1);
}

const outDir = join(dir, 'assets');
mkdirSync(outDir, { recursive: true });
const out = join(outDir, 'index.html');
writeFileSync(out, html);
console.log(`Prepared ${out} (v${htmlVersion}, changelog: ${changelogVersions.map(v => 'v' + v).join(', ')}, ${statSync(out).size} bytes)`);
