/**
 * Offscreen document bridge (Phase 06).
 *
 * The ONLY context allowed to call `URL.createObjectURL()` / `revokeObjectURL()`.
 * It owns the Dedicated Worker, forwards worker events to the Service Worker,
 * keeps the Service Worker alive while downloads run, and turns a closed OPFS
 * file into a zero-copy `blob:` URL for `chrome.downloads.download()`.
 */

import { TARGET, MSG, WORKER_MSG, DEFAULT_CONFIG, buildMessage } from '../shared/protocol.js';

const worker = new Worker(new URL('./dl-worker.js', import.meta.url), { type: 'module' });

/** @type {Set<string>} */
const activeTasks = new Set();

/** @type {Map<string, string>} blobUrl -> opfsFileName */
const blobRegistry = new Map();

/** @type {Map<string, { resolve: Function, reject: Function }>} requestId -> handlers */
const pendingRequests = new Map();

/** @type {NodeJS.Timeout|null} */
let keepAliveTimer = null;

/**
 * @param {string} action
 * @param {Object} payload
 */
function toWorker(action, payload) {
  worker.postMessage({ type: action, payload });
}

/**
 * @param {string} action
 * @param {Object} payload
 */
function toServiceWorker(action, payload) {
  try {
    chrome.runtime.sendMessage(buildMessage(TARGET.OFFSCREEN, action, payload), () => {
      // Swallow "Receiving end does not exist" (SW suspended / popup closed).
      void chrome.runtime.lastError;
    });
  } catch {
    /* context torn down */
  }
}

/**
 * Start or stop the Service Worker keep-alive heartbeat.
 */
function syncKeepAlive() {
  if (activeTasks.size === 0) {
    if (keepAliveTimer !== null) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    return;
  }

  if (keepAliveTimer === null) {
    toServiceWorker(MSG.EVT_KEEP_ALIVE, { activeCount: activeTasks.size });
    keepAliveTimer = setInterval(() => {
      if (activeTasks.size === 0) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
        return;
      }
      toServiceWorker(MSG.EVT_KEEP_ALIVE, { activeCount: activeTasks.size });
    }, DEFAULT_CONFIG.keepAliveIntervalMs);
  }
}

/**
 * Zero-copy export: the OPFS file handle is already flushed + closed (guaranteed
 * by `WORKER_MSG.FILE_CLOSED`), so `getFile()` cannot hit
 * `NoModificationAllowedError`.
 * @param {{ taskId: string, filename: string, opfsFileName: string }} payload
 */
async function exportBlob(payload) {
  const { taskId, filename, opfsFileName } = payload;

  try {
    const root = await navigator.storage.getDirectory();
    const fileHandle = await root.getFileHandle(opfsFileName);
    const file = await fileHandle.getFile();
    const blobUrl = URL.createObjectURL(file);

    blobRegistry.set(blobUrl, opfsFileName);
    activeTasks.delete(taskId);
    syncKeepAlive();

    toServiceWorker(MSG.EVT_READY_TO_EXPORT, {
      taskId,
      blobUrl,
      filename,
      opfsFileName,
    });
  } catch (err) {
    activeTasks.delete(taskId);
    syncKeepAlive();
    toServiceWorker(MSG.EVT_TASK_ERROR, {
      taskId,
      message: `OPFS export failed: ${err && err.message ? err.message : String(err)}`,
    });
  }
}

/**
 * @param {{ blobUrl?: string, opfsFileName?: string }} payload
 */
function cleanupBlob(payload) {
  const blobUrl = payload.blobUrl;
  const opfsFileName = payload.opfsFileName;

  if (blobUrl) {
    URL.revokeObjectURL(blobUrl);
    blobRegistry.delete(blobUrl);
  }

  if (opfsFileName) {
    // Drop the registry entry that points at the same OPFS file, then delete it.
    for (const [url, name] of blobRegistry.entries()) {
      if (name === opfsFileName) {
        URL.revokeObjectURL(url);
        blobRegistry.delete(url);
      }
    }
    toWorker(WORKER_MSG.DELETE_OPFS, { opfsFileName });
  }
}

