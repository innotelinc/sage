/**
 * What the course has saved: the gathering behind the essay's base material and
 * the persona's evolution (including the "as me" voice from writing and audio).
 *
 * Pure module, so this runs in Node. The checks are the promises the Essay and
 * Memory tabs make: lectures, study audio, answers, quizzes, papers, readings
 * and documents all reach the draft; writing and audio reach evolution; nothing
 * is invented; an empty course says so instead of pretending.
 */
import assert from 'node:assert/strict';
import { gatherEvolution, gatherUnderstanding } from '../public/understand.js';

const course = {
  persona: { course: 'Biology 101', traits: ['Explain the mechanism before naming it'] },
  memory: ['Osmosis moves water across a semi-permeable membrane.', 'Mitosis has four phases.'],
  foundation: [{ name: 'Lecture 3 slides.pdf', text: 'Turgor pressure is wall stress from water entering the cell.' }],
  session: {
    notes: ['Osmosis moves water across a semi-permeable membrane.', 'Turgor keeps the cell rigid.'],
    transcript: [
      { text: 'Lecturer: remember the exam covers chapters four to six.' },
      { text: 'Study mode recording: check chapter six on turgor.' },
    ],
  },
  history: {
    answers: [
      { question: 'What drives osmosis?', answer: 'A water potential gradient.', working: 'Water moves from high to low potential.' },
      { question: 'Why does the cell not burst?', answer: 'The wall resists the pressure.' },
    ],
    quizzes: [{ question: 'Which phase separates chromatids?', choice: 'B', answer: 'Anaphase' }],
    essays: [
      {
        question: 'Discuss osmosis in plants',
        answer: 'Turgor pressure is the plant making use of osmosis.',
        reply: 'I think turgor pressure is how plants stand up without a skeleton.',
      },
    ],
    sources: [
      { question: 'osmosis-chapter.pdf', answer: 'Water potential drives the movement of water across membranes.' },
    ],
    papers: [
      {
        question: 'Mid-term paper',
        answer: '18/25',
        outOf: 25,
        awarded: 18,
        summary: 'Solid on the mechanism, thin on the plant example.',
        fixes: [{ prompt: 'Explain turgor', fix: 'Name the wall doing the resisting.' }],
      },
    ],
  },
};

const gathered = gatherUnderstanding(course);
console.log('  gathered', gathered.sections.length, 'sections,', gathered.text.length, 'chars');

assert.equal(gathered.empty, false, 'a course with material is not empty');
assert.deepEqual(
  gathered.sections.map((entry) => entry.label),
  [
    'From the lectures and notes',
    'From the audio recordings and study mode',
    'What you answered',
    'What the quizzes asked',
    'What the papers said',
    'From what you read',
    'From your course documents',
  ],
  'every saved source reaches the essay material in a labelled section'
);
assert.equal(gathered.counts.notes, 3, 'a note repeated between memory and the session is counted once');
assert.equal(gathered.counts.transcript, 2, 'study-mode audio transcript lines are counted');
assert.equal(gathered.counts.answers, 2, 'both answers are counted');
assert.equal(gathered.counts.quizzes, 1, 'the quiz item is counted');
assert.equal(gathered.counts.papers, 1, 'the paper is counted');
assert.equal(gathered.counts.readings, 1, 'the saved reading is counted');
assert.equal(gathered.counts.documents, 1, 'the course document is counted');

assert.ok(gathered.text.includes('Biology 101'), 'the course is named');
assert.ok(gathered.text.includes('Osmosis moves water'), 'a lecture note is quoted');
assert.ok(gathered.text.includes('Study mode recording: check chapter six'), 'the study-mode audio transcript reaches the essay material');
assert.ok(gathered.text.includes('A water potential gradient'), 'an answer reaches the draft');
assert.ok(gathered.text.includes('Anaphase'), 'a quiz answer reaches the draft');
assert.ok(gathered.text.includes('18/25'), 'the paper mark reaches the draft');
assert.ok(gathered.text.includes('Name the wall doing the resisting'), 'the paper fix reaches the draft');
assert.ok(gathered.text.includes('osmosis-chapter.pdf'), 'the reading reaches the draft');
assert.ok(gathered.text.includes('Lecture 3 slides.pdf'), 'the course document reaches the draft');
assert.ok(gathered.text.startsWith('Course: Biology 101'), 'the digest opens by naming the course');
assert.ok(/saved material together with the user/i.test(gathered.text), 'the digest says the draft uses saved material plus the reply');

assert.equal(gathered.voice.length, 4, 'the reply, two answers and one essay make the voice sample');
assert.ok(gathered.voice[0].includes('turgor pressure is how plants stand up'), 'the voice sample quotes the user’s own essay reply');
assert.ok(gathered.voice.includes('A water potential gradient.'), 'the voice sample quotes the user’s own answers');

const limited = gatherUnderstanding(course, { limit: 1 });
assert.equal(limited.sections.find((entry) => entry.label === 'What you answered').lines.length, 1, 'the limit is honoured');
assert.equal(limited.counts.answers, 2, 'the count still reports everything gathered');

const empty = gatherUnderstanding({ persona: { course: 'Empty 101' } });
assert.equal(empty.empty, true, 'an empty course reports itself empty');
assert.equal(empty.voice.length, 0, 'an empty course has no voice to match');
assert.ok(empty.text.includes('Empty 101'), 'the empty digest still names the course');
assert.equal(/^- /m.test(empty.text), false, 'an empty course invents no material');

assert.equal(gatherUnderstanding().empty, true, 'no argument at all is safe');
assert.equal(gatherUnderstanding({ memory: ['only a note'] }).empty, false, 'one note is enough to start');

/* ── evolution: the "as me" voice from writing, replies and audio ───────── */
const evolved = gatherEvolution(course);
assert.equal(evolved.empty, false, 'a course with writing or audio has something to evolve from');
assert.deepEqual(
  evolved.sections.map((entry) => entry.label),
  [
    "The user's own writing and replies (voice samples)",
    'Spoken audio from study mode and recordings',
    'What the user answered',
    'Saved essays',
    'What the quizzes covered',
    'What the papers said',
    'What the user read',
    'From the lectures and saved notes',
  ],
  'writing, replies and study audio all reach evolution in labelled sections'
);
assert.equal(evolved.counts.transcript, 2, 'the study audio transcripts are counted for evolution');
assert.equal(evolved.counts.voice, 4, 'the voice samples are counted for evolution');
assert.ok(evolved.text.includes('I think turgor pressure is how plants stand up'), 'the user’s essay reply reaches evolution');
assert.ok(evolved.text.includes('Study mode recording: check chapter six'), 'the study-mode audio reaches evolution');
assert.ok(evolved.text.includes('A water potential gradient'), 'the user’s answer reaches evolution');
assert.ok(evolved.text.includes('Anaphase'), 'quiz learning reaches evolution');
assert.ok(evolved.text.includes('osmosis-chapter.pdf'), 'reading reaches evolution');
assert.ok(evolved.text.includes('Explain the mechanism before naming it'), 'existing traits are carried into evolution');
assert.ok(evolved.text.includes('as me'), 'evolution is told to learn the "as me" voice');
assert.equal(gatherEvolution({ persona: { course: 'Empty 101' } }).empty, true, 'an empty course has nothing to evolve from yet');
assert.equal(gatherEvolution().empty, true, 'no argument at all is safe for evolution');

console.log('  44 checks passed');
