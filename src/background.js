const OFFSCREEN_PATH = 'src/offscreen.html';
const MAX_TAB_MEDIA = 60;
const PERSIST_DELAY_MS = 250;
const GIF_PRESETS = {
  light: { maxSide: 360, fps: 12 },
  standard: { maxSide: 480, fps: 15 },
  high: { maxSide: 720, fps: 24 },
};

const tabMedia = new Map(); // tabId -> Map(mediaId -> media record)
const tabLoads = new Map();
const persistTimers = new Map();
const jobs = new Map();
const downloadJobs = new Map(); // downloadId -> job

let offscreenPort = null;
let portWaiters = [];

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'xgif-offscreen') return;
  offscreenPort = port;
  port.onMessage.addListener((message) => {
    try {
      handleOffscreenMessage(message);
    } catch (error) {
      console.warn('XGIF offscreen message failed', error);
    }
  });
  port.onDisconnect.addListener(() => {
    if (offscreenPort === port) offscreenPort = null;
  });
  const waiters = portWaiters;
  portWaiters = [];
  for (const resolve of waiters) resolve(port);
});

// webRequest is observation-only in MV3.  Every MP4 the X player asks for is
// recorded per tab, which gives us a reliable fallback when X changes its DOM.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const url = details.url;
    if (!/^https:\/\/video\.twimg\.com\//i.test(url)) return;
    if (!/\.mp4(?:$|\?)/i.test(url)) return;
    recordMediaUrl(details.tabId, url).catch(() => {});
  },
  { urls: ['https://video.twimg.com/*'] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  tabLoads.delete(tabId);
  const timer = persistTimers.get(tabId);
  if (timer) clearTimeout(timer);
  persistTimers.delete(tabId);
  chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
});

chrome.downloads.onChanged.addListener((delta) => {
  const job = downloadJobs.get(delta.id);
  if (!job) return;
  if (delta.state?.current === 'complete') {
    downloadJobs.delete(delta.id);
    finishJob(job, { size: delta.fileSize?.current });
    if (job.blobUrl) revokeOffscreenBlob(job.blobUrl);
  } else if (delta.state?.current === 'interrupted') {
    downloadJobs.delete(delta.id);
    const error = delta.error?.current || 'UNKNOWN';
    if (job.blobUrl) revokeOffscreenBlob(job.blobUrl);
    if (error === 'USER_CANCELED') failJob(job, '下载已取消');
    else failJob(job, `浏览器下载失败（${error}）`);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  if (message.type === 'XGIF_GET_TAB_MEDIA') {
    const tabId = sender.tab?.id ?? message.tabId;
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: '无法确定标签页' });
      return undefined;
    }
    getTabItems(tabId)
      .then((items) => sendResponse({ ok: true, items }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === 'XGIF_START') {
    handleStart(message, sender)
      .then(sendResponse)
      .catch((error) => {
        console.warn('XGIF start failed', error);
        sendResponse({ ok: false, error: String(error?.message || error) });
      });
    return true;
  }

  return undefined;
});

