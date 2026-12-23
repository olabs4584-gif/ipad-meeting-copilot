import test from 'node:test';
import assert from 'node:assert/strict';
import { RATE, Resampler, Segmenter, dropRepeat, rms, wav } from '../audio.js';

const tone = (hz, sec, rate, amp = 0.3) => Float32Array.from({ length: Math.round(sec * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const chunks = (x, n = 1365) => Array.from({ length: Math.ceil(x.length / n) }, (_, i) => x.slice(i * n, (i + 1) * n));
const resample = (x, rate) => {
  const r = new Resampler(rate);
  return Float32Array.from(chunks(x, 4096).flatMap((c) => [...r.push(c)]));
};

for (const rate of [44100, 48000]) {
  test(`${rate} 重采样：长度不漂移，6kHz 保留，10kHz 不混叠`, () => {
    assert.ok(Math.abs(resample(tone(500, 10, rate), rate).length - 10 * RATE) < 40);
    const keep = rms(resample(tone(6000, 1, rate), rate).slice(500, -500)) / rms(tone(6000, 1, rate));
    const alias = rms(resample(tone(10000, 1, rate), rate).slice(500, -500)) / rms(tone(10000, 1, rate));
    assert.ok(keep > 0.9, `6kHz ${keep}`);
    assert.ok(alias < 0.02, `10kHz ${alias}`);
  });
}

const run = (parts, opt) => {
  const out = [];
  const s = new Segmenter((x, m) => out.push({ sec: x.length / RATE, ...m }), opt);
  for (const [amp, sec] of parts) for (const c of chunks(tone(300, sec, RATE, amp))) s.push(c);
  s.flush();
  return out;
};

test('停顿处分段，短杂音不算', () => {
  const r = run([[0.001, 2], [0.2, 3], [0.001, 2], [0.2, 2], [0.001, 2], [0.2, 0.05], [0.001, 2]]);
  assert.equal(r.length, 2);
  assert.ok(r[0].sec > 4 && r[0].sec < 5.2);
});

test('一口气说很久：不丢内容，相邻段有重叠', () => {
  const r = run([[0.001, 1], [0.2, 40], [0.001, 2]]);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => x.overlapped), [false, true, true]);
  assert.ok(r.reduce((n, x) => n + x.sec, 0) >= 42);
});

test('长句遇到短停顿就切', () => {
  const r = run([[0.001, 1], [0.2, 10], [0.001, 0.3], [0.2, 3], [0.001, 2]]);
  assert.equal(r.length, 2);
  assert.ok(r[0].sec < 11.2);
});

test('去掉重叠的重复文字', () => {
  assert.equal(dropRepeat('这个就叫耗散结构', '耗散结构，它需要能量'), '它需要能量');
  assert.equal(dropRepeat('我们先吃饭', '然后去打球'), '然后去打球');
});

test('WAV 是 16kHz', () => assert.equal(new DataView(wav(new Float32Array(10))).getUint32(24, true), 16000));
