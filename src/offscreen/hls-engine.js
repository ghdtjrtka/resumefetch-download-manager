/**
 * HLS / DASH parser + AES-128 decryption engine (Phase 05).
 *
 * Runs ONLY inside the Dedicated Worker. HARD RULE: `DOMParser` does NOT exist
 * in Web Workers — DASH is parsed with lightweight regex tag extraction.
 */

import { DEFAULT_CONFIG } from '../shared/protocol.js';
import { sleepWithJitter, parseRetryAfterMs } from '../shared/utils.js';
import { openOpfsSyncWriter } from './opfs-io.js';
import { TokenExpiredError } from './range-engine.js';

const DRM_PATTERNS = /widevine|fairplay|playready|uvmf|clearkey|cenc[^"]*drm/i;
const DRM_SCHEME_IDS = /https?:\/\/dash\.mp4\.org\/cbcs|urn:uuid:[0-9a-f-]{36}/i;

/**
 * Parse `KEY=VALUE,...` attribute lists from an M3U8 tag line.
 * @param {string} line
 * @returns {Object<string,string>}
 */
function parseAttributes(line) {
  const attrs = {};
  const re = /([A-Za-z0-9-]+)=("(?:[^"]|\\")*"|[^,]*)/g;
  let match;
  while ((match = re.exec(line)) !== null) {
    let value = match[2];
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\"/g, '"');
    }
    attrs[match[1].toUpperCase()] = value;
  }
  return attrs;
}

/**
 * @param {string} value
 * @returns {string}
 */
function clean(value) {
  return String(value ?? '').trim().replace(/^"|"$/g, '');
}

/**
 * Fetch a playlist/text resource. Maps 401/403 to `TokenExpiredError`.
 * @param {string} url
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ text: string, finalUrl: string }>}
 */
