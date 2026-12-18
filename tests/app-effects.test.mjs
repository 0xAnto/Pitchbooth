import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const SAMPLE_RATE = 48000, WAIT_LIMIT_MILLISECONDS = 5000;
const STORE_FUNCTIONS = ["listProjects", "saveProject", "loadProject", "deleteProject", "listTakes", "saveTake", "loadTake", "deleteTake"];
const MEDIAPIPE_HOST = "https://cdn.jsdelivr.net/";
const dataUrlOf = source => "data:text/javascript," + encodeURIComponent(source);
const FAKE_MODULES_OF_PAGE = {
  "./audio.js": dataUrlOf("export const createAudioEngine = async () => globalThis.fakePage.engine;"),
  "./store.js": dataUrlOf(STORE_FUNCTIONS.map(name => `export const ${name} = (...parameters) => globalThis.fakePage.store.${name}(...parameters);`).join("\n")),
};
const FAKE_MEDIAPIPE_MODULE = dataUrlOf(`export const FilesetResolver = { forVisionTasks: async () => ({}) };
export const HandLandmarker = { createFromOptions: () => globalThis.fakePage.handModelLoad.promise };`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const isImportOfPage = context.parentURL?.startsWith("file:") && new URL(context.parentURL).pathname.endsWith("/app.js");
    if (isImportOfPage && FAKE_MODULES_OF_PAGE[specifier]) return { url: FAKE_MODULES_OF_PAGE[specifier], shortCircuit: true };
    if (specifier.startsWith(MEDIAPIPE_HOST)) return { url: FAKE_MEDIAPIPE_MODULE, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(isDone, description) {
  for (let waited = 0; !isDone(); waited++) {
    if (waited > WAIT_LIMIT_MILLISECONDS) throw new Error("timeout: " + description);
    await sleep(1);
  }
}
function deferred() {
  const parts = {};
  parts.promise = new Promise((resolve, reject) => Object.assign(parts, { resolve, reject }));
  return parts;
}
function toneSamples(seconds, frequencyHz = 220) {
  return Float32Array.from({ length: Math.round(seconds * SAMPLE_RATE) }, (_, i) => 0.3 * Math.sin(2 * Math.PI * frequencyHz * i / SAMPLE_RATE));
}

class FakeOption {
  constructor(text, value) { this.text = text; this.value = String(value ?? text); }
  remove() { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); }
}

function fakeElement(properties) {
  return {
    value: "", checked: false, disabled: false, hidden: false, textContent: "", style: {}, dataset: {}, attributes: {}, children: [], clientWidth: 1000, clientHeight: 340,
    get options() { return this.children; },
    add(option) { option.parentElement = this; this.children.push(option); },
    replaceChildren(...children) { children.forEach(child => child.parentElement = this); this.children = children; },
    append(...children) { children.forEach(child => child.parentElement = this); this.children.push(...children); },
    addEventListener() {},
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    closest(tagName) {
      for (let element = this; element; element = element.parentElement) if (element.tagName === tagName.toUpperCase()) return element;
      return null;
    },
    getContext: () => new Proxy({}, { get: () => () => {} }),
    play() {},
    ...properties,
  };
}

const INITIAL_PROPERTIES = {
  key: { value: "0" }, scale: { value: "Chromatic" }, tune: { checked: true }, strength: { value: "100" }, speed: { value: "40" }, harmonyLevel: { value: "50" },
  studio: { checked: true }, gate: { checked: true }, gateThreshold: { value: "-50" }, deEsser: { value: "6" }, room: { value: "Plate" }, reverb: { value: "15" },
  denoiseLimit: { value: "12" }, voiceLevel: { value: "100" }, backingLevel: { value: "80" }, timing: { value: "0" }, video: { srcObject: null, readyState: 0 },
};

function fakeStream(kind) {
  const track = { kind, readyState: "live", stop() { this.readyState = "ended"; }, getSettings: () => ({}) };
  return { getTracks: () => [track], getAudioTracks: () => kind === "audio" ? [track] : [], isLive: () => track.readyState === "live" };
}

function fakeStore(page) {
  const projects = new Map(), takes = new Map();
  let lastId = 100, clock = 100;
  const storeFunction = (name, work) => async (...parameters) => {
    await null;
    if (page.failingStoreFunctions.has(name)) throw new Error(`The fake store refuses ${name}.`);
    return work(...parameters);
  };
  return {
    projects, takes,
    listProjects: storeFunction("listProjects", () => [...projects.values()].sort((first, second) => second.updated - first.updated).map(({ id, name, updated }) => ({ id, name, updated }))),
    saveProject: storeFunction("saveProject", project => { const id = project.id ?? ++lastId; projects.set(id, { ...project, id, updated: ++clock }); return id; }),
    loadProject: storeFunction("loadProject", id => projects.get(id)),
    deleteProject: storeFunction("deleteProject", id => {
      projects.delete(id);
      for (const [takeId, take] of takes) if (take.projectId === id) takes.delete(takeId);
      page.onProjectDeleted?.();
    }),
    listTakes: storeFunction("listTakes", projectId => [...takes.values()].filter(take => take.projectId === projectId).map(({ id, name, created }) => ({ id, projectId, name, created }))),
    saveTake: storeFunction("saveTake", take => {
      page.takeSaves.push({ projectId: take.projectId, name: take.name, sampleCount: take.rawSamples.length });
      if (!projects.has(take.projectId)) return null;
      const id = ++lastId;
      takes.set(id, { ...take, id, created: ++clock });
      return id;
    }),
    loadTake: storeFunction("loadTake", id => takes.get(id)),
    deleteTake: storeFunction("deleteTake", id => { takes.delete(id); }),
  };
}

function fakeEngine(page) {
  return {
    audioContext: { sampleRate: SAMPLE_RATE, resume: async () => {}, decodeAudioData: () => page.decodeAudio() },
    roomNames: ["Plate"],
    setTake: take => page.installedTake = take,
    sendSettings() {}, onPlaybackEnded() {}, routeVoice() {}, selectRoom: async () => {}, play() {}, playbackPosition: () => 0, stop: async () => null,
    startRecording: stream => ({ stream }),
    finishRecording: () => page.finishRecording(),
    pauseRecording() {}, resumeRecording() {}, cancelRecording: recording => page.cancelledRecordings.push(recording), recordedSeconds: () => 0, readLiveSamples: () => new Float32Array(4096),
    setVoiceLevel() {}, setBackingLevel() {}, setReverbAmount() {}, setGateThreshold() {}, setDeEsserAmount() {},
  };
}

let scenarioCount = 0;
async function openFakePage(prepareStore = () => {}) {
  const elements = {};
  const page = {
    problems: [], takeSaves: [], cancelledRecordings: [], cameraStreams: [], microphoneStreams: [], failingStoreFunctions: new Set(), handModelLoad: deferred(), installedTake: undefined,
    byId: id => elements[id] ??= fakeElement({ id, ...INITIAL_PROPERTIES[id] }),
    liveCameraCount: () => page.cameraStreams.filter(stream => stream.isLive()).length,
    takeRowIds: () => page.byId("takes").children.map(row => +row.dataset.takeId),
    clickTakeRow: takeId => page.byId("takes").onclick({ target: page.byId("takes").children.find(row => +row.dataset.takeId === takeId).children[0] }),
    isIdle: () => !page.byId("record").disabled && page.byId("record").textContent === "Record",
    status: () => page.byId("status").textContent,
    setCamera: isOn => { page.byId("cam").checked = isOn; page.byId("cam").onchange(); },
  };
  page.engine = fakeEngine(page);
  page.store = fakeStore(page);
  prepareStore(page.store);
  globalThis.fakePage = page;
  globalThis.document = { getElementById: page.byId, querySelectorAll: () => [], createElement: tagName => fakeElement({ tagName: tagName.toUpperCase() }) };
  Object.assign(globalThis, {
    Option: FakeOption, devicePixelRatio: 1, getComputedStyle: () => ({ getPropertyValue: () => "" }), requestAnimationFrame: () => 0, // Only the live chart gets a fake Worker. The other Workers fail as in plain Node, so that the analysis uses its fallbacks.
    Worker: class { constructor(url) { if (!String(url).endsWith("/live.js")) throw new ReferenceError("Worker is not defined"); } postMessage() {} },
    addEventListener() {}, confirm: () => true, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async constraints => {
    const stream = fakeStream(constraints.video ? "video" : "audio");
    (constraints.video ? page.cameraStreams : page.microphoneStreams).push(stream);
    return stream;
  } } } });
  await import(new URL(`../app.js?scenario=${++scenarioCount}`, import.meta.url));
  await until(page.isIdle, "the first project loads");
  return page;
}

