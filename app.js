import { Resampler, rms } from './audio.js?v=12';
import { explain, request } from './ai.js?v=12';
import { connect, session } from './realtime.js?v=12';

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

const SETTINGS = 'mc_live_settings_v1';
const KEY = 'mc_live_openai_key_v1';
function rememberKey(key) {
  try {
    if (key) localStorage.setItem(KEY, key);
    else localStorage.removeItem(KEY);
    return localStorage.getItem(KEY) === (key || null);
  } catch {
    return false;
  }
}
const CARDS = 'mc_cards_v1';
const FIELDS = ['asrLanguage', 'llmProvider', 'vadSilenceMs', 'meetingContext'];
const old = load('mc_settings_v1', {});
const settings = {
  asrLanguage: old.asrLanguage || 'auto', llmProvider: 'web',
  vadSilenceMs: 600, meetingContext: old.meetingContext || '',
  ...load(SETTINGS, {}), pair: '', openaiKey: '',
};
try { settings.pair = sessionStorage.getItem('mc_pair') || ''; } catch {}

try {
  const key = localStorage.getItem(KEY);
  if (!settings.pair && /^sk-[!-~]+$/.test(key)) settings.openaiKey = key;
} catch {}

let lines = []; // {id, text, state: 'wait' | 'ok' | 'fail', note}
let cards = load(CARDS, []);
let seq = 0;

let mic = null; // {ctx, stream, source, node, seg}
let lock = null;
let starting = false;

const say = (text = '') => ($('msg').textContent = text);

// ---------- 听 ----------

function addLine() {
  const line = { id: ++seq, text: '', state: 'wait' };
  line.done = new Promise(resolve => { line.finish = resolve; });
  lines.push(line);
  if (lines.length > 80) lines.shift();
  drawLines();
  return line;
}

async function listen() {
  if (mic || starting) return;
  if (!settings.pair && !settings.openaiKey) return openSettings();
  $('open').disabled = true;
  starting = true;
  drawControls();
  say();
  let seg;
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
    seg = await connect(settings, addLine, drawLines, message => {
      if (mic?.seg === seg) { halt(); say(message); }
    });
    if (stream.getAudioTracks()[0].readyState === 'ended') throw new Error('麦克风已关闭，请重试。');
    const resampler = new Resampler(ctx.sampleRate, 24000);
    const source = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(2048, 1, 1);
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
    seg?.stop();
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    say(e.name === 'NotAllowedError' ? '没有允许使用麦克风。请在浏览器的网站设置里打开。' : e.name === 'NotFoundError' ? '找不到麦克风。' : e.message);
  }
  $('open').disabled = false;
  starting = false;
  drawControls();
  drawLines();
}

function halt() {
  if (!mic) return;
  const m = mic;
  mic = null;
  m.seg.stop();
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
  const ok = lines.filter((l) => l.state !== 'fail' && l.text && l.id <= upTo).map((l) => l.text);
  let i = ok.length;
  let heard = '';
  while (i > 0 && heard.length < 40) heard = ok[--i] + (heard ? `\n${heard}` : '');
  return { heard: heard.slice(-500), before: ok.slice(Math.max(0, i - 5), i).join('\n').slice(-800) };
}

async function askNow() {
  mic?.seg.flush();
  const last = lines.at(-1);
  if (!last) return say('还没听到内容。可以在右下角打字查。');
  const card = { id: ++seq, busy: '正在听完最后一句…' };
  say();
  cards.unshift(card);
  drawCards(true);
  const pending = lines.filter(l => l.state === 'wait');
  let timer;
  await Promise.race([Promise.all(pending.map(l => l.done)), new Promise(r => { timer = setTimeout(r, 2200); })]);
  clearTimeout(timer);
  if (last.text && last.state !== 'fail') Object.assign(card, passage(last.id));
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
  $('go').disabled = starting;
  $('go').textContent = starting ? '连接中…' : mic ? '查这段' : '开始听';
  $('stop').hidden = !mic;
  $('state').textContent = starting ? '正在连接 OpenAI' : mic ? '正在听' : '没有在听';
}

