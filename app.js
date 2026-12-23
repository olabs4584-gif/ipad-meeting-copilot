import { Resampler, Segmenter, dropRepeat, rms } from './audio.js?v=10';
import { explain, gemini, resetEndpoint, transcribe } from './ai.js?v=10';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

const SETTINGS = 'mc_settings_v1'; // 沿用旧版，已填的 Key 不用重填
const CARDS = 'mc_cards_v1';
const FIELDS = ['asrProvider', 'asrLanguage', 'llmProvider', 'vadSilenceMs', 'meetingContext', 'geminiKey', 'openaiKey', 'deepseekKey'];
const settings = {
  asrProvider: 'gemini-lite',
  asrLanguage: 'auto',
  llmProvider: 'gemini-flash',
  vadSilenceMs: 1200,
  meetingContext: '',
  geminiKey: '',
  openaiKey: '',
  deepseekKey: '',
  ...load(SETTINGS, {}),
};
if (settings.asrProvider === 'gemini') settings.asrProvider = 'gemini-lite'; // 旧版的写法
try {
  localStorage.removeItem('mc_voiceprint_v1'); // 不再使用声纹，清掉旧数据
} catch {
  // 浏览器不允许存储
}

let lines = []; // {id, text, state: 'wait' | 'ok' | 'fail', note}
let cards = load(CARDS, []);
let seq = 0;
let queue = Promise.resolve();
let mic = null; // {ctx, stream, source, node, seg}
let lock = null;
let starting = false;

const say = (text = '') => ($('msg').textContent = text);

// ---------- 听 ----------

function onSegment(samples, { overlapped }) {
  const line = { id: ++seq, text: '', state: 'wait' };
  lines.push(line);
  if (lines.length > 80) lines.shift();
  drawLines();
  queue = queue.then(async () => {
    const done = lines.filter((l) => l.state === 'ok' && l.id < line.id).map((l) => l.text);
    const last = done[done.length - 1] || '';
    try {
      let text = await transcribe(settings, samples, done.slice(-2).join('\n').slice(-300));
      if (overlapped) text = dropRepeat(last, text);
      // 遇到噪声时模型偶尔会照抄上文
      if (!text || (text.length >= 6 && text === last)) lines = lines.filter((l) => l !== line);
      else Object.assign(line, { text, state: 'ok' });
    } catch (e) {
      Object.assign(line, { state: 'fail', note: e.message });
      say(`这一段没转写成功。${e.message}`);
    }
    drawLines();
  });
}

async function listen() {
  if (mic || starting) return;
  if (settings.asrProvider === 'openai' ? !settings.openaiKey : !settings.geminiKey) {
    openSettings();
    $('test').textContent = '先填写一个 API Key 才能开始听。';
    return;
  }
  starting = true;
  say();
  let stream;
  let ctx;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('要用 https 网址打开才能使用麦克风。');
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const resumed = ctx.resume();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    await resumed;
    const seg = new Segmenter(onSegment, { silence: Number(settings.vadSilenceMs) / 1000 || 1.2 });
    const resampler = new Resampler(ctx.sampleRate);
    const source = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => {
      const x = resampler.push(e.inputBuffer.getChannelData(0));
      $('level').style.transform = `scaleX(${Math.min(1, rms(x) * 12)})`;
      seg.push(x);
    };
    source.connect(node);
    node.connect(ctx.destination);
    stream.getTracks()[0].onended = () => {
      halt();
      say('麦克风被系统收走了，按红色按钮继续。');
    };
    mic = { ctx, stream, source, node, seg };
    keepAwake();
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    say(e.name === 'NotAllowedError' ? '没有允许使用麦克风。请在浏览器的网站设置里打开。' : e.name === 'NotFoundError' ? '找不到麦克风。' : e.message);
  }
  starting = false;
  drawControls();
  drawLines();
}

function halt() {
  if (!mic) return;
  const m = mic;
  mic = null;
  m.seg.flush();
  m.node.onaudioprocess = null;
  m.node.disconnect();
  m.source.disconnect();
  m.stream.getTracks().forEach((t) => {
    t.onended = null;
    t.stop();
  });
  m.ctx.close().catch(() => {});
  lock?.release().catch(() => {});
  lock = null;
  $('level').style.transform = 'scaleX(0)';
  drawControls();
  drawLines();
}

