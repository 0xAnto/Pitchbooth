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
const START_LEAD_SECONDS = 0.1, PATH_DELAY_SECONDS = 0.012, RECORDING_LENGTH_TOLERANCE_SECONDS = 0.03, PAUSED_RECORDING_LENGTH_TOLERANCE_SECONDS = 0.1;

function addHarmonicTone(samples, frequencyHz, startSeconds, endSeconds, amplitude) {
  for (let i = indexOf(startSeconds); i < indexOf(endSeconds); i++) {
    const fade = Math.min(1, (i - indexOf(startSeconds)) / indexOf(FADE_SECONDS), (indexOf(endSeconds) - i) / indexOf(FADE_SECONDS));
    for (let harmonic = 1; harmonic <= 8; harmonic++) samples[i] += fade * amplitude / harmonic * Math.sin(2 * Math.PI * frequencyHz * harmonic * i / SAMPLE_RATE + harmonic);
  }
  return samples;
}

let noiseSeed = 3;
const nextNoiseValue = () => (noiseSeed = Math.imul(noiseSeed, 1664525) + 1013904223 >>> 0) / 2 ** 31 - 1;

const CLICK_SECONDS = Array.from({ length: 7 }, (_, k) => 0.5 + 0.5 * k + 0.0013 * (k + 1));
const OFF_PITCH_NOTES = [[335.8, 329.63, 0.2, 1.2], [452, 440, 1.4, 2.4], [384.2, 392, 2.6, 3.4]];
const NOISY_BURSTS = [[0.5, 1.5], [2.5, 3.5]], NOISY_PAUSES = [[1.9, 2.3], [3.95, 4.35]];
const MICROPHONE_TONE_HZ = 220, FIRST_FILE_HZ = 300, A4_HZ = 440, C5_HZ = 523.25, BACKING_TONE_HZ = 330;

const folder = mkdtempSync(join(tmpdir(), "vb-app-test-"));
const files = {};
function writeWav(name, channels) {
  files[name] = join(folder, name + ".wav");
  writeFileSync(files[name], Buffer.from(encodeWav(channels, SAMPLE_RATE)));
}
{
  const backingTone = Float32Array.from({ length: indexOf(2) }, (_, i) => 0.3 * Math.sin(2 * Math.PI * BACKING_TONE_HZ * i / SAMPLE_RATE));
  writeWav("backing-tone", [backingTone, backingTone]);
  const offPitch = new Float32Array(indexOf(3.6));
  for (const [sungHz, , start, end] of OFF_PITCH_NOTES) addHarmonicTone(offPitch, sungHz, start, end, 0.3);
  writeWav("off-pitch", [offPitch]);
  writeWav("a4", [addHarmonicTone(new Float32Array(indexOf(2.4)), A4_HZ, 0.2, 2.2, 0.3)]);
  writeWav("first-long", [addHarmonicTone(new Float32Array(indexOf(12)), FIRST_FILE_HZ, 0.2, 11.8, 0.3)]);
  const clicks = new Float32Array(indexOf(4)), backingClicks = new Float32Array(indexOf(4));
  for (const seconds of CLICK_SECONDS) { clicks[indexOf(seconds)] = 0.5; backingClicks[indexOf(seconds)] = 0.9; }
  writeWav("clicks", [clicks]);
  writeWav("backing-clicks", [new Float32Array(indexOf(4)), backingClicks]);
  writeWav("microphone", [addHarmonicTone(new Float32Array(indexOf(4)), MICROPHONE_TONE_HZ, 0.1, 3.9, 0.3)]);
  const noisy = Float32Array.from({ length: indexOf(4.5) }, () => nextNoiseValue() * Math.sqrt(3) * 10 ** (-40 / 20));
  for (const [start, end] of NOISY_BURSTS) addHarmonicTone(noisy, MICROPHONE_TONE_HZ, start, end, 0.5);
  writeWav("noisy", [noisy]);
}

const MICROPHONE_INSTRUMENT = `
  window.microphoneRequests = [];
  window.microphoneStreams = [];
  window.cameraStreams = [];
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    if (constraints.audio) microphoneRequests.push(constraints.audio);
    const stream = await originalGetUserMedia(constraints);
    if (constraints.audio) microphoneStreams.push(stream);
    if (constraints.video) cameraStreams.push(stream);
    return stream;
  };`;
const MEDIAPIPE_URL_PATTERN = "https://cdn.jsdelivr.net/*";
const MODULE_THAT_FAILS = "throw new Error('The test blocks MediaPipe.');";

