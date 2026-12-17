/**
 * Dedicated Worker orchestrator (Phase 06).
 *
 * This is the ONLY context allowed to touch `createSyncAccessHandle()`
 * (transitively via `opfs-io.js`). Every task gets its own AbortController so
 * `ABORT_TASK` cancels exactly one download.
 */

import { WORKER_MSG } from '../shared/protocol.js';
import { runRangeDownload, TokenExpiredError } from './range-engine.js';
import { runHlsDownload, probeHlsVariants } from './hls-engine.js';
import { deleteOpfsFile, listOpfsFiles } from './opfs-io.js';

/** @type {Map<string, AbortController>} */
const controllers = new Map();

/**
 * @param {string} type   One of WORKER_MSG (worker -> offscreen)
 * @param {Object} payload
 */
function send(type, payload) {
  postMessage({ type, payload });
}

/**
 * Build the callback pair the engines report through.
 * @param {string} taskId
 * @returns {{ onResolvedMeta: (meta: Object) => void, onProgress: (stats: Object) => void }}
 */
function makeCallbacks(taskId) {
  return {
    onResolvedMeta: (meta) => {
      send(WORKER_MSG.RESOLVED_META, {
        taskId,
        resolvedUrl: meta.resolvedUrl ?? '',
        totalSize: meta.totalSize ?? 0,
        rangeSupported: meta.rangeSupported ?? false,
        singleStream: meta.singleStream === true,
        resetChunks: meta.resetChunks === true,
        filename: meta.filename ?? '',
        etag: meta.etag ?? null,
        lastModified: meta.lastModified ?? null,
        chunkSize: meta.chunkSize ?? 0,
        effectiveConcurrency: meta.effectiveConcurrency ?? 0,
      });
    },
    onProgress: (stats) => {
      send(WORKER_MSG.PROGRESS, {
        taskId: stats.taskId,
        downloadedBytes: stats.downloadedBytes ?? 0,
        totalSize: stats.totalSize ?? 0,
        newChunks: stats.newChunks ?? [],
        speedBps: stats.speedBps ?? 0,
        effectiveConcurrency: stats.effectiveConcurrency ?? 0,
        chunkSize: stats.chunkSize ?? 0,
      });
    },
  };
}

/**
 * @param {string} filename
 * @param {'.ts'|'.mp4'} suggestedExt
 * @returns {string}
 */
function applySuggestedExtension(filename, suggestedExt) {
  const name = String(filename || 'stream.bin');
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    return `${name.slice(0, dot)}${suggestedExt}`;
  }
  return `${name}${suggestedExt}`;
}

/**
 * @param {MessageEvent} event
 */
self.onmessage = (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') {
    return;
  }

  const { type, payload } = data;
  const body = payload || {};

  switch (type) {
    case WORKER_MSG.START_RANGE: {
      const task = body.task;
      if (!task || !task.id) {
        return;
      }

      const controller = new AbortController();
      controllers.set(task.id, controller);

      (async () => {
        try {
          const result = await runRangeDownload(task, makeCallbacks(task.id), controller.signal);

          if (result && result.fallbackDirect) {
            // No OPFS file was created: offscreen must NOT try to export it.
            return;
          }

          const probedName = result && result.meta && result.meta.filename
            ? result.meta.filename
            : task.filename;

          // runRangeDownload already flushed + closed the handle in `finally`.
          send(WORKER_MSG.FILE_CLOSED, {
            taskId: task.id,
            filename: probedName,
            opfsFileName: task.opfsFileName,
          });
        } catch (err) {
          if (err && err.name === 'AbortError') {
            return;
          }
          if (err instanceof TokenExpiredError) {
            send(WORKER_MSG.TOKEN_EXPIRED, { taskId: task.id, httpStatus: err.httpStatus });
            return;
          }
          send(WORKER_MSG.TASK_ERROR, {
            taskId: task.id,
            message: err && err.message ? err.message : String(err),
          });
        } finally {
          controllers.delete(task.id);
        }
      })();
      break;
    }

    case WORKER_MSG.START_HLS: {
      const task = body.task;
      if (!task || !task.id) {
        return;
      }

      const controller = new AbortController();
      controllers.set(task.id, controller);

      (async () => {
        try {
          const result = await runHlsDownload(task, makeCallbacks(task.id), controller.signal);
          const filename = applySuggestedExtension(
            task.filename,
            (result && result.suggestedExt) || '.ts',
          );

          send(WORKER_MSG.FILE_CLOSED, {
            taskId: task.id,
            filename,
            opfsFileName: task.opfsFileName,
          });
        } catch (err) {
          if (err && err.name === 'AbortError') {
            return;
          }
          if (err instanceof TokenExpiredError) {
            send(WORKER_MSG.TOKEN_EXPIRED, { taskId: task.id, httpStatus: err.httpStatus });
            return;
          }
          send(WORKER_MSG.TASK_ERROR, {
            taskId: task.id,
            message: err && err.message ? err.message : String(err),
          });
        } finally {
          controllers.delete(task.id);
        }
      })();
      break;
    }

    case WORKER_MSG.PROBE_HLS: {
      const requestId = body.requestId;
      const url = body.url;

      (async () => {
        try {
          const result = await probeHlsVariants(url, null);
          send(WORKER_MSG.PROBE_HLS_RESULT, { requestId, ok: true, result });
        } catch (err) {
          send(WORKER_MSG.PROBE_HLS_RESULT, {
            requestId,
            ok: false,
            error: err && err.message ? err.message : String(err),
            httpStatus: err instanceof TokenExpiredError ? err.httpStatus : 0,
          });
        }
      })();
      break;
    }

    case WORKER_MSG.ABORT_TASK: {
      const taskId = body.taskId;
      const controller = controllers.get(taskId);
      if (controller) {
        controller.abort();
      }
      break;
    }

    case WORKER_MSG.DELETE_OPFS: {
      const opfsFileName = body.opfsFileName;
      if (!opfsFileName) {
        return;
      }
      (async () => {
        try {
          await deleteOpfsFile(opfsFileName);
        } catch {
          /* best effort: orphan GC tolerates a missing entry */
        }
      })();
      break;
    }

    case WORKER_MSG.LIST_OPFS: {
      const requestId = body.requestId;
      (async () => {
        try {
          const files = await listOpfsFiles();
          send(WORKER_MSG.LIST_OPFS_RESULT, { requestId, ok: true, files });
        } catch (err) {
          send(WORKER_MSG.LIST_OPFS_RESULT, {
            requestId,
            ok: false,
            files: [],
            error: err && err.message ? err.message : String(err),
          });
        }
      })();
      break;
    }

    default:
      break;
  }
};

self.onerror = (event) => {
  const message = `dl-worker: ${event.message || 'unknown worker error'}`;
  for (const taskId of Array.from(controllers.keys())) {
    send(WORKER_MSG.TASK_ERROR, { taskId, message });
  }
};