async function fetchText(url, signal) {
  const res = await fetch(url, { credentials: 'include', redirect: 'follow', signal: signal ?? undefined });

  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel?.().catch(() => {});
    throw new TokenExpiredError(res.status);
  }
  if (res.status >= 400) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status} while fetching playlist ${url}`);
  }

  const text = await res.text();
  return { text, finalUrl: res.url || url };
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeMpd(text) {
  return /<MPD[\s>]/i.test(text);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeMaster(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

/**
 * Parse an M3U8 media playlist into an ordered segment plan.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{ isLive: boolean, mediaSequence: number, suggestedExt: string,
 *            initSegment: { url: string, byterange: { start:number,end:number }|null }|null,
 *            segments: Array<{ url: string, byterange: {start:number,end:number}|null,
 *                              key: { method: string, uri: string|null, iv: string|null } }>,
 *            audioTracks: Array<{ groupId: string, name: string, language: string, url: string }> }}
 */
function parseM3u8Media(text, baseUrl) {
  if (DRM_PATTERNS.test(text) || /METHOD=SAMPLE-AES/i.test(text)) {
    throw new Error('UNSUPPORTED_DRM_STREAM');
  }

  const lines = text.split(/\r?\n/);
  const segments = [];
  const audioTracks = [];
  let mediaSequence = 0;
  let suggestedExt = '.ts';
  let initSegment = null;
  let currentKey = { method: 'NONE', uri: null, iv: null };
  let pendingInf = false;
  let pendingRange = null;
  let prevByteRangeEnd = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = clean(attrs.METHOD || 'NONE').toUpperCase();
      const keyformat = clean(attrs.KEYFORMAT || 'identity').toLowerCase();
      if (method !== 'NONE' && method !== 'AES-128') {
        throw new Error('UNSUPPORTED_DRM_STREAM');
      }
      if (keyformat && keyformat !== 'identity' && DRM_PATTERNS.test(keyformat)) {
        throw new Error('UNSUPPORTED_DRM_STREAM');
      }
      currentKey = {
        method,
        uri: attrs.URI ? new URL(clean(attrs.URI), baseUrl).href : null,
        iv: attrs.IV ? clean(attrs.IV) : null,
      };
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initSegment = { url: new URL(clean(attrs.URI), baseUrl).href, byterange: parseByteRange(attrs.BYTERANGE, -1) };
        suggestedExt = '.mp4';
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const type = clean(attrs.TYPE || '').toUpperCase();
      if (type === 'AUDIO' && attrs.URI) {
        audioTracks.push({
          groupId: clean(attrs['GROUP-ID'] || ''),
          name: clean(attrs.NAME || ''),
          language: clean(attrs.LANGUAGE || attrs.LANG || ''),
          url: new URL(clean(attrs.URI), baseUrl).href,
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), prevByteRangeEnd);
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      pendingInf = true;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // A bare URI line: it is a segment when preceded by #EXTINF, or when the
    // playlist is a bare-segment list (no #EXTINF at all).
    if (pendingInf || segments.length > 0 || initSegment !== null || mediaSequence > 0) {
      if (pendingRange) {
        prevByteRangeEnd = pendingRange.end;
      }
      segments.push({
        url: new URL(line, baseUrl).href,
        byterange: pendingRange,
        key: currentKey,
      });
      pendingInf = false;
      pendingRange = null;
    }
  }

  return {
    isLive: !/#EXT-X-ENDLIST/i.test(text),
    mediaSequence,
    suggestedExt,
    initSegment,
    segments,
    audioTracks,
  };
}

/**
 * `length[@offset]` -> `{ start, end }` (inclusive byte range) or null.
 * When `@offset` is omitted (RFC 8216), starts at `prevEnd + 1`.
 * @param {string|undefined} value
 * @param {number} [prevEnd=-1]
 * @returns {{ start: number, end: number }|null}
 */
function parseByteRange(value, prevEnd = -1) {
  const v = clean(value);
  if (v.length === 0) {
    return null;
  }
  const parts = v.split('@');
  const length = parseInt(parts[0], 10);
  if (!Number.isFinite(length) || length <= 0) {
    return null;
  }
  let offset;
  if (parts.length > 1 && parts[1].trim().length > 0) {
    offset = parseInt(parts[1], 10);
  } else if (prevEnd >= 0) {
    offset = prevEnd + 1;
  } else {
    return null;
  }
  if (!Number.isFinite(offset) || offset < 0) {
    return null;
  }
  return { start: offset, end: offset + length - 1 };
}

/**
 * Parse a master playlist: variants + separate audio renditions.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{ variants: Array<{ bandwidth:number, resolution:string, audioGroup?:string, url:string }>,
 *            audioTracks: Array<{ groupId:string, name:string, language:string, url:string }> }}
 */
function parseM3u8Master(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const audioTracks = [];
  let pendingStream = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      pendingStream = {
        bandwidth: parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
        resolution: clean(attrs.RESOLUTION || ''),
        url: '',
      };
      const audioGroup = clean(attrs.AUDIO || '');
      if (audioGroup.length > 0) {
        pendingStream.audioGroup = audioGroup;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const type = clean(attrs.TYPE || '').toUpperCase();
      if (type === 'AUDIO' && attrs.URI) {
        audioTracks.push({
          groupId: clean(attrs['GROUP-ID'] || ''),
          name: clean(attrs.NAME || ''),
          language: clean(attrs.LANGUAGE || attrs.LANG || ''),
          url: new URL(clean(attrs.URI), baseUrl).href,
        });
      }
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    if (pendingStream) {
      pendingStream.url = new URL(line, baseUrl).href;
      variants.push(pendingStream);
      pendingStream = null;
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return { variants, audioTracks };
}

/**
 * Parse ISO 8601 duration (`PT1H2M3.5S` or `P0DT...`) to seconds.
 * @param {string} value
 * @returns {number}
 */
function parseIsoDurationSec(value) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    clean(value),
  );
  if (!m) {
    return 0;
  }
  const days = parseFloat(m[1] || '0') || 0;
  const hours = parseFloat(m[2] || '0') || 0;
  const mins = parseFloat(m[3] || '0') || 0;
  const secs = parseFloat(m[4] || '0') || 0;
  return days * 86400 + hours * 3600 + mins * 60 + secs;
}

/**
 * Read an XML attribute from an attribute string.
 * @param {string} attrsRaw
 * @param {string} name
 * @returns {string}
 */
function xmlAttr(attrsRaw, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const found = re.exec(attrsRaw || '');
  return found ? (found[1] !== undefined ? found[1] : found[2]) : '';
}

/**
 * Substitute DASH SegmentTemplate tokens (`$RepresentationID$`, `$Bandwidth$`,
 * `$Number$`, `$Number%0Nd$`, `$Time$`, `$Time%0Nd$`, `$$`).
 * @param {string} template
 * @param {{ id: string, bandwidth: number, number?: number, time?: number }} vars
 * @returns {string}
 */
function expandDashTemplate(template, vars) {
  return String(template || '').replace(/\$([A-Za-z0-9_]+)?(?:%0(\d+)d)?\$|\$\$/g, (full, key, pad) => {
    if (full === '$$') {
      return '$';
    }
    let val;
    if (key === 'RepresentationID') {
      val = vars.id ?? '';
    } else if (key === 'Bandwidth') {
      val = vars.bandwidth ?? 0;
    } else if (key === 'Number') {
      val = vars.number ?? 0;
    } else if (key === 'Time') {
      val = vars.time ?? 0;
    } else {
      return full;
    }
    let text = String(val);
    if (pad) {
      const width = parseInt(pad, 10) || 0;
      if (width > text.length) {
        text = text.padStart(width, '0');
      }
    }
    return text;
  });
}

/**
 * Extract `<BaseURL>` directly inside a scope before child tags start.
 * @param {string} xmlFragment
 * @param {string} parentBase
 * @returns {string}
 */
function resolveScopedBaseUrl(xmlFragment, parentBase) {
  const head = String(xmlFragment || '').split(/<(?:Period|AdaptationSet|Representation)\b/i)[0];
  const m = /<BaseURL\b[^>]*>([^<]*)<\/BaseURL>/i.exec(head);
  if (!m) {
    return parentBase;
  }
  try {
    return new URL(clean(m[1]), parentBase).href;
  } catch {
    return parentBase;
  }
}

/**
 * Extract a `<SegmentTemplate>` block from an AdaptationSet or Representation body.
 * @param {string} body
 * @returns {{ attrsRaw: string, inner: string }|null}
 */
function extractSegmentTemplate(body) {
  const head = String(body || '').split(/<Representation\b/i)[0];
  const m = /<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i.exec(head);
  if (!m) {
    return null;
  }
  return { attrsRaw: m[1] || '', inner: m[2] || '' };
}

/**
 * Expand a `<SegmentTemplate>` for a Representation into `{ initUrl, urls }`.
 * @param {{ attrsRaw: string, inner: string }} tpl
 * @param {{ id: string, bandwidth: number, repBase: string, mpdDurationSec: number }} ctx
 * @returns {{ initUrl: string|null, urls: string[] }}
 */
function expandSegmentTemplate(tpl, ctx) {
  const initTpl = xmlAttr(tpl.attrsRaw, 'initialization');
  const mediaTpl = xmlAttr(tpl.attrsRaw, 'media');
  const timescale = parseInt(xmlAttr(tpl.attrsRaw, 'timescale'), 10) || 1;
  const duration = parseInt(xmlAttr(tpl.attrsRaw, 'duration'), 10) || 0;
  const startNumber = parseInt(xmlAttr(tpl.attrsRaw, 'startNumber'), 10);
  const firstNum = Number.isFinite(startNumber) ? startNumber : 1;

  const initUrl = initTpl
    ? new URL(expandDashTemplate(initTpl, { id: ctx.id, bandwidth: ctx.bandwidth }), ctx.repBase).href
    : null;

  const urls = [];
  if (!mediaTpl) {
    return { initUrl, urls };
  }

  const MAX_DASH_SEGMENTS = 20000;
  const timelineMatch = /<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i.exec(tpl.inner);
  if (timelineMatch) {
    const sRe = /<S\b([^>]*)\/?>/gi;
    let s;
    let curTime = 0;
    let curNum = firstNum;
    while ((s = sRe.exec(timelineMatch[1])) !== null && urls.length < MAX_DASH_SEGMENTS) {
      const sAttrs = s[1];
      const tVal = xmlAttr(sAttrs, 't');
      if (tVal !== '') {
        curTime = Number(tVal) || 0;
      }
      const dVal = Number(xmlAttr(sAttrs, 'd')) || 0;
      const rRaw = parseInt(xmlAttr(sAttrs, 'r'), 10);
      const repeat = Number.isFinite(rRaw) && rRaw > 0 ? rRaw : 0;
      for (let i = 0; i <= repeat && urls.length < MAX_DASH_SEGMENTS; i += 1) {
        const rel = expandDashTemplate(mediaTpl, {
          id: ctx.id,
          bandwidth: ctx.bandwidth,
          number: curNum,
          time: curTime,
        });
        urls.push(new URL(rel, ctx.repBase).href);
        curTime += dVal;
        curNum += 1;
      }
    }
    return { initUrl, urls };
  }

  if (duration > 0 && ctx.mpdDurationSec > 0) {
    const count = Math.min(
      MAX_DASH_SEGMENTS,
      Math.max(1, Math.ceil((ctx.mpdDurationSec * timescale) / duration)),
    );
    for (let i = 0; i < count; i += 1) {
      const rel = expandDashTemplate(mediaTpl, {
        id: ctx.id,
        bandwidth: ctx.bandwidth,
        number: firstNum + i,
        time: i * duration,
      });
      urls.push(new URL(rel, ctx.repBase).href);
    }
  }

  return { initUrl, urls };
}

/**
 * Minimal non-DRM DASH support: BaseURL, SegmentList/SegmentURL, and
 * SegmentTemplate (`$Number$`/`$Time$` + `SegmentTimeline`), selecting the
 * highest-bandwidth video Representation.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{ segments: Array<{ url: string, byterange: null, key: { method:'NONE', uri:null, iv:null } }>,
 *            initSegment: { url: string, byterange: null }|null,
 *            variants: Array<{ bandwidth:number, resolution:string, url:string }>,
 *            audioTracks: Array<{ groupId:string, name:string, language:string, url:string }>,
 *            isLive: boolean }}
 */
function parseMpd(text, baseUrl) {
  if (DRM_PATTERNS.test(text) || /<ContentProtection[^>]*>(?:(?!<\/ContentProtection>).)*?(?:widevine|playready|fairplay)/is.test(text)) {
    throw new Error('UNSUPPORTED_DRM_STREAM');
  }
  if (/<ContentProtection/i.test(text) && DRM_SCHEME_IDS.test(text)) {
    throw new Error('UNSUPPORTED_DRM_STREAM');
  }

  const isLive = /type\s*=\s*["']dynamic["']/i.test(text);
  const mpdTag = /<MPD\b([^>]*)>/i.exec(text);
  const mpdDurationSec = mpdTag ? parseIsoDurationSec(xmlAttr(mpdTag[1], 'mediaPresentationDuration')) : 0;

  let rootBase = resolveScopedBaseUrl(text, baseUrl);
  const periodMatch = /<Period\b([^>]*)>([\s\S]*?)<\/Period>/i.exec(text);
  if (periodMatch) {
    rootBase = resolveScopedBaseUrl(periodMatch[2], rootBase);
  }

  const blocks = [];

  const collectRep = (attrsRaw, body, inherited) => {
    const id = xmlAttr(attrsRaw, 'id');
    const bandwidth = parseInt(xmlAttr(attrsRaw, 'bandwidth'), 10) || 0;
    const width = parseInt(xmlAttr(attrsRaw, 'width'), 10) || inherited.width || 0;
    const height = parseInt(xmlAttr(attrsRaw, 'height'), 10) || inherited.height || 0;
    const resolution = width > 0 && height > 0 ? `${width}x${height}` : '';
    const mimeType = xmlAttr(attrsRaw, 'mimeType') || inherited.mimeType || '';
    const repBase = resolveScopedBaseUrl(body, inherited.base);

    const repTpl = extractSegmentTemplate(body);
    const activeTpl = repTpl && inherited.tpl
      ? {
          attrsRaw: `${inherited.tpl.attrsRaw} ${repTpl.attrsRaw}`,
          inner: repTpl.inner || inherited.tpl.inner,
        }
      : (repTpl || inherited.tpl);

    let initUrl = null;
    const urls = [];

    if (activeTpl) {
      const expanded = expandSegmentTemplate(activeTpl, {
        id,
        bandwidth,
        repBase,
        mpdDurationSec,
      });
      initUrl = expanded.initUrl;
      urls.push(...expanded.urls);
    }

    if (urls.length === 0) {
      const initMatch = /<Initialization\b[^>]*sourceURL\s*=\s*["']([^"']+)["']/i.exec(body);
      if (initMatch) {
        initUrl = new URL(clean(initMatch[1]), repBase).href;
      }

      const segRe = /<SegmentURL\b[^>]*media\s*=\s*["']([^"']+)["']/gi;
      let s;
      while ((s = segRe.exec(body)) !== null) {
        urls.push(new URL(clean(s[1]), repBase).href);
      }

      if (urls.length === 0) {
        const baseURL = /<BaseURL\b[^>]*>([^<]*)<\/BaseURL>/i.exec(body);
        if (baseURL) {
          urls.push(new URL(clean(baseURL[1]), repBase).href);
        }
      }
    }

    if (urls.length > 0) {
      blocks.push({ bandwidth, resolution, mimeType, initUrl, urls });
    }
  };

  const adaptRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let a;
  let matchedAdaptation = false;
  while ((a = adaptRe.exec(text)) !== null) {
    matchedAdaptation = true;
    const aAttrs = a[1];
    const aBody = a[2];
    const inherited = {
      mimeType: xmlAttr(aAttrs, 'mimeType') || xmlAttr(aAttrs, 'contentType'),
      width: parseInt(xmlAttr(aAttrs, 'width'), 10) || 0,
      height: parseInt(xmlAttr(aAttrs, 'height'), 10) || 0,
      base: resolveScopedBaseUrl(aBody, rootBase),
      tpl: extractSegmentTemplate(aBody),
    };

    const repRe = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let r;
    while ((r = repRe.exec(aBody)) !== null) {
      collectRep(r[1], r[2] || '', inherited);
    }
  }

  if (!matchedAdaptation) {
    const repRe = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let r;
    while ((r = repRe.exec(text)) !== null) {
      collectRep(r[1], r[2] || '', { mimeType: '', width: 0, height: 0, base: rootBase, tpl: null });
    }
  }

  if (blocks.length === 0) {
    throw new Error('DASH_NO_PROGRESSIVE_REPRESENTATION');
  }

  const videoLike = blocks.filter((b) => !/audio/i.test(b.mimeType));
  const chosen = (videoLike.length > 0 ? videoLike : blocks).sort((a, b) => b.bandwidth - a.bandwidth)[0];

  const segments = chosen.urls.map((url) => ({
    url,
    byterange: null,
    key: { method: 'NONE', uri: null, iv: null },
  }));

  const variants = blocks
    .filter((b) => !/audio/i.test(b.mimeType))
    .map((b) => ({ bandwidth: b.bandwidth, resolution: b.resolution, url: b.urls[0] }))
    .sort((a, b) => b.bandwidth - a.bandwidth);

  const audioTracks = blocks
    .filter((b) => /audio/i.test(b.mimeType))
    .map((b) => ({ groupId: 'dash-audio', name: b.mimeType, language: '', url: b.urls[0] }));

  return {
    segments,
    initSegment: chosen.initUrl ? { url: chosen.initUrl, byterange: null } : null,
    variants,
    audioTracks,
    isLive,
  };
}

/**
 * Fetch + cache a raw AES-128 key as a CryptoKey.
 * @param {string} keyUri
 * @param {Map<string, CryptoKey>} cache
 * @param {AbortSignal|null} signal
 * @returns {Promise<CryptoKey>}
 */
async function getCryptoKey(keyUri, cache, signal) {
  const cached = cache.get(keyUri);
  if (cached) {
    return cached;
  }

  const res = await fetch(keyUri, { credentials: 'include', redirect: 'follow', signal: signal ?? undefined });
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel?.().catch(() => {});
    throw new TokenExpiredError(res.status);
  }
  if (res.status >= 400) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status} while fetching key ${keyUri}`);
  }

  const raw = new Uint8Array(await res.arrayBuffer());
  if (raw.byteLength !== 16) {
    throw new Error(`Invalid AES-128 key length: ${raw.byteLength}`);
  }

  const cryptoKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
  cache.set(keyUri, cryptoKey);
  return cryptoKey;
}

