import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export async function withPage(pagePath, runTest, { args = [] } = {}) {
  const serverPort = 20000 + Math.floor(Math.random() * 20000), debuggingPort = serverPort + 1;
  const profileDirectory = mkdtempSync(join(tmpdir(), "vb-chrome-"));
  const server = spawn("python3", ["-m", "http.server", serverPort, "--bind", "127.0.0.1"], { cwd: projectRoot, stdio: "ignore" });
  const chrome = spawn(CHROME_PATH, ["--headless=new", `--remote-debugging-port=${debuggingPort}`, "--mute-audio",
    "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    `--user-data-dir=${profileDirectory}`, ...args, "about:blank"], { stdio: "ignore" });
  try {
    let tab;
    for (let attempt = 0; !tab; attempt++) {
      try { tab = await (await fetch(`http://127.0.0.1:${debuggingPort}/json/new?about:blank`, { method: "PUT" })).json(); }
      catch (error) { if (attempt > 100) throw error; await sleep(200); }
    }
    const socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise(resolve => socket.onopen = resolve);
    let lastCommandId = 0, onPageLoaded;
    const pendingCommands = new Map(), problems = [], eventListeners = [];
    socket.onmessage = event => {
      const message = JSON.parse(event.data), params = message.params;
      if (message.id) return pendingCommands.get(message.id)(message.result ?? message);
      for (const listener of eventListeners) listener(message.method, params);
      if (message.method === "Page.loadEventFired") onPageLoaded?.();
      if (message.method === "Runtime.exceptionThrown") problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (message.method === "Runtime.consoleAPICalled" && params.type === "error") problems.push(params.args.map(argument => argument.value ?? argument.description).join(" "));
      if (message.method === "Log.entryAdded" && params.entry.level === "error") problems.push(`${params.entry.text} ${params.entry.url ?? ""}`);
    };
    const send = (method, params = {}) => new Promise(resolve => { pendingCommands.set(++lastCommandId, resolve); socket.send(JSON.stringify({ id: lastCommandId, method, params })); });
    const js = async expression => {
      const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result.value;
    };
    const until = async (expression, timeoutMilliseconds = 20000) => {
      for (let waited = 0; waited < timeoutMilliseconds; waited += 200) { if (await js(expression)) return; await sleep(200); }
      throw new Error("timeout: " + expression);
    };
    const screenshot = async file => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot")).data, "base64"));
    const setFiles = async (selector, files) => {
      const { root: document } = await send("DOM.getDocument");
      const { nodeId } = await send("DOM.querySelector", { nodeId: document.nodeId, selector });
      await send("DOM.setFileInputFiles", { nodeId, files });
      await js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new Event("change"))`);
    };
    for (const domain of ["Runtime", "Log", "Page", "DOM"]) await send(domain + ".enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
    const pageLoaded = new Promise(resolve => onPageLoaded = resolve);
    await send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/${pagePath}` });
    await pageLoaded;
    const onEvent = listener => eventListeners.push(listener);
    return await runTest({ js, send, until, sleep, screenshot, setFiles, problems, onEvent });
  } finally {
    chrome.kill();
    server.kill();
    await sleep(300);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
}
