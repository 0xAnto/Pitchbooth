import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeWav } from "../wav.js";
import { withPage } from "./chrome.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourCharactersAt = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const channelCount = view.getUint16(22, true), sampleRate = view.getUint32(24, true), dataBytes = view.getUint32(40, true);
  assert.deepEqual([fourCharactersAt(0), fourCharactersAt(8), fourCharactersAt(12), fourCharactersAt(36)], ["RIFF", "WAVE", "fmt ", "data"], "the four chunk names");
  assert.equal(view.getUint32(4, true), bytes.length - 8, "RIFF size");
  assert.equal(view.getUint32(16, true), 16, "fmt size");
  assert.equal(view.getUint16(20, true), 1, "format is PCM");
  assert.equal(view.getUint32(28, true), sampleRate * channelCount * 2, "byte rate");
  assert.equal(view.getUint16(32, true), channelCount * 2, "block size");
  assert.equal(view.getUint16(34, true), 16, "bits for each sample");
  assert.equal(dataBytes, bytes.length - 44, "data size");
  const frameCount = dataBytes / 2 / channelCount;
  const channels = Array.from({ length: channelCount }, (_, channel) => Float32Array.from({ length: frameCount }, (_, frame) => view.getInt16(44 + (frame * channelCount + channel) * 2, true) / 32768));
  return { sampleRate, channels };
}

