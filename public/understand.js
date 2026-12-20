/**
 * What the course has saved.
 *
 * The material an essay and a persona evolution are built from: lecture notes,
 * study-mode audio transcripts and recordings, answers, quiz items, papers,
 * readings and course documents, plus the register the user writes in. Pure and
 * DOM-free so it runs in Node, and so the essay brief can quote it verbatim
 * rather than the browser assembling the same digest twice.
 *
 * Nothing here invents material. It selects, clips and labels what is already on
 * the device, and says so in its first line.
 */

const MAX_LINE = 300;

function clip(value, max = MAX_LINE) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function section(label, lines) {
  const kept = lines.filter(Boolean);
  return kept.length ? { label, lines: kept } : null;
}

function line(entry, fallback = '') {
  if (typeof entry === 'string') return clip(entry);
  if (!entry || typeof entry !== 'object') return fallback;
  return clip(entry.text || entry.note || entry.body || fallback);
}

function lecturesOf(session, memory, limit) {
  const seen = new Set();
  const lecture = [];
  for (const item of [...listOf(session.notes), ...listOf(memory)]) {
    const text = line(item);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    lecture.push(text);
  }
  return lecture.slice(-limit);
}

function readingsOf(history, limit) {
  return listOf(history.sources)
    .slice(-limit)
    .map((entry) => {
      const title = clip(entry && entry.question, 160);
      const answer = clip(entry && entry.answer, 320);
      if (!title && !answer) return '';
      return `${title || 'Material read'} → ${answer}`;
    });
}

function documentsOf(foundation, limit) {
  return listOf(foundation)
    .filter((doc) => doc && doc.on !== false && String(doc.text || '').trim())
    .slice(0, limit)
    .map((doc) => {
      const name = clip(doc.name, 100) || 'Document';
      const text = clip(doc.text, 260);
      return text ? `${name} → ${text}` : name;
    });
}

function papersOf(history, limit) {
  return listOf(history.papers)
    .slice(-Math.min(4, limit))
    .flatMap((paper) => {
      const head = paper && (paper.question || paper.title) ? `${clip(paper.question || paper.title, 140)} — ${clip(paper.answer, 40)}` : '';
      const fixes = listOf(paper && paper.fixes)
        .slice(0, 4)
        .map((fix) => {
          const text = clip(fix && fix.fix, 200);
          const prompt = clip(fix && fix.prompt, 120);
          return text ? `the mark left on the table: ${text}${prompt ? ` (${prompt})` : ''}` : '';
        });
      return [head, ...fixes];
    });
}

function voiceOf(history) {
  return [
    ...listOf(history.essays).slice(-3).map((entry) => clip(entry && entry.reply, 500)),
    ...listOf(history.answers).slice(-3).map((entry) => clip(entry && entry.answer, 500)),
    ...listOf(history.essays).slice(-2).map((entry) => clip(entry && entry.answer, 500)),
  ]
    .filter(Boolean)
    .slice(-8);
}

/**
 * @param {object} course  { persona, memory, history, session, foundation } for one course
 * @param {object} options { limit } how many items per section (default 8)
 * @returns {{text:string, sections:object[], voice:string[], counts:object, empty:boolean, course:string}}
 */
export function gatherUnderstanding(course = {}, options = {}) {
  const limit = Math.max(1, Math.min(40, Number(options.limit) || 8));
  const persona = course.persona || {};
  const history = course.history || {};
  const session = course.session || {};

  const lecture = lecturesOf(session, course.memory, Math.max(limit, 12));
  const transcript = listOf(session.transcript)
    .map((entry) => line(entry))
    .filter((text) => text.length > 1)
    .slice(-Math.max(limit, 24));

  const answers = listOf(history.answers)
    .slice(-limit)
    .map((entry) => {
      const question = clip(entry && entry.question, 160);
      const answer = clip(entry && entry.answer);
      const working = clip(entry && entry.working, 240);
      if (!question && !answer) return '';
      return `${question || 'A question in class'} → ${answer}${working ? ` (${working})` : ''}`;
    });

  const quizzes = listOf(history.quizzes)
    .slice(-limit)
    .map((entry) => {
      const question = clip(entry && entry.question, 160);
      const answer = clip(entry && entry.answer, 200);
      const choice = clip(entry && entry.choice, 8);
      if (!question) return '';
      return `${question} → ${choice ? `${choice}. ` : ''}${answer}`;
    });

  const papers = papersOf(history, limit);
  const readings = readingsOf(history, limit);
  const documents = documentsOf(course.foundation, Math.min(8, limit));

  const sections = [
    section('From the lectures and notes', lecture),
    section('From the audio recordings and study mode', transcript),
    section('What you answered', answers),
    section('What the quizzes asked', quizzes),
    section('What the papers said', papers),
    section('From what you read', readings),
    section('From your course documents', documents),
  ].filter(Boolean);

  // The register to write in: what this course has produced in the user's name.
  const voice = voiceOf(history);

  const counts = {
    notes: lecture.length,
    transcript: transcript.length,
    answers: listOf(history.answers).length,
    quizzes: listOf(history.quizzes).length,
    papers: listOf(history.papers).length,
    readings: listOf(history.sources).length,
    documents: documents.length,
  };

  const text = [
    persona.course ? `Course: ${persona.course}` : '',
    'Everything this course has saved and recorded — lecture notes, quiz items, audio transcripts and recordings, answers, papers, readings and course documents. The draft is written from this saved material together with the user’s own reply.',
    ...sections.map(({ label, lines }) => `## ${label}\n${lines.map((item) => `- ${item}`).join('\n')}`),
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    text,
    sections,
    voice,
    counts,
    empty: sections.length === 0,
    course: String(persona.course || ''),
  };
}

