const DEFAULT_MAX_NOISE_REDUCTION_DB = 12;
const WORKER_SILENCE_LIMIT_MILLISECONDS = 30000;

const vendorFileUrl = fileName => new URL("vendor/deepfilternet/" + fileName, import.meta.url);
let compiledAssets;
let previousCall = Promise.resolve();

export function denoise(monoSamples, sampleRate, { maxNoiseReductionDb = DEFAULT_MAX_NOISE_REDUCTION_DB, onProgress } = {}) {
  const result = previousCall.then(async () => {
    compiledAssets ??= Promise.all([
      WebAssembly.compileStreaming(fetch(vendorFileUrl("df_bg.wasm"))),
      fetch(vendorFileUrl("DeepFilterNet3_onnx.tar.gz")).then(response => response.arrayBuffer()),
    ]);
    const [wasmModule, modelBytes] = await compiledAssets;
    const worker = new Worker(new URL("denoise-worker.js", import.meta.url), { type: "module" });
    let silenceTimer;
    try {
      return await new Promise((resolve, reject) => {
        const waitForNextMessage = () => {
          clearTimeout(silenceTimer);
          silenceTimer = setTimeout(() => reject(new Error(`denoise: the Worker sent no message for ${WORKER_SILENCE_LIMIT_MILLISECONDS / 1000} s`)), WORKER_SILENCE_LIMIT_MILLISECONDS);
        };
        worker.onmessage = ({ data: message }) => {
          waitForNextMessage();
          if (message.denoisedSamples) resolve(message.denoisedSamples);
          else onProgress?.(message);
        };
        worker.onerror = event => reject(new Error("denoise: " + event.message));
        worker.postMessage({ wasmModule, modelBytes, monoSamples, sampleRate, maxNoiseReductionDb });
        waitForNextMessage();
      });
    } finally {
      clearTimeout(silenceTimer);
      worker.terminate();
    }
  });
  previousCall = result.catch(() => {});
  return result;
}
