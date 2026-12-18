export const TRANSPORT_MODES = ["idle", "microphoneRequest", "recording", "recordingPaused", "analysis", "playing", "backingLoad", "projectLoad"];
export const TRANSPORT_EVENTS = ["record", "pauseRecording", "resumeRecording", "cancelRecording", "play", "seek", "openTake", "reanalyse", "openBacking", "removeBacking",
  "openProject", "newProject", "renameProject", "deleteProject", "selectTake", "deleteTake",
  "microphoneGranted", "microphoneDenied", "analysisProgress", "takeSaved", "analysisDone", "analysisFailed", "playbackEnded", "backingLoaded", "backingFailed",
  "projectDeleted", "projectLoaded", "projectFailed"];
export const INITIAL_TRANSPORT = { mode: "idle", operation: 0, hasTake: false, hasBacking: false, takeId: null, pendingTakeId: null, projectId: null };

export const HAND_MODES = ["off", "starting", "on"];
export const HAND_EVENTS = ["enable", "disable", "cameraOpened", "trackerReady", "trackerFailed"];
export const INITIAL_HAND = { mode: "off", operation: 0 };

function startOperation(state, mode, effectsOfOperation, effectsBefore = [], changes = {}) {
  const next = { ...state, ...changes, mode, operation: state.operation + 1 };
  return { state: next, effects: [...effectsBefore, ...effectsOfOperation(next.operation)] };
}

const enterMode = (state, mode, effects = [], changes = {}) => ({ state: { ...state, ...changes, mode }, effects });
const STOP_PLAYBACK = { type: "stopPlayback" };
const SAVE_CONTROLS = { type: "saveControlsNow" };
const CANCEL_RECORDING = { type: "cancelRecording" };

const requestMicrophone = (state, effectsBefore) => startOperation(state, "microphoneRequest", operation => [{ type: "requestMicrophone", operation }], effectsBefore);
const analyse = (state, { source, saveName = null, takeId = null }, effectsBefore) =>
  startOperation(state, "analysis", operation => [{ type: "analyse", operation, source, saveName, projectId: state.projectId }], effectsBefore, { pendingTakeId: takeId });
const finishRecording = (state, saveName) =>
  startOperation(state, "analysis", operation => [{ type: "finishRecording", operation, saveName, projectId: state.projectId }], [], { pendingTakeId: null });
const analyseNewTake = (state, event, effectsBefore) => analyse(state, { source: event.source, saveName: event.takeName ?? null }, effectsBefore);
const analyseAgain = (state, event, effectsBefore) => state.hasTake ? analyse(state, { source: event.source, takeId: state.takeId }, effectsBefore) : null;
const analyseStoredTake = (state, event, effectsBefore) => analyse(state, { source: event.source, takeId: event.takeId }, effectsBefore);

const loadProject = (state, effectsBefore, effectOfOperation) =>
  startOperation(state, "projectLoad", operation => [effectOfOperation(operation)], [...effectsBefore, SAVE_CONTROLS]);
const hasProject = state => state.projectId != null;
const projectActions = effectsBefore => ({
  openProject: (state, event) => loadProject(state, effectsBefore, operation => ({ type: "loadProject", operation, projectId: event.projectId })),
  newProject: state => loadProject(state, effectsBefore, operation => ({ type: "createProject", operation })),
  renameProject: (state, event) => hasProject(state) ? { state, effects: [{ type: "renameProject", name: event.name }] } : null,
  deleteProject: state => hasProject(state)
    ? startOperation(state, "projectLoad", operation => [{ type: "deleteProject", operation, projectId: state.projectId }], effectsBefore)
    : null,
});

const deleteTake = effectsBefore => (state, event) => {
  const deleteStoredTake = { type: "deleteStoredTake", takeId: event.takeId };
  if (event.takeId !== state.takeId) return { state, effects: [deleteStoredTake] };
  return enterMode(state, "idle", [...effectsBefore, { type: "forgetTake" }, deleteStoredTake], { hasTake: false, takeId: null });
};
const play = state => startOperation(state, "playing", operation => [{ type: "startPlayback", operation }]);
const seek = (state, sample) => state.hasTake ? { state, effects: [{ type: "movePlayhead", sample }] } : null;

