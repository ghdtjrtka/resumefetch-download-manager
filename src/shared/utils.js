/**
 * ResumeFetch Download Manager — pure utilities (Phase 02).
 * No chrome.* APIs, no DOM, no external packages. Native ES Module.
 */

import { DEFAULT_CONFIG } from './protocol.js';

const MAX_URLS = 500;
const MAX_FILENAME_LEN = 180;
const MAX_SEGMENT_LEN = 60;

/**
 * Sanitize a single filename for Windows/macOS/Chrome-download safety.
 * - Replaces `/ \ : * ? " < > |` and control chars 0x00-0x1F with `_`
 * - Strips `..` traversal sequences
 * - Trims leading/trailing spaces and dots
 * - Caps length at 180 chars while preserving the file extension
 * @param {string} name
 * @param {string} [fallback='download.bin']
 * @returns {string}
 */
export function sanitizeFilename(name, fallback = 'download.bin') {
  let out = String(name ?? '');

  // Strip control chars + Windows/macOS forbidden characters.
  out = out.replace(/[\u0000-\u001F/\\:*?"<>|]/g, '_');

  // Collapse whitespace runs for readability.
  out = out.replace(/\s+/g, ' ');

  // Remove traversal sequences (repeat until stable: "....//" -> "" etc.).
  let prev;
  do {
    prev = out;
    out = out.replace(/\.\.+/g, '');
  } while (out !== prev);

  // Trim leading/trailing spaces and dots (Windows rejects trailing dots).
  out = out.replace(/^[ .]+/, '').replace(/[ .]+$/, '');

  if (out.length === 0) {
    out = fallback;
  }

  // Cap length while preserving the extension.
  if (out.length > MAX_FILENAME_LEN) {
    const dot = out.lastIndexOf('.');
    const ext = dot > 0 && out.length - dot <= 12 ? out.slice(dot) : '';
    const base = out.slice(0, dot > 0 ? dot : out.length);
    const keep = Math.max(1, MAX_FILENAME_LEN - ext.length);
    out = `${base.slice(0, keep)}${ext}`;
    out = out.replace(/[ .]+$/, '');
    if (out.length === 0) {
      out = fallback;
    }
  }

  return out;
}

/**
 * Build a safe relative path for `chrome.downloads.download({ filename })`.
 * Each subfolder segment is sanitized (max 60 chars, no leading/trailing
 * slashes, no `..`), then joined with the sanitized filename using `/`.
 * @param {string} subfolder
 * @param {string} filename
 * @returns {string}
 */
export function sanitizeRelativePath(subfolder, filename) {
  const safeName = sanitizeFilename(filename);

  const raw = String(subfolder ?? '');
  if (raw.length === 0) {
    return safeName;
  }

  const segments = raw
    .split(/[\\/]+/)
    .map((seg) => {
      let clean = seg
        .replace(/[\u0000-\u001F/\\:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/\.\.+/g, '')
        .replace(/^[ .]+/, '')
        .replace(/[ .]+$/, '');
      if (clean.length > MAX_SEGMENT_LEN) {
        clean = clean.slice(0, MAX_SEGMENT_LEN).replace(/[ .]+$/, '');
      }
      return clean;
    })
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');

  if (segments.length === 0) {
    return safeName;
  }

  return `${segments.join('/')}/${safeName}`;
}

/**
 * Infer a filename from `Content-Disposition` (RFC 5987 first, then plain
 * `filename="..."`), falling back to the last decoded URL path segment.
 * @param {string} url
 * @param {string} [contentDisposition='']
 * @returns {string}
 */
export function inferFilenameFromUrl(url, contentDisposition = '') {
  const cd = String(contentDisposition ?? '');

  if (cd.length > 0) {
    // RFC 5987: filename*=UTF-8''%EB%99%9C%EB%99%9C.zip
    const extMatch = /filename\*\s*=\s*([^;]+)/i.exec(cd);
    if (extMatch) {
      let value = extMatch[1].trim().replace(/^"|"$/g, '');
      // charset`language`encoded-value  ->  drop the first two quoted parts.
      const parts = value.split("'");
      if (parts.length >= 3) {
        value = parts.slice(2).join("'");
      }
      try {
        value = decodeURIComponent(value);
      } catch {
        /* keep raw */
      }
      value = value.replace(/[\r\n]/g, '');
      const name = sanitizeFilename(value, '');
      if (name.length > 0) {
        return name;
      }
    }

    // Plain: filename="report.zip"
    const plainMatch = /filename\s*=\s*("?)([^;"]+)\1?/i.exec(cd);
    if (plainMatch) {
      let value = plainMatch[2].trim();
      try {
        value = decodeURIComponent(value);
      } catch {
        /* keep raw */
      }
      const name = sanitizeFilename(value, '');
      if (name.length > 0) {
        return name;
      }
    }
  }

  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter((s) => s.length > 0);
    if (segs.length > 0) {
      const last = segs[segs.length - 1];
      let decoded;
      try {
        decoded = decodeURIComponent(last);
      } catch {
        decoded = last;
      }
      const name = sanitizeFilename(decoded, '');
      if (name.length > 0) {
        return name;
      }
    }
  } catch {
    /* invalid URL: fall through to default */
  }

  return sanitizeFilename('', 'download.bin');
}

/**
 * Expand a URL pattern.
 * - Brace syntax `https://ex.com/a.part{01..15}.rar` -> auto start/end/pad.
 * - Explicit `{n}` placeholder -> uses startNum..endNum padded to padLength.
 * Safety cap: 500 URLs.
 * @param {string} template
 * @param {number} [startNum]
 * @param {number} [endNum]
 * @param {number} [padLength]
 * @returns {string[]}
 */
export function expandUrlPattern(template, startNum, endNum, padLength) {
  const tpl = String(template ?? '').trim();
  if (tpl.length === 0) {
    return [];
  }

  // 1) Brace range syntax: {01..15} or {1..9}
  const brace = /\{(\d+)\.\.(\d+)\}/.exec(tpl);
  if (brace) {
    const start = parseInt(brace[1], 10);
    const end = parseInt(brace[2], 10);
    const pad = Math.max(String(start).length, String(end).length, brace[1].length);
    return buildRange(tpl, brace[0], start, end, pad);
  }

  // 2) Explicit {n} placeholder.
  if (/\{n\}/i.test(tpl)) {
    const start = Number.isFinite(Number(startNum)) ? Math.round(Number(startNum)) : 1;
    const end = Number.isFinite(Number(endNum)) ? Math.round(Number(endNum)) : start;
    const pad = Number.isFinite(Number(padLength)) ? Math.max(0, Math.round(Number(padLength))) : 0;
    return buildRange(tpl, /\{n\}/i.exec(tpl)[0], start, end, pad);
  }

  // 3) Plain single URL.
  return [tpl];
}

function buildRange(tpl, token, start, end, pad) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return [];
  }
  const count = Math.min(end - start + 1, MAX_URLS);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    let value = String(start + i);
    if (pad > 0 && value.length < pad) {
      value = `${'0'.repeat(pad - value.length)}${value}`;
    }
    out[i] = tpl.replace(token, value);
  }
  return out;
}

