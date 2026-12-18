import assert from "node:assert/strict";

const realSetImmediate = setImmediate;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => realSetImmediate(resolve)); };
const clock = { now: 0, lastTimerId: 0, timers: new Map() };
globalThis.setTimeout = (callback, delay) => {
  clock.timers.set(++clock.lastTimerId, { callback, delay, due: clock.now + delay });
  return clock.lastTimerId;
};
globalThis.clearTimeout = timerId => clock.timers.delete(timerId);
async function advanceClock(milliseconds) {
  const end = clock.now + milliseconds;
  for (;;) {
    const [nextTimerId, nextTimer] = [...clock.timers].filter(([, timer]) => timer.due <= end).sort(([, first], [, second]) => first.due - second.due)[0] ?? [];
    if (!nextTimer) break;
    clock.timers.delete(nextTimerId);
    clock.now = nextTimer.due;
    nextTimer.callback();
    await flush();
  }
  clock.now = end;
  await flush();
}

const workers = [], plannedBehaviours = [];
const SILENT = () => {}, FAILS_TO_LOAD = () => {};
class FakeWorker {
  constructor(url) {
    Object.assign(this, { url: String(url), behaviour: plannedBehaviours.shift(), terminated: false, number: workers.push(this) });
    if (this.behaviour === FAILS_TO_LOAD) realSetImmediate(() => this.onerror?.({ message: undefined }));
  }
  postMessage() { if (!this.terminated) this.behaviour(this); }
  reply(data, afterMilliseconds) { setTimeout(() => { if (!this.terminated) this.onmessage?.({ data }); }, afterMilliseconds); }
  terminate() { this.terminated = true; }
}
globalThis.Worker = FakeWorker;
globalThis.fetch = async () => ({ arrayBuffer: async () => new ArrayBuffer(4) });
WebAssembly.compileStreaming = async () => "compiled module";

function track(promise) {
  const call = { state: "pending" };
  promise.then(result => Object.assign(call, { state: "resolved", result }), error => Object.assign(call, { state: "rejected", error }));
  return call;
}

const MODULES = {
  pitch: { path: "../pitch-nn.js", run: (module, onProgress) => module.detectPitchNeural(new Float32Array(48000), 48000, { onProgress }),
    progress: fraction => ({ progress: fraction }), result: () => ({ pitchHz: new Float32Array(100), hop: 480 }) },
  denoise: { path: "../denoise.js", run: (module, onProgress) => module.denoise(new Float32Array(48000), 48000, { onProgress }),
    progress: fraction => fraction, result: () => ({ denoisedSamples: new Float32Array(48000) }) },
};
const answers = kind => worker => { worker.reply(MODULES[kind].progress(0.5), 100); worker.reply(MODULES[kind].result(), 200); };
const slowWithProgress = (kind, intervalMilliseconds, progressCount) => worker => {
  for (let step = 1; step <= progressCount; step++) worker.reply(MODULES[kind].progress(step / (progressCount + 1)), step * intervalMilliseconds);
  worker.reply(MODULES[kind].result(), (progressCount + 1) * intervalMilliseconds);
};

let moduleCopies = 0;
const freshModule = kind => import(`${MODULES[kind].path}?copy=${++moduleCopies}`);
const limitOf = {};

async function neverAnswers(kind) {
  const module = await freshModule(kind), firstWorkerIndex = workers.length;
  plannedBehaviours.push(SILENT, answers(kind));
  const first = track(MODULES[kind].run(module));
  await flush();
  const pendingTimers = [...clock.timers.values()];
  assert.equal(pendingTimers.length, 1, "one time limit runs while the Worker works");
  const limitMilliseconds = limitOf[kind] = pendingTimers[0].delay;
  await advanceClock(limitMilliseconds - 1);
  const stateBeforeLimit = first.state;
  await advanceClock(1);
  const silentWorker = workers[firstWorkerIndex];
  assert.equal(stateBeforeLimit, "pending", "the call waits until the time limit");
  assert.equal(first.state, "rejected", "the call rejects at the time limit");
  assert(silentWorker.terminated, "the silent Worker is terminated");
  const second = track(MODULES[kind].run(module));
  await flush();
  await advanceClock(1000);
  assert.equal(workers.length, firstWorkerIndex + 2, "the next call starts a new Worker");
  assert.equal(second.state, "resolved", "the next call gets its result");
  return `${stateBeforeLimit} after ${limitMilliseconds - 1} ms with no message, ${first.state} after ${limitMilliseconds} ms ("${first.error.message}"), ` +
    `silent Worker terminated ${silentWorker.terminated}; the next call uses Worker ${workers.at(-1).number} (a new one) and is ${second.state}`;
}

async function failsToLoad(kind) {
  const module = await freshModule(kind), firstWorkerIndex = workers.length;
  plannedBehaviours.push(FAILS_TO_LOAD, answers(kind));
  const first = track(MODULES[kind].run(module));
  await flush();
  const deadWorker = workers[firstWorkerIndex];
  const second = track(MODULES[kind].run(module));
  await flush();
  await advanceClock(1000);
  assert.equal(first.state, "rejected", "the call rejects when the Worker does not load");
  assert.equal(workers.length, firstWorkerIndex + 2, "the next call starts a new Worker");
  assert(deadWorker.terminated, "the dead Worker is terminated");
  assert.equal(second.state, "resolved", "the next call gets its result");
  return `the first call is ${first.state} at once ("${first.error.message}"), dead Worker terminated ${deadWorker.terminated}; ` +
    `the next call uses Worker ${workers.at(-1).number} (a new one) and is ${second.state}`;
}

async function slowButSendsProgress(kind) {
  const module = await freshModule(kind), limitMilliseconds = limitOf[kind] ?? 30000, intervalMilliseconds = 0.9 * limitMilliseconds, progressCount = 3;
  plannedBehaviours.push(slowWithProgress(kind, intervalMilliseconds, progressCount));
  const progressValues = [];
  const call = track(MODULES[kind].run(module, fraction => progressValues.push(fraction)));
  await flush();
  await advanceClock((progressCount + 1) * intervalMilliseconds);
  assert.equal(call.state, "resolved", "a Worker that sends progress more often than the limit is not stopped");
  return `${progressCount} progress messages at intervals of ${intervalMilliseconds} ms, the result after ${(progressCount + 1) * intervalMilliseconds} ms ` +
    `(${((progressCount + 1) * intervalMilliseconds / limitMilliseconds).toFixed(1)} times the limit): the call is ${call.state}, progress ${progressValues.join(", ")}`;
}

let failures = 0;
for (const kind of ["pitch", "denoise"]) {
  for (const [name, runCase] of [["a Worker that never answers", neverAnswers], ["a Worker that fails to load", failsToLoad], ["a slow Worker that sends progress", slowButSendsProgress]]) {
    plannedBehaviours.length = 0;
    clock.timers.clear();
    try {
      console.log(`pass  ${kind}, ${name}: ${await runCase(kind)}`);
    } catch (error) {
      failures++;
      console.log(`FAIL  ${kind}, ${name}: ${error.message.split("\n")[0]}`);
    }
  }
}
console.log(failures ? `${failures} cases FAIL` : "ok");
process.exit(failures ? 1 : 0);
