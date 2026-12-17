/**
 * Range probing + Work-Stealing chunk engine (Phase 04 / P14).
 *
 * Runs ONLY inside the Dedicated Worker (`dl-worker.js`): it writes through
 * `openOpfsSyncWriter()`, which requires `createSyncAccessHandle()`.
 *
 * HARD RULE: on `401`/`403`/`AbortError` the OPFS file is PRESERVED. Never
 * call `deleteOpfsFile()` here — only `writer.flushAndClose()` in `finally`.
 *
 * P14 upgrades: etag resum integrity, dynamic chunk sizing for small throttled
 * files, adaptive AIMD concurrency (429/503/509), and a 20s stalled-socket
 * watchdog that retries without aborting the whole task.
 */

import { DEFAULT_CONFIG } from '../shared/protocol.js';
import {
  parseContentRange,
  parseRetryAfterMs,
  sleepWithJitter,
  inferFilenameFromUrl,
} from '../shared/utils.js';
import { openOpfsSyncWriter } from './opfs-io.js';

/** 20,000ms inactivity threshold for the stalled-socket watchdog. */
const STALL_TIMEOUT_MS = 20000;

/** Backoff applied when a server rate-limits without a Retry-After hint. */
const THROTTLE_BACKOFF_MS = 2500;

/** Give up a chunk after this many consecutive rate-limit (429/503/509) responses. */
const MAX_THROTTLE_RETRIES = 25;

/**
 * Statuses that mean "the server hiccuped, try again in a moment" rather than
 * "this download cannot work". 429/503/509 are handled by the throttle branch;
 * the rest used to fail the ENTIRE task after a single bad response, which is
 * the worst possible outcome for a multi-gigabyte transfer.
 */
const RETRYABLE_HTTP_STATUS = new Set([
  408, 425, 500, 501, 502, 504, 507, 508, 520, 521, 522, 523, 524, 598, 599,
]);

/**
 * Quiet period after the last throttle response before concurrency is nudged
 * back up by one. AIMD needs the "additive increase" half or a single early
 * 429 permanently pins the transfer to one connection.
 */
const CONCURRENCY_PROBE_MS = 15000;

/**
 * Raised when the origin returns 401/403: the signed URL/token expired.
 * The queue manager turns this into `PAUSED_TOKEN_EXPIRED` and keeps every
 * byte already written to OPFS.
 */
export class TokenExpiredError extends Error {
  constructor(httpStatus) {
    super(`HTTP ${httpStatus} - token or signed URL expired`);
    this.name = 'TokenExpiredError';
    this.httpStatus = httpStatus;
  }
}

/**
 * Raised for transient upstream failures (429/503/509/network/truncated read).
 * Carries an optional server `Retry-After` hint in ms so the retry loop can
 * honour it instead of guessing.
 */
class RetryableError extends Error {
  constructor(message, retryAfterMs = 0) {
    super(message);
    this.name = 'RetryableError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Link an internal AbortController to an external signal so a probe body can
 * be cancelled without aborting the whole task.
 * @param {AbortSignal|null} signal
 * @returns {{ controller: AbortController, detach: () => void }}
 */
function linkAbort(signal) {
  const controller = new AbortController();
  let detach = () => {};

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      const onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      detach = () => signal.removeEventListener('abort', onAbort);
    }
  }

  return { controller, detach };
}

/**
 * @param {string|null} contentType
 * @returns {boolean}
 */
function isHtmlContentType(contentType) {
  return /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType || '');
}

/**
 * @param {string|null} filename
 * @returns {boolean}
 */
function isHtmlFilename(filename) {
  return /\.(?:html?|xhtml)$/i.test(String(filename || '').trim());
}

/**
 * Decode common HTML attribute entities found inside form actions/inputs.
 * @param {string} value
 * @returns {string}
 */
function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Extract a Google Drive virus-scan / large-file confirmation URL from an
 * HTML warning page, if present.
 * @param {string} html
 * @param {string} baseUrl
 * @returns {string|null}
 */
