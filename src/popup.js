const DEFAULT_SETTINGS = { quality: 'standard', maxDuration: 30 };
const PRESETS = {
  light: { maxSide: 360, fps: 12 },
  standard: { maxSide: 480, fps: 15 },
  high: { maxSide: 720, fps: 24 },
};

const els = {
  list: document.getElementById('list'),
  state: document.getElementById('state'),
  status: document.getElementById('status'),
  quality: document.getElementById('quality'),
  maxDuration: document.getElementById('maxDuration'),
};

let currentTab = null;
let items = [];
const jobCards = new Map();
const seenEventIds = new Set();
let statusTimer = 0;

init();

async function init() {
  bindSettings();
  await loadSettings();

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {}
  currentTab = tabs[0] || null;

  if (!currentTab || !isXUrl(currentTab.url)) {
    renderState({
      title: '请先打开 x.com',
      detail: '这个扩展只读取 X / Twitter 页面上的动图。打开一条推文后再点扩展图标。',
    });
    return;
  }

  renderState({ title: '正在读取当前页…', detail: '通常会在一秒内完成。', loading: true });
  try {
    const response = await requestItems(currentTab.id);
    if (!response?.ok) throw new Error(response?.error || '页面没有响应');
    items = Array.isArray(response.items) ? response.items : [];
    renderList();
  } catch (error) {
    renderState({
      title: '读取页面失败',
      detail: '请刷新 x.com 后再试。如果刚刚安装扩展，也需要刷新已打开的页面。',
      error: true,
    });
    setStatus(String(error?.message || error || ''), 'error');
  }
}

function bindSettings() {
  els.quality.addEventListener('change', saveSettings);
  els.maxDuration.addEventListener('change', saveSettings);
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'XGIF_EVENT') handleJobEvent(message.event);
  });
}

async function loadSettings() {
  try {
    const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS);
    els.quality.value = Object.hasOwn(PRESETS, settings.quality) ? settings.quality : 'standard';
    els.maxDuration.value = String([15, 30, 60].includes(Number(settings.maxDuration)) ? Number(settings.maxDuration) : 30);
  } catch {}
}

async function saveSettings() {
  const quality = Object.hasOwn(PRESETS, els.quality.value) ? els.quality.value : 'standard';
  const maxDuration = Math.max(5, Math.min(60, Number(els.maxDuration.value) || 30));
  try {
    await chrome.storage.sync.set({ quality, maxDuration });
  } catch {}
}

async function requestItems(tabId) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTimeout(
        chrome.tabs.sendMessage(tabId, { type: 'XGIF_GET_MEDIA' }),
        5000,
      );
    } catch (error) {
      lastError = error;
      await delay(450);
    }
  }
  throw lastError || new Error('内容脚本未响应');
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('页面读取超时')), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isXUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname;
    return (
      host === 'x.com' ||
      host === 'twitter.com' ||
      host === 'mobile.twitter.com' ||
      host.endsWith('.x.com') ||
      host.endsWith('.twitter.com')
    );
  } catch {
    return false;
  }
}

function renderState({ title, detail, loading = false, error = false }) {
  els.list.replaceChildren();
  els.state.hidden = false;
  els.state.className = `state${loading ? ' loading' : ''}${error ? ' error' : ''}`;
  els.state.replaceChildren();

  if (loading) {
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    els.state.append(spinner);
  }
  const strong = document.createElement('strong');
  strong.textContent = title;
  const p = document.createElement('span');
  p.textContent = detail;
  els.state.append(strong, p);
}

function renderList() {
  els.list.replaceChildren();
  if (!items.length) {
    renderState({
      title: '当前页还没发现动图',
      detail: '打开一条含 GIF / 视频的推文，或先在页面上播放一下视频，再打开这里。',
    });
    return;
  }

  els.state.hidden = true;
  for (const item of items) {
    els.list.append(createCard(item));
  }
}

