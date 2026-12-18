import assert from "node:assert/strict";
import {
  TRANSPORT_MODES, TRANSPORT_EVENTS, INITIAL_TRANSPORT, TRANSPORT_TABLE,
  HAND_MODES, HAND_EVENTS, INITIAL_HAND, HAND_TABLE,
  transition, createMachine, controlsOf,
} from "../transport.js";

const RESULT_EVENTS = new Set(["microphoneGranted", "microphoneDenied", "analysisProgress", "takeSaved", "analysisDone", "analysisFailed", "playbackEnded",
  "backingLoaded", "backingFailed", "projectDeleted", "projectLoaded", "projectFailed", "cameraOpened", "trackerReady", "trackerFailed"]);
const CURRENT_OPERATION = 5, OLD_OPERATION = 4;
const FIELDS_OF_EVENT = {
  projectLoaded: { project: { id: 3 }, projects: [], takes: [], backing: null, firstTake: { takeId: 7, source: "newest take" } },
  takeSaved: { takeId: 7 },
};

function eventOf(type, operation) {
  return RESULT_EVENTS.has(type) ? { type, operation, ...FIELDS_OF_EVENT[type] } : { type, ...FIELDS_OF_EVENT[type] };
}

function checkEveryStateAgainstEveryEvent(name, modes, events, table, dataCases) {
  assert.deepEqual(Object.keys(table).sort(), [...modes].sort(), `${name}: the table has one row for each state, and no other row`);
  for (const [mode, row] of Object.entries(table)) {
    for (const type of Object.keys(row)) assert(events.includes(type), `${name}: the table uses the defined event "${type}" in "${mode}"`);
  }
  const counts = { defined: 0, ignored: 0, oldOperationIgnored: 0 };
  for (const mode of modes) for (const data of dataCases) for (const type of events) {
    const state = { ...data, mode, operation: CURRENT_OPERATION };
    const operations = RESULT_EVENTS.has(type) ? [CURRENT_OPERATION, OLD_OPERATION] : [undefined];
    for (const operation of operations) {
      const result = transition(table, state, eventOf(type, operation));
      assert(modes.includes(result.state.mode), `${name}: ${mode} + ${type} gives a defined state`);
      if (!result.accepted) {
        assert(result.state === state && result.effects.length === 0, `${name}: ${mode} + ${type} that is not permitted does nothing`);
        counts.ignored++;
        if (operation === OLD_OPERATION) counts.oldOperationIgnored++;
        continue;
      }
      assert(operation !== OLD_OPERATION, `${name}: ${mode} + ${type} from an old operation is ignored`);
      assert(table[mode][type], `${name}: ${mode} + ${type} is accepted only when the table defines it`);
      const nextOperation = result.state.operation;
      assert(nextOperation === CURRENT_OPERATION || nextOperation === CURRENT_OPERATION + 1, `${name}: ${mode} + ${type} keeps the operation or starts the next one`);
      for (const effect of result.effects) {
        if ("operation" in effect) assert.equal(effect.operation, nextOperation, `${name}: the effect ${effect.type} carries the id of the new operation`);
      }
      counts.defined++;
    }
  }
  return counts;
}

function describeTable(table, sampleData) {
  const lines = [];
  for (const [mode, row] of Object.entries(table)) {
    for (const type of Object.keys(row)) {
      const results = sampleData.map(data => transition(table, { ...data, mode, operation: CURRENT_OPERATION }, eventOf(type, CURRENT_OPERATION)));
      const outcomes = [...new Set(results.map(result => result.accepted
        ? `${result.state.mode}${result.state.operation > CURRENT_OPERATION ? " (new operation)" : ""} [${result.effects.map(effect => effect.type).join(", ")}]`
        : "no change (guard)"))];
      lines.push(`  ${mode} + ${type} -> ${outcomes.join(" or ")}`);
    }
  }
  return lines.join("\n");
}

const transportDataCases = [false, true].flatMap(hasTake => [false, true].flatMap(hasBacking => [false, true].map(hasProject => (
  { hasTake, hasBacking, takeId: hasTake ? 7 : null, pendingTakeId: null, projectId: hasProject ? 3 : null }))));
