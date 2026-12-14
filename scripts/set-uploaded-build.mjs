#!/usr/bin/env node
/**
 * set-uploaded-build.mjs — write the build number Apple just accepted into store.json.
 *
 * store.json carries two numbers. `build` is the one attached to the App Store
 * version, so it changes only when a version is submitted. `uploadedBuild` is the
 * newest ipa uploaded to TestFlight. Only Apple knows when an upload lands, which is
 * why the iOS workflow runs this after the upload step succeeds and commits the
 * result: the field stays true to Apple without anyone remembering to edit it.
 *
 *   node scripts/set-uploaded-build.mjs 121
 *   UPLOADED_BUILD=121 node scripts/set-uploaded-build.mjs
 *
 * The record only moves forward. A number that is not higher than the one already
 * there is refused, so re-running an old tag cannot walk the field backwards and
 * hand a number Apple has taken to the next build.
 */
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function say(line) {
  writeSync(1, `${line}\n`);
}

function die(message) {
  writeSync(2, `::error::${message}\n`);
  process.exit(1);
}

/** Walk up to the checkout root, so the script works from any working directory. */
function repoRoot() {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

const ROOT = repoRoot();
const STORE_PATH = join(ROOT, 'store.json');

const asked = (process.argv[2] ?? process.env.UPLOADED_BUILD ?? '').trim();
if (!asked) die('name the build number: node scripts/set-uploaded-build.mjs 121');
if (!/^\d+$/.test(asked)) die(`"${asked}" is not a build number; store.json holds digits only`);

if (!existsSync(STORE_PATH)) die(`no store.json at ${STORE_PATH}`);
const text = readFileSync(STORE_PATH, 'utf8');

let store;
try {
  store = JSON.parse(text);
} catch (err) {
  die(`store.json is not valid JSON: ${err.message}`);
}

const recorded = store.uploadedBuild === undefined ? '' : String(store.uploadedBuild);
if (recorded && !/^\d+$/.test(recorded)) {
  die(`store.json uploadedBuild "${recorded}" is not a build number; correct it before this moves forward`);
}
if (recorded && Number(recorded) >= Number(asked)) {
  say(`store.json already records uploadedBuild ${recorded}; ${asked} is not newer, nothing written`);
  process.exit(0);
}

// Rebuild in the order the file already has, so the new field lands next to `build`
// and a diff shows one line rather than the whole record.
const next = {};
for (const [key, value] of Object.entries(store)) {
  next[key] = value;
  if (key === 'build' && recorded === '') next.uploadedBuild = asked;
}
next.uploadedBuild = asked;

// Keep the line endings and the final newline the file arrived with: this runs on a
// Linux runner, and a rewrite that changed them would commit the whole file.
const eol = text.includes('\r\n') ? '\r\n' : '\n';
const body = JSON.stringify(next, null, 2).replace(/\n/g, eol);
writeFileSync(STORE_PATH, /\r?\n$/.test(text) ? `${body}${eol}` : body);
say(`store.json uploadedBuild ${recorded || 'unset'} -> ${asked}`);
