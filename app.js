import { SCALES, detectKey, hzToMidiNote } from "./dsp.js";
import { encodeWav } from "./wav.js";
import { TRANSPORT_TABLE, INITIAL_TRANSPORT, HAND_TABLE, INITIAL_HAND, createMachine, controlsOf } from "./transport.js";
import { createAudioEngine } from "./audio.js";
import { analyseTake, resampledTo } from "./take.js";
import { KEY_NAMES, chartNotesOf, drawChart } from "./chart.js";
import { fullView, timeAtFraction, zoomView, pinchLengthFactor, scrollView, scrollSecondsOfWheel, followPlayhead, rangeText } from "./chart-view.js";
import { LIVE_FRAME_SECONDS, readoutOf, clockText, liveViewOf, grownRange } from "./live.js";
import * as store from "./store.js";

const elementById = id => document.getElementById(id);
const PITCH_CLASS_COUNT = 12, PERCENT = 100, MILLISECONDS_PER_SECOND = 1000;
const HAND_RANGE_SEMITONES = 12, MIDDLE_FINGER_BASE_LANDMARK = 9;
const MEDIAPIPE_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const HAND_MODEL_URL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
const RAW_MICROPHONE = { echoCancellation: false, autoGainControl: false, noiseSuppression: false, channelCount: 1 };
const SAVED_CONTROLS_SELECTOR = ".controls input:not([type=file], #cam, #gateThreshold), .controls select";
const CONTROLS_SAVE_DELAY_MILLISECONDS = 500;
const PROJECT_NAME_PREFIX = "Project ", TAKE_NAME_PREFIX = "Take ";
const ZOOM_IN_LENGTH_FACTOR = 0.5, ZOOM_OUT_LENGTH_FACTOR = 2, KEY_SCROLL_VIEW_FRACTION = 0.1;
const NO_TAKE_RANGE_TEXT = "No take", PAUSED_READOUT_TEXT = "Paused";
const MINIMUM_TAKE_SECONDS = 0.1;
const CONFIRM_DISCARD_SECONDS = 5, READOUT_INTERVAL_MILLISECONDS = 100;
const TOO_SHORT_TAKE_TEXT = `The take is too short to analyse. A take must be ${MINIMUM_TAKE_SECONDS} s or longer. The page does not save it.`;
const CANCELLED_RECORDING_TEXT = "The recording is cancelled. The page does not save it.";
const DELETED_PROJECT_TEXT = "The project of this take does not exist now, so the page does not save the take.";
const UNREADABLE_AUDIO_TEXT = "The browser cannot read this audio. Try a different file.";
const HAND_READY_TEXT = "The hand tracker is ready. Move your hand up or down to move the pitch.";
function statusToneOf(text) {
  if (text.startsWith("The recording is in progress")) return "recording";
  if (text.startsWith("The recording is paused")) return "paused";
  if (text.startsWith("The recording is cancelled")) return "idle";
  if (text.startsWith("Analysis:") || text.startsWith("Permit the microphone") || text.startsWith("The recording stops") || text.startsWith("The backing track loads") || text.startsWith("The project loads")) return "busy";
  if (/failed|cannot|does not|too short|no access|did not/i.test(text)) return "error";
  if (text.startsWith("The take is ready") || text.startsWith("The backing track is ready")) return "ready";
  return "idle";
}

function showStatus(text) {
  const status = elementById("status");
  status.textContent = text;
  status.setAttribute("data-tone", statusToneOf(text));
}
const showHandText = text => elementById("handText").textContent = text;
const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());

KEY_NAMES.forEach((name, i) => elementById("key").add(new Option(name, i)));
Object.keys(SCALES).forEach(name => elementById("scale").add(new Option(name)));

const engine = await createAudioEngine();
const { audioContext } = engine;
engine.roomNames.forEach(name => elementById("room").add(new Option(name)));

const defaultControls = readControls();

let take = null, backing = null, activeRecording = null, handTracker = null, handTrackerLoad = null;
let playheadSample = 0, handShiftSemitones = 0, view = null;
let liveTrace = null, liveMidiNote = NaN, readoutShownAt = -Infinity, livePitchWorker = null, livePitchRequest = null;
let currentProject = null, takeList = [], controlsSaveTimer = null;

