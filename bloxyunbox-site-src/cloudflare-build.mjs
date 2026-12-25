// Build the site for Cloudflare Workers from the GitHub repo.
// The repo keeps VERIFY_PROXY and RBX_API empty; this copies them from the
// build environment, then runs build.mjs to check versions and write assets/.
// Run: RBX_API=... VERIFY_PROXY=... node bloxyunbox-site-src/cloudflare-build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, '..');
const rbxApi = String(process.env.RBX_API || '').trim();
const verifyProxy = String(process.env.VERIFY_PROXY || '').trim();
const HTTPS_URL = /^https:\/\/[^\s'"<>]+$/;

for (const [name, value] of [['RBX_API', rbxApi], ['VERIFY_PROXY', verifyProxy]]) {
  if (!HTTPS_URL.test(value)) {
    console.error(`${name} must be set to an https URL (got ${value ? 'a value that is not an https URL' : 'nothing'})`);
    process.exit(1);
  }
}

const htmlPath = join(root, 'bloxyunbox.html');
const workerPath = join(dir, 'worker.js');
let html = readFileSync(htmlPath, 'utf8');
let worker = readFileSync(workerPath, 'utf8');

if (html.includes("var RBX_API=''")) {
  html = html.replace("var RBX_API=''", `var RBX_API='${rbxApi}'`);
} else if (!html.includes(`var RBX_API='${rbxApi}'`)) {
  console.error('bloxyunbox.html has no empty RBX_API slot and does not already use this RBX_API');
  process.exit(1);
}

if (worker.includes("const VERIFY_PROXY = '';")) {
  worker = worker.replace("const VERIFY_PROXY = '';", `const VERIFY_PROXY = '${verifyProxy}';`);
} else if (!worker.includes(`const VERIFY_PROXY = '${verifyProxy}';`)) {
  console.error('worker.js has no empty VERIFY_PROXY slot and does not already use this VERIFY_PROXY');
  process.exit(1);
}

writeFileSync(htmlPath, html);
writeFileSync(workerPath, worker);
execFileSync(process.execPath, [join(dir, 'build.mjs')], { cwd: root, stdio: 'inherit' });
