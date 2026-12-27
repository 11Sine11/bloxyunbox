// Refresh the deployable copy of the site from the main bloxyunbox.html.
// Run: node bloxyunbox-site-src/build.mjs
// Then deploy with manifestPath "bloxyunbox-site-src/manifest.json".
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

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
const startIdx = html.indexOf('const SITE_CHANGELOG=');
let changelogEntries = [];
if (startIdx === -1) {
  problems.push('SITE_CHANGELOG is missing from bloxyunbox.html');
} else {
  const arrStart = html.indexOf('[', startIdx);
  const endMatch = arrStart === -1 ? null : /\r?\n[ \t]*\];/.exec(html.slice(arrStart));
  if (!endMatch) {
    problems.push('SITE_CHANGELOG array could not be read from bloxyunbox.html (the array must end with a line that has only ];)');
  } else {
    const literal = html.slice(arrStart, arrStart + endMatch.index + endMatch[0].indexOf(']') + 1);
    try {
      const list = runInNewContext('(' + literal + ')', Object.create(null), { timeout: 1000 });
      if (!Array.isArray(list)) throw new Error('SITE_CHANGELOG is not an array');
      changelogEntries = list;
    } catch (e) {
      problems.push('SITE_CHANGELOG could not be read from bloxyunbox.html: ' + e.message);
    }
  }
}
const changelogVersions = changelogEntries.map(v => (v && typeof v.version === 'string') ? v.version : '');

if (metaCount !== 1 || !htmlVersion) problems.push(`page meta site-version must exist once (found ${metaCount})`);
if (!workerVersion) problems.push('worker SITE_VERSION is missing');
if (htmlVersion && workerVersion && htmlVersion !== workerVersion) problems.push(`page meta is "${htmlVersion}" but worker SITE_VERSION is "${workerVersion}"`);
const verCmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const p = x[i] || 0, q = y[i] || 0; if (p !== q) return p - q; } return 0; };
if (htmlVersion && changelogVersions.length && verCmp(changelogVersions[0], htmlVersion) > 0) problems.push(`newest SITE_CHANGELOG version is "${changelogVersions[0]}" but page/worker version is "${htmlVersion}"`);
if (htmlVersion && !html.includes(`id="changelogCur">v${htmlVersion}<`)) problems.push(`static changelog badge must show v${htmlVersion}`);
changelogEntries.forEach((entry, i) => {
  const label = entry && entry.version ? `changelog ${entry.version}` : `SITE_CHANGELOG entry #${i + 1}`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { problems.push(`${label} must be {version:'x.y',date:'...',summary:'...'}`); return; }
  const keys = Object.keys(entry).sort().join(',');
  if (keys !== 'date,summary,version' && keys !== 'changes,date,version') problems.push(`${label} must have only version, date and summary (or a changes list) (found: ${keys || 'none'})`);
  if (typeof entry.version !== 'string' || !entry.version.trim()) problems.push(`${label} version must be a non-empty string`);
  if (typeof entry.date !== 'string' || !entry.date.trim()) problems.push(`${label} date is missing`);
  if (Array.isArray(entry.changes)) {
    if (!entry.changes.length) { problems.push(`${label} changes must be a non-empty list`); return; }
    entry.changes.forEach((line, j) => {
      if (typeof line !== 'string' || !line.trim()) { problems.push(`${label} change #${j + 1} is empty`); return; }
      if (line.length > 80) problems.push(`${label} change #${j + 1} is too long (${line.length} chars, max 80): "${line}"`);
      if (/[\r\n]/.test(line)) problems.push(`${label} change #${j + 1} must be one line`);
    });
    return;
  }
  if (typeof entry.summary !== 'string') { problems.push(`${label} summary is missing`); return; }
  const s = entry.summary.trim();
  if (!s) problems.push(`${label} summary is empty`);
  if (s.length > 60) problems.push(`${label} summary is too long (${s.length} chars, max 60): "${s}"`);
  if (/[\r\n]/.test(entry.summary)) problems.push(`${label} summary must be one line`);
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
console.log(`Prepared ${out} (v${htmlVersion}, changelog: ${changelogVersions.map(v => 'v' + v).join(', ') || 'empty'}, ${statSync(out).size} bytes)`);
