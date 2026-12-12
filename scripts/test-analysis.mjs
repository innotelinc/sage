#!/usr/bin/env node
/**
 * The analysis export is a document, and a PDF is only a document if its objects
 * sit where the cross-reference table says they do. These checks build one from a
 * course and then read the bytes back: the page count, the escaping, and every
 * offset in the table.
 *
 * Run: node scripts/test-analysis.mjs
 */
import assert from 'node:assert/strict';
import { analysisMarkdown, analysisPdf, buildAnalysis, ANALYSIS_KIND } from '../public/analysis.js';

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`  ok   ${label}`);
}

const source = {
  persona: { course: 'BIO 201', tone: 'warm', depth: 'balanced', humour: 3, risk: 2, traits: ['short answers'] },
  language: 'en',
  transcript: [
    { at: Date.UTC(2026, 11, 8, 9, 0, 0), text: 'Osmosis moves water (not salt) across a membrane.' },
    { at: Date.UTC(2026, 11, 8, 9, 0, 20), text: '   ' },
  ],
  notes: [{ at: Date.UTC(2026, 11, 8, 9, 1, 0), source: 'transcript', text: 'EXAM: tonicity definitions' }],
  foundation: [
    { name: 'lecture-3.pdf', kind: 'pdf', note: 'read on the server', on: true, text: 'Tonicity: the “effective” osmotic pressure.\n\nA plant cell in pure water does not burst.' },
    { name: 'empty.txt', kind: 'text', on: true, text: '   ' },
  ],
  history: {
    answers: [{ at: Date.UTC(2026, 11, 8, 9, 2, 0), question: 'Why does a cell not burst?', answer: 'The wall resists (turgor).', working: 'Water enters until pressure balances.', confidence: 78 }],
    quizzes: [{ question: 'Which organelle supplies ATP?', choice: 'B', answer: 'Mitochondrion', points: ['names the organelle'], confidence: 91 }],
    essays: [],
    sources: [],
    papers: [],
  },
  memory: ['Do not over-explain.'],
  evolution: [{ summary: 'Leads with the answer.', at: Date.UTC(2026, 11, 8, 9, 3, 0) }],
};