async function handleStart(message, sender) {
  const kind = message.kind;
  if (kind !== 'gif' && kind !== 'mp4') return { ok: false, error: '未知的下载类型' };

  let parsed;
  try {
    parsed = new URL(message.url);
  } catch {
    return { ok: false, error: '视频地址无效' };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'video.twimg.com') {
    return { ok: false, error: '只支持 video.twimg.com 的视频地址' };
  }
  if (!/\.mp4$/i.test(parsed.pathname)) {
    return { ok: false, error: '这个视频没有可用的 MP4 直链' };
  }

  const meta = normalizeMeta(message.meta || {});
  const mediaId = meta.mediaId || parseMediaId(message.url) || `${Date.now()}`;
  const tabId = sender.tab?.id ?? message.tabId;
  const key = `${tabId ?? 'popup'}:${mediaId}:${kind}`;
  for (const existing of jobs.values()) {
    if (!existing.finished && existing.key === key) {
      return { ok: false, error: kind === 'gif' ? '这个动图正在转换中' : '这个视频正在下载中' };
    }
  }

  const settings = normalizeSettings(message.settings);
  const job = {
    id: `xgif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    key,
    kind,
    tabId: Number.isInteger(tabId) ? tabId : null,
    mediaId,
    meta,
    settings,
    url: message.url,
    filename: makeFilename(meta, mediaId, kind === 'gif' ? 'gif' : 'mp4'),
    blobUrl: null,
    downloadId: null,
    finished: false,
  };
  jobs.set(job.id, job);
  sendEvent(job, { type: 'progress', stage: 'queue', percent: 0, message: '准备中…' });

  if (kind === 'mp4') {
    try {
      const downloadId = await chrome.downloads.download({
        url: job.url,
        filename: job.filename,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      job.downloadId = downloadId;
      downloadJobs.set(downloadId, job);
      sendEvent(job, { type: 'progress', stage: 'download', percent: 100, message: '正在保存 MP4…' });
      return { ok: true, jobId: job.id, filename: job.filename };
    } catch (error) {
      jobs.delete(job.id);
      job.finished = true;
      sendEvent(job, { type: 'error', message: `无法开始下载：${error?.message || error}` });
      return { ok: false, error: `无法开始下载：${error?.message || error}` };
    }
  }

  let port;
  try {
    port = await ensureOffscreenPort();
  } catch (error) {
    jobs.delete(job.id);
    job.finished = true;
    const detail = String(error?.message || error);
    sendEvent(job, { type: 'error', message: `无法启动转换器：${detail}` });
    return { ok: false, error: `无法启动转换器：${detail}` };
  }

  port.postMessage({
    type: 'start-job',
    job: {
      id: job.id,
      url: job.url,
      filename: job.filename,
      settings: job.settings,
    },
  });
  return { ok: true, jobId: job.id, filename: job.filename };
}

async function ensureOffscreenPort() {
  if (offscreenPort) return offscreenPort;

  let waiter;
  let waiterTimer;
  const portPromise = new Promise((resolve, reject) => {
    waiterTimer = setTimeout(() => {
      const index = portWaiters.indexOf(waiter);
      if (index >= 0) portWaiters.splice(index, 1);
      reject(new Error('转换器连接超时'));
    }, 10000);
    waiter = (port) => {
      clearTimeout(waiterTimer);
      resolve(port);
    };
    portWaiters.push(waiter);
  });

  let exists = false;
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    exists = contexts.length > 0;
  } catch {}

  if (offscreenPort) {
    clearTimeout(waiterTimer);
    const index = portWaiters.indexOf(waiter);
    if (index >= 0) portWaiters.splice(index, 1);
    return offscreenPort;
  }

  if (!exists) {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Convert X/Twitter animations to GIF locally and create download blobs.',
      });
    } catch (error) {
      const detail = String(error?.message || error);
      if (!/single offscreen|only a single/i.test(detail)) throw error;
    }
  }

  return offscreenPort || portPromise;
}

function handleOffscreenMessage(message) {
  if (!message || typeof message !== 'object') return;
  const job = jobs.get(message.jobId);
  if (!job) return;

  if (message.type === 'job-progress') {
    sendEvent(job, {
      type: 'progress',
      stage: message.stage || 'encode',
      percent: Math.max(0, Math.min(100, Number(message.percent) || 0)),
      message: String(message.message || '正在转换…'),
      frame: message.frame,
      frames: message.frames,
    });
    return;
  }

  if (message.type === 'job-error') {
    failJob(job, String(message.message || '转换失败'));
    return;
  }

  if (message.type === 'job-done') {
    if (!message.blobUrl) {
      failJob(job, '转换结果为空');
      return;
    }
    job.blobUrl = message.blobUrl;
    job.conversion = {
      width: message.width,
      height: message.height,
      frames: message.frames,
      duration: message.duration,
      truncated: Boolean(message.truncated),
      durationTruncated: Boolean(message.durationTruncated),
      framesCapped: Boolean(message.framesCapped),
      colors: message.colors,
    };
    startBlobDownload(job, message.blobUrl, message.size).catch((error) => {
      revokeOffscreenBlob(message.blobUrl);
      failJob(job, `无法保存 GIF：${error?.message || error}`);
    });
  }
}

async function startBlobDownload(job, blobUrl, size) {
  sendEvent(job, { type: 'progress', stage: 'download', percent: 99, message: '正在保存 GIF…' });
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: job.filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
  } catch (error) {
    throw new Error(error?.message || String(error));
  }
  job.downloadId = downloadId;
  job.blobSize = size;
  downloadJobs.set(downloadId, job);
  return downloadId;
}

function revokeOffscreenBlob(url) {
  if (!offscreenPort) return;
  try {
    offscreenPort.postMessage({ type: 'revoke', url });
  } catch {}
}

function finishJob(job, extra = {}) {
  if (job.finished) return;
  job.finished = true;
  jobs.delete(job.id);
  sendEvent(job, {
    type: 'done',
    size: job.blobSize ?? extra.size,
    filename: job.filename,
    conversion: job.conversion,
    truncated: Boolean(job.conversion?.truncated),
  });
}

function failJob(job, message) {
  if (job.finished) return;
  job.finished = true;
  jobs.delete(job.id);
  if (job.downloadId) downloadJobs.delete(job.downloadId);
  if (job.blobUrl) revokeOffscreenBlob(job.blobUrl);
  sendEvent(job, { type: 'error', message: String(message || '操作失败') });
}

function sendEvent(job, event) {
  job.eventSeq = (job.eventSeq || 0) + 1;
  const payload = {
    ...event,
    eventId: `${job.id}:${job.eventSeq}`,
    jobId: job.id,
    mediaId: job.mediaId,
    kind: job.kind,
    tabId: job.tabId,
  };
  try {
    chrome.runtime.sendMessage({ type: 'XGIF_EVENT', event: payload }).catch(() => {});
  } catch {}
  if (job.tabId !== null) {
    try {
      chrome.tabs.sendMessage(job.tabId, { type: 'XGIF_EVENT', event: payload }).catch(() => {});
    } catch {}
  }
}

function normalizeSettings(input) {
  const requested = input?.quality;
  const quality = Object.hasOwn(GIF_PRESETS, requested) ? requested : 'standard';
  const preset = GIF_PRESETS[quality];
  let maxDuration = Number(input?.maxDuration);
  if (!Number.isFinite(maxDuration)) maxDuration = 30;
  maxDuration = Math.max(5, Math.min(60, maxDuration));
  return {
    quality,
    maxSide: preset.maxSide,
    fps: preset.fps,
    maxDuration,
    maxFrames: 1200,
  };
}

function normalizeMeta(input) {
  const clean = (value, max) =>
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  return {
    handle: clean(input.handle, 30).replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 15),
    tweetId: clean(input.tweetId, 30).replace(/\D/g, '').slice(0, 25),
    mediaId: clean(input.mediaId, 30).replace(/\D/g, '').slice(0, 25),
    text: clean(input.text, 160),
    poster: typeof input.poster === 'string' && /^https:\/\/pbs\.twimg\.com\//.test(input.poster)
      ? input.poster
      : '',
  };
}

function makeFilename(meta, mediaId, extension) {
  const handle = meta.handle ? `@${meta.handle}` : '';
  const parts = [extension === 'gif' ? 'Twitter-GIF' : 'Twitter-MP4'];
  if (handle) parts.push(handle);
  if (meta.tweetId) parts.push(meta.tweetId);
  if (mediaId) parts.push(mediaId);
  let base = parts.join('_');
  base = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
  if (!base) base = `Twitter-GIF_${Date.now()}`;
  return `${base}.${extension}`;
}

function parseMediaId(url) {
  if (typeof url !== 'string') return '';
  const match = url.match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/i);
  return match ? match[1] : '';
}

function parseVariant(url) {
  const dims = url.match(/\/(\d{2,5})x(\d{2,5})\//);
  const width = dims ? Number(dims[1]) : 0;
  const height = dims ? Number(dims[2]) : 0;
  return {
    url,
    width,
    height,
    area: width * height,
    codec: /\/avc1\//i.test(url) ? 'h264' : 'other',
  };
}

function storageKey(tabId) {
  return `xgif-tab-${tabId}`;
}

async function ensureTab(tabId) {
  if (tabMedia.has(tabId)) return tabMedia.get(tabId);
  if (tabLoads.has(tabId)) return tabLoads.get(tabId);

  const load = (async () => {
    const map = new Map();
    try {
      const key = storageKey(tabId);
      const stored = await chrome.storage.session.get(key);
      const rows = Array.isArray(stored?.[key]) ? stored[key] : [];
      for (const row of rows) {
        if (!row) continue;
        const mediaId = String(row.mediaId || '');
        if (!mediaId) continue;
        const urls = Array.isArray(row.urls)
          ? row.urls
              .map((item) => (typeof item === 'string' ? parseVariant(item) : item))
              .filter((item) => item && typeof item.url === 'string' && /^https:\/\/video\.twimg\.com\//.test(item.url))
          : [];
        if (urls.length) map.set(mediaId, { mediaId, urls, updatedAt: row.updatedAt || 0 });
      }
    } catch {}
    tabMedia.set(tabId, map);
    return map;
  })().finally(() => tabLoads.delete(tabId));

  tabLoads.set(tabId, load);
  return load;
}

async function recordMediaUrl(tabId, url) {
  const mediaId = parseMediaId(url);
  if (!mediaId) return;
  const map = await ensureTab(tabId);
  let record = map.get(mediaId);
  if (!record) {
    record = { mediaId, urls: [], updatedAt: 0 };
    map.set(mediaId, record);
  }
  if (!record.urls.some((item) => item.url === url)) {
    record.urls.push(parseVariant(url));
    record.updatedAt = Date.now();
    if (map.size > MAX_TAB_MEDIA) {
      let oldest = null;
      for (const [id, item] of map) {
        if (!oldest || item.updatedAt < oldest.updatedAt) oldest = { id, updatedAt: item.updatedAt };
      }
      if (oldest) map.delete(oldest.id);
    }
    schedulePersist(tabId);
  }
}

function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) clearTimeout(persistTimers.get(tabId));
  persistTimers.set(
    tabId,
    setTimeout(() => {
      persistTimers.delete(tabId);
      persistTab(tabId).catch(() => {});
    }, PERSIST_DELAY_MS),
  );
}

async function persistTab(tabId) {
  const map = tabMedia.get(tabId);
  if (!map) return;
  const rows = [...map.values()].map((record) => ({
    mediaId: record.mediaId,
    updatedAt: record.updatedAt,
    urls: record.urls.slice(-12),
  }));
  await chrome.storage.session.set({ [storageKey(tabId)]: rows });
}

async function getTabItems(tabId) {
  const map = await ensureTab(tabId);
  return [...map.values()].map((record) => ({
    mediaId: record.mediaId,
    updatedAt: record.updatedAt,
    variants: record.urls.slice().sort((a, b) => b.area - a.area),
  }));
}