function createCard(item) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.mediaId = item.mediaId || '';

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (item.poster) {
    const img = document.createElement('img');
    img.src = item.poster;
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove(), { once: true });
    thumb.append(img);
  }
  const badge = document.createElement('span');
  badge.className = 'thumb-badge';
  badge.textContent = 'GIF';
  thumb.append(badge);

  const main = document.createElement('div');
  main.className = 'card-main';

  const head = document.createElement('div');
  head.className = 'card-head';
  const handle = document.createElement('span');
  handle.className = 'handle';
  handle.textContent = item.handle ? `@${item.handle}` : 'X 动图';
  const dims = document.createElement('span');
  dims.className = 'dims';
  dims.textContent = metaLine(item);
  head.append(handle, dims);

  const snippet = document.createElement('p');
  snippet.className = 'snippet';
  snippet.textContent = (item.text || '来自这条推文').replace(/\s+/g, ' ').slice(0, 120);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const gifButton = document.createElement('button');
  gifButton.type = 'button';
  gifButton.className = 'action primary';
  gifButton.textContent = 'GIF';
  gifButton.title = '转换为真正的 GIF 动图';
  const mp4Button = document.createElement('button');
  mp4Button.type = 'button';
  mp4Button.className = 'action';
  mp4Button.textContent = 'MP4';
  mp4Button.title = '下载最高画质的 MP4';
  const status = document.createElement('span');
  status.className = 'card-status';

  const hasSource = Array.isArray(item.variants) && item.variants.length > 0;
  gifButton.disabled = !hasSource;
  mp4Button.disabled = !hasSource;
  if (!hasSource) status.textContent = '先在页面上播放一下';

  gifButton.addEventListener('click', () => startJob(item, 'gif', card, gifButton, mp4Button, status));
  mp4Button.addEventListener('click', () => startJob(item, 'mp4', card, gifButton, mp4Button, status));

  actions.append(gifButton, mp4Button, status);
  main.append(head, snippet, actions);
  card.append(thumb, main);
  card.__xgif = { item, gifButton, mp4Button, status };
  return card;
}

function metaLine(item) {
  const dims =
    item.width && item.height
      ? `${item.width}×${item.height}`
      : item.variants?.[0]?.width && item.variants[0].height
        ? `${item.variants[0].width}×${item.variants[0].height}`
        : '';
  const duration = item.duration > 0 ? formatDuration(item.duration) : '';
  return [dims, duration].filter(Boolean).join(' · ');
}

async function startJob(item, kind, card, gifButton, mp4Button, status) {
  const settings = {
    quality: Object.hasOwn(PRESETS, els.quality.value) ? els.quality.value : 'standard',
    maxDuration: Math.max(5, Math.min(60, Number(els.maxDuration.value) || 30)),
  };
  const source = kind === 'gif' ? pickGifSource(item.variants, settings) : pickMp4Source(item.variants);
  if (!source) {
    setStatus('没有找到可下载的 MP4 地址，先在页面上播放一下这个动图。', 'error');
    return;
  }

  setCardBusy(card, gifButton, mp4Button, status, kind, '准备中…');
  setStatus(kind === 'gif' ? '正在准备本地转换…' : '正在开始下载…', '');

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'XGIF_START',
      kind,
      url: source.url,
      mediaId: item.mediaId || '',
      tabId: currentTab?.id,
      meta: {
        mediaId: item.mediaId || '',
        tweetId: item.tweetId || '',
        handle: item.handle || '',
        text: item.text || '',
        poster: item.poster || '',
      },
      settings,
    });
    if (!response?.ok) throw new Error(response?.error || '无法启动下载');
    jobCards.set(response.jobId, { card, gifButton, mp4Button, status, kind, item });
  } catch (error) {
    setCardIdle(card, gifButton, mp4Button, status, item);
    setStatus(String(error?.message || error || '操作失败'), 'error');
  }
}