function tryExtractGoogleDriveConfirm(html, baseUrl) {
  if (!html) {
    return null;
  }

  const formMatch = /<form\b([^>]*)>([\s\S]*?)<\/form>/i.exec(html);
  if (formMatch) {
    const formAttrs = formMatch[1];
    const formBody = formMatch[2];
    const actionMatch = /\baction\s*=\s*["']([^"']+)["']/i.exec(formAttrs);
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(formAttrs);
    const action = actionMatch ? decodeHtmlEntities(actionMatch[1]) : '';
    const isDriveForm = (idMatch && idMatch[1] === 'download-form')
      || /drive\.(?:usercontent\.)?google\.com\/(?:download|uc)/i.test(action);

    if (isDriveForm && action) {
      try {
        const target = new URL(action, baseUrl);
        const inputRe = /<input\b([^>]+)>/gi;
        let inp;
        while ((inp = inputRe.exec(formBody)) !== null) {
          const attrs = inp[1];
          const nameM = /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs);
          if (!nameM) {
            continue;
          }
          const valM = /\bvalue\s*=\s*["']([^"']*)["']/i.exec(attrs);
          target.searchParams.set(
            decodeHtmlEntities(nameM[1]),
            valM ? decodeHtmlEntities(valM[1]) : '',
          );
        }
        return target.href;
      } catch {
        /* fall through to legacy link check */
      }
    }
  }

  const legacyMatch = /href\s*=\s*["']([^"']*\/uc\?[^"']*confirm=[^"']+)["']/i.exec(html);
  if (legacyMatch) {
    try {
      return new URL(decodeHtmlEntities(legacyMatch[1]), baseUrl).href;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Read up to `maxBytes` from a Response body as UTF-8 text and cancel the rest.
 * @param {Response} res
 * @param {number} [maxBytes=65536]
 * @returns {Promise<string>}
 */
async function sniffHtmlPrefix(res, maxBytes = 65536) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    return '';
  }
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        const slice = total + value.byteLength > maxBytes
          ? value.subarray(0, maxBytes - total)
          : value;
        chunks.push(slice);
        total += slice.byteLength;
      }
    }
  } catch {
    /* ignore read errors during soft-error sniffing */
  } finally {
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Probe a URL with a 1-byte Range request. When the server responds with `200 OK`
 * (non-ranged single stream), the open Response is returned so `runRangeDownload`
 * can stream it directly into OPFS without firing a second request (preserving
 * one-time tokens).
 * @param {string} url
 * @param {AbortSignal|null} signal
 * @param {string} [taskFilename='']
 * @param {number} [redirectDepth=0]
 * @returns {Promise<{ meta: Object, streamResponse: Response|null, controller: AbortController|null, detach: () => void }>}
 */
async function openProbeResponse(url, signal, taskFilename = '', redirectDepth = 0, noRange = false) {
  const linked = linkAbort(signal);
  const { controller, detach } = linked;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: noRange ? {} : { Range: 'bytes=0-0' },
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {});
      throw new TokenExpiredError(res.status);
    }

    // 416 on `bytes=0-0` means an empty file: retry as a plain GET.
    if (res.status === 416 && !noRange) {
      await res.body?.cancel?.().catch(() => {});
      detach();
      return openProbeResponse(url, signal, taskFilename, redirectDepth, true);
    }

    if (res.status >= 400) {
      await res.body?.cancel?.().catch(() => {});
      const err = new Error(`HTTP ${res.status} while probing the download`);
      if (res.status === 404 || res.status === 410 || res.status === 451) {
        err.name = 'FatalHttpError';
      }
      throw err;
    }

    const etag = res.headers.get('etag') || null;
    const lastModified = res.headers.get('last-modified') || null;
    const contentType = res.headers.get('content-type') || '';
    const filename = inferFilenameFromUrl(
      res.url,
      res.headers.get('content-disposition') || '',
    );

    const isAttachment = /^\s*attachment/i.test(res.headers.get('content-disposition') || '');
    if (isHtmlContentType(contentType) && !isAttachment && !isHtmlFilename(filename) && !isHtmlFilename(taskFilename)) {
      const html = await sniffHtmlPrefix(res);
      if (redirectDepth < 1) {
        const confirmUrl = tryExtractGoogleDriveConfirm(html, res.url || url);
        if (confirmUrl) {
          detach();
          return openProbeResponse(confirmUrl, signal, taskFilename, redirectDepth + 1);
        }
      }
      const htmlErr = new Error(
        'HTML_SOFT_ERROR: Server returned an HTML page instead of the expected file',
      );
      htmlErr.name = 'FatalHttpError';
      throw htmlErr;
    }

    if (res.status === 206) {
      const cr = parseContentRange(res.headers.get('content-range'));
      const totalSize = cr && cr.start === 0 && cr.end === 0 && Number.isSafeInteger(cr.totalSize) && cr.totalSize > 0
        ? cr.totalSize : 0;
      await res.body?.cancel?.().catch(() => {});
      detach();
      return {
        meta: {
          resolvedUrl: res.url,
          totalSize,
          rangeSupported: totalSize > 0,
          filename,
          etag,
          lastModified,
        },
        streamResponse: null,
        controller: null,
        detach: () => {},
      };
    }

    // fetch() transparently decodes gzip/br, so Content-Length (encoded size)
    // no longer matches the bytes we receive: treat the size as unknown.
    const encoding = (res.headers.get('content-encoding') || '').trim().toLowerCase();
    const encoded = encoding.length > 0 && encoding !== 'identity';
    const totalSize = encoded ? 0 : (Number(res.headers.get('content-length')) || 0);
    return {
      meta: {
        resolvedUrl: res.url,
        totalSize,
        rangeSupported: false,
        filename,
        etag,
        lastModified,
      },
      streamResponse: res,
      controller,
      detach,
    };
  } catch (err) {
    detach();
    throw err;
  }
}