function nextNumberedName(prefix, names) {
  const numbers = names.filter(name => name.startsWith(prefix)).map(name => Number(name.slice(prefix.length))).filter(Number.isInteger);
  return prefix + (Math.max(0, ...numbers) + 1);
}

function savedControls() {
  return [...document.querySelectorAll(SAVED_CONTROLS_SELECTOR)];
}

function readControls() {
  return Object.fromEntries(savedControls().map(control => [control.id, control.type === "checkbox" ? control.checked : control.value]));
}

function writeControls(values) {
  for (const control of savedControls()) control[control.type === "checkbox" ? "checked" : "value"] = values[control.id];
}

const reportStoreError = error => showStatus(`The store failed (${error.message}). The page still works, but it does not save this change.`);

function persistProject(changes = {}) {
  if (!currentProject) return Promise.resolve();
  currentProject = { ...currentProject, ...changes, controls: readControls() };
  return store.saveProject(currentProject).catch(reportStoreError);
}

function cancelControlsSave() {
  const wasPending = controlsSaveTimer != null;
  clearTimeout(controlsSaveTimer);
  controlsSaveTimer = null;
  return wasPending;
}

function scheduleControlsSave() {
  cancelControlsSave();
  controlsSaveTimer = setTimeout(() => { controlsSaveTimer = null; persistProject(); }, CONTROLS_SAVE_DELAY_MILLISECONDS);
}

function showProjects(projects, currentProjectId) {
  const select = elementById("project");
  select.replaceChildren(...projects.toSorted((first, second) => first.id - second.id).map(project => new Option(project.name, project.id)));
  select.value = currentProjectId;
}

function refreshProjectList() {
  return store.listProjects().then(projects => showProjects(projects, currentProject?.id), reportStoreError);
}

function takeRow({ id, name }) {
  const row = document.createElement("li"), selectButton = document.createElement("button"), deleteButton = document.createElement("button");
  row.dataset.takeId = id;
  Object.assign(selectButton, { className: "takeName", textContent: name });
  selectButton.dataset.action = "select";
  Object.assign(deleteButton, { className: "takeDelete", textContent: "Delete" });
  deleteButton.dataset.action = "delete";
  deleteButton.setAttribute("aria-label", "Delete " + name);
  row.append(selectButton, deleteButton);
  return row;
}

function showTakes(takes) {
  takeList = takes;
  elementById("takes").replaceChildren(...takes.map(takeRow));
  elementById("noTakes").hidden = takes.length > 0;
  elementById("takeCount").textContent = String(takes.length);
  renderTransport(transport.state);
}

async function refreshTakeList() {
  const projectId = currentProject?.id;
  if (projectId == null) return;
  try {
    const takes = await store.listTakes(projectId);
    if (currentProject?.id === projectId) showTakes(takes);
  } catch (error) {
    reportStoreError(error);
  }
}

async function samplesOfStoredTake(takeId) {
  const storedTake = await store.loadTake(takeId);
  if (!storedTake) throw new Error("The take is not in the store.");
  return resampledTo(storedTake.rawSamples, storedTake.sampleRate, audioContext.sampleRate);
}

async function decodeStoredBacking(storedBacking) {
  if (!storedBacking) return null;
  try {
    return { buffer: await audioContext.decodeAudioData(storedBacking.bytes.slice(0)), name: storedBacking.name, bytes: storedBacking.bytes };
  } catch {
    return null;
  }
}

async function readProject(projectId) {
  const project = await store.loadProject(projectId);
  if (!project) throw new Error("The project is not in the store.");
  const [takes, projects, loadedBacking] = await Promise.all([store.listTakes(projectId), store.listProjects(), decodeStoredBacking(project.backing)]);
  const newestTake = takes.at(-1);
  const firstTake = newestTake && { takeId: newestTake.id, source: () => samplesOfStoredTake(newestTake.id) };
  return { project, projects, takes, backing: loadedBacking, firstTake };
}

async function createProject() {
  const names = (await store.listProjects()).map(project => project.name);
  return store.saveProject({ name: nextNumberedName(PROJECT_NAME_PREFIX, names), controls: defaultControls });
}

