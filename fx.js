const POWER_METER_SECONDS = 0.005;
const GATE_ATTACK_SECONDS = 0.001, GATE_RELEASE_SECONDS = 0.15, GATE_HOLD_SECONDS = 0.1;
const DE_ESSER_CORNER_HZ = 4500;
const SIBILANT_SHARE_START = 0.1, SIBILANT_SHARE_SPAN = 0.4, POWER_RATIO_EPSILON = 1e-12;
export const GATE_THRESHOLD_MIN_DB = -80, GATE_THRESHOLD_MAX_DB = -20;

export class Gate {
  constructor(sampleRate) {
    this.meterSmoothing = 1 - Math.exp(-1 / (POWER_METER_SECONDS * sampleRate));
    this.attackStep = 1 / (GATE_ATTACK_SECONDS * sampleRate);
    this.releaseStep = 1 / (GATE_RELEASE_SECONDS * sampleRate);
    this.holdSamples = GATE_HOLD_SECONDS * sampleRate;
    this.power = this.gain = this.holdSamplesLeft = 0;
  }

  process(input, output, thresholdDb) {
    const thresholdPower = 10 ** (thresholdDb / 10);
    for (let i = 0; i < input.length; i++) {
      this.power += this.meterSmoothing * (input[i] * input[i] - this.power);
      if (this.power > thresholdPower) this.holdSamplesLeft = this.holdSamples;
      this.gain = this.holdSamplesLeft-- > 0 ? Math.min(1, this.gain + this.attackStep) : Math.max(0, this.gain - this.releaseStep);
      output[i] = input[i] * this.gain;
    }
  }
}

export class DeEsser {
  constructor(sampleRate) {
    const cornerRadians = 2 * Math.PI * DE_ESSER_CORNER_HZ / sampleRate;
    this.cornerCosine = Math.cos(cornerRadians);
    this.alpha = Math.sin(cornerRadians) / Math.SQRT2;
    this.meterSmoothing = 1 - Math.exp(-1 / (POWER_METER_SECONDS * sampleRate));
    this.detectorState1 = this.detectorState2 = this.shelfState1 = this.shelfState2 = this.highBandPower = this.fullBandPower = 0;
  }

  process(input, output, maximumReductionDb) {
    const { cornerCosine, alpha, meterSmoothing } = this;
    const detectorB0 = (1 + cornerCosine) / 2 / (1 + alpha), detectorA1 = -2 * cornerCosine / (1 + alpha), detectorA2 = (1 - alpha) / (1 + alpha);
    for (let i = 0; i < input.length; i++) {
      const sample = input[i];
      const highBandSample = detectorB0 * sample + this.detectorState1;
      this.detectorState1 = -2 * detectorB0 * sample - detectorA1 * highBandSample + this.detectorState2;
      this.detectorState2 = detectorB0 * sample - detectorA2 * highBandSample;
      this.highBandPower += meterSmoothing * (highBandSample * highBandSample - this.highBandPower);
      this.fullBandPower += meterSmoothing * (sample * sample - this.fullBandPower);
      const reductionDb = maximumReductionDb * Math.max(0, Math.min(1, (this.highBandPower / (this.fullBandPower + POWER_RATIO_EPSILON) - SIBILANT_SHARE_START) / SIBILANT_SHARE_SPAN));

      const shelfAmplitude = 10 ** (-reductionDb / 40), shelfQ = 2 * Math.sqrt(shelfAmplitude) * alpha;
      const shelfA0 = shelfAmplitude + 1 - (shelfAmplitude - 1) * cornerCosine + shelfQ;
      const filtered = shelfAmplitude * (shelfAmplitude + 1 + (shelfAmplitude - 1) * cornerCosine + shelfQ) / shelfA0 * sample + this.shelfState1;
      this.shelfState1 = -2 * shelfAmplitude * (shelfAmplitude - 1 + (shelfAmplitude + 1) * cornerCosine) / shelfA0 * sample - 2 * (shelfAmplitude - 1 - (shelfAmplitude + 1) * cornerCosine) / shelfA0 * filtered + this.shelfState2;
      this.shelfState2 = shelfAmplitude * (shelfAmplitude + 1 + (shelfAmplitude - 1) * cornerCosine - shelfQ) / shelfA0 * sample - (shelfAmplitude + 1 - (shelfAmplitude - 1) * cornerCosine - shelfQ) / shelfA0 * filtered;
      output[i] = filtered;
    }
  }
}

if (typeof AudioWorkletProcessor !== "undefined") {
  const registerEffectProcessor = (processorName, EffectCore, parameterDescriptor) => registerProcessor(processorName, class EffectProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() { return [{ ...parameterDescriptor, automationRate: "k-rate" }]; }
    constructor() { super(); this.core = new EffectCore(sampleRate); }
    process([[input]], [[output]], parameters) {
      if (input) this.core.process(input, output, parameters[parameterDescriptor.name][0]);
      return true;
    }
  });
  registerEffectProcessor("gate", Gate, { name: "threshold", defaultValue: -50, minValue: GATE_THRESHOLD_MIN_DB, maxValue: GATE_THRESHOLD_MAX_DB });
  registerEffectProcessor("deesser", DeEsser, { name: "amount", defaultValue: 6, minValue: 0, maxValue: 12 });
}
