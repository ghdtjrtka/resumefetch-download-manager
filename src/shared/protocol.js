/**
 * ResumeFetch Download Manager — Single Source Of Truth (SSOT) protocol.
 * Frozen across Phases 02-12: NEVER rename, abbreviate or drop any symbol here.
 * Native browser ES Module. No external dependencies.
 */

export const TARGET = {
  SW: 'SW',
  OFFSCREEN: 'OFFSCREEN',
  POPUP: 'POPUP',
};

export const TASK_TYPE = {
  SINGLE_DIRECT_ARCHIVE: 'SINGLE_DIRECT_ARCHIVE', // Files/archives direct queue (limit 3)
  SINGLE_DIRECT_IMAGE: 'SINGLE_DIRECT_IMAGE',     // Batch images direct queue (limit 6)
  RANGE_SPLIT: 'RANGE_SPLIT',                     // Single large file / token-based split download (limit 2)
  HLS_STREAM: 'HLS_STREAM',                       // m3u8 / mpd streaming merge (limit 2)
};

export const TASK_STATUS = {
  QUEUED: 'QUEUED',
  PROBING: 'PROBING',
  DOWNLOADING: 'DOWNLOADING',
  PAUSED_USER: 'PAUSED_USER',
  PAUSED_TOKEN_EXPIRED: 'PAUSED_TOKEN_EXPIRED',   // 401/403 -> waiting for fresh URL
  EXPORTING: 'EXPORTING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
};

/**
 * Whitelisted request headers the extension may capture and re-inject
 * (P13). Lowercase keys only. `cookie` is deliberately absent: browser
 * cookies already travel via `credentials: 'include'`, and overriding
 * `cookie` via DNR can break SameSite/session rotation.
 */
// Only non-secret headers. Authentication stays with normal browser sessions.
export const ALLOWED_HEADER_NAMES = ['referer', 'origin'];

export const DEFAULT_CONFIG = {
  rangeConcurrency: 6,                 // Range/HLS worker count (2..8)
  chunkSizeBytes: 8 * 1024 * 1024,     // 8MB micro-chunks
  archiveQueueLimit: 3,
  imageQueueLimit: 6,
  rangeQueueLimit: 2,
  hlsQueueLimit: 2,
  maxRetries: 5,
  keepAliveIntervalMs: 20000,
  autoInterceptEnabled: false,         // Opt in to intercept throttled/large downloads
  autoInterceptMinBytes: 20 * 1024 * 1024, // 20MB threshold (P13)
  autoPopupWindow: false,              // Open/focus popup window on auto-intercept or token expiry (default off)
  excludedDomains: [],                 // lowercase hostnames skipped by auto-intercept
  useSubfolderForBatch: true,          // Organize batch downloads into a sanitized subfolder
  language: 'en',                      // UI language: 'en' | 'ko'
};