async function loadProjectAndDispatch(operation, findProjectId) {
  let loadedProject;
  try {
    loadedProject = await readProject(await findProjectId());
  } catch (error) {
    return transport.dispatch({ type: "projectFailed", operation, message: `The project does not load (${error.message}).` });
  }
  transport.dispatch({ type: "projectLoaded", operation, ...loadedProject });
}

async function saveNewTake(operation, rawSamples, name, projectId) {
  if (projectId == null) return [];
  let takeId;
  try {
    takeId = await store.saveTake({ projectId, name, sampleRate: audioContext.sampleRate, rawSamples: rawSamples.slice() });
  } catch (error) {
    return [`The store cannot save this take (${error.message}).`];
  }
  if (takeId == null) return [DELETED_PROJECT_TEXT];
  transport.dispatch({ type: "takeSaved", operation, takeId });
  refreshTakeList();
  return [];
}

function harmonySteps() {
  const isChromatic = SCALES[elementById("scale").value].length === PITCH_CLASS_COUNT;
  return [...document.querySelectorAll("[data-scale-steps]:checked")].map(box => Number(isChromatic ? box.dataset.chromaticSteps : box.dataset.scaleSteps));
}

function currentSettings() {
  const permittedPitchClasses = new Array(PITCH_CLASS_COUNT).fill(false);
  SCALES[elementById("scale").value].forEach(interval => permittedPitchClasses[(+elementById("key").value + interval) % PITCH_CLASS_COUNT] = true);
  return {
    permittedPitchClasses,
    correctionStrength: elementById("tune").checked ? elementById("strength").value / PERCENT : 0,
    retuneSeconds: elementById("speed").value / MILLISECONDS_PER_SECOND,
    handShiftSemitones,
    harmonySteps: harmonySteps(),
    harmonyGain: elementById("harmonyLevel").value / PERCENT,
  };
}

function showValues() {
  const show = (id, text) => elementById(id + "Out").value = text;
  ["strength", "harmonyLevel", "reverb", "voiceLevel", "backingLevel"].forEach(id => show(id, elementById(id).value + " %"));
  show("speed", elementById("speed").value + " ms");
  show("timing", elementById("timing").value + " ms");
  ["gateThreshold", "deEsser", "denoiseLimit"].forEach(id => show(id, elementById(id).value + " dB"));
}

function applyControls() {
  showValues();
  const settings = currentSettings();
  engine.routeVoice({ studioSound: elementById("studio").checked, gateOn: elementById("gate").checked });
  engine.setGateThreshold(+elementById("gateThreshold").value);
  engine.setDeEsserAmount(+elementById("deEsser").value);
  engine.setReverbAmount(elementById("reverb").value / PERCENT);
  engine.setVoiceLevel(elementById("voiceLevel").value / PERCENT / (1 + settings.harmonyGain * settings.harmonySteps.length));
  engine.setBackingLevel(elementById("backingLevel").value / PERCENT);
  engine.sendSettings(settings);
  if (transport.state.mode !== "playing") drawCurrentChart();
}

const totalSeconds = () => take.monoSamples.length / take.sampleRate;

function drawCurrentChart() {
  const isLive = activeRecording != null, liveSeconds = isLive ? engine.recordedSeconds(activeRecording) : 0, liveView = liveViewOf(liveSeconds);
  elementById("empty").hidden = !!take || isLive;
  const viewText = isLive ? `${liveSeconds.toFixed(1)} s recorded` : take ? rangeText(view, totalSeconds()) : NO_TAKE_RANGE_TEXT;
  if (elementById("viewRange").textContent !== viewText) elementById("viewRange").textContent = viewText;
  const playheadNow = transport.state.mode === "playing" ? engine.playbackPosition() : playheadSample;
  drawChart(elementById("chart"), isLive
    ? { ...currentSettings(), chartNotes: liveTrace, view: liveView, frameSeconds: LIVE_FRAME_SECONDS, playheadSeconds: liveSeconds, hideHeard: true }
    : { ...currentSettings(), chartNotes: take?.chartNotes, view, frameSeconds: take ? take.hop / take.sampleRate : 0, playheadSeconds: take ? playheadNow / take.sampleRate : 0 });
}

function showView(newView) {
  view = newView;
  drawCurrentChart();
}

