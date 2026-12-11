#!/usr/bin/env node
/**
 * The analysis bundle is an archive, and an archive is only usable if a reader can
 * walk its directory, check every entry and find the bytes where it says they are.
 * These checks build a bundle from a course with a recording, then read the ZIP
 * back: the names, the CRCs, the stored sizes, and the audio beside the transcript.
 *
 * Run: node scripts/test-bundle.mjs
 */
import assert from 'node:assert/strict';
import { buildAnalysis, analysisPdf } from '../public/analysis.js';
import { analysisBundle, bundleName, workspaceBundle, workspaceBundleName } from '../public/bundle.js';
import { crc32, zipStore } from '../public/zip.js';

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`  ok   ${label}`);
}

/* A reader for the archive: the directory first, then each local header, and the
   bytes at the offset the directory names. Method 0 only, which is what we write. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  assert.ok(end >= 0, 'the archive ends with a directory record');
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  const start = view.getUint32(end + 16, true);
  assert.equal(view.getUint16(end + 8, true), count, 'the directory counts one disk');

  const files = new Map();
  let at = start;
  for (let i = 0; i < count; i += 1) {
    assert.equal(view.getUint32(at, true), 0x02014b50, `entry ${i + 1} has a central header`);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const stored = view.getUint32(at + 20, true);
    const plain = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));

    assert.equal(method, 0, `${name} is stored, not deflated`);
    assert.equal(stored, plain, `${name} stores its plain size`);
    assert.equal(view.getUint32(local, true), 0x04034b50, `${name} starts at a local header`);
    const localName = view.getUint16(local + 26, true);
    const localExtra = view.getUint16(local + 28, true);
    const data = bytes.subarray(local + 30 + localName + localExtra, local + 30 + localName + localExtra + plain);
    assert.equal(crc32(data), crc, `${name} matches the CRC in the directory`);
    files.set(name, data);
    at += 46 + nameLength + extra + comment;
  }
  assert.equal(at, start + size, 'the directory ends where its size says');
  return files;
}

// A stored archive keeps a name with an accent, and a name with a slash is a folder.
const small = unzip(
  zipStore([
    { name: 'Méthodes/notes.txt', data: 'Première ligne', date: Date.UTC(2026, 11, 8, 9, 0, 0) },
    { name: 'empty.txt', data: '', date: Date.UTC(2026, 11, 8, 9, 0, 0) },
  ])
);
assert.equal(new TextDecoder().decode(small.get('Méthodes/notes.txt')), 'Première ligne', 'text survives a UTF-8 name');
assert.equal(small.get('empty.txt').length, 0, 'an empty file is an entry, not a missing one');
ok('an archive keeps its names, its folders and its empty files');

const recording = new TextEncoder().encode('Opus-Bytes-0123456789');
const source = {
  persona: { course: 'BIO 201', tone: 'warm', depth: 'balanced', humour: 3, risk: 2, traits: [] },
  language: 'en',
  transcript: [
    { at: Date.UTC(2026, 11, 8, 9, 0, 0), offset: 0, text: 'Osmosis moves water across a membrane.' },
    { at: Date.UTC(2026, 11, 8, 9, 0, 30), offset: 30, text: 'A plant cell does not burst.' },
  ],
  notes: [],
  foundation: [],
  history: { answers: [], quizzes: [], essays: [], sources: [], papers: [] },
  memory: [],
  evolution: [],
  audio: [{ file: 'audio/lecture-01-00m00s.webm', start: 0, bytes: recording.length, type: 'audio/webm' }],
};
const doc = buildAnalysis(source, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
assert.equal(doc.counts.audio, 1, 'the record counts the recording');
assert.equal(doc.audio[0].file, 'audio/lecture-01-00m00s.webm', 'the record names the file');
const pageText = new TextDecoder('latin1').decode(analysisPdf(doc));
assert.ok(pageText.includes('Recordings on this device'), 'the PDF marks the recordings');
assert.ok(pageText.includes('audio/lecture-01-00m00s.webm'), 'the PDF names the file the transcript refers to');
ok('the record carries the recording and where it starts');

const bundle = unzip(
  await analysisBundle(doc, [
    { file: 'audio/lecture-01-00m00s.webm', start: 0, bytes: recording.length, type: 'audio/webm', blob: new Blob([recording]) },
  ])
);
for (const name of ['README.txt', 'analysis.pdf', 'analysis.md', 'analysis.json']) {
  assert.ok(bundle.has(name), `the bundle holds ${name}`);
}
assert.deepEqual([...bundle.get('analysis.pdf')], [...analysisPdf(doc)], 'the PDF in the bundle is the document');
assert.ok(new TextDecoder().decode(bundle.get('analysis.md')).includes('## Recordings on this device'), 'the Markdown names the recordings');
assert.ok(new TextDecoder().decode(bundle.get('README.txt')).includes('recording 12:04'), 'the README says how a position joins a file to the text');
assert.equal(JSON.parse(new TextDecoder().decode(bundle.get('analysis.json'))).counts.audio, 1, 'the JSON counts the recording');
assert.deepEqual([...bundle.get('audio/lecture-01-00m00s.webm')], [...recording], 'the audio is beside the transcript, byte for byte');
assert.equal(bundleName(doc), 'sage-bio-201-2026-12-08-analysis.zip', 'the download is named for the course and the day');
ok('one course becomes an archive with the recording beside the transcript');

const silent = unzip(await analysisBundle(buildAnalysis({ persona: { course: 'Empty 101' } }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) })));
assert.ok(![...silent.keys()].some((name) => name.startsWith('audio/')), 'a course with no recording has no audio folder');
assert.ok(new TextDecoder().decode(silent.get('README.txt')).includes('transcript only'), 'the README says why the audio is missing');
ok('a course with no recording says so instead of naming a file that is not there');

const one = buildAnalysis({ persona: { course: 'BIO 201' }, transcript: [] }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
const two = buildAnalysis({ persona: { course: 'BIO 201' } }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
const three = buildAnalysis({ persona: { course: 'CHEM 2' } }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
const workspace = unzip(
  await workspaceBundle([
    { doc: one, audio: [{ file: 'audio/lecture-01-00m00s.webm', blob: new Blob([recording]) }] },
    { doc: two, audio: [] },
    { doc: three, audio: [] },
  ])
);
const index = JSON.parse(new TextDecoder().decode(workspace.get('workspace.json')));
assert.equal(index.kind, 'sage.workspace-analysis', 'the workspace has its own record');
assert.deepEqual(index.courses.map((course) => course.folder), ['bio-201', 'bio-201-2', 'chem-2'], 'two courses of one name get their own folders');
assert.ok(workspace.has('bio-201/analysis.pdf'), 'the first course has its documents');
assert.ok(workspace.has('bio-201-2/analysis.md'), 'the second course keeps its own copy');
assert.ok(workspace.has('chem-2/analysis.json'), 'every course is in the archive');
assert.ok(workspace.has('bio-201/audio/lecture-01-00m00s.webm'), 'the recording sits with the course that holds it');
assert.ok(![...workspace.keys()].some((name) => name.startsWith('chem-2/audio/')), 'a course with no recording gets no audio folder');
assert.ok(new TextDecoder().decode(workspace.get('README.txt')).includes('CHEM 2'), 'the README lists every course');
assert.equal(workspaceBundleName(one), 'sage-workspace-2026-12-08-analysis.zip', 'the workspace download is named for the day');
ok('the whole workspace becomes one archive, a folder for each course');

console.log(`\n${passed} passed`);