export const TRANSPORT_TABLE = {
  idle: {
    record: state => requestMicrophone(state),
    play: state => state.hasTake || state.hasBacking ? play(state) : null,
    seek: (state, event) => seek(state, event.sample),
    openTake: (state, event) => analyseNewTake(state, event),
    reanalyse: (state, event) => analyseAgain(state, event),
    selectTake: (state, event) => analyseStoredTake(state, event),
    deleteTake: deleteTake([]),
    ...projectActions([]),
    openBacking: (state, event) => startOperation(state, "backingLoad", operation => [{ type: "loadBacking", operation, file: event.file }]),
    removeBacking: state => state.hasBacking ? enterMode(state, "idle", [{ type: "forgetBacking" }], { hasBacking: false }) : null,
  },
  microphoneRequest: {
    microphoneGranted: (state, event) => enterMode(state, "recording", [{ type: "startRecording", stream: event.stream }]),
    microphoneDenied: state => enterMode(state, "idle", [{ type: "reportMicrophoneDenied" }]),
    cancelRecording: state => enterMode(state, "idle", [CANCEL_RECORDING]),
  },
  recording: {
    record: (state, event) => finishRecording(state, event.takeName ?? null),
    pauseRecording: state => enterMode(state, "recordingPaused", [{ type: "pauseRecording" }]),
    cancelRecording: state => enterMode(state, "idle", [CANCEL_RECORDING]),
  },
  recordingPaused: {
    record: (state, event) => finishRecording(state, event.takeName ?? null),
    resumeRecording: state => enterMode(state, "recording", [{ type: "resumeRecording" }]),
    cancelRecording: state => enterMode(state, "idle", [CANCEL_RECORDING]),
  },
  analysis: {
    openTake: (state, event) => analyseNewTake(state, event),
    selectTake: (state, event) => analyseStoredTake(state, event),
    analysisProgress: (state, event) => ({ state, effects: [{ type: "showStatus", text: event.text }] }),
    takeSaved: (state, event) => ({ state: { ...state, pendingTakeId: event.takeId }, effects: [] }),
    analysisDone: (state, event) => enterMode(state, "idle", [{ type: "installTake", take: event.take }], { hasTake: true, takeId: state.pendingTakeId, pendingTakeId: null }),
    analysisFailed: (state, event) => enterMode(state, "idle", [{ type: "reportAnalysisFailure", message: event.message }], { pendingTakeId: null }),
  },
  playing: {
    record: state => requestMicrophone(state, [STOP_PLAYBACK]),
    play: state => enterMode(state, "idle", [STOP_PLAYBACK]),
    seek: (state, event) => state.hasTake
      ? startOperation(state, "playing", operation => [{ type: "movePlayhead", sample: event.sample }, { type: "startPlayback", operation }])
      : null,
    openTake: (state, event) => analyseNewTake(state, event, [STOP_PLAYBACK]),
    reanalyse: (state, event) => analyseAgain(state, event, [STOP_PLAYBACK]),
    selectTake: (state, event) => analyseStoredTake(state, event, [STOP_PLAYBACK]),
    deleteTake: deleteTake([STOP_PLAYBACK]),
    ...projectActions([STOP_PLAYBACK]),
    playbackEnded: (state, event) => event.loop
      ? startOperation(state, "playing", operation => [{ type: "finishPlayback" }, { type: "startPlayback", operation }])
      : enterMode(state, "idle", [{ type: "finishPlayback" }]),
  },
  backingLoad: {
    backingLoaded: (state, event) => enterMode(state, "idle", [{ type: "installBacking", backing: event.backing }], { hasBacking: true }),
    backingFailed: state => enterMode(state, "idle", [{ type: "reportBackingFailure" }]),
  },
  projectLoad: {
    projectDeleted: state => enterMode(state, "projectLoad", [{ type: "forgetProject", projectId: state.projectId }], { projectId: null, hasTake: false, takeId: null }),
    projectLoaded: (state, event) => {
      const installProject = { type: "installProject", project: event.project, projects: event.projects, takes: event.takes, backing: event.backing };
      const changes = { projectId: event.project.id, hasTake: false, takeId: null, hasBacking: event.backing != null };
      if (!event.firstTake) return enterMode(state, "idle", [installProject], changes);
      return analyse({ ...state, ...changes }, { source: event.firstTake.source, takeId: event.firstTake.takeId }, [installProject]);
    },
    projectFailed: (state, event) => enterMode(state, "idle", [{ type: "reportProjectFailure", message: event.message }]),
  },
};

