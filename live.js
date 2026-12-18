import { detectPitch, snapToScale } from "./dsp.js";
import { KEY_NAMES, CHART_MARGIN_NOTES } from "./chart.js";

export const LIVE_FRAME_SECONDS = 0.02;
const LIVE_VISIBLE_SECONDS = 10, LIVE_PAST_SECONDS = 6, IN_TUNE_CENTS = 10, CENTS_PER_NOTE = 100;
const PITCH_CLASS_COUNT = 12, FIRST_OCTAVE_NUMBER_OFFSET = 1, SECONDS_PER_MINUTE = 60;
const NO_NOTE_NAME = "–", NO_NOTE_TEXT = "No note";

export function newestPitchHz(samples, sampleRate) {
  return detectPitch(samples, sampleRate).pitchHz.findLast(frameHz => frameHz > 0) ?? 0;
}

export function readoutOf(midiNote, permittedPitchClasses) {
  if (!(midiNote > 0)) return { note: NO_NOTE_NAME, tuning: NO_NOTE_TEXT };
  const targetNote = snapToScale(midiNote, permittedPitchClasses), cents = Math.round((midiNote - targetNote) * CENTS_PER_NOTE);
  return {
    note: KEY_NAMES[targetNote % PITCH_CLASS_COUNT] + (Math.floor(targetNote / PITCH_CLASS_COUNT) - FIRST_OCTAVE_NUMBER_OFFSET),
    tuning: Math.abs(cents) <= IN_TUNE_CENTS ? "in tune" : `${Math.abs(cents)} cents ${cents < 0 ? "flat" : "sharp"}`,
  };
}

export const clockText = seconds => `${Math.floor(seconds / SECONDS_PER_MINUTE)}:${String(Math.floor(seconds % SECONDS_PER_MINUTE)).padStart(2, "0")}`;

export function liveViewOf(seconds) {
  const start = Math.max(0, seconds - LIVE_PAST_SECONDS);
  return { start, end: start + LIVE_VISIBLE_SECONDS };
}

export const grownRange = ({ lowestNote, highestNote }, midiNote) => ({
  lowestNote: midiNote < lowestNote ? midiNote - CHART_MARGIN_NOTES : lowestNote,
  highestNote: midiNote > highestNote ? midiNote + CHART_MARGIN_NOTES : highestNote,
});

// This module is also the Worker of the live chart, so that the pitch detection does not run on the main thread.
if (typeof WorkerGlobalScope !== "undefined") onmessage = ({ data: { samples, sampleRate } }) => postMessage(newestPitchHz(samples, sampleRate));
