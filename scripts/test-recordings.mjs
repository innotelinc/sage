#!/usr/bin/env node
/**
 * A stored lecture is megabytes, so what the store keeps and what it evicts is a
 * budget, not a detail: a course that never trims fills the origin, and one that
 * trims the newest chunk loses the part of the lecture still being heard. These
 * checks run the plan without a browser.
 *
 * Run: node scripts/test-recordings.mjs
 */
import assert from 'node:assert/strict';
import { audioFileName, mergeTakes, planTrim, takeStamp } from '../public/recordings.js';

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`  ok   ${label}`);
}

const MB = 1024 * 1024;

// Three 40 MB chunks against a 90 MB cap: the newest two stay, the oldest goes.
const plan = planTrim(
  [
    { id: 'a', bytes: 40 * MB, at: 1 },
    { id: 'b', bytes: 40 * MB, at: 2 },
    { id: 'c', bytes: 40 * MB, at: 3 },
  ],
  90 * MB
);
assert.deepEqual(plan.dropped, ['a'], 'the oldest segment leaves first');
assert.equal(plan.bytes, 80 * MB, 'what stays is counted in bytes');
ok('a course over its budget drops the oldest lecture first');

// A transcript is written in order, so an entry with a newer timestamp is never
// the one evicted while an older one stays.
const ordered = planTrim(
  [
    { id: 'old', bytes: 10 * MB, at: 1 },
    { id: 'new', bytes: 10 * MB, at: 9 },
  ],
  10 * MB
);
assert.deepEqual(ordered.dropped, ['old'], 'the newest recording is the one kept');
assert.equal(ordered.bytes, 10 * MB, 'one segment still fits its own budget');
ok('a tight budget keeps the newest recording, not the first one');

// Exactly at the cap is not over it: nothing is thrown away for being the same size.
const exact = planTrim([{ id: 'a', bytes: 90 * MB, at: 1 }], 90 * MB);
assert.deepEqual(exact.dropped, [], 'a full store is not an overfull one');
assert.equal(exact.bytes, 90 * MB, 'the whole budget is usable');
ok('a course exactly at the cap keeps everything');

// A segment larger than the whole budget cannot be kept, and keeping it would wedge
// every later save.
const huge = planTrim(
  [
    { id: 'big', bytes: 200 * MB, at: 1 },
    { id: 'small', bytes: 5 * MB, at: 2 },
  ],
  90 * MB
);
assert.deepEqual(huge.dropped, ['big'], 'one oversized segment does not fit on its own');
assert.equal(huge.bytes, 5 * MB, 'the segments that do fit are still kept');
ok('an oversized segment is dropped instead of filling the store');

assert.deepEqual(planTrim([], 90 * MB), { dropped: [], bytes: 0 }, 'an empty store needs no eviction');
ok('a course with no recording plans nothing');

// Two lectures are two takes, and the time they started is in the name: an offset
// alone would give both files the same name and one would overwrite the other.
// takeStamp uses local time, so the test builds these times in local time too.
const monday = new Date(2026, 11, 8, 9, 15, 0).getTime();
const tuesday = new Date(2026, 11, 9, 14, 5, 0).getTime();
assert.equal(takeStamp(monday), '2026-12-08-0915', 'a take is stamped with its day and clock');
const first = audioFileName(monday, 0, 'audio/webm;codecs=opus');
const second = audioFileName(tuesday, 0, 'audio/webm;codecs=opus');
assert.notEqual(first, second, 'two takes at 0:00 are two different files');
assert.equal(first, 'audio/lecture-2026-12-08-0915-00m00s.webm', 'the name says which take, and where inside it');
assert.equal(audioFileName(monday, 72, 'audio/mp4'), 'audio/lecture-2026-12-08-0915-01m12s.m4a', 'the extension follows the audio type');
ok('every take gets its own file name');

// The run still in memory is already stored, so a bundle must not hold it twice.
const held = [
  { take: monday, start: 0, blob: { size: 100 } },
  { take: monday, start: 12, blob: { size: 50 } },
];
const live = [
  { take: monday, start: 12, blob: { size: 50 } },
  { take: tuesday, start: 0, blob: { size: 80 } },
];
const merged = mergeTakes(held, live);
assert.equal(merged.length, 3, 'a segment already in the store is not added again');
assert.deepEqual(merged.map((item) => item.take), [monday, monday, tuesday], 'the takes stay in the order they were recorded');
assert.deepEqual(merged.map((item) => item.start), [0, 12, 0], 'each take keeps its own offsets');
ok('the store and the live run merge without a duplicate');

console.log(`\n${passed} passed`);
