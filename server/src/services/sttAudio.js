const { mulawToLinear, pcm16Wav, mixTracksToWav } = require('./callRecording');

const NOISE_GATE_PEAK = 95;
const NOISE_GATE_RMS = 30;
const TARGET_ACTIVE_RMS = 4800;
const SOFT_LIMIT_KNEE = 24000;
const MAX_PCM_16 = 32767;

/**
 * Decode 8kHz/16kHz raw mu-law or L16 audio bytes into signed 16-bit integer samples.
 */
function decodeSamplesToInt16(buffer, encoding = 'mulaw') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return new Int16Array(0);
  const enc = String(encoding || 'mulaw').toLowerCase();
  if (enc === 'l16' || enc === 'pcm16' || enc === 'linear16') {
    const count = Math.floor(buffer.length / 2);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) out[i] = buffer.readInt16LE(i * 2);
    return out;
  }
  const out = new Int16Array(buffer.length);
  for (let i = 0; i < buffer.length; i++) out[i] = mulawToLinear(buffer[i]);
  return out;
}

/**
 * Linearly upsample mono Int16 PCM (typically 8kHz telephony -> 16kHz for Sarvam Saaras).
 */
function upsampleLinear(samples, fromRate = 8000, toRate = 16000) {
  if (!samples || !samples.length || fromRate === toRate) return samples;
  if (fromRate === 8000 && toRate === 16000) {
    const out = new Int16Array(samples.length * 2);
    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      out[i * 2] = a;
      out[i * 2 + 1] = Math.round((a + b) * 0.5);
    }
    const last = samples[samples.length - 1];
    out[(samples.length - 1) * 2] = last;
    out[(samples.length - 1) * 2 + 1] = last;
    return out;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = samples[Math.min(samples.length - 1, idx)];
    const s1 = samples[Math.min(samples.length - 1, idx + 1)];
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

/**
 * Measure active speech RMS (ignoring silent frames), DC offset, and peak,
 * then apply adaptive gain + soft-knee peak limiting so quiet voices become crisp
 * and very loud voices never clip digitally.
 */
function conditionPcmSamples(samples) {
  const n = samples.length;
  if (!n) return { samples: new Int16Array(0), isSilent: true, peak: 0, activeRms: 0, gain: 1 };

  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;

  // Compute frame-level RMS over 20ms blocks (160 samples at 8kHz) so pauses don't skew gain
  const blockSize = 160;
  const blockRms = [];
  let peak = 0;
  for (let start = 0; start < n; start += blockSize) {
    const end = Math.min(n, start + blockSize);
    let sq = 0;
    for (let i = start; i < end; i++) {
      const centered = samples[i] - mean;
      const abs = Math.abs(centered);
      if (abs > peak) peak = abs;
      sq += centered * centered;
    }
    blockRms.push(Math.sqrt(sq / Math.max(1, end - start)));
  }

  blockRms.sort((a, b) => a - b);
  // Active speech is top 35% of energy blocks
  const topStart = Math.floor(blockRms.length * 0.65);
  const topBlocks = blockRms.slice(topStart);
  const activeRms = topBlocks.length
    ? topBlocks.reduce((acc, v) => acc + v, 0) / topBlocks.length
    : (blockRms[0] || 0);

  if (peak < NOISE_GATE_PEAK && activeRms < NOISE_GATE_RMS) {
    return { samples: new Int16Array(n), isSilent: true, peak, activeRms, gain: 0 };
  }

  const desiredByRms = TARGET_ACTIVE_RMS / Math.max(120, activeRms);
  const maxSafeByPeak = 28000 / Math.max(1, peak);
  // Allow generous boost up to 12x for soft/low voices while protecting transients
  const gain = Math.max(0.45, Math.min(12.0, Math.max(desiredByRms, Math.min(desiredByRms * 1.15, maxSafeByPeak * 1.3))));

  const conditioned = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let val = (samples[i] - mean) * gain;
    const abs = Math.abs(val);
    if (abs > SOFT_LIMIT_KNEE) {
      const sign = val >= 0 ? 1 : -1;
      const excess = abs - SOFT_LIMIT_KNEE;
      const headRoom = MAX_PCM_16 - SOFT_LIMIT_KNEE;
      val = sign * (SOFT_LIMIT_KNEE + headRoom * Math.tanh(excess / headRoom));
    }
    if (val > MAX_PCM_16) val = MAX_PCM_16;
    else if (val < -32768) val = -32768;
    conditioned[i] = Math.round(val);
  }

  return { samples: conditioned, isSilent: false, peak, activeRms, gain };
}

