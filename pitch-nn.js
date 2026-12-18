const VOICE_MIN_HZ = 70, VOICE_MAX_HZ = 1000;
const MODEL_SAMPLE_RATE = 16000, MODEL_HOP_SAMPLES = 256, MODEL_INPUT_PEAK = 0.9, MODEL_VOICED_CONFIDENCE = 0.5;
const MODEL_FRAMES_PER_RUN = 1875, MODEL_CONTEXT_FRAMES_BEFORE = 11, MODEL_CONTEXT_FRAMES_AFTER = 10;
const OUTPUT_HOP_SECONDS = 0.01, DIGITAL_SILENCE_PEAK = 1e-3;
const REFINE_LOWPASS_HZ = 2500, REFINE_WINDOW_SECONDS = 0.03, REFINE_SEARCH_RATIO = 1.012;
const PROGRESS_SHARE_OF_MODEL = 0.9;
const WORKER_SILENCE_LIMIT_MILLISECONDS = 30000;

let pitchWorker;

export async function detectPitchNeural(monoSamples, sampleRate, { onProgress } = {}) {
  const worker = pitchWorker ??= new Worker(import.meta.url, { type: "module" });
  let silenceTimer;
  try {
    return await new Promise((resolve, reject) => {
      const waitForNextMessage = () => {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => reject(new Error(`the pitch Worker sent no message for ${WORKER_SILENCE_LIMIT_MILLISECONDS / 1000} s`)), WORKER_SILENCE_LIMIT_MILLISECONDS);
      };
      worker.onmessage = ({ data: message }) => {
        waitForNextMessage();
        if (message.error) reject(new Error(message.error));
        else if (message.pitchHz) resolve(message);
        else onProgress?.(message.progress);
      };
      worker.onerror = event => reject(new Error(event.message ?? "the pitch Worker does not load"));
      worker.postMessage({ monoSamples, sampleRate });
      waitForNextMessage();
    });
  } catch (error) {
    worker.terminate();
    pitchWorker = null;
    throw error;
  } finally {
    clearTimeout(silenceTimer);
  }
}

function greatestCommonDivisor(a, b) {
  return b ? greatestCommonDivisor(b, a % b) : a;
}

function peakOf(samples, start = 0, end = samples.length) {
  let peak = 0;
  for (let i = Math.max(0, start); i < Math.min(samples.length, end); i++) peak = Math.max(peak, Math.abs(samples[i]));
  return peak;
}

function resampleWithLowpass(input, inputRate, outputRate, cutoffHz) {
  const divisor = greatestCommonDivisor(inputRate, outputRate);
  const upFactor = outputRate / divisor, downFactor = inputRate / divisor;
  const sincZeroCrossingsPerSide = 9, cutoffPerInputSample = 2 * cutoffHz / inputRate;
  const halfWidth = Math.ceil(sincZeroCrossingsPerSide / cutoffPerInputSample), tapCount = 2 * halfWidth + 1;
  const tapsOfEachPhase = new Float32Array(upFactor * tapCount);
  for (let phase = 0; phase < upFactor; phase++) {
    for (let tap = 0; tap < tapCount; tap++) {
      const distance = tap - halfWidth - phase / upFactor;
      const sinc = distance ? Math.sin(Math.PI * cutoffPerInputSample * distance) / (Math.PI * distance) : cutoffPerInputSample;
      const hannWindow = 0.5 + 0.5 * Math.cos(Math.PI * distance / (halfWidth + 1));
      tapsOfEachPhase[phase * tapCount + tap] = sinc * hannWindow;
    }
  }
  const output = new Float32Array(Math.floor(input.length * upFactor / downFactor));
  for (let outputIndex = 0; outputIndex < output.length; outputIndex++) {
    const positionInUpsampledInput = outputIndex * downFactor;
    const firstInputIndex = Math.floor(positionInUpsampledInput / upFactor) - halfWidth;
    const firstTapOfPhase = (positionInUpsampledInput % upFactor) * tapCount;
    let sum = 0;
    for (let tap = Math.max(0, -firstInputIndex); tap < tapCount && firstInputIndex + tap < input.length; tap++) {
      sum += input[firstInputIndex + tap] * tapsOfEachPhase[firstTapOfPhase + tap];
    }
    output[outputIndex] = sum;
  }
  return output;
}

function refinePitchAtFullRate(lowpassedSamples, sampleRate, centerSample, approximateHz) {
  const approximatePeriod = sampleRate / approximateHz, windowLength = Math.round(REFINE_WINDOW_SECONDS * sampleRate);
  const firstLag = Math.floor(approximatePeriod / REFINE_SEARCH_RATIO) - 1;
  const lagCount = Math.ceil(approximatePeriod * REFINE_SEARCH_RATIO) + 2 - firstLag;
  const windowStart = Math.round(centerSample - (windowLength + approximatePeriod) / 2);
  if (peakOf(lowpassedSamples, windowStart, windowStart + windowLength) < DIGITAL_SILENCE_PEAK) return 0;
  const windowAndLagsAreInsideTheTake = windowStart >= 0 && windowStart + windowLength + firstLag + lagCount <= lowpassedSamples.length;
  if (!windowAndLagsAreInsideTheTake) return approximateHz;

  const differenceAtLag = new Float64Array(lagCount);
  for (let lagIndex = 0; lagIndex < lagCount; lagIndex++) {
    let sumOfSquares = 0;
    for (let i = windowStart; i < windowStart + windowLength; i++) {
      const difference = lowpassedSamples[i] - lowpassedSamples[i + firstLag + lagIndex];
      sumOfSquares += difference * difference;
    }
    differenceAtLag[lagIndex] = sumOfSquares;
  }
  let bestLagIndex = 1;
  for (let lagIndex = 2; lagIndex < lagCount - 1; lagIndex++) {
    if (differenceAtLag[lagIndex] < differenceAtLag[bestLagIndex]) bestLagIndex = lagIndex;
  }
  const before = differenceAtLag[bestLagIndex - 1], best = differenceAtLag[bestLagIndex], after = differenceAtLag[bestLagIndex + 1];
  const curvature = before - 2 * best + after;
  const parabolaMinimumOffset = curvature > 0 ? Math.max(-1, Math.min(1, (before - after) / (2 * curvature))) : 0;
  return sampleRate / (firstLag + bestLagIndex + parabolaMinimumOffset);
}

