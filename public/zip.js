/* A ZIP writer, stored rather than deflated.
 *
 * The analysis bundle holds files a person keeps: a PDF, the Markdown, the JSON
 * record and the lecture recordings. Email and every archive tool read a stored
 * ZIP, and storing needs no compressor — the audio is already compressed, and the
 * PDF is text. The app carries no dependencies, so the container is written here.
 *
 * Kept free of the DOM so a test can read the bytes back.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
})();

/** The CRC the archive's directory records for an entry. */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/* DOS time: the seconds field holds half-seconds, so 10:30:41 is 41 >> 1. */
function dosStamp(when) {
  const date = new Date(Number(when) || Date.now());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.min(2107, Math.max(1980, date.getFullYear())) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return [time, day];
}

function bytesOf(value) {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

/**
 * One archive from `[{ name, data, date }]`. Names are UTF-8, so a course called
 * "Méthodes" keeps its accent in the archive.
 */
export function zipStore(entries) {
  const encoder = new TextEncoder();
  const files = (Array.isArray(entries) ? entries : []).map((entry) => ({
    name: encoder.encode(String(entry?.name || 'file')),
    data: bytesOf(entry?.data),
    at: entry?.date || Date.now(),
  }));

  const parts = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const crc = crc32(file.data);
    const [time, day] = dosStamp(file.at);

    const header = new Uint8Array(30 + file.name.length);
    const head = new DataView(header.buffer);
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true); // version needed
    head.setUint16(6, 0x0800, true); // UTF-8 names
    head.setUint16(8, 0, true); // stored
    head.setUint16(10, time, true);
    head.setUint16(12, day, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, file.data.length, true);
    head.setUint32(22, file.data.length, true);
    head.setUint16(26, file.name.length, true);
    head.setUint16(28, 0, true);
    header.set(file.name, 30);
    parts.push(header, file.data);

    const entry = new Uint8Array(46 + file.name.length);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true); // version made by
    view.setUint16(6, 20, true); // version needed
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, time, true);
    view.setUint16(14, day, true);
    view.setUint32(16, crc, true);
    view.setUint32(20, file.data.length, true);
    view.setUint32(24, file.data.length, true);
    view.setUint16(28, file.name.length, true);
    view.setUint16(30, 0, true); // extra
    view.setUint16(32, 0, true); // comment
    view.setUint16(34, 0, true); // disk
    view.setUint16(36, 0, true); // internal attributes
    view.setUint32(38, 0, true); // external attributes
    view.setUint32(42, offset, true);
    entry.set(file.name, 46);
    central.push(entry);

    offset += header.length + file.data.length;
  }

  const directory = central.reduce((sum, entry) => sum + entry.length, 0);
  const end = new Uint8Array(22);
  const tail = new DataView(end.buffer);
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(4, 0, true); // this disk
  tail.setUint16(6, 0, true); // disk with the directory
  tail.setUint16(8, files.length, true);
  tail.setUint16(10, files.length, true);
  tail.setUint32(12, directory, true);
  tail.setUint32(16, offset, true);
  tail.setUint16(20, 0, true); // comment

  const total = offset + directory + end.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of [...parts, ...central, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
