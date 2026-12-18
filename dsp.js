const VOICE_MIN_HZ = 70, VOICE_MAX_HZ = 1000;
const PITCH_CLASS_COUNT = 12, A4_MIDI_NOTE = 69, A4_HZ = 440;
const SNAP_SEARCH_RADIUS_NOTES = 6, SCALE_STEP_SEARCH_LIMIT_NOTES = 24;

const DOWNSAMPLE_FACTOR = 4, HOP_SECONDS = 0.01;
const YIN_THRESHOLD = 0.15, SILENT_MEAN_POWER = 1e-5, WINDOW_TO_LONGEST_LAG_RATIO = 1.5;
const FULL_RATE_LAG_PADDING = 2, MEDIAN_RADIUS_FRAMES = 2;

const UNVOICED_MARK_SPACING_HZ = 200;
const FIRST_MARK_SEARCH_RATIO = 0.5, FOLLOWING_MARK_SEARCH_RATIO = 0.2;

const RING_LENGTH_SAMPLES = 16384;
const MAX_HARMONY_VOICES = 4;
const SHIFT_STARTS_ON_TARGET = NaN;
const MIN_AUDIBLE_SHIFT_SEMITONES = 1e-3;
const SEMITONES_PER_OCTAVE = 12, LOW_VOICE_GAIN_DOUBLING_SEMITONES = 24;

export const SCALES = {
  Chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  Major: [0, 2, 4, 5, 7, 9, 11],
  Minor: [0, 2, 3, 5, 7, 8, 10],
};

export const hzToMidiNote = frequencyHz => A4_MIDI_NOTE + SEMITONES_PER_OCTAVE * Math.log2(frequencyHz / A4_HZ);

const pitchClassOf = note => ((note % PITCH_CLASS_COUNT) + PITCH_CLASS_COUNT) % PITCH_CLASS_COUNT;

const semitonesToRatio = semitones => 2 ** (semitones / SEMITONES_PER_OCTAVE);

export function snapToScale(midiNote, permittedPitchClasses) {
  let nearestNote = Math.round(midiNote), nearestDistance = Infinity;
  for (let note = Math.round(midiNote) - SNAP_SEARCH_RADIUS_NOTES; note <= Math.round(midiNote) + SNAP_SEARCH_RADIUS_NOTES; note++) {
    if (permittedPitchClasses[pitchClassOf(note)] && Math.abs(note - midiNote) < nearestDistance) {
      nearestDistance = Math.abs(note - midiNote);
      nearestNote = note;
    }
  }
  return nearestNote;
}

export function stepAlongScale(startNote, stepCount, permittedPitchClasses) {
  const direction = Math.sign(stepCount);
  let note = startNote;
  for (let stepsLeft = Math.abs(stepCount), searchedNotes = 0; stepsLeft > 0 && searchedNotes < SCALE_STEP_SEARCH_LIMIT_NOTES; searchedNotes++) {
    note += direction;
    if (permittedPitchClasses[pitchClassOf(note)]) stepsLeft--;
  }
  return note;
}

export function detectKey(pitchHz) {
  const noteCountOfPitchClass = new Array(PITCH_CLASS_COUNT).fill(0);
  for (const frameHz of pitchHz) if (frameHz > 0) noteCountOfPitchClass[pitchClassOf(Math.round(hzToMidiNote(frameHz)))]++;
  let bestKey = 0, bestScore = -1;
  for (let key = 0; key < PITCH_CLASS_COUNT; key++) {
    const score = SCALES.Major.reduce((total, interval) => total + noteCountOfPitchClass[(key + interval) % PITCH_CLASS_COUNT], 0);
    if (score > bestScore) { bestScore = score; bestKey = key; }
  }
  return bestKey;
}

function downsampleByAveraging(monoSamples) {
  const downsampled = new Float32Array(Math.floor(monoSamples.length / DOWNSAMPLE_FACTOR));
  for (let i = 0; i < downsampled.length; i++) {
    const first = DOWNSAMPLE_FACTOR * i;
    downsampled[i] = (monoSamples[first] + monoSamples[first + 1] + monoSamples[first + 2] + monoSamples[first + 3]) / DOWNSAMPLE_FACTOR;
  }
  return downsampled;
}

function fillNormalizedDifference(downsampled, windowStart, windowLength, longestLag, normalizedDifference) {
  let runningSum = 0;
  for (let lag = 1; lag <= longestLag + 1; lag++) {
    let sumOfSquares = 0;
    for (let j = 0; j < windowLength; j++) {
      const difference = downsampled[windowStart + j] - downsampled[windowStart + j + lag];
      sumOfSquares += difference * difference;
    }
    runningSum += sumOfSquares;
    normalizedDifference[lag] = sumOfSquares * lag / runningSum;
  }
}

