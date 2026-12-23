/**
 * voiceprint.js — Pure JS 16kHz Audio, WAV Encoder & MFCC Voiceprint Engine
 * Runs locally in iPadOS Safari / modern browsers with zero external dependencies.
 */

export const TARGET_SAMPLE_RATE = 16000;

/**
 * Downsample Float32 PCM buffer from sourceRate to targetRate (default 16kHz).
 */
export function downsampleBuffer(buffer, sourceRate, targetRate = TARGET_SAMPLE_RATE) {
  if (sourceRate === targetRate) return buffer;
  const ratio = sourceRate / targetRate;
  const newLength = Math.floor(buffer.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

/**
 * Compute RMS energy of a Float32 PCM chunk.
 */
export function computeRMS(samples) {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Concatenate an array of Float32Arrays into a single Float32Array.
 */
export function concatFloat32(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Simple 1st-order high-pass filter (~80Hz at 16kHz) to remove desk rumble and AC hum.
 */
export function highPassFilter(samples, sampleRate = TARGET_SAMPLE_RATE, cutoffHz = 80) {
  if (!samples || samples.length === 0) return samples;
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  const out = new Float32Array(samples.length);
  out[0] = samples[0];
  for (let i = 1; i < samples.length; i++) {
    out[i] = alpha * (out[i - 1] + samples[i] - samples[i - 1]);
  }
  return out;
}

/**
 * Peak-normalize audio to targetPeak (default 0.75 = -2.5 dBFS) with maxGain cap
 * so quiet room voices become crystal clear without amplifying pure silence.
 */
export function normalizeAudio(samples, targetPeak = 0.78, maxGain = 25) {
  if (!samples || samples.length === 0) return samples;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  if (peak < 0.0015) return samples;
  const gain = Math.min(maxGain, targetPeak / peak);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
  }
  return out;
}

/**
 * Extract the cleanest voiced clip up to maxSeconds (default 5s) from enrollment audio,
 * stripping leading/trailing silence and normalizing volume for Gemini reference comparison.
 */
export function extractBestVoicedClip(samples16k, maxSeconds = 5, sampleRate = TARGET_SAMPLE_RATE) {
  const cleaned = normalizeAudio(highPassFilter(samples16k, sampleRate));
  const frameLen = Math.floor(sampleRate * 0.05); // 50ms frames
  let firstActive = 0;
  let lastActive = cleaned.length;

  for (let i = 0; i + frameLen <= cleaned.length; i += frameLen) {
    if (computeRMS(cleaned.subarray(i, i + frameLen)) > 0.04) {
      firstActive = Math.max(0, i - frameLen * 2);
      break;
    }
  }
  for (let i = cleaned.length - frameLen; i >= firstActive; i -= frameLen) {
    if (computeRMS(cleaned.subarray(i, i + frameLen)) > 0.04) {
      lastActive = Math.min(cleaned.length, i + frameLen * 3);
      break;
    }
  }

  const maxSamples = Math.floor(maxSeconds * sampleRate);
  const sliced = cleaned.subarray(firstActive, Math.min(lastActive, firstActive + maxSamples));
  return sliced.length >= sampleRate ? sliced : cleaned.subarray(0, Math.min(cleaned.length, maxSamples));
}

/**
 * Encode 16kHz mono Float32 PCM samples into a standard WAV ArrayBuffer.
 */
export function encodeWAV(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // PCM format
  view.setUint16(22, 1, true);  // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true);  // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

/**
 * Convert ArrayBuffer to Base64 string safely for large buffers.
 */
export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Compact a 16kHz Float32 speech clip into a lightweight 8kHz PCM16 WAV (half the bytes,
 * full 4kHz speech bandwidth — fast and reliable over iPad Wi-Fi/VPN).
 */
export function encodeCompactSpeechWAV(samples16k, maxSeconds = 10) {
  const max16k = Math.floor(maxSeconds * TARGET_SAMPLE_RATE);
  const trimmed = samples16k.length > max16k ? samples16k.subarray(0, max16k) : samples16k;
  const samples8k = downsampleBuffer(trimmed, TARGET_SAMPLE_RATE, 8000);
  return encodeWAV(samples8k, 8000);
}

/**
 * Shrink an older large 16kHz WAV base64 string down to 8kHz 2.5s (~54KB base64)
 * so existing enrolled users benefit immediately without re-recording.
 */
export function compactWavBase64IfLarge(b64, maxSeconds = 2.5) {
  if (!b64 || b64.length <= 90000) return b64;
  try {
    const bin = atob(b64);
    if (bin.length <= 44) return b64;
    const buf = new ArrayBuffer(bin.length);
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const view = new DataView(buf);
    const sr = view.getUint32(24, true) || 16000;
    const numSamples = Math.floor((bin.length - 44) / 2);
    const f32 = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
      f32[i] = view.getInt16(44 + i * 2, true) / 32768;
    }
    const down8k = downsampleBuffer(f32, sr, 8000);
    const cap = Math.min(down8k.length, Math.floor(maxSeconds * 8000));
    return arrayBufferToBase64(encodeWAV(down8k.subarray(0, cap), 8000));
  } catch {
    return b64;
  }
}

// ============================================================
// Pure-JS MFCC Voiceprint Extractor (16kHz, 512-pt FFT)
// ============================================================

const FFT_SIZE = 512;
const HOP_SIZE = 160; // 10ms hop at 16kHz
const NUM_MEL_FILTERS = 26;
const NUM_MFCC = 13; // C1..C13 (C0 excluded for loudness invariance)

const HANN_WINDOW = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
}

function hzToMel(hz) {
  return 2595 * Math.log10(1 + hz / 700);
}
function melToHz(mel) {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

// Precompute Mel filterbank weights
const MEL_FILTERBANK = (() => {
  const lowMel = hzToMel(80);
  const highMel = hzToMel(7600);
  const melPoints = new Float32Array(NUM_MEL_FILTERS + 2);
  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = lowMel + ((highMel - lowMel) * i) / (NUM_MEL_FILTERS + 1);
  }
  const bins = Array.from(melPoints, (m) =>
    Math.floor(((FFT_SIZE + 1) * melToHz(m)) / TARGET_SAMPLE_RATE)
  );
  const filters = [];
  const half = FFT_SIZE / 2 + 1;
  for (let m = 1; m <= NUM_MEL_FILTERS; m++) {
    const f = new Float32Array(half);
    const left = bins[m - 1];
    const center = bins[m];
    const right = bins[m + 1];
    for (let k = left; k < center; k++) {
      if (k >= 0 && k < half && center > left) {
        f[k] = (k - left) / (center - left);
      }
    }
    for (let k = center; k <= right; k++) {
      if (k >= 0 && k < half && right > center) {
        f[k] = (right - k) / (right - center);
      }
    }
    filters.push(f);
  }
  return filters;
})();

// Precompute DCT-II matrix for C1..C13
const DCT_MATRIX = (() => {
  const mat = [];
  for (let n = 1; n <= NUM_MFCC; n++) {
    const row = new Float32Array(NUM_MEL_FILTERS);
    for (let m = 0; m < NUM_MEL_FILTERS; m++) {
      row[m] = Math.cos((Math.PI * n * (m + 0.5)) / NUM_MEL_FILTERS);
    }
    mat.push(row);
  }
  return mat;
})();

/**
 * In-place iterative Radix-2 Cooley-Tukey FFT.
 */
function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const halfLen = len >> 1;
      for (let j = 0; j < halfLen; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + halfLen] * wRe - im[i + j + halfLen] * wIm;
        const vIm = re[i + j + halfLen] * wIm + im[i + j + halfLen] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + halfLen] = uRe - vRe;
        im[i + j + halfLen] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Extract a normalized 26-dimensional speaker voiceprint vector
 * (13 MFCC means + 13 MFCC standard deviations over active speech frames).
 * Returns null if not enough voiced frames are present.
 */
export function extractVoiceprint(samples16k, minFrameRms = 0.012) {
  if (!samples16k || samples16k.length < FFT_SIZE * 2) return null;

  // Pre-emphasis filter to boost high-frequency vocal tract formants
  const pre = new Float32Array(samples16k.length);
  pre[0] = samples16k[0];
  for (let i = 1; i < samples16k.length; i++) {
    pre[i] = samples16k[i] - 0.97 * samples16k[i - 1];
  }

  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(FFT_SIZE / 2 + 1);
  const melEnergies = new Float32Array(NUM_MEL_FILTERS);

  const mfccFrames = [];
  for (let start = 0; start + FFT_SIZE <= pre.length; start += HOP_SIZE) {
    // Check frame energy on raw signal to skip silence
    let e = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = samples16k[start + i];
      e += s * s;
    }
    const frameRms = Math.sqrt(e / FFT_SIZE);
    if (frameRms < minFrameRms) continue;

    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = pre[start + i] * HANN_WINDOW[i];
      im[i] = 0;
    }
    fftRadix2(re, im);

    for (let k = 0; k < power.length; k++) {
      power[k] = (re[k] * re[k] + im[k] * im[k]) / FFT_SIZE;
    }

    for (let m = 0; m < NUM_MEL_FILTERS; m++) {
      const filt = MEL_FILTERBANK[m];
      let sum = 0;
      for (let k = 0; k < power.length; k++) {
        if (filt[k] > 0) sum += power[k] * filt[k];
      }
      melEnergies[m] = Math.log(Math.max(sum, 1e-10));
    }

    const mfcc = new Float32Array(NUM_MFCC);
    for (let n = 0; n < NUM_MFCC; n++) {
      const row = DCT_MATRIX[n];
      let sum = 0;
      for (let m = 0; m < NUM_MEL_FILTERS; m++) {
        sum += melEnergies[m] * row[m];
      }
      mfcc[n] = sum;
    }
    mfccFrames.push(mfcc);
  }

  if (mfccFrames.length < 10) return null;

  // Mean & Std across active frames
  const mean = new Float32Array(NUM_MFCC);
  for (const frame of mfccFrames) {
    for (let i = 0; i < NUM_MFCC; i++) mean[i] += frame[i];
  }
  for (let i = 0; i < NUM_MFCC; i++) mean[i] /= mfccFrames.length;

  const std = new Float32Array(NUM_MFCC);
  for (const frame of mfccFrames) {
    for (let i = 0; i < NUM_MFCC; i++) {
      const d = frame[i] - mean[i];
      std[i] += d * d;
    }
  }
  for (let i = 0; i < NUM_MFCC; i++) {
    std[i] = Math.sqrt(std[i] / mfccFrames.length);
  }

  // Weight mean higher than std (vocal tract timbre is mainly in MFCC mean)
  const vec = new Float32Array(NUM_MFCC * 2);
  for (let i = 0; i < NUM_MFCC; i++) {
    vec[i] = mean[i];
    vec[NUM_MFCC + i] = std[i] * 0.45;
  }

  // L2 normalize
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;

  return {
    vector: Array.from(vec),
    activeFrames: mfccFrames.length,
  };
}

/**
 * Cosine similarity between two L2-normalized voiceprint vectors (returns 0..1).
 */
export function compareVoiceprints(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  const cos = Math.max(-1, Math.min(1, dot / denom));
  return Math.max(0, cos);
}

/**
 * Merge a new voiceprint sample into an existing profile (running average + re-normalize).
 */
export function mergeVoiceprints(existingVec, existingCount, newVec) {
  if (!existingVec) return { vector: newVec, sampleCount: 1 };
  const merged = new Array(existingVec.length);
  let norm = 0;
  for (let i = 0; i < existingVec.length; i++) {
    merged[i] = (existingVec[i] * existingCount + newVec[i]) / (existingCount + 1);
    norm += merged[i] * merged[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < merged.length; i++) merged[i] /= norm;
  return { vector: merged, sampleCount: existingCount + 1 };
}