function followPlayheadSample(sample) {
  if (take) view = followPlayhead(view, totalSeconds(), sample / take.sampleRate);
}

function clearTake() {
  take = null;
  view = null;
  playheadSample = 0;
  engine.setTake(null, currentSettings());
  drawCurrentChart();
}

function renderTransport(state) {
  const controls = controlsOf(state);
  const recordButton = elementById("record");
  Object.assign(recordButton, { disabled: !controls.record, textContent: controls.recordLabel });
  recordButton.setAttribute("data-recording", state.mode === "recording" || state.mode === "recordingPaused" ? "true" : "false");
  Object.assign(elementById("pause"), { hidden: !controls.pause, textContent: controls.pauseLabel });
  elementById("cancelRecording").hidden = !controls.cancelRecording;
  elementById("readout").hidden = !controls.liveChart;
  const playButton = elementById("play");
  Object.assign(playButton, { disabled: !controls.play, textContent: controls.playLabel });
  playButton.setAttribute("data-playing", state.mode === "playing" ? "true" : "false");
  const enabledBy = { open: "openTake", openBacking: "openBacking", removeBacking: "removeBacking", detect: "detectKey", project: "openProject",
    projectName: "renameProject", newProject: "newProject", deleteProject: "deleteProject", zoomIn: "changeView", zoomOut: "changeView", showAll: "changeView",
    denoise: "analysisSettings", denoiseLimit: "analysisSettings" };
  for (const [id, control] of Object.entries(enabledBy)) elementById(id).disabled = !controls[control];
  for (const row of elementById("takes").children) {
    const [selectButton, deleteButton] = row.children;
    if (+row.dataset.takeId === state.takeId) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
    selectButton.disabled = !controls.selectTake;
    deleteButton.disabled = !controls.deleteTake;
  }
}

function offerDownload(channels) {
  if (!channels[0].length) return;
  const link = elementById("download");
  URL.revokeObjectURL(link.href);
  link.href = URL.createObjectURL(new Blob([encodeWav(channels, audioContext.sampleRate)], { type: "audio/wav" }));
  link.download = "pitchbooth.wav";
  link.hidden = false;
}

async function endPlayback() {
  drawCurrentChart();
  const channels = await engine.stop();
  if (channels) offerDownload(channels);
}

async function analyseSamples(operation, rawSamples, saveName, projectId) {
  if (rawSamples.length < MINIMUM_TAKE_SECONDS * audioContext.sampleRate) return transport.dispatch({ type: "analysisFailed", operation, message: TOO_SHORT_TAKE_TEXT });
  const saveNotes = saveName == null ? [] : await saveNewTake(operation, rawSamples, saveName, projectId);
  try {
    const analysedTake = await analyseTake(rawSamples, audioContext.sampleRate, {
      denoiseEnabled: elementById("denoise").checked,
      maxNoiseReductionDb: +elementById("denoiseLimit").value,
      isCurrent: () => transport.isCurrent(operation, "analysis"),
      onProgress: text => transport.dispatch({ type: "analysisProgress", operation, text }),
    });
    if (analysedTake) transport.dispatch({ type: "analysisDone", operation, take: { ...analysedTake, notes: [...analysedTake.notes, ...saveNotes] } });
  } catch (error) {
    transport.dispatch({ type: "analysisFailed", operation, message: "The analysis of the take failed: " + error.message });
  }
}

function animatePlayback(operation) {
  if (!transport.isCurrent(operation, "playing")) return;
  followPlayheadSample(engine.playbackPosition());
  drawCurrentChart();
  requestAnimationFrame(() => animatePlayback(operation));
}

function showLivePitch({ data: pitchHz }) {
  const { operation, seconds } = livePitchRequest;
  livePitchRequest = null;
  if (transport.state.operation !== operation || transport.state.mode !== "recording") return;
  liveMidiNote = pitchHz > 0 ? hzToMidiNote(pitchHz) : NaN;
  if (pitchHz > 0) {
    Object.assign(liveTrace, grownRange(liveTrace, liveMidiNote));
    liveTrace.notes[Math.floor(seconds / LIVE_FRAME_SECONDS)] = liveMidiNote;
  }
}

