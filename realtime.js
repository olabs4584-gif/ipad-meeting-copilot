import { rms } from './audio.js?v=11';
import { request } from './ai.js?v=11';

export function session(s) {
  const transcription = { model: 'gpt-live-transcribe', delay: 'low' };
  if (s.asrLanguage !== 'auto') transcription.languages = [s.asrLanguage];
  if (s.meetingContext) transcription.prompt = s.meetingContext.slice(0, 400);
  return { type: 'transcription', audio: { input: {
    format: { type: 'audio/pcm', rate: 24000 }, transcription, turn_detection: null,
  } } };
}

export function pcm(x) {
  const bytes = new Uint8Array(x.length * 2);
  const view = new DataView(bytes.buffer);
  x.forEach((v, i) => view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(v * 32768))), true));
  return btoa(String.fromCharCode(...bytes));
}

// Each local turn exists before its first delta. Commit receipts bind it to
// the server item ID so late finals can't overwrite a newer phrase.
export function turns(send, add, redraw, silence) {
  let current, previous = [], quiet = 0, duration = 0, floor = 0.002;
  const pending = new Set(), ids = new Map(), commits = [];
  function append(x) {
    send({ type: 'input_audio_buffer.append', audio: pcm(x) });
    duration += x.length;
  }
  function flush() {
    if (!current) return;
    if (duration < 3600) append(new Float32Array(3600 - duration));
    commits.push(current);
    current = null;
    duration = quiet = 0;
    send({ type: 'input_audio_buffer.commit' });
  }
  function push(x) {
    const level = rms(x);
    const voiced = level >= Math.max(0.004, Math.min(0.03, floor * (current ? 1.8 : 2.5)));
    if (!current) {
      previous.push(x);
      if (previous.length > 6) previous.shift();
      if (!voiced) {
        floor = 0.9 * floor + 0.1 * level;
        return;
      }
      current = add();
      pending.add(current);
      previous.forEach(append);
      previous = [];
    } else append(x);
    quiet = voiced ? 0 : quiet + x.length;
    if (quiet >= silence * 24 || duration >= 24000 * 25) flush();
  }
  function event(e) {
    const receipt = e.type === 'input_audio_buffer.committed';
    if (!receipt && !e.type.startsWith('conversation.item.input_audio_transcription.')) return;
    const line = receipt ? commits.shift() : ids.get(e.item_id) || commits[0] || current;
    if (!line || !pending.has(line) || (line.item && line.item !== e.item_id)) return;
    line.item = e.item_id;
    ids.set(e.item_id, line);
    if (receipt) return;
    if (e.type.endsWith('.delta')) line.text += e.delta;
    else if (e.type.endsWith('.completed') || e.type.endsWith('.failed')) {
      line.text = (e.transcript ?? line.text).trim();
      line.state = e.type.endsWith('.failed') ? 'fail' : 'ok';
      pending.delete(line);
      ids.delete(e.item_id);
      line.finish();
    }
    redraw();
  }
  function abort() {
    for (const line of pending) {
      line.state = line.text ? 'partial' : 'fail';
      line.finish();
    }
    pending.clear();
    redraw();
  }
  return { push, flush, event, abort, pending };
}

export async function connect(s, add, redraw, fail) {
  const config = session(s);
  const { value } = await request(s, 'realtime/client_secrets', { session: config });
  if (!value) throw new Error('没有取得实时转写凭证。');
  const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription',
    ['realtime', 'openai-insecure-api-key.' + value]);
  return new Promise((resolve, reject) => {
    let closed = false, ready = false, stopping = false;
    let timer = setTimeout(() => close('实时转写连接超时，请重试。'), 15000);
    function close(reason) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      ws.close();
      stream.abort();
      if (!ready) reject(new Error(reason));
      else if (reason && !stopping) fail(reason);
    }
    function send(data) {
      if (closed) return;
      if (ws.readyState !== 1 || ws.bufferedAmount > 400000)
        return close('网络过慢或已断开，请重新开始听。');
      ws.send(JSON.stringify(data));
    }
    const stream = turns(send, add, redraw, s.vadSilenceMs);
    ws.onopen = () => send({ type: 'session.update', session: config });
    ws.onmessage = ({ data }) => {
      if (closed) return;
      const e = JSON.parse(data);
      if (e.type === 'error') return close(e.error.message);
      if (e.type === 'session.updated') {
        clearTimeout(timer);
        ready = true;
        resolve({ ...stream, stop() {
          if (closed) return;
          stopping = true;
          stream.flush();
          if (!stream.pending.size) close();
          else timer = setTimeout(() => close(), 6000);
        } });
      }
      stream.event(e);
      if (stopping && !stream.pending.size) close();
    };
    ws.onerror = ws.onclose = () => close('实时转写连接中断，请检查网络和模型权限后重新开始听。');
  });
}
