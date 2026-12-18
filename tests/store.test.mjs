import assert from "node:assert/strict";
import { withPage } from "./chrome.mjs";

const LARGE_TAKE_SAMPLES = 3 * 60 * 48000;

const setup = `(async () => {
  window.store = await import("/store.js");
  window.sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  window.nextPseudoRandom = seed => (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  window.fillPseudoRandom = (seed, length) => { const samples = new Float32Array(length); for (let i = 0, state = seed; i < length; i++) { state = nextPseudoRandom(state); samples[i] = state / 2147483648 - 1; } return samples; };
  window.countWrongSamples = (samples, seed) => { let wrongSamples = 0; for (let i = 0, state = seed; i < samples.length; i++) { state = nextPseudoRandom(state); if (samples[i] !== Math.fround(state / 2147483648 - 1)) wrongSamples++; } return wrongSamples; };
  window.timed = async work => { const startTime = performance.now(), value = await work(); return { milliseconds: performance.now() - startTime, value }; };
  return true;
})()`;

const median = values => [...values].sort((first, second) => first - second)[values.length >> 1];
const formatAll = (values, decimals = 1) => values.map(value => value.toFixed(decimals)).join(", ");

await withPage("tests/blank.html", async page => {
  await page.js(setup);

  const small = await page.js(`(async () => {
    const persisted = await navigator.storage.persisted();
    const projectAId = await store.saveProject({ name: "Song A", settings: { reverb: 15, key: 3 }, backing: fillPseudoRandom(1, 1000), extra: "kept" });
    await sleep(5);
    const projectBId = await store.saveProject({ name: "Song B", settings: {} });
    const projects1 = await store.listProjects();
    const fullProject = await store.loadProject(projectAId);
    const projectOk = fullProject.id === projectAId && fullProject.name === "Song A" && fullProject.settings.reverb === 15 && fullProject.settings.key === 3 && fullProject.extra === "kept"
      && fullProject.backing instanceof Float32Array && fullProject.backing.length === 1000 && countWrongSamples(fullProject.backing, 1) === 0 && fullProject.updated === projects1[1].updated;
    await sleep(5);
    const projectAReplacedId = await store.saveProject({ ...fullProject, name: "Song A2" });
    const projects2 = await store.listProjects();
    const noProject = (await store.loadProject(123456)) === undefined;

    let rejected = false;
    try { await store.saveTake({ name: "no project" }); } catch (error) { rejected = error instanceof TypeError; }
    const take1Id = await store.saveTake({ projectId: projectAId, name: "Take 1", sampleRate: 48000, monoSamples: fillPseudoRandom(2, 1000), note: "kept" });
    await sleep(5);
    const take2Id = await store.saveTake({ projectId: projectAId, name: "Take 2", sampleRate: 48000, monoSamples: fillPseudoRandom(3, 1000) });
    const takeOfBId = await store.saveTake({ projectId: projectBId, name: "Take of B", monoSamples: fillPseudoRandom(4, 10) });
    await store.saveTake({ projectId: projectBId, name: "Old take, first save", created: 1 });
    await store.saveTake({ projectId: projectBId, name: "An old take, second save", created: 1 });
    const takesB = (await store.listTakes(projectBId)).map(take => take.name);
    const takes1 = await store.listTakes(projectAId);
    const take = await store.loadTake(take1Id);
    const takeOk = take.id === take1Id && take.projectId === projectAId && take.name === "Take 1" && take.sampleRate === 48000 && take.note === "kept"
      && take.monoSamples instanceof Float32Array && take.monoSamples.length === 1000 && countWrongSamples(take.monoSamples, 2) === 0 && take.created === takes1[0].created;
    await sleep(5);
    const take1AgainId = await store.saveTake({ ...take, name: "Take 1 new" });
    const takes2 = await store.listTakes(projectAId);
    await store.deleteTake(take2Id);
    const takes3 = await store.listTakes(projectAId);
    const noTake = (await store.loadTake(take2Id)) === undefined;
    return { persisted, projectAId, projectBId, projectAReplacedId, projects1, projects2, projectOk, noProject, rejected, take1Id, take2Id, takeOfBId, take1AgainId, takes1, takes2, takes3, takesB, takeOk, noTake };
  })()`);
  const { projectAId, projectBId, take1Id, take2Id } = small;
  assert.notEqual(projectAId, projectBId, "two projects have different ids");
  assert.deepEqual(small.projects1.map(project => [project.id, project.name]), [[projectBId, "Song B"], [projectAId, "Song A"]], "listProjects gives the newest project first");
  assert.deepEqual(Object.keys(small.projects1[0]).sort(), ["id", "name", "updated"], "a project row has only the list fields");
  assert(small.projects1[0].updated > small.projects1[1].updated, "saveProject sets the time");
  assert(small.projectOk, "loadProject gives the full record, also the fields that the store does not know");
  assert.equal(small.projectAReplacedId, projectAId, "saveProject with an id keeps the id");
  assert.deepEqual(small.projects2.map(project => [project.id, project.name]), [[projectAId, "Song A2"], [projectBId, "Song B"]], "a replaced project has the new name, and it is the newest");
  assert(small.noProject, "loadProject gives undefined for an id that does not exist");
  assert(small.rejected, "saveTake rejects a take with no projectId");
  assert.deepEqual(small.takes1.map(take => [take.id, take.projectId, take.name]), [[take1Id, projectAId, "Take 1"], [take2Id, projectAId, "Take 2"]], "listTakes gives the oldest take first, and only the takes of the project");
  assert.deepEqual(Object.keys(small.takes1[0]).sort(), ["created", "id", "name", "projectId"], "a take row has only the list fields");
  assert(small.takeOk, "loadTake gives the full record");
  assert.equal(small.take1AgainId, take1Id, "saveTake with an id keeps the id");
  assert.deepEqual(small.takes2, [{ ...small.takes1[0], name: "Take 1 new" }, small.takes1[1]], "a replaced take has the new name and the same creation time");
  assert.deepEqual(small.takes3, [small.takes2[0]], "deleteTake deletes one take");
  assert(small.noTake, "loadTake gives undefined for a deleted take");
  assert.deepEqual(small.takesB, ["Old take, first save", "An old take, second save", "Take of B"], "takes with the same time stay in the sequence of the saves");
  console.log(`small records: create, list, load, replace, and delete are ok for projects and takes. navigator.storage.persisted() is ${small.persisted}`);

  const largeTakes = [];
  for (const seed of [11, 12, 13]) {
    const saved = await page.js(`(async () => {
      const monoSamples = fillPseudoRandom(${seed}, ${LARGE_TAKE_SAMPLES});
      const saving = await timed(() => store.saveTake({ projectId: ${projectAId}, name: "Large ${seed}", sampleRate: 48000, monoSamples }));
      return { id: saving.value, milliseconds: saving.milliseconds, bytes: monoSamples.byteLength };
    })()`);
    await page.js("globalThis.gc?.()");
    largeTakes.push({ seed, ...saved });
  }
  console.log(`large takes: 3 takes of ${(largeTakes[0].bytes / 1e6).toFixed(2)} MB, save times ${formatAll(largeTakes.map(largeTake => largeTake.milliseconds), 0)} ms`);

  const loadLargeTake = seed => page.js(`(async () => {
    const loading = await timed(() => store.loadTake(${largeTakes.find(largeTake => largeTake.seed === seed).id}));
    return { milliseconds: loading.milliseconds, length: loading.value.monoSamples.length, wrongSamples: countWrongSamples(loading.value.monoSamples, ${seed}), name: loading.value.name };
  })()`);
  const loaded = await loadLargeTake(12);
  await page.js("globalThis.gc?.()");
  console.log(`large takes: loadTake gives ${loaded.length} samples in ${loaded.milliseconds.toFixed(0)} ms, ${loaded.wrongSamples} samples different from the saved data`);
  assert.deepEqual([loaded.length, loaded.wrongSamples, loaded.name], [LARGE_TAKE_SAMPLES, 0, "Large 12"], "a large take makes a round trip with equal data");

  const lists = await page.js(`(async () => {
    const takeListMilliseconds = [], projectListMilliseconds = [];
    let takeRows;
    for (let i = 0; i < 20; i++) {
      const takeListing = await timed(() => store.listTakes(${projectAId}));
      takeListMilliseconds.push(takeListing.milliseconds);
      takeRows = takeListing.value;
      projectListMilliseconds.push((await timed(() => store.listProjects())).milliseconds);
    }
    return { takes: takeListMilliseconds, projects: projectListMilliseconds, rows: takeRows, projectRows: await store.listProjects(), usage: (await navigator.storage.estimate()).usage };
  })()`);
  console.log(`list calls with 3 large takes in the project (20 calls each): listTakes median ${median(lists.takes).toFixed(1)} ms, maximum ${Math.max(...lists.takes).toFixed(1)} ms. ` +
    `listProjects median ${median(lists.projects).toFixed(1)} ms, maximum ${Math.max(...lists.projects).toFixed(1)} ms. loadTake of one large take: ${loaded.milliseconds.toFixed(0)} ms`);
  console.log(`storage in use: ${(lists.usage / 1e6).toFixed(0)} MB`);
  assert.deepEqual(lists.rows.map(take => take.name), ["Take 1 new", "Large 11", "Large 12", "Large 13"], "listTakes gives the 4 takes, oldest first");
  assert(lists.usage > 3 * largeTakes[0].bytes, "the large data is in the storage");
  assert(Math.max(...lists.takes) < 20 && Math.max(...lists.projects) < 20, "each list call is shorter than 20 ms");
  assert(median(lists.takes) < loaded.milliseconds / 10, "listTakes is 10 times faster than loadTake of one large take, or better");

  await page.js("window.old = true, location.reload(), true");
  await page.sleep(500);
  await page.until("!window.old && document.readyState === 'complete'");
  await page.js(setup);
  const afterReload = await page.js(`(async () => ({ projects: await store.listProjects(), takes: await store.listTakes(${projectAId}) }))()`);
  assert.deepEqual(afterReload, { projects: lists.projectRows, takes: lists.rows }, "the lists are the same after a reload");
  const reloaded = await loadLargeTake(13);
  await page.js("globalThis.gc?.()");
  assert.deepEqual([reloaded.length, reloaded.wrongSamples], [LARGE_TAKE_SAMPLES, 0], "a large take is equal after a reload");
  console.log(`reload: the lists are the same, and a large take has ${reloaded.wrongSamples} different samples (loadTake ${reloaded.milliseconds.toFixed(0)} ms)`);

  const afterDelete = await page.js(`(async () => {
    await store.deleteProject(${projectAId});
    const takes = await Promise.all(${JSON.stringify([take1Id, ...largeTakes.map(largeTake => largeTake.id)])}.map(id => store.loadTake(id)));
    return {
      project: (await store.loadProject(${projectAId})) === undefined, loads: takes.filter(take => take !== undefined).length,
      list: await store.listTakes(${projectAId}), projects: await store.listProjects(), other: await store.listTakes(${projectBId}),
    };
  })()`);
  assert(afterDelete.project, "the project is deleted");
  assert.deepEqual([afterDelete.loads, afterDelete.list], [0, []], "the takes of the project are deleted");
  assert.deepEqual(afterDelete.projects.map(project => project.name), ["Song B"], "the other project is there");
  assert.deepEqual(afterDelete.other.map(take => take.name), small.takesB, "the takes of the other project are there");
  console.log("deleteProject: the project and its 4 takes are deleted, the other project and its 3 takes are there");

  const lateSave = await page.js(`(async () => {
    const takeId = await store.saveTake({ projectId: ${projectAId}, name: "Late take", sampleRate: 48000, monoSamples: fillPseudoRandom(5, 10) });
    return { takeId: takeId ?? null, takes: await store.listTakes(${projectAId}) };
  })()`);
  console.log(`saveTake after the delete of its project: the result is ${lateSave.takeId}, the deleted project has ${lateSave.takes.length} takes`);
  assert.deepEqual([lateSave.takeId, lateSave.takes], [null, []], "saveTake does not save a take of a deleted project");

  assert.deepEqual(page.problems, [], "the page has no errors");
}, { args: ["--js-flags=--expose-gc"] });

console.log("ok");
