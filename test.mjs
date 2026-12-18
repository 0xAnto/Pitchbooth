import assert from "node:assert/strict";
import { detectPitch, pitchMarks, Psola, ScheduledPlayback, snapToScale, detectKey, stepAlongScale, SCALES } from "./dsp.js";
import { Gate, DeEsser } from "./fx.js";

const SAMPLE_RATE = 48000;
const centsBetween = (frequencyHz, referenceHz) => 1200 * Math.log2(frequencyHz / referenceHz);

const TONE_SILENCE_BEFORE_SECONDS = 0.3, TONE_END_SECONDS = 1.8, TONE_TOTAL_SECONDS = 2.1, TONE_HARMONIC_COUNT = 10;

function voiceLikeTone(frequencyHz) {
  const samples = new Float32Array(SAMPLE_RATE * TONE_TOTAL_SECONDS);
  for (let i = SAMPLE_RATE * TONE_SILENCE_BEFORE_SECONDS; i < SAMPLE_RATE * TONE_END_SECONDS; i++) {
    for (let harmonic = 1; harmonic <= TONE_HARMONIC_COUNT; harmonic++) {
      samples[i] += 0.3 / harmonic * Math.sin(2 * Math.PI * frequencyHz * harmonic * i / SAMPLE_RATE + harmonic);
    }
  }
  return samples;
}

function medianPitch(samples) {
  const voicedPitchHz = [...detectPitch(samples, SAMPLE_RATE).pitchHz].filter(frameHz => frameHz > 0).sort((first, second) => first - second);
  assert(voicedPitchHz.length > 100, "the detector finds the voiced part");
  return voicedPitchHz[voicedPitchHz.length >> 1];
}

function renderTake(samples, settings) {
  const { pitchHz, hop } = detectPitch(samples, SAMPLE_RATE);
  const engine = new Psola({ monoSamples: samples, sampleRate: SAMPLE_RATE, pitchHz, hop, markPositions: pitchMarks(samples, SAMPLE_RATE, pitchHz, hop) });
  Object.assign(engine.settings, settings);
  const output = new Float32Array(samples.length);
  for (let blockStart = 0; blockStart + 128 <= output.length; blockStart += 128) engine.render(output.subarray(blockStart, blockStart + 128));
  return output;
}

const allPitchClasses = new Array(12).fill(true);
const SHARP_OF_A4_HZ = 452, LOW_MALE_NOTE_HZ = 131, HIGH_FEMALE_NOTE_HZ = 700;
for (const frequencyHz of [SHARP_OF_A4_HZ, LOW_MALE_NOTE_HZ, HIGH_FEMALE_NOTE_HZ]) {
  const samples = voiceLikeTone(frequencyHz);
  assert(Math.abs(centsBetween(medianPitch(samples), frequencyHz)) < 5, `detects ${frequencyHz} Hz`);

  const targetHz = 440 * 2 ** ((snapToScale(69 + 12 * Math.log2(frequencyHz / 440), allPitchClasses) - 69) / 12);
  const tunedHz = medianPitch(renderTake(samples, { permittedPitchClasses: allPitchClasses, correctionStrength: 1, retuneSeconds: 0, handShiftSemitones: 0 }));
  assert(Math.abs(centsBetween(tunedHz, targetHz)) < 5, `corrects ${frequencyHz} Hz to ${targetHz.toFixed(1)} Hz, result ${tunedHz.toFixed(1)} Hz`);

  const shiftedUpHz = medianPitch(renderTake(samples, { permittedPitchClasses: allPitchClasses, correctionStrength: 0, retuneSeconds: 0, handShiftSemitones: 5 }));
  assert(Math.abs(centsBetween(shiftedUpHz, frequencyHz) - 500) < 5, `the hand moves ${frequencyHz} Hz up 5 semitones, result ${shiftedUpHz.toFixed(1)} Hz`);

  const unshifted = renderTake(samples, { permittedPitchClasses: allPitchClasses, correctionStrength: 0, retuneSeconds: 0, handShiftSemitones: 0 });
  let largestDifference = 0;
  for (let i = 0; i < samples.length - 4096; i++) largestDifference = Math.max(largestDifference, Math.abs(unshifted[i] - samples[i]));
  assert(largestDifference < 1e-4, `no shift gives the input back for ${frequencyHz} Hz, difference ${largestDifference}`);
}

