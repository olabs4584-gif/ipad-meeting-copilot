import {
  TARGET_SAMPLE_RATE,
  downsampleBuffer,
  computeRMS,
  concatFloat32,
  highPassFilter,
  normalizeAudio,
  extractBestVoicedClip,
  encodeWAV,
  encodeCompactSpeechWAV,
  compactWavBase64IfLarge,
  arrayBufferToBase64,
  extractVoiceprint,
  compareVoiceprints,
  mergeVoiceprints,
} from './voiceprint.js?v=9';

// ============================================================
// State & Persistence
// ============================================================

const STORAGE_KEYS = {
  settings: 'mc_settings_v1',
  voiceprint: 'mc_voiceprint_v1',
};

const defaultSettings = {
  asrProvider: 'gemini-lite',
  llmProvider: 'gemini-flash',
  asrLanguage: 'auto',
  useAiVoiceprint: true,
  geminiKey: '',
  openaiKey: '',
  deepseekKey: '',
  meetingContext: '',
  vadSilenceMs: 1200,
  vpThreshold: 0.70,
};

let settings = loadJSON(STORAGE_KEYS.settings, defaultSettings);
let voiceprintProfile = loadJSON(STORAGE_KEYS.voiceprint, null); // { vector, sampleCount, refAudioB64? }
if (voiceprintProfile && voiceprintProfile.refAudioB64 && voiceprintProfile.refAudioB64.length > 90000) {
  voiceprintProfile.refAudioB64 = compactWavBase64IfLarge(voiceprintProfile.refAudioB64, 2.5);
  saveJSON(STORAGE_KEYS.voiceprint, voiceprintProfile);
}

let transcripts = []; // { id, ts, speaker: 'other'|'me', score, text, pending }
let isListening = false;
let isEnrolling = false;
let wakeLock = null;

// Audio Capture State
let audioCtx = null;
let mediaStream = null;
let processorNode = null;
let sourceNode = null;

// VAD Segmentation State (Adaptive Noise Floor)
let preRollChunks = []; // Keep last ~0.5s before speech trigger so word starts are never cut off
const MAX_PREROLL_CHUNKS = 6;
let speechChunks = [];
let speechActive = false;
let speechStartMs = 0;
let lastVoiceMs = 0;
let noiseFloorRms = 0.004;
const MIN_VAD_RMS = 0.006;
const MIN_SPEECH_MS = 450;
const MAX_SPEECH_MS = 10000;
const CONTEXT_WINDOW_MS = 180000; // keep recent 3 minutes for copilot

// Serial ASR queue so concurrent uploads never choke mobile/VPN connections
let asrQueue = Promise.resolve();

// Enrollment Buffer
let enrollChunks = [];

// ============================================================
// DOM References
// ============================================================

const $ = (id) => document.getElementById(id);

const statusDot = $('statusDot');
const statusPill = $('statusPill');
const btnListen = $('btnListen');
const btnEnroll = $('btnEnroll');
const btnSettings = $('btnSettings');
const btnFlushNow = $('btnFlushNow');
const btnClearLog = $('btnClearLog');
const btnClearCards = $('btnClearCards');
const btnTrigger = $('btnTrigger');
const quickTopicInput = $('quickTopicInput');
const levelBar = $('levelBar');
const vpBadge = $('vpBadge');
const uttCount = $('uttCount');
const modelBadge = $('modelBadge');
const transcriptList = $('transcriptList');
const copilotBody = $('copilotBody');
const toastEl = $('toast');

// Modals
const enrollModal = $('enrollModal');
const btnCloseEnroll = $('btnCloseEnroll');
const btnStartEnroll = $('btnStartEnroll');
const btnClearVP = $('btnClearVP');
const enrollProgress = $('enrollProgress');
const enrollStatus = $('enrollStatus');
const vpThreshold = $('vpThreshold');
const vpThresholdVal = $('vpThresholdVal');

const settingsModal = $('settingsModal');
const btnCloseSettings = $('btnCloseSettings');
const btnSaveSettings = $('btnSaveSettings');

// ============================================================
// Helpers
// ============================================================

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return typeof fallback === 'object' && fallback !== null ? { ...fallback } : fallback;
    return typeof fallback === 'object' && fallback !== null
      ? { ...fallback, ...JSON.parse(raw) }
      : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

