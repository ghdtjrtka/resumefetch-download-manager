/**
 * Queue manager, persistence and orphan OPFS GC (Phase 08).
 *
 * Owns every Task record, the per-category concurrency semaphore, the
 * declarativeNetRequest rules that make hotlink-protected hosts cooperate, the
 * `chrome.downloads` bookkeeping, and the token-expiry -> fresh-URL resume
 * path. Nothing here deletes OPFS bytes on a 401/403 or a user pause: resume
 * MUST keep them.
 */

import {
  TASK_TYPE,
  TASK_STATUS,
  MSG,
  DEFAULT_CONFIG,
  createTask,
  mergeHeaders,
} from '../shared/protocol.js';
import { sanitizeRelativePath, clampConcurrency } from '../shared/utils.js';
import { lookupHostHint } from '../shared/host-profiles.js';
import { registerHeaderRule, removeHeaderRule, clearAllSessionRules } from './header-rules.js';
import { ensureSnifferLoaded, getSniffedHeaders, getMediaForTab, getKnownTabIds } from './net-sniffer.js';

const ACTIVE_STATUSES = [
  TASK_STATUS.PROBING,
  TASK_STATUS.DOWNLOADING,
  TASK_STATUS.EXPORTING,
];

const FINISHED_STATUSES = [TASK_STATUS.COMPLETED, TASK_STATUS.FAILED];

/** Finished cards older than this are dropped on startup (history, not work). */
const FINISHED_RETENTION_MS = 12 * 60 * 60 * 1000;

/** Hard cap on how many finished cards survive a restart. */
const FINISHED_MAX_KEPT = 30;

const QUEUE_LIMITS = {
  [TASK_TYPE.SINGLE_DIRECT_ARCHIVE]: 'archiveQueueLimit',
  [TASK_TYPE.SINGLE_DIRECT_IMAGE]: 'imageQueueLimit',
  [TASK_TYPE.RANGE_SPLIT]: 'rangeQueueLimit',
  [TASK_TYPE.HLS_STREAM]: 'hlsQueueLimit',
};

/** @type {Map<string, Object>} */
const tasks = new Map();

/** @type {Map<number, { taskId: string, blobUrl?: string, opfsFileName?: string, dnrRuleId: number|null }>} */
const downloadMap = new Map();

/** @type {Object} */
let config = { ...DEFAULT_CONFIG };

/**
 * Learned per-host connection ceilings: hostname -> { c, t, n }.
 *
 * A host that rate-limited us at 6 connections will very likely do it again
 * on the next file. Remembering the last value that actually survived lets the
 * next task start near the optimum instead of re-running the whole
 * throttle dance from the top.
 * @type {Object<string, { c: number, t: number, n: number }>}
 */
let hostProfiles = {};

/** Keeps the learned table bounded. */
const HOST_PROFILE_MAX = 200;

/** @type {Map<string, number>} taskId -> lowest concurrency the engine reached */
const observedMinConcurrency = new Map();

/** @type {Promise<void>|null} */
let initPromise = null;

/** @type {ReturnType<typeof setTimeout>|null} */
let persistTimer = null;

/** Guards the coalesced queue pump scheduled from setStatus(). */
let pumpScheduled = false;

/** @type {ReturnType<typeof setTimeout>|null} */
let notifyTimer = null;

/** @type {(action: string, payload: Object) => Promise<Object>} */
let sendToOffscreen = null;

/** @type {(snapshot: Object) => void} */
let broadcastState = null;

/** @type {(reason: string, task: Object) => void} */
let onAutoPopupTrigger = null;

/**
 * Fallback intercept-loop guard (P15): URLs we hand to `chrome.downloads`
 * ourselves must never be re-intercepted by `downloads.onCreated`. TTL 20s.
 * @type {Map<string, number>} url -> expiresAtMs
 */
const bypassInterceptUrls = new Map();

/** TTL for a bypass entry (ms). */
const BYPASS_TTL_MS = 20000;

/**
 * @param {string} url
 * @returns {boolean} true when `url` is currently bypassed (and not expired).
 */
function shouldBypassIntercept(url) {
  if (!url) {
    return false;
  }
  const now = Date.now();
  const hit = bypassInterceptUrls.get(url);
  if (hit !== undefined) {
    if (hit > now) {
      return true;
    }
    bypassInterceptUrls.delete(url);
  }
  // Prune expired entries opportunistically.
  for (const [key, expiresAt] of bypassInterceptUrls) {
    if (expiresAt <= now) {
      bypassInterceptUrls.delete(key);
    }
  }
  return false;
}

/**
 * Mark a URL as bypassed for the next BYPASS_TTL_MS.
 * @param {string} url
 */
function markBypassIntercept(url) {
  if (!url) {
    return;
  }
  bypassInterceptUrls.set(url, Date.now() + BYPASS_TTL_MS);
}

/**
 * @param {Object} task
 */