/**
 * Parse a multi-line bulk URL textarea.
 * - Splits on newlines / whitespace
 * - Auto-expands `{01..15}` brace syntax per line
 * - Keeps unique valid `http:` / `https:` URLs (cap 500)
 * @param {string} rawText
 * @returns {string[]}
 */
export function parseBulkUrls(rawText) {
  const lines = String(rawText ?? '')
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const seen = new Set();
  const out = [];

  const push = (candidate) => {
    if (out.length >= MAX_URLS) {
      return;
    }
    let u;
    try {
      u = new URL(candidate);
    } catch {
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return;
    }
    const href = u.href;
    if (!seen.has(href)) {
      seen.add(href);
      out.push(href);
    }
  };

  for (const line of lines) {
    if (/\{\d+\.\.\d+\}/.test(line)) {
      for (const expanded of expandUrlPattern(line)) {
        push(expanded);
      }
    } else {
      push(line);
    }
  }

  return out;
}

/**
 * Parse an HTTP `Content-Range` value.
 * `"bytes 0-0/5368709120"` -> `{ start: 0, end: 0, totalSize: 5368709120 }`
 * `"bytes 0-0/*"`          -> `{ start: 0, end: 0, totalSize: 0 }`
 * @param {string} headerValue
 * @returns {{ start: number, end: number, totalSize: number }|null}
 */