/**
 * Normalize an existing 16-bit PCM RIFF/WAVE buffer in-place (preserving rate).
 */
function normalizePcm16WavBuffer(wavBuffer, targetRate = 16000) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length <= 44) {
    return { wavBuffer: null, isSilent: true, durationSec: 0 };
  }
  const sampleRate = wavBuffer.readUInt32LE(24) || 8000;
  const pcmData = wavBuffer.subarray(44);
  const samples = decodeSamplesToInt16(pcmData, 'l16');
  const { samples: norm, isSilent, peak, activeRms, gain } = conditionPcmSamples(samples);
  const resampled = targetRate && targetRate !== sampleRate
    ? upsampleLinear(norm, sampleRate, targetRate)
    : norm;
  const outRate = targetRate || sampleRate;

  const pcmOut = Buffer.allocUnsafe(resampled.length * 2);
  for (let i = 0; i < resampled.length; i++) {
    pcmOut.writeInt16LE(resampled[i], i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmOut.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt16LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(outRate, 24);
  header.writeUInt32LE(outRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmOut.length, 40);

  return {
    wavBuffer: Buffer.concat([header, pcmOut]),
    isSilent,
    peak,
    activeRms,
    gain,
    durationSec: resampled.length / outRate,
    sampleRate: outRate,
  };
}

/**
 * Prepare raw inbound telephony audio (8kHz mu-law or L16) into a normalized
 * 16kHz 16-bit PCM WAV optimized for Sarvam AI STT across both soft/low voice
 * and loud/big voice callers.
 */
function prepareAudioForSTT(rawAudio, { encoding = 'mulaw', sampleRate = 8000, targetRate = 16000 } = {}) {
  const decoded = decodeSamplesToInt16(rawAudio, encoding);
  const { samples, isSilent, peak, activeRms, gain } = conditionPcmSamples(decoded);
  if (isSilent || !samples.length) {
    return { wavBuffer: null, isSilent: true, peak, activeRms, gain, durationSec: 0 };
  }

  const finalSamples = targetRate && targetRate !== sampleRate
    ? upsampleLinear(samples, sampleRate, targetRate)
    : samples;
  const outRate = targetRate || sampleRate;

  const pcmBuf = Buffer.allocUnsafe(finalSamples.length * 2);
  for (let i = 0; i < finalSamples.length; i++) {
    pcmBuf.writeInt16LE(finalSamples[i], i * 2);
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt16LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(outRate, 24);
  header.writeUInt32LE(outRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuf.length, 40);

  return {
    wavBuffer: Buffer.concat([header, pcmBuf]),
    isSilent: false,
    peak,
    activeRms,
    gain,
    durationSec: finalSamples.length / outRate,
    sampleRate: outRate,
  };
}

/**
 * Build a full-call normalized 16kHz PCM WAV from isolated timestamped customer frames.
 */
function buildCustomerTrackWav(recCustomerSegments = []) {
  if (!Array.isArray(recCustomerSegments) || !recCustomerSegments.length) return null;
  const mixedCustomer = mixTracksToWav([recCustomerSegments]);
  if (!mixedCustomer?.wav) return null;
  const normalized = normalizePcm16WavBuffer(mixedCustomer.wav, 16000);
  if (normalized.isSilent || !normalized.wavBuffer) return null;
  return {
    wavBuffer: normalized.wavBuffer,
    durationSec: Math.max(mixedCustomer.durationSec || 0, normalized.durationSec || 0),
    gain: normalized.gain,
    activeRms: normalized.activeRms,
  };
}

module.exports = {
  decodeSamplesToInt16,
  upsampleLinear,
  conditionPcmSamples,
  normalizePcm16WavBuffer,
  prepareAudioForSTT,
  buildCustomerTrackWav,
  pcm16Wav,
};