/**
 * The dossier a persona evolution is learned from. It deliberately includes the
 * user's own writing and replies and the audio transcripts from study mode and
 * recordings, so the "as me" voice can evolve from how they actually write and
 * speak — not only from what the agent noted about the course.
 *
 * @param {object} course  { persona, memory, history, session } for one course
 * @param {object} options { limit, transcriptLimit }
 * @returns {{text:string, voice:string[], sections:object[], counts:object, empty:boolean}}
 */
export function gatherEvolution(course = {}, options = {}) {
  const limit = Math.max(1, Math.min(40, Number(options.limit) || 12));
  const transcriptLimit = Math.max(1, Math.min(60, Number(options.transcriptLimit) || 30));
  const persona = course.persona || {};
  const history = course.history || {};
  const session = course.session || {};
  const traits = listOf(persona.traits).map((trait) => clip(trait, 220)).filter(Boolean).slice(-12);

  const lecture = lecturesOf(session, course.memory, Math.max(limit, 16));
  const transcript = listOf(session.transcript)
    .map((entry) => line(entry))
    .filter((text) => text.length > 1)
    .slice(-transcriptLimit);

  const answers = listOf(history.answers)
    .slice(-Math.min(10, limit))
    .map((entry) => {
      const question = clip(entry && entry.question, 140);
      const answer = clip(entry && entry.answer, 320);
      if (!question && !answer) return '';
      return `${question || 'A response given in class'} → ${answer}`;
    });

  const quizzes = listOf(history.quizzes)
    .slice(-Math.min(8, limit))
    .map((entry) => {
      const question = clip(entry && entry.question, 140);
      const answer = clip(entry && entry.answer, 260);
      if (!question) return '';
      return `${question} → ${answer}`;
    });

  const papers = papersOf(history, limit);
  const readings = readingsOf(history, Math.min(8, limit));
  const essays = listOf(history.essays)
    .slice(-Math.min(5, limit))
    .map((entry) => {
      const question = clip(entry && entry.question, 140);
      const reply = clip(entry && entry.reply, 500);
      const draft = clip(entry && entry.answer, 360);
      const parts = [
        question || 'Saved essay',
        reply ? `the user's own reply: ${reply}` : '',
        draft ? `saved draft: ${draft}` : '',
      ].filter(Boolean);
      return parts.join(' — ');
    });

  const voice = voiceOf(history);
  const sections = [
    section("The user's own writing and replies (voice samples)", voice),
    section('Spoken audio from study mode and recordings', transcript),
    section('What the user answered', answers),
    section('Saved essays', essays),
    section('What the quizzes covered', quizzes),
    section('What the papers said', papers),
    section('What the user read', readings),
    section('From the lectures and saved notes', lecture),
  ].filter(Boolean);

  const counts = {
    voice: voice.length,
    transcript: transcript.length,
    answers: listOf(history.answers).length,
    quizzes: listOf(history.quizzes).length,
    essays: listOf(history.essays).length,
    papers: listOf(history.papers).length,
    readings: listOf(history.sources).length,
    notes: lecture.length,
  };

  const text = [
    persona.course ? `Course: ${persona.course}` : '',
    `Current behaviour traits: ${traits.join('; ') || 'none yet'}`,
    "Everything this course saved about the user's writing, replies, spoken audio and class work. Learn the \"as me\" writing voice from the user's own words and spoken transcripts, and keep what is durable.",
    ...sections.map(({ label, lines }) => `## ${label}\n${lines.map((item) => `- ${item}`).join('\n')}`),
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    text,
    voice,
    sections,
    counts,
    empty: sections.length === 0,
  };
}