process.on("unhandledRejection", error => globalThis.fakePage.problems.push("unhandled rejection: " + (error?.message ?? error)));

const twoProjectsWithOneTake = store => {
  store.projects.set(2, { id: 2, name: "Project 2", controls: {}, updated: 1 });
  store.projects.set(1, { id: 1, name: "Project 1", controls: {}, updated: 2 });
  store.takes.set(10, { id: 10, projectId: 1, name: "Take 1", sampleRate: SAMPLE_RATE, rawSamples: toneSamples(1), created: 1 });
};

const scenarios = [
  ["bug 1, hand control off while the model loads", async () => {
    const page = await openFakePage();
    page.setCamera(true);
    await until(() => page.liveCameraCount() === 1, "the camera opens");
    await sleep(10);
    const textWhileLoading = page.byId("handText").textContent;
    page.setCamera(false);
    const liveAfterOff = page.liveCameraCount();
    page.setCamera(true);
    page.setCamera(false);
    page.setCamera(true);
    await until(() => page.cameraStreams.length === 3, "two more camera requests end");
    await sleep(10);
    const liveAfterOnOffOn = page.liveCameraCount();
    page.handModelLoad.reject(new Error("The test blocks MediaPipe."));
    await until(() => page.byId("handText").textContent.startsWith("The hand tracker did not start"), "the failure text shows");
    const liveAfterFailure = page.liveCameraCount();
    assert.equal(liveAfterOff, 0, "hand control off stops the camera at once, also while the model loads");
    assert.equal(liveAfterOnOffOn, 1, "on, off, on gives one live camera");
    assert.equal(liveAfterFailure, 0, "a model load that fails stops the camera");
    assert.equal(page.byId("cam").checked, false);
    return `text "${textWhileLoading}"; live cameras: ${liveAfterOff} after off, ${liveAfterOnOffOn} after on, off, on, ${liveAfterFailure} after the failure ("${page.byId("handText").textContent}")`;
  }],
  ["bug 2, a file decoded after a project switch", async () => {
    const page = await openFakePage(twoProjectsWithOneTake);
    const slowDecode = deferred();
    page.decodeAudio = () => slowDecode.promise;
    page.byId("file").files = [{ name: "long.wav", arrayBuffer: async () => new ArrayBuffer(8) }];
    page.byId("file").onchange();
    await sleep(10);
    page.clickTakeRow(10);
    await until(() => page.isIdle() && page.status().startsWith("The take is ready"), "the stored take is ready");
    page.byId("project").value = "2";
    page.byId("project").onchange();
    await until(() => page.isIdle() && page.byId("projectName").value === "Project 2", "project 2 is open");
    slowDecode.resolve({ getChannelData: () => toneSamples(1) });
    await until(() => page.takeSaves.length === 1, "the file take is saved");
    const [save] = page.takeSaves;
    assert.equal(save.projectId, 1, "the file take goes to the project in which the user opened the file");
    assert.deepEqual(page.takeRowIds(), [], "the take list of project 2 stays empty");
    return `the file "long.wav" was opened in project 1, decoded while project 2 is open, and saved in project ${save.projectId}; rows of project 2: ${page.takeRowIds().length}`;
  }],
  ["bug 5, a project delete, then a store failure", async () => {
    const page = await openFakePage(twoProjectsWithOneTake);
    const rowsBefore = page.takeRowIds().length;
    page.onProjectDeleted = () => page.failingStoreFunctions.add("listProjects");
    page.byId("deleteProject").onclick();
    await until(() => page.isIdle() && page.status().startsWith("The project does not load"), "the load after the delete fails");
    const state = {
      deleteEnabled: !page.byId("deleteProject").disabled, nameEnabled: !page.byId("projectName").disabled, rows: page.takeRowIds().length,
      options: page.byId("project").options.map(option => option.text), playEnabled: !page.byId("play").disabled, zoomEnabled: !page.byId("zoomIn").disabled,
    };
    assert(!state.deleteEnabled && !state.nameEnabled, "Delete project and the name field are disabled for the deleted project");
    assert.equal(state.rows, 0, "the takes of the deleted project are not in the list");
    assert.deepEqual(state.options, ["Project 2"], "the selector does not offer the deleted project");
    assert(!state.playEnabled && !state.zoomEnabled && page.installedTake === null, "the take of the deleted project is gone");
    return `rows ${rowsBefore} before; after: status "${page.status()}", Delete project enabled ${state.deleteEnabled}, name field enabled ${state.nameEnabled}, rows ${state.rows}, ` +
      `selector ${JSON.stringify(state.options)}, Play enabled ${state.playEnabled}`;
  }],
  ["bug 6, a recording that does not stop correctly", async () => {
    const page = await openFakePage();
    page.finishRecording = async () => { throw new Error("the tap does not answer"); };
    page.byId("record").onclick();
    await until(() => page.byId("record").textContent === "Stop the recording", "the recording starts");
    page.byId("record").onclick();
    await until(page.isIdle, "the page is idle again");
    assert.match(page.status(), /did not stop correctly \(the tap does not answer\)/);
    assert.equal(page.takeSaves.length, 0);
    return `status "${page.status()}", Record enabled ${!page.byId("record").disabled}, saved takes ${page.takeSaves.length}`;
  }],
  ["bug 7, a recording that is too short", async () => {
    const page = await openFakePage();
    const record = async samples => {
      page.finishRecording = async () => samples;
      page.byId("record").onclick();
      await until(() => page.byId("record").textContent === "Stop the recording", "the recording starts");
      page.byId("record").onclick();
      await until(() => page.isIdle() && !page.status().startsWith("The recording stops"), "the page is idle again");
      await sleep(10);
      return { status: page.status(), saves: page.takeSaves.length, rows: page.takeRowIds().length, installed: page.installedTake != null, range: page.byId("viewRange").textContent };
    };
    const empty = await record(new Float32Array(0));
    const justTooShort = await record(toneSamples(0.099));
    const longEnough = await record(toneSamples(0.1));
    for (const tooShort of [empty, justTooShort]) {
      assert(tooShort.status.includes("too short") && tooShort.saves === 0 && tooShort.rows === 0 && !tooShort.installed && !tooShort.range.includes("NaN"), "a recording that is too short is not saved and not installed");
    }
    assert(longEnough.saves === 1 && longEnough.rows === 1 && longEnough.installed && !longEnough.range.includes("NaN"), "a recording of the minimum length is saved and installed");
    return `0 samples: status "${empty.status}", saves ${empty.saves}, rows ${empty.rows}, installed ${empty.installed}, range "${empty.range}"; ` +
      `0.099 s: saves ${justTooShort.saves}, installed ${justTooShort.installed}; 0.1 s: saves ${longEnough.saves}, rows ${longEnough.rows}, installed ${longEnough.installed}, range "${longEnough.range}"`;
  }],
  ["a cancelled recording", async () => {
    const page = await openFakePage(twoProjectsWithOneTake);
    const rowsBefore = page.takeRowIds().length;
    page.byId("record").onclick();
    await until(() => page.byId("record").textContent === "Stop the recording", "the recording starts");
    const pauseShows = !page.byId("pause").hidden, cancelShows = !page.byId("cancelRecording").hidden;
    page.byId("pause").onclick();
    assert.equal(page.byId("pause").textContent, "Resume");
    assert.match(page.status(), /^The recording is paused at 0:00\./);
    page.byId("cancelRecording").onclick();
    assert(page.isIdle(), "Record is enabled again");
    assert.equal(page.cancelledRecordings.length, 1, "the engine discards the recording");
    assert.equal(page.takeSaves.length, 0);
    assert.equal(page.takeRowIds().length, rowsBefore);
    assert(page.byId("pause").hidden && page.byId("cancelRecording").hidden && page.byId("readout").hidden, "the recording controls hide");
    assert.match(page.status(), /^The recording is cancelled\. The page does not save it\.$/);
    return `Pause shown ${pauseShows}, Cancel shown ${cancelShows}; after the cancel: status "${page.status()}", saved takes ${page.takeSaves.length}, rows ${page.takeRowIds().length}`;
  }],
];

let failures = 0;
for (const [name, runScenario] of scenarios) {
  try {
    const report = await runScenario();
    assert.deepEqual(globalThis.fakePage.problems, [], "the page has no errors");
    console.log(`pass  ${name}: ${report}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name}: ${error.message}; page problems ${JSON.stringify(globalThis.fakePage?.problems)}`);
  }
}
console.log(failures ? `${failures} scenarios FAIL` : "ok");
process.exit(failures ? 1 : 0);