/**
 * Probe a URL with a 1-byte Range request to learn the real size, whether
 * Range requests are honored, the post-redirect URL and the filename.
 * @param {string} url
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ resolvedUrl: string, totalSize: number,
 *            rangeSupported: boolean, filename: string,
 *            etag: string|null, lastModified: string|null }>}
 */
export async function probeUrl(url, signal) {
  const probed = await openProbeResponse(url, signal);
  if (probed.streamResponse) {
    probed.controller?.abort();
    probed.detach();
  }
  return probed.meta;
}

/**
 * @returns {{ samples: Array<{ t: number, bytes: number }>, push: (bytes:number)=>void, speed: ()=>number }}
 */
function createSpeedTracker() {
  const samples = [];

  const push = (bytes) => {
    const t = Date.now();
    samples.push({ t, bytes });
    // Keep a 6 second sliding window.
    while (samples.length > 2 && t - samples[0].t > 6000) {
      samples.shift();
    }
  };

  const speed = () => {
    if (samples.length < 2) {
      return 0;
    }
    const dt = (samples[samples.length - 1].t - samples[0].t) / 1000;
    if (dt <= 0.05) {
      return 0;
    }
    const db = samples[samples.length - 1].bytes - samples[0].bytes;
    return db > 0 ? Math.round(db / dt) : 0;
  };

  return { push, speed };
}

/**
 * Sleep until an absolute timestamp, abortable via `signal`.
 * @param {number} untilMs
 * @param {AbortSignal|null} signal
 * @returns {Promise<void>}
 */
function sleepUntil(untilMs, signal) {
  const delayMs = Math.max(0, untilMs - Date.now());
  if (delayMs === 0) {
    return Promise.resolve();
  }
  return sleepWithJitter(1, delayMs, delayMs, signal);
}

/**
 * Download `task.url` into OPFS using `task.concurrency` parallel Range
 * workers with work-stealing, AIMD anti-throttle, a stalled-socket watchdog,
 * retry and resume support.
 *
 * @param {Object} task            Task record from `createTask()`
 * @param {{ onResolvedMeta: (meta: Object) => void,
 *          onProgress: (stats: Object) => void }} callbacks
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ fallbackDirect?: boolean, meta: Object }>}
 */
/**
 * Stream a non-ranged (`200 OK`) probe response directly into OPFS using the
 * already-open connection so one-time download tokens are not wasted on a
 * second request and stall/progress/token-expiry handling stays intact.
 * @param {Object} task
 * @param {Object} meta
 * @param {Response} streamResponse
 * @param {AbortController} controller
 * @param {() => void} detach
 * @param {{ onResolvedMeta: (meta: Object) => void, onProgress: (stats: Object) => void }} callbacks
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ meta: Object }>}
 */