const transportCounts = checkEveryStateAgainstEveryEvent("transport", TRANSPORT_MODES, TRANSPORT_EVENTS, TRANSPORT_TABLE, transportDataCases);
console.log(`transport: ${TRANSPORT_MODES.length} states x ${TRANSPORT_EVENTS.length} events x ${transportDataCases.length} cases of take, backing track, and project: ` +
  `${transportCounts.defined} defined transitions, ${transportCounts.ignored} events with no change, ${transportCounts.oldOperationIgnored} results of an old operation ignored`);
console.log("transport transition table:\n" + describeTable(TRANSPORT_TABLE, transportDataCases));

const handCounts = checkEveryStateAgainstEveryEvent("hand", HAND_MODES, HAND_EVENTS, HAND_TABLE, [{}]);
console.log(`hand tracker: ${HAND_MODES.length} states x ${HAND_EVENTS.length} events: ${handCounts.defined} defined transitions, ${handCounts.ignored} events with no change, ` +
  `${handCounts.oldOperationIgnored} results of an old operation ignored`);
console.log("hand tracker transition table:\n" + describeTable(HAND_TABLE, [{}]));

const BUTTON_EVENTS = {
  record: "record", play: "play", seek: "seek", openTake: "openTake", openBacking: "openBacking", removeBacking: "removeBacking", cancelRecording: "cancelRecording",
  openProject: "openProject", newProject: "newProject", renameProject: "renameProject", deleteProject: "deleteProject", selectTake: "selectTake", deleteTake: "deleteTake",
};
let checkedButtons = 0;
for (const mode of TRANSPORT_MODES) for (const data of transportDataCases) {
  const state = { ...data, mode, operation: CURRENT_OPERATION }, controls = controlsOf(state);
  for (const [control, type] of Object.entries(BUTTON_EVENTS)) {
    assert.equal(controls[control], transition(TRANSPORT_TABLE, state, eventOf(type)).accepted, `${mode}, ${JSON.stringify(data)}: "${control}" is enabled only when the machine accepts "${type}"`);
    checkedButtons++;
  }
}
console.log(`controls: ${checkedButtons} checks, each button is enabled exactly when the machine accepts its event`);

function recordingMachine(table, initialState) {
  const effects = [];
  const effectHandlers = new Proxy({}, { get: (_, type) => effect => effects.push({ ...effect, type }) });
  const machine = createMachine(table, initialState, { onChange() {}, effectHandlers });
  return { machine, effects, countOf: type => effects.filter(effect => effect.type === type).length };
}

