import assert from "node:assert/strict";
import {
  MINIMUM_VISIBLE_SECONDS, fullView, timeAtFraction, zoomView, pinchLengthFactor, scrollView, scrollSecondsOfWheel,
  followPlayhead, gridSpacingSeconds, gridTimes, timeLabel, rangeText,
} from "../chart-view.js";

const TOTAL_SECONDS = 25.1;
const close = (actual, expected, message) => assert(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} is not ${expected}`);
const lengthOf = view => view.end - view.start;
const isInsideTake = view => view.start >= 0 && view.end <= TOTAL_SECONDS + 1e-9;
let checkCount = 0;
const check = (condition, message) => { assert(condition, message); checkCount++; };

const all = fullView(TOTAL_SECONDS);
check(all.start === 0 && all.end === TOTAL_SECONDS, "the full view shows the whole take");
check(rangeText(all, TOTAL_SECONDS) === "0.0 s to 25.1 s of 25.1 s", "the range text of the full view");
check(rangeText({ start: 0, end: 12.5 }, TOTAL_SECONDS) === "0.0 s to 12.5 s of 25.1 s", "the range text of a part");

for (const anchorFraction of [0, 0.25, 0.5, 0.9, 1]) {
  const view = { start: 4, end: 12 }, anchorSeconds = timeAtFraction(view, anchorFraction);
  const zoomed = zoomView(view, TOTAL_SECONDS, 0.5, anchorSeconds);
  close(lengthOf(zoomed), 4, `zoom in halves the length (anchor ${anchorFraction})`);
  close((anchorSeconds - zoomed.start) / lengthOf(zoomed), anchorFraction, `the anchor keeps its place in the view (anchor ${anchorFraction})`);
  checkCount += 2;
}

let view = all;
for (let step = 0; step < 20; step++) view = zoomView(view, TOTAL_SECONDS, 0.5, 10);
close(lengthOf(view), MINIMUM_VISIBLE_SECONDS, "zoom in stops at the minimum length");
check(isInsideTake(view), "the zoomed view stays inside the take");
for (let step = 0; step < 20; step++) view = zoomView(view, TOTAL_SECONDS, 2, 10);
check(view.start === 0 && view.end === TOTAL_SECONDS, "zoom out stops at the full take");

const nearTheEnd = zoomView({ start: 20, end: 25.1 }, TOTAL_SECONDS, 0.5, 25.1);
check(isInsideTake(nearTheEnd) && Math.abs(nearTheEnd.end - TOTAL_SECONDS) < 1e-9, "zoom at the end of the take keeps the view inside the take");
const nearTheStart = zoomView({ start: 0, end: 5 }, TOTAL_SECONDS, 0.5, 0);
check(nearTheStart.start === 0, "zoom at the start of the take keeps the view inside the take");
const shortTake = zoomView(fullView(0.4), 0.4, 0.5, 0.2);
check(shortTake.start === 0 && shortTake.end === 0.4, "a take shorter than the minimum length stays whole");

check(pinchLengthFactor(-50) < 1 && pinchLengthFactor(50) > 1 && pinchLengthFactor(0) === 1, "a pinch outward zooms in, a pinch inward zooms out");

const part = { start: 5, end: 10 };
const scrolledRight = scrollView(part, TOTAL_SECONDS, 3);
check(scrolledRight.start === 8 && scrolledRight.end === 13, "scroll right moves the view");
const scrolledPastEnd = scrollView(part, TOTAL_SECONDS, 1000);
close(scrolledPastEnd.end, TOTAL_SECONDS, "scroll stops at the end of the take");
close(lengthOf(scrolledPastEnd), 5, "scroll keeps the length");
const scrolledPastStart = scrollView(part, TOTAL_SECONDS, -1000);
check(scrolledPastStart.start === 0 && scrolledPastStart.end === 5, "scroll stops at the start of the take");
check(scrollView(all, TOTAL_SECONDS, 5).start === 0, "the full view does not scroll");
close(scrollSecondsOfWheel(part, 100, 500), 1, "a wheel movement of one fifth of the chart scrolls one fifth of the view");
checkCount += 2;

const stayed = followPlayhead(part, TOTAL_SECONDS, 7);
check(stayed.start === 5 && stayed.end === 10, "the view stays when the playhead is inside");
const followed = followPlayhead(part, TOTAL_SECONDS, 10.2);
check(followed.start === 10 && followed.end === 15, "the view moves forward by one page when the playhead leaves it");
const followedFar = followPlayhead(part, TOTAL_SECONDS, 21);
check(followedFar.start === 20 && followedFar.end === 25, "the view moves to the page that has a playhead that is far away");
const followedBack = followPlayhead({ start: 10, end: 15 }, TOTAL_SECONDS, 0);
check(followedBack.start === 0 && followedBack.end === 5, "the view moves back when the playhead returns to the start");
const followedAtEnd = followPlayhead({ start: 20, end: 25 }, TOTAL_SECONDS, TOTAL_SECONDS);
check(isInsideTake(followedAtEnd) && lengthOf(followedAtEnd) === 5, "the view stays inside the take when the playhead is at the end");

for (const visibleSeconds of [1, 1.5, 3, 7, 12.5, 25.1, 180, 600]) {
  const { spacing, times } = gridTimes({ start: 0, end: visibleSeconds });
  check(times.length >= 2 && times.length <= 2 * 8, `the grid of ${visibleSeconds} s has a fitting number of lines (${times.length})`);
  const mantissa = spacing / 10 ** Math.floor(Math.log10(spacing));
  check([1, 2, 5].some(step => Math.abs(mantissa - step) < 1e-9), `the spacing ${spacing} s of ${visibleSeconds} s is 1, 2, or 5 times a power of 10`);
}
const shifted = gridTimes({ start: 3.3, end: 7.9 });
check(shifted.times.every(seconds => seconds >= 3.3 && seconds <= 7.9) && shifted.times.every(seconds => Math.abs(seconds / shifted.spacing - Math.round(seconds / shifted.spacing)) < 1e-9),
  "each grid line is inside the view and on a multiple of the spacing");
check(timeLabel(12, 2) === "12 s" && timeLabel(1.5, 0.5) === "1.5 s" && timeLabel(0.25, 0.05) === "0.25 s" && timeLabel(0.2, 0.1) === "0.2 s", "the labels have the decimals that the spacing needs");
check(gridSpacingSeconds({ start: 0, end: 1 }) === 0.2 && gridSpacingSeconds({ start: 0, end: 25.1 }) === 5, "the spacing of known views");

console.log(`chart view: ${checkCount} checks passed (zoom around an anchor, limits at both ends, minimum ${MINIMUM_VISIBLE_SECONDS} s, scroll, follow the playhead, grid, labels)`);
console.log(`example: full view "${rangeText(all, TOTAL_SECONDS)}", zoom in around 10 s gives "${rangeText(zoomView(all, TOTAL_SECONDS, 0.5, 10), TOTAL_SECONDS)}", grid spacing ${gridSpacingSeconds(all)} s`);
console.log("ok");