function animateRecording(operation) {
  if (transport.state.operation !== operation || !controlsOf(transport.state).liveChart) return;
  const seconds = engine.recordedSeconds(activeRecording), now = performance.now();
  if (transport.state.mode !== "recording") liveMidiNote = NaN;
  else if (!livePitchRequest) {
    // ponytail: one request at a time; the animation frames during a request do not detect a pitch.
    livePitchRequest = { operation, seconds };
    livePitchWorker ??= Object.assign(new Worker(new URL("./live.js", import.meta.url), { type: "module" }), { onmessage: showLivePitch });
    livePitchWorker.postMessage({ samples: engine.readLiveSamples(activeRecording), sampleRate: audioContext.sampleRate });
  }
  if (now - readoutShownAt >= READOUT_INTERVAL_MILLISECONDS) {
    readoutShownAt = now;
    const { note, tuning } = readoutOf(liveMidiNote, currentSettings().permittedPitchClasses);
    elementById("readoutNote").textContent = note;
    elementById("readoutTuning").textContent = transport.state.mode === "recordingPaused" ? PAUSED_READOUT_TEXT : tuning;
    elementById("readoutClock").textContent = clockText(seconds);
  }
  drawCurrentChart();
  requestAnimationFrame(() => animateRecording(operation));
}

const recordingText = () => backing
  ? "The recording is in progress. Sing with the backing track. Use headphones, so that the microphone does not record the backing track."
  : "The recording is in progress. Sing now.";

