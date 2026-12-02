(() => {
  if (window.__xgifContent) return;
  Object.defineProperty(window, '__xgifContent', { value: true, configurable: false });

  const DEFAULT_SETTINGS = { quality: 'standard', maxDuration: 30 };
  const PRESETS = {
    light: { maxSide: 360, fps: 12 },
    standard: { maxSide: 480, fps: 15 },
    high: { maxSide: 720, fps: 24 },
  };
  const registry = new Map();
  const states = new Set();
  const hostStates = new WeakMap();
  const pendingResolves = new Map();
  const seenEventIds = new Set();
  let requestSeq = 0;
  let toastEl = null;
  let toastTimer = null;

  window.addEventListener('message', onPageMessage);
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;
    if (message.type === 'XGIF_GET_MEDIA') {
      buildMediaList()
        .then((items) => sendResponse({ ok: true, items }))
        .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
      return true;
    }
    if (message.type === 'XGIF_EVENT') {
      handleJobEvent(message.event);
    }
    return undefined;
  });

  const debouncedScan = debounce(scan, 250);
  const observer = new MutationObserver(debouncedScan);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'poster'],
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) debouncedScan();
  });

  scan();

  function debounce(fn, delay) {
    let timer = 0;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, delay);
    };
  }

  function scan() {
    const videos = document.querySelectorAll(
      '[data-testid="videoPlayer"] video, [data-testid="videoComponent"] video, article video',
    );
    for (const video of videos) {
      try {
        attachToVideo(video);
      } catch (error) {
        console.warn('XGIF scan failed', error);
      }
    }
    for (const state of states) {
      if (!state.host.isConnected) states.delete(state);
    }
  }

  function attachToVideo(video) {
    if (!(video instanceof HTMLVideoElement)) return;
    const host =
      video.closest('[data-testid="videoPlayer"]') ||
      video.closest('[data-testid="videoComponent"]') ||
      video.parentElement;
    if (!host) return;

    const info = readVideoInfo(video, host);
    let state = hostStates.get(host);

    if (info.mediaId) mergeDirectSource(info);

    if (state && state.overlay && host.contains(state.overlay)) {
      state.video = video;
      state.poster = info.poster || state.poster;
      state.tweetId = info.tweetId || state.tweetId;
      state.handle = info.handle || state.handle;
      state.text = info.text || state.text;
      state.mediaId = info.mediaId || state.mediaId;
      state.duration = info.duration || state.duration;
      if (!state.busy) refreshOverlay(state);
      return;
    }

    if (state) states.delete(state);
    state = {
      key: info.mediaId || `${info.tweetId || 'video'}-${states.size}`,
      mediaId: info.mediaId,
      poster: info.poster,
      tweetId: info.tweetId,
      handle: info.handle,
      text: info.text,
      duration: info.duration,
      width: info.width,
      height: info.height,
      video,
      host,
      overlay: null,
      gifBtn: null,
      mp4Btn: null,
      busy: false,
      resolving: false,
      kind: null,
      percent: 0,
      jobId: null,
      doneTimer: 0,
    };

    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.classList.add('xgif-host');

    const overlay = document.createElement('div');
    overlay.className = 'xgif-overlay';
    overlay.setAttribute('data-xgif', 'overlay');

    const gifBtn = document.createElement('button');
    gifBtn.type = 'button';
    gifBtn.className = 'xgif-button xgif-button-gif';
    gifBtn.textContent = 'GIF';
    gifBtn.title = '下载为真正的 GIF 动图';
    gifBtn.setAttribute('aria-label', '下载为 GIF');

    const mp4Btn = document.createElement('button');
    mp4Btn.type = 'button';
    mp4Btn.className = 'xgif-button xgif-button-mp4';
    mp4Btn.textContent = 'MP4';
    mp4Btn.title = '下载原始 MP4 视频';
    mp4Btn.setAttribute('aria-label', '下载 MP4');

    for (const node of [overlay, gifBtn, mp4Btn]) {
      node.addEventListener('pointerdown', (event) => event.stopPropagation());
    }
    gifBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      startDownload(state, 'gif');
    });
    mp4Btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      startDownload(state, 'mp4');
    });

    overlay.append(gifBtn, mp4Btn);
    host.append(overlay);

    state.overlay = overlay;
    state.gifBtn = gifBtn;
    state.mp4Btn = mp4Btn;
    hostStates.set(host, state);
    states.add(state);
    refreshOverlay(state);
  }

  function readVideoInfo(video, host) {
    const article = host.closest('article[data-testid="tweet"]') || host.closest('article');
    const statusLink = article?.querySelector('a[href*="/status/"] time')?.closest('a');
    const statusHref = statusLink?.getAttribute('href') || location.pathname;
    const statusMatch = statusHref.match(/\/status\/(\d+)/);
    const tweetId = statusMatch ? statusMatch[1] : '';

    let handle = '';
    const nameBlock = article?.querySelector('[data-testid="User-Name"]');
    if (nameBlock) {
      for (const link of nameBlock.querySelectorAll('a[href]')) {
        let path = '';
        try {
          path = new URL(link.href, location.origin).pathname;
        } catch {
          continue;
        }
        if (!/^\/[A-Za-z0-9_]{1,15}$/.test(path)) continue;
        const label = (link.innerText || '').trim();
        if (label.startsWith('@') || !handle) handle = path.slice(1);
        if (label.startsWith('@')) break;
      }
    }

    let text = '';
    const textNode = article?.querySelector('[data-testid="tweetText"]');
    if (textNode) text = (textNode.innerText || '').trim().slice(0, 300);

    const posterImage = article?.querySelector(
      'img[src*="/amplify_video_thumb/"], img[src*="/ext_tw_video_thumb/"], img[src*="/tweet_video_thumb/"]',
    );
    const poster = video.poster || posterImage?.currentSrc || posterImage?.src || '';

    const src = video.currentSrc || video.src || '';
    const mediaId = parseMediaId(poster) || parseMediaId(src);
    return {
      video,
      tweetId,
      handle,
      text,
      poster,
      mediaId,
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
    };
  }

  function mergeDirectSource(info) {
    if (!info.mediaId) return;
    const src = info.video?.currentSrc || info.video?.src || '';
    if (!/^https:\/\/video\.twimg\.com\//i.test(src) || !/\.mp4(?:$|\?)/i.test(src)) return;
    mergeMediaToRegistry({
      mediaId: info.mediaId,
      poster: info.poster,
      tweetId: info.tweetId,
      handle: info.handle,
      text: info.text,
      variants: [{ url: src, width: info.width, height: info.height }],
    });
  }

  function onPageMessage(event) {
    if (event.source !== window || !event.data || event.data.source !== 'xgif-page') return;
    const { type, payload } = event.data;
    if (type === 'update' && payload?.media) {
      mergeMediaToRegistry(payload.media);
      return;
    }
    if (type === 'resolve-result' && payload) {
      const pending = pendingResolves.get(payload.requestId);
      if (!pending) return;
      pendingResolves.delete(payload.requestId);
      clearTimeout(pending.timer);
      if (payload.media) mergeMediaToRegistry(payload.media);
      pending.resolve(payload);
    }
  }

  function mergeMediaToRegistry(media) {
    if (!media) return;
    const mediaId = String(media.mediaId || '') || parseMediaId(media.poster);
    if (!mediaId) return;
    let record = registry.get(mediaId);
    if (!record) {
      record = {
        mediaId,
        poster: '',
        tweetId: '',
        handle: '',
        text: '',
        durationMs: 0,
        variants: [],
      };
      registry.set(mediaId, record);
    }
    if (media.poster && !record.poster) record.poster = media.poster;
    if (media.tweetId && !record.tweetId) record.tweetId = String(media.tweetId);
    if (media.handle && !record.handle) record.handle = String(media.handle);
    if (media.text && !record.text) record.text = String(media.text);
    if (media.durationMs) record.durationMs = Number(media.durationMs) || record.durationMs;

    for (const item of media.variants || []) {
      if (!item || !/^https:\/\/video\.twimg\.com\//i.test(item.url || '')) continue;
      if (!/\.mp4(?:$|\?)/i.test(item.url)) continue;
      if (!record.variants.some((existing) => existing.url === item.url)) {
        record.variants.push({
          url: item.url,
          width: Number(item.width) || parseDimensions(item.url).width,
          height: Number(item.height) || parseDimensions(item.url).height,
          bitrate: Number(item.bitrate) || 0,
          codec: /\/avc1\//i.test(item.url) ? 'h264' : item.codec || 'other',
        });
      }
    }
    record.variants.sort((a, b) => b.width * b.height - a.width * a.height || b.bitrate - a.bitrate);
    if (record.variants.length > 8) record.variants.length = 8;
  }

  function parseMediaId(url) {
    if (typeof url !== 'string') return '';
    const match = url.match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/i);
    return match ? match[1] : '';
  }

  function parseDimensions(url) {
    const match = String(url || '').match(/\/(\d{2,5})x(\d{2,5})\//);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : { width: 0, height: 0 };
  }

  async function startDownload(state, kind) {
    if (state.busy || state.resolving) return;
    state.resolving = true;
    state.gifBtn.disabled = true;
    state.mp4Btn.disabled = true;
    state.gifBtn.textContent = '…';

    try {
      const settings = await getSettings();
      const variants = await resolveVariants(state);
      if (!variants.length) {
        showToast('还没抓到视频地址：先在页面上播放一下这个动图，再点下载', 'error');
        resetState(state);
        return;
      }

      const source =
        kind === 'gif' ? pickGifSource(variants, settings) : pickMp4Source(variants);
      if (!source) {
        showToast('没有找到可下载的 MP4 地址', 'error');
        resetState(state);
        return;
      }

      const pageMedia = registry.get(state.mediaId);
      const meta = {
        mediaId: state.mediaId || pageMedia?.mediaId || '',
        tweetId: state.tweetId || pageMedia?.tweetId || '',
        handle: state.handle || pageMedia?.handle || '',
        text: state.text || pageMedia?.text || '',
        poster: state.poster || pageMedia?.poster || '',
      };

      state.busy = true;
      state.kind = kind;
      state.percent = 0;
      state.gifBtn.classList.toggle('is-active', kind === 'gif');
      state.mp4Btn.classList.toggle('is-active', kind === 'mp4');
      refreshOverlay(state);

      const response = await chrome.runtime.sendMessage({
        type: 'XGIF_START',
        kind,
        url: source.url,
        mediaId: meta.mediaId,
        meta,
        settings,
      });
      if (!response?.ok) throw new Error(response?.error || '无法启动下载');
      state.jobId = response.jobId;
    } catch (error) {
      resetState(state);
      showToast(String(error?.message || error || '操作失败'), 'error');
    } finally {
      state.resolving = false;
      if (!state.busy) resetState(state);
    }
  }

  async function resolveVariants(state) {
    const merged = new Map();
    addVariants(merged, registry.get(state.mediaId)?.variants);
    const directSrc = state.video?.currentSrc || state.video?.src || '';
    if (/^https:\/\/video\.twimg\.com\//i.test(directSrc)) {
      const dims = parseDimensions(directSrc);
      addVariants(merged, [{ url: directSrc, ...dims }]);
    }

    const backgroundPromise = chrome.runtime
      .sendMessage({ type: 'XGIF_GET_TAB_MEDIA' })
      .then((response) => (response?.ok ? response.items : []))
      .catch(() => []);

    const pagePromise = requestPageResolve(state);
    const [items, page] = await Promise.all([backgroundPromise, pagePromise]);

    for (const item of items || []) {
      if (!item?.mediaId || item.mediaId !== state.mediaId) continue;
      addVariants(merged, item.variants);
    }

    if (page?.media) {
      mergeMediaToRegistry(page.media);
      if (page.media.mediaId && !state.mediaId) state.mediaId = page.media.mediaId;
      const record = registry.get(state.mediaId) || page.media;
      addVariants(merged, record.variants);
      if (!state.poster) state.poster = record.poster || '';
      if (!state.tweetId) state.tweetId = record.tweetId || '';
      if (!state.handle) state.handle = record.handle || '';
      if (!state.text) state.text = record.text || '';
      if (!state.duration && record.durationMs) state.duration = record.durationMs / 1000;
    }

    const record = registry.get(state.mediaId);
    if (record) {
      addVariants(merged, record.variants);
      if (!state.poster) state.poster = record.poster || '';
      if (!state.tweetId) state.tweetId = record.tweetId || '';
      if (!state.handle) state.handle = record.handle || '';
      if (!state.text) state.text = record.text || '';
    }

    return [...merged.values()];
  }

  function addVariants(map, variants) {
    for (const item of variants || []) {
      if (!item || !/^https:\/\/video\.twimg\.com\//i.test(item.url || '')) continue;
      if (!/\.mp4(?:$|\?)/i.test(item.url)) continue;
      if (!map.has(item.url)) {
        const dims = parseDimensions(item.url);
        map.set(item.url, {
          url: item.url,
          width: Number(item.width) || dims.width,
          height: Number(item.height) || dims.height,
          bitrate: Number(item.bitrate) || 0,
          codec: /\/avc1\//i.test(item.url) ? 'h264' : item.codec || 'other',
        });
      }
    }
  }

  function pickGifSource(variants, settings) {
    const preset = PRESETS[settings?.quality] || PRESETS.standard;
    const h264 = variants.filter((item) => item.codec === 'h264');
    const pool = h264.length ? h264 : variants;
    const target = preset.maxSide;
    const withDims = pool.filter((item) => item.width && item.height);
    if (!withDims.length) {
      return pool.slice().sort((a, b) => b.bitrate - a.bitrate)[0] || null;
    }
    const enough = withDims
      .filter((item) => Math.max(item.width, item.height) >= target * 1.05)
      .sort((a, b) => a.width * a.height - b.width * b.height || a.bitrate - b.bitrate);
    if (enough.length) return enough[0];
    return withDims.sort((a, b) => b.width * b.height - a.width * a.height || b.bitrate - a.bitrate)[0];
  }

  function pickMp4Source(variants) {
    const h264 = variants.filter((item) => item.codec === 'h264');
    const pool = h264.length ? h264 : variants;
    return pool
      .slice()
      .sort(
        (a, b) =>
          b.width * b.height - a.width * a.height ||
          b.bitrate - a.bitrate ||
          b.url.length - a.url.length,
      )[0] || null;
  }

  function requestPageResolve(state) {
    const requestId = `r${++requestSeq}-${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingResolves.delete(requestId);
        resolve(null);
      }, 1400);
      pendingResolves.set(requestId, {
        resolve: (payload) => {
          if (payload?.media) {
            mergeMediaToRegistry(payload.media);
            if (!state.mediaId && payload.mediaId) state.mediaId = payload.mediaId;
            if (!state.poster && payload.media.poster) state.poster = payload.media.poster;
            if (!state.tweetId && payload.media.tweetId) state.tweetId = payload.media.tweetId;
            if (!state.handle && payload.media.handle) state.handle = payload.media.handle;
            if (!state.text && payload.media.text) state.text = payload.media.text;
            if (!state.duration && payload.media.durationMs) {
              state.duration = payload.media.durationMs / 1000;
            }
          }
          resolve(payload);
        },
        timer,
      });
      window.postMessage(
        {
          source: 'xgif-content',
          type: 'resolve',
          requestId,
          mediaId: state.mediaId || '',
          poster: state.poster || '',
          videoSrc: state.video?.currentSrc || state.video?.src || '',
        },
        location.origin,
      );
    });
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
    let matched = null;
    for (const state of states) {
      if (event.jobId && state.jobId === event.jobId) {
        matched = state;
        break;
      }
      if (!state.jobId && event.mediaId && state.mediaId === event.mediaId) {
        matched = state;
      }
    }
    if (!matched) return;

    if (event.type === 'progress') {
      if (!matched.busy) {
        matched.busy = true;
        matched.kind = event.kind || matched.kind;
        matched.jobId = event.jobId;
        matched.gifBtn.classList.toggle('is-active', matched.kind === 'gif');
        matched.mp4Btn.classList.toggle('is-active', matched.kind === 'mp4');
      }
      matched.percent = Number(event.percent) || 0;
      refreshOverlay(matched);
      return;
    }

    if (event.type === 'done') {
      const wasGif = event.kind === 'gif';
      matched.busy = false;
      matched.jobId = null;
      matched.gifBtn.classList.remove('is-active');
      matched.mp4Btn.classList.remove('is-active');
      matched.gifBtn.disabled = false;
      matched.mp4Btn.disabled = false;
      matched.overlay.classList.add('is-done');
      matched.gifBtn.textContent = wasGif ? '✓ 已保存' : 'GIF';
      matched.mp4Btn.textContent = wasGif ? 'MP4' : '✓ 已保存';
      const size = formatBytes(event.size);
      const note = event.truncated ? '（素材已截短）' : '';
      showToast(`${wasGif ? 'GIF' : 'MP4'} 已保存${size ? ` · ${size}` : ''}${note}`, 'success');
      clearTimeout(matched.doneTimer);
      matched.doneTimer = setTimeout(() => {
        matched.overlay.classList.remove('is-done');
        resetState(matched);
      }, 2400);
      return;
    }

    if (event.type === 'error') {
      resetState(matched);
      showToast(event.message || '下载失败', 'error');
    }
  }

  function refreshOverlay(state) {
    if (!state.overlay) return;
    if (state.resolving && !state.busy) {
      state.overlay.classList.add('is-busy');
      state.gifBtn.disabled = true;
      state.mp4Btn.disabled = true;
      state.gifBtn.textContent = '…';
      state.mp4Btn.textContent = 'MP4';
      return;
    }
    if (state.busy) {
      state.overlay.classList.add('is-busy');
      state.gifBtn.disabled = true;
      state.mp4Btn.disabled = true;
      if (state.kind === 'gif') {
        state.gifBtn.textContent = state.percent > 0 ? `${state.percent}%` : '准备中';
        state.mp4Btn.textContent = 'MP4';
      } else {
        state.gifBtn.textContent = 'GIF';
        state.mp4Btn.textContent = state.percent >= 100 ? '保存中' : '…';
      }
      return;
    }
    state.overlay.classList.remove('is-busy');
    state.gifBtn.disabled = false;
    state.mp4Btn.disabled = false;
    state.gifBtn.textContent = 'GIF';
    state.mp4Btn.textContent = 'MP4';
  }

  function resetState(state) {
    clearTimeout(state.doneTimer);
    state.busy = false;
    state.resolving = false;
    state.jobId = null;
    state.kind = null;
    state.percent = 0;
    if (!state.overlay) return;
    state.overlay.classList.remove('is-busy', 'is-done');
    state.gifBtn.classList.remove('is-active');
    state.mp4Btn.classList.remove('is-active');
    refreshOverlay(state);
  }

  async function buildMediaList() {
    scan();
    const candidates = [...states].filter((state) => state.host.isConnected).slice(0, 30);

    const backgroundPromise = chrome.runtime
      .sendMessage({ type: 'XGIF_GET_TAB_MEDIA' })
      .then((response) => (response?.ok ? response.items : []))
      .catch(() => []);

    const missing = candidates.filter((state) => !registry.get(state.mediaId)?.variants.length);
    const pageResults = await Promise.all(missing.map((state) => requestPageResolve(state)));
    const backgroundItems = await backgroundPromise;

    for (const item of backgroundItems || []) {
      if (item?.mediaId) mergeMediaToRegistry({ mediaId: item.mediaId, variants: item.variants });
    }
    for (const page of pageResults) {
      if (page?.media) mergeMediaToRegistry(page.media);
    }

    const items = [];
    const seen = new Set();
    for (const state of candidates) {
      const record = registry.get(state.mediaId);
      const mediaId = state.mediaId || record?.mediaId || '';
      if (!mediaId || seen.has(mediaId)) continue;
      seen.add(mediaId);

      const variants = new Map();
      addVariants(variants, record?.variants);
      const directSrc = state.video?.currentSrc || state.video?.src || '';
      if (/^https:\/\/video\.twimg\.com\//i.test(directSrc)) {
        addVariants(variants, [{ url: directSrc, ...parseDimensions(directSrc) }]);
      }
      const list = [...variants.values()].sort(
        (a, b) => b.width * b.height - a.width * a.height || b.bitrate - a.bitrate,
      );
      items.push({
        key: state.key,
        mediaId,
        poster: state.poster || record?.poster || '',
        tweetId: state.tweetId || record?.tweetId || '',
        handle: state.handle || record?.handle || '',
        text: state.text || record?.text || '',
        duration: state.duration || (record?.durationMs ? record.durationMs / 1000 : 0),
        width: state.width || list[0]?.width || 0,
        height: state.height || list[0]?.height || 0,
        variants: list,
      });
    }
    return items;
  }

  async function getSettings() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      return {
        quality: Object.hasOwn(PRESETS, stored.quality) ? stored.quality : DEFAULT_SETTINGS.quality,
        maxDuration: Math.max(5, Math.min(60, Number(stored.maxDuration) || 30)),
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function formatBytes(value) {
    const size = Number(value) || 0;
    if (!size) return '';
    if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  function showToast(message, type = 'info') {
    if (toastEl) toastEl.remove();
    clearTimeout(toastTimer);
    toastEl = document.createElement('div');
    toastEl.className = `xgif-toast xgif-toast-${type}`;
    toastEl.textContent = message;
    toastEl.setAttribute('role', 'status');
    document.body.append(toastEl);
    toastTimer = setTimeout(() => {
      if (toastEl) {
        toastEl.classList.add('is-out');
        setTimeout(() => {
          if (toastEl) toastEl.remove();
          toastEl = null;
        }, 220);
      }
    }, 4200);
  }
})();
