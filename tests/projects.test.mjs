import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeWav } from "../wav.js";
import { withPage } from "./chrome.mjs";

const SAMPLE_RATE = 48000;
const CHROME_FLAG_THAT_LETS_THE_FAKE_MICROPHONE_READ_THE_FILE = "--disable-features=AudioServiceSandbox";
const indexOf = seconds => Math.round(seconds * SAMPLE_RATE);
const centsBetween = (frequencyHz, referenceHz) => 1200 * Math.log2(frequencyHz / referenceHz);
const FADE_SECONDS = 0.01;
const FIRST_TONE_HZ = 440, SECOND_TONE_HZ = 523.25, THIRD_TONE_HZ = 659.25, LONG_TONE_HZ = 392, MICROPHONE_TONE_HZ = 220, BACKING_TONE_HZ = 330;
const PITCH_TOLERANCE_CENTS = 15, SHORT_TAKE_SECONDS = 2, LONG_TAKE_SECONDS = 6;
const REVERB_AFTER_CHANGE = 33, CONTROLS_SAVE_WAIT_MILLISECONDS = 20000;
const DURATION_TOLERANCE_SECONDS = 0.15, RANGE_TOLERANCE_SECONDS = 0.15;

function addHarmonicTone(samples, frequencyHz, startSeconds, endSeconds, amplitude) {
  for (let i = indexOf(startSeconds); i < indexOf(endSeconds); i++) {
    const fade = Math.min(1, (i - indexOf(startSeconds)) / indexOf(FADE_SECONDS), (indexOf(endSeconds) - i) / indexOf(FADE_SECONDS));
    for (let harmonic = 1; harmonic <= 8; harmonic++) samples[i] += fade * amplitude / harmonic * Math.sin(2 * Math.PI * frequencyHz * harmonic * i / SAMPLE_RATE + harmonic);
  }
  return samples;
}

const folder = mkdtempSync(join(tmpdir(), "vb-projects-test-"));
const files = {};
function writeWav(name, channels) {
  files[name] = join(folder, name + ".wav");
  writeFileSync(files[name], Buffer.from(encodeWav(channels, SAMPLE_RATE)));
}
function writeTone(name, frequencyHz, seconds) {
  writeWav(name, [addHarmonicTone(new Float32Array(indexOf(seconds)), frequencyHz, 0.2, seconds - 0.2, 0.3)]);
}
writeTone("first", FIRST_TONE_HZ, SHORT_TAKE_SECONDS);
writeTone("second", SECOND_TONE_HZ, SHORT_TAKE_SECONDS);
writeTone("third", THIRD_TONE_HZ, SHORT_TAKE_SECONDS);
writeTone("long", LONG_TONE_HZ, LONG_TAKE_SECONDS);
{
  const backingTone = Float32Array.from({ length: indexOf(2) }, (_, i) => 0.3 * Math.sin(2 * Math.PI * BACKING_TONE_HZ * i / SAMPLE_RATE));
  writeWav("backing-tone", [backingTone, backingTone]);
  writeWav("microphone", [addHarmonicTone(new Float32Array(indexOf(4)), MICROPHONE_TONE_HZ, 0.1, 3.9, 0.3)]);
}

const TAKE_READS_INSTRUMENT = `
  window.takeReads = 0;
  const originalGet = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (...parameters) {
    if (this.name === "takes") window.takeReads++;
    return originalGet.apply(this, parameters);
  };`;