const STOP_TRACKER = { type: "stopTracker" };

export const HAND_TABLE = {
  off: {
    enable: state => startOperation(state, "starting", operation => [{ type: "startTracker", operation }]),
  },
  starting: {
    disable: state => enterMode(state, "off", [STOP_TRACKER]),
    cameraOpened: (state, event) => ({ state, effects: [{ type: "showCamera", stream: event.stream }] }),
    trackerReady: (state, event) => enterMode(state, "on", [{ type: "useTracker", tracker: event.tracker }]),
    trackerFailed: (state, event) => enterMode(state, "off", [STOP_TRACKER, { type: "reportTrackerFailure", message: event.message }]),
  },
  on: {
    disable: state => enterMode(state, "off", [STOP_TRACKER]),
  },
};

export function transition(table, state, event) {
  const isResultOfOldOperation = "operation" in event && event.operation !== state.operation;
  const handler = table[state.mode][event.type];
  const result = handler && !isResultOfOldOperation ? handler(state, event) : null;
  return result ? { ...result, accepted: true } : { state, effects: [], accepted: false };
}

export function createMachine(table, initialState, { onChange, effectHandlers }) {
  let state = initialState;
  return {
    get state() { return state; },
    isCurrent(operation, mode) { return state.operation === operation && state.mode === mode; },
    dispatch(event) {
      const result = transition(table, state, event);
      if (!result.accepted) return false;
      state = result.state;
      onChange(state);
      for (const effect of result.effects) effectHandlers[effect.type](effect);
      return true;
    },
  };
}

export function controlsOf({ mode, hasTake, hasBacking, projectId }) {
  const isIdle = mode === "idle", isPlaying = mode === "playing", isPaused = mode === "recordingPaused", isAnalysis = mode === "analysis";
  const isRecording = mode === "recording" || isPaused;
  const canChangeLibrary = isIdle || isPlaying;
  return {
    record: isIdle || isPlaying || isRecording,
    recordLabel: isRecording ? "Stop the recording" : "Record",
    pause: isRecording,
    pauseLabel: isPaused ? "Resume" : "Pause",
    cancelRecording: isRecording || mode === "microphoneRequest",
    liveChart: isRecording,
    play: isPlaying || (isIdle && (hasTake || hasBacking)),
    playLabel: isPlaying ? "Pause" : "Play",
    openTake: isIdle || isPlaying || isAnalysis,
    openBacking: isIdle,
    removeBacking: isIdle && hasBacking,
    seek: hasTake && (isIdle || isPlaying),
    detectKey: hasTake && (isIdle || isPlaying),
    openProject: canChangeLibrary,
    newProject: canChangeLibrary,
    renameProject: canChangeLibrary && projectId != null,
    deleteProject: canChangeLibrary && projectId != null,
    selectTake: isIdle || isPlaying || isAnalysis,
    deleteTake: canChangeLibrary,
    changeView: hasTake && !isRecording,
    analysisSettings: mode !== "analysis" && mode !== "backingLoad" && mode !== "projectLoad",
  };
}