function firstLagBelowThreshold(normalizedDifference, shortestLag, longestLag) {
  for (let lag = shortestLag; lag <= longestLag; lag++) {
    if (normalizedDifference[lag] < YIN_THRESHOLD) {
      while (lag < longestLag && normalizedDifference[lag + 1] < normalizedDifference[lag]) lag++;
      return lag;
    }
  }
  return 0;
}

function refinePeriodAtFullRate(monoSamples, downsampledWindowStart, downsampledWindowLength, coarseLag, differenceAtLag) {
  const fullRateWindowStart = downsampledWindowStart * DOWNSAMPLE_FACTOR, fullRateWindowLength = downsampledWindowLength * DOWNSAMPLE_FACTOR;
  const firstLag = coarseLag * DOWNSAMPLE_FACTOR - DOWNSAMPLE_FACTOR - FULL_RATE_LAG_PADDING;
  for (let lagIndex = 0; lagIndex < differenceAtLag.length; lagIndex++) {
    let sumOfSquares = 0;
    for (let j = 0; j < fullRateWindowLength; j++) {
      const difference = monoSamples[fullRateWindowStart + j] - monoSamples[fullRateWindowStart + j + firstLag + lagIndex];
      sumOfSquares += difference * difference;
    }
    differenceAtLag[lagIndex] = sumOfSquares;
  }
  let bestLagIndex = 1;
  for (let lagIndex = 2; lagIndex < differenceAtLag.length - 1; lagIndex++) {
    if (differenceAtLag[lagIndex] < differenceAtLag[bestLagIndex]) bestLagIndex = lagIndex;
  }
  const before = differenceAtLag[bestLagIndex - 1], best = differenceAtLag[bestLagIndex], after = differenceAtLag[bestLagIndex + 1];
  const curvature = before - 2 * best + after;
  const parabolaMinimumOffset = curvature ? (before - after) / (2 * curvature) : 0;
  return firstLag + bestLagIndex + parabolaMinimumOffset;
}

function medianFilterPitch(rawPitchHz, frameCount) {
  const filteredPitchHz = rawPitchHz.slice();
  for (let frame = MEDIAN_RADIUS_FRAMES; frame < frameCount - MEDIAN_RADIUS_FRAMES; frame++) {
    filteredPitchHz[frame] = rawPitchHz.slice(frame - MEDIAN_RADIUS_FRAMES, frame + MEDIAN_RADIUS_FRAMES + 1).sort()[MEDIAN_RADIUS_FRAMES];
  }
  return filteredPitchHz;
}

export function detectPitch(monoSamples, sampleRate) {
  const downsampled = downsampleByAveraging(monoSamples), downsampledRate = sampleRate / DOWNSAMPLE_FACTOR;

  const downsampledHop = Math.round(downsampledRate * HOP_SECONDS), hop = downsampledHop * DOWNSAMPLE_FACTOR;
  const shortestLag = Math.floor(downsampledRate / VOICE_MAX_HZ), longestLag = Math.ceil(downsampledRate / VOICE_MIN_HZ);
  const windowLength = Math.round(longestLag * WINDOW_TO_LONGEST_LAG_RATIO);
  const windowCenterOffset = (windowLength + longestLag) >> 1;
  const frameCount = Math.floor(monoSamples.length / hop);
  const rawPitchHz = new Float32Array(frameCount), normalizedDifference = new Float32Array(longestLag + 2);
  const fullRateDifferenceAtLag = new Float64Array(2 * DOWNSAMPLE_FACTOR + 5);

  for (let frame = 0; frame < frameCount; frame++) {
    const windowStart = frame * downsampledHop - windowCenterOffset;
    if (windowStart < 0 || windowStart + windowLength + longestLag + 2 >= downsampled.length) continue;
    let energy = 0;
    for (let j = 0; j < windowLength; j++) energy += downsampled[windowStart + j] * downsampled[windowStart + j];
    if (energy / windowLength < SILENT_MEAN_POWER) continue;

    fillNormalizedDifference(downsampled, windowStart, windowLength, longestLag, normalizedDifference);
    const coarseLag = firstLagBelowThreshold(normalizedDifference, shortestLag, longestLag);
    if (!coarseLag) continue;
    const periodSamples = refinePeriodAtFullRate(monoSamples, windowStart, windowLength, coarseLag, fullRateDifferenceAtLag);
    rawPitchHz[frame] = sampleRate / periodSamples;
  }

  return { pitchHz: medianFilterPitch(rawPitchHz, frameCount), hop };
}