const PAGE_TOOLS = `(async () => {
  const { detectPitch } = await import("/dsp.js");
  window.sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  window.byId = id => document.getElementById(id);
  window.statusLog = [];
  new MutationObserver(() => statusLog.push(byId("status").textContent)).observe(byId("status"), { childList: true, characterData: true, subtree: true });
  window.liveMicrophoneTracks = () => microphoneStreams.flatMap(stream => stream.getAudioTracks()).filter(track => track.readyState === "live").length;
  window.liveCameraTracks = () => cameraStreams.flatMap(stream => stream.getVideoTracks()).filter(track => track.readyState === "live").length;
  window.takeRowCount = () => document.querySelectorAll("#takes li").length;
  window.setControl = (id, value) => { byId(id).value = value; byId(id).dispatchEvent(new Event("input")); };
  let lastDownloadUrl = "";
  const DOWNLOAD_TIMEOUT_MILLISECONDS = 30000;
  window.nextDownload = async () => {
    const link = byId("download");
    for (let waited = 0; link.hidden || link.href === lastDownloadUrl; waited += 50) {
      if (waited > DOWNLOAD_TIMEOUT_MILLISECONDS) throw new Error("no new download");
      await sleep(50);
    }
    lastDownloadUrl = link.href;
    const bytes = await (await fetch(link.href)).arrayBuffer();
    const sampleRate = new DataView(bytes).getUint32(24, true);
    const decoded = await new OfflineAudioContext(2, 1, sampleRate).decodeAudioData(bytes);
    window.download = { sampleRate, left: decoded.getChannelData(0), right: decoded.getChannelData(1) };
    return { sampleRate, seconds: decoded.duration, channels: decoded.numberOfChannels };
  };
  window.timeWhenRecordingStarts = async () => {
    while (byId("record").textContent !== "Stop the recording") await sleep(2);
    return performance.now();
  };
  window.playToEnd = async () => { byId("play").click(); return nextDownload(); };
  const part = (signal, startSeconds, endSeconds) => signal.subarray(Math.round(startSeconds * download.sampleRate), Math.round(endSeconds * download.sampleRate));
  window.medianPitchHz = (startSeconds, endSeconds) => {
    const voiced = [...detectPitch(part(download.left, startSeconds, endSeconds), download.sampleRate).pitchHz].filter(frameHz => frameHz > 0).sort((first, second) => first - second);
    return voiced.length ? voiced[voiced.length >> 1] : 0;
  };
  window.amplitudeAt = (frequencyHz, startSeconds, endSeconds) => {
    const samples = part(download.left, startSeconds, endSeconds), coefficient = 2 * Math.cos(2 * Math.PI * frequencyHz / download.sampleRate);
    let previous = 0, beforePrevious = 0, windowSum = 0;
    for (let i = 0; i < samples.length; i++) {
      const hannWeight = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / samples.length);
      [previous, beforePrevious] = [hannWeight * samples[i] + coefficient * previous - beforePrevious, previous];
      windowSum += hannWeight;
    }
    return 2 * Math.sqrt(previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious) / windowSum;
  };
  window.rmsDb = (startSeconds, endSeconds) => {
    const samples = part(download.left, startSeconds, endSeconds);
    return 10 * Math.log10(samples.reduce((sum, value) => sum + value * value, 0) / samples.length + 1e-20);
  };
  const CLICK_THRESHOLD = 0.05, CLICK_PEAK_SEARCH_SECONDS = 0.005, CLICK_REFRACTORY_SECONDS = 0.1;
  const clickFrames = signal => {
    const frames = [];
    for (let i = 0; i < signal.length; i++) {
      if (Math.abs(signal[i]) < CLICK_THRESHOLD) continue;
      let peak = i;
      for (let j = i; j < Math.min(signal.length, i + CLICK_PEAK_SEARCH_SECONDS * download.sampleRate); j++) if (Math.abs(signal[j]) > Math.abs(signal[peak])) peak = j;
      frames.push(peak);
      i = peak + CLICK_REFRACTORY_SECONDS * download.sampleRate;
    }
    return frames;
  };
  window.measureClicks = () => {
    const voiceClicks = clickFrames(download.left), backingClicks = clickFrames(download.right.map((value, i) => value - download.left[i]));
    const offsets = voiceClicks.map(voiceFrame => backingClicks.reduce((nearest, backingFrame) => Math.abs(backingFrame - voiceFrame) < Math.abs(nearest) ? backingFrame - voiceFrame : nearest, Infinity));
    return { voiceClicks, backingClicks, offsets };
  };
  return true;
})()`;

const waitForTake = page => page.until(`byId("status").textContent.startsWith("The take")`, 60000);
const formatMs = frames => (frames / SAMPLE_RATE * 1000).toFixed(3) + " ms";