/**
 * @param {string} requestId
 * @param {boolean} ok
 * @param {Object} result
 */
function resolvePending(requestId, ok, result) {
  const entry = pendingRequests.get(requestId);
  if (!entry) {
    return;
  }
  pendingRequests.delete(requestId);
  if (ok) {
    entry.resolve(result);
  } else {
    entry.reject(new Error(result.error || 'offscreen request failed'));
  }
}

/**
 * @param {string} action
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
function askWorker(action, payload, timeoutMs = 30000) {
  const requestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `r_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`offscreen request timed out: ${action}`));
    }, timeoutMs);

    pendingRequests.set(requestId, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    toWorker(action, { ...payload, requestId });
  });
}

worker.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') {
    return;
  }

  const { type, payload } = data;
  const body = payload || {};

  switch (type) {
    case WORKER_MSG.RESOLVED_META:
      if (body.rangeSupported === false && !body.singleStream && body.taskId) {
        activeTasks.delete(body.taskId);
        syncKeepAlive();
      }
      toServiceWorker(MSG.EVT_RESOLVED_META, body);
      break;

    case WORKER_MSG.PROGRESS:
      toServiceWorker(MSG.EVT_PROGRESS, body);
      break;

    case WORKER_MSG.TOKEN_EXPIRED:
      activeTasks.delete(body.taskId);
      syncKeepAlive();
      toServiceWorker(MSG.EVT_TOKEN_EXPIRED, body);
      break;

    case WORKER_MSG.TASK_ERROR:
      if (body.taskId) {
        activeTasks.delete(body.taskId);
        syncKeepAlive();
      }
      toServiceWorker(MSG.EVT_TASK_ERROR, body);
      break;

    case WORKER_MSG.FILE_CLOSED:
      exportBlob(body);
      break;

    case WORKER_MSG.PROBE_HLS_RESULT:
      resolvePending(body.requestId, body.ok === true, body);
      break;

    case WORKER_MSG.LIST_OPFS_RESULT:
      resolvePending(body.requestId, body.ok === true, body);
      break;

    default:
      break;
  }
});

worker.addEventListener('error', (event) => {
  const message = `offscreen worker error: ${event.message || 'unknown'}`;
  const taskIds = Array.from(activeTasks);
  activeTasks.clear();
  syncKeepAlive();
  for (const taskId of taskIds) {
    toServiceWorker(MSG.EVT_TASK_ERROR, { taskId, message });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Never intercept Service Worker or Popup traffic.
  if (!msg || msg.target !== TARGET.OFFSCREEN) {
    return false;
  }

  const action = msg.action;
  const payload = msg.payload || {};

  switch (action) {
    case MSG.OFF_START_RANGE:
    case MSG.OFF_START_HLS: {
      const task = payload.task;
      if (!task || !task.id) {
        return false;
      }
      activeTasks.add(task.id);
      syncKeepAlive();
      toWorker(action === MSG.OFF_START_RANGE ? WORKER_MSG.START_RANGE : WORKER_MSG.START_HLS, { task });
      sendResponse({ ok: true, taskId: task.id });
      return false;
    }

    case MSG.OFF_ABORT_TASK: {
      if (payload && payload.taskId) {
        activeTasks.delete(payload.taskId);
        syncKeepAlive();
      }
      toWorker(WORKER_MSG.ABORT_TASK, { taskId: payload.taskId });
      sendResponse({ ok: true });
      return false;
    }

    case MSG.OFF_CLEANUP_BLOB: {
      cleanupBlob(payload);
      sendResponse({ ok: true });
      return false;
    }

    case MSG.OFF_PROBE_HLS: {
      (async () => {
        try {
          const result = await askWorker(WORKER_MSG.PROBE_HLS, { url: payload.url });
          sendResponse({ ok: true, result });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err && err.message ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    case MSG.OFF_LIST_OPFS: {
      (async () => {
        try {
          const result = await askWorker(WORKER_MSG.LIST_OPFS, {});
          sendResponse({ ok: true, result });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err && err.message ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    default:
      return false;
  }
});