function drawLines() {
  const box = $('heard');
  box.replaceChildren();
  if (!lines.length) box.append(el('p', '', mic ? '正在实时转写，说话时这里会显示字幕。' : '听到的话会分段出现在这里，点任意一段也能查。'));
  lines.slice(-20).forEach((l, i, a) => {
    if (!l.text || l.state === 'fail') {
      if (l.state === 'ok') return;
      box.append(el('p', l.state === 'fail' ? 'warn' : '', l.state === 'fail' ? '这一段没转写成功' : '转写中…'));
      return;
    }
    const b = el('button', i === a.length - 1 ? 'now' : '', l.text + (l.state === 'wait' ? '…' : l.state === 'partial' ? '（未完）' : ''));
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
      el('p', '', '先按「开始听」。说话时会显示字幕，按下红钮才会查询。'),
      el('p', '', '音频会传给 OpenAI。浏览器只保存查过的卡片，不保存原话。'),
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
  if (!settings.pair && !settings.openaiKey) return openSettings();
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

function showMode() {
  const direct = $('mode').value === 'direct';
  $('directBox').hidden = !direct;
  $('macBox').hidden = direct;
  $('test').textContent = '';
}
$('mode').onchange = showMode;
function credentials() {
  const direct = $('mode').value === 'direct';
  const openaiKey = direct ? $('openaiKey').value.trim() : '';
  const pair = direct ? '' : $('pair').value.trim();
  if (direct && !/^sk-[!-~]+$/.test(openaiKey)) throw new Error('请输入以 sk- 开头的 OpenAI API Key。');
  if (!direct && !/^[0-9a-f]{12}$/.test(pair)) throw new Error('请输入 Mac 上的 12 位配对码。');
  return {openaiKey, pair};
}
function openSettings() {
  $('mode').value = settings.pair ? 'mac' : 'direct';
  showMode();
  $('openaiKey').value = settings.openaiKey;
  $('remember').checked = false;
  try { $('remember').checked = !!settings.openaiKey && localStorage.getItem(KEY) === settings.openaiKey; } catch {}
  $('pair').value = settings.pair;
  for (const f of FIELDS) $(f).value = String(settings[f]);
  $('test').textContent = '';
  if (!$('settings').open) $('settings').showModal();
}
$('open').onclick = openSettings;
$('settings').onclose = () => { $('openaiKey').value = $('pair').value = ''; };
$('forget').onclick = () => {
  halt();
  settings.openaiKey = settings.pair = $('openaiKey').value = $('pair').value = '';
  try { sessionStorage.removeItem('mc_pair'); } catch {}
  $('remember').checked = false;
  $('test').textContent = rememberKey('') ? '已清除实时版的本地密钥和本页凭证。' : '本页已清除，无法确认本地密钥是否删除，请检查浏览器的网站数据。';
};
$('close').onclick = () => $('settings').close();
$('form').onsubmit = (e) => {
  e.preventDefault();
  try { Object.assign(settings, credentials()); }
  catch (err) { $('test').textContent = err.message; return; }
  for (const f of FIELDS) settings[f] = $(f).value.trim();
  settings.vadSilenceMs = Number(settings.vadSilenceMs) || 600;
  try { sessionStorage.setItem('mc_pair', settings.pair); } catch {}
  save(SETTINGS, Object.fromEntries(FIELDS.map(k => [k, settings[k]])));
  const key = $('remember').checked ? settings.openaiKey : '';
  const stored = rememberKey(key);
  const notice = stored ? (key ? '已在此设备记住 Key。' : '') :
    (key ? '本地保存失败，仅本次可用。请检查浏览器存储设置。' : '无法确认旧密钥是否已删除，请检查浏览器的网站数据。');
  say(notice + (mic ? '重新开始听后，新的转写设置生效。' : ''));
  $('settings').close();
};
$('tryKey').onclick = async () => {
  $('test').textContent = '正在测试…';
  try {
    const test = { ...settings, ...credentials() };
    await request(test, 'realtime/client_secrets', { session: session(test) });
    $('test').textContent = '已获取实时转写凭证，记得保存。';
  } catch (e) {
    $('test').textContent = e.message;
  }
};

drawControls();
drawLines();
drawCards();