export const MSG = {
  // Popup -> SW
  CMD_GET_STATE: 'CMD_GET_STATE',                     // payload: { tabId }
  CMD_UPDATE_CONFIG: 'CMD_UPDATE_CONFIG',             // payload: { rangeConcurrency?, autoInterceptEnabled?, useSubfolderForBatch? }
  CMD_ENQUEUE_TASKS: 'CMD_ENQUEUE_TASKS',             // payload: { items: TaskInput[] }
  CMD_PAUSE_TASK: 'CMD_PAUSE_TASK',                   // payload: { taskId }
  CMD_RESUME_TASK: 'CMD_RESUME_TASK',                 // payload: { taskId }
  CMD_CANCEL_TASK: 'CMD_CANCEL_TASK',                 // payload: { taskId }
  CMD_CLEAR_FINISHED: 'CMD_CLEAR_FINISHED',           // payload: {}
  CMD_CLEAR_ALL_TASKS: 'CMD_CLEAR_ALL_TASKS',         // payload: {} (cancel + remove everything)
  CMD_UPDATE_TOKEN_URL: 'CMD_UPDATE_TOKEN_URL',       // payload: { taskId, newUrl, newHeaders? }
  CMD_SCAN_ACTIVE_TAB: 'CMD_SCAN_ACTIVE_TAB',         // payload: { tabId }
  CMD_PROBE_HLS_VARIANTS: 'CMD_PROBE_HLS_VARIANTS',   // payload: { url, headers? }
  CMD_CLEANUP_ORPHAN_OPFS: 'CMD_CLEANUP_ORPHAN_OPFS', // payload: {}
  CMD_TOGGLE_EXCLUDED_DOMAIN: 'CMD_TOGGLE_EXCLUDED_DOMAIN', // payload: { domain }
  CMD_UNLOCK_MOUSE: 'CMD_UNLOCK_MOUSE',             // payload: { tabId, mode }

  // SW -> Offscreen
  OFF_START_RANGE: 'OFF_START_RANGE',                 // payload: { task }
  OFF_START_HLS: 'OFF_START_HLS',                     // payload: { task }
  OFF_PROBE_HLS: 'OFF_PROBE_HLS',                     // payload: { url }
  OFF_ABORT_TASK: 'OFF_ABORT_TASK',                   // payload: { taskId }
  OFF_CLEANUP_BLOB: 'OFF_CLEANUP_BLOB',               // payload: { blobUrl?, opfsFileName? }
  OFF_LIST_OPFS: 'OFF_LIST_OPFS',                     // payload: {}

  // Offscreen -> SW
  EVT_RESOLVED_META: 'EVT_RESOLVED_META',             // payload: { taskId, resolvedUrl, totalSize, rangeSupported, filename? }
  EVT_PROGRESS: 'EVT_PROGRESS',                       // payload: { taskId, downloadedBytes, totalSize, newChunks, speedBps, effectiveConcurrency }
  EVT_TOKEN_EXPIRED: 'EVT_TOKEN_EXPIRED',             // payload: { taskId, httpStatus }
  EVT_READY_TO_EXPORT: 'EVT_READY_TO_EXPORT',         // payload: { taskId, blobUrl, filename, opfsFileName }
  EVT_TASK_ERROR: 'EVT_TASK_ERROR',                   // payload: { taskId, message }
  EVT_KEEP_ALIVE: 'EVT_KEEP_ALIVE',                   // payload: { activeCount }

  // SW -> Popup
  EVT_STATE_SYNC: 'EVT_STATE_SYNC',                   // payload: { tasks, config, mediaByTab }
};

export const WORKER_MSG = {
  // offscreen.js -> dl-worker.js
  START_RANGE: 'START_RANGE',
  START_HLS: 'START_HLS',
  PROBE_HLS: 'PROBE_HLS',
  ABORT_TASK: 'ABORT_TASK',
  DELETE_OPFS: 'DELETE_OPFS',
  LIST_OPFS: 'LIST_OPFS',

  // dl-worker.js -> offscreen.js
  RESOLVED_META: 'RESOLVED_META',
  PROGRESS: 'PROGRESS',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  FILE_CLOSED: 'FILE_CLOSED',                         // Guaranteed OPFS flush/close signal
  PROBE_HLS_RESULT: 'PROBE_HLS_RESULT',
  LIST_OPFS_RESULT: 'LIST_OPFS_RESULT',
  TASK_ERROR: 'TASK_ERROR',
};

/**
 * Whitelist + normalize a header bag against ALLOWED_HEADER_NAMES (P13).
 * Only lowercase whitelisted keys with non-empty trimmed string values
 * survive, capped at 6 headers.
 * @param {Object|undefined|null} input
 * @returns {Object}
 */
export function normalizeHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') {
    return out;
  }
  for (const key of ALLOWED_HEADER_NAMES) {
    const value = input[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      out[key] = value.trim().replace(/[\r\n]+/g, '');
      if (Object.keys(out).length >= 6) {
        break;
      }
    }
  }
  return out;
}

/**
 * Coerce a value to a finite, non-negative number, else fall back.
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Coerce a value to a non-empty string, else fall back.
 * @param {*} value
 * @param {string} fallback
 * @returns {string}
 */
