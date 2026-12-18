import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { withPage } from "./chrome.mjs";

const readClipAsBase64 = (path, sampleRate) => execFileSync("ffmpeg", ["-v", "error", "-i", path, "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "-"],
  { maxBuffer: 1 << 26 }).toString("base64");

const SPEECH_PATH = "/tmp/vb-assets/speech.wav", SING_PATH = "/tmp/vb-assets/sing.wav";
const DEFAULT_MAX_NOISE_REDUCTION_DB = 12, NO_NOISE_REDUCTION_LIMIT_DB = 100;
const cases = [
  ["speech", SPEECH_PATH, 48000, DEFAULT_MAX_NOISE_REDUCTION_DB], ["speech", SPEECH_PATH, 48000, NO_NOISE_REDUCTION_LIMIT_DB], ["speech", SPEECH_PATH, 44100, DEFAULT_MAX_NOISE_REDUCTION_DB],
  ["sing", SING_PATH, 48000, DEFAULT_MAX_NOISE_REDUCTION_DB], ["sing", SING_PATH, 48000, NO_NOISE_REDUCTION_LIMIT_DB],
];
const REAL_CLIPS_FOLDER = "/tmp/vb-denoise/real";
for (const name of ["twinkle", "rain"]) {
  const path = `${REAL_CLIPS_FOLDER}/${name}.wav`;
  if (existsSync(path)) cases.push([name + " (real)", path, 48000, DEFAULT_MAX_NOISE_REDUCTION_DB], [name + " (real)", path, 48000, NO_NOISE_REDUCTION_LIMIT_DB]);
  else console.log(`The clip ${path} is not there. The test continues without it.`);
}

async function measureInPage(base64Cases) {
  const decodeBase64Pcm = base64 => Float32Array.from(new Int16Array(Uint8Array.from(atob(base64), character => character.charCodeAt(0)).buffer), value => value / 32768);
  const dotProduct = (first, second, startIndex = 0, endIndex = first.length) => { let sum = 0; for (let i = startIndex; i < endIndex; i++) sum += first[i] * second[i]; return sum; };
  const roundToHundredths = value => Math.round(value * 100) / 100;

  const siSdrDb = (signal, reference) => {
    const scale = dotProduct(signal, reference) / dotProduct(reference, reference);
    let errorEnergy = 0;
    for (let i = 0; i < reference.length; i++) errorEnergy += (signal[i] - scale * reference[i]) ** 2;
    return roundToHundredths(10 * Math.log10(scale * scale * dotProduct(reference, reference) / errorEnergy));
  };

  let noiseSeed = 1;
  const whiteNoise = length => Float32Array.from({ length }, () => (noiseSeed = Math.imul(noiseSeed, 1664525) + 1013904223 >>> 0) / 2 ** 31 - 1);
  const addWhiteNoise = (samples, snrDb) => {
    const noise = whiteNoise(samples.length), noiseScale = Math.sqrt(dotProduct(samples, samples) / dotProduct(noise, noise) / 10 ** (snrDb / 10));
    return samples.map((value, i) => value + noiseScale * noise[i]);
  };

  const lagOfOutput = (input, output, sampleRate) => {
    let bestCorrelation = -Infinity, bestLag = 0;
    for (let lag = -2000; lag <= 2000; lag++) {
      let correlation = 0;
      for (let i = sampleRate; i < 3 * sampleRate; i++) correlation += input[i] * output[i + lag];
      if (correlation > bestCorrelation) { bestCorrelation = correlation; bestLag = lag; }
    }
    return bestLag;
  };

  const voiceLevelDb = (output, reference, sampleRate) => {
    const frameLength = sampleRate / 50, frames = [];
    for (let i = 0; i + frameLength <= reference.length; i += frameLength) {
      frames.push({ correlation: dotProduct(output, reference, i, i + frameLength), referenceEnergy: dotProduct(reference, reference, i, i + frameLength) });
    }
    const voicedThreshold = Math.max(...frames.map(frame => frame.referenceEnergy)) / 100, voicedFrames = frames.filter(frame => frame.referenceEnergy > voicedThreshold);
    const levelDb = (correlation, referenceEnergy) => roundToHundredths(20 * Math.log10(Math.max(correlation, 1e-9) / referenceEnergy));
    const levelOfEachFrame = voicedFrames.map(frame => levelDb(frame.correlation, frame.referenceEnergy)).sort((first, second) => first - second);
    return [levelDb(voicedFrames.reduce((sum, frame) => sum + frame.correlation, 0), voicedFrames.reduce((sum, frame) => sum + frame.referenceEnergy, 0)), levelOfEachFrame[Math.floor(levelOfEachFrame.length / 20)]];
  };

  let longestStallMs = 0, lastTickMs = performance.now();
  setInterval(() => { const now = performance.now(); longestStallMs = Math.max(longestStallMs, now - lastTickMs); lastTickMs = now; }, 5);
  const timedSeconds = async work => {
    const startMs = lastTickMs = performance.now();
    longestStallMs = 0;
    const result = await work();
    return [result, (performance.now() - startMs) / 1000];
  };

  const results = {};
  const speech = decodeBase64Pcm(base64Cases[0][1]), noisySpeech = addWhiteNoise(speech, 10), noisySpeechCopy = noisySpeech.slice(), progressValues = [];
  const [firstResult, firstCallSeconds] = await timedSeconds(() => denoise(noisySpeech, 48000, { onProgress: progress => progressValues.push(progress) }));
  results.firstSeconds = roundToHundredths(firstCallSeconds);
  results.newArray = firstResult instanceof Float32Array && firstResult !== noisySpeech;
  results.inputNotChanged = noisySpeechCopy.every((value, i) => value === noisySpeech[i]);
  results.progressCalls = progressValues.length;
  results.progressOk = progressValues.every((progress, i) => progress >= 0 && progress <= 1 && (i === 0 || progress >= progressValues[i - 1])) && progressValues.at(-1) === 1;

  const measureSpeed = async sampleRate => {
    const twentySecondClip = new Float32Array(20 * sampleRate), noisyClip = addWhiteNoise(decodeBase64Pcm(base64Cases[sampleRate === 48000 ? 0 : 2][1]), 10);
    twentySecondClip.set(noisyClip);
    twentySecondClip.set(noisyClip, noisyClip.length);
    twentySecondClip.set(noisyClip.subarray(0, twentySecondClip.length - 2 * noisyClip.length), 2 * noisyClip.length);
    const [, startSeconds] = await timedSeconds(() => denoise(new Float32Array(sampleRate / 10), sampleRate));
    const messageTimes = [performance.now()];
    const [, twentySecondClipSeconds] = await timedSeconds(() => denoise(twentySecondClip, sampleRate, { onProgress: () => messageTimes.push(performance.now()) }));
    messageTimes.push(performance.now());
    const workerSilenceMs = Math.max(...messageTimes.slice(1).map((time, i) => time - messageTimes[i]));
    return { startSeconds: roundToHundredths(startSeconds), twentySecondClipSeconds: roundToHundredths(twentySecondClipSeconds), oneMinuteSeconds: roundToHundredths(startSeconds + 3 * (twentySecondClipSeconds - startSeconds)), stallMs: roundToHundredths(longestStallMs),
      workerSilenceMs: roundToHundredths(workerSilenceMs) };
  };
  results.speed48 = await measureSpeed(48000);
  results.speed44 = await measureSpeed(44100);

  results.cases = [];
  for (const [, base64Clip, sampleRate, maxNoiseReductionDb] of base64Cases) {
    const cleanClip = decodeBase64Pcm(base64Clip), noisyClip = addWhiteNoise(cleanClip, 10);
    const denoisedNoisy = await denoise(noisyClip, sampleRate, { maxNoiseReductionDb }), denoisedClean = await denoise(cleanClip, sampleRate, { maxNoiseReductionDb });
    const [voiceLevelAll, voiceLevelWorst] = voiceLevelDb(denoisedNoisy, cleanClip, sampleRate), [cleanVoiceLevelAll, cleanVoiceLevelWorst] = voiceLevelDb(denoisedClean, cleanClip, sampleRate);
    results.cases.push({
      sameLength: denoisedNoisy.length === cleanClip.length && denoisedClean.length === cleanClip.length,
      siSdrBefore: siSdrDb(noisyClip, cleanClip), siSdrAfter: siSdrDb(denoisedNoisy, cleanClip), voiceLevelAll, voiceLevelWorst, lagOfNoisyInput: lagOfOutput(cleanClip, denoisedNoisy, sampleRate),
      siSdrOfCleanInput: siSdrDb(denoisedClean, cleanClip), cleanVoiceLevelAll, cleanVoiceLevelWorst, lagOfCleanInput: lagOfOutput(cleanClip, denoisedClean, sampleRate),
    });
  }

  const makeAudioBuffer = data => { const audioBuffer = new AudioBuffer({ length: data.length, sampleRate: 48000 }); audioBuffer.copyToChannel(data, 0); return audioBuffer; };
  const roomTail = whiteNoise(0.4 * 48000).map((value, i) => i ? 0.025 * value * 10 ** (-3 * i / (0.4 * 48000)) : 1);
  const offlineContext = new OfflineAudioContext(1, speech.length, 48000);
  const source = new AudioBufferSourceNode(offlineContext, { buffer: makeAudioBuffer(speech) });
  source.connect(new ConvolverNode(offlineContext, { buffer: makeAudioBuffer(roomTail), disableNormalization: true })).connect(offlineContext.destination);
  source.start();
  const speechInRoom = (await offlineContext.startRendering()).getChannelData(0);
  results.echoBefore = siSdrDb(speechInRoom, speech);
  results.echoAfter = siSdrDb(await denoise(speechInRoom, 48000), speech);
  results.echoAfter100 = siSdrDb(await denoise(speechInRoom, 48000, { maxNoiseReductionDb: 100 }), speech);

  const settledCalls = await Promise.allSettled([denoise(speech.subarray(0, 100), 44100), denoise(null, 48000), denoise(new Float32Array(0), 48000)]);
  results.edges = settledCalls.map(call => call.status === "fulfilled" ? call.value.length : "rejected").join(", ");
  results.remote = performance.getEntriesByType("resource").map(entry => entry.name).filter(url => !url.startsWith(location.origin));
  return results;
}

const { measured, problems } = await withPage("tests/denoise.html", async page => {
  await page.until("window.denoise");
  await page.js(`window.cases = ${JSON.stringify(cases.map(([name, path, sampleRate, maxNoiseReductionDb]) => [name, readClipAsBase64(path, sampleRate), sampleRate, maxNoiseReductionDb]))}`);
  return { measured: await page.js(`(${measureInPage})(window.cases)`), problems: page.problems };
});

let failures = 0;
const checkLimit = (name, value, isPass, limit) => {
  if (!isPass) failures++;
  console.log(`${isPass ? "pass" : "FAIL"}  ${name}: ${value}  (limit: ${limit})`);
};
const printTable = (title, header, rows) => {
  console.log(`\n${title}\n${header}`);
  for (const row of rows) console.log(row.map(cell => String(cell).padEnd(16)).join(""));
};
const caseLabel = index => [cases[index][0], cases[index][2], cases[index][3]];

printTable("Noise reduction: clip plus white noise at 10 dB SNR. SI-SDR in dB against the clean clip (higher is better).",
  "clip            sr              attenDb         before          after           change",
  measured.cases.map((result, i) => [...caseLabel(i), result.siSdrBefore, result.siSdrAfter, (result.siSdrAfter - result.siSdrBefore).toFixed(2)]));
printTable("Voice level in the voiced parts after denoise, in dB against the clean clip (0 is no loss, a value nearer to 0 is better).\n"
  + "`all` is all voiced frames together. `worst 5%` is the 20 ms frame at the 5th percentile.",
  "clip            sr              attenDb         noisy: all      noisy: worst 5% clean: all      clean: worst 5%",
  measured.cases.map((result, i) => [...caseLabel(i), result.voiceLevelAll, result.voiceLevelWorst, result.cleanVoiceLevelAll, result.cleanVoiceLevelWorst]));
printTable("Damage on a clean input: SI-SDR in dB of the output against the clean input (higher is better).",
  "clip            sr              attenDb         SI-SDR",
  measured.cases.map((result, i) => [...caseLabel(i), result.siSdrOfCleanInput]));
printTable("Lag of the output after the input in samples, integer resolution (0 is best).",
  "clip            sr              attenDb         noisy input     clean input",
  measured.cases.map((result, i) => [...caseLabel(i), result.lagOfNoisyInput, result.lagOfCleanInput]));
printTable("Speed in Chrome, in seconds (lower is better). `start` is the time for a clip of 0.1 s. `20 s clip` is the measured time\n"
  + "for 20 s of audio, the start included. `1 minute` is start + 3 * (20 s clip - start). The last column is the longest time\n"
  + "with no message from the Worker during the 20 s clip, the wait for the WASM and the model files included (lower is better).",
  "sr              start           20 s clip       1 minute        page stall ms   Worker silence ms",
  [[48000, ...Object.values(measured.speed48)], [44100, ...Object.values(measured.speed44)]]);
console.log(`\nFirst call, 8.5 s clip, with the load of the WASM and the model: ${measured.firstSeconds} s (lower is better).`);
console.log(`Room echo (speech in a synthetic room, decay 0.4 s), SI-SDR in dB against the dry speech (higher is better): `
  + `before ${measured.echoBefore}, after ${measured.echoAfter} (attenDb 12), after ${measured.echoAfter100} (attenDb 100).\n`);

checkLimit("page errors", problems.length ? problems.join(" | ") : "none", problems.length === 0, "none");
checkLimit("the result is a new Float32Array and the input does not change", measured.newArray && measured.inputNotChanged, measured.newArray && measured.inputNotChanged, "true");
checkLimit("onProgress goes up and ends at 1; number of calls", measured.progressCalls, measured.progressOk && measured.progressCalls > 2, "> 2");
measured.cases.forEach((result, i) => {
  const name = caseLabel(i).join(" "), isSung = cases[i][0] !== "speech";
  checkLimit(`${name}: output length is input length`, result.sameLength, result.sameLength, "true");
  checkLimit(`${name}: lag in samples, noisy and clean input`, `${result.lagOfNoisyInput}, ${result.lagOfCleanInput}`, result.lagOfNoisyInput === 0 && result.lagOfCleanInput === 0, "0 (1 ms is 48 samples)");
  if (!isSung) {
    checkLimit(`${name}: SI-SDR change on noisy speech in dB`, (result.siSdrAfter - result.siSdrBefore).toFixed(2), result.siSdrAfter - result.siSdrBefore >= 6, ">= 6");
    checkLimit(`${name}: voice level on noisy speech in dB`, result.voiceLevelAll, result.voiceLevelAll >= -1, ">= -1");
    checkLimit(`${name}: SI-SDR on clean speech in dB`, result.siSdrOfCleanInput, result.siSdrOfCleanInput >= 30, ">= 30");
  }
});
measured.cases.forEach((result, i) => {
  if (cases[i][0] === "speech" || cases[i][3] !== DEFAULT_MAX_NOISE_REDUCTION_DB) return;
  const name = caseLabel(i).join(" ");
  checkLimit(`${name}: SI-SDR change on noisy singing in dB (weak result)`, (result.siSdrAfter - result.siSdrBefore).toFixed(2), result.siSdrAfter - result.siSdrBefore >= -1, ">= -1");
  checkLimit(`${name}: voice level on noisy singing in dB (weak result)`, result.voiceLevelAll, result.voiceLevelAll >= -4.5, ">= -4.5");
  checkLimit(`${name}: worst 5% voice level on noisy singing in dB (weak result)`, result.voiceLevelWorst, result.voiceLevelWorst >= -12.5, ">= -12.5, the limit of attenDb 12");
});
for (const [sampleRate, speed] of [[48000, measured.speed48], [44100, measured.speed44]]) {
  checkLimit(`${sampleRate}: seconds for 1 minute of audio`, speed.oneMinuteSeconds, speed.oneMinuteSeconds <= 20, "<= 20");
  checkLimit(`${sampleRate}: longest page stall in ms`, speed.stallMs, speed.stallMs <= 100, "<= 100");
}
checkLimit("room echo: SI-SDR change in dB at the default attenDb (weak result)", (measured.echoAfter - measured.echoBefore).toFixed(2), measured.echoAfter - measured.echoBefore >= -1, ">= -1");
checkLimit("output lengths for inputs of 100 samples, null, and 0 samples at the same time", measured.edges, measured.edges === "100, rejected, 0", "100, rejected, 0");
checkLimit("requests to a different server", measured.remote.join(" ") || "none", measured.remote.length === 0, "none");

console.log(failures ? `\n${failures} checks FAIL` : "\nAll checks pass");
process.exit(failures ? 1 : 0);