let onnxRuntime, modelSession;

async function loadModelOnFirstCall() {
  if (modelSession) return;
  onnxRuntime = await import("./vendor/onnxruntime-web/ort.wasm.bundle.min.mjs");
  modelSession = await onnxRuntime.InferenceSession.create(new URL("./vendor/swiftf0/model.onnx", import.meta.url).href);
}

async function runModelInPartsWithContext(modelAudio, reportProgress) {
  const frameCount = Math.floor(modelAudio.length / MODEL_HOP_SAMPLES);
  const pitchHz = new Float32Array(frameCount), confidence = new Float32Array(frameCount);
  const scalarTensor = value => new onnxRuntime.Tensor("float32", [value], []);
  for (let partStart = 0; partStart < frameCount; partStart += MODEL_FRAMES_PER_RUN) {
    const partEnd = Math.min(partStart + MODEL_FRAMES_PER_RUN, frameCount);
    const firstFrame = Math.max(0, partStart - MODEL_CONTEXT_FRAMES_BEFORE);
    const endSample = partEnd < frameCount ? (partEnd + MODEL_CONTEXT_FRAMES_AFTER) * MODEL_HOP_SAMPLES : modelAudio.length;
    const audio = modelAudio.subarray(firstFrame * MODEL_HOP_SAMPLES, endSample);
    const result = await modelSession.run({
      audio: new onnxRuntime.Tensor("float32", audio, [1, audio.length]),
      fmin: scalarTensor(VOICE_MIN_HZ),
      fmax: scalarTensor(VOICE_MAX_HZ),
    });
    pitchHz.set(result.pitch.data.subarray(partStart - firstFrame, partEnd - firstFrame), partStart);
    confidence.set(result.confidence.data.subarray(partStart - firstFrame, partEnd - firstFrame), partStart);
    reportProgress(partEnd / frameCount);
  }
  return { pitchHz, confidence, frameCount };
}

function approximatePitchBetweenModelFrames(model, modelFramePosition) {
  const earlier = Math.floor(modelFramePosition), later = Math.min(earlier + 1, model.frameCount - 1);
  const weightOfLater = modelFramePosition - earlier;
  const confidence = model.confidence[earlier] * (1 - weightOfLater) + model.confidence[later] * weightOfLater;
  if (!(confidence >= MODEL_VOICED_CONFIDENCE)) return 0;
  const bothFramesAreVoiced = Math.min(model.confidence[earlier], model.confidence[later]) >= MODEL_VOICED_CONFIDENCE;
  if (bothFramesAreVoiced) return model.pitchHz[earlier] ** (1 - weightOfLater) * model.pitchHz[later] ** weightOfLater;
  return model.confidence[earlier] > model.confidence[later] ? model.pitchHz[earlier] : model.pitchHz[later];
}

async function detectPitchInWorker(monoSamples, sampleRate) {
  await loadModelOnFirstCall();
  const gainToModelPeak = MODEL_INPUT_PEAK / peakOf(monoSamples);
  if (Number.isFinite(gainToModelPeak)) for (let i = 0; i < monoSamples.length; i++) monoSamples[i] *= gainToModelPeak;
  const modelAudio = resampleWithLowpass(monoSamples, sampleRate, MODEL_SAMPLE_RATE, 0.45 * MODEL_SAMPLE_RATE);
  const model = await runModelInPartsWithContext(modelAudio, fraction => postMessage({ progress: PROGRESS_SHARE_OF_MODEL * fraction }));

  const lowpassedSamples = resampleWithLowpass(monoSamples, sampleRate, sampleRate, REFINE_LOWPASS_HZ);
  const hop = Math.round(sampleRate * OUTPUT_HOP_SECONDS), pitchHz = new Float32Array(Math.floor(monoSamples.length / hop));
  const modelFramesPerSample = MODEL_SAMPLE_RATE / sampleRate / MODEL_HOP_SAMPLES;
  for (let frame = 0; frame < pitchHz.length; frame++) {
    const approximateHz = approximatePitchBetweenModelFrames(model, frame * hop * modelFramesPerSample);
    if (approximateHz) pitchHz[frame] = refinePitchAtFullRate(lowpassedSamples, sampleRate, frame * hop, approximateHz);
  }
  return { pitchHz, hop };
}

if (typeof WorkerGlobalScope !== "undefined") {
  onmessage = async ({ data: { monoSamples, sampleRate } }) => {
    try {
      const result = await detectPitchInWorker(monoSamples, sampleRate);
      postMessage(result, [result.pitchHz.buffer]);
    } catch (error) {
      postMessage({ error: String(error) });
    }
  };
}
