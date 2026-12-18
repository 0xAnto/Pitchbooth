import assert from "node:assert/strict";
import { KEY_NAMES } from "../chart.js";
import { newestPitchHz, readoutOf, clockText, liveViewOf, grownRange } from "../live.js";

const SAMPLE_RATE = 48000, ANALYSER_SAMPLES = 4096, HARMONIC_COUNT = 6, PITCH_TOLERANCE_CENTS = 10;
const centsBetween = (frequencyHz, referenceHz) => 1200 * Math.log2(frequencyHz / referenceHz);
const voiceLikeTone = frequencyHz => Float32Array.from({ length: ANALYSER_SAMPLES }, (_, i) =>
  Array.from({ length: HARMONIC_COUNT }, (_, h) => 0.3 / (h + 1) * Math.sin(2 * Math.PI * frequencyHz * (h + 1) * i / SAMPLE_RATE + h)).reduce((sum, value) => sum + value, 0));

for (const frequencyHz of [131, 452, 700]) {
  const measuredHz = newestPitchHz(voiceLikeTone(frequencyHz), SAMPLE_RATE), cents = centsBetween(measuredHz, frequencyHz);
  console.log(`newest pitch of a tone at ${frequencyHz} Hz: ${measuredHz.toFixed(2)} Hz, error ${cents.toFixed(1)} cents (lower is better)`);
  assert(Math.abs(cents) < PITCH_TOLERANCE_CENTS, `${frequencyHz} Hz within ${PITCH_TOLERANCE_CENTS} cents`);
}
assert.equal(newestPitchHz(new Float32Array(ANALYSER_SAMPLES), SAMPLE_RATE), 0, "silence has no pitch");

const MAJOR_C = [true, false, true, false, true, true, false, true, false, true, false, true], CHROMATIC = new Array(12).fill(true);
const note = (name, octave) => 12 * (octave + 1) + KEY_NAMES.indexOf(name);
assert.deepEqual(readoutOf(NaN, MAJOR_C), { note: "–", tuning: "No note" });
assert.deepEqual(readoutOf(note("D", 4), MAJOR_C), { note: "D4", tuning: "in tune" });
assert.deepEqual(readoutOf(note("D", 4) + 0.1, MAJOR_C), { note: "D4", tuning: "in tune" }, "10 cents sharp is in tune");
assert.deepEqual(readoutOf(note("D", 4) + 0.3, MAJOR_C), { note: "D4", tuning: "30 cents sharp" });
assert.deepEqual(readoutOf(note("A", 3) - 0.25, MAJOR_C), { note: "A3", tuning: "25 cents flat" });
assert.equal(readoutOf(note("E♭", 4) + 0.02, MAJOR_C).note, "E4", "a note out of the scale snaps to the nearest permitted note");
assert.equal(readoutOf(note("E♭", 4), CHROMATIC).note, "E♭4");
assert.equal(readoutOf(note("C", 5), MAJOR_C).note, "C5");
console.log("readout: the note name with its octave, in tune within 10 cents, words for flat and sharp, and the text for no note");

assert.deepEqual([0, 5.9, 59.9, 60, 125].map(clockText), ["0:00", "0:05", "0:59", "1:00", "2:05"]);
assert.deepEqual(liveViewOf(0), { start: 0, end: 10 });
assert.deepEqual(liveViewOf(6), { start: 0, end: 10 });
assert.deepEqual(liveViewOf(14.5), { start: 8.5, end: 18.5 }, "the current time stays at 6 s of the 10 s, so that the readout does not cover the newest pitch");
assert.deepEqual(grownRange({ lowestNote: 57, highestNote: 72 }, 60), { lowestNote: 57, highestNote: 72 }, "a note inside the range does not change it");
assert.deepEqual(grownRange({ lowestNote: 57, highestNote: 72 }, 50), { lowestNote: 48, highestNote: 72 }, "a low note grows the range with the margin");
assert.deepEqual(grownRange({ lowestNote: 57, highestNote: 72 }, 80), { lowestNote: 57, highestNote: 82 }, "a high note grows the range with the margin");
console.log("live view: 10 s with the last 6 s of the recording, the range only grows, the clock reads m:ss");
console.log("ok");