function queueLimitFor(task) {
  const key = QUEUE_LIMITS[task.type] || 'archiveQueueLimit';
  const value = Number(config[key]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : DEFAULT_CONFIG[key];
}

/**
 * @param {string} taskId
 * @returns {Object|null}
 */
function taskById(taskId) {
  return tasks.get(taskId) || null;
}

/**
 * @param {Object} task
 * @param {string|null} message
 */
function setStatus(task, status, message = null) {
  task.status = status;
  task.error = message;
  if (FINISHED_STATUSES.includes(status)) {
    task.finishedAt = Date.now();
  }
  if (status === TASK_STATUS.COMPLETED) {
    // Chunk bookkeeping only matters for resuming. A completed task never
    // resumes, and this array is the single largest part of the persisted
    // payload (one integer per 8 MB chunk).
    task.completedChunks = [];
  }
  persistNow();
  notify();
  // Leaving an active status frees a concurrency slot. Re-pump so that one
  // failure / token expiry does not leave other queued tasks idle until some
  // unrelated event happens to call dispatchNext().
  if (status !== TASK_STATUS.DOWNLOADING && status !== TASK_STATUS.PROBING) {
    schedulePump();
  }
}

/**
 * Coalesced `dispatchNext()`: several tasks can settle inside the same tick
 * (e.g. a bulk cancel), and pumping once per tick is enough.
 * @returns {void}
 */
function schedulePump() {
  if (pumpScheduled) {
    return;
  }
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    void Promise.resolve()
      .then(() => dispatchNext())
      .catch(() => undefined);
  });
}

/**
 * @returns {void}
 */
function persistNow() {
  try {
    const pending = chrome.storage.local.set({
      tasks: Array.from(tasks.values()),
      config,
      downloadMap: Object.fromEntries(
        Array.from(downloadMap.entries()).map(([id, entry]) => [String(id), entry]),
      ),
    });
    // chrome.storage.local.set() rejects on quota overflow. A rejected
    // promise is NOT caught by try/catch, so it would surface as an unhandled
    // rejection and the write would silently disappear.
    if (pending && typeof pending.catch === 'function') {
      pending.catch((err) => {
        console.warn('[dldr] state persist failed:', err && err.message ? err.message : err);
      });
    }
  } catch {
    /* storage unavailable during teardown */
  }
}

/**
 * Debounced persistence used by the high-frequency progress stream. Chunk
 * bookkeeping is only needed for crash resume, so losing a few seconds of it
 * costs at most a re-fetched chunk, while writing every 2s rewrites the whole
 * task table for no benefit.
 */
function persistThrottled() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, 5000);
}

/**
 * @returns {Object}
 */
function snapshot() {
  const mediaByTab = {};
  for (const tabId of collectKnownTabs()) {
    mediaByTab[String(tabId)] = getMediaForTab(tabId);
  }

  return {
    tasks: Array.from(tasks.values()),
    config,
    mediaByTab,
  };
}

function collectKnownTabs() {
  return Array.from(new Set(getKnownTabIds()));
}

/**
 * @param {Object} [extra]
 */
function notify(extra) {
  if (broadcastState) {
    broadcastState(snapshot());
  }
  void extra;
}

/**
 * Coalesced broadcast for the high-frequency progress stream. Serialising the
 * whole snapshot (tasks + completedChunks + media) tens of times per second is
 * wasteful, and 5 pushes/s is visually identical.
 * @returns {void}
 */
function notifySoon() {
  if (notifyTimer !== null) {
    return;
  }
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    notify();
  }, 200);
}

/**
 * @param {string} url
 * @returns {string} lowercase hostname, or '' when unparseable
 */
function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Starting concurrency for a task, biased by what this host tolerated before.
 * Probes one step above the last known-good value so a recovered host is
 * detected, but never above the user's configured ceiling.
 * @param {string} url
 * @param {number} requested
 * @returns {number}
 */
function seedConcurrencyFor(url, requested) {
  const ceiling = Math.max(1, Math.round(Number(requested) || DEFAULT_CONFIG.rangeConcurrency));
  const host = hostOf(url);
  const profile = host ? hostProfiles[host] : null;
  if (profile && Number.isFinite(profile.c) && profile.c > 0) {
    // Measured on this machine: probe one step above it.
    const c = Math.max(1, Math.min(ceiling, Math.round(profile.c) + 1));
    return { value: c, source: 'learned', note: `measured ${profile.c} connection(s) on this host` };
  }
  // Never seen here before: fall back to the built-in per-host starting point
  // so the very first download is not stuck at the global default.
  const hint = lookupHostHint(url);
  if (hint) {
    const c = Math.max(1, Math.min(ceiling, hint.concurrency));
    return { value: c, source: 'host', note: hint.why };
  }
  return { value: ceiling, source: 'config', note: '' };
}

/** @returns {void} */
function persistHostProfiles() {
  try {
    const pending = chrome.storage.local.set({ hostProfiles });
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => undefined);
    }
  } catch {
    /* storage unavailable */
  }
}

/**
 * Record the lowest concurrency this task had to fall back to.
 * @param {Object} task
 * @returns {void}
 */
