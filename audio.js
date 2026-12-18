import { startTap } from "./wav.js";

export const PLATE_NAME = "Plate";
const PLATE_SECONDS = 1.8, PLATE_DECAY_RATE = 6.9, PLATE_NOISE_SMOOTHING = 0.35;
const START_LEAD_SECONDS = 0.1;
const DYNAMICS_COMPRESSOR_DELAY_SECONDS = 0.006;
const BACKING_TO_SPEAKER_DELAY_SECONDS = 2 * DYNAMICS_COMPRESSOR_DELAY_SECONDS;
const CONTROL_SMOOTHING_SECONDS = 0.02;
const MILLISECONDS_PER_SECOND = 1000;
const ANALYSER_FFT_SIZE = 4096;

function plateImpulse(audioContext) {
  const sampleCount = audioContext.sampleRate * PLATE_SECONDS, buffer = audioContext.createBuffer(2, sampleCount, audioContext.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const channelData = buffer.getChannelData(channel);
    let lowpassedNoise = 0;
    for (let i = 0; i < sampleCount; i++) {
      lowpassedNoise += PLATE_NOISE_SMOOTHING * (Math.random() * 2 - 1 - lowpassedNoise);
      channelData[i] = lowpassedNoise * Math.exp(-PLATE_DECAY_RATE * i / sampleCount);
    }
  }
  return buffer;
}

function samplesFromIndex(samples, firstIndex) {
  if (firstIndex >= 0) return samples.subarray(Math.min(firstIndex, samples.length));
  const padded = new Float32Array(samples.length - firstIndex);
  padded.set(samples, -firstIndex);
  return padded;
}