function str(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/**
 * Build a full Task record from a partial TaskInput.
 * Missing fields are filled from DEFAULT_CONFIG and safe defaults.
 * @param {Object} input
 * @returns {Object}
 */
export function createTask(input) {
  const src = input && typeof input === 'object' ? input : {};
  const id = str(src.id, (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `t_${Date.now()}_${Math.floor(Math.random() * 1e9)}`);

  const type = Object.values(TASK_TYPE).includes(src.type)
    ? src.type
    : TASK_TYPE.SINGLE_DIRECT_ARCHIVE;

  const status = Object.values(TASK_STATUS).includes(src.status)
    ? src.status
    : TASK_STATUS.QUEUED;

  const concurrency = Math.max(1, Math.min(8, Math.round(num(src.concurrency, DEFAULT_CONFIG.rangeConcurrency))));
  const chunkSize = Math.max(256 * 1024, Math.round(num(src.chunkSize, DEFAULT_CONFIG.chunkSizeBytes)));

  const completedChunks = Array.isArray(src.completedChunks)
    ? src.completedChunks
        .map((n) => Math.round(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .sort((a, b) => a - b)
    : [];

  const concurrencyValue = num(src.effectiveConcurrency, 0);
  const effectiveConcurrency = concurrencyValue > 0
    ? Math.max(1, Math.min(8, Math.round(concurrencyValue)))
    : concurrency;

  // Why the starting concurrency is what it is: a value measured on this machine
// ('learned'), the built-in host table ('host'), or just the configured ceiling
// ('config'). Diagnostics only - the engines ignore both fields, but without
// them the popup cannot show whether a host hint was actually applied.
  const seedSource = ['learned', 'host', 'config'].includes(src.seedSource)
    ? src.seedSource
    : 'config';
  const seedNote = typeof src.seedNote === 'string' ? src.seedNote.slice(0, 120) : '';

  return {
    id,
    type,
    status,
    url: str(src.url, ''),
    resolvedUrl: typeof src.resolvedUrl === 'string' && src.resolvedUrl.length > 0 ? src.resolvedUrl : null,
    filename: str(src.filename, 'download.bin'),
    subfolder: typeof src.subfolder === 'string' ? src.subfolder : '',
    opfsFileName: `task_${id}.bin`,
    totalSize: Math.round(num(src.totalSize, 0)),
    downloadedBytes: Math.round(num(src.downloadedBytes, 0)),
    speedBps: Math.round(num(src.speedBps, 0)),
    concurrency,
    effectiveConcurrency,
    seedSource,
    seedNote,
    chunkSize,
    completedChunks,
    headers: normalizeHeaders(src.headers),
    etag: typeof src.etag === 'string' && src.etag.length > 0 ? src.etag : null,
    lastModified: typeof src.lastModified === 'string' && src.lastModified.length > 0 ? src.lastModified : null,
    dnrRuleId: Number.isInteger(src.dnrRuleId) ? src.dnrRuleId : null,
    chromeDownloadId: Number.isInteger(src.chromeDownloadId) ? src.chromeDownloadId : null,
    error: typeof src.error === 'string' && src.error.length > 0 ? src.error : null,
    createdAt: Number.isFinite(src.createdAt) ? Math.round(src.createdAt) : Date.now(),
    finishedAt: Number.isFinite(src.finishedAt) ? Math.round(src.finishedAt) : null,
  };
}

/**
 * Merge multiple header objects without overwriting non-empty values with
 * empty ones (P13). Later sources win only when the current value is absent.
 * @param {...Object} headerObjects
 * @returns {Object}
 */
export function mergeHeaders(...headerObjects) {
  const merged = {};
  for (const bag of headerObjects) {
    if (!bag || typeof bag !== 'object') {
      continue;
    }
    for (const key of Object.keys(bag)) {
      const value = bag[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        const normKey = key.toLowerCase();
        if (!(normKey in merged) || typeof merged[normKey] !== 'string' || merged[normKey].length === 0) {
          merged[normKey] = value.trim();
        }
      }
    }
  }
  return normalizeHeaders(merged);
}

/**
 * Build a MediaItem record from a partial input (sniffer / scanner output).
 * @param {Object} input
 * @returns {{ id: string, tabId: number, url: string, type: string,
 *            filename: string, contentLength: number,
 *            headers: { referer?: string, origin?: string, authorization?: string },
 *            detectedAt: number }}
 */
export function createMediaItem(input) {
  const src = input && typeof input === 'object' ? input : {};
  const allowedTypes = ['m3u8', 'mpd', 'direct', 'audio'];
  const id = str(src.id, (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `m_${Date.now()}_${Math.floor(Math.random() * 1e9)}`);

  return {
    id,
    tabId: Number.isInteger(src.tabId) ? src.tabId : -1,
    url: str(src.url, ''),
    type: allowedTypes.includes(src.type) ? src.type : 'direct',
    filename: str(src.filename, 'stream.bin'),
    contentLength: Math.round(num(src.contentLength, 0)),
    headers: normalizeHeaders(src.headers),
    detectedAt: Number.isFinite(src.detectedAt) ? Math.round(src.detectedAt) : Date.now(),
  };
}

/**
 * Wrap an action + payload for a specific message target.
 * @param {string} target  One of TARGET values.
 * @param {string} action  One of MSG keys.
 * @param {Object} payload
 * @returns {{ target: string, action: string, payload: Object }}
 */
export function buildMessage(target, action, payload = {}) {
  return { target, action, payload };
}