function learnHostConcurrency(task) {
  const observed = observedMinConcurrency.get(task.id);
  observedMinConcurrency.delete(task.id);

  const host = hostOf(task.url);
  if (!host || !Number.isFinite(observed) || observed <= 0) {
    return;
  }

  const ceiling = Math.max(1, Math.round(Number(task.concurrency) || DEFAULT_CONFIG.rangeConcurrency));
  const previous = hostProfiles[host];
  hostProfiles[host] = {
    c: Math.max(1, Math.min(ceiling, Math.round(observed))),
    t: Date.now(),
    n: (previous && Number.isFinite(previous.n) ? previous.n : 0) + 1,
  };

  const hosts = Object.keys(hostProfiles);
  if (hosts.length > HOST_PROFILE_MAX) {
    hosts
      .sort((a, b) => (hostProfiles[a].t || 0) - (hostProfiles[b].t || 0))
      .slice(0, hosts.length - HOST_PROFILE_MAX)
      .forEach((old) => { delete hostProfiles[old]; });
  }

  persistHostProfiles();
}

/**
 * Start one queued task: inject headers, then hand it to either
 * `chrome.downloads` (direct) or the offscreen engine (split / stream).
 * @param {Object} task
 */
async function startTask(task) {
  const needsHeaders = Object.keys(task.headers).length > 0;

  // Start from what this host tolerated last time (never above the ceiling).
  // The engine still adapts live from here via progress events.
  if (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM) {
    const seed = seedConcurrencyFor(task.url, task.concurrency);
    task.effectiveConcurrency = seed.value;
    task.seedSource = seed.source;
    task.seedNote = seed.note;
  }

  if (task.type === TASK_TYPE.SINGLE_DIRECT_ARCHIVE || task.type === TASK_TYPE.SINGLE_DIRECT_IMAGE) {
    task.dnrRuleId = needsHeaders
      ? await registerHeaderRule(task.url, task.headers, 'exact')
      : null;

    task.status = TASK_STATUS.DOWNLOADING;
    task.error = null;

    // Loop guard: never let downloads.onCreated re-intercept our own direct
    // download request.
    markBypassIntercept(task.url);

    try {
      const downloadId = await chrome.downloads.download({
        url: task.url,
        filename: sanitizeRelativePath(task.subfolder, task.filename),
        conflictAction: 'uniquify',
      });

      if (typeof downloadId === 'number') {
        task.chromeDownloadId = downloadId;
        downloadMap.set(downloadId, {
          taskId: task.id,
          blobUrl: '',
          opfsFileName: '',
          dnrRuleId: task.dnrRuleId,
        });
        persistNow();
        notify();
      } else {
        setStatus(task, TASK_STATUS.FAILED, 'chrome.downloads.download returned no id');
        await removeHeaderRule(task.dnrRuleId);
      }
    } catch (err) {
      await removeHeaderRule(task.dnrRuleId);
      task.dnrRuleId = null;
      setStatus(task, TASK_STATUS.FAILED, err && err.message ? err.message : 'download rejected');
    }
    return;
  }

  if (task.type === TASK_TYPE.RANGE_SPLIT) {
    // `'origin'` scope survives 302 redirects to another path on the same CDN.
    task.dnrRuleId = needsHeaders
      ? await registerHeaderRule(task.url, task.headers, 'origin')
      : null;

    task.status = TASK_STATUS.PROBING;
    task.error = null;
    persistNow();

    const response = await sendToOffscreen(MSG.OFF_START_RANGE, { task });
    if (response && response.ok === false) {
      await removeHeaderRule(task.dnrRuleId);
      task.dnrRuleId = null;
      setStatus(task, TASK_STATUS.FAILED, response.error || 'offscreen refused task');
    }
    return;
  }

  // HLS_STREAM: `'prefix'` scope so child .ts / .m4s / .key requests inherit
  // the Referer / Origin / Authorization too.
  task.dnrRuleId = needsHeaders
    ? await registerHeaderRule(task.url, task.headers, 'prefix')
    : null;

  task.status = TASK_STATUS.DOWNLOADING;
  task.error = null;
  persistNow();

  const response = await sendToOffscreen(MSG.OFF_START_HLS, { task });
  if (response && response.ok === false) {
    await removeHeaderRule(task.dnrRuleId);
    task.dnrRuleId = null;
    setStatus(task, TASK_STATUS.FAILED, response.error || 'offscreen refused task');
  }
}

/**
 * Per-category concurrency semaphore.
 */
function dispatchNext() {
  const all = Array.from(tasks.values());

  for (const type of Object.values(TASK_TYPE)) {
    const limit = queueLimitFor({ type });

    let active = 0;
    for (const task of all) {
      if (task.type === type && ACTIVE_STATUSES.includes(task.status)) {
        active += 1;
      }
    }

    for (const task of all) {
      if (task.type !== type || task.status !== TASK_STATUS.QUEUED) {
        continue;
      }
      if (active >= limit) {
        break;
      }
      active += 1;
      task.status = TASK_STATUS.PROBING;
      // Reserve the slot synchronously, then do the async work.
      (async () => {
        try {
          await startTask(task);
        } catch (err) {
          await removeHeaderRule(task.dnrRuleId);
          task.dnrRuleId = null;
          setStatus(task, TASK_STATUS.FAILED, err && err.message ? err.message : 'dispatch failed');
        }
      })();
    }
  }
}