const doc = buildAnalysis(source, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
assert.equal(doc.kind, ANALYSIS_KIND, 'the record says what it is');
assert.equal(doc.course, 'BIO 201', 'the course name is carried');
assert.equal(doc.counts.transcript, 1, 'a blank transcript line is not counted');
assert.equal(doc.counts.notes, 1, 'the note is counted');
assert.equal(doc.counts.documents, 1, 'a document with no text is not counted');
assert.equal(doc.counts.documentChars, source.foundation[0].text.length, 'the document length is its text');
assert.equal(doc.answers[0].confidence, 78, 'answers are carried whole');
assert.equal(doc.documents[0].text, source.foundation[0].text, 'document text is carried, not summarised');
ok('a course becomes one record with the whole material in it');

const markdown = analysisMarkdown(doc);
for (const heading of ['# BIO 201 — course record', '## Transcript', '## Notes written in class', '## Documents the course holds', '## Questions answered', '## Quizzes']) {
  assert.ok(markdown.includes(heading), `the Markdown has the section "${heading}"`);
}
assert.ok(markdown.includes('does not burst'), 'the document text is in the Markdown');
assert.ok(markdown.includes('Water enters until pressure balances.'), 'the working is in the Markdown');
assert.ok(markdown.includes('```'), 'document text is fenced so it cannot be read as Markdown');
ok('the Markdown carries the same material under headings');

const bytes = analysisPdf(doc);
const text = new TextDecoder('latin1').decode(bytes);
assert.ok(text.startsWith('%PDF-1.4'), 'the file starts as a PDF');
assert.ok(text.trimEnd().endsWith('%%EOF'), 'the file ends where a PDF ends');
assert.ok(text.includes('/Type /Catalog'), 'there is a catalog');
assert.ok(text.includes('/BaseFont /Helvetica-Bold'), 'the bold font is declared');
const pages = Number((text.match(/\/Count (\d+)/) || [])[1]);
assert.ok(pages >= 1, `the page tree counts ${pages} page(s)`);
assert.ok(text.includes(`page 1 of ${pages}`), 'the footer counts the pages');
assert.ok(text.includes('1 transcript line · 1 note'), 'the middle dot survives in the font');
assert.ok(text.includes('BIO 201'), 'the course name is on the page');
assert.ok(text.includes('\\(not salt\\)'), 'parentheses are escaped, not left to break the string');
assert.ok(text.includes('"effective"'), 'curly quotes become plain ones the font can draw');
assert.ok(text.includes('Mitochondrion'), 'a quiz answer reaches the page');
ok('the PDF has a catalog, a page and escaped text');

// Every object must sit where the xref table says, or a reader refuses the file.
const startxref = Number((text.match(/startxref\n(\d+)/) || [])[1]);
assert.ok(Number.isFinite(startxref), 'the file points at its cross-reference table');
assert.ok(text.slice(startxref, startxref + 4) === 'xref', 'the pointer lands on the table');
const table = text.slice(startxref).split('\n');
const count = Number(table[1].split(' ')[1]);
for (let i = 1; i < count; i += 1) {
  const entry = table[1 + i + 1];
  const offset = Number(entry.slice(0, 10));
  assert.equal(text.slice(offset, offset + `${i} 0 obj`.length), `${i} 0 obj`, `object ${i} sits at its recorded offset`);
  assert.equal(entry.length, 19, `the entry for object ${i} is the 20 bytes a table expects`);
}
ok(`all ${count - 1} objects sit at their recorded offsets`);

// A course can hold several lectures, so an offset alone is not an answer: the line
// has to say which take it was heard in, or replay asks the wrong recording.
const takeAt = Date.UTC(2026, 11, 8, 9, 15, 0);
const taken = buildAnalysis(
  {
    persona: { course: 'BIO 201' },
    transcript: [{ at: takeAt + 12000, offset: 12, take: takeAt, text: 'A plant cell does not burst.' }],
  },
  { now: Date.UTC(2026, 11, 8, 10, 0, 0) }
);
const pad = (value) => String(value).padStart(2, '0');
const takeClock = `${pad(new Date(takeAt).getHours())}:${pad(new Date(takeAt).getMinutes())}`;
assert.equal(taken.transcript[0].take, takeAt, 'the record keeps the take of a transcript line');
const takenText = new TextDecoder('latin1').decode(analysisPdf(taken));
assert.ok(takenText.includes(`recording 00:12 of take ${takeClock}`), 'the PDF says which take a moment belongs to');
assert.ok(analysisMarkdown(taken).includes(`recording 00:12 of take ${takeClock}`), 'the Markdown says the same');
ok('a transcript line names the take it was heard in');

// A long course runs onto more than one page, and the footer counts the pages.
const long = buildAnalysis({ ...source, transcript: Array.from({ length: 400 }, (_, i) => ({ at: Date.UTC(2026, 11, 8, 9, 0, 0) + i * 1000, text: `Line ${i}: ${'the membrane and its gradient '.repeat(3)}` })) }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
const longText = new TextDecoder('latin1').decode(analysisPdf(long));
const longPages = Number((longText.match(/\/Count (\d+)/) || [])[1]);
assert.ok(longPages > 1, `400 transcript lines ran to ${longPages} pages`);
assert.ok(longText.includes(`page 1 of ${longPages}`), 'a long document numbers its pages');
ok(`a long course breaks into ${longPages} pages`);

// One page is the floor, not the default: an empty course is still a document.
const empty = buildAnalysis({ persona: { course: 'Empty 101' } }, { now: Date.UTC(2026, 11, 8, 10, 0, 0) });
const emptyText = new TextDecoder('latin1').decode(analysisPdf(empty));
assert.ok(/\/Count 1\b/.test(emptyText), 'a course with nothing in it is one page');
assert.ok(emptyText.includes('Empty 101'), 'and still names the course');
ok('an empty course is one page that names itself');

console.log(`\n${passed} passed`);
