import assert from "node:assert/strict";
import { estimateGateThresholdDb, normalizedToPeak } from "../take.js";
import { Gate, GATE_THRESHOLD_MIN_DB } from "../fx.js";

const SAMPLE_RATE = 48000, BLOCK_FRAMES = 128;
const rmsDb = samples => 10 * Math.log10(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
const secondsToIndex = seconds => Math.round(seconds * SAMPLE_RATE);

let noiseSeed = 7;
const nextNoiseValue = () => (noiseSeed = Math.imul(noiseSeed, 1664525) + 1013904223 >>> 0) / 2 ** 31 - 1;
const whiteNoise = (seconds, levelDb) => Float32Array.from({ length: secondsToIndex(seconds) }, () => nextNoiseValue() * Math.sqrt(3) * 10 ** (levelDb / 20));

function addHarmonicTone(samples, startSeconds, endSeconds, levelDb) {
  const amplitude = 10 ** (levelDb / 20) * Math.SQRT2 / Math.sqrt(1 + 1 / 4 + 1 / 9);
  for (let i = secondsToIndex(startSeconds); i < secondsToIndex(endSeconds); i++) {
    for (let harmonic = 1; harmonic <= 3; harmonic++) samples[i] += amplitude / harmonic * Math.sin(2 * Math.PI * 220 * harmonic * i / SAMPLE_RATE);
  }
}

function gainsOfGate(samples, thresholdDb) {
  const gate = new Gate(SAMPLE_RATE), output = new Float32Array(samples.length), gains = new Float32Array(samples.length);
  for (let blockStart = 0; blockStart < samples.length; blockStart += BLOCK_FRAMES) {
    const blockEnd = Math.min(samples.length, blockStart + BLOCK_FRAMES);
    for (let i = blockStart; i < blockEnd; i++) { gate.process(samples.subarray(i, i + 1), output.subarray(i, i + 1), thresholdDb); gains[i] = gate.gain; }
  }
  return gains;
}

const fractionOf = (values, isCounted) => values.reduce((count, value) => count + (isCounted(value) ? 1 : 0), 0) / values.length;
const BURSTS = [[0.5, 1.5], [2, 3.2], [3.6, 4.6]], TAKE_SECONDS = 5;

function noiseFloorWithBursts(noiseDb, burstDb, leadingSilenceSeconds = 0) {
  const samples = whiteNoise(TAKE_SECONDS, noiseDb);
  BURSTS.forEach(([start, end]) => addHarmonicTone(samples, start, end, burstDb));
  samples.fill(0, 0, secondsToIndex(leadingSilenceSeconds));
  return normalizedToPeak(samples);
}

function measureGateOnBursts(name, samples, thresholdDb, quietPartsSeconds) {
  const gains = gainsOfGate(samples, thresholdDb);
  const burstGains = BURSTS.flatMap(([start, end]) => [...gains.subarray(secondsToIndex(start + 0.01), secondsToIndex(end))]);
  const pauseGains = quietPartsSeconds.flatMap(([start, end]) => [...gains.subarray(secondsToIndex(start), secondsToIndex(end))]);
  const burstsOpen = fractionOf(burstGains, gain => gain === 1), pausesClosed = fractionOf(pauseGains, gain => gain === 0);
  console.log(`${name}: gate open in ${(100 * burstsOpen).toFixed(1)} % of the tone bursts (higher is better), closed in ${(100 * pausesClosed).toFixed(1)} % of the pauses (higher is better)`);
  return { burstsOpen, pausesClosed };
}

const PAUSES_AWAY_FROM_THE_HOLD_AND_RELEASE = [[0.05, 0.45], [1.8, 1.95], [3.5, 3.55], [4.9, 5]];
{
  const samples = noiseFloorWithBursts(-60, -12);
  const noiseLevelDb = rmsDb(samples.subarray(0, secondsToIndex(0.45))), thresholdDb = estimateGateThresholdDb(samples, SAMPLE_RATE);
  console.log(`noise floor with tone bursts: noise ${noiseLevelDb.toFixed(1)} dB after the normalization, threshold ${thresholdDb.toFixed(1)} dB (target: noise + 10 dB = ${(noiseLevelDb + 10).toFixed(1)} dB)`);
  assert(Math.abs(thresholdDb - (noiseLevelDb + 10)) < 1.5, "the threshold is 10 dB above the noise floor");
  const { burstsOpen, pausesClosed } = measureGateOnBursts("noise floor with tone bursts", samples, thresholdDb, PAUSES_AWAY_FROM_THE_HOLD_AND_RELEASE);
  assert(burstsOpen === 1 && pausesClosed > 0.99, "the gate passes each burst and closes in the pauses");
}
{
  const samples = noiseFloorWithBursts(-60, -12, 0.4);
  const noiseLevelDb = rmsDb(samples.subarray(secondsToIndex(1.6), secondsToIndex(1.95))), thresholdDb = estimateGateThresholdDb(samples, SAMPLE_RATE);
  console.log(`the same take with 0.4 s of digital silence at the start: threshold ${thresholdDb.toFixed(1)} dB (target ${(noiseLevelDb + 10).toFixed(1)} dB)`);
  assert(Math.abs(thresholdDb - (noiseLevelDb + 10)) < 1.5, "digital silence does not pull the threshold down");
}
{
  const samples = whiteNoise(TAKE_SECONDS, -60);
  addHarmonicTone(samples, 0, TAKE_SECONDS, -12);
  for (let i = 0; i < samples.length; i++) samples[i] *= 1 + 0.4 * Math.sin(2 * Math.PI * 0.5 * i / SAMPLE_RATE);
  const normalized = normalizedToPeak(samples), thresholdDb = estimateGateThresholdDb(normalized, SAMPLE_RATE);
  const quietestToneDb = rmsDb(normalized.subarray(secondsToIndex(1.4), secondsToIndex(1.6)));
  const gains = gainsOfGate(normalized, thresholdDb), openAfterAttack = fractionOf(gains.subarray(secondsToIndex(0.01)), gain => gain === 1);
  console.log(`a take with no pauses: threshold ${thresholdDb.toFixed(1)} dB, quietest part of the tone ${quietestToneDb.toFixed(1)} dB, margin ${(quietestToneDb - thresholdDb).toFixed(1)} dB (higher is better), gate open in ${(100 * openAfterAttack).toFixed(1)} % of the take (higher is better)`);
  assert(quietestToneDb - thresholdDb > 10 && openAfterAttack === 1, "with no pauses, the threshold stays far below the voice and the gate never cuts it");
}
{
  const thresholdDb = estimateGateThresholdDb(new Float32Array(SAMPLE_RATE * 2), SAMPLE_RATE);
  console.log(`digital silence: threshold ${thresholdDb} dB (the lowest value of the gate parameter is ${GATE_THRESHOLD_MIN_DB} dB)`);
  assert.equal(thresholdDb, GATE_THRESHOLD_MIN_DB, "digital silence gives the lowest threshold");
}
{
  const samples = noiseFloorWithBursts(-28, -12), thresholdDb = estimateGateThresholdDb(samples, SAMPLE_RATE);
  const noiseLevelDb = rmsDb(samples.subarray(0, secondsToIndex(0.45)));
  const gains = gainsOfGate(samples, thresholdDb);
  const burstsOpen = fractionOf(BURSTS.flatMap(([start, end]) => [...gains.subarray(secondsToIndex(start + 0.01), secondsToIndex(end))]), gain => gain === 1);
  console.log(`a noisy take (16 dB between the noise and the bursts): noise ${noiseLevelDb.toFixed(1)} dB, threshold ${thresholdDb.toFixed(1)} dB, gate open in ${(100 * burstsOpen).toFixed(1)} % of the bursts (higher is better)`);
  assert(thresholdDb < noiseLevelDb + 10 && burstsOpen === 1, "when the noise is near the voice, the threshold stays 20 dB below the loud voice and the gate does not cut the voice");
}

console.log("ok");