const transport = createMachine(TRANSPORT_TABLE, INITIAL_TRANSPORT, {
  onChange: renderTransport,
  effectHandlers: {
    async requestMicrophone({ operation }) {
      showStatus("Permit the microphone, if the browser asks.");
      audioContext.resume();
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: RAW_MICROPHONE }); }
      catch { return transport.dispatch({ type: "microphoneDenied", operation }); }
      if (!transport.dispatch({ type: "microphoneGranted", operation, stream })) stopTracks(stream);
    },
    startRecording({ stream }) {
      activeRecording = engine.startRecording(stream, backing?.buffer);
      const base = take?.chartNotes ?? chartNotesOf([]);
      liveTrace = { notes: [], lowestNote: base.lowestNote, highestNote: base.highestNote };
      readoutShownAt = -Infinity;
      showStatus(recordingText());
      animateRecording(transport.state.operation);
    },
    pauseRecording() {
      engine.pauseRecording(activeRecording, +elementById("timing").value);
      showStatus(`The recording is paused at ${clockText(engine.recordedSeconds(activeRecording))}. Select Resume to continue, or select Stop the recording to keep the take.`);
    },
    resumeRecording() {
      engine.resumeRecording(activeRecording);
      showStatus(recordingText());
    },
    cancelRecording() {
      if (activeRecording) engine.cancelRecording(activeRecording);
      activeRecording = null;
      showStatus(CANCELLED_RECORDING_TEXT);
      drawCurrentChart();
    },
    async finishRecording({ operation, saveName, projectId }) {
      const recording = activeRecording;
      activeRecording = null;
      showStatus("The recording stops.");
      drawCurrentChart();
      let rawSamples;
      try { rawSamples = await engine.finishRecording(recording, +elementById("timing").value); }
      catch (error) { return transport.dispatch({ type: "analysisFailed", operation, message: `The recording did not stop correctly (${error.message}).` }); }
      analyseSamples(operation, rawSamples, saveName, projectId);
    },
    async analyse({ operation, source, saveName, projectId }) {
      showStatus("Analysis: the audio loads.");
      let rawSamples;
      try { rawSamples = await source(); }
      catch (error) { return transport.dispatch({ type: "analysisFailed", operation, message: error.message }); }
      analyseSamples(operation, rawSamples, saveName, projectId);
    },
    showStatus: ({ text }) => showStatus(text),
    installTake({ take: analysedTake }) {
      take = { ...analysedTake, chartNotes: chartNotesOf(analysedTake.pitchHz) };
      const { monoSamples, sampleRate, pitchHz, hop, markPositions } = take;
      engine.setTake({ monoSamples, sampleRate, pitchHz, hop, markPositions }, currentSettings());
      elementById("gateThreshold").value = Math.round(take.gateThresholdDb);
      playheadSample = 0;
      view = fullView(totalSeconds());
      applyControls();
      const readyText = take.chartNotes.hasSungNotes ? "The take is ready. Play it, and change the controls while it plays." : "The take has no sung notes. Record again, nearer to the microphone.";
      showStatus([readyText, ...take.notes].join(" "));
    },
    reportAnalysisFailure: ({ message }) => showStatus(message),
    startPlayback({ operation }) {
      engine.play({ operation, fromSample: playheadSample, takeLength: take?.monoSamples.length ?? 0, backingBuffer: backing?.buffer });
      animatePlayback(operation);
    },
    stopPlayback() {
      playheadSample = Math.round(Math.min(engine.playbackPosition(), take?.monoSamples.length ?? 0));
      endPlayback();
    },
    finishPlayback() {
      playheadSample = 0;
      followPlayheadSample(playheadSample);
      endPlayback();
    },
    movePlayhead({ sample }) {
      playheadSample = Math.round(sample);
      drawCurrentChart();
    },
    async loadBacking({ operation, file }) {
      showStatus("The backing track loads.");
      try {
        const bytes = await file.arrayBuffer();
        const buffer = await audioContext.decodeAudioData(bytes.slice(0));
        transport.dispatch({ type: "backingLoaded", operation, backing: { buffer, name: file.name, bytes } });
      } catch {
        transport.dispatch({ type: "backingFailed", operation });
      }
    },
    installBacking({ backing: loadedBacking }) {
      showBacking(loadedBacking);
      showStatus("The backing track is ready. It plays with the take, and during a recording.");
      persistProject({ backing: { name: loadedBacking.name, bytes: loadedBacking.bytes } });
    },
    forgetBacking() {
      showBacking(null);
      persistProject({ backing: null });
    },
    saveControlsNow() {
      if (cancelControlsSave()) persistProject();
    },
    loadProject: ({ operation, projectId }) => loadProjectAndDispatch(operation, async () => projectId ?? (await store.listProjects())[0]?.id ?? await createProject()),
    createProject: ({ operation }) => loadProjectAndDispatch(operation, createProject),
    deleteProject: ({ operation, projectId }) => loadProjectAndDispatch(operation, async () => {
      cancelControlsSave();
      await store.deleteProject(projectId);
      transport.dispatch({ type: "projectDeleted", operation });
      return (await store.listProjects())[0]?.id ?? await createProject();
    }),
    async renameProject({ name }) {
      await persistProject({ name });
      refreshProjectList();
    },
    installProject({ project, projects, takes, backing: storedBacking }) {
      cancelControlsSave();
      currentProject = project;
      clearTake();
      showBacking(storedBacking);
      writeControls({ ...defaultControls, ...project.controls });
      selectRoom();
      elementById("projectName").value = project.name;
      showProjects(projects, project.id);
      showTakes(takes);
      applyControls();
      showStatus(takes.length ? "The project loads its newest take." : "The project is ready. Record a take, or open an audio file.");
    },
    forgetProject({ projectId }) {
      currentProject = null;
      clearTake();
      showTakes([]);
      elementById("projectName").value = "";
      [...elementById("project").options].find(option => +option.value === projectId)?.remove();
    },
    reportProjectFailure({ message }) {
      showStatus(message);
      elementById("project").value = currentProject?.id ?? "";
    },
    forgetTake() {
      clearTake();
      showStatus("The take is removed.");
    },
    async deleteStoredTake({ takeId }) {
      try { await store.deleteTake(takeId); }
      catch (error) { reportStoreError(error); }
      refreshTakeList();
    },
    reportBackingFailure: () => showStatus("The browser cannot read this backing track. Try a different file."),
    reportMicrophoneDenied: () => showStatus("The browser has no access to the microphone. Permit the microphone, then record again."),
  },
});

const loadTakeFromSamples = (readRawMonoSamples, event) => transport.dispatch({ ...event, source: readRawMonoSamples });

async function decodedFirstChannel(file) {
  try { return (await audioContext.decodeAudioData(await file.arrayBuffer())).getChannelData(0); }
  catch { throw new Error(UNREADABLE_AUDIO_TEXT); }
}

const openTakeFile = file => loadTakeFromSamples(() => decodedFirstChannel(file), { type: "openTake", takeName: file.name });