const cMajorPitchClasses = new Array(12).fill(false);
SCALES.Major.forEach(interval => cMajorPitchClasses[interval] = true);
assert.equal(snapToScale(61.4, cMajorPitchClasses), 62, "C sharp goes to D in C major");
assert.equal(snapToScale(61.4, allPitchClasses), 61);
assert.equal(detectKey([196, 220, 247, 262, 294, 330, 370]), 7, "the notes of G major give the key G");

const toDecibels = value => 20 * Math.log10(value);
const samplesBetween = (samples, startSeconds, endSeconds) => samples.subarray(Math.round(startSeconds * SAMPLE_RATE), Math.round(endSeconds * SAMPLE_RATE));
const rms = samples => Math.sqrt(samples.reduce((sumOfSquares, value) => sumOfSquares + value * value, 0) / samples.length);
const peakOf = samples => samples.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
const largestJump = samples => samples.reduce((largest, value, i) => i ? Math.max(largest, Math.abs(value - samples[i - 1])) : 0, 0);
const subtract = (minuend, subtrahend) => minuend.map((value, i) => value - subtrahend[i]);

function amplitudeAt(samples, frequencyHz) {
  const coefficient = 2 * Math.cos(2 * Math.PI * frequencyHz / SAMPLE_RATE);
  let previous = 0, beforePrevious = 0, windowSum = 0;
  for (let i = 0; i < samples.length; i++) {
    const hannWeight = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / samples.length);
    [previous, beforePrevious] = [hannWeight * samples[i] + coefficient * previous - beforePrevious, previous];
    windowSum += hannWeight;
  }
  return 2 * Math.sqrt(previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious) / windowSum;
}
let noiseSeed = 1;
const nextNoiseValue = () => (noiseSeed = (noiseSeed * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1;
const whiteNoise = (seconds, levelDb) => Float32Array.from({ length: seconds * SAMPLE_RATE }, () => nextNoiseValue() * Math.sqrt(3) * 10 ** (levelDb / 20));
const sine = (frequencyHz, amplitude, seconds) => Float32Array.from({ length: seconds * SAMPLE_RATE }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequencyHz * i / SAMPLE_RATE));

const analyseTake = samples => {
  const { pitchHz, hop } = detectPitch(samples, SAMPLE_RATE);
  return { monoSamples: samples, sampleRate: SAMPLE_RATE, pitchHz, hop, markPositions: pitchMarks(samples, SAMPLE_RATE, pitchHz, hop) };
};
function playTake(take, settings, changeAtSample, changeSettings, startSample = 0) {
  const engine = new Psola(take);
  Object.assign(engine.settings, { permittedPitchClasses: cMajorPitchClasses, correctionStrength: 1, retuneSeconds: 0, handShiftSemitones: 0 }, settings);
  engine.seek(startSample);
  const output = new Float32Array(take.monoSamples.length);
  for (let blockStart = startSample; blockStart + 128 <= output.length; blockStart += 128) {
    if (blockStart === changeAtSample) changeSettings(engine);
    engine.render(output.subarray(blockStart, blockStart + 128));
  }
  return output;
}
const noteToHz = note => 440 * 2 ** ((note - 69) / 12);
const A4 = 69, C5 = 72, F4 = 65;

assert.equal(stepAlongScale(A4, 2, cMajorPitchClasses), C5, "A, 2 steps up in C major, gives C");
assert.equal(stepAlongScale(A4, -2, cMajorPitchClasses), F4, "A, 2 steps down in C major, gives F");
assert.equal(stepAlongScale(A4, 3, allPitchClasses), C5, "with the chromatic mask, a step is a semitone");
assert.equal(stepAlongScale(A4, 0, cMajorPitchClasses), A4);
assert.equal(stepAlongScale(A4, 5, new Array(12).fill(false)), A4 + 24, "an empty mask does not make an endless loop");

const a4Take = analyseTake(voiceLikeTone(440)), leadOnly = playTake(a4Take, {});
{
  const withHarmony = playTake(a4Take, { harmonySteps: [2] }), harmonyAlone = subtract(withHarmony, leadOnly);
  const atA4 = amplitudeAt(samplesBetween(withHarmony, 0.6, 1.5), noteToHz(A4)), atC5 = amplitudeAt(samplesBetween(withHarmony, 0.6, 1.5), noteToHz(C5));
  const leadAtC5 = amplitudeAt(samplesBetween(leadOnly, 0.6, 1.5), noteToHz(C5));
  console.log(`harmony [2] on A4 in C major: amplitude at A4 ${atA4.toFixed(3)}, at C5 ${atC5.toFixed(3)} (without harmony ${leadAtC5.toFixed(4)})`);
  assert(Math.abs(atA4 - 0.3) < 0.01 && atC5 > 0.1 && leadAtC5 < 0.003, "the output contains A4 and C5");
  for (const [steps, note, harmonyGain] of [[2, C5, 0.5], [2, C5, 0.25], [-2, F4, 0.5], [7, A4 + 12, 0.5], [-7, A4 - 12, 0.5]]) {
    const voice = steps === 2 && harmonyGain === 0.5 ? harmonyAlone : subtract(playTake(a4Take, { harmonySteps: [steps], harmonyGain }), leadOnly);
    const pitchHz = medianPitch(voice), levelRelativeToLeadDb = toDecibels(rms(samplesBetween(voice, 0.6, 1.5)) / rms(samplesBetween(leadOnly, 0.6, 1.5)));
    console.log(`harmony [${steps}], harmonyGain ${harmonyGain}: pitch ${pitchHz.toFixed(1)} Hz (target ${noteToHz(note).toFixed(1)}), level ${levelRelativeToLeadDb.toFixed(2)} dB relative to the lead voice (target ${toDecibels(harmonyGain).toFixed(2)})`);
    assert(Math.abs(centsBetween(pitchHz, noteToHz(note))) < 5, `the harmony voice with ${steps} steps is on its note`);
    assert(Math.abs(levelRelativeToLeadDb - toDecibels(harmonyGain)) < 1, `the level of the harmony voice with ${steps} steps agrees with harmonyGain`);
  }
  assert.deepEqual(playTake(a4Take, { harmonySteps: [2], harmonyGain: 0 }), leadOnly, "harmonyGain 0 gives the lead voice only");
  assert(playTake(a4Take, { harmonySteps: [1, 2, 3, 4, 5, 6] }).every(Number.isFinite), "more voices than the maximum do not cause a failure");
}
{
  const sharpTake = analyseTake(voiceLikeTone(452)), halfStrengthSettings = { permittedPitchClasses: allPitchClasses, correctionStrength: 0.5 };
  const halfStrengthLead = playTake(sharpTake, halfStrengthSettings);
  const leadPitchHz = medianPitch(halfStrengthLead);
  const harmonyPitchHz = medianPitch(subtract(playTake(sharpTake, { ...halfStrengthSettings, harmonySteps: [3] }), halfStrengthLead));
  console.log(`452 Hz, chromatic, strength 0.5, harmony [3]: lead ${centsBetween(leadPitchHz, 440).toFixed(1)} cents from A4, harmony ${centsBetween(harmonyPitchHz, noteToHz(C5)).toFixed(1)} cents from C5`);
  assert(Math.abs(centsBetween(leadPitchHz, 440) - 23) < 5 && Math.abs(centsBetween(harmonyPitchHz, noteToHz(C5))) < 5, "the harmony voice is fully in the scale when the strength is less than 1");

  const handMovedLead = playTake(a4Take, { handShiftSemitones: 2 });
  const d5PitchHz = medianPitch(subtract(playTake(a4Take, { handShiftSemitones: 2, harmonySteps: [2] }), handMovedLead));
  console.log(`hand +2, harmony [2]: lead ${medianPitch(handMovedLead).toFixed(1)} Hz, harmony ${d5PitchHz.toFixed(1)} Hz (target ${noteToHz(74).toFixed(1)})`);
  assert(Math.abs(centsBetween(d5PitchHz, noteToHz(74))) < 5, "the harmony voice follows the hand");
}
{
  const samples = voiceLikeTone(440);
  for (let i = 0; i < samples.length; i++) if (i < SAMPLE_RATE * 0.3 || i >= SAMPLE_RATE * 1.8) samples[i] = 0.1 * nextNoiseValue();
  const take = analyseTake(samples), leadAlone = playTake(take, {}), harmonyAlone = subtract(playTake(take, { harmonySteps: [2, -2] }), leadAlone);
  const peakInNoise = Math.max(peakOf(samplesBetween(harmonyAlone, 0, 0.28)), peakOf(samplesBetween(harmonyAlone, 1.82, 2.1))), peakInTone = peakOf(samplesBetween(harmonyAlone, 0.4, 1.7));
  console.log(`harmony in noise: peak of the harmony voices ${peakInNoise} in the noise, ${peakInTone.toFixed(3)} in the tone`);
  assert(peakInNoise === 0 && peakInTone > 0.1, "the harmony voices are silent in an unvoiced part");
}
{
  const changeAtSample = 375 * 128;
  const largestSteadyJump = voice => Math.max(largestJump(samplesBetween(voice, 0.6, 0.9)), largestJump(samplesBetween(voice, 1.2, 1.5)));
  const hardStopped = subtract(playTake(a4Take, { harmonySteps: [2] }), leadOnly);
  let loudestSampleAfterChange = changeAtSample;
  for (let i = changeAtSample; i < changeAtSample + 200; i++) if (Math.abs(hardStopped[i]) > Math.abs(hardStopped[loudestSampleAfterChange])) loudestSampleAfterChange = i;
  hardStopped.fill(0, loudestSampleAfterChange);
  const hardStopClickMeasure = largestJump(hardStopped) / largestSteadyJump(subtract(playTake(a4Take, { harmonySteps: [2] }), leadOnly));
  for (const [name, settings, changeSettings] of [
    ["[2] to []", { harmonySteps: [2] }, engine => engine.settings.harmonySteps = []],
    ["[] to [2]", {}, engine => engine.settings.harmonySteps = [2]],
    ["[2] to [4]", { harmonySteps: [2] }, engine => engine.settings.harmonySteps = [4]],
    ["[2] to [-3]", { harmonySteps: [2] }, engine => engine.settings.harmonySteps = [-3]],
    ["harmonyGain 0.5 to 1", { harmonySteps: [2] }, engine => engine.settings.harmonyGain = 1],
    ["harmonyGain 0.5 to 0", { harmonySteps: [2] }, engine => engine.settings.harmonyGain = 0],
  ]) for (const retuneSeconds of [0, 0.04]) {
    const harmonyAlone = subtract(playTake(a4Take, { ...settings, retuneSeconds }, changeAtSample, changeSettings), playTake(a4Take, { retuneSeconds }));
    const clickMeasure = largestJump(samplesBetween(harmonyAlone, 0.9, 1.2)) / largestSteadyJump(harmonyAlone);
    console.log(`click measure, ${name}, retune ${retuneSeconds * 1000} ms: ${clickMeasure.toFixed(3)} (control, a hard stop: ${hardStopClickMeasure.toFixed(1)})`);
    assert(clickMeasure < 1.1 && hardStopClickMeasure > 2, `no click: ${name}`);
  }
  const FADE_SAMPLES = 480;
  const softTake = analyseTake(voiceLikeTone(440).map((value, i) => value * Math.max(0, Math.min(1, (i - SAMPLE_RATE * 0.3) / FADE_SAMPLES, (SAMPLE_RATE * 1.8 - i) / FADE_SAMPLES))));
  const softHarmonyAlone = subtract(playTake(softTake, { harmonySteps: [2] }), playTake(softTake, {}));
  const startClickMeasure = largestJump(samplesBetween(softHarmonyAlone, 0, 0.6)) / largestSteadyJump(softHarmonyAlone);
  const endClickMeasure = largestJump(samplesBetween(softHarmonyAlone, 1.5, 2.1)) / largestSteadyJump(softHarmonyAlone);
  console.log(`click measure, borders of a voiced part: start ${startClickMeasure.toFixed(3)}, end ${endClickMeasure.toFixed(3)}`);
  assert(startClickMeasure < 1.1 && endClickMeasure < 1.1, "no click at the borders of a voiced part");
}
{
  const changeAtSample = 300 * 128, secondsToReach63PercentOfMove = retuneSeconds => {
    const { pitchHz, hop } = detectPitch(subtract(playTake(a4Take, { harmonySteps: [2], retuneSeconds }, changeAtSample, engine => engine.settings.harmonySteps = [4]), playTake(a4Take, { retuneSeconds })), SAMPLE_RATE);
    return (pitchHz.findIndex((frameHz, frame) => frame * hop > changeAtSample && frameHz > noteToHz(C5 + 0.632 * 4)) * hop - changeAtSample) / SAMPLE_RATE;
  };
  const shortRetuneSeconds = secondsToReach63PercentOfMove(0.1), longRetuneSeconds = secondsToReach63PercentOfMove(0.2);
  console.log(`retune time of the harmony voice: 63 % of the move after ${(shortRetuneSeconds * 1000).toFixed(0)} ms (retune 100 ms) and ${(longRetuneSeconds * 1000).toFixed(0)} ms (retune 200 ms)`);
  assert(Math.abs(longRetuneSeconds - shortRetuneSeconds - 0.1) < 0.02 && shortRetuneSeconds > 0.1 && shortRetuneSeconds < 0.15, "the harmony voice has the retune time of the lead voice");

  const seekSample = 375 * 128;
  const output = playTake(a4Take, { harmonySteps: [2, -2] }, 0, null, seekSample);
  const harmonyAfterSeek = samplesBetween(subtract(output, playTake(a4Take, {}, 0, null, seekSample)), 1.1, 1.6);
  console.log(`after a seek: amplitude of the harmony voices at C5 ${amplitudeAt(harmonyAfterSeek, noteToHz(C5)).toFixed(3)}, at F4 ${amplitudeAt(harmonyAfterSeek, noteToHz(F4)).toFixed(3)}, output before the position ${peakOf(output.subarray(0, seekSample))}`);
  assert(amplitudeAt(harmonyAfterSeek, noteToHz(C5)) > 0.1 && amplitudeAt(harmonyAfterSeek, noteToHz(F4)) > 0.07 && peakOf(output.subarray(0, seekSample)) === 0, "seek moves all voices");

  const HAND_SHIFT_SEMITONES = 5, RETUNE_SECONDS = 0.1, FIRST_PART_AFTER_SEEK_SECONDS = 0.05, D5 = A4 + HAND_SHIFT_SEMITONES;
  const shiftedAfterSeek = detectPitch(playTake(a4Take, { handShiftSemitones: HAND_SHIFT_SEMITONES, retuneSeconds: RETUNE_SECONDS }, 0, null, seekSample), SAMPLE_RATE);
  const centsInFirstPart = [];
  for (let frame = 0; frame < shiftedAfterSeek.pitchHz.length; frame++) {
    const samplesAfterSeek = frame * shiftedAfterSeek.hop - seekSample;
    if (samplesAfterSeek > 0 && samplesAfterSeek <= FIRST_PART_AFTER_SEEK_SECONDS * SAMPLE_RATE) centsInFirstPart.push(centsBetween(shiftedAfterSeek.pitchHz[frame], noteToHz(D5)));
  }
  console.log(`lead voice after a seek, hand +${HAND_SHIFT_SEMITONES}, retune ${RETUNE_SECONDS * 1000} ms: pitch of the frames in the first ${FIRST_PART_AFTER_SEEK_SECONDS * 1000} ms, in cents from the target D5 ` +
    `${centsInFirstPart.map(cents => cents.toFixed(1)).join(", ")} (nearer to 0 is better; a glide from no shift starts near -500)`);
  assert(centsInFirstPart.length >= 4 && centsInFirstPart.every(cents => Math.abs(cents) < 10), "after a seek, the lead voice starts on its target");
}

const GATE_THRESHOLD_DB = -50;
function runGate(samples, tweakGate) {
  const gate = new Gate(SAMPLE_RATE), output = new Float32Array(samples.length), gainOfSample = new Float32Array(samples.length);
  tweakGate?.(gate);
  for (let i = 0; i < samples.length; i++) {
    gate.process(samples.subarray(i, i + 1), output.subarray(i, i + 1), GATE_THRESHOLD_DB);
    gainOfSample[i] = gate.gain;
  }
  return { output, gainOfSample };
}
const countEvents = (gainOfSample, isEvent) => gainOfSample.reduce((count, gain, i) => count + (i > 0 && isEvent(gain, gainOfSample[i - 1])), 0);
const isOpening = (gain, previousGain) => previousGain === 0 && gain > 0, isReleasing = (gain, previousGain) => previousGain === 1 && gain < 1;
{
  const quietNoise = whiteNoise(1, -53), { output: gatedNoise } = runGate(quietNoise);
  console.log(`gate, noise at ${toDecibels(rms(quietNoise)).toFixed(1)} dB (3 dB below the threshold): output peak ${peakOf(gatedNoise)}`);
  assert(rms(gatedNoise) < rms(quietNoise) * 10 ** (-30 / 20), "noise below the threshold falls by 30 dB or more");

  const wordLikeSamples = whiteNoise(1.3, -60);
  for (let i = SAMPLE_RATE * 0.3; i < SAMPLE_RATE * 0.8; i++) wordLikeSamples[i] += 0.1 * Math.SQRT2 * Math.cos(2 * Math.PI * 150 * (i - SAMPLE_RATE * 0.3) / SAMPLE_RATE);
  const { output: gatedWord, gainOfSample } = runGate(wordLikeSamples);
  const firstTenMsDb = toDecibels(rms(samplesBetween(gatedWord, 0.3, 0.31)) / rms(samplesBetween(wordLikeSamples, 0.3, 0.31)));
  const afterFirstTenMsDb = toDecibels(rms(samplesBetween(gatedWord, 0.31, 0.8)) / rms(samplesBetween(wordLikeSamples, 0.31, 0.8)));
  const secondsUntilClosed = gainOfSample.findIndex((gain, i) => i > SAMPLE_RATE * 0.8 && gain === 0) / SAMPLE_RATE - 0.8;
  console.log(`gate, tone above the threshold: first 10 ms ${firstTenMsDb.toFixed(2)} dB, after the first 10 ms ${afterFirstTenMsDb.toFixed(3)} dB, opens ${countEvents(gainOfSample, isOpening)} time, ` +
    `output before the tone ${peakOf(samplesBetween(gatedWord, 0, 0.3))}, fully closed ${(secondsUntilClosed * 1000).toFixed(0)} ms after the tone`);
  assert(Math.abs(afterFirstTenMsDb) < 0.5, "a tone above the threshold passes after the attack");
  assert(firstTenMsDb > -1, "the gate loses less than 1 dB of the first 10 ms of a word");
  assert(countEvents(gainOfSample, isOpening) === 1 && peakOf(samplesBetween(gatedWord, 0, 0.3)) === 0 && secondsUntilClosed > 0.2 && secondsUntilClosed < 0.3, "the gate opens one time and closes after the hold and the release");
}
{
  const toneSamples = new Float32Array(SAMPLE_RATE), peakAmplitudeOfRmsDb = db => 10 ** (db / 20) * Math.SQRT2;
  for (let i = SAMPLE_RATE * 0.1; i < SAMPLE_RATE * 0.9; i++) toneSamples[i] = peakAmplitudeOfRmsDb(i < SAMPLE_RATE * 0.4 ? -47 : -56) * Math.sin(2 * Math.PI * 150 * (i - SAMPLE_RATE * 0.1) / SAMPLE_RATE);
  const measureClicks = output => [largestJump(samplesBetween(output, 0.1, 0.2)) / largestJump(samplesBetween(toneSamples, 0.15, 0.2)), largestJump(samplesBetween(output, 0.45, 0.9)) / largestJump(samplesBetween(toneSamples, 0.45, 0.9))];
  const [openingClicks, closingClicks] = measureClicks(runGate(toneSamples).output);
  const [hardOpeningClicks, hardClosingClicks] = measureClicks(runGate(toneSamples, gate => gate.attackStep = gate.releaseStep = 1).output);
  console.log(`gate click measure: ${openingClicks.toFixed(2)} when it opens, ${closingClicks.toFixed(3)} when it closes (control, a gate with no attack and no release: ${hardOpeningClicks.toFixed(1)} and ${hardClosingClicks.toFixed(1)})`);
  assert(openingClicks < 1.2 && closingClicks < 1.01 && hardOpeningClicks > 10 && hardClosingClicks > 10, "the gate does not click");

  const toneAtThreshold = sine(100, peakAmplitudeOfRmsDb(-50), 1);
  const releasesWithHold = countEvents(runGate(toneAtThreshold).gainOfSample, isReleasing);
  const releasesWithoutHold = countEvents(runGate(toneAtThreshold, gate => gate.holdSamples = 1).gainOfSample, isReleasing);
  console.log(`gate, 1 s of a tone at the threshold: the gain goes down from 1 on ${releasesWithHold} occasions (control, a gate with no hold: ${releasesWithoutHold})`);
  assert(releasesWithHold === 0 && releasesWithoutHold > 100, "the gate does not chatter");
}

function deEss(samples, amount) {
  const deEsser = new DeEsser(SAMPLE_RATE), output = new Float32Array(samples.length);
  for (let blockStart = 0; blockStart < samples.length; blockStart += 128) {
    deEsser.process(samples.subarray(blockStart, blockStart + 128), output.subarray(blockStart, blockStart + 128), amount);
  }
  return output;
}
{
  const burstAt = frequencyHz => {
    const samples = new Float32Array(SAMPLE_RATE * 0.4);
    samples.set(sine(frequencyHz, 0.15, 0.2), SAMPLE_RATE * 0.1);
    return samples;
  };
  for (const [frequencyHz, amount] of [[7000, 6], [7000, 12], [7000, 3], [9000, 6], [12000, 6]]) {
    const input = burstAt(frequencyHz), output = deEss(input, amount);
    const changeDb = toDecibels(rms(samplesBetween(output, 0.12, 0.3)) / rms(samplesBetween(input, 0.12, 0.3)));
    const firstTenMsDb = toDecibels(rms(samplesBetween(output, 0.1, 0.11)) / rms(samplesBetween(input, 0.1, 0.11)));
    console.log(`de-esser, ${frequencyHz} Hz burst, amount ${amount}: ${changeDb.toFixed(2)} dB (first 10 ms ${firstTenMsDb.toFixed(2)} dB)`);
    assert(changeDb < -0.8 * amount && changeDb > -amount, `a ${frequencyHz} Hz burst falls by 80 % to 100 % of the amount`);
  }
  const vowelLike = Float32Array.from({ length: SAMPLE_RATE * 0.4 }, (_, i) => {
    let value = 0;
    for (let harmonic = 1; harmonic <= 20; harmonic++) value += 0.3 / harmonic * Math.sin(2 * Math.PI * 220 * harmonic * i / SAMPLE_RATE + harmonic);
    return value;
  });
  const toneWithWeakHighComponent = subtract(sine(300, 0.3, 0.4), sine(7000, -0.01, 0.4));
  for (const [name, input] of [["300 Hz tone", sine(300, 0.3, 0.4)], ["vowel-like tone", vowelLike], ["300 Hz tone with a weak 7 kHz component", toneWithWeakHighComponent]]) {
    const output = deEss(input, 12);
    const changeDb = toDecibels(rms(samplesBetween(output, 0.1, 0.4)) / rms(samplesBetween(input, 0.1, 0.4)));
    const highComponentChangeDb = toDecibels(amplitudeAt(samplesBetween(output, 0.1, 0.4), 7000) / amplitudeAt(samplesBetween(input, 0.1, 0.4), 7000));
    console.log(`de-esser, ${name}, amount 12: ${changeDb.toFixed(4)} dB` + (input === toneWithWeakHighComponent ? `, the 7 kHz component ${highComponentChangeDb.toFixed(4)} dB` : ""));
    assert(Math.abs(changeDb) < 0.05 && (input !== toneWithWeakHighComponent || Math.abs(highComponentChangeDb) < 0.05), `the ${name} passes without change`);
  }
  const vowelWithBurst = subtract(vowelLike, burstAt(7000));
  assert.deepEqual(deEss(vowelWithBurst, 0), vowelWithBurst, "amount 0 gives the input back");
  console.log("de-esser, amount 0: the output is exactly the input");
}

console.log("ok");

const BLOCK_FRAMES = 128;
function renderScheduled(take, playback, firstBlockFrame, blockCount) {
  const engine = take ? new Psola(take) : null, output = new Float32Array(blockCount * BLOCK_FRAMES).fill(NaN);
  if (engine) Object.assign(engine.settings, { permittedPitchClasses: cMajorPitchClasses, correctionStrength: 1, retuneSeconds: 0, handShiftSemitones: 0 });
  let endBlock = -1;
  for (let block = 0; block < blockCount && endBlock < 0; block++) {
    if (playback.render(engine, firstBlockFrame + block * BLOCK_FRAMES, output.subarray(block * BLOCK_FRAMES, (block + 1) * BLOCK_FRAMES))) endBlock = block;
  }
  return { output, endBlock };
}
function renderDirect(take, fromSample, length) {
  const engine = new Psola(take), output = new Float32Array(Math.ceil(length / BLOCK_FRAMES) * BLOCK_FRAMES);
  Object.assign(engine.settings, { permittedPitchClasses: cMajorPitchClasses, correctionStrength: 1, retuneSeconds: 0, handShiftSemitones: 0 });
  engine.seek(fromSample);
  for (let blockStart = 0; blockStart < output.length; blockStart += BLOCK_FRAMES) engine.render(output.subarray(blockStart, blockStart + BLOCK_FRAMES));
  return output.subarray(0, length);
}
const largestDifference = (first, second) => first.reduce((largest, value, i) => Math.max(largest, Math.abs(value - second[i])), 0);
{
  const firstBlockFrame = 100 * BLOCK_FRAMES, startOffset = 3 * BLOCK_FRAMES + 37, startFrame = firstBlockFrame + startOffset, fromSample = 0.5 * SAMPLE_RATE;
  const soundingFrames = 0.4 * SAMPLE_RATE, endFrame = startFrame + soundingFrames;
  const { output, endBlock } = renderScheduled(a4Take, new ScheduledPlayback({ operation: 1, startFrame, fromSample, endFrame }), firstBlockFrame, 200);
  const beforeStart = output.subarray(0, startOffset), sounding = output.subarray(startOffset, startOffset + soundingFrames);
  const difference = largestDifference(sounding, renderDirect(a4Take, fromSample, soundingFrames));
  const expectedEndBlock = Math.ceil((endFrame - firstBlockFrame) / BLOCK_FRAMES) - 1;
  console.log(`scheduled start at frame ${startFrame} (${startFrame % BLOCK_FRAMES} frames after a block start): peak before the start frame ${peakOf(beforeStart)}, ` +
    `first sample ${sounding[0].toFixed(4)}, largest difference from a direct render from sample ${fromSample} ${difference}, end reported in block ${endBlock} (expected ${expectedEndBlock})`);
  assert(peakOf(beforeStart) === 0 && sounding[0] !== 0 && difference < 1e-6, "the voice starts exactly at the start frame, not at a block start");
  assert.equal(endBlock, expectedEndBlock, "the end is reported in the block that reaches the end frame");
}
{
  const firstBlockFrame = 100 * BLOCK_FRAMES, lateFrames = 300, fromSample = 0.5 * SAMPLE_RATE;
  const { output } = renderScheduled(a4Take, new ScheduledPlayback({ operation: 1, startFrame: firstBlockFrame - lateFrames, fromSample, endFrame: firstBlockFrame + SAMPLE_RATE }), firstBlockFrame, 100);
  const difference = largestDifference(output.subarray(0, 0.2 * SAMPLE_RATE), renderDirect(a4Take, fromSample + lateFrames, 0.2 * SAMPLE_RATE));
  console.log(`scheduled start that arrives ${lateFrames} frames late: largest difference from a direct render from sample ${fromSample + lateFrames} ${difference}`);
  assert(difference < 1e-6, "a late start message skips the late frames, so the voice stays on the context clock");
}
{
  const firstBlockFrame = 0, endFrame = 10 * BLOCK_FRAMES + 5;
  const { output, endBlock } = renderScheduled(null, new ScheduledPlayback({ operation: 1, startFrame: 64, fromSample: 0, endFrame }), firstBlockFrame, 20);
  const renderedPart = output.subarray(0, (endBlock + 1) * BLOCK_FRAMES);
  console.log(`scheduled playback with no take (backing track only): peak ${peakOf(renderedPart)}, end reported in block ${endBlock} (expected 10)`);
  assert(renderedPart.every(value => value === 0) && endBlock === 10, "with no take, the output is silence and the end is reported at the end frame");
}
console.log("ok: scheduled start");
