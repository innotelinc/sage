/**
 * The WAV chunk the microphone path sends.
 *
 * The speech model the gateway answers with takes PCM, not the compressed
 * container a phone records — that conversion needs a tool the gateway does not
 * carry — so the page reads the microphone itself and wraps it here: 16 kHz mono
 * PCM16, the same shape the broadcast extension sends. Pure functions, so a chunk
 * can be built and read back without a phone.
 */

/** The rate the transcription route can carry on every model it picks. */
export const CHUNK_RATE = 16000;

/** Average the samples down to `to`. Speech needs no better than this. */
export function resampleTo(samples, from, to = CHUNK_RATE) {
  if (!samples || !samples.length) return new Float32Array(0);
  if (!(from > to) || !to) return samples;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += samples[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

/** Mono PCM16 in a RIFF container, which is what `/api/transcribe` forwards. */
export function wavBlob(samples, rate = CHUNK_RATE) {
  const pcm = samples || new Float32Array(0);
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const tag = (at, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, Number(pcm[i]) || 0));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}
