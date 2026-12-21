/**
 * One check for the web files Sage ships.
 *
 *   node scripts/check-web-assets.mjs --match <dir>
 *     Compare a built copy of public/ (an iOS archive or desktop build) with
 *     this checkout, and check its index.html and service worker agree.
 *
 *   node scripts/check-web-assets.mjs --url <origin>
 *     Read a deployed origin back: the HTML names this checkout's asset
 *     versions, every shipped file matches, and /api/health is ready for sync.
 *
 * Without arguments it only checks the checkout's own public/ shell.
 * No hardcoded asset versions: they come from public/index.html, so a routine
 * version bump does not also need an edit to a release workflow.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(ROOT, 'public');
const VERSIONED = ['styles.css', 'app.js', 'shell.js', 'profile.js'];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    throw new Error(`Missing file: ${path.relative(ROOT, file) || file}`);
  }
}

async function listFiles(dir) {
  const files = [];
  async function walk(current, prefix) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel);
      else if (entry.isFile()) files.push(rel);
    }
  }
  await walk(dir, '');
  return files;
}

/** Checks the shell in one directory and returns its versioned asset tokens. */
async function checkShell(dir) {
  const label = path.relative(ROOT, dir) || dir;
  const html = await readText(path.join(dir, 'index.html'));
  const sw = await readText(path.join(dir, 'sw.js'));

  const cache = sw.match(/const CACHE = '(sage-shell-v\d+)'/);
  if (!cache) throw new Error(`${label}/sw.js has no versioned shell cache`);

  const versions = VERSIONED.map((name) => {
    const htmlMatch = html.match(new RegExp(`['"]\\/?${escapeRegExp(name)}\\?v=([0-9][0-9A-Za-z._-]*)['"]`));
    if (!htmlMatch) throw new Error(`${label}/index.html does not load ${name}?v=...`);
    const swMatch = sw.match(new RegExp(`/${escapeRegExp(name)}\\?v=([0-9][0-9A-Za-z._-]*)`));
    if (!swMatch) throw new Error(`${label}/sw.js does not cache ${name}?v=...`);
    if (swMatch[1] !== htmlMatch[1]) {
      throw new Error(`${label}: index.html loads ${name}?v=${htmlMatch[1]}, sw.js caches ${name}?v=${swMatch[1]}`);
    }
    return `${name}?v=${htmlMatch[1]}`;
  });

  const shellMatch = sw.match(/const SHELL = \[([\s\S]*?)\];/);
  if (!shellMatch) throw new Error(`${label}/sw.js has no SHELL list`);
  const entries = [...shellMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  if (!entries.length) throw new Error(`${label}/sw.js SHELL list is empty`);

  const paths = new Set();
  for (const entry of entries) {
    const clean = entry.split('?')[0];
    if (!clean.startsWith('/')) throw new Error(`${label}/sw.js SHELL entry is not a site path: ${entry}`);
    paths.add(clean);
    if (clean === '/') continue;
    const file = path.join(dir, clean.slice(1));
    try {
      await readFile(file);
    } catch {
      throw new Error(`${label}/sw.js caches a missing file: ${entry}`);
    }
  }
  for (const token of versions) {
    if (!paths.has(`/${token.split('?')[0]}`)) throw new Error(`${label}/sw.js SHELL is missing /${token}`);
  }

  // Every module loaded by the app shell must also be in the offline cache.
  const entryNames = [...html.matchAll(/<script[^>]+src="\/?([A-Za-z0-9_.-]+\.js)(?:\?[^"]*)?"/g)]
    .map((match) => match[1]);
  const pending = entryNames.map((name) => `/${name}`);
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!paths.has(file)) throw new Error(`${label}/sw.js SHELL is missing imported module ${file}`);
    const code = await readText(path.join(dir, file.slice(1)));
    for (const match of code.matchAll(/\bfrom\s+['"]\.\/([^'"]+)['"]/g)) {
      pending.push(`/${match[1]}`);
    }
  }

  return { versions, cache: cache[1], shellCount: entries.length };
}

async function compareDirectory(target) {
  const local = await checkShell(sourceDir);
  const copied = await checkShell(target);
  const files = await listFiles(sourceDir);
  const stale = [];
  for (const rel of files) {
    const expected = await readFile(path.join(sourceDir, rel));
    let actual;
    try {
      actual = await readFile(path.join(target, rel));
    } catch {
      stale.push(`missing ${rel}`);
      continue;
    }
    if (!expected.equals(actual)) stale.push(`different ${rel}`);
  }
  if (stale.length) throw new Error(`Archive web files do not match public/: ${stale.join(', ')}`);
  if (local.cache !== copied.cache) throw new Error('Archive service worker cache differs from this checkout');
  console.log(`web assets match: ${files.length} files · ${local.versions.join(', ')} · ${local.cache}`);
}

async function fetchBuffer(url) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, {
        headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${url} failed after 4 attempts: ${lastError?.message || lastError}`);
}

async function checkOrigin(origin) {
  const base = origin.replace(/\/+$/, '');
  const local = await checkShell(sourceDir);
  const stamp = `${Date.now()}`;

  const html = (await fetchBuffer(`${base}/?verify=${stamp}`)).toString('utf8');
  const missingVersions = local.versions.filter((token) => !html.includes(token));
  if (missingVersions.length) throw new Error(`Origin HTML is not serving this build: ${missingVersions.join(', ')}`);

  const files = await listFiles(sourceDir);
  const stale = [];
  for (const rel of files) {
    if (rel === 'index.html') continue;
    const urlPath = rel.split('/').map(encodeURIComponent).join('/');
    let actual;
    try {
      actual = await fetchBuffer(`${base}/${urlPath}?verify=${stamp}`);
    } catch (error) {
      stale.push(`${rel} (${error.message})`);
      continue;
    }
    const expected = await readFile(path.join(sourceDir, rel));
    if (!actual.equals(expected)) stale.push(`${rel} (different bytes)`);
  }
  if (stale.length) throw new Error(`Origin has missing or stale web files: ${stale.join(', ')}`);

  let health;
  try {
    health = JSON.parse((await fetchBuffer(`${base}/api/health?verify=${stamp}`)).toString('utf8'));
  } catch (error) {
    throw new Error(`Origin health check failed: ${error.message}`);
  }
  if (!health || health.ok !== true || health.sync !== 'app-key') {
    throw new Error('Origin health check failed: workspace sync is not ready');
  }
  console.log(`origin matches: ${files.length - 1} files · ${local.versions.join(', ')} · ${local.cache} · health OK`);
}

try {
  const args = process.argv.slice(2);
  let match = '';
  let origin = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--match' && args[i + 1]) match = args[++i];
    else if (args[i] === '--url' && args[i + 1]) origin = args[++i];
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (match && origin) throw new Error('Use either --match or --url, not both');
  if (match) await compareDirectory(path.resolve(match));
  else if (origin) await checkOrigin(origin);
  else {
    const local = await checkShell(sourceDir);
    console.log(`web shell OK: ${local.versions.join(', ')} · ${local.cache} · ${local.shellCount} cached entries`);
  }
} catch (error) {
  console.error(`check-web-assets: ${error.message}`);
  process.exit(1);
}
