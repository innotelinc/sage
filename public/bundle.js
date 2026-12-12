/* The analysis export as a bundle, not a single document.
 *
 * A course's record is text; its lecture is sound. The bundle puts the recording
 * beside the transcript, in the same folder, with the position that joins them:
 * a transcript line's (recording 12:04) is 12:04 into the file whose name says it
 * starts there.
 *
 * One course makes one folder; the whole workspace makes one folder per course,
 * so a term can be collected in one run. Kept free of the DOM: a test builds a
 * bundle and reads the archive back.
 */

import { analysisMarkdown, analysisPdf } from './analysis.js';
import { zipStore } from './zip.js';

export const WORKSPACE_KIND = 'sage.workspace-analysis';
export const WORKSPACE_VERSION = 1;

const str = (value) => String(value ?? '');

function slug(value, fallback = 'course') {
  const made = str(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return made || fallback;
}

function atOf(doc) {
  const when = Date.parse(str(doc?.generatedAt));
  return Number.isFinite(when) ? when : Date.now();
}

function dayOf(doc) {
  return new Date(atOf(doc)).toISOString().slice(0, 10);
}

function courseReadme(doc, audio) {
  const lines = [
    'SAGE - analysis bundle',
    doc.course ? `Course: ${doc.course}` : 'Course: untitled',
    `Made by Sage on ${new Date(atOf(doc)).toLocaleString()}.`,
    '',
    'analysis.pdf    the whole course record, to read',
    'analysis.md     the same record, to paste into a tool',
    'analysis.json   the same record, to compute over',
  ];
  if (audio.length) {
    const takes = new Set(audio.map((item) => Number(item.take) || 0)).size;
    lines.push(
      'audio/          the lecture recordings held on this device, beside the transcript',
      '',
      `Each file is one take: ${takes} take${takes === 1 ? '' : 's'} in all. The name carries the`,
      'day and clock the take started, and where inside it the file starts. A transcript',
      'line marked (recording 12:04 of take 09:15) belongs to the take named in the line.'
    );
  } else {
    lines.push(
      '',
      'No lecture recording is on this device, so the bundle carries the transcript only.',
      'A recording stays on the device that made it.'
    );
  }
  lines.push('', 'SAGE - Innotel Labs - innotel.us', '');
  return lines.join('\n');
}

function workspaceReadme(index) {
  const lines = [
    'SAGE - all courses',
    `${index.courses.length} course record${index.courses.length === 1 ? '' : 's'} in one bundle.`,
    `Made by Sage on ${new Date(Date.parse(index.generatedAt) || Date.now()).toLocaleString()}.`,
    '',
    'workspace.json  what each folder holds',
    '<folder>/       one course: analysis.pdf, analysis.md, analysis.json, and the',
    '                lecture recording when this device holds it',
    '',
    'A recording stays on the device that made it, so it sits with the course that was',
    'open here. Every other course carries its transcript and no audio. Inside a course,',
    'each Listen run is its own take, and a new run leaves the earlier ones where they are.',
    '',
  ];
  for (const course of index.courses) {
    lines.push(`- ${course.folder}/ — ${course.course || 'untitled'}${course.recordings ? ` (${course.recordings} recording${course.recordings === 1 ? '' : 's'})` : ''}`);
  }
  lines.push('', 'SAGE - Innotel Labs - innotel.us', '');
  return lines.join('\n');
}

async function audioBytes(audio) {
  const out = [];
  for (const item of audio) {
    if (!item?.blob) continue;
    out.push({ name: str(item.file), data: new Uint8Array(await item.blob.arrayBuffer()) });
  }
  return out;
}

/** The archive name a download uses: course and day, so two exports never collide. */
export function bundleName(doc) {
  return `sage-${slug(doc?.course)}-${dayOf(doc)}-analysis.zip`;
}

export function workspaceBundleName(doc) {
  return `sage-workspace-${dayOf(doc)}-analysis.zip`;
}

/**
 * One course: the three documents, the README that explains them, and the
 * recordings held on this device.
 *
 * @param {object} doc     the record from buildAnalysis()
 * @param {Array} [audio]  `[{ file, blob }]`, the same list the record was built from
 */
export async function analysisBundle(doc, audio = []) {
  const when = atOf(doc);
  const kept = (Array.isArray(audio) ? audio : []).filter((item) => item?.blob);
  const files = [
    { name: 'README.txt', data: courseReadme(doc, kept), date: when },
    { name: 'analysis.pdf', data: analysisPdf(doc), date: when },
    { name: 'analysis.md', data: analysisMarkdown(doc), date: when },
    { name: 'analysis.json', data: JSON.stringify(doc, null, 2), date: when },
  ];
  for (const item of await audioBytes(kept)) files.push({ ...item, date: when });
  return zipStore(files);
}

/**
 * Every course in the workspace in one archive, a folder each.
 *
 * @param {Array} courses  `[{ doc, audio }]`
 */
export async function workspaceBundle(courses = []) {
  const list = Array.isArray(courses) ? courses : [];
  const when = atOf(list[0]?.doc);
  const index = {
    kind: WORKSPACE_KIND,
    version: WORKSPACE_VERSION,
    generatedAt: new Date(when).toISOString(),
    courses: [],
  };
  const files = [];
  const used = new Map();

  for (const item of list) {
    const doc = item?.doc || {};
    const base = slug(doc.course);
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    // Two courses can share a name. A folder is unique so neither overwrites the other.
    const folder = seen ? `${base}-${seen + 1}` : base;
    const kept = (item.audio || []).filter((entry) => entry?.blob);

    const folderFiles = [
      { name: `${folder}/analysis.pdf`, data: analysisPdf(doc), date: when },
      { name: `${folder}/analysis.md`, data: analysisMarkdown(doc), date: when },
      { name: `${folder}/analysis.json`, data: JSON.stringify(doc, null, 2), date: when },
    ];
    for (const entry of await audioBytes(kept)) folderFiles.push({ name: `${folder}/${entry.name}`, data: entry.data, date: when });

    index.courses.push({
      course: str(doc.course),
      folder,
      counts: doc.counts || {},
      recordings: kept.length,
      files: folderFiles.map((file) => file.name),
    });
    files.push(...folderFiles);
  }

  return zipStore([
    { name: 'README.txt', data: workspaceReadme(index), date: when },
    { name: 'workspace.json', data: JSON.stringify(index, null, 2), date: when },
    ...files,
  ]);
}