function showBacking(shownBacking) {
  backing = shownBacking;
  elementById("backingName").textContent = backing ? backing.name : "No backing track";
}

function setHandShift(semitones) {
  const newShiftSemitones = semitones ?? 0;
  if (newShiftSemitones === handShiftSemitones) return;
  handShiftSemitones = newShiftSemitones;
  elementById("level").style.top = 50 - handShiftSemitones / HAND_RANGE_SEMITONES * 50 + "%";
  engine.sendSettings(currentSettings());
  if (transport.state.mode !== "playing") drawCurrentChart();
}

function animateHandTracking(operation) {
  if (!hand.isCurrent(operation, "on")) return;
  trackHand();
  requestAnimationFrame(() => animateHandTracking(operation));
}

function trackHand() {
  const video = elementById("video");
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const landmarks = handTracker.detectForVideo(video, performance.now()).landmarks[0];
  const semitones = landmarks ? Math.max(-1, Math.min(1, (0.5 - landmarks[MIDDLE_FINGER_BASE_LANDMARK].y) * 2)) * HAND_RANGE_SEMITONES : null;
  setHandShift(semitones);
  showHandText(semitones == null ? "No hand is in view. The pitch does not move."
    : `Your hand moves the pitch ${semitones >= 0 ? "up" : "down"} ${Math.abs(semitones).toFixed(1)} semitones.`);
}

function loadHandTracker() {
  handTrackerLoad ??= import(MEDIAPIPE_URL + "/vision_bundle.mjs").then(async mediapipe => mediapipe.HandLandmarker.createFromOptions(
    await mediapipe.FilesetResolver.forVisionTasks(MEDIAPIPE_URL + "/wasm"),
    { baseOptions: { modelAssetPath: HAND_MODEL_URL, delegate: "GPU" }, runningMode: "VIDEO", numHands: 1 }));
  handTrackerLoad.catch(() => handTrackerLoad = null);
  return handTrackerLoad;
}

const renderHand = state => elementById("cam").checked = state.mode !== "off";

const hand = createMachine(HAND_TABLE, INITIAL_HAND, {
  onChange: renderHand,
  effectHandlers: {
    async startTracker({ operation }) {
      showHandText("The hand tracker starts.");
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 } });
        if (!hand.dispatch({ type: "cameraOpened", operation, stream })) return stopTracks(stream);
        hand.dispatch({ type: "trackerReady", operation, tracker: await loadHandTracker() });
      } catch (error) {
        hand.dispatch({ type: "trackerFailed", operation, message: error.message });
      }
    },
    showCamera({ stream }) {
      elementById("video").srcObject = stream;
    },
    useTracker({ tracker }) {
      handTracker = tracker;
      elementById("video").play();
      showHandText(HAND_READY_TEXT);
      animateHandTracking(hand.state.operation);
    },
    stopTracker() {
      stopTracks(elementById("video").srcObject);
      elementById("video").srcObject = null;
      setHandShift(0);
      showHandText("Hand control is off.");
    },
    reportTrackerFailure: ({ message }) => showHandText("The hand tracker did not start: " + message),
  },
});

engine.onPlaybackEnded(operation => transport.dispatch({ type: "playbackEnded", operation, loop: elementById("loop").checked }));

elementById("record").onclick = () => transport.dispatch({ type: "record", takeName: nextNumberedName(TAKE_NAME_PREFIX, takeList.map(listedTake => listedTake.name)) });
elementById("pause").onclick = () => transport.dispatch({ type: transport.state.mode === "recordingPaused" ? "resumeRecording" : "pauseRecording" });
elementById("cancelRecording").onclick = () => {
  const seconds = activeRecording ? engine.recordedSeconds(activeRecording) : 0;
  if (seconds < CONFIRM_DISCARD_SECONDS || confirm(`Discard this recording of ${clockText(seconds)}?`)) transport.dispatch({ type: "cancelRecording" });
};
elementById("play").onclick = () => transport.dispatch({ type: "play" });
elementById("open").onclick = () => elementById("file").click();
elementById("openBacking").onclick = () => elementById("backingFile").click();
elementById("removeBacking").onclick = () => transport.dispatch({ type: "removeBacking" });