async function keepAwake() {
  try {
    lock = await navigator.wakeLock?.request('screen');
  } catch {
    // 不支持时屏幕可能自动熄灭
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !mic) return;
  mic.ctx.resume().catch(() => {});
  keepAwake();
});

// ---------- 查 ----------

/** 按键前那段话：最近一段太短就往前补。 */
function passage(upTo = Infinity) {
  const ok = lines.filter((l) => l.state === 'ok' && l.id <= upTo).map((l) => l.text);
  let i = ok.length;
  let heard = '';
  while (i > 0 && heard.length < 40) heard = ok[--i] + (heard ? `\n${heard}` : '');
  return { heard: heard.slice(-500), before: ok.slice(Math.max(0, i - 5), i).join('\n').slice(-800) };
}

async function askNow() {
  const card = { id: ++seq, busy: '正在听完最后一句…' };
  mic?.seg.flush();
  const upTo = card.id + 1; // 刚切下的那一段也算在内
  if (!lines.length) {
    say('还没听到内容。可以在右下角打字查。');
    return;
  }
  say();
  cards.unshift(card);
  drawCards(true);
  // 等刚说完的那句转写出来再查
  await Promise.race([queue, new Promise((r) => setTimeout(r, 12000))]);
  Object.assign(card, passage(upTo));
  if (!card.heard) {
    cards = cards.filter((c) => c !== card);
    drawCards();
    say(lines.some((l) => l.state === 'fail') ? '刚才的话没转写成功，查不了。' : '没听清刚才的话，再试一次，或打字查。');
    return;
  }
  answer(card);
}

function askText(term) {
  const { heard, before } = passage();
  const card = { id: ++seq, term, heard: '', before: [before, heard].filter(Boolean).join('\n'), typed: true };
  cards.unshift(card);
  drawCards(true);
  answer(card);
}

async function answer(card, deep = false) {
  card.busy = deep ? '正在查详细内容…' : '正在查…';
  card.error = '';
  drawCards();
  try {
    const r = await explain(settings, { heard: card.heard, before: card.before, term: card.term, deep });
    const alts = card.term ? card.alts || r.alts : r.alts;
    Object.assign(card, r, { term: card.term || r.term, deep, done: true });
    card.alts = alts.filter((a) => a !== card.term);
  } catch (e) {
    card.error = `没查成。${e.message}`;
  }
  card.busy = '';
  drawCards();
  saveCards();
}

function saveCards() {
  // 只留解释，不留聊天原话
  save(
    CARDS,
    cards.filter((c) => c.done && !c.busy).slice(0, 60).map(({ id, term, plain, here, ask, doubt, more, deep, sources }) => ({ id, term, plain, here, ask, doubt, more, deep, sources, done: true }))
  );
}

// ---------- 画面 ----------

function drawControls() {
  $('go').textContent = mic ? '查这段' : '开始听';
  $('stop').hidden = !mic;
  $('state').textContent = mic ? '正在听' : '没有在听';
}

function drawLines() {
  const box = $('heard');
  box.replaceChildren();
  if (!lines.length) box.append(el('p', '', mic ? '在听了，说完一句就会出现在这里。' : '听到的话会分段出现在这里，点任意一段也能查。'));
  lines.slice(-20).forEach((l, i, a) => {
    if (l.state !== 'ok') {
      box.append(el('p', l.state === 'fail' ? 'warn' : '', l.state === 'fail' ? '这一段没转写成功' : '转写中…'));
      return;
    }
    const b = el('button', i === a.length - 1 ? 'now' : '', l.text);
    b.onclick = () => {
      const card = { id: ++seq, heard: l.text, before: passage(l.id - 1).heard };
      cards.unshift(card);
      drawCards(true);
      answer(card);
    };
    box.append(b);
  });
  box.scrollTop = box.scrollHeight;
}