export function pitchMarks(monoSamples, sampleRate, pitchHz, hop) {
  const marks = [0], unvoicedSpacing = Math.round(sampleRate / UNVOICED_MARK_SPACING_HZ);
  let time = 0, peakPolarity = 0;
  for (;;) {
    const frameHz = pitchHz[Math.min(pitchHz.length - 1, Math.round(time / hop))];
    let nextMark = time + unvoicedSpacing;
    if (frameHz > 0) {
      const period = sampleRate / frameHz, searchRatio = peakPolarity ? FOLLOWING_MARK_SEARCH_RATIO : FIRST_MARK_SEARCH_RATIO;
      const searchStart = Math.round(time + (1 - searchRatio) * period), searchEnd = Math.round(time + (1 + searchRatio) * period);
      if (searchEnd >= monoSamples.length) break;
      nextMark = searchStart;
      if (!peakPolarity) {
        for (let j = searchStart; j <= searchEnd; j++) if (Math.abs(monoSamples[j]) > Math.abs(monoSamples[nextMark])) nextMark = j;
        peakPolarity = monoSamples[nextMark] < 0 ? -1 : 1;
      } else {
        for (let j = searchStart; j <= searchEnd; j++) if (peakPolarity * monoSamples[j] > peakPolarity * monoSamples[nextMark]) nextMark = j;
      }
    } else peakPolarity = 0;
    if (nextMark >= monoSamples.length) break;
    marks.push(nextMark);
    time = nextMark;
  }
  return Float64Array.from(marks);
}

export class Psola {
  constructor({ monoSamples, sampleRate, pitchHz, hop, markPositions }) {
    Object.assign(this, { monoSamples, sampleRate, pitchHz, hop, markPositions });
    this.longestPeriodSamples = 1;
    for (let i = 1; i < markPositions.length; i++) this.longestPeriodSamples = Math.max(this.longestPeriodSamples, markPositions[i] - markPositions[i - 1]);
    this.overlapAddRing = new Float32Array(RING_LENGTH_SAMPLES);
    this.settings = {
      permittedPitchClasses: new Array(PITCH_CLASS_COUNT).fill(true),
      correctionStrength: 1,
      retuneSeconds: 0,
      handShiftSemitones: 0,
      harmonySteps: [],
      harmonyGain: 0.5,
    };
    this.voices = Array.from({ length: 1 + MAX_HARMONY_VOICES }, () => ({ nearestMarkIndex: 0, grainTimeSamples: 0, shiftSemitones: 0 }));
    this.seek(0);
  }

  seek(positionSamples) {
    const { markPositions } = this;
    let markIndex = 0;
    while (markIndex < markPositions.length - 1 && markPositions[markIndex] < positionSamples) markIndex++;
    this.playheadSample = positionSamples;
    this.voices.forEach(voice => {
      voice.nearestMarkIndex = markIndex;
      voice.grainTimeSamples = markPositions[markIndex];
      voice.shiftSemitones = SHIFT_STARTS_ON_TARGET;
    });
    this.overlapAddRing.fill(0);
  }

  get ended() { return this.playheadSample >= this.monoSamples.length; }

  render(output) {
    const { overlapAddRing } = this, ringLength = overlapAddRing.length, blockEndSample = this.playheadSample + output.length;
    for (let voiceIndex = 0; voiceIndex < this.voices.length; voiceIndex++) this.addGrainsOfVoice(voiceIndex, blockEndSample);
    for (let i = 0; i < output.length; i++) {
      const ringIndex = (this.playheadSample + i) % ringLength;
      output[i] = overlapAddRing[ringIndex];
      overlapAddRing[ringIndex] = 0;
    }
    this.playheadSample = blockEndSample;
  }

  addGrain(grainGain, grainCenter, periodBeforeMark, periodAfterMark, markPosition) {
    const { monoSamples, overlapAddRing } = this, ringLength = overlapAddRing.length;
    for (let sample = Math.max(this.playheadSample, Math.ceil(grainCenter - periodBeforeMark)); sample < grainCenter + periodAfterMark; sample++) {
      const offsetFromCenter = sample - grainCenter;
      const hannWeight = 0.5 + 0.5 * Math.cos(Math.PI * offsetFromCenter / (offsetFromCenter < 0 ? periodBeforeMark : periodAfterMark));
      const sourcePosition = markPosition + offsetFromCenter, sourceIndex = Math.floor(sourcePosition);
      if (sourceIndex >= 0 && sourceIndex + 1 < monoSamples.length) {
        overlapAddRing[sample % ringLength] += grainGain * hannWeight * (monoSamples[sourceIndex] + (sourcePosition - sourceIndex) * (monoSamples[sourceIndex + 1] - monoSamples[sourceIndex]));
      }
    }
  }