function takeChosenFile(input, useFile) {
  input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (file) useFile(file);
  };
}
takeChosenFile(elementById("file"), openTakeFile);
takeChosenFile(elementById("backingFile"), file => transport.dispatch({ type: "openBacking", file }));

elementById("chart").onclick = event => {
  if (controlsOf(transport.state).seek) transport.dispatch({ type: "seek", sample: timeAtFraction(view, event.offsetX / event.target.clientWidth) * take.sampleRate });
};

const zoomAroundCenter = lengthFactor => showView(zoomView(view, totalSeconds(), lengthFactor, timeAtFraction(view, 0.5)));
elementById("zoomIn").onclick = () => zoomAroundCenter(ZOOM_IN_LENGTH_FACTOR);
elementById("zoomOut").onclick = () => zoomAroundCenter(ZOOM_OUT_LENGTH_FACTOR);
elementById("showAll").onclick = () => showView(fullView(totalSeconds()));

const sidewaysPixelsOf = event => event.shiftKey ? event.deltaX || event.deltaY : Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : 0;

elementById("chart").addEventListener("wheel", event => {
  if (!controlsOf(transport.state).changeView) return;
  const chartWidth = event.target.clientWidth, sidewaysPixels = sidewaysPixelsOf(event);
  if (event.ctrlKey) showView(zoomView(view, totalSeconds(), pinchLengthFactor(event.deltaY), timeAtFraction(view, event.offsetX / chartWidth)));
  else if (sidewaysPixels) showView(scrollView(view, totalSeconds(), scrollSecondsOfWheel(view, sidewaysPixels, chartWidth)));
  else return;
  event.preventDefault();
}, { passive: false });

elementById("chart").onkeydown = event => {
  const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!controlsOf(transport.state).changeView || !direction) return;
  event.preventDefault();
  showView(scrollView(view, totalSeconds(), direction * KEY_SCROLL_VIEW_FRACTION * (view.end - view.start)));
};

elementById("project").onchange = () => transport.dispatch({ type: "openProject", projectId: +elementById("project").value });
elementById("newProject").onclick = () => transport.dispatch({ type: "newProject" });
elementById("deleteProject").onclick = () => {
  if (confirm(`Delete the project "${currentProject.name}" and all its takes?`)) transport.dispatch({ type: "deleteProject" });
};
elementById("projectName").onchange = () => {
  const name = elementById("projectName").value.trim();
  if (name) transport.dispatch({ type: "renameProject", name });
  else elementById("projectName").value = currentProject.name;
};

elementById("takes").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  const takeId = +button.closest("li").dataset.takeId;
  if (button.dataset.action === "delete") transport.dispatch({ type: "deleteTake", takeId });
  else loadTakeFromSamples(() => samplesOfStoredTake(takeId), { type: "selectTake", takeId });
};

elementById("detect").onclick = () => {
  elementById("key").value = detectKey(take.pitchHz);
  elementById("scale").value = "Major";
  applyControls();
  scheduleControlsSave();
  const key = +elementById("key").value;
  showStatus(`The take is in ${KEY_NAMES[key]} major. ${KEY_NAMES[(key + 9) % PITCH_CLASS_COUNT]} minor has the same notes.`);
};

elementById("cam").onchange = () => {
  hand.dispatch({ type: elementById("cam").checked ? "enable" : "disable" });
  renderHand(hand.state);
};

function selectRoom() {
  engine.selectRoom(elementById("room").value).catch(() => showStatus("The room does not load. The reverb keeps the room before it."));
}
elementById("room").onchange = selectRoom;

for (const analysisSetting of [elementById("denoise"), elementById("denoiseLimit")]) {
  analysisSetting.addEventListener("change", () => loadTakeFromSamples(async () => take.rawSamples, { type: "reanalyse" }));
}
document.querySelectorAll(".controls input:not([type=file], #cam), .controls select:not(#room)").forEach(control => control.addEventListener("input", applyControls));
savedControls().forEach(control => control.addEventListener("input", scheduleControlsSave));
addEventListener("resize", () => transport.state.mode === "playing" || drawCurrentChart());
renderTransport(transport.state);
applyControls();
transport.dispatch({ type: "openProject", projectId: null });