try {
  await withPage("index.html", async page => {
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: MICROPHONE_INSTRUMENT });
    await page.send("Page.reload");
    await page.until(`window.microphoneStreams && document.getElementById("room").options.length === 4`);
    await page.until(`!document.getElementById("record").disabled`);
    await page.js(PAGE_TOOLS);
    const openTake = async name => { await page.setFiles("#file", [files[name]]); await waitForTake(page); };
    const openBacking = async name => { await page.setFiles("#backingFile", [files[name]]); await page.until(`byId("backingName").textContent === ${JSON.stringify(name + ".wav")}`); };
    const readLatencyEstimateSeconds = () => page.js(`(async () => {
      const context = new AudioContext(), seconds = context.baseLatency + context.outputLatency + (microphoneStreams.at(-1).getAudioTracks()[0].getSettings().latency ?? 0);
      await context.close();
      return seconds;
    })()`);

    {
      await openBacking("backing-tone");
      const playEnabled = await page.js(`!byId("play").disabled`);
      const download = await page.js(`playToEnd()`);
      const amplitude = await page.js(`amplitudeAt(${BACKING_TONE_HZ}, 0.3, 1.7)`);
      console.log(`backing track with no take: Play is ${playEnabled ? "enabled" : "disabled"}, download ${download.seconds.toFixed(3)} s with ${download.channels} channels (backing track 2.000 s), ` +
        `amplitude at ${BACKING_TONE_HZ} Hz ${amplitude.toFixed(3)} (backing track 0.3 at backing level 80 % gives 0.24 before the limiter; higher is better)`);
      assert(playEnabled && Math.abs(download.seconds - 2) < 0.1 && amplitude > 0.15, "a backing track with no take plays, and the download contains it");
      await page.js(`byId("removeBacking").click()`);
    }
    {
      await openTake("off-pitch");
      await page.js(`playToEnd()`);
      for (const [sungHz, targetHz, start, end] of OFF_PITCH_NOTES) {
        const resultHz = await page.js(`medianPitchHz(${start + 0.2}, ${end - 0.2})`);
        console.log(`pitch correction: sung ${sungHz} Hz (${centsBetween(sungHz, targetHz).toFixed(0)} cents from ${targetHz} Hz), download ${resultHz.toFixed(1)} Hz, error ${centsBetween(resultHz, targetHz).toFixed(1)} cents (lower is better)`);
        assert(Math.abs(centsBetween(resultHz, targetHz)) < 5, `the download has ${targetHz} Hz`);
      }
    }
    {
      await openTake("a4");
      await page.js(`(() => { setControl("key", 0); setControl("scale", "Major"); setControl("reverb", 0); })()`);
      await page.js(`playToEnd()`);
      const withoutHarmony = await page.js(`[amplitudeAt(${A4_HZ}, 0.6, 1.8), amplitudeAt(${C5_HZ}, 0.6, 1.8)]`);
      await page.js(`document.querySelector("[data-scale-steps='2']").click()`);
      await page.js(`playToEnd()`);
      const withHarmony = await page.js(`[amplitudeAt(${A4_HZ}, 0.6, 1.8), amplitudeAt(${C5_HZ}, 0.6, 1.8)]`);
      await page.js(`document.querySelector("[data-scale-steps='2']").click()`);
      const harmonyToLeadDb = 20 * Math.log10(withHarmony[1] / withHarmony[0]);
      console.log(`harmony, a third above A4 in C major: amplitude at A4 ${withHarmony[0].toFixed(3)}, at C5 ${withHarmony[1].toFixed(3)}, C5 ${harmonyToLeadDb.toFixed(1)} dB relative to A4 ` +
        `(harmony level 50 % is -6.0 dB); with no harmony voice: at A4 ${withoutHarmony[0].toFixed(3)}, at C5 ${withoutHarmony[1].toFixed(4)}`);
      assert(withHarmony[0] > 0.05 && Math.abs(harmonyToLeadDb + 6) < 3 && withoutHarmony[1] < 0.01 * withoutHarmony[0], "the download has energy at A4 and at C5");

      const TAIL_WINDOW = "2.217, 2.257";
      const dryTailDb = await page.js(`(async () => { setControl("reverb", 0); await playToEnd(); setControl("reverb", 50); return rmsDb(${TAIL_WINDOW}); })()`);
      const tailLevels = [];
      for (const room of await page.js(`[...byId("room").options].map(option => option.value)`)) {
        await page.js(`(async () => { byId("room").value = ${JSON.stringify(room)}; byId("room").dispatchEvent(new Event("change")); await sleep(500); })()`);
        await page.js(`playToEnd()`);
        tailLevels.push({ room, levelDb: await page.js(`rmsDb(${TAIL_WINDOW})`) });
      }
      console.log(`reverb 50 %, level 5 ms to 45 ms after the end of the tone: ${tailLevels.map(({ room, levelDb }) => `${room} ${levelDb.toFixed(1)} dB`).join(", ")}; reverb 0 %: ${dryTailDb.toFixed(1)} dB (higher is more reverb)`);
      assert(tailLevels.every(({ levelDb }) => levelDb > dryTailDb + 20), "each room gives a reverb tail");
      await page.js(`(async () => { byId("room").value = "Plate"; byId("room").dispatchEvent(new Event("change")); setControl("reverb", 15); await sleep(100); })()`);
    }
    {
      await openTake("clicks");
      await openBacking("backing-clicks");
      await page.js(`(() => { byId("tune").click(); byId("studio").click(); })()`);
      const expectedFirstClickFrame = indexOf(CLICK_SECONDS[0]) + indexOf(PATH_DELAY_SECONDS);
      const firstClickFrames = [];
      for (let run = 1; run <= 3; run++) {
        await page.js(`playToEnd()`);
        const { voiceClicks, backingClicks, offsets } = await page.js(`measureClicks()`);
        firstClickFrames.push(voiceClicks[0]);
        console.log(`sync, run ${run}: ${voiceClicks.length} voice clicks, ${backingClicks.length} backing clicks, offset backing minus voice ${offsets.map(formatMs).join(", ")} (lower is better), ` +
          `first voice click at frame ${voiceClicks[0]} of the download (expected ${expectedFirstClickFrame})`);
        assert(voiceClicks.length === CLICK_SECONDS.length && backingClicks.length === CLICK_SECONDS.length && offsets.every(offset => Math.abs(offset) <= SAMPLE_RATE / 1000), "each click of the take coincides with its click of the backing track within 1 ms");
      }
      const jitterFrames = Math.max(...firstClickFrames) - Math.min(...firstClickFrames);
      console.log(`sync: the first voice click is at frames ${firstClickFrames.join(", ")} in the 3 runs, spread ${jitterFrames} frames = ${formatMs(jitterFrames)} (lower is better)`);
      assert(jitterFrames <= 1, "the start has no jitter");

      const seekResult = await page.js(`(async () => {
        byId("play").click();
        await sleep(1300);
        const chart = byId("chart"), box = chart.getBoundingClientRect();
        chart.dispatchEvent(new MouseEvent("click", { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true }));
        await nextDownload();
        return measureClicks();
      })()`);
      console.log(`sync with a move of the playhead to the middle: ${seekResult.voiceClicks.length} voice clicks, ${seekResult.backingClicks.length} backing clicks, offsets ${seekResult.offsets.map(formatMs).join(", ")} (lower is better)`);
      assert(seekResult.voiceClicks.length >= 5 && seekResult.voiceClicks.length === seekResult.backingClicks.length && seekResult.offsets.every(offset => Math.abs(offset) <= SAMPLE_RATE / 1000),
        "after the move of the playhead, the clicks of the take and of the backing track still coincide within 1 ms");

      await page.js(`(() => { byId("studio").click(); byId("gate").click(); setControl("deEsser", 0); setControl("reverb", 0); })()`);
      await page.js(`playToEnd()`);
      const studio = await page.js(`measureClicks()`);
      console.log(`sync with studio sound on (gate off, de-esser 0 dB, reverb 0 %): ${studio.voiceClicks.length} voice clicks, offsets ${studio.offsets.map(formatMs).join(", ")} (lower is better)`);
      assert(studio.voiceClicks.length === CLICK_SECONDS.length && studio.offsets.every(offset => Math.abs(offset) <= SAMPLE_RATE / 1000), "with studio sound on, the clicks coincide within 1 ms");
      await page.js(`(() => { byId("tune").click(); byId("gate").click(); setControl("deEsser", 6); setControl("reverb", 15); byId("removeBacking").click(); })()`);
    }
    {
      const clicks = await page.js(`(() => {
        const record = byId("record");
        record.click();
        record.click();
        const disabledAfterTheFirstClick = record.disabled;
        record.removeAttribute("disabled");
        record.click();
        return { disabledAfterTheFirstClick, requests: microphoneRequests.length };
      })()`);
      const recordingStart = await page.js(`timeWhenRecordingStarts()`);
      const during = await page.js(`(() => {
        const playDisabled = byId("play").disabled;
        byId("play").removeAttribute("disabled");
        byId("play").click();
        return { playDisabled, recordLabel: byId("record").textContent, playLabel: byId("play").textContent, liveTracks: liveMicrophoneTracks(), requests: microphoneRequests.length, constraints: microphoneRequests[0] };
      })()`);
      console.log(`state, two fast clicks and one forced click on Record: ${during.requests} microphone request, ${during.liveTracks} live microphone track (Record disabled after the first click: ${clicks.disabledAfterTheFirstClick})`);
      console.log(`state, during the recording: Play is ${during.playDisabled ? "disabled" : "enabled"}; after a forced click on Play the labels are "${during.recordLabel}" and "${during.playLabel}"`);
      console.log(`microphone constraints: ${JSON.stringify(during.constraints)}`);
      assert(during.requests === 1 && during.liveTracks === 1, "two fast clicks on Record leave exactly one live microphone track");
      assert(during.playDisabled && during.recordLabel === "Stop the recording" && during.playLabel === "Play", "Play is disabled during a recording, and a forced click does nothing");
      assert(during.constraints.echoCancellation === false && during.constraints.autoGainControl === false && during.constraints.noiseSuppression === false, "the page requests the raw microphone");

      await page.js(`sleep(3000)`);
      const recordedSeconds = (await page.js(`(() => { byId("record").click(); return performance.now(); })()`) - recordingStart) / 1000;
      await waitForTake(page);
      const liveTracksAfter = await page.js(`liveMicrophoneTracks()`);
      const download = await page.js(`playToEnd()`);
      const pitchHz = await page.js(`medianPitchHz(0.3, 2.5)`);
      console.log(`recording with no backing track: about ${recordedSeconds.toFixed(3)} s between the clicks on Record, download ${download.seconds.toFixed(3)} s, ` +
        `pitch ${pitchHz.toFixed(1)} Hz (the fake microphone plays ${MICROPHONE_TONE_HZ} Hz), live microphone tracks after the stop ${liveTracksAfter}`);
      assert(Math.abs(download.seconds - recordedSeconds) < RECORDING_LENGTH_TOLERANCE_SECONDS && Math.abs(centsBetween(pitchHz, MICROPHONE_TONE_HZ)) < 10 && liveTracksAfter === 0, "the recorded take has a plausible length and the sound of the microphone");
    }
    {
      await openBacking("backing-tone");
      await page.js(`byId("record").click()`);
      const recordingStart = await page.js(`timeWhenRecordingStarts()`);
      const statusDuringRecording = await page.js(`byId("status").textContent`);
      const latencyEstimateSeconds = await readLatencyEstimateSeconds();
      await page.js(`sleep(3000)`);
      const recordedSeconds = (await page.js(`(() => { byId("record").click(); return performance.now(); })()`) - recordingStart) / 1000;
      await waitForTake(page);
      await page.js(`byId("removeBacking").click()`);
      const download = await page.js(`playToEnd()`);
      const expectedSeconds = recordedSeconds - START_LEAD_SECONDS - PATH_DELAY_SECONDS - latencyEstimateSeconds;
      console.log(`recording with a backing track: status "${statusDuringRecording}", about ${recordedSeconds.toFixed(3)} s between the clicks on Record, take ${download.seconds.toFixed(3)} s ` +
        `(expected ${expectedSeconds.toFixed(3)} s: the take starts ${START_LEAD_SECONDS} s + ${PATH_DELAY_SECONDS} s + the latency estimate ${(latencyEstimateSeconds * 1000).toFixed(1)} ms after the start of the recording), ` +
        `live microphone tracks ${await page.js(`liveMicrophoneTracks()`)}`);
      assert(statusDuringRecording.includes("headphones") && Math.abs(download.seconds - expectedSeconds) < RECORDING_LENGTH_TOLERANCE_SECONDS, "with a backing track, the recording ends correctly and the take starts at backing time 0");
    }
    {
      await page.setFiles("#file", [files["first-long"]]);
      await page.setFiles("#file", [files.a4]);
      await waitForTake(page);
      const download = await page.js(`playToEnd()`);
      const pitchHz = await page.js(`medianPitchHz(0.4, 2.0)`);
      console.log(`state, two files in fast sequence (12 s at ${FIRST_FILE_HZ} Hz, then 2.4 s at ${A4_HZ} Hz): the take plays ${download.seconds.toFixed(3)} s at ${pitchHz.toFixed(1)} Hz`);
      assert(Math.abs(download.seconds - 2.4) < 0.1 && Math.abs(centsBetween(pitchHz, A4_HZ)) < 10, "the second file is the take");
    }
    {
      await openTake("noisy");
      const thresholdDb = await page.js(`byId("gateThreshold").value`);
      await page.js(`(() => { setControl("reverb", 0); byId("gate").click(); })()`);
      await page.js(`playToEnd()`);
      const gateOff = await page.js(`[${NOISY_PAUSES.map(([start, end]) => `rmsDb(${start}, ${end})`)}, rmsDb(0.7, 1.3)]`);
      await page.js(`byId("gate").click()`);
      await page.js(`playToEnd()`);
      const gateOn = await page.js(`[${NOISY_PAUSES.map(([start, end]) => `rmsDb(${start}, ${end})`)}, rmsDb(0.7, 1.3)]`);
      console.log(`gate on a noisy take (noise -40 dBFS, threshold estimate ${thresholdDb} dB): level in the pauses ${gateOff[0].toFixed(1)} and ${gateOff[1].toFixed(1)} dB with the gate off, ` +
        `${gateOn[0].toFixed(1)} and ${gateOn[1].toFixed(1)} dB with the gate on (lower is better); level of the tone ${gateOff[2].toFixed(2)} dB off, ${gateOn[2].toFixed(2)} dB on (no change is better)`);
      assert(gateOff[0] - gateOn[0] > 20 && gateOff[1] - gateOn[1] > 20 && Math.abs(gateOn[2] - gateOff[2]) < 0.5, "the gate makes the pauses at least 20 dB quieter and does not change the tone");

      await page.js(`statusLog.length = 0`);
      await page.js(`byId("denoise").click()`);
      const analysisStarted = await page.js(`byId("denoise").disabled`);
      await waitForTake(page);
      const log = await page.js(`statusLog`);
      const denoiseSteps = log.filter(text => text.startsWith("Analysis: noise removal"));
      console.log(`DeepFilterNet on: the control is ${analysisStarted ? "disabled" : "enabled"} during the analysis, ${denoiseSteps.length} progress lines of the noise removal ("${denoiseSteps[0]}" to "${denoiseSteps.at(-1)}"), final status "${log.at(-1)}"`);
      assert(analysisStarted && denoiseSteps.length > 0 && log.at(-1).startsWith("The take is ready"), "with DeepFilterNet on, the pipeline runs again and ends");
      await page.js(`byId("gate").click()`);
      await page.js(`playToEnd()`);
      const denoisedPausesDb = await page.js(`[${NOISY_PAUSES.map(([start, end]) => `rmsDb(${start}, ${end})`)}]`);
      console.log(`DeepFilterNet on, gate off: level in the pauses ${denoisedPausesDb.map(level => level.toFixed(1)).join(" and ")} dB (without DeepFilterNet ${gateOff[0].toFixed(1)} and ${gateOff[1].toFixed(1)} dB; lower is better)`);
      await page.js(`byId("gate").click()`);
    }
    {
      await openBacking("backing-tone");
      const rowsBefore = await page.js(`takeRowCount()`);
      await page.js(`byId("record").click()`);
      await page.js(`timeWhenRecordingStarts()`);
      await page.js(`byId("record").click()`);
      await page.until(`byId("record").textContent === "Record" && !byId("record").disabled`);
      await page.sleep(500);
      const afterStop = await page.js(`({ status: byId("status").textContent, rows: takeRowCount(), liveTracks: liveMicrophoneTracks() })`);
      const rangeTexts = await page.js(`(async () => {
        const texts = [];
        byId("zoomIn").click();
        texts.push(byId("viewRange").textContent);
        await playToEnd();
        texts.push(byId("viewRange").textContent);
        byId("showAll").click();
        return texts;
      })()`);
      const pageShowsNaN = await page.js(`document.body.innerText.includes("NaN")`);
      console.log(`recording stopped at once with a backing track: status "${afterStop.status}", rows ${rowsBefore} before and ${afterStop.rows} after, ` +
        `range after Zoom in and after a playback ${JSON.stringify(rangeTexts)}, "NaN" on the page ${pageShowsNaN}, live microphone tracks ${afterStop.liveTracks}`);
      assert(afterStop.status.includes("too short") && afterStop.rows === rowsBefore && afterStop.liveTracks === 0, "a recording that is too short is not saved");
      assert(!pageShowsNaN && rangeTexts.every(text => !text.includes("NaN")), "the page shows no NaN");
      await page.js(`byId("removeBacking").click()`);
    }
    {
      await openTake("a4");
      const rowsBefore = await page.js(`takeRowCount()`);
      await page.js(`byId("record").click()`);
      const recordingStart = await page.js(`timeWhenRecordingStarts()`);
      await page.js(`sleep(1500)`);
      await page.until(`byId("readoutNote").textContent !== "–"`);
      const during = await page.js(`({ note: byId("readoutNote").textContent, tuning: byId("readoutTuning").textContent, clock: byId("readoutClock").textContent, readoutHidden: byId("readout").hidden,
        emptyHidden: byId("empty").hidden, zoomDisabled: byId("zoomIn").disabled, pauseLabel: byId("pause").textContent, cancelHidden: byId("cancelRecording").hidden })`);
      const pausedAt = await page.js(`(() => { byId("pause").click(); return performance.now(); })()`);
      const paused = await page.js(`({ pauseLabel: byId("pause").textContent, recordLabel: byId("record").textContent, status: byId("status").textContent, liveTracks: liveMicrophoneTracks(), readoutHidden: byId("readout").hidden })`);
      await page.js(`sleep(2000)`);
      const resumedAt = await page.js(`(() => { byId("pause").click(); return performance.now(); })()`);
      await page.js(`sleep(1500)`);
      const stoppedAt = await page.js(`(() => { byId("record").click(); return performance.now(); })()`);
      await waitForTake(page);
      const recordedSeconds = (stoppedAt - recordingStart - (resumedAt - pausedAt)) / 1000;
      const download = await page.js(`playToEnd()`);
      const pitchHz = await page.js(`medianPitchHz(0.3, ${download.seconds - 0.3})`);
      console.log(`pause: readout during the recording "${during.note}", "${during.tuning}", "${during.clock}"; paused: labels "${paused.pauseLabel}" and "${paused.recordLabel}", live microphone tracks ${paused.liveTracks}, status "${paused.status}"; ` +
        `recorded time without the pause ${recordedSeconds.toFixed(3)} s, take ${download.seconds.toFixed(3)} s, difference ${Math.abs(download.seconds - recordedSeconds).toFixed(3)} s (lower is better), pitch ${pitchHz.toFixed(1)} Hz, rows ${rowsBefore} before and ${await page.js(`takeRowCount()`)} after`);
      assert(!during.readoutHidden && during.emptyHidden && during.zoomDisabled && during.pauseLabel === "Pause" && !during.cancelHidden, "the live chart and its controls show during the recording");
      assert(/^[A-G][♯♭]?\d$/.test(during.note) && during.tuning.length > 0 && /^0:0[1-9]$/.test(during.clock), "the readout shows a note and the recorded time");
      assert(paused.pauseLabel === "Resume" && paused.recordLabel === "Stop the recording" && paused.liveTracks === 1 && paused.status.startsWith("The recording is paused at 0:0") && !paused.readoutHidden, "a pause keeps the microphone open");
      assert(Math.abs(download.seconds - recordedSeconds) < PAUSED_RECORDING_LENGTH_TOLERANCE_SECONDS && Math.abs(centsBetween(pitchHz, MICROPHONE_TONE_HZ)) < 10, "the take has the recorded time without the pause, and the sound of the microphone");
      assert.equal(await page.js(`byId("pause").hidden && byId("readout").hidden && liveMicrophoneTracks()`), 0, "the controls hide and the microphone stops after the stop");
    }
    {
      await openBacking("backing-tone");
      await page.js(`byId("record").click()`);
      const recordingStart = await page.js(`timeWhenRecordingStarts()`);
      const latencyEstimateSeconds = await readLatencyEstimateSeconds();
      await page.js(`sleep(1000)`);
      const pausedAt = await page.js(`(() => { byId("pause").click(); return performance.now(); })()`);
      await page.js(`sleep(500)`);
      const resumedAt = await page.js(`(() => { byId("pause").click(); return performance.now(); })()`);
      await page.js(`sleep(1000)`);
      const stoppedAt = await page.js(`(() => { byId("record").click(); return performance.now(); })()`);
      await waitForTake(page);
      await page.js(`byId("removeBacking").click()`);
      const download = await page.js(`playToEnd()`);
      const recordedSeconds = (stoppedAt - recordingStart - (resumedAt - pausedAt)) / 1000;
      const expectedSeconds = recordedSeconds - 2 * (START_LEAD_SECONDS + PATH_DELAY_SECONDS + latencyEstimateSeconds);
      console.log(`pause with a backing track: recorded time without the pause ${recordedSeconds.toFixed(3)} s, take ${download.seconds.toFixed(3)} s (expected ${expectedSeconds.toFixed(3)} s: each of the 2 segments loses the start lead, the path delay, and the latency estimate ${(latencyEstimateSeconds * 1000).toFixed(1)} ms), difference ${Math.abs(download.seconds - expectedSeconds).toFixed(3)} s (lower is better)`);
      assert(Math.abs(download.seconds - expectedSeconds) < 2 * RECORDING_LENGTH_TOLERANCE_SECONDS, "with a backing track, each of the 2 segments is aligned to the backing track");
    }
    {
      await page.js(`byId("record").click()`);
      const recordingStart = await page.js(`timeWhenRecordingStarts()`);
      await page.js(`sleep(1000)`);
      const stoppedAt = await page.js(`(() => { byId("pause").click(); byId("pause").click(); byId("record").click(); return performance.now(); })()`);
      await waitForTake(page);
      const recordedSeconds = (stoppedAt - recordingStart) / 1000;
      const download = await page.js(`playToEnd()`);
      const liveTracks = await page.js(`liveMicrophoneTracks()`);
      console.log(`Pause, Resume, and Stop in one task: recorded time ${recordedSeconds.toFixed(3)} s, take ${download.seconds.toFixed(3)} s, difference ${Math.abs(download.seconds - recordedSeconds).toFixed(3)} s (lower is better), live microphone tracks ${liveTracks}`);
      assert(Math.abs(download.seconds - recordedSeconds) < RECORDING_LENGTH_TOLERANCE_SECONDS && liveTracks === 0, "a fast Pause, Resume, and Stop keeps the audio and stops the microphone");
    }
    {
      const rowsBefore = await page.js(`takeRowCount()`);
      const playEnabledBefore = await page.js(`!byId("play").disabled`);
      await page.js(`byId("record").click()`);
      await page.js(`timeWhenRecordingStarts()`);
      await page.js(`sleep(1000)`);
      const during = await page.js(`({ liveTracks: liveMicrophoneTracks(), cancelHidden: byId("cancelRecording").hidden, cancelLabel: byId("cancelRecording").textContent })`);
      await page.js(`byId("cancelRecording").click()`);
      await page.until(`byId("record").textContent === "Record" && !byId("record").disabled`);
      await page.sleep(500);
      const after = await page.js(`({ rows: takeRowCount(), liveTracks: liveMicrophoneTracks(), status: byId("status").textContent, playEnabled: !byId("play").disabled, pauseHidden: byId("pause").hidden, cancelHidden: byId("cancelRecording").hidden, readoutHidden: byId("readout").hidden, emptyHidden: byId("empty").hidden })`);
      console.log(`cancel: ${during.liveTracks} live microphone track during the recording; after: rows ${rowsBefore} before and ${after.rows} after, live microphone tracks ${after.liveTracks}, status "${after.status}", Record enabled`);
      assert(during.liveTracks === 1 && !during.cancelHidden && during.cancelLabel === "Cancel", "Cancel shows during the recording");
      assert(after.rows === rowsBefore && after.liveTracks === 0 && after.playEnabled === playEnabledBefore && after.status === "The recording is cancelled. The page does not save it.", "a cancel saves nothing and stops the microphone");
      assert(after.pauseHidden && after.cancelHidden && after.readoutHidden && after.emptyHidden, "the recording controls hide, and the chart of the take shows again");
    }
    {
      await openTake("a4");
      await page.js(`byId("loop").click()`);
      await page.js(`byId("play").click()`);
      const firstPass = await page.js(`nextDownload()`);
      await page.sleep(300);
      const stillPlaying = await page.js(`byId("play").textContent`);
      const secondPass = await page.js(`nextDownload()`);
      await page.js(`byId("loop").click()`);
      const lastPass = await page.js(`nextDownload()`);
      await page.sleep(300);
      const afterLoopOff = await page.js(`byId("play").textContent`);
      console.log(`loop on: passes of ${firstPass.seconds.toFixed(3)} s and ${secondPass.seconds.toFixed(3)} s, the label after the first pass is "${stillPlaying}"; loop off: a third pass of ${lastPass.seconds.toFixed(3)} s, then the label is "${afterLoopOff}"`);
      assert(stillPlaying === "Pause" && Math.abs(secondPass.seconds - firstPass.seconds) < 0.1, "with Loop on, the playback starts again after its end");
      assert(afterLoopOff === "Play", "with Loop off, the playback ends");
    }
    {
      const pausedMediaPipeRequests = [];
      page.onEvent((method, params) => { if (method === "Fetch.requestPaused") pausedMediaPipeRequests.push(params.requestId); });
      await page.send("Fetch.enable", { patterns: [{ urlPattern: MEDIAPIPE_URL_PATTERN }] });
      await page.js(`byId("cam").click()`);
      await page.until(`liveCameraTracks() === 1`);
      while (!pausedMediaPipeRequests.length) await page.sleep(50);
      const textWhileLoading = await page.js(`byId("handText").textContent`);
      const liveAfterOff = await page.js(`(() => { byId("cam").click(); return liveCameraTracks(); })()`);
      await page.js(`(() => { byId("cam").click(); byId("cam").click(); byId("cam").click(); })()`);
      await page.until(`cameraStreams.length === 3`);
      await page.sleep(300);
      const liveAfterOnOffOn = await page.js(`liveCameraTracks()`);
      for (const requestId of pausedMediaPipeRequests) {
        await page.send("Fetch.fulfillRequest", { requestId, responseCode: 200, body: Buffer.from(MODULE_THAT_FAILS).toString("base64"),
          responseHeaders: [{ name: "Content-Type", value: "text/javascript" }, { name: "Access-Control-Allow-Origin", value: "*" }] });
      }
      await page.until(`byId("handText").textContent.startsWith("The hand tracker did not start")`);
      const afterFailure = await page.js(`({ liveTracks: liveCameraTracks(), checked: byId("cam").checked, text: byId("handText").textContent })`);
      await page.send("Fetch.disable");
      console.log(`hand control, the MediaPipe load held by the test: text "${textWhileLoading}", live camera tracks ${liveAfterOff} after off, ${liveAfterOnOffOn} after on, off, on; ` +
        `after the load fails: ${afterFailure.liveTracks} live camera tracks, checkbox ${afterFailure.checked ? "on" : "off"}, text "${afterFailure.text}"`);
      assert.equal(liveAfterOff, 0, "hand control off stops the camera at once, also while the model loads");
      assert.equal(liveAfterOnOffOn, 1, "on, off, on gives one live camera");
      assert(afterFailure.liveTracks === 0 && !afterFailure.checked && afterFailure.text.includes("The test blocks MediaPipe."), "a failed model load stops the camera and reports the failure");
    }
    console.log(`page problems: ${JSON.stringify(page.problems)}`);
    assert.deepEqual(page.problems, [], "the page has no errors");
  }, { args: [`--use-file-for-fake-audio-capture=${files.microphone}`, CHROME_FLAG_THAT_LETS_THE_FAKE_MICROPHONE_READ_THE_FILE] });
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log("ok");
