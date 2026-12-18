import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { withPage } from "./chrome.mjs";

const PRIVATE_USER_CLIP = "/tmp/vb-assets/user.wav";
const CHROME_FLAG_THAT_BLOCKS_EACH_OUTSIDE_HOST = "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1";
const VENDORED_AND_MODULE_FILES = ["pitch-nn.js", "vendor/swiftf0/model.onnx", "vendor/onnxruntime-web/ort.wasm.bundle.min.mjs",
  "vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm"];

function readClipAsBase64Pcm16(path, sampleRate) {
  const ffmpegArguments = ["-v", "error", "-i", path, "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "-"];
  return execFileSync("ffmpeg", ffmpegArguments, { maxBuffer: 1 << 27 }).toString("base64");
}

const clipsAsBase64 = {
  speech: readClipAsBase64Pcm16("/tmp/vb-assets/speech.wav", 48000),
  sing: readClipAsBase64Pcm16("/tmp/vb-assets/sing.wav", 48000),
  singAt44100: readClipAsBase64Pcm16("/tmp/vb-assets/sing.wav", 44100),
};
if (existsSync(PRIVATE_USER_CLIP)) clipsAsBase64.user = readClipAsBase64Pcm16(PRIVATE_USER_CLIP, 48000);
else console.log(`The private clip ${PRIVATE_USER_CLIP} is not there. The test continues without it.`);

async function measureInPage(clipsAsBase64) {
  const { detectPitchNeural } = await import("/pitch-nn.js"), { detectPitch } = await import("/dsp.js");
  const SAMPLE_RATE = 48000, FRAMES_PER_SECOND = 100;

  const decodePcm16 = base64 => Float32Array.from(new Int16Array(Uint8Array.from(atob(base64), char => char.charCodeAt(0)).buffer), value => value / 32768);
  const centsBetween = (pitchHz, referenceHz) => 1200 * Math.log2(pitchHz / referenceHz);
  const medianOf = values => values.length ? [...values].sort((first, second) => first - second)[values.length >> 1] : null;
  const countFrames = (frameCount, isCounted) => { let total = 0; for (let frame = 0; frame < frameCount; frame++) if (isCounted(frame)) total++; return total; };
  const isOctaveError = cents => Math.abs(cents) > 50 && Math.abs(cents - 1200 * Math.round(cents / 1200)) <= 50;
  const neuralPitch = async (samples, sampleRate) => (await detectPitchNeural(samples, sampleRate)).pitchHz;
  const yinPitch = (samples, sampleRate) => detectPitch(samples, sampleRate).pitchHz;
  const countVoiced = pitch => countFrames(pitch.length, frame => pitch[frame] > 0);
  const scaled = (samples, gain) => samples.map(value => value * gain);
  const measured = {};

  let startTime = performance.now();
  const progressOfFirstCall = [];
  const silence = await detectPitchNeural(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, { onProgress: fraction => progressOfFirstCall.push(fraction) });
  measured.firstCall = { milliseconds: performance.now() - startTime, voicedFramesInDigitalSilence: countVoiced(silence.pitchHz), crossOriginIsolated };

  const TONE_START_SECONDS = 0.3, TONE_SECONDS = 1.5, TONE_HARMONICS = 10;
  const harmonicToneBetweenSilence = (toneHz, sampleRate, toneStartSeconds = TONE_START_SECONDS) => {
    const samples = new Float32Array(sampleRate * 2.1);
    for (let i = Math.round(sampleRate * toneStartSeconds); i < sampleRate * (toneStartSeconds + TONE_SECONDS); i++) {
      for (let harmonic = 1; harmonic <= TONE_HARMONICS; harmonic++) samples[i] += 0.3 / harmonic * Math.sin(2 * Math.PI * toneHz * harmonic * i / sampleRate + harmonic);
    }
    return samples;
  };
  const scoreToneResult = ({ pitchHz, hop }, sampleRate, toneHz) => {
    const secondsOf = frame => frame * hop / sampleRate;
    const isWellInsideTone = frame => secondsOf(frame) > 0.4 && secondsOf(frame) < 1.7;
    const isWellInsideSilence = frame => secondsOf(frame) < 0.25 || secondsOf(frame) > 1.85;
    const absoluteErrors = [];
    for (let frame = 0; frame < pitchHz.length; frame++) if (isWellInsideTone(frame) && pitchHz[frame] > 0) absoluteErrors.push(Math.abs(centsBetween(pitchHz[frame], toneHz)));
    return {
      medianAbsoluteErrorCents: medianOf(absoluteErrors),
      unvoicedFramesInTone: countFrames(pitchHz.length, frame => isWellInsideTone(frame) && !(pitchHz[frame] > 0)),
      voicedFramesInSilence: countFrames(pitchHz.length, frame => isWellInsideSilence(frame) && pitchHz[frame] > 0),
      hop, frameCount: pitchHz.length,
    };
  };
  const measureTones = async (tonesHz, sampleRate) => {
    const rows = [];
    for (const toneHz of tonesHz) {
      const samples = harmonicToneBetweenSilence(toneHz, sampleRate);
      rows.push({ toneHz, sampleCount: samples.length, neural: scoreToneResult(await detectPitchNeural(samples, sampleRate), sampleRate, toneHz),
        yin: scoreToneResult(detectPitch(samples, sampleRate), sampleRate, toneHz) });
    }
    return rows;
  };
  measured.tonesAt48000 = await measureTones([100, 131, 220, 330, 452, 587, 700, 900], 48000);
  measured.tonesAt44100 = await measureTones([100, 452, 900], 44100);

  const GLIDE_START_SECONDS = 0.5, GLIDE_SECONDS = 2;
  const measureTimeOffsetOnGlide = async (startHz, endHz) => {
    const samples = new Float32Array(SAMPLE_RATE * 3), logSlopePerSecond = Math.log(endHz / startHz) / GLIDE_SECONDS;
    const glideHzAt = seconds => startHz * Math.exp(logSlopePerSecond * Math.min(GLIDE_SECONDS, Math.max(0, seconds - GLIDE_START_SECONDS)));
    for (let i = 0, phase = 0; i < samples.length; i++) {
      phase += 2 * Math.PI * glideHzAt(i / SAMPLE_RATE) / SAMPLE_RATE;
      for (let harmonic = 1; harmonic <= 8; harmonic++) samples[i] += 0.3 / harmonic * Math.sin(harmonic * phase);
    }
    const medianTimeOffsetMs = pitch => {
      const offsetsMs = [];
      for (let frame = 80; frame <= 220; frame++) {
        if (pitch[frame] > 0) offsetsMs.push(1000 * Math.log(pitch[frame] / glideHzAt(frame / FRAMES_PER_SECOND)) / logSlopePerSecond);
      }
      return medianOf(offsetsMs);
    };
    return { name: `${startHz} to ${endHz} Hz`, neural: medianTimeOffsetMs(await neuralPitch(samples, SAMPLE_RATE)), yin: medianTimeOffsetMs(yinPitch(samples, SAMPLE_RATE)) };
  };
  measured.glides = [await measureTimeOffsetOnGlide(200, 400), await measureTimeOffsetOnGlide(400, 200),
    await measureTimeOffsetOnGlide(110, 220), await measureTimeOffsetOnGlide(880, 440)];

  const BURST_COUNT = 10, MS_PER_FRAME = 10, MEAN_DELAY_OF_FRAME_GRID_MS = 4.5;
  measured.voicedPartAgainstBurstMs = { neural: { start: 0, end: 0 }, yin: { start: 0, end: 0 } };
  for (let burst = 0; burst < BURST_COUNT; burst++) {
    const burstStartMs = 1000 * TONE_START_SECONDS + burst, burstEndMs = burstStartMs + 1000 * TONE_SECONDS;
    const samples = harmonicToneBetweenSilence(220, SAMPLE_RATE, burstStartMs / 1000);
    for (const [detector, pitch] of [["neural", await neuralPitch(samples, SAMPLE_RATE)], ["yin", yinPitch(samples, SAMPLE_RATE)]]) {
      const firstVoicedMs = pitch.findIndex(hz => hz > 0) * MS_PER_FRAME, lastVoicedMs = pitch.findLastIndex(hz => hz > 0) * MS_PER_FRAME;
      measured.voicedPartAgainstBurstMs[detector].start += (firstVoicedMs - burstStartMs - MEAN_DELAY_OF_FRAME_GRID_MS) / BURST_COUNT;
      measured.voicedPartAgainstBurstMs[detector].end += (lastVoicedMs - burstEndMs + MEAN_DELAY_OF_FRAME_GRID_MS) / BURST_COUNT;
    }
  }

  const countJumpsAboveSevenSemitones = pitch => countFrames(pitch.length - 1,
    frame => pitch[frame] > 0 && pitch[frame + 1] > 0 && Math.abs(centsBetween(pitch[frame + 1], pitch[frame])) > 700);
  const pitchRangeHz = pitch => { const voiced = [...pitch].filter(hz => hz > 0).sort((first, second) => first - second); return voiced.length ? [voiced[0], voiced[voiced.length - 1]] : null; };
  const compareDetectors = (neural, yin) => {
    const frameCount = Math.min(neural.length, yin.length), differencesCents = [];
    for (let frame = 0; frame < frameCount; frame++) if (neural[frame] > 0 && yin[frame] > 0) differencesCents.push(centsBetween(neural[frame], yin[frame]));
    return {
      frameCount, neuralVoiced: countVoiced(neural), yinVoiced: countVoiced(yin), voicedInCommon: differencesCents.length,
      voicedOnlyNeural: countFrames(frameCount, frame => neural[frame] > 0 && !(yin[frame] > 0)),
      voicedOnlyYin: countFrames(frameCount, frame => yin[frame] > 0 && !(neural[frame] > 0)),
      medianAbsoluteDifferenceCents: medianOf(differencesCents.map(Math.abs)),
      moreThan50CentsApart: differencesCents.filter(cents => Math.abs(cents) > 50).length,
      octavesApart: differencesCents.filter(isOctaveError).length,
      neuralJumps: countJumpsAboveSevenSemitones(neural), yinJumps: countJumpsAboveSevenSemitones(yin),
      neuralRangeHz: pitchRangeHz(neural), yinRangeHz: pitchRangeHz(yin),
    };
  };
  const MINIMUM_FRAMES_OF_LISTED_PART = 3;
  const listPartsWhereDetectorsDiffer = (neural, yin) => {
    const kindOfDifference = frame => {
      if (neural[frame] > 0 && yin[frame] > 0) return Math.abs(centsBetween(neural[frame], yin[frame])) > 50 ? "pitch differs" : "";
      return neural[frame] > 0 ? "only nn is voiced" : yin[frame] > 0 ? "only yin is voiced" : "";
    };
    const parts = [];
    for (let frame = 0, partStart = 0; frame <= neural.length; frame++) {
      if (frame < neural.length && kindOfDifference(frame) === kindOfDifference(partStart)) continue;
      if (kindOfDifference(partStart) && frame - partStart >= MINIMUM_FRAMES_OF_LISTED_PART) {
        parts.push({ kind: kindOfDifference(partStart), startSeconds: partStart / FRAMES_PER_SECOND, endSeconds: frame / FRAMES_PER_SECOND,
          neuralHz: medianOf(neural.slice(partStart, frame)), yinHz: medianOf(yin.slice(partStart, frame)) });
      }
      partStart = frame;
    }
    return parts;
  };
  const cleanClips = {};
  measured.cleanClips = {};
  for (const name of ["speech", "sing", "user"]) {
    if (!clipsAsBase64[name]) continue;
    const samples = decodePcm16(clipsAsBase64[name]);
    cleanClips[name] = { samples, neural: await neuralPitch(samples, SAMPLE_RATE), yin: yinPitch(samples, SAMPLE_RATE) };
    measured.cleanClips[name] = compareDetectors(cleanClips[name].neural, cleanClips[name].yin);
  }
  if (cleanClips.user) measured.partsWhereDetectorsDifferOnUserClip = listPartsWhereDetectorsDiffer(cleanClips.user.neural, cleanClips.user.yin);

  measured.quietTakes = [];
  for (const [name, clip] of Object.entries(cleanClips)) {
    for (const levelDb of [-20, -40]) {
      const quiet = scaled(clip.samples, 10 ** (levelDb / 20)), quietNeural = await neuralPitch(quiet, SAMPLE_RATE), quietYin = yinPitch(quiet, SAMPLE_RATE);
      measured.quietTakes.push({ name, levelDb,
        neural: countFrames(clip.neural.length, frame => clip.neural[frame] > 0 && quietNeural[frame] > 0) / countVoiced(clip.neural),
        yin: countFrames(clip.yin.length, frame => clip.yin[frame] > 0 && quietYin[frame] > 0) / countVoiced(clip.yin) });
    }
  }

  let randomState = 1;
  const randomUniform = () => {
    let mixed = randomState += 0x6D2B79F5;
    mixed = Math.imul(mixed ^ mixed >>> 15, mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ mixed >>> 7, mixed | 61);
    return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296;
  };
  const randomGaussian = () => Math.sqrt(-2 * Math.log(1 - randomUniform())) * Math.cos(2 * Math.PI * randomUniform());
  const meanPower = samples => samples.reduce((sum, value) => sum + value * value, 0) / samples.length;
  const withWhiteNoise = (samples, signalToNoiseDb) => {
    const noiseGain = Math.sqrt(meanPower(samples) / 10 ** (signalToNoiseDb / 10));
    return samples.map(value => value + noiseGain * randomGaussian());
  };
  const ECHO_DECAY_SECONDS = 0.5, DECAY_OF_60_DB = 6.91;
  const roomImpulse = new Float32Array(SAMPLE_RATE * 0.6).map((_, i) => randomGaussian() * Math.exp(-DECAY_OF_60_DB * i / SAMPLE_RATE / ECHO_DECAY_SECONDS));
  const gainForEchoEnergyEqualToDirectSound = 1 / Math.sqrt(meanPower(roomImpulse) * roomImpulse.length);
  for (let i = 0; i < roomImpulse.length; i++) roomImpulse[i] *= gainForEchoEnergyEqualToDirectSound;
  roomImpulse[0] += 1;
  const withRoomEcho = async samples => {
    const context = new OfflineAudioContext(1, samples.length, SAMPLE_RATE);
    const bufferOf = data => { const buffer = context.createBuffer(1, data.length, SAMPLE_RATE); buffer.copyToChannel(data, 0); return buffer; };
    const source = context.createBufferSource(), convolver = context.createConvolver();
    convolver.normalize = false;
    source.buffer = bufferOf(samples);
    convolver.buffer = bufferOf(roomImpulse);
    source.connect(convolver).connect(context.destination);
    source.start();
    return (await context.startRendering()).getChannelData(0);
  };
  const impulse = new Float32Array(SAMPLE_RATE / 10);
  impulse[100] = 1;
  measured.echoPeakSample = (await withRoomEcho(impulse)).reduce((best, value, i, all) => Math.abs(value) > Math.abs(all[best]) ? i : best, 0);

  const EXCLUDED = NaN;
  const referenceWhereDetectorsAgreeOnCleanClip = (neural, yin) => neural.map((neuralHz, frame) => {
    const yinHz = yin[frame];
    if (neuralHz > 0 && yinHz > 0) return Math.abs(centsBetween(neuralHz, yinHz)) <= 50 ? Math.sqrt(neuralHz * yinHz) : EXCLUDED;
    return neuralHz > 0 || yinHz > 0 ? EXCLUDED : 0;
  });
  const scoreAgainstReference = (pitch, reference) => {
    const frameCount = reference.length, errorsOfFoundFramesCents = [];
    for (let frame = 0; frame < frameCount; frame++) if (reference[frame] > 0 && pitch[frame] > 0) errorsOfFoundFramesCents.push(centsBetween(pitch[frame], reference[frame]));
    return {
      found: errorsOfFoundFramesCents.length,
      falseVoiced: countFrames(frameCount, frame => reference[frame] === 0 && pitch[frame] > 0),
      within50Cents: errorsOfFoundFramesCents.filter(cents => Math.abs(cents) <= 50).length,
      octaveErrors: errorsOfFoundFramesCents.filter(isOctaveError).length,
    };
  };
  measured.hardConditions = [];
  for (const name of ["speech", "sing"]) {
    const { samples, neural, yin } = cleanClips[name], reference = referenceWhereDetectorsAgreeOnCleanClip(neural, yin);
    const referenceCounts = { voiced: countFrames(reference.length, frame => reference[frame] > 0),
      unvoiced: countFrames(reference.length, frame => reference[frame] === 0), frames: reference.length };
    const conditions = [["noise 20 dB", withWhiteNoise(samples, 20)], ["noise 10 dB", withWhiteNoise(samples, 10)],
      ["noise 0 dB", withWhiteNoise(samples, 0)], ["echo", await withRoomEcho(samples)]];
    for (const [condition, hardSamples] of conditions) {
      measured.hardConditions.push({ name, condition, referenceCounts, neural: scoreAgainstReference(await neuralPitch(hardSamples, SAMPLE_RATE), reference),
        yin: scoreAgainstReference(yinPitch(hardSamples, SAMPLE_RATE), reference) });
    }
  }

  const oneMinute = new Float32Array(60 * SAMPLE_RATE), clipsToRepeat = [cleanClips.sing.samples, cleanClips.speech.samples];
  for (let position = 0, turn = 0; position < oneMinute.length; position += clipsToRepeat[turn++ % 2].length) {
    oneMinute.set(clipsToRepeat[turn % 2].subarray(0, oneMinute.length - position), position);
  }
  let lastTick = performance.now(), longestPagePauseMs = 0;
  const pauseTimer = setInterval(() => { const now = performance.now(); longestPagePauseMs = Math.max(longestPagePauseMs, now - lastTick); lastTick = now; }, 5);
  await new Promise(resolve => setTimeout(resolve, 100));
  longestPagePauseMs = 0;
  const progressOfOneMinute = [];
  startTime = performance.now();
  const messageTimes = [startTime];
  await detectPitchNeural(oneMinute, SAMPLE_RATE, { onProgress: fraction => { progressOfOneMinute.push(fraction); messageTimes.push(performance.now()); } });
  messageTimes.push(performance.now());
  const neuralSeconds = (performance.now() - startTime) / 1000;
  const longestWorkerSilenceMs = Math.max(...messageTimes.slice(1).map((time, i) => time - messageTimes[i]));
  clearInterval(pauseTimer);
  startTime = performance.now();
  yinPitch(oneMinute, SAMPLE_RATE);
  measured.speed = { neuralSeconds, yinSeconds: (performance.now() - startTime) / 1000, longestPagePauseMs, progressOfOneMinute, longestWorkerSilenceMs };

  const neuralAt44100 = await neuralPitch(decodePcm16(clipsAsBase64.singAt44100), 44100), neuralAt48000 = cleanClips.sing.neural;
  const framesInCommon = Math.min(neuralAt44100.length, neuralAt48000.length), differencesCents = [];
  for (let frame = 0; frame < framesInCommon; frame++) {
    if (neuralAt44100[frame] > 0 && neuralAt48000[frame] > 0) differencesCents.push(Math.abs(centsBetween(neuralAt44100[frame], neuralAt48000[frame])));
  }
  measured.singAt44100 = { frameCounts: [neuralAt44100.length, neuralAt48000.length],
    sameVoicedDecisionShare: countFrames(framesInCommon, frame => (neuralAt44100[frame] > 0) === (neuralAt48000[frame] > 0)) / framesInCommon,
    medianAbsoluteDifferenceCents: medianOf(differencesCents), moreThan50CentsApart: differencesCents.filter(cents => cents > 50).length };
  return measured;
}

const measured = await withPage("tests/blank.html", async page => {
  const result = await page.js(`(${measureInPage})(${JSON.stringify(clipsAsBase64)})`);
  assert.deepEqual(page.problems, [], "the page has no errors");
  return result;
}, { args: [CHROME_FLAG_THAT_BLOCKS_EACH_OUTSIDE_HOST] });

function printTable(title, header, rows) {
  const cells = [header, ...rows].map(row => row.map(String));
  const columnWidths = header.map((_, column) => Math.max(...cells.map(row => row[column].length)));
  console.log(`\n${title}`);
  for (const row of cells) console.log("  " + row.map((cell, column) => column ? cell.padStart(columnWidths[column]) : cell.padEnd(columnWidths[column])).join("  "));
}
const fixed = (value, digits = 1) => value == null ? "-" : value.toFixed(digits);
const percent = share => (100 * share).toFixed(1) + " %";
const shareText = (count, total) => `${percent(count / total)} (${count} of ${total})`;
const fileSize = path => statSync(new URL("../" + path, import.meta.url)).size;

console.log("\nnn: detectPitchNeural of pitch-nn.js (SwiftF0 model and refinement). yin: detectPitch of dsp.js. The two run in headless Chrome.");
console.log(`Chrome runs with the flag ${CHROME_FLAG_THAT_BLOCKS_EACH_OUTSIDE_HOST}: a request to an outside host fails.`);

const toneRows = tones => tones.map(tone => [`${tone.toneHz} Hz`, fixed(tone.neural.medianAbsoluteErrorCents, 2), fixed(tone.yin.medianAbsoluteErrorCents, 2)]);
printTable("1. Clean tones with 10 harmonics at 48000 Hz: median absolute pitch error in cents (lower is better)", ["tone", "nn", "yin"], toneRows(measured.tonesAt48000));
printTable("   Clean tones at 48000 Hz: unvoiced frames in the tone + voiced frames in the digital silence (lower is better)", ["tone", "nn", "yin"],
  measured.tonesAt48000.map(tone => [`${tone.toneHz} Hz`, `${tone.neural.unvoicedFramesInTone} + ${tone.neural.voicedFramesInSilence}`,
    `${tone.yin.unvoicedFramesInTone} + ${tone.yin.voicedFramesInSilence}`]));
printTable("   Time offset of the pitch on a glide of 1 octave in 2 s, in ms (nearer to 0 is better; negative: the value describes earlier audio)",
  ["glide", "nn", "yin"], measured.glides.map(glide => [glide.name, fixed(glide.neural, 2), fixed(glide.yin, 2)]));
const burstCenter = edges => (edges.start + edges.end) / 2;
const bursts = measured.voicedPartAgainstBurstMs;
printTable("   Voiced part against a 220 Hz tone burst, mean of 10 bursts, in ms (nearer to 0 is better; negative: early, positive: late)", ["edge", "nn", "yin"], [
  ["start", fixed(bursts.neural.start, 2), fixed(bursts.yin.start, 2)],
  ["end", fixed(bursts.neural.end, 2), fixed(bursts.yin.end, 2)],
  ["center", fixed(burstCenter(bursts.neural), 2), fixed(burstCenter(bursts.yin), 2)]]);

for (const tone of [...measured.tonesAt48000, ...measured.tonesAt44100]) {
  assert(tone.neural.medianAbsoluteErrorCents <= 3, `nn: the error at ${tone.toneHz} Hz is 3 cents or less, measured ${tone.neural.medianAbsoluteErrorCents}`);
  assert.equal(tone.neural.unvoicedFramesInTone + tone.neural.voicedFramesInSilence, 0, `nn: each frame of the ${tone.toneHz} Hz tone has the correct voiced decision`);
  assert.equal(tone.neural.frameCount, Math.floor(tone.sampleCount / tone.neural.hop), "nn: f0 has one value for each hop");
}
for (const glide of measured.glides) assert(Math.abs(glide.neural) <= 5, `nn: the time offset on the glide ${glide.name} is 5 ms or less, measured ${glide.neural}`);
assert(Math.abs(burstCenter(bursts.neural)) <= 5, "nn: the center of the voiced part is 5 ms or less from the center of the burst");

const clipNames = Object.keys(measured.cleanClips), ofEachClip = valueOf => clipNames.map(name => valueOf(measured.cleanClips[name]));
const rangeText = rangeHz => rangeHz ? rangeHz.map(hz => fixed(hz, 0)).join(" to ") : "-";
printTable("2. Voice clips with no added noise, nn against yin (no direction: these values show where the two agree, not which one is correct)", ["value", ...clipNames], [
  ["frames (hop 10 ms)", ...ofEachClip(clip => clip.frameCount)],
  ["voiced frames, nn", ...ofEachClip(clip => clip.neuralVoiced)],
  ["voiced frames, yin", ...ofEachClip(clip => clip.yinVoiced)],
  ["voiced frames in common", ...ofEachClip(clip => clip.voicedInCommon)],
  ["voiced frames of nn only", ...ofEachClip(clip => clip.voicedOnlyNeural)],
  ["voiced frames of yin only", ...ofEachClip(clip => clip.voicedOnlyYin)],
  ["median pitch difference in the common frames, cents", ...ofEachClip(clip => fixed(clip.medianAbsoluteDifferenceCents, 2))],
  ["common frames more than 50 cents apart", ...ofEachClip(clip => clip.moreThan50CentsApart)],
  ["common frames 1 or more octaves apart", ...ofEachClip(clip => clip.octavesApart)],
  ["pitch range of nn, Hz", ...ofEachClip(clip => rangeText(clip.neuralRangeHz))],
  ["pitch range of yin, Hz", ...ofEachClip(clip => rangeText(clip.yinRangeHz))]]);
printTable("   Jumps of more than 7 semitones between two adjacent voiced frames (lower is better)", ["detector", ...clipNames],
  [["nn", ...ofEachClip(clip => clip.neuralJumps)], ["yin", ...ofEachClip(clip => clip.yinJumps)]]);
if (measured.partsWhereDetectorsDifferOnUserClip) {
  printTable("   The clip user: each part of 30 ms or more where nn and yin are different", ["kind", "start s", "end s", "nn Hz", "yin Hz"],
    measured.partsWhereDetectorsDifferOnUserClip.map(part => [part.kind, fixed(part.startSeconds, 2), fixed(part.endSeconds, 2), fixed(part.neuralHz || null), fixed(part.yinHz || null)]));
}
printTable("   Quiet takes: voiced frames of the normal take that the detector finds again after a level decrease (higher is better)", ["clip", "level", "nn", "yin"],
  measured.quietTakes.map(take => [take.name, `${take.levelDb} dB`, percent(take.neural), percent(take.yin)]));

for (const name of ["speech", "sing"]) {
  const clip = measured.cleanClips[name];
  assert(clip.medianAbsoluteDifferenceCents <= 12, `${name}: the median pitch difference between nn and yin is 12 cents or less`);
  assert(clip.voicedInCommon >= 0.95 * Math.min(clip.neuralVoiced, clip.yinVoiced), `${name}: nn and yin have 95 % of the voiced frames in common`);
  assert.equal(clip.neuralJumps, 0, `${name}: nn has no jump of more than 7 semitones`);
}
for (const take of measured.quietTakes) assert(take.neural >= 0.99, `nn: the ${take.name} take at ${take.levelDb} dB keeps 99 % of the voiced frames, measured ${take.neural}`);

const hardTable = (title, valueOf) => printTable(title, ["clip", "condition", "nn", "yin"],
  measured.hardConditions.map(row => [row.name, row.condition, valueOf(row.neural, row.referenceCounts), valueOf(row.yin, row.referenceCounts)]));
console.log("\n3. Voice clips with white noise (signal to noise ratio) and with a room echo (decay of 0.5 s, echo energy equal to the direct sound).");
console.log("   Reference: the frames of the clean clip where nn and yin agree (voiced and 50 cents or less apart, or the two unvoiced). " +
  [...new Set(measured.hardConditions.map(({ name, referenceCounts }) => `${name}: ${referenceCounts.voiced} voiced and ${referenceCounts.unvoiced} unvoiced of ${referenceCounts.frames} frames`))].join(". ") + ".");
hardTable("   Reference voiced frames that the detector finds (higher is better)", (score, counts) => shareText(score.found, counts.voiced));
hardTable("   Reference unvoiced frames that the detector calls voiced (lower is better)", (score, counts) => shareText(score.falseVoiced, counts.unvoiced));
hardTable("   Found voiced frames with a pitch 50 cents or less from the reference (higher is better)", score => shareText(score.within50Cents, score.found));
hardTable("   Count of found voiced frames with an error of 1 or more octaves (lower is better)", score => score.octaveErrors);
const MINIMUM_UNVOICED_FRAMES_FOR_A_LIMIT = 50;
for (const { name, condition, referenceCounts, neural } of measured.hardConditions) {
  const label = `nn, ${name}, ${condition}`;
  assert(neural.found >= 0.9 * referenceCounts.voiced, `${label}: finds 90 % of the reference voiced frames, measured ${neural.found} of ${referenceCounts.voiced}`);
  assert(neural.within50Cents >= 0.9 * neural.found, `${label}: 90 % of the found frames are 50 cents or less from the reference, measured ${neural.within50Cents} of ${neural.found}`);
  assert(neural.octaveErrors <= 2, `${label}: 2 octave errors or less, measured ${neural.octaveErrors}`);
  if (condition.startsWith("noise") && referenceCounts.unvoiced >= MINIMUM_UNVOICED_FRAMES_FOR_A_LIMIT) {
    assert(neural.falseVoiced <= 0.05 * referenceCounts.unvoiced, `${label}: calls 5 % or less of the unvoiced frames voiced, measured ${neural.falseVoiced} of ${referenceCounts.unvoiced}`);
  }
}
assert.equal(measured.echoPeakSample, 100, "the room echo of the test adds no delay");

printTable("4. Speed in Chrome: seconds of processing for each minute of audio (lower is better)", ["detector", "seconds", "where"],
  [["nn", fixed(measured.speed.neuralSeconds, 2), "Worker"], ["yin", fixed(measured.speed.yinSeconds, 2), "main thread: the page stops for this time"]]);
printTable("   nn and the page, in ms (lower is better)", ["value", "ms"], [
  ["first call: load of the runtime and the model, then 1 s of audio", fixed(measured.firstCall.milliseconds, 0)],
  ["longest pause of the page while nn processes 1 minute of audio", fixed(measured.speed.longestPagePauseMs, 0)],
  ["longest time with no message from the Worker while nn processes 1 minute of audio", fixed(measured.speed.longestWorkerSilenceMs, 0)]]);
printTable("   Size on disk in bytes (lower is better)", ["file", "bytes"],
  [...VENDORED_AND_MODULE_FILES.map(path => [path, fileSize(path)]), ["total", VENDORED_AND_MODULE_FILES.reduce((sum, path) => sum + fileSize(path), 0)]]);
console.log(`\n   Progress values of nn for 1 minute of audio: ${measured.speed.progressOfOneMinute.map(value => fixed(value, 2)).join(", ")}. ` +
  `The page is cross-origin isolated: ${measured.firstCall.crossOriginIsolated}.`);
const progress = measured.speed.progressOfOneMinute;
assert(measured.speed.neuralSeconds <= 6, `nn: 6 s or less for each minute of audio, measured ${measured.speed.neuralSeconds}`);
assert(measured.speed.longestPagePauseMs <= 100, `nn: the page has no pause longer than 100 ms, measured ${measured.speed.longestPagePauseMs}`);
assert.equal(measured.firstCall.voicedFramesInDigitalSilence, 0, "nn: digital silence has no voiced frames");
assert(progress.length >= 2 && progress.every((value, i) => value > 0 && value <= 1 && (!i || value > progress[i - 1])), "nn: the progress values increase");

printTable("5. Sample rate 44100 Hz, clean tones with 10 harmonics: median absolute pitch error in cents (lower is better)", ["tone", "nn", "yin"], toneRows(measured.tonesAt44100));
printTable("   Sample rate 44100 Hz, the clip sing: nn at 44100 Hz against nn at 48000 Hz", ["value", "result"], [
  ["hop in samples at 44100 Hz, nn / yin", `${measured.tonesAt44100[0].neural.hop} / ${measured.tonesAt44100[0].yin.hop}`],
  ["frames at 44100 Hz / at 48000 Hz", measured.singAt44100.frameCounts.join(" / ")],
  ["frames with the same voiced decision (higher is better)", percent(measured.singAt44100.sameVoicedDecisionShare)],
  ["median pitch difference in cents (lower is better)", fixed(measured.singAt44100.medianAbsoluteDifferenceCents, 2)],
  ["frames more than 50 cents apart (lower is better)", measured.singAt44100.moreThan50CentsApart]]);

assert.equal(measured.tonesAt44100[0].neural.hop, 441, "nn: the hop at 44100 Hz is 10 ms");
assert(measured.singAt44100.sameVoicedDecisionShare >= 0.98, "nn: 98 % of the frames have the same voiced decision at 44100 Hz and at 48000 Hz");
assert(measured.singAt44100.medianAbsoluteDifferenceCents <= 1, "nn: the pitch at 44100 Hz and at 48000 Hz is 1 cent or less apart");

console.log("\nok");
