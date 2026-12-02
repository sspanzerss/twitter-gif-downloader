import { GifEncoder, buildGlobalPalette, GIF_PRESETS } from './gif-encoder.mjs';

const MAX_SOURCE_BYTES = 300 * 1024 * 1024;
const SEEK_TIMEOUT_MS = 12000;
const MEDIA_TIMEOUT_MS = 20000;

export { GIF_PRESETS };

export async function convertVideoToGif({
  videoUrl,
  maxSide = 480,
  fps = 15,
  maxDuration = 30,
  maxFrames = 1200,
  signal,
  onProgress = () => {},
}) {
  throwIfAborted(signal);

  onProgress({ stage: 'fetch', percent: 2, message: '正在下载源视频…' });
  const blob = await fetchVideo(videoUrl, signal, (fraction) => {
    onProgress({
      stage: 'fetch',
      percent: 2 + Math.round(fraction * 9),
      message: fraction < 1 ? `正在下载源视频 ${Math.round(fraction * 100)}%` : '正在准备解码…',
    });
  });

  onProgress({ stage: 'decode', percent: 12, message: '正在读取视频信息…' });
  const objectUrl = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  try {
    await loadMetadata(video, objectUrl, signal);
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    const duration = video.duration;
    if (!sourceWidth || !sourceHeight) throw new Error('无法读取视频尺寸');
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法读取视频时长');

    const playDuration = Math.min(duration, Math.max(1, maxDuration));
    const desiredFrames = Math.max(1, Math.ceil(playDuration * Math.max(1, Math.min(60, fps))));
    const frameCount = Math.min(desiredFrames, Math.max(1, Math.floor(maxFrames)));
    const framesCapped = desiredFrames > frameCount;
    const durationTruncated = duration > playDuration + 0.05;

    const scale = Math.min(1, Math.max(32, maxSide) / Math.max(sourceWidth, sourceHeight));
    let width = Math.max(2, Math.round(sourceWidth * scale));
    let height = Math.max(2, Math.round(sourceHeight * scale));
    if (width % 2) width++;
    if (height % 2) height++;
    width = Math.min(65535, width);
    height = Math.min(65535, height);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    if (!ctx) throw new Error('浏览器无法创建画布');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    onProgress({ stage: 'palette', percent: 14, message: '正在分析配色…' });
    const sampleCount = Math.min(12, Math.max(3, Math.ceil(playDuration)));
    const samples = [];
    for (let i = 0; i < sampleCount; i++) {
      throwIfAborted(signal);
      const t = Math.min(duration - 0.001, ((i + 0.5) * playDuration) / sampleCount);
      await seekVideo(video, t, signal);
      ctx.drawImage(video, 0, 0, width, height);
      samples.push(ctx.getImageData(0, 0, width, height).data);
    }

    const palette = buildGlobalPalette(samples);
    const encoder = new GifEncoder(width, height, { loop: 0, palette });
    const totalCentiseconds = playDuration * 100;
    let previousTarget = 0;

    for (let i = 0; i < frameCount; i++) {
      throwIfAborted(signal);
      const t = Math.min(duration - 0.001, ((i + 0.5) * playDuration) / frameCount);
      await seekVideo(video, t, signal);
      ctx.drawImage(video, 0, 0, width, height);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      const target = Math.round(((i + 1) * totalCentiseconds) / frameCount);
      const delay = Math.max(2, target - previousTarget);
      previousTarget = target;
      encoder.addFrame(rgba, delay);

      onProgress({
        stage: 'encode',
        percent: 16 + Math.round(((i + 1) / frameCount) * 80),
        message: `正在转换 ${i + 1}/${frameCount} 帧`,
        frame: i + 1,
        frames: frameCount,
      });
    }

    const bytes = encoder.finish();
    const gifBlob = new Blob([bytes], { type: 'image/gif' });
    onProgress({ stage: 'done', percent: 100, message: 'GIF 已生成' });

    return {
      blob: gifBlob,
      width,
      height,
      frames: frameCount,
      duration: playDuration,
      sourceDuration: duration,
      truncated: durationTruncated || framesCapped,
      durationTruncated,
      framesCapped,
      colors: palette.colorCount,
    };
  } finally {
    try {
      video.pause();
    } catch {}
    video.removeAttribute('src');
    try {
      video.load();
    } catch {}
    URL.revokeObjectURL(objectUrl);
  }
}

async function fetchVideo(url, signal, onProgress) {
  const response = await fetch(url, {
    credentials: 'omit',
    cache: 'force-cache',
    signal,
  });
  if (!response.ok) {
    throw new Error(`源视频请求失败（HTTP ${response.status}）`);
  }

  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_SOURCE_BYTES) {
    throw new Error('源视频超过 300MB，无法在浏览器内转换');
  }

  if (!response.body || !response.body.getReader) {
    const blob = await response.blob();
    if (blob.size > MAX_SOURCE_BYTES) throw new Error('源视频超过 300MB，无法在浏览器内转换');
    onProgress(1);
    return blob;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > MAX_SOURCE_BYTES) {
        throw new Error('源视频超过 300MB，无法在浏览器内转换');
      }
      chunks.push(value);
      onProgress(length > 0 ? Math.min(1, received / length) : 0);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  onProgress(1);
  return new Blob(chunks, { type: response.headers.get('content-type') || 'video/mp4' });
}

function loadMetadata(video, src, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onReady = () => {
      if (!video.videoWidth || !video.videoHeight) return;
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      const detail = video.error?.message ? `：${video.error.message}` : '';
      reject(new Error(`浏览器无法解码这个视频${detail}`));
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('读取视频信息超时'));
    }, MEDIA_TIMEOUT_MS);
    video.src = src;
    video.load();
  });
}

function seekVideo(video, time, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (Math.abs(video.currentTime - time) < 0.0005) {
      setTimeout(resolve, 0);
      return;
    }

    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('视频帧解码失败'));
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('定位视频帧超时'));
    }, SEEK_TIMEOUT_MS);

    try {
      video.currentTime = time;
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function abortError() {
  const error = new Error('转换已取消');
  error.name = 'AbortError';
  return error;
}
