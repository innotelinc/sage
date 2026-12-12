/* The course, as material to analyse rather than to revise from.
 *
 * A study pack is for carrying a course to another device; a revision sheet is
 * for the night before. This is the third use: everything the course holds — the
 * transcript, the notes, the documents it was given, what it answered and why,
 * the quizzes, the essays and the practice papers — as one record that can be
 * read, searched or handed to an analysis tool.
 *
 * Kept free of the DOM so it can run in a test as well as in the app. The PDF is
 * written here rather than by a library: the app carries no dependencies, and a
 * text document needs only the two standard fonts every reader already has.
 */

export const ANALYSIS_KIND = 'sage.course-analysis';
export const ANALYSIS_VERSION = 1;

const str = (value) => String(value ?? '');

function asList(value) {
  return Array.isArray(value) ? value : [];
}

/** Entries are copied as they are: an analysis wants the whole record, not a summary. */
function plain(entry) {
  try {
    return JSON.parse(JSON.stringify(entry));
  } catch {
    return null;
  }
}

function clockOf(at) {
  if (!at) return '';
  const date = new Date(Number(at));
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/* A take is named by the hour and minute it started: seconds in every line would
   be noise, and a lecture never starts and ends inside the same minute. */
function minuteOf(at) {
  const date = new Date(Number(at));
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function hms(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

/**
 * The whole course as one document.
 *
 * @param {object} source  the app's course state
 * @param {{now?: number}} [options]
 */
export function buildAnalysis(source = {}, options = {}) {
  const now = Number(options.now) || Date.now();
  const persona = source.persona || {};
  const history = source.history || {};

  const transcript = asList(source.transcript)
    .map((line) => ({
      at: Number(line?.at) || 0,
      ...(Number.isFinite(Number(line?.offset)) ? { offset: Number(line.offset) } : {}),
      // Which take the line was heard in: an offset alone answers with the wrong
      // lecture once a course holds more than one.
      ...(Number(line?.take) ? { take: Number(line.take) } : {}),
      text: str(line?.text),
    }))
    .filter((line) => line.text.trim());

  const notes = asList(source.notes)
    .map((note) => ({ at: Number(note?.at) || 0, source: str(note?.source || 'note'), text: str(note?.text) }))
    .filter((note) => note.text.trim());

  const documents = asList(source.foundation)
    .filter((doc) => doc && str(doc.text).trim())
    .map((doc) => ({
      name: str(doc.name || 'document'),
      kind: str(doc.kind || 'text'),
      note: str(doc.note || ''),
      on: doc.on !== false,
      locators: asList(doc.segments).length,
      chars: str(doc.text).length,
      text: str(doc.text),
    }));

  /* The lecture recording held on this device. Only the facts travel in the
     record: the bytes themselves stay beside it, in the bundle. */
  const audio = asList(source.audio)
    .map((item) => ({
      file: str(item?.file),
      start: Math.max(0, Math.round(Number(item?.start) || 0)),
      bytes: Math.max(0, Math.round(Number(item?.bytes) || 0)),
      type: str(item?.type || 'audio/webm'),
      // The take this segment belongs to, as the moment it started.
      take: Number(item?.take) ? new Date(Number(item.take)).toISOString() : '',
    }))
    .filter((item) => item.file);

  const entries = (kind) => asList(history[kind]).map(plain).filter(Boolean);

  const doc = {
    kind: ANALYSIS_KIND,
    version: ANALYSIS_VERSION,
    app: 'sage',
    generatedAt: new Date(now).toISOString(),
    course: str(persona.course).trim(),
    language: str(source.language || ''),
    profile: {
      tone: str(persona.tone || ''),
      depth: str(persona.depth || ''),
      humour: Number(persona.humour) || 0,
      risk: Number(persona.risk) || 0,
      traits: asList(persona.traits).map(str),
    },
    transcript,
    audio,
    notes,
    documents,
    answers: entries('answers'),
    quizzes: entries('quizzes'),
    essays: entries('essays'),
    papers: entries('papers'),
    sources: entries('sources'),
    learned: {
      corrections: asList(source.memory).map(str),
      evolution: asList(source.evolution).map(plain).filter(Boolean),
    },
  };

  doc.counts = {
    transcript: transcript.length,
    audio: audio.length,
    audioBytes: audio.reduce((sum, item) => sum + item.bytes, 0),
    notes: notes.length,
    documents: documents.length,
    documentChars: documents.reduce((sum, item) => sum + item.chars, 0),
    answers: doc.answers.length,
    quizzes: doc.quizzes.length,
    essays: doc.essays.length,
    papers: doc.papers.length,
    sources: doc.sources.length,
    corrections: doc.learned.corrections.length,
    evolution: doc.learned.evolution.length,
  };
  return doc;
}

/* ------------------------------------------------------------------ markdown */

const line = (value) => str(value).replace(/\r\n?/g, '\n').trim();

/* A size a reader can judge: a lecture fragment is kilobytes, a term is megabytes. */
function sizeOf(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function countLine(doc) {
  const c = doc.counts;
  const parts = [
    `${c.transcript} transcript line${c.transcript === 1 ? '' : 's'}`,
    `${c.notes} note${c.notes === 1 ? '' : 's'}`,
    `${c.documents} document${c.documents === 1 ? '' : 's'} (${c.documentChars.toLocaleString()} characters)`,
    `${c.answers} answer${c.answers === 1 ? '' : 's'}`,
    `${c.quizzes} quiz item${c.quizzes === 1 ? '' : 's'}`,
    `${c.essays} essay${c.essays === 1 ? '' : 's'}`,
    `${c.papers} practice paper${c.papers === 1 ? '' : 's'}`,
  ];
  if (c.audio) parts.push(`${c.audio} recording${c.audio === 1 ? '' : 's'} (${sizeOf(c.audioBytes)})`);
  return parts.join(' · ');
}

/** The same record as a plain-text document, for reading or pasting into an analysis. */
export function analysisMarkdown(doc) {
  const out = [];
  const push = (...lines) => out.push(...lines);
  const title = doc.course || 'Course';
  push(
    `# ${title} — course record`,
    '',
    `Made by Sage on ${new Date(doc.generatedAt).toLocaleString()}. Everything this course holds, in one document.`,
    '',
    `- Course: ${title}`,
    `- Contents: ${countLine(doc)}`,
    `- Analysis format: \`${doc.kind}\` v${doc.version}`,
    ''
  );

  push('## How this course is set up', '');
  push(
    `- Voice: ${doc.profile.tone || 'not set'} · depth ${doc.profile.depth || 'not set'} · humour ${doc.profile.humour}/5 · risk ${doc.profile.risk}/5`,
    `- Language: ${doc.language || 'not set'}`
  );
  if (doc.profile.traits.length) push('', 'What it learned about how to work for you:', ...doc.profile.traits.map((t) => `- ${t}`));
  push('');

  if (doc.transcript.length) {
    push('## Transcript', '');
    for (const entry of doc.transcript) {
      const take = entry.take ? ` of take ${minuteOf(entry.take)}` : '';
      const moment = Number.isFinite(entry.offset) ? hms(Number(entry.offset) * 1000) : '';
      push(`- ${clockOf(entry.at)}${moment ? ` (recording ${moment}${take})` : ''} — ${line(entry.text)}`);
    }
    push('');
  }

  if (asList(doc.audio).length) {
    push('## Recordings on this device', '');
    push('The audio files beside this document, one take per Listen run. A line marked (recording M:SS of take HH:MM) is that far into the file of that take.', '');
    for (const item of doc.audio) {
      const take = item.take ? `${new Date(item.take).toLocaleString()} · ` : '';
      push(`- ${item.file} — ${take}starts at ${hms(Number(item.start) * 1000)}, ${sizeOf(item.bytes)}, ${item.type}`);
    }
    push('');
  }

  if (doc.notes.length) {
    push('## Notes written in class', '');
    for (const note of doc.notes) push(`- ${clockOf(note.at)} — ${line(note.text)}`);
    push('');
  }

  if (doc.documents.length) {
    push('## Documents the course holds', '');
    for (const file of doc.documents) {
      push(`### ${file.name}`, '', `${file.kind} · ${file.chars.toLocaleString()} characters${file.note ? ` · ${file.note}` : ''}${file.on ? '' : ' · not in use'}`);
      if (file.locators) push(`Citation points: ${file.locators}`);
      push('', '```', file.text, '```', '');
    }
  }

  if (doc.answers.length) {
    push('## Questions answered', '');
    doc.answers.forEach((entry, index) => {
      push(`### ${index + 1}. ${line(entry.question) || 'Question'}`, '');
      if (entry.answer) push(`**Answer.** ${line(entry.answer)}`, '');
      if (entry.working) push(`**Working.** ${line(entry.working)}`, '');
      if (entry.choice) push(`**Chosen.** ${line(entry.choice)}`, '');
      if (Number.isFinite(Number(entry.confidence))) push(`**Confidence.** ${Number(entry.confidence)}%`, '');
      if (Array.isArray(entry.citations) && entry.citations.length) {
        push(`**Cited.** ${entry.citations.map((cite) => `${cite.name}${cite.locator ? ` ${cite.locator}` : ''}`).join(', ')}`, '');
      }
      if (entry.at) push(`_${new Date(Number(entry.at)).toLocaleString()}_`, '');
    });
  }

  if (doc.quizzes.length) {
    push('## Quizzes', '');
    doc.quizzes.forEach((entry, index) => {
      push(`### ${index + 1}. ${line(entry.question) || 'Question'}`, '');
      if (entry.choice) push(`**Chosen.** ${line(entry.choice)}`, '');
      if (entry.answer) push(`**Answer.** ${line(entry.answer)}`, '');
      if (Array.isArray(entry.points) && entry.points.length) push('**Mark-earning points.**', ...entry.points.map((p) => `- ${line(p)}`));
      if (Array.isArray(entry.rejected) && entry.rejected.length) push('**Ruled out.**', ...entry.rejected.map((p) => `- ${line(typeof p === 'string' ? p : p?.text || '')}`));
      if (Number.isFinite(Number(entry.confidence))) push(`**Confidence.** ${Number(entry.confidence)}%`);
      push('');
    });
  }

  if (doc.essays.length) {
    push('## Essays', '');
    doc.essays.forEach((entry, index) => {
      push(`### ${index + 1}. ${line(entry.question) || 'Essay'}`, '');
      if (entry.rubric) push(`**Rubric.** ${line(entry.rubric)}`, '');
      if (entry.answer) push(line(entry.answer), '');
    });
  }

  if (doc.papers.length) {
    push('## Practice papers', '');
    for (const paper of doc.papers) {
      const questions = asList(paper.questions || paper.items);
      push(`### ${line(paper.title || paper.name) || 'Practice paper'}`, '');
      if (paper.marks) push(`Marks: ${paper.marks}`);
      if (questions.length) {
        questions.forEach((question, index) => {
          push(`${index + 1}. ${line(question.question || question.text)}`);
        });
      }
      push('');
    }
  }

  if (doc.sources.length) {
    push('## Material read', '');
    for (const source of doc.sources) {
      push(`- ${line(source.question || source.name || 'Material')}${source.answer ? ` — ${line(source.answer).slice(0, 400)}` : ''}`);
    }
    push('');
  }

  if (doc.learned.corrections.length) {
    push('## What it was corrected on', '');
    for (const correction of doc.learned.corrections) push(`- ${line(correction)}`);
    push('');
  }

  if (doc.learned.evolution.length) {
    push('## How it changed after review', '');
    for (const change of doc.learned.evolution) {
      push(`- ${line(change.summary || '')}${change.at ? ` (${new Date(Number(change.at)).toLocaleDateString()})` : ''}`);
    }
    push('');
  }

  push('---', '', 'SAGE — Innotel Labs · innotel.us', '');
  return out.join('\n');
}

/* ----------------------------------------------------------------------- PDF */
/* A4, Helvetica and Helvetica-Bold: the two fonts a reader already has, so
   nothing is embedded and the file stays a few hundred kilobytes at most. */

const PAGE = { width: 595.28, height: 841.89, margin: 48, bottom: 48, footer: 26 };

const STYLE = {
  title: { font: 'F2', size: 20, lead: 26, before: 0, after: 8 },
  h2: { font: 'F2', size: 13, lead: 18, before: 14, after: 6 },
  h3: { font: 'F2', size: 10.5, lead: 15, before: 8, after: 3 },
  body: { font: 'F1', size: 10, lead: 14, before: 0, after: 2 },
  bullet: { font: 'F1', size: 10, lead: 14, before: 0, after: 2, indent: 13 },
  quote: { font: 'F1', size: 9, lead: 12.5, before: 0, after: 1, indent: 13, gray: true },
  meta: { font: 'F1', size: 9, lead: 12, before: 0, after: 4, gray: true },
};

/* The font is WinAnsi: characters 0x20-0xFF are drawn as they are (· and an em
   dash included), typographic quotes become plain ones, and anything above 0xFF
   — CJK, emoji — becomes '?' rather than an empty box. Text is written as
   Latin-1 bytes, so a character must be one byte for the offsets to stay true. */
function pdfSafe(value) {
  return str(value)
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[\\()]/g, (ch) => `\\${ch}`)
    .replace(/[^\t\n\r\x20-\xFF]/g, '?');
}

function wrapText(value, maxChars) {
  const out = [];
  for (const paragraph of str(value).replace(/\r\n?/g, '\n').split('\n')) {
    const words = paragraph.split(/[ \t]+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxChars) {
        current = candidate;
        continue;
      }
      if (current) out.push(current);
      let rest = word;
      while (rest.length > maxChars) {
        out.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      current = rest;
    }
    if (current) out.push(current);
  }
  return out;
}

function layoutPages(blocks) {
  const pages = [];
  let ops = [];
  let y = PAGE.height - PAGE.margin;
  const startPage = () => {
    pages.push(ops);
    ops = [];
    y = PAGE.height - PAGE.margin;
  };
  const room = () => PAGE.bottom + PAGE.footer;

  for (const block of blocks) {
    const style = STYLE[block.style] || STYLE.body;
    const indent = block.indent === 0 ? 0 : style.indent || 0;
    const width = PAGE.width - PAGE.margin * 2 - indent;
    const maxChars = Math.max(18, Math.floor(width / (style.size * 0.55)));
    y -= style.before;
    const lines = wrapText(block.text, block.style === 'bullet' ? maxChars - 2 : maxChars);
    lines.forEach((textLine, index) => {
      if (y - style.lead < room()) startPage();
      y -= style.lead;
      const shown = block.style === 'bullet' ? `${index === 0 ? '- ' : '  '}${textLine}` : textLine;
      const gray = style.gray ? '0.38 0.38 0.38' : '0 0 0';
      ops.push(
        `BT /${style.font} ${style.size} Tf ${gray} rg 1 0 0 1 ${PAGE.margin + indent} ${y.toFixed(2)} Tm (${pdfSafe(shown)}) Tj ET`
      );
    });
    y -= style.after;
  }
  pages.push(ops);

  const total = pages.length;
  return pages.map((pageOps, index) => {
    const footer = [
      `BT /F1 8.5 Tf 0.45 0.45 0.45 rg 1 0 0 1 ${PAGE.margin} ${PAGE.footer} Tm (${pdfSafe(`Sage · course record · page ${index + 1} of ${total}`)}) Tj ET`,
    ];
    return [...pageOps, ...footer].join('\n');
  });
}

const byteLength = (value) => value.length;

/* Latin-1 bytes, one per character: every offset in the table is then a count the
   reader can reproduce. A character above 0xFF was already turned into '?'. */
function latin1(value) {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    bytes[i] = code > 0xff ? 0x3f : code;
  }
  return bytes;
}

function assemble(objects, info) {
  const parts = [];
  let length = 0;
  const put = (value) => {
    parts.push(latin1(value));
    length += value.length;
  };
  put('%PDF-1.4\n');
  const offsets = [];
  objects.forEach((body, index) => {
    offsets[index + 1] = length;
    put(`${index + 1} 0 obj\n${body}\nendobj\n`);
  });
  const xrefAt = length;
  const size = objects.length + 1;
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  put(xref);
  put(`trailer\n<< /Size ${size} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function assemblePdf(pages, doc) {
  const objects = [];
  const reserve = () => {
    objects.push('');
    return objects.length;
  };
  reserve(); // 1 catalog
  reserve(); // 2 pages
  objects.push(''); // 3 Helvetica
  objects.push(''); // 4 Helvetica-Bold
  const infoId = reserve();

  const kids = [];
  for (const stream of pages) {
    const contentId = reserve();
    objects[contentId - 1] = `<< /Length ${byteLength(stream)} >>\nstream\n${stream}\nendstream`;
    const pageId = reserve();
    objects[pageId - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    kids.push(pageId);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[infoId - 1] =
    `<< /Title (${pdfSafe(doc.course ? `${doc.course} — course record` : 'Sage — course record')}) ` +
    '/Producer (Sage, Innotel Labs) /Creator (Sage) >>';
  return assemble(objects, infoId);
}

function analysisBlocks(doc) {
  const blocks = [];
  const add = (style, text, extra = {}) => {
    if (text === '' || text === null || text === undefined) return;
    blocks.push({ style, text: str(text), ...extra });
  };

  add('title', doc.course ? `${doc.course} — course record` : 'Course record');
  add('meta', `Made by Sage on ${new Date(doc.generatedAt).toLocaleString()}. Everything this course holds, in one document.`);
  add('meta', `Contents: ${countLine(doc)}`);

  add('h2', 'How this course is set up');
  add('body', `Voice: ${doc.profile.tone || 'not set'} · depth ${doc.profile.depth || 'not set'} · humour ${doc.profile.humour}/5 · risk ${doc.profile.risk}/5`);
  add('body', `Language: ${doc.language || 'not set'}`);
  for (const trait of doc.profile.traits) add('bullet', trait);

  if (doc.transcript.length) {
    add('h2', 'Transcript');
    for (const entry of doc.transcript) {
      const when = clockOf(entry.at);
      const take = entry.take ? ` of take ${minuteOf(entry.take)}` : '';
      const offset = Number.isFinite(Number(entry.offset)) ? ` (recording ${hms(Number(entry.offset) * 1000)}${take})` : '';
      add('bullet', `${when}${offset} — ${entry.text}`);
    }
  }

  if (asList(doc.audio).length) {
    add('h2', 'Recordings on this device');
    add('meta', 'The audio files beside this document, one take per Listen run. A line marked (recording M:SS of take HH:MM) is that far into the file of that take.');
    for (const item of doc.audio) {
      const take = item.take ? `${new Date(item.take).toLocaleString()} · ` : '';
      add('bullet', `${item.file} — ${take}starts at ${hms(Number(item.start) * 1000)}, ${sizeOf(item.bytes)}, ${item.type}`);
    }
  }

  if (doc.notes.length) {
    add('h2', 'Notes written in class');
    for (const note of doc.notes) add('bullet', `${clockOf(note.at)} — ${note.text}`);
  }

  if (doc.documents.length) {
    add('h2', 'Documents the course holds');
    for (const file of doc.documents) {
      add('h3', file.name);
      add('meta', `${file.kind} · ${file.chars.toLocaleString()} characters${file.note ? ` · ${file.note}` : ''}${file.on ? '' : ' · not in use'}`);
      for (const paragraph of file.text.split(/\n\s*\n/)) add('quote', paragraph);
    }
  }

  if (doc.answers.length) {
    add('h2', 'Questions answered');
    doc.answers.forEach((entry, index) => {
      add('h3', `${index + 1}. ${entry.question || 'Question'}`);
      if (entry.answer) add('body', entry.answer);
      if (entry.working) add('quote', `Working: ${entry.working}`);
      if (entry.choice) add('body', `Chosen: ${entry.choice}`);
      if (Number.isFinite(Number(entry.confidence))) add('meta', `Confidence: ${Number(entry.confidence)}%`);
    });
  }

  if (doc.quizzes.length) {
    add('h2', 'Quizzes');
    doc.quizzes.forEach((entry, index) => {
      add('h3', `${index + 1}. ${entry.question || 'Question'}`);
      if (entry.choice) add('body', `Chosen: ${entry.choice}`);
      if (entry.answer) add('body', `Answer: ${entry.answer}`);
      for (const point of asList(entry.points)) add('bullet', point);
      for (const rejected of asList(entry.rejected)) add('quote', `Ruled out: ${typeof rejected === 'string' ? rejected : rejected?.text || ''}`);
      if (Number.isFinite(Number(entry.confidence))) add('meta', `Confidence: ${Number(entry.confidence)}%`);
    });
  }

  if (doc.essays.length) {
    add('h2', 'Essays');
    doc.essays.forEach((entry, index) => {
      add('h3', `${index + 1}. ${entry.question || 'Essay'}`);
      if (entry.rubric) add('meta', `Rubric: ${entry.rubric}`);
      if (entry.answer) add('body', entry.answer);
    });
  }

  if (doc.papers.length) {
    add('h2', 'Practice papers');
    for (const paper of doc.papers) {
      add('h3', paper.title || paper.name || 'Practice paper');
      if (paper.marks) add('meta', `Marks: ${paper.marks}`);
      const questions = asList(paper.questions || paper.items);
      questions.forEach((question, index) => add('bullet', `${index + 1}. ${question.question || question.text || ''}`));
    }
  }

  if (doc.sources.length) {
    add('h2', 'Material read');
    for (const source of doc.sources) {
      add('bullet', `${source.question || source.name || 'Material'}${source.answer ? ` — ${str(source.answer).slice(0, 400)}` : ''}`);
    }
  }

  if (doc.learned.corrections.length) {
    add('h2', 'What it was corrected on');
    for (const correction of doc.learned.corrections) add('bullet', correction);
  }

  if (doc.learned.evolution.length) {
    add('h2', 'How it changed after review');
    for (const change of doc.learned.evolution) {
      add('bullet', `${change.summary || ''}${change.at ? ` (${new Date(Number(change.at)).toLocaleDateString()})` : ''}`);
    }
  }

  add('meta', 'SAGE — Innotel Labs · innotel.us');
  return blocks;
}

/** The record as a PDF: a plain text document with page breaks and nothing embedded. */
export function analysisPdf(doc) {
  return assemblePdf(layoutPages(analysisBlocks(doc)), doc);
}