async function streamSingleResponse(task, meta, streamResponse, controller, detach, callbacks, signal) {
  let writer = null;
  const tracker = createSpeedTracker();
  let stallTimer = null;
  let stalled = false;
  let lastProgressAt = 0;

  const resetStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    stallTimer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, STALL_TIMEOUT_MS);
  };

  try {
    writer = await openOpfsSyncWriter(task.opfsFileName);
    await writer.truncate(0);
    const reader = streamResponse.body?.getReader?.();
    if (!reader) {
      throw new Error('EMPTY_RESPONSE_BODY');
    }

    let written = 0;
    const emit = (force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 300) {
        return;
      }
      lastProgressAt = now;
      tracker.push(written);
      callbacks.onProgress({
        taskId: task.id,
        downloadedBytes: written,
        totalSize: meta.totalSize,
        newChunks: [],
        speedBps: tracker.speed(),
        effectiveConcurrency: 0, // single connection: must not teach the host profile c=1
      });
    };

    resetStallTimer();
    while (true) {
      const chunk = await reader.read();
      resetStallTimer();
      if (chunk.done) {
        break;
      }
      const value = chunk.value;
      if (!value || value.byteLength === 0) {
        continue;
      }
      await writer.append(value);
      written += value.byteLength;
      emit(false);
    }

    if (meta.totalSize > 0 && written !== meta.totalSize) {
      throw new Error(`INCOMPLETE_FILE: ${written}/${meta.totalSize} bytes`);
    }

    emit(true);
    return { meta };
  } catch (err) {
    if (stalled && err && err.name === 'AbortError' && !(signal && signal.aborted)) {
      throw new Error('STALLED_SOCKET single-stream transfer timed out');
    }
    throw err;
  } finally {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    // Abort on any failure path so the socket does not keep streaming (no-op after success).
    controller.abort();
    detach();
    if (writer) {
      await writer.flushAndClose();
    }
  }
}