{
  const { machine, countOf } = recordingMachine(TRANSPORT_TABLE, INITIAL_TRANSPORT);
  assert(machine.dispatch({ type: "record" }));
  const requestOperation = machine.state.operation;
  assert.equal(machine.dispatch({ type: "record" }), false, "a second click on Record during the microphone request does nothing");
  assert.equal(controlsOf(machine.state).record, false, "Record is disabled during the microphone request");
  assert.equal(machine.dispatch({ type: "microphoneGranted", operation: requestOperation - 1 }), false, "a grant of an old request is ignored");
  assert(machine.dispatch({ type: "microphoneGranted", operation: requestOperation }));
  assert.equal(machine.state.mode, "recording");
  assert.equal(countOf("requestMicrophone"), 1, "one microphone request");
  assert.equal(countOf("startRecording"), 1, "one recording");
  console.log(`bug 1, two fast clicks on Record: ${countOf("requestMicrophone")} microphone request, ${countOf("startRecording")} recording`);
}
{
  const { machine, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, hasTake: true, hasBacking: true });
  machine.dispatch({ type: "record" });
  machine.dispatch({ type: "microphoneGranted", operation: machine.state.operation });
  assert.equal(controlsOf(machine.state).play, false, "Play is disabled during a recording");
  assert.equal(machine.dispatch({ type: "play" }), false, "Play during a recording does nothing");
  assert.equal(machine.dispatch({ type: "seek", sample: 1000 }), false, "a click on the chart during a recording does nothing");
  assert.equal(machine.state.mode, "recording");
  assert.equal(countOf("startPlayback"), 0);
  console.log(`bug 2, Play during a recording: Play is ${controlsOf(machine.state).play ? "enabled" : "disabled"}, ${countOf("startPlayback")} playbacks start`);
}
for (const order of ["first file ends first", "second file ends first"]) {
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, INITIAL_TRANSPORT);
  machine.dispatch({ type: "openTake", source: "first file" });
  const firstOperation = machine.state.operation;
  assert(machine.dispatch({ type: "openTake", source: "second file" }), "a second file during the analysis starts a new analysis");
  const secondOperation = machine.state.operation;
  const results = [{ type: "analysisDone", operation: firstOperation, take: "first take" }, { type: "analysisDone", operation: secondOperation, take: "second take" }];
  if (order === "second file ends first") results.reverse();
  const accepted = results.map(result => machine.dispatch(result));
  assert.equal(machine.dispatch({ type: "analysisProgress", operation: firstOperation, text: "old progress" }), false, "progress of the old analysis is ignored");
  const installed = effects.filter(effect => effect.type === "installTake").map(effect => effect.take);
  assert.deepEqual(installed, ["second take"], "only the second file becomes the take");
  assert.equal(machine.state.mode, "idle");
  console.log(`bug 3, two files in fast sequence (${order}): results accepted ${JSON.stringify(accepted)}, installed takes ${JSON.stringify(installed)}`);
}
{
  const { machine, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, hasTake: true });
  machine.dispatch({ type: "play" });
  const firstPlayback = machine.state.operation;
  machine.dispatch({ type: "seek", sample: 48000 });
  const secondPlayback = machine.state.operation;
  assert.equal(machine.dispatch({ type: "playbackEnded", operation: firstPlayback }), false, "the end of the old playback is ignored");
  assert.equal(machine.state.mode, "playing", "the new playback continues");
  assert.equal(countOf("finishPlayback"), 0);
  assert(machine.dispatch({ type: "playbackEnded", operation: secondPlayback }));
  assert.equal(machine.state.mode, "idle");
  console.log(`bug 4, a move of the playhead when the take ends: the old end message is ignored, the mode stays "playing" until the end of the new playback`);
}
{
  const { machine, countOf } = recordingMachine(HAND_TABLE, INITIAL_HAND);
  machine.dispatch({ type: "enable" });
  const firstStart = machine.state.operation;
  assert.equal(machine.dispatch({ type: "enable" }), false, "a second start while the tracker loads does nothing");
  machine.dispatch({ type: "disable" });
  machine.dispatch({ type: "enable" });
  const secondStart = machine.state.operation;
  assert.equal(machine.dispatch({ type: "trackerReady", operation: firstStart }), false, "the tracker of the first start is ignored");
  assert(machine.dispatch({ type: "trackerReady", operation: secondStart }));
  assert.equal(machine.dispatch({ type: "trackerFailed", operation: firstStart }), false);
  assert.equal(machine.state.mode, "on");
  assert.equal(countOf("useTracker"), 1, "one tracker loop");
  console.log(`bug 5, hand control off and on while the tracker loads: ${countOf("startTracker")} tracker starts, ${countOf("useTracker")} tracker loop`);
}


const PROJECT_ACTIONS = ["openProject", "newProject", "renameProject", "deleteProject"];
const PROJECT_BUSY_MODES = TRANSPORT_MODES.filter(mode => mode !== "idle" && mode !== "playing");
for (const mode of PROJECT_BUSY_MODES) for (const type of [...PROJECT_ACTIONS, "deleteTake"]) {
  assert.equal(transition(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 7, mode, operation: CURRENT_OPERATION }, eventOf(type)).accepted, false, `${type} is not permitted in "${mode}"`);
}
console.log(`permitted modes: the project actions and the delete of a take are permitted in "idle" and "playing" only, and are refused in ${PROJECT_BUSY_MODES.map(mode => `"${mode}"`).join(", ")}`);
for (const mode of TRANSPORT_MODES) {
  const accepted = transition(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, mode, operation: CURRENT_OPERATION }, { type: "selectTake", takeId: 2, source: "take" }).accepted;
  assert.equal(accepted, ["idle", "playing", "analysis"].includes(mode), `selectTake in "${mode}"`);
}
console.log('permitted modes: selectTake is permitted in "idle", "playing", and "analysis" only (a second choice replaces the first)');