const PAGE_TOOLS = `(async () => {
  const { detectPitch } = await import("/dsp.js");
  window.store = await import("/store.js");
  window.sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  window.byId = id => document.getElementById(id);
  window.setControl = (id, value) => { byId(id).value = value; byId(id).dispatchEvent(new Event("input")); };
  window.confirmMessages = [];
  window.confirmAnswer = true;
  window.confirm = message => { confirmMessages.push(message); return confirmAnswer; };
  let lastDownloadUrl = "";
  window.nextDownload = async () => {
    const link = byId("download");
    for (let waited = 0; link.hidden || link.href === lastDownloadUrl; waited += 50) {
      if (waited > 30000) throw new Error("no new download");
      await sleep(50);
    }
    lastDownloadUrl = link.href;
    const bytes = await (await fetch(link.href)).arrayBuffer();
    const sampleRate = new DataView(bytes).getUint32(24, true);
    const decoded = await new OfflineAudioContext(2, 1, sampleRate).decodeAudioData(bytes);
    window.download = { sampleRate, left: decoded.getChannelData(0) };
    return { sampleRate, seconds: decoded.duration };
  };
  window.playToEnd = async () => { byId("play").click(); return nextDownload(); };
  const part = (startSeconds, endSeconds) => download.left.subarray(Math.round(startSeconds * download.sampleRate), Math.round(endSeconds * download.sampleRate));
  window.medianPitchHz = (startSeconds, endSeconds) => {
    const voiced = [...detectPitch(part(startSeconds, endSeconds), download.sampleRate).pitchHz].filter(frameHz => frameHz > 0).sort((first, second) => first - second);
    return voiced.length ? voiced[voiced.length >> 1] : 0;
  };
  window.amplitudeAt = (frequencyHz, startSeconds, endSeconds) => {
    const samples = part(startSeconds, endSeconds), coefficient = 2 * Math.cos(2 * Math.PI * frequencyHz / download.sampleRate);
    let previous = 0, beforePrevious = 0, windowSum = 0;
    for (let i = 0; i < samples.length; i++) {
      const hannWeight = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / samples.length);
      [previous, beforePrevious] = [hannWeight * samples[i] + coefficient * previous - beforePrevious, previous];
      windowSum += hannWeight;
    }
    return 2 * Math.sqrt(previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious) / windowSum;
  };
  window.rows = () => [...document.querySelectorAll("#takes li")].map(row => ({ name: row.querySelector(".takeName").textContent, current: row.getAttribute("aria-current") === "true" }));
  window.clickRow = (index, action) => document.querySelectorAll("#takes li")[index].querySelector(action === "delete" ? "[data-action=delete]" : "[data-action=select]").click();
  window.visibleRange = () => { const [start, end, total] = byId("viewRange").textContent.match(/[\\d.]+/g).map(Number); return { start, end, total }; };
  const pointOnChart = fraction => {
    const chart = byId("chart"), box = chart.getBoundingClientRect();
    return { clientX: box.left + chart.clientLeft + fraction * chart.clientWidth, clientY: box.top + box.height / 2 };
  };
  window.clickChartAt = fraction => byId("chart").dispatchEvent(new MouseEvent("click", { bubbles: true, ...pointOnChart(fraction) }));
  window.wheelOnChart = (fraction, init) => byId("chart").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...pointOnChart(fraction), ...init }));
  window.storedProject = async () => { const [{ id }] = await store.listProjects(); return store.loadProject(id); };
  return true;
})()`;

const READY_STATUS = `/^The take (is ready|has no sung)/.test(byId("status").textContent)`;
const approximately = (actual, expected, tolerance) => Math.abs(actual - expected) <= tolerance;