export async function createAudioEngine() {
  const audioContext = new AudioContext(), sampleRate = audioContext.sampleRate;
  for (const workletModule of ["dsp.js", "fx.js", "wav.js"]) await audioContext.audioWorklet.addModule(workletModule);
  const rooms = await (await fetch("rooms/index.json")).json();

  const voiceNode = new AudioWorkletNode(audioContext, "psola", { numberOfInputs: 0, outputChannelCount: [1] });
  const gate = new AudioWorkletNode(audioContext, "gate"), deEsser = new AudioWorkletNode(audioContext, "deesser");
  const equalizerBand = (type, frequency, gain = 0) => new BiquadFilterNode(audioContext, { type, frequency, gain, Q: 0.7 });
  const studioChain = [deEsser, equalizerBand("highpass", 90), equalizerBand("peaking", 300, -3), equalizerBand("peaking", 4000, 3), equalizerBand("highshelf", 10000, 4),
    new DynamicsCompressorNode(audioContext, { threshold: -24, knee: 12, ratio: 4, attack: 0.005, release: 0.15 })];
  studioChain.reduce((source, destination) => source.connect(destination));
  const reverb = new ConvolverNode(audioContext, { buffer: plateImpulse(audioContext) }), reverbGain = new GainNode(audioContext);
  const voiceBus = new GainNode(audioContext), studioOffDelay = new DelayNode(audioContext, { delayTime: DYNAMICS_COMPRESSOR_DELAY_SECONDS });
  const backingDelay = new DelayNode(audioContext, { delayTime: DYNAMICS_COMPRESSOR_DELAY_SECONDS }), backingGain = new GainNode(audioContext);
  const limiter = new DynamicsCompressorNode(audioContext, { threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.08 });
  const master = new GainNode(audioContext);
  gate.connect(deEsser);
  studioChain.at(-1).connect(voiceBus);
  studioChain.at(-1).connect(reverb).connect(reverbGain).connect(voiceBus);
  studioOffDelay.connect(voiceBus);
  backingDelay.connect(backingGain).connect(limiter);
  voiceBus.connect(limiter).connect(master).connect(audioContext.destination);

  const impulseOfRoom = new Map([[PLATE_NAME, Promise.resolve(reverb.buffer)]]);
  let requestedRoom = PLATE_NAME, backingSource = null, schedule = null, capture = null, voiceDestination = null;

  function routeVoice({ studioSound, gateOn }) {
    const destination = !studioSound ? studioOffDelay : gateOn ? gate : deEsser;
    if (destination === voiceDestination) return;
    voiceNode.disconnect();
    voiceNode.connect(destination);
    voiceDestination = destination;
  }

  async function selectRoom(name) {
    requestedRoom = name;
    if (!impulseOfRoom.has(name)) {
      const room = rooms.find(candidate => candidate.name === name);
      impulseOfRoom.set(name, fetch("rooms/" + room.file).then(response => response.arrayBuffer()).then(bytes => audioContext.decodeAudioData(bytes)));
    }
    const impulse = await impulseOfRoom.get(name);
    if (requestedRoom === name) reverb.buffer = impulse;
  }

  function startTapOn(sourceNode, channelCount) {
    const tapNode = new AudioWorkletNode(audioContext, "tap", { numberOfOutputs: 0, channelCount, channelCountMode: "explicit" });
    sourceNode.connect(tapNode);
    return { sourceNode, tapNode, recording: startTap(tapNode) };
  }

  async function stopTap({ sourceNode, tapNode, recording }) {
    const result = await recording.stop();
    sourceNode.disconnect(tapNode);
    return result;
  }

  function startBacking(buffer, startFrame, offsetFrames) {
    backingSource?.stop();
    backingSource = new AudioBufferSourceNode(audioContext, { buffer });
    backingSource.connect(backingDelay);
    backingSource.start(startFrame / sampleRate, offsetFrames / sampleRate);
  }

  function stopBacking() {
    backingSource?.stop();
    backingSource = null;
  }

  const nextStartFrame = () => Math.ceil((audioContext.currentTime + START_LEAD_SECONDS) * sampleRate);

  function play({ operation, fromSample, takeLength, backingBuffer }) {
    audioContext.resume();
    stopBacking();
    const startFrame = nextStartFrame();
    const takeFrames = Math.max(0, takeLength - fromSample), backingFrames = backingBuffer ? Math.max(0, backingBuffer.length - fromSample) : 0;
    const endFrame = startFrame + Math.max(takeFrames, backingFrames);
    voiceNode.port.postMessage({ play: { operation, startFrame, fromSample, endFrame } });
    if (backingFrames > 0) startBacking(backingBuffer, startFrame, fromSample);
    schedule = { startFrame, fromSample };
    capture ??= { tap: startTapOn(master, 2), startFrame };
  }

  function playbackPosition() {
    if (!schedule) return 0;
    return schedule.fromSample + Math.max(0, audioContext.currentTime * sampleRate - schedule.startFrame);
  }

  async function stop() {
    voiceNode.port.postMessage({ stop: true });
    stopBacking();
    schedule = null;
    const finishedCapture = capture;
    capture = null;
    if (!finishedCapture) return null;
    const { channels, firstSampleFrame } = await stopTap(finishedCapture.tap);
    const framesBeforeStart = Math.max(0, finishedCapture.startFrame - firstSampleFrame);
    return channels.map(channel => channel.subarray(framesBeforeStart));
  }

  const framesOf = segments => segments.reduce((sum, segment) => sum + segment.length, 0);
  const queued = (recording, work) => recording.queue = recording.queue.then(work);
  const stopMicrophoneTracks = ({ stream }) => stream.getTracks().forEach(track => track.stop());

  function startSegment(recording) {
    recording.tap = startTapOn(recording.microphone, 1);
    if (!recording.backingBuffer) return;
    recording.backingStartFrame = nextStartFrame();
    const offsetFrames = framesOf(recording.segments);
    if (offsetFrames < recording.backingBuffer.length) startBacking(recording.backingBuffer, recording.backingStartFrame, offsetFrames);
  }

  function estimatedRoundTripSeconds(stream) {
    const microphoneLatency = stream.getAudioTracks()[0]?.getSettings().latency ?? 0;
    return audioContext.baseLatency + audioContext.outputLatency + microphoneLatency;
  }

  async function endSegment(recording, timingCorrectionMs) {
    const { tap, backingStartFrame } = recording;
    recording.tap = null;
    stopBacking();
    const roundTripSeconds = estimatedRoundTripSeconds(recording.stream);
    const { channels: [samples], firstSampleFrame } = await stopTap(tap);
    if (backingStartFrame == null) return recording.segments.push(samples);
    const delaySeconds = BACKING_TO_SPEAKER_DELAY_SECONDS + roundTripSeconds + timingCorrectionMs / MILLISECONDS_PER_SECOND;
    recording.segments.push(samplesFromIndex(samples, backingStartFrame + Math.round(delaySeconds * sampleRate) - firstSampleFrame));
  }

  function startRecording(stream, backingBuffer) {
    const microphone = new MediaStreamAudioSourceNode(audioContext, { mediaStream: stream });
    const analyser = new AnalyserNode(audioContext, { fftSize: ANALYSER_FFT_SIZE });
    microphone.connect(analyser);
    const recording = { stream, microphone, analyser, liveSamples: new Float32Array(ANALYSER_FFT_SIZE), backingBuffer, segments: [], tap: null, backingStartFrame: null,
      queue: Promise.resolve(), finishedSeconds: 0, segmentStartTime: audioContext.currentTime };
    startSegment(recording);
    return recording;
  }

  function recordedSeconds({ finishedSeconds, segmentStartTime }) {
    return finishedSeconds + (segmentStartTime == null ? 0 : audioContext.currentTime - segmentStartTime);
  }

  function readLiveSamples(recording) {
    recording.analyser.getFloatTimeDomainData(recording.liveSamples);
    return recording.liveSamples;
  }

  function pauseRecording(recording, timingCorrectionMs) {
    recording.finishedSeconds = recordedSeconds(recording);
    recording.segmentStartTime = null;
    return queued(recording, () => endSegment(recording, timingCorrectionMs));
  }

  function resumeRecording(recording) {
    recording.segmentStartTime = audioContext.currentTime;
    return queued(recording, () => startSegment(recording));
  }

  async function finishRecording(recording, timingCorrectionMs) {
    await queued(recording, () => recording.tap && endSegment(recording, timingCorrectionMs));
    stopMicrophoneTracks(recording);
    recording.microphone.disconnect();
    const joined = new Float32Array(framesOf(recording.segments));
    recording.segments.reduce((offset, segment) => (joined.set(segment, offset), offset + segment.length), 0);
    return joined;
  }

  function cancelRecording(recording) {
    stopMicrophoneTracks(recording);
    return queued(recording, async () => {
      stopBacking();
      if (recording.tap) await stopTap(recording.tap);
      recording.microphone.disconnect();
    });
  }

  function setSmoothly(audioParam, value) {
    audioParam.setTargetAtTime(value, audioContext.currentTime, CONTROL_SMOOTHING_SECONDS);
  }

  return {
    audioContext, roomNames: [PLATE_NAME, ...rooms.map(room => room.name)],
    setTake: (take, settings) => voiceNode.port.postMessage({ take, settings }),
    sendSettings: settings => voiceNode.port.postMessage({ settings }),
    onPlaybackEnded: callback => voiceNode.port.onmessage = ({ data: message }) => callback(message.endedOperation),
    routeVoice, selectRoom, play, playbackPosition, stop, startRecording, finishRecording, pauseRecording, resumeRecording, cancelRecording, recordedSeconds, readLiveSamples,
    setVoiceLevel: gain => setSmoothly(voiceBus.gain, gain),
    setBackingLevel: gain => setSmoothly(backingGain.gain, gain),
    setReverbAmount: gain => setSmoothly(reverbGain.gain, gain),
    setGateThreshold: thresholdDb => gate.parameters.get("threshold").value = thresholdDb,
    setDeEsserAmount: amountDb => deEsser.parameters.get("amount").value = amountDb,
  };
}