{
  const { machine, effects, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 1 });
  assert(machine.dispatch({ type: "selectTake", takeId: 2, source: "source of take 2" }));
  const firstClick = machine.state.operation;
  assert.equal(machine.state.takeId, 1, "the current take stays until the new take is ready");
  assert(machine.dispatch({ type: "selectTake", takeId: 3, source: "source of take 3" }), "a second click during the load of the first take is accepted");
  const secondClick = machine.state.operation;
  const accepted = [
    machine.dispatch({ type: "analysisDone", operation: secondClick, take: "analysed take 3" }),
    machine.dispatch({ type: "analysisDone", operation: firstClick, take: "analysed take 2" }),
    machine.dispatch({ type: "analysisProgress", operation: firstClick, text: "old progress" }),
  ];
  assert.deepEqual(accepted, [true, false, false]);
  assert.deepEqual(effects.filter(effect => effect.type === "installTake").map(effect => effect.take), ["analysed take 3"]);
  assert.equal(machine.state.takeId, 3, "the second take is the current take");
  assert.equal(countOf("analyse"), 2);
  assert(effects.filter(effect => effect.type === "analyse").every(effect => effect.saveName === null), "a take from the store is not saved again");
  console.log(`bug 6, two fast clicks on two takes (second result first): results accepted ${JSON.stringify(accepted)}, current take id ${machine.state.takeId}`);
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 1 });
  machine.dispatch({ type: "selectTake", takeId: 2, source: "source of take 2" });
  const firstClick = machine.state.operation;
  machine.dispatch({ type: "selectTake", takeId: 3, source: "source of take 3" });
  const secondClick = machine.state.operation;
  const accepted = [
    machine.dispatch({ type: "analysisDone", operation: firstClick, take: "analysed take 2" }),
    machine.dispatch({ type: "analysisDone", operation: secondClick, take: "analysed take 3" }),
  ];
  assert.deepEqual(accepted, [false, true]);
  assert.equal(machine.state.takeId, 3);
  assert.deepEqual(effects.filter(effect => effect.type === "installTake").map(effect => effect.take), ["analysed take 3"]);
  console.log(`bug 6, two fast clicks on two takes (first result first): results accepted ${JSON.stringify(accepted)}, current take id ${machine.state.takeId}`);
}
{
  const { machine, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3 });
  machine.dispatch({ type: "openTake", source: "file", takeName: "song.wav" });
  const analysisOperation = machine.state.operation;
  const controls = controlsOf(machine.state);
  assert(!controls.openProject && !controls.newProject && !controls.deleteProject && !controls.renameProject, "the project controls are disabled during an analysis");
  for (const type of PROJECT_ACTIONS) assert.equal(machine.dispatch({ type, projectId: 4, name: "x" }), false, `${type} during an analysis does nothing`);
  const refusedLoads = countOf("loadProject") + countOf("createProject") + countOf("deleteProject");
  assert.equal(refusedLoads, 0);
  assert.equal(machine.state.mode, "analysis");
  assert.equal(machine.state.projectId, 3);
  machine.dispatch({ type: "takeSaved", operation: analysisOperation, takeId: 11 });
  machine.dispatch({ type: "analysisDone", operation: analysisOperation, take: "analysed song" });
  assert.equal(machine.state.takeId, 11, "the saved id of the new take becomes the current take");
  assert(machine.dispatch({ type: "openProject", projectId: 4 }), "after the analysis, the switch is permitted");
  assert.equal(machine.state.mode, "projectLoad");
  console.log(`bug 7, a project switch during an analysis: refused (${refusedLoads} loads), accepted after the analysis ends`);
}
{
  const { machine, effects, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 1, hasBacking: true });
  machine.dispatch({ type: "play" });
  const playbackOperation = machine.state.operation;
  assert(machine.dispatch({ type: "openProject", projectId: 4 }), "a project switch during a playback is permitted");
  assert.deepEqual(effects.slice(-3).map(effect => effect.type), ["stopPlayback", "saveControlsNow", "loadProject"], "the switch stops the playback and saves the controls before the load");
  const loadOperation = machine.state.operation;
  assert.equal(machine.dispatch({ type: "playbackEnded", operation: playbackOperation }), false, "the end of the old playback is ignored");
  assert.equal(machine.dispatch({ type: "play" }), false, "Play is refused during the load");
  assert.equal(controlsOf(machine.state).record, false);
  assert.equal(machine.dispatch({ type: "projectLoaded", operation: loadOperation - 1, project: { id: 9 }, backing: null, firstTake: null }), false, "a result of an old load is ignored");
  assert(machine.dispatch({ type: "projectLoaded", operation: loadOperation, project: { id: 4 }, projects: [], takes: [], backing: null, firstTake: { takeId: 20, source: "newest" } }));
  assert.equal(machine.state.mode, "analysis", "the newest take of the new project loads through the analysis");
  assert.equal(machine.state.projectId, 4);
  assert.equal(machine.state.hasTake, false, "the old take is gone");
  assert.equal(machine.state.hasBacking, false, "the old backing track is gone");
  assert.equal(controlsOf(machine.state).play, false);
  assert(effects.filter(effect => effect.type === "analyse").every(effect => effect.saveName === null));
  machine.dispatch({ type: "analysisDone", operation: machine.state.operation, take: "newest analysed" });
  assert.equal(machine.state.takeId, 20);
  assert.equal(countOf("installTake"), 1);
  console.log(`bug 7, a project switch during a playback: the playback stops, the old end message is ignored, the project ${machine.state.projectId} loads its newest take ${machine.state.takeId}`);
}
{
  const { machine, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3 });
  machine.dispatch({ type: "openProject", projectId: 4 });
  const failedLoad = machine.state.operation;
  machine.dispatch({ type: "projectFailed", operation: failedLoad, message: "no space" });
  assert.equal(machine.state.mode, "idle");
  assert.equal(machine.state.projectId, 3, "a failed load keeps the project");
  machine.dispatch({ type: "newProject" });
  assert.equal(machine.dispatch({ type: "projectLoaded", operation: failedLoad, project: { id: 4 }, backing: null, firstTake: null }), false, "a late result of the failed load is ignored");
  assert.equal(machine.state.mode, "projectLoad");
  assert(machine.dispatch({ type: "projectLoaded", operation: machine.state.operation, project: { id: 5 }, projects: [], takes: [], backing: { name: "b" }, firstTake: null }));
  assert.equal(machine.state.mode, "idle");
  assert.equal(machine.state.hasBacking, true, "the backing track of the project counts");
  assert.equal(countOf("installProject"), 1);
  console.log(`bug 8, a failed project load and a new load: the late result is ignored, project ${machine.state.projectId} is open with its backing track`);
}
for (const hasBacking of [false, true]) {
  const { machine, effects, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 5, hasBacking });
  machine.dispatch({ type: "play" });
  const playbackOperation = machine.state.operation;
  assert(machine.dispatch({ type: "deleteTake", takeId: 5 }));
  assert.deepEqual(effects.slice(-3).map(effect => effect.type), ["stopPlayback", "forgetTake", "deleteStoredTake"], "the delete stops the playback, forgets the take, and deletes it from the store");
  assert.equal(machine.state.mode, "idle");
  assert.equal(machine.state.hasTake, false);
  assert.equal(machine.state.takeId, null);
  assert.equal(controlsOf(machine.state).play, hasBacking, "Play follows the machine: only a backing track can play");
  assert.equal(machine.dispatch({ type: "playbackEnded", operation: playbackOperation }), false, "the end of the old playback is ignored");
  assert.equal(controlsOf(machine.state).seek, false);
  assert.equal(countOf("finishPlayback"), 0);
  console.log(`bug 9, a delete of the current take during a playback (backing track ${hasBacking}): mode ${machine.state.mode}, Play ${controlsOf(machine.state).play ? "enabled" : "disabled"}, effects ${effects.slice(-3).map(effect => effect.type).join(", ")}`);
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 5 });
  machine.dispatch({ type: "play" });
  assert(machine.dispatch({ type: "deleteTake", takeId: 6 }));
  assert.equal(machine.state.mode, "playing", "the delete of another take does not stop the playback");
  assert.equal(machine.state.takeId, 5);
  assert.deepEqual(effects.slice(-1).map(effect => effect.type), ["deleteStoredTake"]);
  console.log("bug 9, a delete of another take during a playback: the playback continues, the current take stays");
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3 });
  machine.dispatch({ type: "record" });
  machine.dispatch({ type: "microphoneGranted", operation: machine.state.operation });
  machine.dispatch({ type: "record", takeName: "Take 4" });
  const finish = effects.find(effect => effect.type === "finishRecording");
  assert.equal(finish.saveName, "Take 4", "the recording is saved with its name");
  const saveOperation = machine.state.operation;
  machine.dispatch({ type: "takeSaved", operation: saveOperation, takeId: 12 });
  assert.equal(machine.dispatch({ type: "takeSaved", operation: saveOperation - 1, takeId: 99 }), false, "the saved id of an old operation is ignored");
  machine.dispatch({ type: "analysisDone", operation: saveOperation, take: "analysed recording" });
  assert.equal(machine.state.takeId, 12);
  machine.dispatch({ type: "reanalyse", source: "same samples" });
  assert.equal(effects.filter(effect => effect.type === "analyse").at(-1).saveName, null, "a new analysis of the same take does not save it again");
  assert.equal(machine.state.pendingTakeId, 12, "the new analysis keeps the id of the take");
  machine.dispatch({ type: "analysisDone", operation: machine.state.operation, take: "analysed again" });
  assert.equal(machine.state.takeId, 12);
  console.log(`saving: a recording carries the name "${finish.saveName}", the saved id ${machine.state.takeId} stays the current take after a new analysis, and the new analysis saves nothing`);
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3 });
  machine.dispatch({ type: "openTake", source: "file", takeName: "song.wav" });
  assert.equal(effects.find(effect => effect.type === "analyse").saveName, "song.wav", "a take from a file is saved with the file name");
  machine.dispatch({ type: "analysisDone", operation: machine.state.operation, take: "analysed song" });
  assert.equal(machine.state.takeId, null, "when the save fails, the take plays and no take of the list is current");
  assert.equal(machine.state.hasTake, true);
  console.log("saving: a take from a file carries the file name; when no id comes back, the take still plays");
}