{
  const sampleRate = 48000, frameCount = 4800, oneStepOf16Bits = 1 / 32768;
  const left = Float32Array.from({ length: frameCount }, (_, i) => 0.8 * Math.sin(2 * Math.PI * 440 * i / sampleRate));
  const right = Float32Array.from({ length: frameCount }, (_, i) => 2 * i / frameCount - 1);
  const twoValuesOutOfRangeTwoLimitsAndZero = [1.5, -1.5, 1, -1, 0];
  left.set(twoValuesOutOfRangeTwoLimitsAndZero);
  const bytes = new Uint8Array(encodeWav([left, right], sampleRate));
  const wav = parseWav(bytes);
  assert.equal(bytes.length, 44 + frameCount * 4, "file size");
  assert.equal(wav.sampleRate, sampleRate);
  assert.equal(wav.channels.length, 2);
  assert.deepEqual([...wav.channels[0].subarray(0, 5)].map(value => value * 32768), [32767, -32768, 32767, -32768, 0], "clipping");
  let largestError = 0;
  for (let i = 5; i < frameCount; i++) largestError = Math.max(largestError, Math.abs(wav.channels[0][i] - left[i]), Math.abs(wav.channels[1][i] - right[i]));
  assert(largestError <= oneStepOf16Bits / 2, `the round trip error ${largestError} is half a step of 16 bits maximum`);
  console.log(`encodeWav: header ok, ${bytes.length} bytes, clipping ok, round trip error ${(largestError / oneStepOf16Bits).toFixed(3)} steps of 16 bits (limit 0.5)`);

  const mono = parseWav(new Uint8Array(encodeWav([right], 44100)));
  assert.deepEqual([mono.sampleRate, mono.channels.length, mono.channels[0].length], [44100, 1, frameCount], "mono file");

  const directory = mkdtempSync(join(tmpdir(), "vb-wav-")), file = join(directory, "t.wav");
  try {
    writeFileSync(file, bytes);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,sample_rate,channels", "-of", "csv=p=0", file]).toString().trim();
    assert.equal(probe, "pcm_s16le,48000,2", "ffprobe reads the format");
    const rawBytes = execFileSync("ffmpeg", ["-v", "error", "-threads", "2", "-i", file, "-f", "f32le", "-"]);
    const decoded = new Float32Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.length / 4);
    assert.equal(decoded.length, frameCount * 2, "ffmpeg gives all samples");
    let differentSamples = 0;
    for (let i = 0; i < frameCount; i++) if (decoded[2 * i] !== wav.channels[0][i] || decoded[2 * i + 1] !== wav.channels[1][i]) differentSamples++;
    assert.equal(differentSamples, 0, "ffmpeg gives the same samples");
    console.log(`ffmpeg: reads ${probe}, ${decoded.length / 2} frames, ${differentSamples} different samples`);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const rooms = JSON.parse(readFileSync(join(root, "rooms/index.json"), "utf8"));
const TAP_CALL_COUNTER_MODULE = `
  const tapProcessCalls = { count: 0 };
  const registerWithoutCounter = registerProcessor;
  globalThis.registerProcessor = (name, processorClass) => {
    if (name === "tap") {
      const processWithoutCounter = processorClass.prototype.process;
      processorClass.prototype.process = function (...parameters) { tapProcessCalls.count++; return processWithoutCounter.apply(this, parameters); };
    }
    registerWithoutCounter(name, processorClass);
  };
  registerWithoutCounter("tap-call-counter", class extends AudioWorkletProcessor {
    constructor() { super(); this.port.onmessage = () => this.port.postMessage(tapProcessCalls.count); }
    process() { return false; }
  });`;

await withPage("tests/blank.html", async page => {
  const measured = await page.js(`(async () => {
    const { encodeWav, startTap } = await import("/wav.js");
    const audioContext = new AudioContext();
    await audioContext.resume();
    await audioContext.audioWorklet.addModule(URL.createObjectURL(new Blob([${JSON.stringify(TAP_CALL_COUNTER_MODULE)}], { type: "text/javascript" })));
    await audioContext.audioWorklet.addModule("/wav.js");
    const counterNode = new AudioWorkletNode(audioContext, "tap-call-counter", { numberOfInputs: 0 });
    const tapProcessCallCount = () => new Promise(resolve => { counterNode.port.onmessage = ({ data }) => resolve(data); counterNode.port.postMessage("count"); });
    const sampleRate = audioContext.sampleRate, sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
    const createTapNode = channelCount => new AudioWorkletNode(audioContext, "tap", { numberOfOutputs: 0, channelCount, channelCountMode: "explicit" });

    const rampValue = (index, length) => (index + 1) / length;
    const STEREO_FRAMES = 6 * sampleRate, MONO_FRAMES = sampleRate;
    const stereoBuffer = audioContext.createBuffer(2, STEREO_FRAMES, sampleRate), monoBuffer = audioContext.createBuffer(1, MONO_FRAMES, sampleRate);
    for (let i = 0; i < STEREO_FRAMES; i++) { stereoBuffer.getChannelData(0)[i] = rampValue(i, STEREO_FRAMES); stereoBuffer.getChannelData(1)[i] = -rampValue(i, STEREO_FRAMES); }
    for (let i = 0; i < MONO_FRAMES; i++) monoBuffer.getChannelData(0)[i] = rampValue(i, MONO_FRAMES);
    const stereoSource = new AudioBufferSourceNode(audioContext, { buffer: stereoBuffer }), monoSource = new AudioBufferSourceNode(audioContext, { buffer: monoBuffer });
    const stereoTap = createTapNode(2), monoTap = createTapNode(1), tapWithoutSource = createTapNode(1);
    stereoSource.connect(stereoTap);
    monoSource.connect(monoTap);

    const countWrongSamples = (take, signalFirstFrame, signalLength, channelSigns) => {
      let wrongSamples = 0;
      for (let offset = 0; offset < take.channels[0].length; offset++) {
        const signalIndex = take.firstSampleFrame + offset - signalFirstFrame, expected = signalIndex >= 0 && signalIndex < signalLength ? rampValue(signalIndex, signalLength) : 0;
        channelSigns.forEach((sign, channel) => { if (take.channels[channel][offset] !== Math.fround(sign * expected)) wrongSamples++; });
      }
      return wrongSamples;
    };

    const batches = [];
    const logBatch = event => batches.push({ firstSampleFrame: event.data.firstSampleFrame, length: event.data.channels[0].length, isLast: event.data.isLast });
    stereoTap.port.addEventListener("message", logBatch);
    await sleep(300);
    const currentFrameOfContext = () => Math.round(audioContext.currentTime * sampleRate);
    const startFrame = currentFrameOfContext();
    const recordings = [stereoTap, monoTap, tapWithoutSource].map(startTap);
    const signalFirstFrame = Math.ceil((audioContext.currentTime + 0.5) * sampleRate);
    stereoSource.start(signalFirstFrame / sampleRate);
    monoSource.start(signalFirstFrame / sampleRate);
    await new Promise(resolve => stereoSource.onended = resolve);
    await sleep(500);
    const stopFrame = currentFrameOfContext();
    const takes = await Promise.all(recordings.map(recording => recording.stop()));
    const endFrame = currentFrameOfContext();
    stereoTap.port.removeEventListener("message", logBatch);

    stereoSource.disconnect();
    monoSource.disconnect();
    await sleep(200);
    const callsBeforeSecond = await tapProcessCallCount();
    await sleep(1000);
    const tapCallsInOneSecondAfterStop = await tapProcessCallCount() - callsBeforeSecond;

    const decoded = await audioContext.decodeAudioData(encodeWav(takes[0].channels, sampleRate));
    let wavError = 0;
    for (let channel = 0; channel < 2; channel++) {
      const decodedChannel = decoded.getChannelData(channel), recordedChannel = takes[0].channels[channel];
      for (let i = 0; i < recordedChannel.length; i++) wavError = Math.max(wavError, Math.abs(decodedChannel[i] - recordedChannel[i]));
    }

    const decodedRooms = [];
    for (const file of ${JSON.stringify(rooms.map(room => room.file))}) {
      const decodedRoom = await audioContext.decodeAudioData(await (await fetch("/rooms/" + file)).arrayBuffer());
      decodedRooms.push({ seconds: decodedRoom.duration, channels: decodedRoom.numberOfChannels });
    }

    let gaps = 0;
    for (let i = 1; i < batches.length; i++) if (batches[i].firstSampleFrame !== batches[i - 1].firstSampleFrame + batches[i - 1].length) gaps++;
    return {
      sampleRate, signalFirstFrame, startFrame, stopFrame, endFrame, stereoFrames: STEREO_FRAMES, monoFrames: MONO_FRAMES, wavError, rooms: decodedRooms, gaps,
      batchSizes: [...new Set(batches.slice(0, -1).map(batch => batch.length))], batchCount: batches.length,
      lastFlags: batches.map(batch => batch.isLast ? 1 : 0).join(""),
      takes: takes.map(take => ({ firstSampleFrame: take.firstSampleFrame, channels: take.channels.length, length: take.channels[0].length })),
      wrongSampleCounts: [countWrongSamples(takes[0], signalFirstFrame, STEREO_FRAMES, [1, -1]), countWrongSamples(takes[1], signalFirstFrame, MONO_FRAMES, [1]), countWrongSamples(takes[2], signalFirstFrame, 0, [1])],
      tapCallsInOneSecondAfterStop, blocksInOneSecond: sampleRate / 128,
      wavFrames: decoded.length, state: audioContext.state,
    };
  })()`);
  assert.deepEqual(page.problems, [], "the page has no errors");

  const [stereo, mono, none] = measured.takes, formatSeconds = frames => (frames / measured.sampleRate).toFixed(3) + " s";
  console.log(`tap: sample rate ${measured.sampleRate}, the signal starts at frame ${measured.signalFirstFrame}`);
  [["stereo tap, 6 s signal", stereo], ["mono tap, 1 s signal", mono], ["mono tap, no source", none]].forEach(([name, take], i) => {
    console.log(`tap: ${name}: ${take.channels} channel(s), first frame ${take.firstSampleFrame}, ${take.length} frames (${formatSeconds(take.length)}), ${measured.wrongSampleCounts[i]} samples different from the expected signal`);
    assert.equal(measured.wrongSampleCounts[i], 0, `${name}: each sample is equal to the expected signal`);
    assert.equal(take.firstSampleFrame % 128, 0, `${name}: the first frame is the start of a block`);
    assert.equal(take.length % 128, 0, `${name}: the length is a whole number of blocks`);
    const clockToleranceFrames = measured.sampleRate / 10;
    assert(take.firstSampleFrame >= measured.startFrame && take.firstSampleFrame <= measured.startFrame + clockToleranceFrames, `${name}: the first frame ${take.firstSampleFrame} is at the start command (frame ${measured.startFrame})`);
    assert(take.firstSampleFrame + take.length >= measured.stopFrame && take.firstSampleFrame + take.length <= measured.endFrame + clockToleranceFrames, `${name}: the end frame ${take.firstSampleFrame + take.length} is at the stop command (frames ${measured.stopFrame} to ${measured.endFrame})`);
  });
  assert.deepEqual([stereo.channels, mono.channels, none.channels], [2, 1, 1], "channel counts");
  assert(stereo.firstSampleFrame < measured.signalFirstFrame && stereo.firstSampleFrame + stereo.length > measured.signalFirstFrame + measured.stereoFrames, "the stereo recording contains the full 6 s signal");
  assert(mono.firstSampleFrame < measured.signalFirstFrame && mono.firstSampleFrame + mono.length > measured.signalFirstFrame + measured.monoFrames, "the mono recording contains the full 1 s signal");
  console.log(`tap: ${measured.batchCount} batches for the stereo tap, batch size ${measured.batchSizes} frames, ${measured.gaps} gaps between batches, last flags ${measured.lastFlags}`);
  assert.equal(measured.gaps, 0, "each batch starts at the frame where the batch before it ends");
  assert.deepEqual(measured.batchSizes, [48000], "each batch before the last has 48000 frames");
  assert.match(measured.lastFlags, /^0+1$/, "only the last batch has the last flag");
  console.log(`tap: calls of "process" in the 1 s after the 3 recordings stop: ${measured.tapCallsInOneSecondAfterStop} (lower is better; ` +
    `a tap that stays alive costs ${measured.blocksInOneSecond} calls each second, so 3 such taps cost ${3 * measured.blocksInOneSecond})`);
  assert.equal(measured.tapCallsInOneSecondAfterStop, 0, "a tap that is done costs no call on the audio thread");
  console.log(`browser: decodes the WAV of the stereo recording, ${measured.wavFrames} frames, error ${(measured.wavError * 32768).toFixed(3)} steps of 16 bits (limit 1.51)`);
  assert.equal(measured.wavFrames, stereo.length, "the decoded WAV has the length of the recording");
  assert(measured.wavError <= 1.51 / 32768, "the decoded WAV is equal to the recording in 16 bits");

  measured.rooms.forEach((decodedRoom, i) => {
    assert(Math.abs(decodedRoom.seconds - rooms[i].seconds) < 0.001 && decodedRoom.channels >= 1, `the browser decodes ${rooms[i].file}`);
  });
  console.log(`browser: decodes ${measured.rooms.length} room files`);
});

function measureRoom(samples, sampleRate) {
  let peak = 0, peakAt = 0;
  samples.forEach((value, i) => { if (Math.abs(value) > peak) { peak = Math.abs(value); peakAt = i; } });
  const remainingEnergy = new Float64Array(samples.length + 1);
  for (let i = samples.length - 1; i >= 0; i--) remainingEnergy[i] = remainingEnergy[i + 1] + samples[i] * samples[i];
  const firstIndexBelowDb = db => remainingEnergy.findIndex(energy => 10 * Math.log10(energy / remainingEnergy[0]) <= db);
  return { peak, peakAt, rt60: 3 * (firstIndexBelowDb(-25) - firstIndexBelowDb(-5)) / sampleRate };
}

assert.equal(rooms.length, 3, "three rooms");
const decayTimes = [];
for (const room of rooms) {
  const bytes = readFileSync(join(root, "rooms", room.file)), { sampleRate, channels } = parseWav(bytes);
  const frameCount = channels[0].length, formatMilliseconds = frame => (frame / sampleRate * 1000).toFixed(2) + " ms";
  const measurements = channels.map(channel => measureRoom(channel, sampleRate)), peak = Math.max(...measurements.map(measurement => measurement.peak));
  const loudestChannel = measurements.reduce((loudest, measurement) => measurement.peak > loudest.peak ? measurement : loudest);
  const directSoundFrame = Math.min(...channels.map(channel => channel.findIndex(value => Math.abs(value) > peak / 2)));
  const lastMillisecondPeak = Math.max(...channels.map(channel => Math.max(...channel.subarray(frameCount - 48).map(Math.abs))));
  const rt60 = measurements.reduce((total, measurement) => total + measurement.rt60, 0) / measurements.length;
  decayTimes.push(rt60);
  console.log(`room "${room.name}" (${room.file}): ${bytes.length} bytes, ${channels.length} channels, ${sampleRate} Hz, length ${(frameCount / sampleRate).toFixed(3)} s, ` +
    `direct sound at ${formatMilliseconds(directSoundFrame)}, peak ${peak.toFixed(3)} at ${formatMilliseconds(loudestChannel.peakAt)}, RT60 estimate ${rt60.toFixed(2)} s, level of the last 1 ms ${(20 * Math.log10(lastMillisecondPeak / peak + 1e-9)).toFixed(0)} dB`);
  assert.equal(sampleRate, 48000, "48 kHz");
  assert(channels.length === 1 || channels.length === 2, "mono or stereo");
  assert(bytes.length < 600000, "smaller than 600 KB");
  assert(frameCount / sampleRate <= 3, "3 s maximum");
  assert(Math.abs(frameCount / sampleRate - room.seconds) < 0.001, "index.json has the correct length");
  assert(directSoundFrame / sampleRate <= 0.005, "the direct sound is in the first 5 ms");
  assert(lastMillisecondPeak / peak < 0.001, "the fade ends 60 dB or more below the peak");
  for (const field of ["name", "file", "seconds", "source", "license"]) assert(room[field], `index.json has "${field}"`);
}
assert(decayTimes[1] > 2 * decayTimes[0] && decayTimes[2] > 2 * decayTimes[1], `each room has more than 2 times the decay time of the room before it: ${decayTimes.map(decayTime => decayTime.toFixed(2))}`);

console.log("ok");