export function parseContentRange(headerValue) {
  const v = String(headerValue ?? '').trim();
  const m = /^bytes\s+(\d+)\s*-\s*(\d+)\s*\/\s*(\d+|\*)$/i.exec(v);
  if (!m) {
    return null;
  }
  const start = parseInt(m[1], 10);
  const end = parseInt(m[2], 10);
  const totalSize = m[3] === '*' ? 0 : parseInt(m[3], 10);
  if (end < start) {
    return null;
  }
  return { start, end, totalSize };
}

/**
 * Parse `Retry-After` into milliseconds, capped at 300000 (5 minutes).
 * Supports integer seconds and HTTP-date formats.
 * @param {string} headerValue
 * @returns {number}
 */
export function parseRetryAfterMs(headerValue) {
  const v = String(headerValue ?? '').trim();
  if (v.length === 0) {
    return 0;
  }

  if (/^\d+(\.\d+)?$/.test(v)) {
    const seconds = parseFloat(v);
    return Math.min(Math.max(0, Math.round(seconds * 1000)), 300000);
  }

  const when = Date.parse(v);
  if (Number.isFinite(when)) {
    return Math.min(Math.max(0, when - Date.now()), 300000);
  }

  return 0;
}

/**
 * Exponential backoff sleep with jitter. Aborts immediately if `signal`
 * is already aborted or aborts during the sleep.
 * @param {number} attempt        1-based attempt index
 * @param {number} [baseMs=1500]
 * @param {number} [maxMs=30000]
 * @param {AbortSignal|null} [signal=null]
 * @returns {Promise<void>}
 */
export function sleepWithJitter(attempt, baseMs = 1500, maxMs = 30000, signal = null) {
  const idx = Math.max(0, Math.round(Number(attempt)) - 1);
  const base = Math.max(0, Number(baseMs));
  const cap = Math.max(base, Number(maxMs));

  const exponential = base * Math.pow(2, Math.min(idx, 10));
  const bounded = Math.min(exponential, cap);
  const delay = Math.min(cap, Math.round(bounded * (0.5 + Math.random() * 0.5)));

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const timer = setTimeout(() => {
      if (cleanup) {
        cleanup();
      }
      resolve();
    }, delay);

    let onAbort = null;
    let cleanup = null;

    if (signal) {
      cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      onAbort = () => {
        cleanup();
        reject(makeAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function makeAbortError() {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Reduce a URL to a safe `declarativeNetRequest` `urlFilter`.
 * NEVER includes a query string or `#` fragment (signed URLs contain
 * `*`, `^`, `|` which break the filter parser).
 * - `'exact'`  -> `${origin}${pathname}`
 * - `'prefix'` -> `${origin}${dirPath}/`   (HLS playlists + sibling segments)
 * - `'origin'` -> `${origin}/`             (redirects / cross-path segments)
 * @param {string} url
 * @param {'exact'|'prefix'|'origin'} [scopeMode='exact']
 * @returns {string}
 */
export function stripUrlToPathFilter(url, scopeMode = 'exact') {
  let u;
  try {
    u = new URL(url);
  } catch {
    return '';
  }

  const origin = u.origin;
  if (!origin || !/^https?:/.test(origin)) {
    return '';
  }

  if (scopeMode === 'origin') {
    return `${origin}/`;
  }

  if (scopeMode === 'prefix') {
    const pathname = u.pathname;
    const lastSlash = pathname.lastIndexOf('/');
    const dirPath = lastSlash > 0 ? pathname.slice(0, lastSlash) : '';
    return `${origin}${dirPath}/`;
  }

  return `${origin}${u.pathname}`;
}

/**
 * Human-readable byte size.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const tier = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const scaled = n / Math.pow(1024, tier);
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)} ${units[tier]}`;
}

/**
 * Convenience: clamp a Range/HLS concurrency request into the supported 2..8
 * window used by DEFAULT_CONFIG.rangeConcurrency.
 * @param {number} value
 * @returns {number}
 */
export function clampConcurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return DEFAULT_CONFIG.rangeConcurrency;
  }
  return Math.max(2, Math.min(8, Math.round(n)));
}