{
  const { machine, effects } = recordingMachine(HAND_TABLE, INITIAL_HAND);
  machine.dispatch({ type: "enable" });
  const firstStart = machine.state.operation;
  assert(machine.dispatch({ type: "cameraOpened", operation: firstStart, stream: "camera 1" }), "the camera of the current start is accepted");
  assert.deepEqual(effects.at(-1), { type: "showCamera", stream: "camera 1" }, "the open camera goes to the page at once, before the model loads");
  machine.dispatch({ type: "disable" });
  const effectOfDisable = effects.at(-1).type;
  assert.equal(effectOfDisable, "stopTracker", "hand control off during the model load stops the camera");
  machine.dispatch({ type: "enable" });
  const secondStart = machine.state.operation;
  const lateCameraAccepted = machine.dispatch({ type: "cameraOpened", operation: firstStart, stream: "late camera" });
  assert.equal(lateCameraAccepted, false, "the camera of an old start is refused, so that its handler stops it");
  machine.dispatch({ type: "cameraOpened", operation: secondStart, stream: "camera 2" });
  machine.dispatch({ type: "trackerFailed", operation: secondStart, message: "no network" });
  const effectsOfFailure = effects.slice(-2).map(effect => effect.type);
  assert.deepEqual(effectsOfFailure, ["stopTracker", "reportTrackerFailure"], "a model load that fails stops the camera");
  assert.equal(machine.state.mode, "off");
  console.log(`second review, bug 1, camera: hand control off while the model loads gives "${effectOfDisable}"; the late camera of an old start is accepted ${lateCameraAccepted}; ` +
    `a failed model load gives ${effectsOfFailure.join(", ")}`);
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 1, hasTake: true, takeId: 10 });
  machine.dispatch({ type: "openTake", source: "long file", takeName: "long.wav" });
  const fileAnalysis = effects.at(-1);
  machine.dispatch({ type: "selectTake", takeId: 10, source: "stored take" });
  machine.dispatch({ type: "analysisDone", operation: machine.state.operation, take: "stored take" });
  machine.dispatch({ type: "openProject", projectId: 2 });
  machine.dispatch({ type: "projectLoaded", operation: machine.state.operation, project: { id: 2 }, projects: [], takes: [], backing: null, firstTake: null });
  machine.dispatch({ type: "record" });
  machine.dispatch({ type: "microphoneGranted", operation: machine.state.operation });
  machine.dispatch({ type: "record", takeName: "Take 1" });
  const recordingEnd = effects.at(-1);
  assert.equal(machine.state.projectId, 2);
  assert.equal(fileAnalysis.projectId, 1, "the file keeps the project in which the user opened it");
  assert.equal(recordingEnd.projectId, 2, "the recording keeps the project in which the user stopped it");
  console.log(`second review, bug 2, project of a new take: a file opened in project 1 and decoded after the switch to project ${machine.state.projectId} goes to project ${fileAnalysis.projectId}; ` +
    `a recording in project 2 goes to project ${recordingEnd.projectId}`);
}
{
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 7 });
  machine.dispatch({ type: "deleteProject" });
  const deleteOperation = machine.state.operation;
  assert(machine.dispatch({ type: "projectDeleted", operation: deleteOperation }), "the delete result is accepted during the load");
  assert.deepEqual(effects.at(-1), { type: "forgetProject", projectId: 3 }, "the page forgets the deleted project at once");
  machine.dispatch({ type: "projectFailed", operation: deleteOperation, message: "The disk is broken." });
  const controls = controlsOf(machine.state);
  assert.equal(machine.state.mode, "idle");
  assert.equal(machine.state.projectId, null, "after a delete and a failed load, the machine has no project");
  assert(!controls.deleteProject && !controls.renameProject && !machine.state.hasTake && !controls.seek && !controls.changeView, "no control acts on the deleted project or its take");

  const refused = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3 });
  refused.machine.dispatch({ type: "deleteProject" });
  refused.machine.dispatch({ type: "projectFailed", operation: refused.machine.state.operation, message: "The store refuses the delete." });
  assert.equal(refused.machine.state.projectId, 3, "a delete that the store refuses keeps the project");
  console.log(`second review, bug 5, delete then a failed load: project ${machine.state.projectId}, Delete project ${controls.deleteProject ? "enabled" : "disabled"}, ` +
    `name field ${controls.renameProject ? "enabled" : "disabled"}, take ${machine.state.hasTake}; a refused delete keeps project ${refused.machine.state.projectId}`);
}
{
  let checkedStates = 0;
  for (const mode of TRANSPORT_MODES) for (const data of transportDataCases) {
    const showsLiveChart = mode === "recording" || mode === "recordingPaused";
    assert.equal(controlsOf({ ...data, mode }).changeView, data.hasTake && !showsLiveChart, `${mode}, ${JSON.stringify(data)}: the zoom, the wheel, and the arrow keys follow the machine, and the live chart has none`);
    checkedStates++;
  }
  console.log(`second review, bug 9, one source for each permission: ${checkedStates} states, "changeView" of controlsOf is true exactly when the machine has a take and no live chart shows`);
}