/**
 * Direct-download fallback when the origin ignored the Range probe.
 * @param {Object} task
 * @param {string} resolvedUrl
 */
async function fallbackToDirectDownload(task, resolvedUrl) {
  const url = resolvedUrl || task.url;

  if (task.dnrRuleId === null && Object.keys(task.headers).length > 0) {
    task.dnrRuleId = await registerHeaderRule(url, task.headers, 'origin');
  }

  task.resolvedUrl = url;
  task.status = TASK_STATUS.DOWNLOADING;
  task.error = null;

  // Loop guard: never let downloads.onCreated re-intercept our own fallback.
  markBypassIntercept(task.url);
  if (resolvedUrl) {
    markBypassIntercept(resolvedUrl);
  }

  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: sanitizeRelativePath(task.subfolder, task.filename),
      conflictAction: 'uniquify',
    });

    if (typeof downloadId === 'number') {
      task.chromeDownloadId = downloadId;
      downloadMap.set(downloadId, {
        taskId: task.id,
        blobUrl: '',
        opfsFileName: '',
        dnrRuleId: task.dnrRuleId,
      });
      persistNow();
      notify();
      return;
    }
  } catch {
    /* handled below */
  }

  setStatus(task, TASK_STATUS.FAILED, 'Range unsupported and direct download rejected');
  await removeHeaderRule(task.dnrRuleId);
  task.dnrRuleId = null;
}

/**
 * @param {string} action  One of MSG (Offscreen -> SW events)
 * @param {Object} payload
 * @returns {Promise<void>}
 */
async function onOffscreenEvent(action, payload) {
  const body = payload || {};
  const task = taskById(body.taskId);

  switch (action) {
    case MSG.EVT_RESOLVED_META: {
      if (!task) {
        return;
      }
      if (body.resetChunks) {
        task.completedChunks = [];
        task.downloadedBytes = 0;
      }
      task.resolvedUrl = body.resolvedUrl || task.resolvedUrl;
      if (Number.isFinite(body.totalSize) && body.totalSize > 0) {
        task.totalSize = Math.round(body.totalSize);
      }
      if (typeof body.filename === 'string' && body.filename.length > 0) {
        task.filename = body.filename;
      }
      if (typeof body.etag === 'string' && body.etag.length > 0) {
        task.etag = body.etag;
      }
      if (typeof body.lastModified === 'string' && body.lastModified.length > 0) {
        task.lastModified = body.lastModified;
      }
      if (Number.isFinite(body.chunkSize) && body.chunkSize > 0) {
        task.chunkSize = Math.round(body.chunkSize);
      }
      if (Number.isFinite(body.effectiveConcurrency) && body.effectiveConcurrency > 0) {
        task.effectiveConcurrency = Math.round(body.effectiveConcurrency);
      }
      if (task.status === TASK_STATUS.PROBING) {
        task.status = TASK_STATUS.DOWNLOADING;
      }
      persistThrottled();
      notify();

      if (body.rangeSupported === false && !body.singleStream) {
        await fallbackToDirectDownload(task, body.resolvedUrl);
      }
      return;
    }

    case MSG.EVT_PROGRESS: {
      if (!task) {
        return;
      }
      task.downloadedBytes = Math.round(body.downloadedBytes || 0);
      task.speedBps = Math.round(body.speedBps || 0);
      // Engines report only the chunks finished since the previous message.
      // Ignore late messages once the task has left the running states: a
      // completion or abort has already settled the bookkeeping.
      const running = task.status === TASK_STATUS.QUEUED
        || task.status === TASK_STATUS.PROBING
        || task.status === TASK_STATUS.DOWNLOADING;
      if (running && Array.isArray(body.newChunks) && body.newChunks.length > 0) {
        task.completedChunks = task.completedChunks.concat(body.newChunks);
      }
      if (Number.isFinite(body.totalSize) && body.totalSize > 0) {
        task.totalSize = Math.round(body.totalSize);
      }
      if (Number.isFinite(body.effectiveConcurrency) && body.effectiveConcurrency > 0) {
        const live = Math.round(body.effectiveConcurrency);
        task.effectiveConcurrency = live;
        const low = observedMinConcurrency.get(task.id);
        if (low === undefined || live < low) {
          observedMinConcurrency.set(task.id, live);
        }
      }
      if (task.status === TASK_STATUS.PROBING) {
        task.status = TASK_STATUS.DOWNLOADING;
      }
      persistThrottled();
      notifySoon();
      return;
    }

    case MSG.EVT_TOKEN_EXPIRED: {
      if (!task) {
        return;
      }
      // Preserve the OPFS file AND completedChunks: the fresh-URL resume path
      // must continue from the bytes already on disk.
      await removeHeaderRule(task.dnrRuleId);
      task.dnrRuleId = null;
      setStatus(task, TASK_STATUS.PAUSED_TOKEN_EXPIRED, `HTTP ${body.httpStatus} - Fresh download URL required`);
      // Pop the recovery box (P15).
      if (typeof onAutoPopupTrigger === 'function') {
        onAutoPopupTrigger('TOKEN_EXPIRED', task);
      }
      return;
    }

    case MSG.EVT_READY_TO_EXPORT: {
      if (!task) {
        return;
      }
      task.status = TASK_STATUS.EXPORTING;
      task.error = null;
      persistNow();

      try {
        const downloadId = await chrome.downloads.download({
          url: body.blobUrl,
          filename: sanitizeRelativePath(task.subfolder, body.filename || task.filename),
          conflictAction: 'uniquify',
        });

        if (typeof downloadId === 'number') {
          task.chromeDownloadId = downloadId;
          if (body.filename) {
            task.filename = body.filename;
          }
          downloadMap.set(downloadId, {
            taskId: task.id,
            blobUrl: body.blobUrl,
            opfsFileName: body.opfsFileName || task.opfsFileName,
            dnrRuleId: task.dnrRuleId,
          });
          persistNow();
          notify();
          return;
        }
      } catch {
        /* handled below */
      }

      await removeHeaderRule(task.dnrRuleId);
      task.dnrRuleId = null;
      setStatus(task, TASK_STATUS.FAILED, 'blob export rejected by chrome.downloads');
      return;
    }

    case MSG.EVT_TASK_ERROR: {
      if (!task) {
        return;
      }
      await removeHeaderRule(task.dnrRuleId);
      task.dnrRuleId = null;
      setStatus(task, TASK_STATUS.FAILED, body.message || 'engine error');
      return;
    }

    default:
      return;
  }
}

