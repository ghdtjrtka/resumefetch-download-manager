/**
 * Read-only network sniffer (Phase 07).
 *
 * MV3 rule: NO `blocking` opt-in. Only `requestHeaders`, `extraHeaders` and
 * `responseHeaders` are used, so this listener can never cancel or rewrite a
 * request — it only learns from it.
 *
 * SW-sleep resilience: both the header cache and the per-tab media list are
 * mirrored into `chrome.storage.session` and re-hydrated by
 * `ensureSnifferLoaded()`, so a suspended Service Worker never forgets what
 * was detected.
 */

import { createMediaItem, ALLOWED_HEADER_NAMES } from '../shared/protocol.js';

const HEADER_CACHE_MAX = 200;
const HEADER_CACHE_TTL_MS = 10 * 60 * 1000;
const SESSION_MEDIA_KEY = 'snifferMediaByTab';
const SESSION_HEADER_KEY = 'snifferHeaderCache';

/** @type {Map<string, { headers: Object, at: number }>} insertion-ordered LRU */
const headerCache = new Map();

/** @type {Map<number, Object[]>} */
const mediaByTab = new Map();

/** @type {(tabId: number) => void} */
let onMediaUpdatedCb = null;

/** @type {Promise<void>|null} */
let hydrated = null;

/** @type {ReturnType<typeof setTimeout>|null} */
let persistTimer = null;

/**
 * @param {string} url
 * @returns {string} cache key: origin + pathname (query/fragment dropped)
 */
function headerKey(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url || '');
  }
}

/**
 * @param {string} url
 * @returns {Object}
 */
function readHeaderCache(url) {
  const key = headerKey(url);
  const hit = headerCache.get(key);
  if (!hit) {
    return {};
  }
  if (Date.now() - hit.at > HEADER_CACHE_TTL_MS) {
    headerCache.delete(key);
    return {};
  }
  // Refresh LRU position.
  headerCache.delete(key);
  headerCache.set(key, hit);
  return { ...hit.headers };
}

/**
 * @param {string} url
 * @param {Object} headers
 */