{
  const { machine, effects, countOf } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 7 });
  machine.dispatch({ type: "record" });
  assert.equal(controlsOf(machine.state).cancelRecording, true, "Cancel shows during the microphone request");
  assert.equal(controlsOf(machine.state).pause, false, "Pause does not show during the microphone request");
  const requestOperation = machine.state.operation;
  assert(machine.dispatch({ type: "cancelRecording" }));
  assert.equal(machine.state.mode, "idle");
  assert.equal(machine.dispatch({ type: "microphoneGranted", operation: requestOperation, stream: "late stream" }), false, "a stream that comes after the cancel is not accepted, so that the page stops it");
  assert.equal(machine.dispatch({ type: "microphoneDenied", operation: requestOperation }), false);
  assert.equal(countOf("startRecording"), 0);
  assert(machine.state.hasTake && machine.state.takeId === 7, "the take stays");

  machine.dispatch({ type: "record" });
  machine.dispatch({ type: "microphoneGranted", operation: machine.state.operation, stream: "stream" });
  assert.deepEqual([controlsOf(machine.state).pauseLabel, controlsOf(machine.state).cancelRecording, controlsOf(machine.state).liveChart], ["Pause", true, true]);
  assert(machine.dispatch({ type: "pauseRecording" }));
  assert.equal(machine.state.mode, "recordingPaused");
  assert.deepEqual([controlsOf(machine.state).pauseLabel, controlsOf(machine.state).recordLabel, controlsOf(machine.state).record], ["Resume", "Stop the recording", true]);
  assert.equal(machine.dispatch({ type: "pauseRecording" }), false, "a second Pause does nothing");
  assert(machine.dispatch({ type: "resumeRecording" }));
  assert.equal(machine.state.mode, "recording");
  assert.equal(machine.dispatch({ type: "resumeRecording" }), false, "Resume in the mode recording does nothing");
  machine.dispatch({ type: "pauseRecording" });
  const pausedOperation = machine.state.operation;
  assert(machine.dispatch({ type: "record", takeName: "Take 2" }), "Stop the recording keeps the take from the mode recordingPaused");
  assert.equal(machine.state.mode, "analysis");
  assert.equal(machine.state.operation, pausedOperation + 1);
  assert.equal(effects.filter(effect => effect.type === "finishRecording").length, 1);

  for (const mode of ["recording", "recordingPaused"]) {
    const cancelled = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, projectId: 3, hasTake: true, takeId: 7, mode, operation: CURRENT_OPERATION });
    assert(cancelled.machine.dispatch({ type: "cancelRecording" }));
    assert.deepEqual(cancelled.effects.map(effect => effect.type), ["cancelRecording"]);
    const { mode: modeAfter, hasTake, takeId, operation } = cancelled.machine.state;
    assert.deepEqual([modeAfter, hasTake, takeId, operation], ["idle", true, 7, CURRENT_OPERATION], `cancel from "${mode}" keeps the take`);
    assert.equal(cancelled.machine.dispatch({ type: "cancelRecording" }), false, "Cancel in the mode idle does nothing");
  }
  console.log("recording: Pause, Resume, Stop from the paused mode, and Cancel from the modes microphoneRequest, recording, and recordingPaused; a late stream after a cancel is not accepted; the take stays");
}
for (const loop of [true, false]) {
  const { machine, effects } = recordingMachine(TRANSPORT_TABLE, { ...INITIAL_TRANSPORT, hasTake: true });
  machine.dispatch({ type: "play" });
  const firstPass = machine.state.operation;
  assert(machine.dispatch({ type: "playbackEnded", operation: firstPass, loop }));
  const types = effects.map(effect => effect.type).slice(1);
  if (loop) {
    assert.equal(machine.state.mode, "playing", "with Loop, the playback starts again");
    assert.equal(machine.state.operation, firstPass + 1, "the new pass has a new operation");
    assert.deepEqual(types, ["finishPlayback", "startPlayback"]);
    assert.equal(effects.at(-1).operation, firstPass + 1);
    assert.equal(machine.dispatch({ type: "playbackEnded", operation: firstPass, loop }), false, "the end message of the old pass is ignored");
  } else {
    assert.equal(machine.state.mode, "idle", "without Loop, the playback ends");
    assert.deepEqual(types, ["finishPlayback"]);
  }
  console.log(`loop ${loop ? "on" : "off"}: the end of the playback gives mode ${machine.state.mode}, effects ${types.join(", ")}`);
}
assert.equal(controlsOf({ ...INITIAL_TRANSPORT, mode: "playing" }).playLabel, "Pause");

console.log("ok");