try {
  await withPage("index.html", async page => {
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: TAKE_READS_INSTRUMENT });
    const startPage = async () => {
      await page.until(`window.takeReads !== undefined && document.getElementById("room")?.options.length === 4 && !window.reloading`);
      await page.js(PAGE_TOOLS);
      await page.until(`!byId("record").disabled`, 90000);
    };
    const reload = async () => {
      await page.js(`window.reloading = true`);
      await page.send("Page.reload");
      await startPage();
    };
    const waitForTake = () => page.until(`${READY_STATUS} && !byId("record").disabled`, 90000);
    const openTake = async name => { await page.setFiles("#file", [files[name]]); await waitForTake(); };
    const selectTake = async index => { await page.js(`clickRow(${index})`); await waitForTake(); };
    const rows = () => page.js(`rows()`);
    const optionNames = () => page.js(`[...byId("project").options].map(option => option.text)`);
    const pitchOfPlayback = async (startSeconds, endSeconds) => { await page.js(`playToEnd()`); return page.js(`medianPitchHz(${startSeconds}, ${endSeconds})`); };
    const waitForStoredProject = condition => page.until(`storedProject().then(project => ${condition})`, CONTROLS_SAVE_WAIT_MILLISECONDS);

    await page.send("Page.reload");
    await startPage();

    {
      const stored = await page.js(`(async () => { const projects = await store.listProjects(); return { projects, takes: await store.listTakes(projects[0].id) }; })()`);
      const state = await page.js(`({ options: [...byId("project").options].map(option => option.text), name: byId("projectName").value, rows: rows().length, emptyShown: !byId("empty").hidden,
        range: byId("viewRange").textContent, playDisabled: byId("play").disabled })`);
      console.log(`1. first start: ${stored.projects.length} project in the store ("${stored.projects[0].name}"), ${stored.takes.length} takes, selector ${JSON.stringify(state.options)}, ${state.rows} rows, chart empty text shown ${state.emptyShown}, range "${state.range}", Play disabled ${state.playDisabled}`);
      assert(stored.projects.length === 1 && stored.takes.length === 0 && state.options.length === 1 && state.name === stored.projects[0].name);
      assert(state.rows === 0 && state.emptyShown && state.playDisabled && state.range === "No take");
    }

    {
      await openTake("first");
      await openTake("second");
      const listed = await rows();
      console.log(`2. two take files: rows ${JSON.stringify(listed)}`);
      assert.deepEqual(listed, [{ name: "first.wav", current: false }, { name: "second.wav", current: true }]);

      await page.js(`(() => { setControl("reverb", ${REVERB_AFTER_CHANGE}); byId("gate").click(); setControl("key", 9); setControl("scale", "Minor"); })()`);
      await waitForStoredProject(`project.controls.reverb === "${REVERB_AFTER_CHANGE}" && project.controls.key === "9" && project.controls.scale === "Minor" && project.controls.gate === false`);
      await reload();
      await waitForTake();
      const restored = await page.js(`({ rows: rows(), reverb: byId("reverb").value, reverbOut: byId("reverbOut").value, gate: byId("gate").checked, key: byId("key").value, scale: byId("scale").value,
        options: byId("project").options.length, takeReads: window.takeReads })`);
      const pitchHz = await pitchOfPlayback(0.4, 1.6);
      console.log(`2. after the reload: rows ${JSON.stringify(restored.rows)}, ${restored.options} project, reverb ${restored.reverb} (${restored.reverbOut}), gate checked ${restored.gate}, key ${restored.key}, scale ${restored.scale}, ` +
        `${restored.takeReads} read of take audio for the page start, newest take plays ${pitchHz.toFixed(1)} Hz (expected ${SECOND_TONE_HZ} Hz)`);
      assert.deepEqual(restored.rows, listed);
      assert(restored.options === 1 && restored.reverb === String(REVERB_AFTER_CHANGE) && restored.gate === false && restored.key === "9" && restored.scale === "Minor");
      assert.equal(restored.takeReads, 1, "the page start reads the audio of the newest take only, not the audio of the other take");
      assert(Math.abs(centsBetween(pitchHz, SECOND_TONE_HZ)) < PITCH_TOLERANCE_CENTS, "the newest take plays after the reload");
    }

    {
      await selectTake(0);
      const listed = await rows();
      const pitchHz = await pitchOfPlayback(0.4, 1.6);
      console.log(`3. select the first take: rows ${JSON.stringify(listed)}, playback ${pitchHz.toFixed(1)} Hz (expected ${FIRST_TONE_HZ} Hz, the second take has ${SECOND_TONE_HZ} Hz)`);
      assert(listed[0].current && !listed[1].current);
      assert(Math.abs(centsBetween(pitchHz, FIRST_TONE_HZ)) < PITCH_TOLERANCE_CENTS);
    }

    {
      await openTake("third");
      assert.deepEqual((await rows()).map(row => row.current), [false, false, true]);
      await page.js(`(() => { clickRow(0); clickRow(1); })()`);
      await waitForTake();
      const listed = await rows();
      const pitchHz = await pitchOfPlayback(0.4, 1.6);
      console.log(`4. two fast clicks (first take, then second take) with the third take current: rows ${JSON.stringify(listed)}, playback ${pitchHz.toFixed(1)} Hz (expected ${SECOND_TONE_HZ} Hz)`);
      assert.deepEqual(listed.map(row => row.current), [false, true, false]);
      assert(Math.abs(centsBetween(pitchHz, SECOND_TONE_HZ)) < PITCH_TOLERANCE_CENTS, "the second click wins");
    }

    {
      const readsBefore = await page.js(`window.takeReads`);
      await page.js(`clickRow(2, "delete")`);
      await page.until(`rows().length === 2`);
      await page.js(`clickRow(1, "delete")`);
      await page.until(`rows().length === 1`);
      const state = await page.js(`({ rows: rows(), emptyShown: !byId("empty").hidden, range: byId("viewRange").textContent, playDisabled: byId("play").disabled, reads: window.takeReads,
        status: byId("status").textContent })`);
      await reload();
      const afterReload = await page.js(`rows()`);
      console.log(`5. delete another take, then the current take: rows ${JSON.stringify(state.rows)}, chart empty text shown ${state.emptyShown}, range "${state.range}", Play disabled ${state.playDisabled}, ` +
        `${state.reads - readsBefore} reads of take audio for the two deletes; after the reload rows ${JSON.stringify(afterReload)}`);
      assert.deepEqual(state.rows, [{ name: "first.wav", current: false }]);
      assert(state.emptyShown && state.playDisabled && state.range === "No take" && state.reads === readsBefore);
      assert.deepEqual(afterReload, [{ name: "first.wav", current: true }]);
    }

    {
      await page.setFiles("#backingFile", [files["backing-tone"]]);
      await page.until(`byId("backingName").textContent === "backing-tone.wav"`);
      await waitForStoredProject(`project.backing?.name === "backing-tone.wav"`);
      await reload();
      const name = await page.js(`byId("backingName").textContent`);
      const removeEnabled = await page.js(`!byId("removeBacking").disabled`);
      const download = await page.js(`playToEnd()`);
      const backingAmplitude = await page.js(`amplitudeAt(${BACKING_TONE_HZ}, 0.3, 1.7)`), takeAmplitude = await page.js(`amplitudeAt(${FIRST_TONE_HZ}, 0.4, 1.6)`);
      console.log(`6. backing track after the reload: name "${name}", Remove enabled ${removeEnabled}, download ${download.seconds.toFixed(3)} s, amplitude at ${BACKING_TONE_HZ} Hz ${backingAmplitude.toFixed(3)} ` +
        `(higher is better, a backing track of 0.3 at level 80 % gives 0.24 before the limiter), amplitude of the take at ${FIRST_TONE_HZ} Hz ${takeAmplitude.toFixed(3)}`);
      assert(name === "backing-tone.wav" && removeEnabled && backingAmplitude > 0.15 && takeAmplitude > 0.05);
    }

    {
      const firstProjectName = await page.js(`byId("projectName").value`);
      await page.js(`byId("newProject").click()`);
      await page.until(`byId("project").options.length === 2 && !byId("record").disabled`);
      const fresh = await page.js(`({ name: byId("projectName").value, selected: byId("project").selectedOptions[0].text, rows: rows().length, reverb: byId("reverb").value, gate: byId("gate").checked,
        key: byId("key").value, scale: byId("scale").value, backing: byId("backingName").textContent, emptyShown: !byId("empty").hidden })`);
      console.log(`7. new project: ${JSON.stringify(fresh)}`);
      assert(fresh.name === "Project 2" && fresh.selected === "Project 2" && fresh.rows === 0 && fresh.reverb === "15" && fresh.gate === true && fresh.key === "0" && fresh.scale === "Chromatic");
      assert(fresh.backing === "No backing track" && fresh.emptyShown);

      await page.js(`(() => { const select = byId("project"); select.value = [...select.options].find(option => option.text === ${JSON.stringify(firstProjectName)}).value; select.dispatchEvent(new Event("change")); })()`);
      await page.until(`byId("projectName").value === ${JSON.stringify(firstProjectName)}`);
      await waitForTake();
      const back = await page.js(`({ rows: rows(), reverb: byId("reverb").value, gate: byId("gate").checked, key: byId("key").value, scale: byId("scale").value, backing: byId("backingName").textContent })`);
      console.log(`7. switch back: ${JSON.stringify(back)}`);
      assert.deepEqual(back.rows, [{ name: "first.wav", current: true }]);
      assert(back.reverb === String(REVERB_AFTER_CHANGE) && back.gate === false && back.key === "9" && back.scale === "Minor" && back.backing === "backing-tone.wav");

      await page.js(`byId("removeBacking").click()`);
      await waitForStoredProject(`project.backing === null`);
      await page.js(`(() => { byId("projectName").value = "Renamed song"; byId("projectName").dispatchEvent(new Event("change")); })()`);
      await waitForStoredProject(`project.name === "Renamed song"`);
      await reload();
      const afterRename = await page.js(`({ options: [...byId("project").options].map(option => option.text), selected: byId("project").selectedOptions[0].text, backing: byId("backingName").textContent })`);
      console.log(`7. after a rename and a removal of the backing track, and a reload: ${JSON.stringify(afterRename)}`);
      assert.deepEqual(afterRename.options, ["Renamed song", "Project 2"]);
      assert(afterRename.selected === "Renamed song" && afterRename.backing === "No backing track");

      await page.js(`(() => { const select = byId("project"); select.value = [...select.options].find(option => option.text === "Project 2").value; select.dispatchEvent(new Event("change")); })()`);
      await page.until(`byId("projectName").value === "Project 2" && !byId("record").disabled`);
      await page.js(`window.confirmAnswer = false; byId("deleteProject").click()`);
      await page.sleep(500);
      const afterRefusal = await page.js(`({ count: byId("project").options.length, name: byId("projectName").value, messages: confirmMessages })`);
      await page.js(`window.confirmAnswer = true; byId("deleteProject").click()`);
      await page.until(`byId("project").options.length === 1 && !byId("record").disabled`);
      await waitForTake();
      await reload();
      const afterDelete = await page.js(`({ options: [...byId("project").options].map(option => option.text), rows: rows(), stored: store.listProjects().then(projects => projects.length) })`);
      console.log(`7. delete project: confirm text ${JSON.stringify(afterRefusal.messages[0])}, ${afterRefusal.count} projects after a refusal, after the delete and a reload the selector is ${JSON.stringify(afterDelete.options)} with rows ${JSON.stringify(afterDelete.rows)}`);
      assert(afterRefusal.count === 2 && afterRefusal.name === "Project 2" && afterRefusal.messages.length === 1);
      assert.deepEqual(afterDelete.options, ["Renamed song"]);
      assert.deepEqual(afterDelete.rows, [{ name: "first.wav", current: true }]);
    }

    {
      await page.js(`byId("record").click()`);
      await page.until(`byId("record").textContent === "Stop the recording"`);
      await page.sleep(2500);
      await page.js(`byId("record").click()`);
      await waitForTake();
      const listed = await rows();
      await reload();
      await waitForTake();
      const afterReload = await rows();
      const pitchHz = await pitchOfPlayback(0.3, 1.8);
      console.log(`8. recording from the fake microphone: rows ${JSON.stringify(listed)}; after the reload rows ${JSON.stringify(afterReload)}, playback ${pitchHz.toFixed(1)} Hz (the fake microphone plays ${MICROPHONE_TONE_HZ} Hz)`);
      assert.deepEqual(listed, [{ name: "first.wav", current: false }, { name: "Take 1", current: true }]);
      assert.deepEqual(afterReload, listed);
      assert(Math.abs(centsBetween(pitchHz, MICROPHONE_TONE_HZ)) < PITCH_TOLERANCE_CENTS);
    }

    {
      await page.js(`byId("newProject").click()`);
      await page.until(`byId("project").options.length === 2 && !byId("record").disabled`);
      await openTake("long");
      const range = () => page.js(`visibleRange()`);
      const format = ({ start, end, total }) => `${start} to ${end} of ${total}`;
      const text = () => page.js(`byId("viewRange").textContent`);
      const lengthOf = ({ start, end }) => end - start;
      const full = await range();
      const fullText = await text();
      await page.js(`byId("zoomIn").click()`);
      const zoomedIn = await range();
      await page.js(`byId("zoomIn").click()`);
      const zoomedInTwice = await range();
      await page.js(`byId("zoomOut").click()`);
      const zoomedOut = await range();
      await page.js(`byId("showAll").click()`);
      const shownAll = await range();
      console.log(`9. zoom: full "${fullText}", zoom in "${format(zoomedIn)}", zoom in again "${format(zoomedInTwice)}", zoom out "${format(zoomedOut)}", show all "${format(shownAll)}"`);
      assert(fullText === `0.0 s to ${LONG_TAKE_SECONDS.toFixed(1)} s of ${LONG_TAKE_SECONDS.toFixed(1)} s`);
      assert(approximately(lengthOf(zoomedIn), LONG_TAKE_SECONDS / 2, 0.1) && approximately(lengthOf(zoomedInTwice), LONG_TAKE_SECONDS / 4, 0.1) && approximately(lengthOf(zoomedOut), LONG_TAKE_SECONDS / 2, 0.1));
      assert(approximately(zoomedIn.start, LONG_TAKE_SECONDS / 4, 0.1), "zoom in keeps the center");
      assert.deepEqual(shownAll, full);

      await page.js(`byId("zoomIn").click()`);
      const wheelRight = await page.js(`(() => { wheelOnChart(0.5, { deltaX: byId("chart").clientWidth / 3 }); return visibleRange(); })()`);
      const shiftWheelLeft = await page.js(`(() => { wheelOnChart(0.5, { deltaY: -byId("chart").clientWidth / 3, shiftKey: true }); return visibleRange(); })()`);
      const verticalWheel = await page.js(`(() => { const notCancelled = wheelOnChart(0.5, { deltaY: 100 }); return { notCancelled, range: visibleRange() }; })()`);
      const beforePinch = await range();
      const anchorSeconds = beforePinch.start + 0.25 * lengthOf(beforePinch);
      const pinched = await page.js(`(() => { wheelOnChart(0.25, { deltaY: -100 * Math.LN2, ctrlKey: true }); return visibleRange(); })()`);
      const anchorFraction = (anchorSeconds - pinched.start) / lengthOf(pinched);
      await page.js(`byId("chart").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
      const afterKey = await range();
      console.log(`9. scroll: after zoom in "${format(beforePinch)}" then wheel right by a third of the chart "${format(wheelRight)}", Shift and wheel left "${format(shiftWheelLeft)}", vertical wheel not cancelled ${verticalWheel.notCancelled}; ` +
        `pinch around 25 % of the chart "${format(pinched)}" (the anchor ${anchorSeconds.toFixed(2)} s is at ${(anchorFraction * 100).toFixed(0)} % of the range); right arrow key "${format(afterKey)}"`);
      assert(approximately(wheelRight.start, zoomedIn.start + LONG_TAKE_SECONDS / 6, RANGE_TOLERANCE_SECONDS), "a sideways wheel scrolls by the matching part of the range");
      assert(approximately(shiftWheelLeft.start, zoomedIn.start, RANGE_TOLERANCE_SECONDS), "Shift and wheel scroll back");
      assert(verticalWheel.notCancelled && verticalWheel.range.start === shiftWheelLeft.start, "a vertical wheel does not move the range and still scrolls the page");
      assert(approximately(lengthOf(pinched), lengthOf(beforePinch) / 2, 0.1) && approximately(anchorFraction, 0.25, 0.1), "a pinch zooms around the pointer");
      assert(approximately(afterKey.start - pinched.start, 0.1 * lengthOf(pinched), 0.1), "the right arrow key scrolls");

      await page.js(`byId("showAll").click()`);
      await page.js(`byId("zoomIn").click()`);
      const zoomedForClick = await range();
      await page.js(`clickChartAt(0.25)`);
      const clickSeconds = zoomedForClick.start + 0.25 * lengthOf(zoomedForClick);
      const download = await page.js(`playToEnd()`);
      const expectedSeconds = LONG_TAKE_SECONDS - clickSeconds;
      console.log(`9. click at 25 % of the zoomed chart "${format(zoomedForClick)}": the click time is ${clickSeconds.toFixed(2)} s, the playback download is ${download.seconds.toFixed(3)} s (expected ${expectedSeconds.toFixed(2)} s; ` +
        `a click that ignores the zoom would give ${(LONG_TAKE_SECONDS * 0.75).toFixed(2)} s)`);
      assert(approximately(download.seconds, expectedSeconds, DURATION_TOLERANCE_SECONDS) && Math.abs(download.seconds - LONG_TAKE_SECONDS * 0.75) > 0.5);

      await page.js(`byId("showAll").click()`);
      await page.js(`byId("zoomIn").click()`);
      await page.js(`byId("zoomIn").click()`);
      const followed = await page.js(`(async () => {
        const starts = [];
        byId("play").click();
        while (byId("play").textContent === "Pause") { starts.push(visibleRange()); await sleep(100); }
        const afterEnd = visibleRange();
        await nextDownload();
        return { starts, afterEnd };
      })()`);
      const distinctStarts = [...new Set(followed.starts.map(({ start }) => start))];
      console.log(`9. follow the playhead during a playback of ${LONG_TAKE_SECONDS} s with a range of ${lengthOf(followed.starts[0]).toFixed(1)} s: the range starts were ${distinctStarts.join(", ")} s in ${followed.starts.length} samples; after the end the range is "${format(followed.afterEnd)}"`);
      assert(distinctStarts.length >= 4 && distinctStarts.every((start, index) => index === 0 || start > distinctStarts[index - 1]), "the range moves forward page by page");
      assert(approximately(distinctStarts.at(-1), LONG_TAKE_SECONDS - lengthOf(followed.starts[0]), 0.15));
      assert(followed.afterEnd.start === 0, "after the end the range shows the playhead at the start");

      await page.js(`byId("zoomIn").click()`);
      await openTake("first");
      const afterNewTake = await page.js(`byId("viewRange").textContent`);
      console.log(`9. a new take resets the range: "${afterNewTake}"`);
      assert.equal(afterNewTake, `0.0 s to ${SHORT_TAKE_SECONDS.toFixed(1)} s of ${SHORT_TAKE_SECONDS.toFixed(1)} s`);
    }

    {
      const before = await page.js(`({ name: byId("projectName").value, options: [...byId("project").options].map(option => option.text), rows: rows().length })`);
      await page.js(`window.listWithoutFailure = IDBIndex.prototype.openKeyCursor; IDBIndex.prototype.openKeyCursor = () => { throw new DOMException("The disk is broken.", "UnknownError"); }`);
      await page.js(`byId("deleteProject").click()`);
      await page.until(`!byId("record").disabled && byId("status").textContent.startsWith("The project does not load")`);
      const after = await page.js(`({ deleteEnabled: !byId("deleteProject").disabled, nameEnabled: !byId("projectName").disabled, name: byId("projectName").value, rows: rows().length,
        options: [...byId("project").options].map(option => option.text), playEnabled: !byId("play").disabled, status: byId("status").textContent })`);
      await page.js(`byId("deleteProject").click()`);
      await page.sleep(300);
      const problemsAfterClick = [...page.problems];
      await page.js(`IDBIndex.prototype.openKeyCursor = listWithoutFailure`);
      await page.js(`(() => { const select = byId("project"); select.value = select.options[0].value; select.dispatchEvent(new Event("change")); })()`);
      await waitForTake();
      const reopened = await page.js(`byId("projectName").value`);
      console.log(`12. delete "${before.name}" (${before.rows} rows, selector ${JSON.stringify(before.options)}), then the list of projects fails: status "${after.status}", ` +
        `Delete project enabled ${after.deleteEnabled}, name field enabled ${after.nameEnabled} with "${after.name}", ${after.rows} rows, selector ${JSON.stringify(after.options)}, Play enabled ${after.playEnabled}; ` +
        `page problems after a click on Delete project ${JSON.stringify(problemsAfterClick)}; after the store works again, "${reopened}" opens`);
      assert(!after.deleteEnabled && !after.nameEnabled && after.rows === 0 && !after.options.includes(before.name) && !after.playEnabled, "no control acts on the deleted project");
      assert.deepEqual(problemsAfterClick, [], "the page has no errors after a failure that follows a delete");
    }

    {
      const rowsBefore = (await rows()).length;
      await page.js(`IDBObjectStore.prototype.put = () => { throw new DOMException("The disk is full.", "QuotaExceededError"); }`);
      await openTake("second");
      const status = await page.js(`byId("status").textContent`);
      const rowsAfter = (await rows()).length;
      const pitchHz = await pitchOfPlayback(0.4, 1.6);
      await page.js(`setControl("reverb", 20)`);
      await page.until(`byId("status").textContent.startsWith("The store failed")`);
      const controlStatus = await page.js(`byId("status").textContent`);
      console.log(`11. the store refuses each write: status "${status}", rows ${rowsBefore} before and ${rowsAfter} after, the take still plays ${pitchHz.toFixed(1)} Hz; after a control change the status is "${controlStatus}"`);
      assert(status.includes("The store cannot save this take (The disk is full.)") && rowsAfter === rowsBefore);
      assert(Math.abs(centsBetween(pitchHz, SECOND_TONE_HZ)) < PITCH_TOLERANCE_CENTS && controlStatus.includes("The disk is full."));
    }

    {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 800, deviceScaleFactor: 1, mobile: false });
      await page.sleep(300);
      const layout = await page.js(`({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })`);
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
      console.log(`layout at 390 px: scroll width ${layout.scrollWidth} px, window width ${layout.innerWidth} px (scroll width must not be larger)`);
      assert(layout.scrollWidth <= layout.innerWidth);
    }

    console.log(`10. page problems: ${JSON.stringify(page.problems)}`);
    assert.deepEqual(page.problems, [], "the page has no errors");
  }, { args: [`--use-file-for-fake-audio-capture=${files.microphone}`, CHROME_FLAG_THAT_LETS_THE_FAKE_MICROPHONE_READ_THE_FILE] });
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log("ok");