/**
 * @param {{ id: number, state?: { current?: string }, error?: { message?: string } }} delta
 * @returns {Promise<void>}
 */
async function onChromeDownloadChanged(delta) {
  await ensureInitialized();

  if (!delta || !Number.isInteger(delta.id)) {
    return;
  }

  const entry = downloadMap.get(delta.id);
  if (!entry) {
    return;
  }

  const current = delta.state && delta.state.current;
  if (current !== 'complete' && current !== 'interrupted') {
    return;
  }

  const task = taskById(entry.taskId);

  if (entry.blobUrl || entry.opfsFileName) {
    await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, {
      blobUrl: entry.blobUrl || undefined,
      opfsFileName: entry.opfsFileName || undefined,
    });
  }
  if (entry.dnrRuleId !== null && entry.dnrRuleId !== undefined) {
    await removeHeaderRule(entry.dnrRuleId);
  }

  downloadMap.delete(delta.id);

  if (task) {
    task.chromeDownloadId = null;
    if (task.status !== TASK_STATUS.PAUSED_USER && task.status !== TASK_STATUS.PAUSED_TOKEN_EXPIRED) {
      if (current === 'complete') {
        learnHostConcurrency(task);
        setStatus(task, TASK_STATUS.COMPLETED, null);
      } else {
        setStatus(task, TASK_STATUS.FAILED, delta.error && delta.error.message ? delta.error.message : 'interrupted');
      }
    }
  }

  dispatchNext();
}

/**
 * @param {number} downloadId
 * @returns {boolean}
 */
function isManagedChromeDownload(downloadId) {
  return downloadMap.has(downloadId);
}

/**
 * @param {Object[]} items  Raw TaskInput records from the Popup.
 * @returns {Promise<{ taskIds: string[], skipped: number }>}
 */
async function enqueueTasks(items) {
  await ensureInitialized();

  const created = [];
  let skipped = 0;

  /**
   * A finished task whose file is still on disk must NOT be queued again: the
   * export would land next to it as "name (1).zip" and the user ends up with
   * two copies of the same file. Chrome's download record is the only reliable
   * way to know the file still exists - after the user deletes it, or clears
   * history, re-adding the link is allowed again.
   * @param {Object} task
   * @returns {Promise<boolean>}
   */
  const fileStillPresent = async (task) => {
    if (task.status !== TASK_STATUS.COMPLETED) {
      return false;
    }
    if (!Number.isInteger(task.chromeDownloadId)) {
      return false;
    }
    try {
      const [record] = await chrome.downloads.search({ id: task.chromeDownloadId });
      return Boolean(record) && record.exists !== false;
    } catch {
      return false;
    }
  };

  for (const input of Array.isArray(items) ? items : []) {
    if (!input || typeof input !== 'object') {
      continue;
    }
    if (typeof input.url !== 'string' || input.url.length === 0) {
      continue;
    }
    const task = createTask(input);
    if (task.url.length === 0) {
      continue;
    }
    // De-duplicate: the same URL queued again while an identical task is still
    // pending would download the file twice (and is how the queue ended up
    // with dozens of identical cards).
    const active = Array.from(tasks.values()).find((existing) => (
      existing.url === task.url
      && existing.type === task.type
      && !FINISHED_STATUSES.includes(existing.status)
    ));
    if (active) {
      continue;
    }
    const completed = Array.from(tasks.values()).find((existing) => (
      existing.url === task.url
      && existing.type === task.type
    ));
    if (completed && await fileStillPresent(completed)) {
      skipped += 1;
      continue;
    }
    tasks.set(task.id, task);
    created.push(task.id);
  }

  if (created.length > 0) {
    persistNow();
    dispatchNext();
    notify();
  }

  return { taskIds: created, skipped };
}