/**
 * RFC 8216 IV rule: explicit `IV=0x...` wins; otherwise the media sequence
 * number of the segment as a 128-bit big-endian integer (upper 8 bytes zero).
 * @param {string|null} ivAttr
 * @param {number} absoluteSequence
 * @returns {Uint8Array}
 */
function buildIv(ivAttr, absoluteSequence) {
  if (ivAttr) {
    const hex = clean(ivAttr).replace(/^0x/i, '');
    if (/^[0-9a-f]{32}$/i.test(hex)) {
      const bytes = new Uint8Array(16);
      for (let i = 0; i < 16; i += 1) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return bytes;
    }
  }

  const bytes = new Uint8Array(16);
  let value = BigInt(absoluteSequence);
  for (let i = 15; i >= 8; i -= 1) {
    bytes[i] = Number(value & 0xFFn);
    value >>= 8n;
  }
  return bytes;
}

/**
 * Fetch one segment (honouring BYTERANGE) and decrypt it when required.
 * @returns {Promise<Uint8Array>}
 */
/**
 * Rate-limit error raised on HTTP 429/503/509 during segment fetch.
 */
class RateLimitError extends Error {
  constructor(status, retryAfterMs = 0) {
    super(`RETRYABLE_HTTP_${status}`);
    this.name = 'RateLimitError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** 20,000ms inactivity threshold for the stalled-socket watchdog. */
const STALL_TIMEOUT_MS = 20000;

/** Give up a segment after this many consecutive rate-limit (429/503/509) responses. */
const MAX_THROTTLE_RETRIES = 25;

/** Quiet period required before AIMD grows concurrency back up by one. */
const CONCURRENCY_PROBE_MS = 15000;

/**
 * Fetch + decrypt a single media segment with a per-attempt 20s stalled-socket
 * watchdog. Maps 401/403 to `TokenExpiredError` and 429/503/509 to
 * `RateLimitError`.
 * @param {Object} segment
 * @param {number} absoluteSequence
 * @param {Map} keyCache
 * @param {AbortSignal|null} signal
 * @returns {Promise<Uint8Array>}
 */
async function fetchSegment(segment, absoluteSequence, keyCache, signal) {
  const headers = {};
  if (segment.byterange) {
    headers.Range = `bytes=${segment.byterange.start}-${segment.byterange.end}`;
  }

  // Per-attempt abort controller: the stalled-socket watchdog aborts this
  // controller; user Pause/Cancel aborts the outer signal (forwarded here).
  const innerController = new AbortController();
  let detach = () => {};
  if (signal) {
    if (signal.aborted) {
      innerController.abort();
    } else {
      const onAbort = () => innerController.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      detach = () => signal.removeEventListener('abort', onAbort);
    }
  }

  let stallTimer = null;
  let stalled = false;
  const resetStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    stallTimer = setTimeout(() => {
      stalled = true;
      innerController.abort();
    }, STALL_TIMEOUT_MS);
  };

  try {
    resetStallTimer();

    const res = await fetch(segment.url, {
      credentials: 'include',
      redirect: 'follow',
      headers,
      signal: innerController.signal,
    });

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {});
      throw new TokenExpiredError(res.status);
    }
    if (res.status === 429 || res.status === 503 || res.status === 509) {
      await res.body?.cancel?.().catch(() => {});
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      throw new RateLimitError(res.status, retryAfterMs);
    }
    if (res.status >= 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status} while fetching segment`);
    }

    // Stream-read the body so the stall watchdog resets on every byte chunk.
    const reader = res.body?.getReader?.();
    if (!reader) {
      throw new Error('EMPTY_SEGMENT_BODY');
    }

    const parts = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      resetStallTimer();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        parts.push(value);
        size += value.byteLength;
      }
    }

    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }

    const key = segment.key;
    if (key && key.method === 'AES-128' && key.uri) {
      const cryptoKey = await getCryptoKey(key.uri, keyCache, signal);
      const iv = buildIv(key.iv, absoluteSequence);
      const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, bytes);
      return new Uint8Array(plain);
    }

    return bytes;
  } catch (err) {
    // Stall watchdog fired: convert to a retryable error (not a user cancel).
    if (stalled && err && err.name === 'AbortError') {
      throw new Error('STALLED_SEGMENT');
    }
    throw err;
  } finally {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    detach();
  }
}

/**
 * Probe a stream URL: master variants, separate audio renditions, live flag.
 * @param {string} url
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ isMaster: boolean, isLive: boolean, isMpd: boolean,
 *            variants: Array<{ bandwidth:number, resolution:string, audioGroup?:string, url:string }>,
 *            audioTracks: Array<{ groupId:string, name:string, language:string, url:string }> }>}
 */
export async function probeHlsVariants(url, signal) {
  const fetched = await fetchText(url, signal);
  const { text } = fetched;
  const baseUrl = fetched.finalUrl;

  if (looksLikeMpd(text)) {
    const mpd = parseMpd(text, baseUrl);
    return {
      isMaster: false,
      isLive: mpd.isLive,
      isMpd: true,
      variants: mpd.variants,
      audioTracks: mpd.audioTracks,
    };
  }

  if (looksLikeMaster(text)) {
    const master = parseM3u8Master(text, baseUrl);
    let isLive = false;

    if (master.variants.length > 0) {
      try {
        const media = await fetchText(master.variants[0].url, signal);
        isLive = !/#EXT-X-ENDLIST/i.test(media.text);
      } catch {
        isLive = false;
      }
    }

    return {
      isMaster: true,
      isLive,
      isMpd: false,
      variants: master.variants,
      audioTracks: master.audioTracks,
    };
  }

  const media = parseM3u8Media(text, baseUrl);
  return {
    isMaster: false,
    isLive: media.isLive,
    isMpd: false,
    variants: [],
    audioTracks: media.audioTracks,
  };
}

/**
 * Download and merge a non-DRM VOD stream into a single OPFS file.
 *
 * @param {Object} task
 * @param {{ onResolvedMeta: (meta: Object) => void,
 *          onProgress: (stats: Object) => void }} callbacks
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ suggestedExt: '.ts'|'.mp4', segmentCount: number }>}
 */
export async function runHlsDownload(task, callbacks, signal) {
  const playlist = await fetchText(task.resolvedUrl || task.url, signal);
  let baseUrl = playlist.finalUrl;
  let text = playlist.text;

  if (looksLikeMpd(text)) {
    const mpd = parseMpd(text, baseUrl);
    if (mpd.isLive) {
      throw new Error('LIVE_STREAM_NOT_SUPPORTED');
    }
    return mergeSegments(task, mpd.segments, 0, '.mp4', callbacks, signal, mpd.initSegment || null);
  }

  if (looksLikeMaster(text)) {
    const master = parseM3u8Master(text, baseUrl);
    if (master.variants.length === 0) {
      throw new Error('NO_VARIANTS_IN_MASTER_PLAYLIST');
    }
    const best = master.variants[0];
    const variantFetch = await fetchText(best.url, signal);
    baseUrl = variantFetch.finalUrl;
    text = variantFetch.text;
  }

  const media = parseM3u8Media(text, baseUrl);

  if (media.isLive) {
    throw new Error('LIVE_STREAM_NOT_SUPPORTED');
  }
  if (media.segments.length === 0) {
    throw new Error('NO_SEGMENTS_IN_PLAYLIST');
  }

  return mergeSegments(task, media.segments, media.mediaSequence, media.suggestedExt, callbacks, signal, media.initSegment);
}

/**
 * Ordered sliding-window merge with resume support.
 * @param {Object} task
 * @param {Array} segments
 * @param {number} mediaSequence
 * @param {string} suggestedExt
 * @param {Object} callbacks
 * @param {AbortSignal|null} signal
 * @param {{url:string,byterange:Object|null}|null} initSegment
 */
async function mergeSegments(task, segments, mediaSequence, suggestedExt, callbacks, signal, initSegment = null) {
  const total = segments.length;
  const ceilingConcurrency = Math.max(1, Math.min(8, Math.round(task.concurrency || DEFAULT_CONFIG.rangeConcurrency)));
  const startConcurrency = Math.max(1, Math.min(ceilingConcurrency, Math.round(task.effectiveConcurrency || ceilingConcurrency)));
  // Adaptive AIMD: dials down on 429/503/509 (min 1), climbs back to the ceiling.
  let effectiveConcurrency = startConcurrency;
  let globalThrottleUntil = 0;
  // Timestamps that gate the additive-increase (grow back) side of AIMD.
  let lastThrottleAt = 0;
  let lastIncreaseAt = 0;
  const MAX_BUFFERED = ceilingConcurrency * 2;

  const completed = Array.isArray(task.completedChunks) ? task.completedChunks.slice() : [];
  const startIndex = completed.length;
  /** Segments already reported to the background (see reportProgress). */
  let reportedCount = completed.length;
  const keyCache = new Map();

  const writer = await openOpfsSyncWriter(task.opfsFileName);

  let nextWriteIndex = startIndex;
  const readyBuffer = new Map();

  let downloadedBytes = 0;
  const tracker = { samples: [] };

  const pushSample = (bytes) => {
    const t = Date.now();
    tracker.samples.push({ t, bytes });
    while (tracker.samples.length > 2 && t - tracker.samples[0].t > 6000) {
      tracker.samples.shift();
    }
  };

  const speedOf = () => {
    const s = tracker.samples;
    if (s.length < 2) {
      return 0;
    }
    const dt = (s[s.length - 1].t - s[0].t) / 1000;
    if (dt <= 0.05) {
      return 0;
    }
    const db = s[s.length - 1].bytes - s[0].bytes;
    return db > 0 ? Math.round(db / dt) : 0;
  };

  const drain = async () => {
    while (readyBuffer.has(nextWriteIndex)) {
      const bytes = readyBuffer.get(nextWriteIndex);
      await writer.append(bytes);
      readyBuffer.delete(nextWriteIndex);
      downloadedBytes += bytes.byteLength;
      completed.push(nextWriteIndex);
      nextWriteIndex += 1;
    }
  };

  let lastProgressAt = 0;

  const reportProgress = () => {
    // Segments are appended strictly in order, so a count is enough to describe
    // what the background has not seen yet: the whole array every time is
    // O(segments) per message on long playlists.
    const fresh = reportedCount === completed.length
      ? []
      : completed.slice(reportedCount);
    reportedCount = completed.length;
    callbacks.onProgress({
      taskId: task.id,
      downloadedBytes,
      totalSize: 0,
      newChunks: fresh,
      speedBps: speedOf(),
      effectiveConcurrency,
    });
    pushSample(downloadedBytes);
    lastProgressAt = Date.now();
  };

  try {
    if (startIndex === 0) {
      await writer.truncate(0);
      if (initSegment) {
        const initBytes = await fetchSegment(
          { url: initSegment.url, byterange: initSegment.byterange, key: { method: 'NONE', uri: null, iv: null } },
          0,
          keyCache,
          signal,
        );
        await writer.append(initBytes);
        downloadedBytes += initBytes.byteLength;
      }
    } else {
      // Resume: keep existing OPFS bytes and continue appending in order.
      downloadedBytes = writer.getSize();
    }

    callbacks.onResolvedMeta({
      taskId: task.id,
      resolvedUrl: task.resolvedUrl || task.url,
      totalSize: 0,
      rangeSupported: true,
      filename: task.filename,
      segmentCount: total,
      effectiveConcurrency: startConcurrency,
    });

    const pending = [];
    for (let i = startIndex; i < total; i += 1) {
      pending.push(i);
    }

    let activeWorkers = 0;

    const runWorker = async () => {
      activeWorkers += 1;
      try {
        while (true) {
          if (signal && signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          if (activeWorkers > effectiveConcurrency) {
            // Park rather than exit: the slot is released while waiting, so the
            // pool can grow back (additive increase) if the host calms down.
            activeWorkers -= 1;
            try {
              await sleepWithJitter(1, 1000, 2000, signal);
            } finally {
              activeWorkers += 1;
            }
            if (signal && signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            continue;
          }

          if (globalThrottleUntil > Date.now()) {
            await sleepWithJitter(1, Math.max(0, globalThrottleUntil - Date.now()), Math.max(0, globalThrottleUntil - Date.now()), signal);
            continue;
          }

          if (pending.length === 0) {
            return;
          }

          const idx = pending.shift();

          // Backpressure: never let the in-order buffer run more than
          // MAX_BUFFERED segments ahead of the writer.
          while (idx - nextWriteIndex >= MAX_BUFFERED) {
            await sleepWithJitter(1, 50, 200, signal);
          }

          let attempt = 0;
          let bytes = null;
          let rateLimited = false;
          let throttleHits = 0;

          while (true) {
            try {
              bytes = await fetchSegment(segments[idx], mediaSequence + idx, keyCache, signal);
              break;
            } catch (err) {
              if (err instanceof TokenExpiredError) {
                throw err;
              }
              if (err && err.name === 'AbortError') {
                throw err;
              }
              if (err instanceof RateLimitError) {
                throttleHits += 1;
                if (throttleHits > MAX_THROTTLE_RETRIES) {
                  throw err;
                }
                // AIMD: halve concurrency (floor 1), share a throttle pause.
                effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2));
                lastThrottleAt = Date.now();
                const waitMs = err.retryAfterMs > 0 ? err.retryAfterMs : 2500;
                globalThrottleUntil = Math.max(globalThrottleUntil, Date.now() + waitMs);
                pending.unshift(idx);
                rateLimited = true;
                await sleepWithJitter(1, Math.max(0, globalThrottleUntil - Date.now()), Math.max(0, globalThrottleUntil - Date.now()), signal);
                break;
              }
              const retryable = err instanceof TypeError || /^(RETRYABLE_HTTP_|EMPTY_SEGMENT_BODY|STALLED_SEGMENT)/.test(err.message || '');
              attempt += 1;
              if (!retryable || attempt > DEFAULT_CONFIG.maxRetries) {
                throw err;
              }
              await sleepWithJitter(attempt, 1500, 30000, signal);
            }
          }

          if (rateLimited) {
            continue;
          }

          readyBuffer.set(idx, bytes);
          await drain();

          // Additive increase: grow back towards the ceiling once the host has
          // stopped pushing back.
          const now = Date.now();
          if (
            effectiveConcurrency < ceilingConcurrency
            && now - lastThrottleAt > CONCURRENCY_PROBE_MS
            && now - lastIncreaseAt > CONCURRENCY_PROBE_MS
          ) {
            effectiveConcurrency = Math.min(ceilingConcurrency, effectiveConcurrency + 1);
            lastIncreaseAt = now;
          }

          if (Date.now() - lastProgressAt >= 300) {
            reportProgress();
          }
        }
      } finally {
        activeWorkers -= 1;
      }
    };

    const workers = [];
    const workerCount = Math.min(ceilingConcurrency, Math.max(1, pending.length));
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    reportProgress();
  } finally {
    await writer.flushAndClose();
  }

  return { suggestedExt, segmentCount: total };
}