  addGrainsOfVoice(voiceIndex, blockEndSample) {
    const { sampleRate, markPositions, settings } = this, lastMarkIndex = markPositions.length - 1;
    const voice = this.voices[voiceIndex], scaleSteps = voiceIndex ? settings.harmonySteps[voiceIndex - 1] : undefined;
    while (lastMarkIndex > 0 && voice.grainTimeSamples < blockEndSample + 2 * this.longestPeriodSamples && voice.grainTimeSamples < markPositions[lastMarkIndex]) {
      let markIndex = voice.nearestMarkIndex;
      while (markIndex < lastMarkIndex - 1 && Math.abs(markPositions[markIndex + 1] - voice.grainTimeSamples) <= Math.abs(markPositions[markIndex] - voice.grainTimeSamples)) markIndex++;
      voice.nearestMarkIndex = markIndex;
      const periodAfterMark = markPositions[markIndex + 1] - markPositions[markIndex];
      const periodBeforeMark = markIndex ? markPositions[markIndex] - markPositions[markIndex - 1] : periodAfterMark;
      const markPitchHz = this.pitchHz[Math.min(this.pitchHz.length - 1, Math.round(markPositions[markIndex] / this.hop))];

      let step = periodAfterMark, grainGain = voiceIndex ? 0 : 1;
      if (markPitchHz > 0 && (!voiceIndex || (scaleSteps != null && settings.harmonyGain > 0))) {
        const handShiftedNote = hzToMidiNote(markPitchHz) + settings.handShiftSemitones;
        const nearestNote = snapToScale(handShiftedNote, settings.permittedPitchClasses);
        const shiftToVoiceNote = voiceIndex
          ? stepAlongScale(nearestNote, scaleSteps, settings.permittedPitchClasses) - handShiftedNote
          : settings.correctionStrength * (nearestNote - handShiftedNote);
        const targetShift = settings.handShiftSemitones + shiftToVoiceNote;
        if (isNaN(voice.shiftSemitones)) voice.shiftSemitones = targetShift;
        const grainSpacingSeconds = periodAfterMark / sampleRate / (voiceIndex ? semitonesToRatio(voice.shiftSemitones) : 1);
        voice.shiftSemitones += (settings.retuneSeconds > 0 ? 1 - Math.exp(-grainSpacingSeconds / settings.retuneSeconds) : 1) * (targetShift - voice.shiftSemitones);
        if (voiceIndex) {
          const lowVoiceGainCompensation = Math.max(1, 2 ** (-voice.shiftSemitones / LOW_VOICE_GAIN_DOUBLING_SEMITONES));
          grainGain = settings.harmonyGain * lowVoiceGainCompensation;
        }
      } else if (voiceIndex) voice.shiftSemitones = SHIFT_STARTS_ON_TARGET;
      const hasAudibleShift = markPitchHz > 0 && Math.abs(voice.shiftSemitones) > MIN_AUDIBLE_SHIFT_SEMITONES;
      if (hasAudibleShift) step = sampleRate / markPitchHz / semitonesToRatio(voice.shiftSemitones);
      else voice.grainTimeSamples = markPositions[markIndex];

      if (grainGain) this.addGrain(grainGain, voice.grainTimeSamples, periodBeforeMark, periodAfterMark, markPositions[markIndex]);
      voice.grainTimeSamples += step;
    }
  }
}

export class ScheduledPlayback {
  constructor({ operation, startFrame, fromSample, endFrame }) {
    Object.assign(this, { operation, startFrame, fromSample, endFrame });
    this.started = false;
  }

  render(engine, blockStartFrame, output) {
    const silentFrames = Math.min(output.length, Math.max(0, this.startFrame - blockStartFrame));
    output.fill(0, 0, silentFrames);
    if (silentFrames < output.length) {
      const firstSoundingFrame = blockStartFrame + silentFrames;
      if (!this.started) engine?.seek(this.fromSample + firstSoundingFrame - this.startFrame);
      this.started = true;
      if (engine) engine.render(output.subarray(silentFrames));
      else output.fill(0, silentFrames);
    }
    return blockStartFrame + output.length >= this.endFrame;
  }
}

if (typeof AudioWorkletProcessor !== "undefined") {
  registerProcessor("psola", class PsolaProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.settings = {};
      this.port.onmessage = ({ data: message }) => {
        if (message.settings) Object.assign(this.settings, message.settings);
        if ("take" in message) this.engine = message.take && new Psola(message.take);
        if (this.engine) Object.assign(this.engine.settings, this.settings);
        if (message.play) this.playback = new ScheduledPlayback(message.play);
        if (message.stop) this.playback = null;
      };
    }
    process(_inputs, [[output]]) {
      if (!this.playback) return true;
      const reachedEnd = this.playback.render(this.engine, currentFrame, output);
      if (reachedEnd) {
        this.port.postMessage({ endedOperation: this.playback.operation });
        this.playback = null;
      }
      return true;
    }
  });
}