/**
 * @param {string} taskId
 * @returns {Promise<boolean>}
 */
async function pauseTask(taskId) {
  await ensureInitialized();
  const task = taskById(taskId);
  if (!task || !ACTIVE_STATUSES.includes(task.status)) {
    return false;
  }

  if (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM) {
    await sendToOffscreen(MSG.OFF_ABORT_TASK, { taskId });
  }
  // A split/stream task can also own a `chrome.downloads` entry while it is
  // EXPORTING. Cancel unconditionally, otherwise Pause leaves the blob
  // download running and the file still lands on disk.
  if (typeof task.chromeDownloadId === 'number') {
    const exportId = task.chromeDownloadId;
    const entry = downloadMap.get(exportId);
    task.chromeDownloadId = null;
    downloadMap.delete(exportId);
    try {
      await chrome.downloads.cancel(exportId);
    } catch {
      /* already finished */
    }
    if (entry && entry.blobUrl) {
      // Revoke only the blob URL: the OPFS file must survive for the resume.
      await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { blobUrl: entry.blobUrl });
    }
  }

  await removeHeaderRule(task.dnrRuleId);
  task.dnrRuleId = null;
  setStatus(task, TASK_STATUS.PAUSED_USER, null);
  dispatchNext();
  return true;
}

/**
 * @param {string} taskId
 * @returns {Promise<boolean>}
 */
async function resumeTask(taskId) {
  await ensureInitialized();
  const task = taskById(taskId);
  if (!task || (task.status !== TASK_STATUS.PAUSED_USER && task.status !== TASK_STATUS.PAUSED_TOKEN_EXPIRED)) {
    return false;
  }

  task.status = TASK_STATUS.QUEUED;
  task.error = null;
  persistNow();
  dispatchNext();
  notify();
  return true;
}

/**
 * Cancel a task. MUST release BOTH the engine abort AND the OPFS file, or a
 * multi-gigabyte partial stays in the extension's private storage forever.
 * @param {string} taskId
 * @returns {Promise<boolean>}
 */
async function cancelTask(taskId) {
  await ensureInitialized();
  const task = taskById(taskId);
  if (!task) {
    return false;
  }

  if (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM) {
    await sendToOffscreen(MSG.OFF_ABORT_TASK, { taskId });
    await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { opfsFileName: task.opfsFileName });
  }
  // Cancel the real Chrome download too: while EXPORTING the task holds a
  // chromeDownloadId even for split/stream types, and cancelling the task must
  // stop the file from being written.
  if (typeof task.chromeDownloadId === 'number') {
    const exportId = task.chromeDownloadId;
    task.chromeDownloadId = null;
    downloadMap.delete(exportId);
    try {
      await chrome.downloads.cancel(exportId);
    } catch {
      /* already finished */
    }
  }

  await removeHeaderRule(task.dnrRuleId);
  task.dnrRuleId = null;

  tasks.delete(taskId);
  observedMinConcurrency.delete(taskId);
  persistNow();
  dispatchNext();
  notify();
  return true;
}

/**
 * @returns {Promise<number>} number of task cards removed
 */
async function clearFinished() {
  await ensureInitialized();

  let removed = 0;
  for (const task of Array.from(tasks.values())) {
    if (!FINISHED_STATUSES.includes(task.status)) {
      continue;
    }
    if (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM) {
      await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { opfsFileName: task.opfsFileName });
    }
    tasks.delete(task.id);
    observedMinConcurrency.delete(task.id);
    removed += 1;
  }

  persistNow();
  dispatchNext();
  notify();
  return removed;
}

/**
 * Swap in a fresh signed URL after a token expiry and continue from the bytes
 * already written to OPFS.
 * @param {string} taskId
 * @param {string} newUrl
 * @param {Object} [newHeaders]
 * @returns {Promise<boolean>}
 */
async function updateTokenUrlAndResume(taskId, newUrl, newHeaders) {
  await ensureInitialized();
  const task = taskById(taskId);
  if (!task || typeof newUrl !== 'string' || newUrl.length === 0) {
    return false;
  }

  task.url = newUrl;
  task.resolvedUrl = null;

  const provided = newHeaders && typeof newHeaders === 'object' ? newHeaders : null;
  const sniffed = getSniffedHeaders(newUrl);
  task.headers = mergeHeaders(provided, sniffed, task.headers);

  await removeHeaderRule(task.dnrRuleId);
  task.dnrRuleId = null;

  task.status = TASK_STATUS.QUEUED;
  task.error = null;

  persistNow();
  dispatchNext();
  notify();
  return true;
}

/**
 * Delete every `task_*.bin` that no live task references.
 * @returns {Promise<{ deletedCount: number }>}
 */
