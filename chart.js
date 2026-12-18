import { hzToMidiNote, snapToScale } from "./dsp.js";
import { gridTimes, timeLabel } from "./chart-view.js";

export const KEY_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const PITCH_CLASS_COUNT = 12;
export const CHART_MARGIN_NOTES = 2;
const DEFAULT_CHART_LOWEST_NOTE = 57, DEFAULT_CHART_HIGHEST_NOTE = 72;
const LABEL_FONT_PIXELS = 11.5, DOT_PIXELS = 3, PLAYHEAD_PIXELS = 2, PLAYHEAD_HEAD_PIXELS = 6, TIME_LABEL_OFFSET_PIXELS = 4;

export function chartNotesOf(pitchHz) {
  const notes = Array.from(pitchHz, frameHz => frameHz > 0 ? hzToMidiNote(frameHz) : NaN);
  let lowestNote = Infinity, highestNote = -Infinity;
  for (const note of notes) if (note > 0) { lowestNote = Math.min(lowestNote, note); highestNote = Math.max(highestNote, note); }
  const hasSungNotes = highestNote > 0;
  return {
    notes, hasSungNotes,
    lowestNote: hasSungNotes ? lowestNote - CHART_MARGIN_NOTES : DEFAULT_CHART_LOWEST_NOTE,
    highestNote: hasSungNotes ? highestNote + CHART_MARGIN_NOTES : DEFAULT_CHART_HIGHEST_NOTE,
  };
}

export function drawChart(canvas, { chartNotes, view, frameSeconds, playheadSeconds, permittedPitchClasses, correctionStrength, handShiftSemitones, hideHeard }) {
  const context2d = canvas.getContext("2d"), pixelRatio = devicePixelRatio;
  const width = canvas.width = canvas.clientWidth * pixelRatio, height = canvas.height = canvas.clientHeight * pixelRatio;
  if (!chartNotes) return;
  const cssColor = (name, fallback = "") => getComputedStyle(canvas).getPropertyValue(name).trim() || fallback;
  const gridColor = cssColor("--grid", cssColor("--rule"));
  const inkColor = cssColor("--ink");
  const mutedColor = cssColor("--ink-muted", inkColor);
  const sungColor = cssColor("--sung");
  const panelColor = cssColor("--panel-raised", cssColor("--panel"));
  const { notes, lowestNote, highestNote } = chartNotes;
  const yOfNote = note => height - (note - lowestNote) / (highestNote - lowestNote) * height;
  const viewSeconds = view.end - view.start, xOfSeconds = seconds => (seconds - view.start) / viewSeconds * width;

  context2d.font = `500 ${LABEL_FONT_PIXELS * pixelRatio}px "Avenir Next", system-ui, sans-serif`;
  const { spacing, times } = gridTimes(view);
  for (const seconds of times) {
    const lineX = xOfSeconds(seconds);
    context2d.fillStyle = gridColor;
    context2d.fillRect(lineX, 0, pixelRatio, height);
    context2d.fillStyle = mutedColor;
    context2d.fillText(timeLabel(seconds, spacing), lineX + TIME_LABEL_OFFSET_PIXELS * pixelRatio, height - TIME_LABEL_OFFSET_PIXELS * pixelRatio);
  }
  for (let note = Math.ceil(lowestNote); note < highestNote; note++) {
    if (!permittedPitchClasses[note % PITCH_CLASS_COUNT]) continue;
    context2d.fillStyle = gridColor;
    context2d.fillRect(0, yOfNote(note), width, pixelRatio);
  }
  const dotWidth = Math.max(DOT_PIXELS * pixelRatio, frameSeconds / viewSeconds * width), dotHeight = DOT_PIXELS * pixelRatio;
  const firstFrame = Math.max(0, Math.floor(view.start / frameSeconds)), lastFrame = Math.min(notes.length - 1, Math.ceil(view.end / frameSeconds));
  for (let frame = firstFrame; frame <= lastFrame; frame++) {
    const note = notes[frame];
    if (!(note > 0)) continue;
    const chartX = xOfSeconds(frame * frameSeconds);
    context2d.fillStyle = sungColor;
    context2d.fillRect(chartX, yOfNote(note) - dotHeight / 2, dotWidth, dotHeight);
    if (hideHeard) continue;
    const handShiftedNote = note + handShiftSemitones;
    const heardNote = handShiftedNote + correctionStrength * (snapToScale(handShiftedNote, permittedPitchClasses) - handShiftedNote);
    context2d.fillStyle = inkColor;
    context2d.fillRect(chartX, yOfNote(heardNote) - dotHeight / 2, dotWidth, dotHeight);
  }
  // Draw note names over the traces with a small backing so they stay readable.
  for (let note = Math.ceil(lowestNote); note < highestNote; note++) {
    if (!permittedPitchClasses[note % PITCH_CLASS_COUNT]) continue;
    const noteY = yOfNote(note);
    context2d.fillStyle = panelColor;
    context2d.fillRect(2 * pixelRatio, noteY - (LABEL_FONT_PIXELS + 3) * pixelRatio, 22 * pixelRatio, (LABEL_FONT_PIXELS + 2) * pixelRatio);
    context2d.fillStyle = mutedColor;
    context2d.fillText(KEY_NAMES[note % PITCH_CLASS_COUNT], 5 * pixelRatio, noteY - 3 * pixelRatio);
  }
  const playheadX = xOfSeconds(playheadSeconds);
  const headHalfWidth = PLAYHEAD_HEAD_PIXELS * pixelRatio;
  context2d.fillStyle = inkColor;
  context2d.fillRect(playheadX - (PLAYHEAD_PIXELS * pixelRatio) / 2, 0, PLAYHEAD_PIXELS * pixelRatio, height);
  context2d.beginPath();
  context2d.moveTo(playheadX - headHalfWidth, 0);
  context2d.lineTo(playheadX + headHalfWidth, 0);
  context2d.lineTo(playheadX, headHalfWidth * 1.2);
  context2d.closePath();
  context2d.fill();
}