function writeHeaderCache(url, headers) {
  const key = headerKey(url);
  if (Object.keys(headers).length === 0) {
    return;
  }
  headerCache.delete(key);
  headerCache.set(key, { headers, at: Date.now() });
  while (headerCache.size > HEADER_CACHE_MAX) {
    const oldest = headerCache.keys().next();
    if (oldest.done) {
      break;
    }
    headerCache.delete(oldest.value);
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function lower(value) {
  return String(value ?? '').toLowerCase();
}

/**
 * @param {string} pathname
 * @param {string[]} extensions
 * @returns {boolean}
 */
function hasExtension(pathname, extensions) {
  const path = lower(pathname);
  for (const ext of extensions) {
    if (path.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

/**
 * Strip byte-range slice query parameters (`range=0-1023`, `bytestart=0`,
 * `byteend=1023`) from streamed media URLs so chunked XHR/fetch players do not
 * flood the Streams list with duplicates or download a single slice.
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeRangeStreamUrl(rawUrl) {
  // Splice the raw query string: re-serializing via URLSearchParams would
  // re-encode the remaining params and break signed/tokenised URLs.
  const hashAt = rawUrl.indexOf('#');
  const noHash = hashAt >= 0 ? rawUrl.slice(0, hashAt) : rawUrl;
  const qAt = noHash.indexOf('?');
  if (qAt < 0) {
    return rawUrl;
  }
  const kept = [];
  let removed = false;
  for (const pair of noHash.slice(qAt + 1).split('&')) {
    const eq = pair.indexOf('=');
    const key = (eq >= 0 ? pair.slice(0, eq) : pair).toLowerCase();
    const val = eq >= 0 ? pair.slice(eq + 1) : '';
    if ((key === 'range' && /^\d+-\d*$/.test(val)) || ((key === 'bytestart' || key === 'byteend') && /^\d+$/.test(val))) {
      removed = true;
    } else if (pair.length > 0) {
      kept.push(pair);
    }
  }
  if (!removed) {
    return rawUrl;
  }
  const base = noHash.slice(0, qAt);
  return `${base}${kept.length > 0 ? `?${kept.join('&')}` : ''}${hashAt >= 0 ? rawUrl.slice(hashAt) : ''}`;
}

/**
 * Parse total byte size from a `Content-Range: bytes start-end/total` header.
 * @param {string} headerValue
 * @returns {number}
 */
function parseContentRangeTotal(headerValue) {
  const m = /\/\s*(\d+)\s*$/i.exec(String(headerValue || ''));
  return m ? (Number(m[1]) || 0) : 0;
}

/**
 * @param {Object} details
 * @returns {'m3u8'|'mpd'|'audio'|'direct'|null}
 */
function classify(details) {
  const headers = details.responseHeaders || [];
  let contentType = '';
  let contentLength = 0;
  let contentRangeTotal = 0;

  for (const header of headers) {
    const name = lower(header.name);
    if (name === 'content-type') {
      contentType = lower(header.value);
    } else if (name === 'content-length') {
      contentLength = Number(header.value) || 0;
    } else if (name === 'content-range') {
      contentRangeTotal = parseContentRangeTotal(header.value);
    }
  }

  const effectiveLength = contentRangeTotal > 0 ? contentRangeTotal : contentLength;

  let pathname = '';
  try {
    pathname = new URL(details.url).pathname;
  } catch {
    pathname = '';
  }

  if (contentType.includes('mpegurl') || hasExtension(pathname, ['.m3u8'])) {
    return 'm3u8';
  }
  if (contentType.includes('dash+xml') || hasExtension(pathname, ['.mpd'])) {
    return 'mpd';
  }

  const audioByType = contentType.includes('audio/mpeg') || contentType.includes('audio/mp4')
    || contentType.includes('audio/flac') || contentType.includes('audio/ogg')
    || contentType.includes('audio/wav');
  if ((audioByType || hasExtension(pathname, ['.mp3', '.m4a', '.flac', '.ogg', '.wav']))
    && effectiveLength > 0 && effectiveLength < 512 * 1024) {
    return null; // UI sounds / short beeps
  }
  if (audioByType) {
    return 'audio';
  }
  if (hasExtension(pathname, ['.mp3', '.m4a', '.flac', '.ogg', '.wav'])) {
    return 'audio';
  }

  if (contentType.includes('video/mp4') || contentType.includes('video/webm')) {
    if (effectiveLength === 0 || effectiveLength >= 1024 * 1024) {
      return 'direct';
    }
    return hasExtension(pathname, ['.mp4', '.webm']) ? 'direct' : null;
  }
  if (hasExtension(pathname, ['.mp4', '.webm'])) {
    return 'direct';
  }

  return null;
}

/**
 * @param {number} tabId
 * @param {Object} item
 */
function pushMedia(tabId, item) {
  const list = mediaByTab.get(tabId) || [];
  for (const existing of list) {
    if (existing.url === item.url) {
      return false;
    }
  }
  list.push(item);
  mediaByTab.set(tabId, list);
  updateBadge(tabId, list.length);
  if (onMediaUpdatedCb) {
    onMediaUpdatedCb(tabId);
  }
  schedulePersist();
  return true;
}

/**
 * @param {number} tabId
 * @param {number} count
 */
function updateBadge(tabId, count) {
  try {
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
      chrome.action.setBadgeText({ tabId, text: String(count) });
    } else {
      chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch {
    /* tab is gone */
  }
}

/**
 * Debounced mirror of the two volatile maps into `chrome.storage.session`.
 */
function schedulePersist() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, 800);
}

function persistNow() {
  const mediaRecord = {};
  for (const [tabId, list] of mediaByTab.entries()) {
    mediaRecord[String(tabId)] = list;
  }

  const headerRecord = {};
  const cutoff = Date.now() - HEADER_CACHE_TTL_MS;
  for (const [key, entry] of headerCache.entries()) {
    if (entry.at >= cutoff) {
      headerRecord[key] = entry.headers;
    }
  }

  try {
    chrome.storage.session.set({
      [SESSION_MEDIA_KEY]: mediaRecord,
      [SESSION_HEADER_KEY]: headerRecord,
    });
  } catch {
    /* storage unavailable */
  }
}

/**
 * Re-hydrate both maps after a Service Worker (re)start.
 * @returns {Promise<void>}
 */
export async function ensureSnifferLoaded() {
  if (hydrated === null) {
    hydrated = (async () => {
      try {
        const stored = await chrome.storage.session.get([SESSION_MEDIA_KEY, SESSION_HEADER_KEY]);

        const mediaRecord = stored[SESSION_MEDIA_KEY] || {};
        for (const key of Object.keys(mediaRecord)) {
          const tabId = Number(key);
          if (!Number.isInteger(tabId) || tabId < 0) {
            continue;
          }
          const list = Array.isArray(mediaRecord[key]) ? mediaRecord[key] : [];
          mediaByTab.set(tabId, list.map((item) => createMediaItem(item)));
        }

        const headerRecord = stored[SESSION_HEADER_KEY] || {};
        for (const key of Object.keys(headerRecord)) {
          const headers = headerRecord[key];
          if (headers && typeof headers === 'object') {
            headerCache.set(key, { headers: { ...headers }, at: Date.now() });
          }
        }
      } catch {
        /* first run: nothing to hydrate */
      }
    })();
  }
  return hydrated;
}

/**
 * @param {string} url
 * @returns {{ referer?: string, origin?: string, authorization?: string }}
 */
export function getSniffedHeaders(url) {
  return readHeaderCache(url);
}

/**
 * @param {number} tabId
 * @returns {Object[]}
 */
export function getMediaForTab(tabId) {
  const list = mediaByTab.get(tabId);
  return list ? list.slice() : [];
}

/**
 * @returns {number[]} tabs that currently hold detected media
 */
export function getKnownTabIds() {
  return Array.from(mediaByTab.keys());
}

/**
 * @param {number} tabId
 */
export function clearMediaForTab(tabId) {
  mediaByTab.delete(tabId);
  updateBadge(tabId, 0);
  schedulePersist();
}

/**
 * `extraHeaders` is a Chromium-only opt-in (needed there to see Referer/Origin/
 * Authorization). Firefox throws on the unknown enum value and always exposes
 * those headers, so the same listener is re-registered without it.
 * @param {chrome.events.Event} event
 * @param {Function} listener
 * @param {Object} filter
 * @param {string[]} extraInfoSpec
 */
function addWebRequestListener(event, listener, filter, extraInfoSpec) {
  try {
    event.addListener(listener, filter, extraInfoSpec);
  } catch {
    event.addListener(listener, filter, extraInfoSpec.filter((name) => name !== 'extraHeaders'));
  }
}

/**
 * Register the read-only listeners. MUST be called synchronously at Service
 * Worker top level.
 * @param {(tabId: number) => void} onMediaUpdated
 */
export function initNetSniffer(onMediaUpdated) {
  onMediaUpdatedCb = typeof onMediaUpdated === 'function' ? onMediaUpdated : null;

  addWebRequestListener(
    chrome.webRequest.onBeforeSendHeaders,
    (details) => {
      if (details.tabId === -1) {
        return;
      }

      const raw = details.requestHeaders || [];
      const headers = {};
      for (const header of raw) {
        const name = lower(header.name);
        if (ALLOWED_HEADER_NAMES.includes(name)) {
          const value = String(header.value ?? '').trim();
          if (value.length > 0) {
            headers[name] = value;
          }
        }
      }

      if (Object.keys(headers).length > 0) {
        writeHeaderCache(details.url, headers);
        schedulePersist();
      }
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders', 'extraHeaders'],
  );

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0) {
        return;
      }
      if (details.statusCode >= 400) {
        return;
      }

      const type = classify(details);
      if (!type) {
        return;
      }

      // Only slice-style responses (206 / Content-Range) get their range params stripped.
      const isPartial = details.statusCode === 206
        || (details.responseHeaders || []).some((h) => lower(h.name) === 'content-range');
      const normalizedUrl = isPartial && (type === 'direct' || type === 'audio')
        ? normalizeRangeStreamUrl(details.url)
        : details.url;

      let filename = '';
      try {
        const u = new URL(normalizedUrl);
        const segs = u.pathname.split('/').filter((s) => s.length > 0);
        filename = segs.length > 0 ? decodeURIComponent(segs[segs.length - 1]) : 'stream.bin';
      } catch {
        filename = 'stream.bin';
      }

      let contentLength = 0;
      let contentRangeTotal = 0;
      for (const header of details.responseHeaders || []) {
        const hName = lower(header.name);
        if (hName === 'content-length') {
          contentLength = Number(header.value) || 0;
        } else if (hName === 'content-range') {
          contentRangeTotal = parseContentRangeTotal(header.value);
        }
      }

      const item = createMediaItem({
        tabId: details.tabId,
        url: normalizedUrl,
        type,
        filename,
        contentLength: contentRangeTotal > 0 ? contentRangeTotal : contentLength,
        headers: readHeaderCache(details.url),
      });

      pushMedia(details.tabId, item);
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders'],
  );

  chrome.tabs.onRemoved.addListener((tabId) => {
    clearMediaForTab(tabId);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading' && changeInfo.url) {
      clearMediaForTab(tabId);
    }
  });
}
