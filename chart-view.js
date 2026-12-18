export const MINIMUM_VISIBLE_SECONDS = 1;
const TARGET_GRID_LINE_COUNT = 8;
const GRID_SPACING_MULTIPLES = [1, 2, 5, 10];
const PINCH_ZOOM_PER_PIXEL = 0.01;

const lengthOf = view => view.end - view.start;

function placedInside(start, length, totalSeconds) {
  const placedStart = Math.max(0, Math.min(start, totalSeconds - length));
  return { start: placedStart, end: placedStart + length };
}

export const fullView = totalSeconds => ({ start: 0, end: totalSeconds });

export const timeAtFraction = (view, fraction) => view.start + fraction * lengthOf(view);

export function zoomView(view, totalSeconds, lengthFactor, anchorSeconds) {
  const minimumLength = Math.min(MINIMUM_VISIBLE_SECONDS, totalSeconds);
  const newLength = Math.max(minimumLength, Math.min(totalSeconds, lengthOf(view) * lengthFactor));
  const anchorFraction = Math.max(0, Math.min(1, (anchorSeconds - view.start) / lengthOf(view)));
  return placedInside(anchorSeconds - anchorFraction * newLength, newLength, totalSeconds);
}

export const pinchLengthFactor = wheelDeltaPixels => Math.exp(wheelDeltaPixels * PINCH_ZOOM_PER_PIXEL);

export const scrollView = (view, totalSeconds, deltaSeconds) => placedInside(view.start + deltaSeconds, lengthOf(view), totalSeconds);

export const scrollSecondsOfWheel = (view, wheelDeltaPixels, chartWidthPixels) => wheelDeltaPixels / chartWidthPixels * lengthOf(view);

export function followPlayhead(view, totalSeconds, playheadSeconds) {
  const length = lengthOf(view), pageCount = Math.floor((playheadSeconds - view.start) / length);
  return placedInside(view.start + pageCount * length, length, totalSeconds);
}

export function gridSpacingSeconds(view) {
  const roughSpacing = lengthOf(view) / TARGET_GRID_LINE_COUNT, decade = 10 ** Math.floor(Math.log10(roughSpacing));
  return GRID_SPACING_MULTIPLES.map(multiple => multiple * decade).find(spacing => spacing >= roughSpacing);
}

export function gridTimes(view) {
  const spacing = gridSpacingSeconds(view), times = [];
  for (let lineIndex = Math.ceil(view.start / spacing); lineIndex * spacing <= view.end; lineIndex++) times.push(lineIndex * spacing);
  return { spacing, times };
}

export function timeLabel(seconds, spacing) {
  const decimals = spacing < 1 ? Math.ceil(-Math.log10(spacing) - 1e-9) : 0;
  return seconds.toFixed(decimals) + " s";
}

export const rangeText = (view, totalSeconds) => `${view.start.toFixed(1)} s to ${view.end.toFixed(1)} s of ${totalSeconds.toFixed(1)} s`;