function drawCards(top) {
  const box = $('cards');
  box.replaceChildren();
  if (!cards.length) {
    const d = el('div', 'empty');
    d.append(
      el('h2', '', '听到不懂的，按一下红色按钮'),
      el('p', '', '先按「开始听」。它会一直听，按停顿自动分段；你按下时，才去查刚才那段话。'),
      el('p', '', '听到的原话不会保存，查过的词只留在这台设备上。'),
      el('p', '', '开始前，请先告诉对方你开着它。')
    );
    box.append(d);
    return;
  }
  for (const c of cards) {
    const a = el('article');
    a.append(el('h2', '', c.term || (c.busy ? '刚才那段话' : '解释')));
    if (c.plain) a.append(el('p', 'lead', c.plain));
    for (const [k, label] of [['here', '在这里'], ['ask', '可以接'], ['doubt', '存疑']]) {
      if (!c[k]) continue;
      const p = el('p', k === 'doubt' ? 'warn' : '');
      p.append(el('b', '', `${label}：`), c[k]);
      a.append(p);
    }
    if (c.more) c.more.split('\n').filter((t) => t.trim()).forEach((t) => a.append(el('p', '', t)));
    if (c.busy) a.append(el('p', 'wait', c.busy));
    if (c.error) a.append(el('p', 'warn', c.error));
    if (c.sources?.length) {
      const p = el('p', 'small', '来源：');
      for (const s of c.sources) {
        const l = el('a', '', s.title);
        l.href = s.url;
        l.target = '_blank';
        l.rel = 'noopener';
        p.append(l);
      }
      a.append(p);
    } else if (c.done && !c.busy) a.append(el('p', 'small', '没有搜索来源，未核实'));
    if (c.heard) a.append(el('p', 'small', `听到的是：${c.heard}`));
    if (!c.busy) {
      const row = el('div', 'row');
      const button = (text, fn) => {
        const b = el('button', 'pill', text);
        b.onclick = fn;
        row.append(b);
      };
      for (const t of c.alts || []) {
        button(`改查 ${t}`, () => {
          const alts = [c.term, ...c.alts.filter((x) => x !== t)].filter(Boolean);
          Object.assign(c, { term: t, alts, plain: '', here: '', ask: '', doubt: '', more: '', sources: [], done: false });
          answer(c);
        });
      }
      if (c.done && !c.deep) button('详细', () => answer(c, true));
      if (c.error) button('再试一次', () => answer(c));
      button('删除', () => {
        cards = cards.filter((x) => x !== c);
        drawCards();
        saveCards();
      });
      a.append(row);
    }
    box.append(a);
  }
  if (top) box.scrollTop = 0;
}

// ---------- 操作 ----------

const go = () => (mic ? askNow() : listen());
$('go').onclick = go;
$('stop').onclick = halt;
$('ask').onsubmit = (e) => {
  e.preventDefault();
  const t = $('q').value.trim();
  if (!t) return;
  $('q').value = '';
  $('q').blur();
  askText(t.slice(0, 200));
};
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.repeat || $('settings').open || /INPUT|SELECT|BUTTON|A/.test(e.target.tagName)) return;
  e.preventDefault();
  go();
});

function openSettings() {
  for (const f of FIELDS) $(f).value = String(settings[f]);
  $('test').textContent = '';
  if (!$('settings').open) $('settings').showModal();
}
$('open').onclick = openSettings;
$('close').onclick = () => $('settings').close();
$('form').onsubmit = (e) => {
  e.preventDefault();
  for (const f of FIELDS) settings[f] = $(f).value.trim();
  settings.vadSilenceMs = Number(settings.vadSilenceMs) || 1200;
  if (mic) mic.seg.silence = settings.vadSilenceMs / 1000;
  resetEndpoint();
  say(save(SETTINGS, settings) ? '' : '浏览器不允许保存，关掉页面后要重填设置。');
  $('settings').close();
};
$('tryKey').onclick = async () => {
  $('test').textContent = '正在测试…';
  resetEndpoint();
  try {
    await gemini($('geminiKey').value.trim(), 'gemini-3.5-flash-lite', { contents: [{ role: 'user', parts: [{ text: '回复 OK' }] }] }, 15000);
    $('test').textContent = '可以用，记得保存。';
  } catch (e) {
    $('test').textContent = e.message;
  }
};

drawControls();
drawLines();
drawCards();