async function cleanupOrphanOpfs() {
  await ensureInitialized();

  const response = await sendToOffscreen(MSG.OFF_LIST_OPFS, {});
  const files = (response && response.result && Array.isArray(response.result.files))
    ? response.result.files
    : [];

  const referenced = new Set();
  for (const task of tasks.values()) {
    if (FINISHED_STATUSES.includes(task.status)) {
      continue;
    }
    referenced.add(task.opfsFileName);
  }

  let deletedCount = 0;
  for (const fileName of files) {
    if (!/^task_.+\.bin$/.test(fileName)) {
      continue;
    }
    if (referenced.has(fileName)) {
      continue;
    }
    await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { opfsFileName: fileName });
    deletedCount += 1;
  }

  persistNow();
  notify();
  return { deletedCount };
}

/**
 * @param {Object} patch
 * @returns {Promise<Object>}
 */
async function updateConfig(patch) {
  await ensureInitialized();

  const safe = patch && typeof patch === 'object' ? patch : {};

  if ('rangeConcurrency' in safe) {
    config.rangeConcurrency = clampConcurrency(safe.rangeConcurrency);
  }
  if ('autoInterceptEnabled' in safe) {
    config.autoInterceptEnabled = safe.autoInterceptEnabled === true;
  }
  if ('autoInterceptMinBytes' in safe) {
    const value = Number(safe.autoInterceptMinBytes);
    if (Number.isFinite(value) && value > 0) {
      config.autoInterceptMinBytes = Math.round(value);
    }
  }
  if ('autoPopupWindow' in safe) {
    config.autoPopupWindow = safe.autoPopupWindow === true;
  }
  if ('excludedDomains' in safe) {
    if (Array.isArray(safe.excludedDomains)) {
      const seen = new Set();
      const normalized = [];
      for (const d of safe.excludedDomains) {
        if (typeof d === 'string') {
          const host = d.toLowerCase().trim();
          if (host && !seen.has(host)) {
            seen.add(host);
            normalized.push(host);
          }
        }
      }
      config.excludedDomains = normalized;
    }
  }
  if ('useSubfolderForBatch' in safe) {
    config.useSubfolderForBatch = safe.useSubfolderForBatch === true;
  }
  if ('language' in safe) {
    const lang = String(safe.language || '').toLowerCase();
    if (lang === 'ko' || lang === 'en') {
      config.language = lang;
    }
  }

  persistNow();
  notify();
  return { ...config };
}

/**
 * Toggle a domain in `config.excludedDomains` (P15). Returns the new set.
 * @param {string} domain
 * @returns {Promise<string[]>}
 */
