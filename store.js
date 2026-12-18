const DATABASE_NAME = "vocal-booth", DATABASE_VERSION = 1;
const PROJECTS_STORE = "projects", TAKES_STORE = "takes", LIST_INDEX = "list";
const ARRAY_KEY_ABOVE_ALL_NUMBER_KEYS = [];

let databasePromise;

function requestPersistentStorage() {
  navigator.storage?.persist?.();
}

function openDatabase() {
  return databasePromise ??= new Promise((resolve, reject) => {
    requestPersistentStorage();
    const openRequest = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    openRequest.onupgradeneeded = () => {
      openRequest.result.createObjectStore(PROJECTS_STORE, { keyPath: "id", autoIncrement: true }).createIndex(LIST_INDEX, ["updated", "id", "name"]);
      openRequest.result.createObjectStore(TAKES_STORE, { keyPath: "id", autoIncrement: true }).createIndex(LIST_INDEX, ["projectId", "created", "id", "name"]);
    };
    openRequest.onsuccess = () => resolve(openRequest.result);
    openRequest.onerror = () => reject(openRequest.error);
  });
}

async function inTransaction(storeNames, mode, work) {
  const transaction = (await openDatabase()).transaction(storeNames, mode);
  const lastRequest = work(transaction);
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(lastRequest?.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

function listFromIndex(storeName, keyRange, direction, rowFromIndexKey) {
  const rows = [];
  return inTransaction(storeName, "readonly", transaction => {
    transaction.objectStore(storeName).index(LIST_INDEX).openKeyCursor(keyRange, direction).onsuccess = event => {
      const cursor = event.target.result;
      if (cursor) { rows.push(rowFromIndexKey(cursor.key)); cursor.continue(); }
    };
  }).then(() => rows);
}

const nameOrEmpty = record => record.name ?? "";

export const listProjects = () => listFromIndex(PROJECTS_STORE, null, "prev", ([updated, id, name]) => ({ id, name, updated }));
export const saveProject = project => inTransaction(PROJECTS_STORE, "readwrite", transaction =>
  transaction.objectStore(PROJECTS_STORE).put({ ...project, name: nameOrEmpty(project), updated: Date.now() }));
export const loadProject = id => inTransaction(PROJECTS_STORE, "readonly", transaction => transaction.objectStore(PROJECTS_STORE).get(id));
export const deleteProject = id => inTransaction([PROJECTS_STORE, TAKES_STORE], "readwrite", transaction => {
  transaction.objectStore(PROJECTS_STORE).delete(id);
  const takesStore = transaction.objectStore(TAKES_STORE), takeKeys = takesStore.index(LIST_INDEX).getAllKeys(takeKeyRangeOfProject(id));
  takeKeys.onsuccess = () => takeKeys.result.forEach(takeKey => takesStore.delete(takeKey));
});

const takeKeyRangeOfProject = projectId => IDBKeyRange.bound([projectId], [projectId, ARRAY_KEY_ABOVE_ALL_NUMBER_KEYS]);
export const listTakes = projectId => listFromIndex(TAKES_STORE, takeKeyRangeOfProject(projectId), "next", ([, created, id, name]) => ({ id, projectId, name, created }));
export async function saveTake(take) {
  if (take.projectId == null) throw new TypeError("saveTake: take.projectId is necessary");
  let projectIsMissing = false;
  const takeId = await inTransaction([PROJECTS_STORE, TAKES_STORE], "readwrite", transaction => {
    transaction.objectStore(PROJECTS_STORE).getKey(take.projectId).onsuccess = event => {
      projectIsMissing = event.target.result === undefined;
      if (projectIsMissing) transaction.abort();
    };
    return transaction.objectStore(TAKES_STORE).put({ ...take, name: nameOrEmpty(take), created: take.created ?? Date.now() });
  }).catch(error => { if (!projectIsMissing) throw error; });
  return projectIsMissing ? null : takeId;
}
export const loadTake = id => inTransaction(TAKES_STORE, "readonly", transaction => transaction.objectStore(TAKES_STORE).get(id));
export const deleteTake = id => inTransaction(TAKES_STORE, "readwrite", transaction => { transaction.objectStore(TAKES_STORE).delete(id); });
