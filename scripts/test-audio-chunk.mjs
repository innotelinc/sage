/**
 * The page's microphone chunk has to be a container the route can forward.
 *
 * The phone records mp4 and the gateway carries no converter, so the page builds
 * the WAV itself now. The server's own reader is the judge here: a chunk that
 * `readWav` refuses is one `/api/transcribe` would have failed on.
 */
import assert from 'node:assert/strict';
import { CHUNK_RATE, resampleTo, wavBlob } from '../public/audio-chunk.js';
import { readWav } from '../src/wav.mjs';

let passed = 0;
async function ok(name, run) {
  await run();
  passed += 1;
  console.log(`  ok ${name}`);
}

const blobToBuffer = async (blob) => Buffer.from(await blob.arrayBuffer());

await ok('a chunk the page builds is one the route reads', async () => {
  const blob = wavBlob(new Float32Array(CHUNK_RATE), CHUNK_RATE);
  assert.equal(blob.type, 'audio/wav');
  const parsed = readWav(await blobToBuffer(blob));
  assert.ok(parsed, 'the server reader accepts the container');
  assert.equal(parsed.sampleRate, CHUNK_RATE);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.equal(Math.round(parsed.seconds), 1);
});

await ok('48 kHz from the phone arrives as 16 kHz, one second long', async () => {
  const pcm = new Float32Array(48000);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((i / 48000) * 2 * Math.PI * 220);
  const down = resampleTo(pcm, 48000);
  assert.equal(down.length, 16000);
  const parsed = readWav(await blobToBuffer(wavBlob(down, CHUNK_RATE)));
  assert.equal(Math.round(parsed.seconds), 1);
});

await ok('twelve seconds of speech stays under a megabyte', async () => {
  const blob = wavBlob(new Float32Array(CHUNK_RATE * 12), CHUNK_RATE);
  assert.ok(blob.size < 1024 * 1024, `chunk was ${blob.size} bytes`);
});

await ok('samples outside the range are clipped, not wrapped', async () => {
  const blob = wavBlob(new Float32Array([2, -2, 0.5]), CHUNK_RATE);
  const view = Buffer.from(await blob.arrayBuffer());
  assert.equal(view.readInt16LE(44), 32767);
  assert.equal(view.readInt16LE(46), -32768);
  assert.equal(view.readInt16LE(48), 16383);
});

await ok('a chunk with no samples is refused, like the route refuses it', async () => {
  const bytes = await blobToBuffer(wavBlob(new Float32Array(0), CHUNK_RATE));
  assert.equal(bytes.length, 44, 'the container is written, with no audio in it');
  assert.equal(readWav(bytes), null, 'and the route will not forward it');
});

console.log(`check-audio-chunk: ${passed} checks passed`);
