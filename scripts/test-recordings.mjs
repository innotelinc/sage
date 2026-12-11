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
import { planTrim } from '../public/recordings.js';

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

console.log(`\n${passed} passed`);
