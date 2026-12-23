// 收音处理：重采样到 16kHz、按停顿分段、编码 WAV。不依赖浏览器，可在 Node 里测试。

export const RATE = 16000;

/** 连续重采样：带低通滤波，跨音频块保持状态，不丢样本。 */
export class Resampler {
  constructor(srcRate, dstRate = RATE) {
    this.ratio = srcRate / dstRate;
    this.pass = srcRate === dstRate;
    const scale = Math.max(1, this.ratio);
    this.half = Math.ceil(12 * scale);
    this.phases = 32;
    // 预先算好每个相位的加窗 sinc 系数，截止频率略低于目标奈奎斯特频率
    const cut = 0.94 / scale;
    this.table = Array.from({ length: this.phases + 1 }, (_, p) => {
      const k = new Float32Array(this.half * 2);
      let sum = 0;
      for (let i = 0; i < k.length; i++) {
        const x = i - this.half + 1 - p / this.phases;
        const w = Math.abs(x) >= this.half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
        const a = Math.PI * cut * x;
        k[i] = (a === 0 ? 1 : Math.sin(a) / a) * w;
        sum += k[i];
      }
      return k.map((v) => v / sum);
    });
    this.buf = new Float32Array(this.half);
    this.pos = this.half;
  }

  push(input) {
    if (this.pass) return input.slice();
    const b = new Float32Array(this.buf.length + input.length);
    b.set(this.buf);
    b.set(input, this.buf.length);
    const out = [];
    while (Math.floor(this.pos) + this.half < b.length) {
      const base = Math.floor(this.pos);
      const k = this.table[Math.round((this.pos - base) * this.phases)];
      let s = 0;
      for (let i = 0; i < k.length; i++) s += b[base - this.half + 1 + i] * k[i];
      out.push(s);
      this.pos += this.ratio;
    }
    const drop = Math.max(0, Math.floor(this.pos) - this.half);
    this.buf = b.slice(drop);
    this.pos -= drop;
    return Float32Array.from(out);
  }
}

export function rms(x) {
  let s = 0;
  for (const v of x) s += v * v;
  return x.length ? Math.sqrt(s / x.length) : 0;
}

export function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** 去掉低频轰鸣，再把音量拉到合适大小。 */
export function clean(x) {
  const a = 1 / (1 + (2 * Math.PI * 80) / RATE);
  const out = new Float32Array(x.length);
  let peak = 0;
  for (let i = 1; i < x.length; i++) {
    out[i] = a * (out[i - 1] + x[i] - x[i - 1]);
    peak = Math.max(peak, Math.abs(out[i]));
  }
  if (peak < 0.0015) return out;
  const g = Math.min(25, 0.8 / peak);
  return out.map((v) => v * g);
}

export function wav(x, rate = RATE) {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + x.length * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 0x7fff, true);
  return buf;
}

export function base64(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * 按停顿分段。时间按样本数计算，不受页面卡顿影响。
 * - 静音超过 silence 秒：一段结束
 * - 说满 soft 秒：遇到短停顿就切
 * - 说满 hard 秒还没停顿：强制切，下一段从最后 overlap 秒开始，避免切坏一个词
 */
export class Segmenter {
  constructor(onSegment, { silence = 1.2, soft = 9, hard = 18, overlap = 1, preroll = 0.5 } = {}) {
    Object.assign(this, { onSegment, silence, soft, hard, overlap, preroll });
    this.pre = [];
    this.levels = [];
    this.reset();
  }

  reset(chunks = [], overlapped = false) {
    this.chunks = chunks;
    this.overlapped = overlapped;
    this.active = overlapped;
    this.voiced = 0;
    this.quiet = 0;
    this.length = chunks.reduce((n, c) => n + c.length, 0) / RATE;
  }

  push(x) {
    if (!x.length) return;
    const level = rms(x);
    const sec = x.length / RATE;
    this.levels.push(level);
    if (this.levels.length > 100) this.levels.shift();
    // 环境噪声取最近几秒里较安静的部分，嘈杂环境也能跟上
    const sorted = [...this.levels].sort((a, b) => a - b);
    const floor = sorted[Math.floor(sorted.length * 0.1)];
    const start = Math.max(0.006, Math.min(0.05, floor * 2.4));
    const loud = level >= (this.active ? start * 0.72 : start);

    if (!this.active) {
      this.pre.push(x);
      while (this.pre.reduce((n, c) => n + c.length, 0) / RATE > this.preroll + sec) this.pre.shift();
      if (loud) {
        this.reset(this.pre);
        this.active = true;
        this.voiced = sec;
        this.pre = [];
      }
      return;
    }
    this.chunks.push(x);
    this.length += sec;
    if (loud) {
      this.voiced += sec;
      this.quiet = 0;
    } else this.quiet += sec;

    if (this.quiet >= this.silence || (this.length >= this.soft && this.quiet >= 0.16)) this.flush();
    else if (this.length >= this.hard) this.flush(true);
  }

  flush(forced = false) {
    if (!this.active) return;
    const { chunks, voiced, overlapped } = this;
    const tail = [];
    if (forced) {
      for (let i = chunks.length - 1, n = 0; i >= 0 && n < this.overlap * RATE; i--) {
        tail.unshift(chunks[i]);
        n += chunks[i].length;
      }
    }
    this.reset(tail, forced);
    if (voiced >= 0.25) this.onSegment(concat(chunks), { overlapped });
  }
}

/** 去掉与上一段重叠而重复转写的开头。 */
export function dropRepeat(prev, next) {
  const norm = (s) => [...s].map((c, i) => [c.toLowerCase(), i]).filter(([c]) => /[\p{L}\p{N}]/u.test(c));
  const a = norm(prev);
  const b = norm(next);
  for (let n = Math.min(24, a.length, b.length); n >= 2; n--) {
    if (a.slice(-n).map((x) => x[0]).join('') === b.slice(0, n).map((x) => x[0]).join('')) {
      return [...next].slice(b[n - 1][1] + 1).join('').replace(/^[\s，。、,.!?！？]+/, '');
    }
  }
  return next;
}