let toastTimer = null;
function showToast(msg, duration = 2600) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function updateBadges() {
  const modelLabels = {
    'gemini-flash': 'Gemini 3.5 Flash-Lite · 联网',
    'gemini-pro': 'Gemini 3.5 Flash · 联网',
    'openai-mini': 'OpenAI GPT-4o-mini',
    'openai-4o': 'OpenAI GPT-4o',
    deepseek: 'DeepSeek Chat',
  };
  modelBadge.textContent = modelLabels[settings.llmProvider] || settings.llmProvider;

  if (voiceprintProfile && voiceprintProfile.vector) {
    const modeTag = voiceprintProfile.refAudioB64 ? 'AI声纹+本地' : '仅本地';
    vpBadge.textContent = `已录声纹 (${modeTag})`;
    enrollStatus.textContent = voiceprintProfile.refAudioB64
      ? `当前状态：已录入（${voiceprintProfile.sampleCount} 次样本 · 已启用 Gemini 神经网络声纹比对）`
      : `当前状态：已录入旧版声纹，建议重录一次 10 秒以启用 AI 高精度声纹比对`;
  } else {
    vpBadge.textContent = '声纹未录入';
    enrollStatus.textContent = '当前状态：未录入（默认全部标为“别人”）';
  }
  vpThreshold.value = settings.vpThreshold;
  vpThresholdVal.textContent = Number(settings.vpThreshold).toFixed(2);
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    }
  } catch {
    // Ignore on unsupported browsers
  }
}

async function releaseWakeLock() {
  try {
    if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    // Ignore
  }
}

// ============================================================
// Audio Pipeline (Safari iPadOS compatible)
// ============================================================

async function ensureMicStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('当前浏览器无法调用麦克风，请确认是通过 HTTPS 或 localhost 打开。');
  }
  if (!mediaStream) {
    // Keep Apple VoiceProcessingIO gain (echoCancellation: true) while disabling noiseSuppression
    // so both near and far meeting voices stay clear and natural on iPadOS Safari.
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });
  }
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContextClass();
  }
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
  if (!sourceNode) {
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
    processorNode.onaudioprocess = handleAudioProcess;
    sourceNode.connect(processorNode);
    processorNode.connect(audioCtx.destination);
  }
}