async function toggleExcludedDomain(domain) {
  await ensureInitialized();

  const host = String(domain || '').toLowerCase().trim().replace(/^https?:\/\//i, '').replace(/^\/\//, '').split('/')[0];
  if (!host) {
    return config.excludedDomains.slice();
  }

  const list = config.excludedDomains.slice();
  const index = list.indexOf(host);
  if (index >= 0) {
    list.splice(index, 1);
  } else {
    list.push(host);
  }

  config.excludedDomains = list;
  persistNow();
  notify();
  return list.slice();
}

/**
 * @param {number} tabId
 * @returns {Object}
 */
function getStateSnapshot(tabId) {
  const mediaByTab = {};
  if (Number.isInteger(tabId) && tabId >= 0) {
    mediaByTab[String(tabId)] = getMediaForTab(tabId);
  }
  return {
    tasks: Array.from(tasks.values()),
    config,
    mediaByTab,
  };
}

/**
 * Drop finished history that nobody needs any more.
 *
 * The task list is a work queue with a progress view, not an archive: without
 * a retention rule it grows on every run (hundreds of cards), and the whole
 * list is re-serialised into chrome.storage.local on every change.
 * @returns {number} number of records removed
 */
function pruneFinishedTasks() {
  const finished = [];
  for (const task of tasks.values()) {
    if (FINISHED_STATUSES.includes(task.status)) {
      finished.push(task);
    }
  }
  if (finished.length === 0) {
    return 0;
  }

  finished.sort((a, b) => (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));

  const now = Date.now();
  let removed = 0;
  for (let i = 0; i < finished.length; i += 1) {
    const task = finished[i];
    const stamp = task.finishedAt || task.createdAt || 0;
    const tooOld = stamp > 0 && (now - stamp) > FINISHED_RETENTION_MS;
    if (!tooOld && i < FINISHED_MAX_KEPT) {
      continue;
    }
    if (typeof task.chromeDownloadId === 'number') {
      const entry = downloadMap.get(task.chromeDownloadId);
      if (entry && entry.taskId === task.id) {
        downloadMap.delete(task.chromeDownloadId);
      }
    }
    tasks.delete(task.id);
    observedMinConcurrency.delete(task.id);
    removed += 1;
  }
  return removed;
}

/**
 * @returns {Promise<void>}
 */
async function ensureInitialized() {
  if (initPromise !== null) {
    return initPromise;
  }

  initPromise = (async () => {
    await ensureSnifferLoaded();

    try {
      const stored = await chrome.storage.local.get(['tasks', 'config', 'downloadMap', 'hostProfiles']);

      config = { ...DEFAULT_CONFIG, ...(stored.config || {}) };

      if (stored.hostProfiles && typeof stored.hostProfiles === 'object') {
        hostProfiles = stored.hostProfiles;
      }

      const storedTasks = Array.isArray(stored.tasks) ? stored.tasks : [];
      for (const raw of storedTasks) {
        const task = createTask(raw);
        tasks.set(task.id, task);
      }

      const storedDownloads = stored.downloadMap || {};
      for (const key of Object.keys(storedDownloads)) {
        const id = Number(key);
        const entry = storedDownloads[key];
        if (Number.isInteger(id) && entry && typeof entry === 'object') {
          downloadMap.set(id, {
            taskId: String(entry.taskId || ''),
            blobUrl: String(entry.blobUrl || ''),
            opfsFileName: String(entry.opfsFileName || ''),
            dnrRuleId: Number.isInteger(entry.dnrRuleId) ? entry.dnrRuleId : null,
          });
        }
      }
    } catch {
      /* first run */
    }

    // Crash recovery: an interrupted task keeps its bytes but must not look
    // "active" forever, and its session rule is already gone.
    await clearAllSessionRules();

    let recovered = false;
    for (const task of tasks.values()) {
      const currentStatus = task.status;
      // Finished tasks stay as-is; token-expired tasks stay waiting for input.
      if (currentStatus === TASK_STATUS.COMPLETED
        || currentStatus === TASK_STATUS.FAILED
        || currentStatus === TASK_STATUS.PAUSED_TOKEN_EXPIRED) {
        continue;
      }
      // Everything else — in-flight OR still queued — is parked as PAUSED_USER
      // so a restart never silently re-downloads old work.
      if (ACTIVE_STATUSES.includes(currentStatus) && typeof sendToOffscreen === 'function'
        && (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM)) {
        await sendToOffscreen(MSG.OFF_ABORT_TASK, { taskId: task.id });
      }
      task.dnrRuleId = null;
      task.chromeDownloadId = null;
      task.status = TASK_STATUS.PAUSED_USER;
      recovered = true;
    }

    // History retention: only after recovery, so a parked task is never
    // mistaken for finished history and dropped.
    if (pruneFinishedTasks() > 0) {
      recovered = true;
    }

    if (recovered) {
      persistNow();
    }

    dispatchNext();
    notify();
  })();

  return initPromise;
}

/**
 * Cancel every running task, release all headers/OPFS, and empty the whole
 * task list. Used by the "Clear all" bulk action.
 * @returns {Promise<{ clearedCount: number }>}
 */
async function clearAllTasks() {
  await ensureInitialized();

  const all = Array.from(tasks.values());
  const cancelledIds = new Set();
  for (const task of all) {
    if (task.type === TASK_TYPE.RANGE_SPLIT || task.type === TASK_TYPE.HLS_STREAM) {
      if (ACTIVE_STATUSES.includes(task.status)) {
        await sendToOffscreen(MSG.OFF_ABORT_TASK, { taskId: task.id });
      }
      await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { opfsFileName: task.opfsFileName });
    }
    // Always stop a live Chrome download, whatever the task type: an EXPORTING
    // split task owns one too, and clearing the list must not leave it running.
    if (typeof task.chromeDownloadId === 'number') {
      const exportId = task.chromeDownloadId;
      cancelledIds.add(exportId);
      try {
        await chrome.downloads.cancel(exportId);
      } catch {
        /* already finished */
      }
    }
    if (task.dnrRuleId !== null && task.dnrRuleId !== undefined) {
      await removeHeaderRule(task.dnrRuleId);
    }
  }

  // Release blob URLs still tracked in downloadMap (e.g. exports that were
  // interrupted before any task record survived).
  for (const [downloadId, entry] of Array.from(downloadMap.entries())) {
    if (!cancelledIds.has(downloadId)) {
      try {
        await chrome.downloads.cancel(downloadId);
      } catch {
        /* already finished */
      }
    }
    if (entry && entry.blobUrl) {
      await sendToOffscreen(MSG.OFF_CLEANUP_BLOB, { blobUrl: entry.blobUrl });
    }
  }

  tasks.clear();
  downloadMap.clear();
  persistNow();
  dispatchNext();
  notify();
  return { clearedCount: all.length };
}

/**
 * @param {{ sendToOffscreen: (action: string, payload: Object) => Promise<Object>,
 *          broadcastState: (snapshot: Object) => void,
 *          onAutoPopupTrigger?: (reason: string, task: Object) => void }} options
 */
export function createQueueManager(options) {
  sendToOffscreen = options.sendToOffscreen;
  broadcastState = options.broadcastState;
  onAutoPopupTrigger = typeof options.onAutoPopupTrigger === 'function' ? options.onAutoPopupTrigger : null;

  return {
    ensureInitialized,
    getStateSnapshot,
    updateConfig,
    toggleExcludedDomain,
    enqueueTasks,
    pauseTask,
    resumeTask,
    cancelTask,
    clearFinished,
    clearAllTasks,
    updateTokenUrlAndResume,
    cleanupOrphanOpfs,
    onOffscreenEvent,
    onChromeDownloadChanged,
    isManagedChromeDownload,
    shouldBypassIntercept,
  };
}
