/**
 * Runs in the page's MAIN world at document_start.
 *
 * X keeps the real MP4 URL out of the <video> element (it often uses a blob
 * URL), but its GraphQL responses contain the media variants.  This hook
 * observes those responses and also watches Resource Timing entries, then
 * bridges the discovered URLs to the isolated content script with
 * window.postMessage.
 */
(() => {
  if (window.__xgifPageHook) return;
  Object.defineProperty(window, '__xgifPageHook', { value: true, configurable: false });

  const registry = new Map();
  const signatures = new Map();
  const seenResources = new Set();
  const MAX_VARIANTS = 8;
  const origin = location.origin || '*';

  function post(type, payload) {
    window.postMessage({ source: 'xgif-page', type, payload }, origin);
  }

  function isTwimgVideo(url) {
    return typeof url === 'string' && /^https:\/\/video\.twimg\.com\//i.test(url);
  }

  function parseMediaId(url) {
    if (typeof url !== 'string') return '';
    const match = url.match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/i);
    return match ? match[1] : '';
  }

  function parseVariant(url, extra = {}) {
    if (!isTwimgVideo(url)) return null;
    if (!/\.mp4(?:$|\?)/i.test(url)) return null;
    const dims = url.match(/\/(\d{2,5})x(\d{2,5})\//);
    const width = dims ? Number(dims[1]) : 0;
    const height = dims ? Number(dims[2]) : 0;
    return {
      url,
      width,
      height,
      area: width * height,
      bitrate: Number(extra.bitrate) || 0,
      codec: /\/avc1\//i.test(url) ? 'h264' : 'other',
    };
  }

  function mergeMedia(input) {
    const mediaId =
      String(input.mediaId || '') ||
      parseMediaId(input.poster) ||
      parseMediaId(input.variants?.[0]?.url) ||
      '';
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
        updatedAt: 0,
      };
      registry.set(mediaId, record);
    }

    if (input.poster && /^https:\/\/pbs\.twimg\.com\//i.test(input.poster)) {
      record.poster = input.poster;
    }
    if (input.tweetId) record.tweetId = String(input.tweetId);
    if (input.handle) record.handle = String(input.handle);
    if (input.text) record.text = String(input.text);
    if (input.durationMs) record.durationMs = Number(input.durationMs) || 0;

    for (const item of input.variants || []) {
      const variant = parseVariant(item.url, item);
      if (!variant) continue;
      if (!record.variants.some((existing) => existing.url === variant.url)) {
        record.variants.push(variant);
      }
    }

    record.variants.sort((a, b) => b.area - a.area || b.bitrate - a.bitrate);
    if (record.variants.length > MAX_VARIANTS) record.variants.length = MAX_VARIANTS;
    record.updatedAt = Date.now();

    const serialized = serialize(record);
    const signature = JSON.stringify({
      poster: serialized.poster,
      tweetId: serialized.tweetId,
      handle: serialized.handle,
      text: serialized.text,
      variants: serialized.variants.map((item) => `${item.url}|${item.bitrate}`),
    });
    if (signatures.get(mediaId) === signature) return;
    signatures.set(mediaId, signature);
    post('update', { media: serialized });
  }

  function serialize(record) {
    return {
      mediaId: record.mediaId,
      poster: record.poster,
      tweetId: record.tweetId,
      handle: record.handle,
      text: record.text,
      durationMs: record.durationMs,
      variants: record.variants.slice(),
      updatedAt: record.updatedAt,
    };
  }

  function extractFromJson(root) {
    if (!root || typeof root !== 'object') return;
    const stack = [{ node: root, context: null, depth: 0 }];
    const visited = new WeakSet();
    let count = 0;

    while (stack.length && count < 40000) {
      const { node, context, depth } = stack.pop();
      if (!node || typeof node !== 'object' || depth > 18) continue;
      if (visited.has(node)) continue;
      visited.add(node);
      count++;

      let nextContext = context;
      if (
        typeof node.rest_id === 'string' &&
        node.legacy &&
        (node.legacy.full_text || node.legacy.extended_entities)
      ) {
        const text =
          node.note_tweet?.note_tweet_results?.result?.text ||
          node.legacy.full_text ||
          '';
        const handle =
          node.core?.user_results?.result?.legacy?.screen_name ||
          node.user?.legacy?.screen_name ||
          '';
        nextContext = { tweetId: node.rest_id, handle, text };
      }

      if (node.video_info && Array.isArray(node.video_info.variants)) {
        const poster =
          node.media_url_https ||
          node.media_url ||
          '';
        const variants = node.video_info.variants
          .map((item) =>
            parseVariant(typeof item?.url === 'string' ? item.url : '', {
              bitrate: item?.bitrate,
            }),
          )
          .filter(Boolean);
        if (variants.length) {
          mergeMedia({
            mediaId: node.id_str || '',
            poster,
            variants,
            tweetId: nextContext?.tweetId,
            handle: nextContext?.handle,
            text: nextContext?.text,
            durationMs: node.video_info.duration_millis,
          });
        }
      }

      for (const key of Object.keys(node)) {
        if (key === 'video_info') continue;
        const value = node[key];
        if (value && typeof value === 'object') {
          stack.push({ node: value, context: nextContext, depth: depth + 1 });
        }
      }
    }
  }

  function inspectText(text) {
    if (!text || text.length > 8 * 1024 * 1024 || !text.includes('video_info')) return;
    try {
      extractFromJson(JSON.parse(text));
    } catch {}
  }

  function isApiUrl(input) {
    if (typeof input !== 'string' || !input) return false;
    try {
      const url = new URL(input, location.href);
      const host = url.hostname;
      if (
        host !== 'x.com' &&
        host !== 'twitter.com' &&
        !host.endsWith('.x.com') &&
        !host.endsWith('.twitter.com')
      ) {
        return false;
      }
      return url.pathname.includes('/i/api/') || url.pathname.includes('/graphql/');
    } catch {
      return false;
    }
  }

  function scanResource(url) {
    if (!isTwimgVideo(url) || !/\.mp4(?:$|\?)/i.test(url) || seenResources.has(url)) return;
    seenResources.add(url);
    mergeMedia({
      mediaId: parseMediaId(url),
      variants: [parseVariant(url)],
    });
  }

  function scan() {
    try {
      for (const entry of performance.getEntriesByType('resource')) {
        scanResource(entry.name);
      }
    } catch {}

    try {
      for (const video of document.querySelectorAll('video')) {
        const src = video.currentSrc || video.src;
        if (isTwimgVideo(src)) scanResource(src);
        const poster = video.poster;
        const mediaId = parseMediaId(poster);
        if (mediaId) mergeMedia({ mediaId, poster, variants: [] });
      }
    } catch {}
  }

  // Patch fetch to inspect only same-site API responses that might carry media.
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function xgifFetch(...args) {
      const result = nativeFetch.apply(this, args);
      try {
        const input = args[0];
        const url = typeof input === 'string' ? input : input?.url;
        if (isApiUrl(url) && result && typeof result.then === 'function') {
          result
            .then((response) => {
              try {
                const type = response.headers.get('content-type') || '';
                if (!type.includes('json')) return;
                const clone = response.clone();
                clone.text().then(inspectText).catch(() => {});
              } catch {}
            })
            .catch(() => {});
        }
      } catch {}
      return result;
    };
  }

  const NativeXhr = window.XMLHttpRequest;
  if (NativeXhr?.prototype) {
    const nativeOpen = NativeXhr.prototype.open;
    const nativeSend = NativeXhr.prototype.send;
    NativeXhr.prototype.open = function xgifOpen(method, url, ...rest) {
      try {
        this.__xgifUrl = typeof url === 'string' ? url : String(url);
      } catch {}
      return nativeOpen.call(this, method, url, ...rest);
    };
    NativeXhr.prototype.send = function xgifSend(...args) {
      try {
        if (isApiUrl(this.__xgifUrl)) {
          this.addEventListener(
            'load',
            () => {
              try {
                if (this.responseType && this.responseType !== 'text' && this.responseType !== 'json') {
                  return;
                }
                const text =
                  this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                inspectText(text);
              } catch {}
            },
            { once: true },
          );
        }
      } catch {}
      return nativeSend.apply(this, args);
    };
  }

  if (window.PerformanceObserver) {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) scanResource(entry.name);
      });
      observer.observe({ type: 'resource', buffered: true });
    } catch {}
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'xgif-content') return;
    if (event.data.type !== 'resolve') return;
    scan();

    const requestId = event.data.requestId;
    const mediaId =
      String(event.data.mediaId || '') ||
      parseMediaId(event.data.poster) ||
      parseMediaId(event.data.videoSrc);
    let record = mediaId ? registry.get(mediaId) : null;

    if (!record && event.data.poster) {
      for (const candidate of registry.values()) {
        if (candidate.poster === event.data.poster) {
          record = candidate;
          break;
        }
      }
    }
    if (!record && event.data.videoSrc) {
      for (const candidate of registry.values()) {
        if (candidate.variants.some((item) => item.url === event.data.videoSrc)) {
          record = candidate;
          break;
        }
      }
    }

    post('resolve-result', {
      requestId,
      mediaId: record?.mediaId || mediaId || '',
      media: record ? serialize(record) : null,
    });
  });

  document.addEventListener('DOMContentLoaded', scan, { once: true });
  window.addEventListener('load', scan, { once: true });
  setTimeout(scan, 800);
})();