function handleJobEvent(event) {
  if (!event) return;
  if (event.eventId) {
    if (seenEventIds.has(event.eventId)) return;
    seenEventIds.add(event.eventId);
    if (seenEventIds.size > 400) {
      seenEventIds.delete(seenEventIds.values().next().value);
    }
  }
  const entry = jobCards.get(event.jobId);
  if (!entry) return;

  if (event.type === 'progress') {
    entry.card.classList.add('is-busy');
    entry.card.classList.remove('is-done');
    const percent = Number(event.percent) || 0;
    entry.status.textContent = event.message || `处理中 ${percent}%`;
    if (entry.kind === 'gif') entry.gifButton.textContent = percent > 0 ? `${percent}%` : '准备中';
    else entry.mp4Button.textContent = '保存中';
    setStatus(event.message || '处理中…', '');
    return;
  }

  if (event.type === 'done') {
    jobCards.delete(event.jobId);
    entry.card.classList.remove('is-busy');
    entry.card.classList.add('is-done');
    entry.status.textContent = '已保存';
    entry.gifButton.textContent = 'GIF';
    entry.mp4Button.textContent = 'MP4';
    entry.gifButton.disabled = false;
    entry.mp4Button.disabled = false;
    const size = formatBytes(event.size);
    setStatus(`${event.kind === 'gif' ? 'GIF' : 'MP4'} 已保存${size ? ` · ${size}` : ''}`, 'success');
    setTimeout(() => {
      entry.card.classList.remove('is-done');
      entry.status.textContent = '';
      setCardIdle(entry.card, entry.gifButton, entry.mp4Button, entry.status, entry.item);
    }, 2200);
    return;
  }

  if (event.type === 'error') {
    jobCards.delete(event.jobId);
    setCardIdle(entry.card, entry.gifButton, entry.mp4Button, entry.status, entry.item);
    setStatus(event.message || '下载失败', 'error');
  }
}

function setCardBusy(card, gifButton, mp4Button, status, kind, label) {
  card.classList.remove('is-done');
  card.classList.add('is-busy');
  gifButton.disabled = true;
  mp4Button.disabled = true;
  if (kind === 'gif') gifButton.textContent = label;
  else mp4Button.textContent = label;
  status.textContent = label;
}

function setCardIdle(card, gifButton, mp4Button, status, item) {
  card.classList.remove('is-busy');
  const hasSource = Array.isArray(item.variants) && item.variants.length > 0;
  gifButton.disabled = !hasSource;
  mp4Button.disabled = !hasSource;
  gifButton.textContent = 'GIF';
  mp4Button.textContent = 'MP4';
  status.textContent = hasSource ? '' : '先在页面上播放一下';
}

function pickGifSource(variants, settings) {
  if (!Array.isArray(variants) || !variants.length) return null;
  const preset = PRESETS[settings?.quality] || PRESETS.standard;
  const h264 = variants.filter((item) => item.codec === 'h264');
  const pool = h264.length ? h264 : variants;
  const withDims = pool.filter((item) => item.width && item.height);
  if (!withDims.length) return pool.slice().sort((a, b) => b.bitrate - a.bitrate)[0] || null;
  const enough = withDims
    .filter((item) => Math.max(item.width, item.height) >= preset.maxSide * 1.05)
    .sort((a, b) => a.width * a.height - b.width * b.height || a.bitrate - b.bitrate);
  if (enough.length) return enough[0];
  return withDims.sort((a, b) => b.width * b.height - a.width * a.height || b.bitrate - a.bitrate)[0];
}

function pickMp4Source(variants) {
  if (!Array.isArray(variants) || !variants.length) return null;
  const h264 = variants.filter((item) => item.codec === 'h264');
  const pool = h264.length ? h264 : variants;
  return pool
    .slice()
    .sort(
      (a, b) =>
        b.width * b.height - a.width * a.height ||
        b.bitrate - a.bitrate ||
        b.url.length - a.url.length,
    )[0];
}

function setStatus(text, type) {
  clearTimeout(statusTimer);
  els.status.hidden = !text;
  els.status.className = `status${type ? ` ${type}` : ''}`;
  els.status.textContent = text || '';
  if (type === 'success') {
    statusTimer = setTimeout(() => {
      els.status.hidden = true;
    }, 4500);
  }
}

function formatBytes(value) {
  const size = Number(value) || 0;
  if (!size) return '';
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(value) {
  const seconds = Math.max(0, Math.round(Number(value) || 0));
  if (!seconds) return '';
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