function stopMicStream() {
  if (processorNode) {
    processorNode.disconnect();
    processorNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

function handleAudioProcess(event) {
  const input = event.inputBuffer.getChannelData(0);
  const samples16k = downsampleBuffer(input, audioCtx.sampleRate, TARGET_SAMPLE_RATE);
  const rms = computeRMS(samples16k);

  // Update visual level bar (boosted visual scale so normal speech shows clearly)
  const pct = Math.min(100, Math.round(rms * 1200));
  levelBar.style.width = `${pct}%`;

  // Mode 1: Enrolling user's own voiceprint
  if (isEnrolling) {
    enrollChunks.push(samples16k);
    return;
  }

  // Mode 2: Continuous meeting listener with Adaptive Noise-Floor VAD
  if (!isListening) return;

  const now = Date.now();
  const triggerThreshold = Math.max(MIN_VAD_RMS, Math.min(0.05, noiseFloorRms * 2.4));
  const holdThreshold = Math.max(MIN_VAD_RMS * 0.75, triggerThreshold * 0.72);

  if (rms >= (speechActive ? holdThreshold : triggerThreshold)) {
    if (!speechActive) {
      speechActive = true;
      speechStartMs = now;
      // Prepend pre-roll buffer so initial consonants/syllables are never chopped
      speechChunks = [...preRollChunks];
      preRollChunks = [];
    }
    lastVoiceMs = now;
    speechChunks.push(samples16k);
    const sec = ((now - speechStartMs) / 1000).toFixed(1);
    statusPill.textContent = `🔴 收音中 ${sec}s`;

    // Cut segment if speaker talks continuously beyond MAX_SPEECH_MS
    if (now - speechStartMs >= MAX_SPEECH_MS) {
      flushSpeechSegment();
    }
  } else if (speechActive) {
    speechChunks.push(samples16k);
    const silenceMs = Number(settings.vadSilenceMs) || 1200;
    if (now - lastVoiceMs >= silenceMs) {
      flushSpeechSegment();
    }
  } else {
    // Slowly adapt ambient room noise floor when nobody is speaking
    noiseFloorRms = noiseFloorRms * 0.94 + rms * 0.06;
    preRollChunks.push(samples16k);
    if (preRollChunks.length > MAX_PREROLL_CHUNKS) {
      preRollChunks.shift();
    }
  }
}

function flushSpeechSegment() {
  if (!speechActive || speechChunks.length === 0) return;
  const durationMs = Date.now() - speechStartMs;
  const rawSegment = concatFloat32(speechChunks);
  speechActive = false;
  speechChunks = [];
  statusPill.textContent = isListening ? '监听中…' : '已暂停';

  if (durationMs < MIN_SPEECH_MS) return;

  // Clean & normalize room audio (80Hz high-pass + peak normalization) for much sharper ASR
  const segment = normalizeAudio(highPassFilter(rawSegment, TARGET_SAMPLE_RATE));

  // 1. Fast local MFCC fallback estimate
  let localSpeaker = 'other';
  let localScore = 0;
  if (voiceprintProfile && voiceprintProfile.vector) {
    const vp = extractVoiceprint(segment);
    if (vp) {
      localScore = compareVoiceprints(vp.vector, voiceprintProfile.vector);
      localSpeaker = localScore >= Number(settings.vpThreshold) ? 'me' : 'other';
    }
  }

  // 2. Create pending transcript row
  const item = {
    id: `utt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    speaker: localSpeaker,
    score: localScore,
    text: '转写中…',
    pending: true,
  };
  transcripts.push(item);
  renderTranscripts();

  // 3. Encode compact 8kHz WAV (~4x smaller, fast over Wi-Fi/VPN) and run serialized ASR
  const wavBuf = encodeCompactSpeechWAV(segment, 10);
  asrQueue = asrQueue
    .then(() => transcribeAudio(wavBuf))
    .then((result) => {
      const cleaned = (result.text || '').trim();
      if (!cleaned || cleaned === '[静音]' || cleaned.includes('[静音]')) {
        transcripts = transcripts.filter((u) => u.id !== item.id);
      } else {
        item.text = cleaned;
        if (result.speaker === 'me' || result.speaker === 'other') {
          item.speaker = result.speaker;
          if (typeof result.confidence === 'number') {
            item.score = result.confidence / 100;
          }
          vpBadge.textContent = `AI声纹 ${Math.round(item.score * 100)}% → ${item.speaker === 'me' ? '我' : '别人'}`;
          statusDot.className = `brand-dot ${item.speaker === 'me' ? 'me' : 'listening'}`;
        }
        item.pending = false;
      }
      renderTranscripts();
    })
    .catch((err) => {
      item.text = `[转写失败：${err.message}]`;
      item.pending = false;
      renderTranscripts();
    });
}

// ============================================================
// Voiceprint Enrollment Flow (10 seconds)
// ============================================================

async function runVoiceprintEnrollment() {
  if (isEnrolling) return;
  const wasListening = isListening;
  isListening = false;
  speechActive = false;
  speechChunks = [];

  try {
    await ensureMicStream();
  } catch (err) {
    showToast(err.message, 4000);
    return;
  }

  isEnrolling = true;
  enrollChunks = [];
  btnStartEnroll.disabled = true;
  btnStartEnroll.textContent = '正在录制… 请朗读';
  enrollProgress.style.width = '0%';

  const totalMs = 10000;
  const startTs = Date.now();
  const timer = setInterval(() => {
    const elapsed = Date.now() - startTs;
    const pct = Math.min(100, (elapsed / totalMs) * 100);
    enrollProgress.style.width = `${pct}%`;
    if (elapsed >= totalMs) {
      clearInterval(timer);
      finishEnrollment(wasListening);
    }
  }, 100);
}

function finishEnrollment(resumeListening) {
  isEnrolling = false;
  btnStartEnroll.disabled = false;
  btnStartEnroll.textContent = '再次录制（叠加样本更准）';

  const allSamples = concatFloat32(enrollChunks);
  enrollChunks = [];

  const cleanedSamples = normalizeAudio(highPassFilter(allSamples, TARGET_SAMPLE_RATE));
  const vp = extractVoiceprint(cleanedSamples, 0.01);
  if (!vp || vp.activeFrames < 25) {
    showToast('有效人声太短，请靠近麦克风重试', 3500);
  } else {
    const merged = mergeVoiceprints(
      voiceprintProfile?.vector || null,
      voiceprintProfile?.sampleCount || 0,
      vp.vector
    );
    // Save a compact 2.5-second 8kHz normalized WAV reference clip (~54KB base64) for fast Gemini comparison
    const refClip = extractBestVoicedClip(allSamples, 2.5, TARGET_SAMPLE_RATE);
    const refAudioB64 = arrayBufferToBase64(encodeCompactSpeechWAV(refClip, 2.5));
    voiceprintProfile = {
      ...merged,
      refAudioB64,
    };
    saveJSON(STORAGE_KEYS.voiceprint, voiceprintProfile);
    updateBadges();
    showToast('声纹录入成功！已启用 AI 神经网络声纹比对');
  }

  if (resumeListening) {
    isListening = true;
    statusPill.textContent = '监听中…';
  } else {
    stopMicStream();
  }
}

// ============================================================
// ASR Providers (Gemini 2.5 Flash Audio & OpenAI Whisper)
// ============================================================

// Helper: Call Gemini API (auto-supports AI Studio & Vertex AI Express AQ. keys)
let cachedGeminiEndpointMode = null; // 'aistudio' | 'vertex'

async function callGeminiGenerateContent(model, payload, timeoutMs = 20000) {
  const apiKey = (settings.geminiKey || '').trim();
  if (!apiKey) throw new Error('请先在设置中填写 Gemini API Key');
  if (apiKey.includes('...') || apiKey.includes('…') || apiKey.length < 25) {
    throw new Error('密钥不完整（含省略号或过短），请回到 AI Studio 点击“复制图标”完整复制');
  }

  const tryEndpoint = async (mode) => {
    const isVertex = mode === 'vertex';
    const url = isVertex
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`
      : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const headers = { 'Content-Type': 'application/json' };
    if (!isVertex) {
      headers['x-goog-api-key'] = apiKey;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}秒），请检查网络或代理`);
      }
      throw new Error(`网络连接失败（${err.message}），请检查代理或切换更轻模型`);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // keep raw text
    }
    return { ok: res.ok, status: res.status, text, json };
  };

  const firstMode = cachedGeminiEndpointMode || 'aistudio';
  let result = await tryEndpoint(firstMode);

  // Auto-retry transient 503/429 overload errors (common on Gemini Free Tier)
  if (!result.ok && (result.status === 503 || result.status === 429)) {
    await new Promise((r) => setTimeout(r, 1500));
    result = await tryEndpoint(firstMode);
  }
  if (!result.ok && result.status === 503) {
    await new Promise((r) => setTimeout(r, 2500));
    result = await tryEndpoint(firstMode);
  }

  // If AI Studio rejects an AQ. key (e.g. Vertex AI Express Mode key), auto-fallback to Vertex AI endpoint
  if (
    !result.ok &&
    firstMode === 'aistudio' &&
    (result.status === 400 || result.status === 401 || result.status === 403)
  ) {
    const fallback = await tryEndpoint('vertex');
    if (fallback.ok) {
      cachedGeminiEndpointMode = 'vertex';
      return fallback.json;
    }
    // If both failed, surface the clearer error message
    const msgA = result.json?.error?.message || result.text.slice(0, 220);
    const msgV = fallback.json?.error?.message || fallback.text.slice(0, 220);
    throw new Error(`HTTP ${result.status}: ${msgA} | Vertex(${fallback.status}): ${msgV}`);
  }

  if (!result.ok) {
    const msg = result.json?.error?.message || result.text.slice(0, 260);
    throw new Error(`HTTP ${result.status}: ${msg}`);
  }

  cachedGeminiEndpointMode = firstMode;
  return result.json;
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  // Filter out internal thought parts on Gemini 3.5 thinking models
  const visible = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text);
  if (visible.length > 0) return visible.join('');
  return parts.map((p) => p.text || '').join('');
}

let cachedAsrModelFallback = null;

async function transcribeAudio(wavBuffer) {
  if (settings.asrProvider === 'openai') {
    if (!settings.openaiKey) throw new Error('请先在设置中填写 OpenAI API Key');
    const blob = new Blob([wavBuffer], { type: 'audio/wav' });
    const form = new FormData();
    form.append('file', blob, 'segment.wav');
    form.append('model', 'whisper-1');
    if (settings.meetingContext) {
      form.append('prompt', settings.meetingContext);
    }
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.openaiKey}` },
      body: form,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI ASR ${res.status}: ${errText.slice(0, 160)}`);
    }
    const data = await res.json();
    return { text: data.text || '', speaker: null, confidence: null };
  }

  // Gemini multimodal audio transcription + native neural voiceprint verification
  const b64 = arrayBufferToBase64(wavBuffer);
  const preferredModel =
    settings.asrProvider === 'gemini-flash' ? 'gemini-3.5-flash' : 'gemini-3.5-flash-lite';
  const asrModel = cachedAsrModelFallback || preferredModel;

  const langHintMap = {
    auto: '语言可能是普通话、粤语或中英混杂，请按原语言忠实转写（粤语保留自然粤语用词，普通话用简体中文）。',
    yue: '现场主要讲粤语（夹杂英文专业名词），请按自然粤语忠实转写。',
    zh: '现场主要讲普通话（夹杂英文专业名词），请用简体中文忠实转写。',
  };
  const langHint = langHintMap[settings.asrLanguage] || langHintMap.auto;
  const ctxHint = settings.meetingContext
    ? `会议背景与行业词汇参考：${settings.meetingContext}。`
    : '';

  const useRefAudio = Boolean(
    settings.useAiVoiceprint !== false && voiceprintProfile && voiceprintProfile.refAudioB64
  );

  const buildPayload = (withRef) => {
    const parts = [];
    if (withRef) {
      parts.push({
        text: `你将听到两段短音频：【音频1】是「我」的声纹样本，【音频2】是现场新语音。
请比对两段音色判断【音频2】是否为「我」（me）还是其他人（other），并精确逐字转写【音频2】（不要转写音频1）。${langHint}${ctxHint}若【音频2】无清晰人声则 text 返回 "[静音]"。
只输出一行 JSON：{"speaker":"me或other","confidence":85,"text":"音频2逐字转写"}`,
      });
      parts.push({ inlineData: { mimeType: 'audio/wav', data: voiceprintProfile.refAudioB64 } });
      parts.push({ inlineData: { mimeType: 'audio/wav', data: b64 } });
    } else {
      parts.push({
        text: `请精确逐字转写这段会议录音。${langHint}${ctxHint}保留所有专业名词与英文缩写，不要解释、不要加前缀。如果只有噪音或无人声，只回复 [静音]。`,
      });
      parts.push({ inlineData: { mimeType: 'audio/wav', data: b64 } });
    }
    return {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'minimal' },
      },
    };
  };

  let withRefUsed = useRefAudio;
  let body = buildPayload(withRefUsed);
  let data;
  try {
    data = await callGeminiGenerateContent(asrModel, body, 22000);
  } catch (err) {
    const altModel = asrModel === 'gemini-3.5-flash-lite' ? 'gemini-3.5-flash' : 'gemini-3.5-flash-lite';
    if (/503|429|overloaded|high demand|UNAVAILABLE/i.test(err.message)) {
      // Cross-model fallback when one Gemini model is temporarily overloaded (503)
      data = await callGeminiGenerateContent(altModel, body, 22000);
    } else if (asrModel !== 'gemini-3.5-flash-lite' && /404|403|not found|no longer available/i.test(err.message)) {
      cachedAsrModelFallback = 'gemini-3.5-flash-lite';
      data = await callGeminiGenerateContent('gemini-3.5-flash-lite', body, 22000);
    } else if (/thinkingConfig|thinkingLevel/i.test(err.message)) {
      delete body.generationConfig.thinkingConfig;
      data = await callGeminiGenerateContent(asrModel, body, 22000);
    } else if (withRefUsed && /超时|连接失败|Load failed/i.test(err.message)) {
      // Auto-retry once with smaller single-audio payload if VPN/network choked on 2 clips
      withRefUsed = false;
      body = buildPayload(false);
      data = await callGeminiGenerateContent('gemini-3.5-flash-lite', body, 22000);
    } else {
      throw err;
    }
  }

  const rawText = extractGeminiText(data);
  if (!withRefUsed) {
    return { text: rawText, speaker: null, confidence: null };
  }

  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s !== -1 && e > s) {
    try {
      const obj = JSON.parse(cleaned.slice(s, e + 1));
      return {
        text: obj.text || '',
        speaker: obj.speaker === 'me' ? 'me' : 'other',
        confidence: Number(obj.confidence) || 80,
      };
    } catch {
      // fallback to raw text
    }
  }
  return { text: rawText, speaker: null, confidence: null };
}

// ============================================================
// Copilot LLM Providers (Gemini + Google Search, OpenAI, DeepSeek)
// ============================================================

function buildCopilotPrompt(targetContext, manualTopic) {
  const bg = settings.meetingContext ? `【会议背景】${settings.meetingContext}\n` : '';
  const focus = manualTopic
    ? `【用户手动指定的关键词/话题】${manualTopic}\n`
    : '请自动锁定「别人」最近提到的最关键的专业名词、概念、标准或问题。\n';

  return `${bg}你是一位顶级实时会议提词助手，正在协助用户应对一场真实会议。用户刚刚听到别人提到了一个不熟悉的名词或话题，需要你在 3 秒内扫一眼就能看懂并自然回应。

${focus}
【最近现场对话记录】
${targetContext || '（暂无录音文本，请直接针对用户输入的关键词作答）'}

请严格按以下 JSON 格式输出（不要包裹 markdown 代码块以外的多余闲聊）：
{
  "topic": "核心专业名词或问题（简短标题）",
  "plain_explanation": "一句话白话解释（不超过60字，直白易懂）",
  "key_points": [
    "关键背景/行业常识/数据要点 1",
    "关键要点 2",
    "关键要点 3"
  ],
  "reply_safe": "稳妥确认版回应话术（可以直接在会议里自然说出口，显得专业不露怯）",
  "reply_followup": "深入追问版回应话术（把球踢回去或引导对方展开细节，争取思考时间）"
}`;
}

async function queryCopilot(targetContext, manualTopic) {
  const prompt = buildCopilotPrompt(targetContext, manualTopic);
  const provider = settings.llmProvider;

  if (provider === 'gemini-flash' || provider === 'gemini-pro') {
    const model = provider === 'gemini-pro' ? 'gemini-3.5-flash' : 'gemini-3.5-flash-lite';
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }], // Live web search grounding!
      generationConfig: {
        maxOutputTokens: 2048,
        thinkingConfig: { thinkingLevel: 'low' },
      },
    };
    let data;
    try {
      data = await callGeminiGenerateContent(model, body);
    } catch (err) {
      if (model !== 'gemini-3.5-flash-lite' && /404|403|not found|no longer available/i.test(err.message)) {
        data = await callGeminiGenerateContent('gemini-3.5-flash-lite', body);
      } else if (/thinkingConfig|thinkingLevel/i.test(err.message)) {
        delete body.generationConfig.thinkingConfig;
        data = await callGeminiGenerateContent(model, body);
      } else {
        throw err;
      }
    }
    const rawText = extractGeminiText(data);
    const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const sources = chunks
      .filter((c) => c.web?.uri)
      .slice(0, 4)
      .map((c) => ({ title: c.web.title || c.web.uri, uri: c.web.uri }));
    return { parsed: parseCueJSON(rawText), sources };
  }

  if (provider === 'openai-mini' || provider === 'openai-4o') {
    if (!settings.openaiKey) throw new Error('请先在设置中填写 OpenAI API Key');
    const model = provider === 'openai-4o' ? 'gpt-4o' : 'gpt-4o-mini';
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openaiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`OpenAI ${res.status}: ${t.slice(0, 140)}`);
    }
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content || '';
    return { parsed: parseCueJSON(rawText), sources: [] };
  }

  if (provider === 'deepseek') {
    if (!settings.deepseekKey) throw new Error('请先在设置中填写 DeepSeek API Key');
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.deepseekKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0.3,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`DeepSeek ${res.status}: ${t.slice(0, 140)}`);
    }
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content || '';
    return { parsed: parseCueJSON(rawText), sources: [] };
  }

  throw new Error(`未知的模型配置：${provider}`);
}

function parseCueJSON(rawText) {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      // Fallback below
    }
  }
  return {
    topic: '实时解答',
    plain_explanation: cleaned,
    key_points: [],
    reply_safe: '',
    reply_followup: '',
  };
}

// ============================================================
// Rendering & Triggering
// ============================================================

function renderTranscripts() {
  uttCount.textContent = `${transcripts.length} 条`;
  if (transcripts.length === 0) {
    transcriptList.innerHTML = `
      <div class="empty-hint">
        <strong>监听就绪</strong><br />
        检测到人声后会自动区分「别人」和「我」并实时显示在这里。
      </div>`;
    return;
  }

  transcriptList.innerHTML = transcripts
    .map((u) => {
      const label = u.speaker === 'me' ? '我' : '别人';
      const scoreText =
        voiceprintProfile && u.score > 0 ? ` · ${Math.round(u.score * 100)}%` : '';
      return `
        <div class="utt ${u.speaker}" data-id="${u.id}">
          <div class="utt-meta">
            <span class="speaker-tag" data-toggle="${u.id}" title="点击可手动切换 我 / 别人">${label}${scoreText}</span>
            <span>${formatTime(u.ts)}</span>
          </div>
          <div class="utt-text">${escapeHtml(u.text)}</div>
          ${
            !u.pending
              ? `<div class="utt-actions">
                   <button class="mini-btn" data-ask="${u.id}">⚡ 针对这句解答</button>
                 </div>`
              : ''
          }
        </div>`;
    })
    .join('');

  transcriptList.scrollTop = transcriptList.scrollHeight;
}

async function triggerCopilot(specificUttId = null) {
  // If someone is mid-sentence, flush right away
  if (speechActive && speechChunks.length > 0) {
    flushSpeechSegment();
  }

  const manualTopic = quickTopicInput.value.trim();
  const now = Date.now();

  let contextLines = [];
  if (specificUttId) {
    const target = transcripts.find((u) => u.id === specificUttId);
    if (target) {
      contextLines.push(`[${target.speaker === 'me' ? '我' : '别人'}] ${target.text}`);
    }
  } else {
    const recent = transcripts.filter(
      (u) => !u.pending && now - u.ts <= CONTEXT_WINDOW_MS
    );
    const othersRecent = recent.filter((u) => u.speaker === 'other');
    const chosen = othersRecent.length > 0 ? othersRecent.slice(-6) : recent.slice(-6);
    contextLines = chosen.map(
      (u) => `[${u.speaker === 'me' ? '我' : '别人'}] ${u.text}`
    );
  }

  if (contextLines.length === 0 && !manualTopic) {
    showToast('暂时没有捕捉到别人说的话，也可以在输入框直接打关键词', 3000);
    return;
  }

  btnTrigger.disabled = true;
  btnTrigger.classList.add('loading');
  btnTrigger.innerHTML = '<span>⏳ 正在检索并生成提词卡…</span>';

  try {
    const { parsed, sources } = await queryCopilot(
      contextLines.join('\n'),
      manualTopic
    );
    prependCueCard(parsed, sources);
    quickTopicInput.value = '';
  } catch (err) {
    showToast(err.message, 4500);
  } finally {
    btnTrigger.disabled = false;
    btnTrigger.classList.remove('loading');
    btnTrigger.innerHTML = '<span>⚡ 帮我查 / 怎么回</span>';
  }
}

function prependCueCard(cue, sources = []) {
  const empty = copilotBody.querySelector('.empty-hint');
  if (empty) empty.remove();

  const pointsHtml =
    Array.isArray(cue.key_points) && cue.key_points.length > 0
      ? `<div class="cue-section">
           <h4>📌 关键要点</h4>
           <ul>${cue.key_points.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>
         </div>`
      : '';

  const repliesHtml =
    cue.reply_safe || cue.reply_followup
      ? `<div class="cue-section">
           <h4>💬 可直接出口的回应话术</h4>
           ${
             cue.reply_safe
               ? `<div class="reply-box" style="margin-bottom:8px;"><strong>稳妥接话：</strong>${escapeHtml(
                   cue.reply_safe
                 )}</div>`
               : ''
           }
           ${
             cue.reply_followup
               ? `<div class="reply-box"><strong>深入追问：</strong>${escapeHtml(
                   cue.reply_followup
                 )}</div>`
               : ''
           }
         </div>`
      : '';

  const sourcesHtml =
    sources.length > 0
      ? `<div class="cue-sources">
           <span>参考来源：</span>
           ${sources
             .map(
               (s) =>
                 `<a href="${escapeHtml(s.uri)}" target="_blank" rel="noopener">${escapeHtml(
                   s.title
                 )}</a>`
             )
             .join(' · ')}
         </div>`
      : '';

  const card = document.createElement('article');
  card.className = 'cue-card';
  card.innerHTML = `
    <div class="cue-header">
      <div class="cue-topic">💡 ${escapeHtml(cue.topic || '实时解答')}</div>
      <div class="cue-time">${formatTime(Date.now())}</div>
    </div>
    <div class="cue-section">
      <h4>一句话白话解释</h4>
      <p>${escapeHtml(cue.plain_explanation || '')}</p>
    </div>
    ${pointsHtml}
    ${repliesHtml}
    ${sourcesHtml}
  `;

  copilotBody.prepend(card);
  copilotBody.scrollTop = 0;
}

// ============================================================
// Event Listeners
// ============================================================

btnListen.addEventListener('click', async () => {
  if (!isListening) {
    if (settings.asrProvider !== 'openai' && !settings.geminiKey) {
      showToast('请先在设置里填写 Gemini API Key', 3000);
      openSettings();
      return;
    }
    if (settings.asrProvider === 'openai' && !settings.openaiKey) {
      showToast('请先在设置里填写 OpenAI API Key', 3000);
      openSettings();
      return;
    }
    try {
      await ensureMicStream();
      await requestWakeLock();
      isListening = true;
      btnListen.textContent = '⏹ 停止监听';
      btnListen.className = 'btn btn-danger';
      statusDot.className = 'brand-dot listening';
      statusPill.textContent = '监听中…';
      showToast('已开始实时监听，屏幕将保持常亮');
    } catch (err) {
      showToast(err.message, 4500);
    }
  } else {
    flushSpeechSegment();
    isListening = false;
    stopMicStream();
    await releaseWakeLock();
    btnListen.textContent = '▶ 开始监听';
    btnListen.className = 'btn btn-primary';
    statusDot.className = 'brand-dot';
    statusPill.textContent = '已停止监听';
    levelBar.style.width = '0%';
  }
});

btnFlushNow.addEventListener('click', () => {
  if (speechActive) {
    flushSpeechSegment();
  } else {
    showToast('当前没有正在录制的语音片段');
  }
});

btnClearLog.addEventListener('click', () => {
  transcripts = [];
  renderTranscripts();
});

btnClearCards.addEventListener('click', () => {
  copilotBody.innerHTML = `<div class="empty-hint">已清空提词卡，点下方按钮随时生成。</div>`;
});

btnTrigger.addEventListener('click', () => triggerCopilot());

quickTopicInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    triggerCopilot();
  }
});

// Spacebar shortcut (when not typing in an input) for Bluetooth keyboard / clicker
window.addEventListener('keydown', (e) => {
  if (
    e.code === 'Space' &&
    document.activeElement.tagName !== 'INPUT' &&
    document.activeElement.tagName !== 'TEXTAREA' &&
    !enrollModal.classList.contains('open') &&
    !settingsModal.classList.contains('open')
  ) {
    e.preventDefault();
    triggerCopilot();
  }
});

transcriptList.addEventListener('click', (e) => {
  const toggleId = e.target.getAttribute('data-toggle');
  if (toggleId) {
    const item = transcripts.find((u) => u.id === toggleId);
    if (item) {
      item.speaker = item.speaker === 'me' ? 'other' : 'me';
      renderTranscripts();
      showToast(`已手动改为「${item.speaker === 'me' ? '我' : '别人'}」`);
    }
    return;
  }
  const askId = e.target.getAttribute('data-ask');
  if (askId) {
    triggerCopilot(askId);
  }
});

// Enroll Modal
btnEnroll.addEventListener('click', () => {
  updateBadges();
  enrollModal.classList.add('open');
});
btnCloseEnroll.addEventListener('click', () => enrollModal.classList.remove('open'));
btnStartEnroll.addEventListener('click', runVoiceprintEnrollment);
btnClearVP.addEventListener('click', () => {
  voiceprintProfile = null;
  localStorage.removeItem(STORAGE_KEYS.voiceprint);
  enrollProgress.style.width = '0%';
  updateBadges();
  showToast('已清除本地声纹');
});
vpThreshold.addEventListener('input', () => {
  settings.vpThreshold = Number(vpThreshold.value);
  vpThresholdVal.textContent = settings.vpThreshold.toFixed(2);
  saveJSON(STORAGE_KEYS.settings, settings);
});

// Settings Modal
function openSettings() {
  // Migrate legacy 'gemini' value to fast & proven 'gemini-lite'
  if (settings.asrProvider === 'gemini') settings.asrProvider = 'gemini-lite';
  $('asrProvider').value = settings.asrProvider;
  $('asrLanguage').value = settings.asrLanguage || 'auto';
  $('llmProvider').value = settings.llmProvider;
  $('geminiKey').value = settings.geminiKey;
  $('openaiKey').value = settings.openaiKey;
  $('deepseekKey').value = settings.deepseekKey;
  $('meetingContext').value = settings.meetingContext;
  $('vadSilenceMs').value = String(settings.vadSilenceMs);
  settingsModal.classList.add('open');
}

btnSettings.addEventListener('click', openSettings);
btnCloseSettings.addEventListener('click', () => settingsModal.classList.remove('open'));
btnSaveSettings.addEventListener('click', () => {
  settings.asrProvider = $('asrProvider').value;
  settings.asrLanguage = $('asrLanguage').value;
  settings.llmProvider = $('llmProvider').value;
  settings.geminiKey = $('geminiKey').value.trim();
  settings.openaiKey = $('openaiKey').value.trim();
  settings.deepseekKey = $('deepseekKey').value.trim();
  settings.meetingContext = $('meetingContext').value.trim();
  settings.vadSilenceMs = Number($('vadSilenceMs').value) || 1200;
  cachedGeminiEndpointMode = null;
  cachedAsrModelFallback = null;
  saveJSON(STORAGE_KEYS.settings, settings);
  updateBadges();
  settingsModal.classList.remove('open');
  showToast('设置已保存');
});

const btnTestGemini = $('btnTestGemini');
const testResult = $('testResult');
if (btnTestGemini) {
  btnTestGemini.addEventListener('click', async () => {
    settings.geminiKey = $('geminiKey').value.trim();
    saveJSON(STORAGE_KEYS.settings, settings);
    cachedGeminiEndpointMode = null;
    if (!settings.geminiKey) {
      testResult.textContent = '请先粘贴 Gemini API Key';
      return;
    }
    btnTestGemini.disabled = true;
    testResult.textContent = '正在测试连通性…';
    try {
      const t0 = Date.now();
      const data = await callGeminiGenerateContent('gemini-3.5-flash-lite', {
        contents: [{ role: 'user', parts: [{ text: '回复OK' }] }],
        generationConfig: {
          maxOutputTokens: 256,
          thinkingConfig: { thinkingLevel: 'minimal' },
        },
      }, 15000);
      const ms = Date.now() - t0;
      const reply = extractGeminiText(data) || 'OK';
      testResult.textContent = `✅ 连接成功（${ms}ms · ${cachedGeminiEndpointMode === 'vertex' ? 'Vertex AI' : 'AI Studio'}）：${reply.trim()}`;
    } catch (err) {
      testResult.textContent = `❌ ${err.message}`;
    } finally {
      btnTestGemini.disabled = false;
    }
  });
}

// Init
updateBadges();
