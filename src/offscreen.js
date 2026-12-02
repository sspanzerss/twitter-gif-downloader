import { convertVideoToGif } from './converter.mjs';

const queue = [];
const blobUrls = new Map();
const outbox = [];
const JOB_TIMEOUT_MS = 8 * 60 * 1000;
const BLOB_TTL_MS = 10 * 60 * 1000;

let port = null;
let busy = false;
let reconnectTimer = 0;

connect();

function connect() {
  try {
    port = chrome.runtime.connect({ name: 'xgif-offscreen' });
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 400);
    });
    while (outbox.length) {
      const message = outbox.shift();
      try {
        port.postMessage(message);
      } catch {
        outbox.unshift(message);
        break;
      }
    }
  } catch {
    port = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 800);
  }
}

function send(message) {
  if (!port) {
    outbox.push(message);
    if (outbox.length > 20) outbox.shift();
    return false;
  }
  try {
    port.postMessage(message);
    return true;
  } catch {
    outbox.push(message);
    return false;
  }
}

function onMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'start-job' && message.job) {
    try {
      const url = new URL(message.job.url);
      if (url.protocol !== 'https:' || url.hostname !== 'video.twimg.com' || !/\.mp4$/i.test(url.pathname)) {
        send({ type: 'job-error', jobId: message.job.id, message: '不支持的视频地址' });
        return;
      }
    } catch {
      send({ type: 'job-error', jobId: message.job.id, message: '视频地址无效' });
      return;
    }
    queue.push(message.job);
    pump();
    return;
  }

  if (message.type === 'revoke' && typeof message.url === 'string') {
    revoke(message.url);
    return;
  }

  if (message.type === 'ping') {
    send({ type: 'pong', id: message.id });
  }
}

async function pump() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;

  busy = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS);

  try {
    const settings = normalizeSettings(job.settings);
    const result = await convertVideoToGif({
      videoUrl: job.url,
      maxSide: settings.maxSide,
      fps: settings.fps,
      maxDuration: settings.maxDuration,
      maxFrames: settings.maxFrames,
      signal: controller.signal,
      onProgress: (progress) => {
        send({
          type: 'job-progress',
          jobId: job.id,
          stage: progress.stage,
          percent: progress.percent,
          message: progress.message,
          frame: progress.frame,
          frames: progress.frames,
        });
      },
    });

    const blobUrl = URL.createObjectURL(result.blob);
    blobUrls.set(blobUrl, Date.now());
    const delivered = send({
      type: 'job-done',
      jobId: job.id,
      blobUrl,
      size: result.blob.size,
      width: result.width,
      height: result.height,
      frames: result.frames,
      duration: result.duration,
      truncated: result.truncated,
      durationTruncated: result.durationTruncated,
      framesCapped: result.framesCapped,
      colors: result.colors,
    });
    if (!delivered) {
      // Keep the blob for a short while in case the service worker reconnects;
      // the TTL sweep below prevents a leak if it never does.
      setTimeout(() => {
        if (blobUrls.has(blobUrl) && !port) revoke(blobUrl);
      }, 30000);
    }
  } catch (error) {
    const message =
      error?.name === 'AbortError'
        ? '转换超时，请尝试更低画质或更短的时长'
        : String(error?.message || error || '转换失败');
    send({ type: 'job-error', jobId: job.id, message });
  } finally {
    clearTimeout(timeout);
    busy = false;
    setTimeout(pump, 0);
  }
}

function normalizeSettings(input) {
  const quality = input?.quality;
  const presets = {
    light: { maxSide: 360, fps: 12 },
    standard: { maxSide: 480, fps: 15 },
    high: { maxSide: 720, fps: 24 },
  };
  const preset = Object.hasOwn(presets, quality) ? presets[quality] : presets.standard;
  const maxDuration = Math.max(5, Math.min(60, Number(input?.maxDuration) || 30));
  return {
    maxSide: preset.maxSide,
    fps: preset.fps,
    maxDuration,
    maxFrames: 1200,
  };
}

function revoke(url) {
  if (!blobUrls.has(url)) return;
  blobUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {}
}

setInterval(() => {
  const now = Date.now();
  for (const [url, createdAt] of blobUrls) {
    if (now - createdAt > BLOB_TTL_MS) revoke(url);
  }
}, 60000);