export async function runRangeDownload(task, callbacks, signal) {
  const targetUrl = task.resolvedUrl || task.url;

  const probed = await openProbeResponse(targetUrl, signal, task.filename);
  const { meta, streamResponse, controller: probeController, detach: probeDetach } = probed;

  // Resume integrity: a changed size means the cached chunks are invalid.
  if (task.totalSize > 0 && meta.totalSize > 0 && task.totalSize !== meta.totalSize) {
    probeController?.abort();
    probeDetach();
    throw new Error('RESUME_SIZE_MISMATCH');
  }

  // Resume integrity (P14): an ETag change means the server-side content changed.
  if (task.etag && meta.etag && task.etag !== meta.etag) {
    probeController?.abort();
    probeDetach();
    throw new Error('RESUME_ETAG_MISMATCH');
  }

  if (task.lastModified && meta.lastModified && task.lastModified !== meta.lastModified) {
    // Informational: not fatal, but note it via resolvedMeta.
    void task.lastModified;
  }

  if (streamResponse) {
    callbacks.onResolvedMeta({
      taskId: task.id,
      resolvedUrl: meta.resolvedUrl,
      totalSize: meta.totalSize,
      rangeSupported: false,
      filename: meta.filename,
      etag: meta.etag,
      lastModified: meta.lastModified,
      chunkSize: task.chunkSize > 0 ? task.chunkSize : DEFAULT_CONFIG.chunkSizeBytes,
      effectiveConcurrency: 1,
      singleStream: true,
      resetChunks: true, // single-stream restarts from byte 0: stale completedChunks are invalid
    });
    return streamSingleResponse(task, meta, streamResponse, probeController, probeDetach, callbacks, signal);
  }

  const completedSet = new Set(task.completedChunks || []);
  // Indices already reported to the background. Progress messages carry only
  // the chunks finished since the last emit: re-sending the whole array three
  // times a second costs O(chunks) per message on multi-thousand-chunk files.
  const reportedChunks = new Set(completedSet);

  // Throttle accounting must outlive a single chunk claim: a 429 re-pushes the
  // chunk onto the shared queue, so a chunk-local counter would reset on every
  // attempt and the MAX_THROTTLE_RETRIES cap would never fire (the worker would
  // retry a permanently rate-limited chunk forever).
  const throttleByChunk = new Map();

  const rescaleConcurrency = Math.max(1, task.effectiveConcurrency || task.concurrency || DEFAULT_CONFIG.rangeConcurrency);

  // --- Dynamic chunk sizing (P14): fresh downloads of throttled medium files
  // --- get smaller aligned chunks so ALL parallel workers saturate. The
  // --- effective size is reported via onResolvedMeta so queue-manager persists
  // --- it, keeping chunk indices aligned across pause/resume.
  let chunkSize = task.chunkSize > 0 ? task.chunkSize : DEFAULT_CONFIG.chunkSizeBytes;
  if (completedSet.size === 0 && meta.rangeSupported && meta.totalSize > 0) {
    if (meta.totalSize < rescaleConcurrency * chunkSize) {
      const scaled = Math.max(
        1024 * 1024,
        Math.ceil(meta.totalSize / (rescaleConcurrency * 2) / 65536) * 65536,
      );
      chunkSize = scaled;
    }
  }
  // On resume (`completedSet.size > 0`) chunkSize is ALWAYS kept as-is so the
  // existing chunk indices stay aligned.

  callbacks.onResolvedMeta({
    taskId: task.id,
    resolvedUrl: meta.resolvedUrl,
    totalSize: meta.totalSize,
    rangeSupported: meta.rangeSupported,
    filename: meta.filename,
    etag: meta.etag,
    lastModified: meta.lastModified,
    chunkSize,
    effectiveConcurrency: rescaleConcurrency,
  });

  if (!meta.rangeSupported) {
    // No OPFS file is opened: the queue manager falls back to chrome.downloads.
    return { fallbackDirect: true, meta };
  }

  const totalSize = meta.totalSize;

  const totalChunks = Math.ceil(totalSize / chunkSize);

  const pendingQueue = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (!completedSet.has(i)) {
      pendingQueue.push(i);
    }
  }

  const writer = await openOpfsSyncWriter(task.opfsFileName);
  const tracker = createSpeedTracker();

  let settledBytes = 0;
  if (completedSet.size > 0 && totalSize > 0) {
    // Seed progress from already-completed chunks so a resumed download reports
    // its true overall position instead of restarting at 0%.
    for (const i of completedSet) {
      const start = i * chunkSize;
      if (start >= totalSize) {
        break;
      }
      settledBytes += Math.min(chunkSize, totalSize - start);
    }
  }
  const inflight = new Map(); // chunkIndex -> bytes written this attempt

  /**
   * chunkIndex -> bytes already durably written across attempts. A truncated
   * read, a stalled socket or a 429 requeue used to throw those bytes away and
   * refetch the whole chunk; keeping them here lets the next attempt resume
   * mid-chunk with a shorter Range request.
   * @type {Map<number, number>}
   */
  const partialByChunk = new Map();

  /** Retry budget for a single chunk (user config beats the default). */
  const maxRetries = Number.isFinite(task.maxRetries) && task.maxRetries > 0
    ? task.maxRetries
    : DEFAULT_CONFIG.maxRetries;

  let lastProgressAt = 0;
  let progressTimer = null;
  let pendingStats = null;

  // --- Adaptive AIMD concurrency state (P14) ---
  // `ceilingConcurrency` is the user's configured maximum and the target the
  // additive-increase side is allowed to reach. `startConcurrency` may be lower
  // when this host throttled us before (learned profile), but the pool can still
  // climb back to the ceiling if the host turns out to be fast today.
  const ceilingConcurrency = Math.max(
    1,
    Math.min(8, Math.round(task.concurrency || DEFAULT_CONFIG.rangeConcurrency)),
  );
  const startConcurrency = Math.max(
    1,
    Math.min(ceilingConcurrency, Math.round(task.effectiveConcurrency || ceilingConcurrency)),
  );
  let effectiveConcurrency = startConcurrency;
  let activeWorkers = 0;
  let globalThrottleUntil = 0;
  /** Last time the origin pushed back, and last time we nudged concurrency up. */
  let lastThrottleAt = 0;
  let lastIncreaseAt = 0;

  const emitProgress = () => {
    let live = settledBytes;
    for (const value of inflight.values()) {
      live += value;
    }
    const fresh = [];
    for (const index of completedSet) {
      if (!reportedChunks.has(index)) {
        reportedChunks.add(index);
        fresh.push(index);
      }
    }
    // Set iteration order is completion order, not index order; the background
    // only appends, so keep the bookkeeping monotonic for readability.
    if (fresh.length > 1) {
      fresh.sort((a, b) => a - b);
    }
    callbacks.onProgress({
      taskId: task.id,
      downloadedBytes: live,
      totalSize,
      newChunks: fresh,
      speedBps: tracker.speed(),
      effectiveConcurrency,
      chunkSize,
    });
    tracker.push(live);
  };

  const throttledProgress = () => {
    const now = Date.now();
    if (now - lastProgressAt >= 300) {
      lastProgressAt = now;
      emitProgress();
      return;
    }
    pendingStats = true;
    if (progressTimer === null) {
      progressTimer = setTimeout(() => {
        progressTimer = null;
        if (pendingStats) {
          pendingStats = false;
          lastProgressAt = Date.now();
          emitProgress();
        }
      }, 300 - (now - lastProgressAt));
    }
  };

  try {
    const runWorker = async () => {
      activeWorkers += 1;
      try {
        while (true) {
          if (signal && signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          // Connection-capped servers: park excess workers instead of killing
          // them so the pool can grow back when the server calms down (additive
          // increase). The slot count is released while waiting, so parked
          // workers never block the ones that are actually downloading.
          if (activeWorkers > effectiveConcurrency) {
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

          // Global throttle gate: all workers pause until the backoff elapses.
          if (globalThrottleUntil > Date.now()) {
            await sleepUntil(globalThrottleUntil, signal);
            if (signal && signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            continue;
          }

          if (pendingQueue.length === 0) {
            return;
          }

          const chunkIndex = pendingQueue.shift();
          const start = chunkIndex * chunkSize;
          const end = Math.min(start + chunkSize - 1, totalSize - 1);
          const expectedLen = end - start + 1;

          let attempt = 0;

          while (true) {
            if (signal && signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }

            // Resume from whatever this chunk already has on disk. Previously
            // every retry restarted the chunk at `start` and re-fetched bytes
            // that were already written.
            let writtenForChunk = partialByChunk.get(chunkIndex) || 0;
            const attemptStart = start + writtenForChunk;

            if (attemptStart > end) {
              // Nothing left to fetch for this chunk.
              completedSet.add(chunkIndex);
              throttleByChunk.delete(chunkIndex);
              partialByChunk.delete(chunkIndex);
              settledBytes += expectedLen;
              inflight.delete(chunkIndex);
              throttledProgress();
              break;
            }

            inflight.set(chunkIndex, writtenForChunk);

            // Per-attempt abort controller: the 20s stall watchdog aborts this
            // controller, NOT the outer signal. User Pause/Cancel still aborts
            // the outer signal (which this controller forwards).
            const stallLink = linkAbort(signal);
            const attemptAbort = stallLink.controller;
            let stallTimer = null;
            let stalled = false;

            const resetStallTimer = () => {
              if (stallTimer !== null) {
                clearTimeout(stallTimer);
              }
              stallTimer = setTimeout(() => {
                stalled = true;
                attemptAbort.abort();
              }, STALL_TIMEOUT_MS);
            };

            try {
              resetStallTimer();

              const res = await fetch(targetUrl, {
                headers: { Range: `bytes=${attemptStart}-${end}` },
                credentials: 'include',
                redirect: 'follow',
                signal: attemptAbort.signal,
              });

              if (res.status === 401 || res.status === 403) {
                throw new TokenExpiredError(res.status);
              }

              if (res.status === 429 || res.status === 503 || res.status === 509) {
                await res.body?.cancel?.().catch(() => {});
                // AIMD: halve concurrency (floor 1), set a shared throttle pause.
                effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2));
                lastThrottleAt = Date.now();
                const hintMs = parseRetryAfterMs(res.headers.get('retry-after'));
                const waitMs = hintMs > 0 ? hintMs : THROTTLE_BACKOFF_MS;
                globalThrottleUntil = Math.max(globalThrottleUntil, Date.now() + waitMs);
                const hits = (throttleByChunk.get(chunkIndex) || 0) + 1;
                throttleByChunk.set(chunkIndex, hits);
                if (hits > MAX_THROTTLE_RETRIES) {
                  const fatal = new Error(
                    `Rate-limited after ${MAX_THROTTLE_RETRIES} consecutive retries (chunk ${chunkIndex})`,
                  );
                  fatal.name = 'FatalHttpError';
                  throw fatal;
                }
                // Re-push this chunk to the FRONT of the queue.
                pendingQueue.unshift(chunkIndex);
                inflight.delete(chunkIndex);
                // Sleep until the throttle gate lifts, then break out of the attempt loop
                // to the worker loop so excess workers exit cleanly (P14).
                await sleepUntil(globalThrottleUntil, signal);
                break;
              }

              if (res.status !== 206) {
                await res.body?.cancel?.().catch(() => {});
                // 416 means our cached size no longer matches the origin (the
                // file changed under us). Restarting blindly would corrupt the
                // result, so surface it as a terminal, explainable error.
                if (res.status === 416) {
                  const changed = new Error(
                    'RANGE_NOT_SATISFIABLE: the remote file changed size since it was probed',
                  );
                  changed.name = 'FatalHttpError';
                  throw changed;
                }
                // Gateway/origin hiccup: retry this chunk instead of failing the
                // whole multi-gigabyte task over one bad response.
                if (RETRYABLE_HTTP_STATUS.has(res.status)) {
                  throw new RetryableError(
                    `HTTP ${res.status} while fetching chunk ${chunkIndex}`,
                    parseRetryAfterMs(res.headers.get('retry-after')),
                  );
                }
                if (res.status >= 400) {
                  const fatal = new Error(`HTTP ${res.status} while fetching chunk ${chunkIndex}`);
                  fatal.name = 'FatalHttpError';
                  throw fatal;
                }
                throw new Error('SERVER_IGNORED_RANGE_HEADER');
              }

              if (isHtmlContentType(res.headers.get('content-type'))
                && !isHtmlFilename(meta.filename)
                && !isHtmlFilename(task.filename)) {
                await res.body?.cancel?.().catch(() => {});
                const htmlErr = new Error(
                  `HTML_SOFT_ERROR: server returned HTML for chunk ${chunkIndex}`,
                );
                htmlErr.name = 'FatalHttpError';
                throw htmlErr;
              }

              const contentRange = parseContentRange(res.headers.get('content-range'));
              const responseEtag = res.headers.get('etag');
              const encoding = (res.headers.get('content-encoding') || '').trim().toLowerCase();
              if (!contentRange || contentRange.start !== attemptStart || contentRange.end !== end
                || contentRange.totalSize !== totalSize || (encoding && encoding !== 'identity')
                || (meta.etag && responseEtag && meta.etag !== responseEtag)) {
                await res.body?.cancel?.().catch(() => {});
                const mismatch = new Error('RANGE_RESPONSE_MISMATCH: refused to write bytes to the wrong offset');
                mismatch.name = 'FatalHttpError';
                throw mismatch;
              }

              let currentOffset = attemptStart;

              const reader = res.body?.getReader?.();
              if (!reader) {
                throw new RetryableError(`Empty response body for chunk ${chunkIndex}`);
              }

              while (true) {
                const chunk = await reader.read();
                resetStallTimer();
                if (chunk.done) {
                  break;
                }
                const value = chunk.value;
                if (!value || value.byteLength === 0) {
                  continue;
                }
                if (value.byteLength > end - currentOffset + 1) {
                  const excess = new Error('RANGE_BODY_TOO_LONG: refused to write outside the requested chunk');
                  excess.name = 'FatalHttpError';
                  throw excess;
                }
                await writer.writeAt(currentOffset, value);
                currentOffset += value.byteLength;
                writtenForChunk += value.byteLength;
                inflight.set(chunkIndex, writtenForChunk);
                throttledProgress();
              }

              if (writtenForChunk !== expectedLen) {
                // Truncated read: keep the bytes, the next attempt resumes.
                throw new RetryableError(`TRUNCATED_CHUNK ${writtenForChunk}/${expectedLen}`);
              }

              completedSet.add(chunkIndex);
              throttleByChunk.delete(chunkIndex);
              partialByChunk.delete(chunkIndex);
              settledBytes += expectedLen;
              inflight.delete(chunkIndex);

              // Additive increase: after a quiet stretch with no push-back,
              // walk concurrency back up towards the configured ceiling.
              const now = Date.now();
              if (
                effectiveConcurrency < ceilingConcurrency
                && now - lastThrottleAt > CONCURRENCY_PROBE_MS
                && now - lastIncreaseAt > CONCURRENCY_PROBE_MS
              ) {
                effectiveConcurrency = Math.min(ceilingConcurrency, effectiveConcurrency + 1);
                lastIncreaseAt = now;
              }

              throttledProgress();
              break;
            } catch (err) {
              // Outer user abort (Pause/Cancel): always propagate.
              if (signal && signal.aborted) {
                throw err;
              }

              // Persist whatever this attempt managed to write so the retry can
              // resume mid-chunk instead of refetching from `start`.
              if (writtenForChunk > 0) {
                partialByChunk.set(chunkIndex, writtenForChunk);
                inflight.set(chunkIndex, writtenForChunk);
              }
              // Stall watchdog fired: treat as retryable (not a user cancel).
              // IMPORTANT: reassign instead of throwing — a throw inside this
              // catch block would escape the retry loop and fail the whole
              // task after a single 20s socket stall.
              if (stalled && err && err.name === 'AbortError') {
                err = new RetryableError(`STALLED_SOCKET chunk ${chunkIndex}`);
              }
              // Never swallow token expiry.
              if (err instanceof TokenExpiredError) {
                throw err;
              }
              if (err && err.name === 'AbortError') {
                throw err;
              }
              if (err && err.message === 'SERVER_IGNORED_RANGE_HEADER') {
                throw err;
              }
              if (err && err.name === 'FatalHttpError') {
                throw err;
              }

              const retryable = err instanceof RetryableError || err instanceof TypeError;
              if (!retryable) {
                throw err;
              }

              attempt += 1;
              if (attempt > maxRetries) {
                throw new Error(
                  `Chunk ${chunkIndex} failed after ${maxRetries} retries: ${err.message}`,
                );
              }

              const hintMs = err instanceof RetryableError ? err.retryAfterMs : 0;
              if (hintMs > 0) {
                await sleepWithJitter(1, hintMs, hintMs, signal);
              } else {
                await sleepWithJitter(attempt, 1500, 30000, signal);
              }
            } finally {
              if (stallTimer !== null) {
                clearTimeout(stallTimer);
              }
              attemptAbort.abort();
              stallLink.detach();
            }
          }
        }
      } finally {
        activeWorkers -= 1;
      }
    };

    // A worker may bail out (AIMD down-scale) while every other worker has
    // already returned, leaving chunks in pendingQueue with nobody to fetch
    // them. Drain in rounds so the queue is really empty before we report
    // success, and never spin forever if the server keeps throttling us.
    let dryRounds = 0;
    while (pendingQueue.length > 0) {
      const completedBefore = completedSet.size;
      const workers = [];
      // Spawn up to the ceiling: workers beyond the current effective limit park
      // and pick work back up if concurrency is allowed to grow again.
      const workerSpawn = Math.min(ceilingConcurrency, Math.max(1, pendingQueue.length));
      for (let i = 0; i < workerSpawn; i += 1) {
        workers.push(runWorker());
      }
      await Promise.all(workers);
      if (completedSet.size === completedBefore) {
        dryRounds += 1;
        if (dryRounds > 6) {
          throw new Error(
            `DOWNLOAD_STALLED: ${pendingQueue.length}/${totalChunks} chunk(s) could not be fetched`,
          );
        }
      } else {
        dryRounds = 0;
      }
    }

    // Integrity gate: never report success for a file with holes.
    let missingChunks = 0;
    for (let i = 0; i < totalChunks; i += 1) {
      if (!completedSet.has(i)) {
        missingChunks += 1;
      }
    }
    if (missingChunks > 0) {
      throw new Error(`INCOMPLETE_DOWNLOAD: ${missingChunks}/${totalChunks} chunks missing`);
    }
    if (totalSize > 0 && writer.getSize() > totalSize) {
      // Resume against a source that shrank: drop the stale tail.
      await writer.truncate(totalSize);
    }
    const finalSize = writer.getSize();
    if (totalSize > 0 && finalSize !== totalSize) {
      throw new Error(`INCOMPLETE_FILE: ${finalSize}/${totalSize} bytes`);
    }
  } finally {
    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    await writer.flushAndClose();
  }

  return { meta };
}
