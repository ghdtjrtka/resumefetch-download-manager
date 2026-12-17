/**
 * Service Worker entry point (Phase 09 / P15).
 *
 * Responsibilities:
 *  - own the single Offscreen Document behind a creation lock;
 *  - expose `sendToOffscreen()` / `broadcastState()` to the queue manager;
 *  - register EVERY listener synchronously at top level (MV3 requirement: a
 *    listener registered inside an `await` can be missed after a SW restart);
 *  - wire the two context-menu entries and the optional
 *    `chrome.downloads.onCreated` intercept;
 *  - manage singleton mini-popup window for auto-intercept and token recovery.
 */

import { TARGET, TASK_TYPE, MSG, DEFAULT_CONFIG, buildMessage, mergeHeaders } from '../shared/protocol.js';
import { createQueueManager } from './queue-manager.js';
import { initNetSniffer, getSniffedHeaders } from './net-sniffer.js';
import { clearAllSessionRules } from './header-rules.js';
import { sanitizeFilename, inferFilenameFromUrl } from '../shared/utils.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const SCANNER_PATH = 'src/content/dom-scanner.js';
const SCAN_GLOBAL_KEY = '__AIO_DL_SCAN_RESULT__';

/** storage key: ms timestamp from which this install owns downloads */
const INSTALL_EPOCH_KEY = 'installEpoch';

/**
 * Recorded the moment THIS Service Worker process was born (module evaluation).
 * Chrome may fire `chrome.downloads.onCreated` for downloads that were
 * in-progress before the SW restarted (session-restore, resume-on-startup).
 * Their `startTime` predates this value, so we can safely skip them.
 */
const SW_BORN_AT = Date.now();

const MENU_ID_SPLIT = 'aio-dl-split';
const MENU_ID_IMAGE = 'aio-dl-image';

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|tiff?|svg|avif|ico)$/i;
const STREAM_EXT_RE = /\.(m3u8|mpd)$/i;

/** @type {Promise<boolean>|null} */
let offscreenReady = null;

/** @type {number|null} singleton mini-popup window id */
let popupWindowId = null;

/**
 * Open or focus the compact popup window (P15).
 * @param {number|null} [sourceTabId=null]
 * @returns {Promise<void>}
 */
export async function openOrFocusPopupWindow(sourceTabId = null) {
  if (popupWindowId !== null) {
    try {
      await chrome.windows.update(popupWindowId, { focused: true });
      return;
    } catch {
      popupWindowId = null;
    }
  }

  try {
    const url = chrome.runtime.getURL(
      `src/ui/popup.html?window=1${sourceTabId ? '&sourceTabId=' + sourceTabId : ''}`,
    );
    const win = await chrome.windows.create({
      url,
      type: 'popup',
      width: 480,
      height: 620,
      focused: true,
    });
    popupWindowId = win.id ?? null;
  } catch {
    popupWindowId = null;
  }
}

/**
 * Create the Offscreen Document exactly once. A second `createDocument()` call
 * throws "Only a single offscreen document may be created", which is treated as
 * success because the bridge we need already exists.
 *
 * Firefox has no `chrome.offscreen`, but its background is an event PAGE (a real
 * DOM), so the same offscreen.html is hosted as a hidden iframe there. Messaging
 * is unchanged: runtime messages reach every extension frame except the sender.
 * @returns {Promise<boolean>}
 */
async function createOffscreenOnce() {
  if (!chrome.offscreen) {
    return new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.addEventListener('load', () => resolve(true), { once: true });
      frame.addEventListener('error', () => resolve(false), { once: true });
      frame.src = chrome.runtime.getURL(OFFSCREEN_PATH);
      document.body.appendChild(frame);
    });
  }

  try {
    await chrome.offscreen.createDocument({
      url: chrome.runtime.getURL(OFFSCREEN_PATH),
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Hosts the OPFS module worker and the blob: URL that chrome.downloads consumes.',
    });
    return true;
  } catch (err) {
    const message = err && err.message ? String(err.message) : '';
    if (message.includes('Only a single offscreen document')) {
      return true;
    }
    return false;
  }
}

/**
 * Singleton lock around Offscreen creation.
 * @returns {Promise<boolean>}
 */
function ensureOffscreen() {
  if (offscreenReady === null) {
    offscreenReady = createOffscreenOnce().then((ok) => {
      if (!ok) {
        // Allow a later retry (e.g. the document was closed by Chrome).
        offscreenReady = null;
      }
      return ok;
    });
  }
  return offscreenReady;
}

/**
 * @param {string} action  One of MSG (SW -> Offscreen)
 * @param {Object} payload
 * @returns {Promise<{ ok: boolean, result?: Object, error?: string }>}
 */
async function sendToOffscreen(action, payload) {
  const ready = await ensureOffscreen();
  if (!ready) {
    return { ok: false, error: 'offscreen document unavailable' };
  }

  try {
    const response = await chrome.runtime.sendMessage(
      buildMessage(TARGET.OFFSCREEN, action, payload),
    );
    if (response && typeof response === 'object') {
      return response;
    }
    return { ok: false, error: 'offscreen returned no response' };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : 'offscreen channel closed',
    };
  }
}

/**
 * Push a state snapshot to the Popup. A closed Popup is the normal case, so
 * the callback form is used purely to swallow `lastError`.
 * @param {Object} state
 */
function broadcastState(state) {
  try {
    chrome.runtime.sendMessage(buildMessage(TARGET.POPUP, MSG.EVT_STATE_SYNC, state), () => {
      void chrome.runtime.lastError;
    });
  } catch {
    /* no popup open */
  }
}

/** @type {ReturnType<typeof setTimeout>|null} auto-clear timer for the badge */
let badgeTimer = null;

/**
 * Show a badge notification on the action icon. Used when the auto popup
 * window is disabled, so the user still gets visual feedback on auto-intercept
 * or token expiry. Auto-clears after 20s or when the popup opens.
 */
function notifyBadge() {
  try {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
  } catch {
    /* action unavailable */
  }
  if (badgeTimer !== null) {
    clearTimeout(badgeTimer);
  }
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    clearBadgeNotify();
  }, 20000);
}

/** Clear the action badge notification. */
function clearBadgeNotify() {
  try {
    chrome.action.setBadgeText({ text: '' });
  } catch {
    /* action unavailable */
  }
  if (badgeTimer !== null) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
}

const queueManager = createQueueManager({
  sendToOffscreen,
  broadcastState,
  onAutoPopupTrigger(reason, task) {
    const config = queueManager.getStateSnapshot(-1).config;
    if (config.autoPopupWindow === true) {
      void openOrFocusPopupWindow();
    } else {
      notifyBadge();
    }
  },
});

/**
 * @param {number} tabId
 */
function pushMediaSnapshot(tabId) {
  broadcastState(queueManager.getStateSnapshot(tabId));
}

/**
 * @param {string} url
 * @param {string} fallback
 * @returns {string}
 */
function filenameFor(url, fallback) {
  const inferred = inferFilenameFromUrl(url);
  return sanitizeFilename(inferred || fallback);
}

/**
 * Inject the self-contained scanner IIFE into a tab and read back the plain
 * data it published on `globalThis`. Two round-trips: the first runs the
 * scanner, the second serializes its result so structured cloning cannot fail
 * on DOM references.
 * @param {number} tabId
 * @returns {Promise<Object>}
 */
async function scanActiveTab(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, error: 'invalid tabId' };
  }

  try {
    const scanStartedAt = Date.now();
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: [SCANNER_PATH],
    });

    // `func` is serialized into the page: outer variables do not exist there,
    // so the key travels through `args`.
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: [SCAN_GLOBAL_KEY],
      func: (key) => {
        const data = globalThis[key];
        if (!data || typeof data !== 'object') {
          return null;
        }
        return JSON.parse(JSON.stringify(data));
      },
    });

    const validFrames = Array.isArray(frames)
      ? frames.filter((f) => f && f.result && typeof f.result === 'object' && f.result.scannedAt >= scanStartedAt)
      : [];
    if (validFrames.length === 0) {
      return { ok: false, error: 'scanner produced no result' };
    }

    const topFrame = validFrames.find((f) => f.frameId === 0) || validFrames[0];
    const merged = {
      pageUrl: topFrame.result.pageUrl || '',
      pageTitle: topFrame.result.pageTitle || '',
      scannedAt: topFrame.result.scannedAt || Date.now(),
      posterUrl: topFrame.result.posterUrl || '',
      archives: [],
      images: [],
      mediaLinks: [],
    };

    const seen = {
      archives: new Set(),
      images: new Set(),
      mediaLinks: new Set(),
    };
    const MAX_PER_BUCKET = 1500;

    validFrames.sort((x, y) => (x.frameId || 0) - (y.frameId || 0));
    for (const frame of validFrames) {
      const r = frame.result;
      if (!merged.posterUrl && r.posterUrl) {
        merged.posterUrl = r.posterUrl;
      }
      for (const bucket of ['archives', 'images', 'mediaLinks']) {
        const list = Array.isArray(r[bucket]) ? r[bucket] : [];
        for (const item of list) {
          if (!item || !item.url || seen[bucket].has(item.url)) {
            continue;
          }
          if (merged[bucket].length >= MAX_PER_BUCKET) {
            break;
          }
          seen[bucket].add(item.url);
          merged[bucket].push(item);
        }
      }
    }

    return { ok: true, result: merged };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : 'injection blocked',
    };
  }
}

/**
 * Injected into the active tab to lift copy/drag/right-click restrictions.
 * @param {'all'|'contextmenu'|'drag'|'copy'} mode
 * @returns {boolean}
 */
function unlockMouseRestrictions(mode) {
  const modeName = String(mode || 'all');
  const clearAttr = (attrs) => {
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      for (const a of attrs) {
        all[i].removeAttribute(a);
      }
    }
  };
  const killInline = (propNames, target) => {
    for (const p of propNames) {
      try { target[p] = null; } catch { /* ignore */ }
    }
  };

  if (modeName === 'contextmenu' || modeName === 'all') {
    killInline(['oncontextmenu'], window);
    killInline(['oncontextmenu'], document);
    clearAttr(['oncontextmenu']);
  }
  if (modeName === 'drag' || modeName === 'all') {
    killInline(['ondragstart'], document);
    killInline(['ondragstart'], window);
    clearAttr(['ondragstart']);
    document.querySelectorAll('img,a').forEach((elNode) => {
      if (elNode.getAttribute('draggable') === 'true') {
        elNode.setAttribute('draggable', 'false');
      }
    });
  }
  if (modeName === 'copy' || modeName === 'all') {
    killInline(['oncopy', 'onselectstart'], document);
    killInline(['oncopy', 'onselectstart'], window);
    clearAttr(['oncopy', 'onselectstart']);
  }
  if (modeName === 'all') {
    let styleNode = document.getElementById('__aio_unlock_style__');
    if (!styleNode) {
      styleNode = document.createElement('style');
      styleNode.id = '__aio_unlock_style__';
      (document.head || document.documentElement).appendChild(styleNode);
    }
    styleNode.textContent = 'html,body,*{user-select:text!important;-webkit-user-select:text!important}';
  }
  return true;
}

/**
 * @param {string} action
 * @param {Object} payload
 * @param {{ tab?: { id?: number } }} sender
 * @returns {Promise<Object>}
 */
async function handleCommand(action, payload, sender) {
  switch (action) {
    case MSG.CMD_GET_STATE: {
      const tabId = Number.isInteger(payload.tabId)
        ? payload.tabId
        : (sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1);
      // Opening the popup is treated as "seen" — dismiss the badge.
      clearBadgeNotify();
      return { ok: true, state: queueManager.getStateSnapshot(tabId) };
    }

    case MSG.CMD_UPDATE_CONFIG:
      return { ok: true, config: await queueManager.updateConfig(payload) };

    case MSG.CMD_TOGGLE_EXCLUDED_DOMAIN: {
      const domain = typeof payload.domain === 'string' ? payload.domain : '';
      return { ok: true, excludedDomains: await queueManager.toggleExcludedDomain(domain) };
    }

    case MSG.CMD_ENQUEUE_TASKS: {
      const queued = await queueManager.enqueueTasks(payload.items);
      return { ok: true, taskIds: queued.taskIds, skipped: queued.skipped };
    }

    case MSG.CMD_PAUSE_TASK:
      return { ok: await queueManager.pauseTask(payload.taskId) };

    case MSG.CMD_RESUME_TASK:
      return { ok: await queueManager.resumeTask(payload.taskId) };

    case MSG.CMD_CANCEL_TASK:
      return { ok: await queueManager.cancelTask(payload.taskId) };

    case MSG.CMD_CLEAR_FINISHED:
      return { ok: true, removed: await queueManager.clearFinished() };

    case MSG.CMD_CLEAR_ALL_TASKS:
      return { ok: true, result: await queueManager.clearAllTasks() };

    case MSG.CMD_UPDATE_TOKEN_URL:
      return { ok: await queueManager.updateTokenUrlAndResume(payload.taskId, payload.newUrl, payload.newHeaders) };

    case MSG.CMD_CLEANUP_ORPHAN_OPFS:
      return { ok: true, result: await queueManager.cleanupOrphanOpfs() };

    case MSG.CMD_SCAN_ACTIVE_TAB: {
      const tabId = Number.isInteger(payload.tabId)
        ? payload.tabId
        : (sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1);
      return await scanActiveTab(tabId);
    }

    case MSG.CMD_UNLOCK_MOUSE: {
      const tabId = Number.isInteger(payload.tabId) ? payload.tabId : -1;
      if (tabId < 0) {
        return { ok: false, error: 'invalid tabId' };
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          world: 'MAIN',
          func: unlockMouseRestrictions,
          args: [payload.mode || 'all'],
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'injection blocked' };
      }
    }

    case MSG.CMD_PROBE_HLS_VARIANTS: {
      const url = typeof payload.url === 'string' ? payload.url : '';
      if (url.length === 0) {
        return { ok: false, error: 'missing url' };
      }
      return await sendToOffscreen(MSG.OFF_PROBE_HLS, { url });
    }

    default:
      return { ok: false, error: `unknown command: ${action}` };
  }
}

/** @type {Promise<number>|null} */
let installEpochPromise = null;

/**
 * The moment this install started owning downloads.
 *
 * Anything Chrome created before this instant is NOT ours: a download left over
 * from before the extension was installed, or one Chrome restores/retries at
 * session start. Cancelling those and queueing a fresh split download is
 * exactly the "the app re-downloads my old files on every launch" loop.
 * @returns {Promise<number>}
 */
function getInstallEpoch() {
  if (installEpochPromise === null) {
    installEpochPromise = (async () => {
      try {
        const stored = await chrome.storage.local.get([INSTALL_EPOCH_KEY]);
        const value = Number(stored && stored[INSTALL_EPOCH_KEY]);
        if (Number.isFinite(value) && value > 0) {
          return value;
        }
      } catch {
        /* storage unavailable: fall through to "now" */
      }
      // No epoch on record (fresh install, or storage wiped): the only
      // downloads we may ever own have not started yet.
      const now = Date.now();
      try {
        await chrome.storage.local.set({ [INSTALL_EPOCH_KEY]: now });
      } catch {
        /* ignore */
      }
      return now;
    })();
  }
  return installEpochPromise;
}

/**
 * @param {string|undefined} startTime  ISO-8601 from chrome.downloads.DownloadItem
 * @returns {number} epoch ms, or 0 when the value is missing/unparseable
 */
function downloadStartMs(startTime) {
  if (typeof startTime !== 'string' || startTime.length === 0) {
    return 0;
  }
  const ms = Date.parse(startTime);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Intercept an untracked native Chrome download (Phase 09 / P15).
 * @param {Object} item
 */
async function handleUntrackedDownload(item) {
  await queueManager.ensureInitialized();

  // Ownership gate: skip downloads that pre-date either
  //  (a) this install (startedMs < installEpoch), OR
  //  (b) this SW process boot (startedMs < SW_BORN_AT).
  //
  // Chrome fires onCreated for session-restored / resumed downloads when the
  // browser or the SW restarts. Those items have a startTime from the previous
  // session, which is always older than SW_BORN_AT. Without this guard they
  // would be cancelled and re-queued on every Chrome launch — the exact
  // "re-downloads old files every time" loop.
  //
  // If startedMs === 0 (unparseable startTime) we also skip: we cannot prove
  // the download is new, so it is safer to leave it alone.
  const epoch = await getInstallEpoch();
  const startedMs = downloadStartMs(item.startTime);
  if (startedMs <= 0 || startedMs < epoch || startedMs < SW_BORN_AT) {
    return;
  }
  // Already finished: nothing to accelerate, and re-queueing it would fetch a
  // file that is already on disk all over again.
  if (item.state === 'complete') {
    return;
  }

  const config = queueManager.getStateSnapshot(-1).config;
  if (!config.autoInterceptEnabled) {
    return;
  }
  if (item.byExtensionId === chrome.runtime.id) {
    return;
  }
  if (queueManager.isManagedChromeDownload(item.id)) {
    return;
  }

  const targetUrl = typeof (item.finalUrl || item.url) === 'string'
    ? (item.finalUrl || item.url)
    : '';
  if (!/^https?:\/\//i.test(targetUrl)) {
    return;
  }

  if (queueManager.shouldBypassIntercept(targetUrl)) {
    return;
  }

  try {
    const host = new URL(targetUrl).hostname.toLowerCase();
    if (Array.isArray(config.excludedDomains) && config.excludedDomains.includes(host)) {
      return;
    }
  } catch {
    return;
  }

  const minBytes = Number(config.autoInterceptMinBytes) || DEFAULT_CONFIG.autoInterceptMinBytes;
  const rawFileSize = Number(item.fileSize !== undefined ? item.fileSize : item.totalBytes) || 0;
  const isLargeEnough = rawFileSize >= minBytes;
  // Unknown size: only take over types where acceleration actually pays off.
  // .pdf/.doc/.xls are deliberately NOT here — they are the most common plain
  // downloads, and cancelling the native one for a task that may then fail
  // leaves the user with nothing. Those still get intercepted by size below.
  const isUnknownSizeTarget = rawFileSize <= 0 && /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso|mp4|mkv|webm|mov|exe|msi|dmg|pkg|apk|deb|bin|part\d+\.rar|z\d{2}|r\d{2})(\?.*)?$/i.test(item.filename || targetUrl);

  if (!isLargeEnough && !isUnknownSizeTarget) {
    return;
  }

  const fallbackHeaders = {};
  if (typeof item.referrer === 'string' && /^https?:\/\//i.test(item.referrer)) {
    fallbackHeaders.referer = item.referrer;
    try {
      fallbackHeaders.origin = new URL(item.referrer).origin;
    } catch {
      /* ignore */
    }
  }

  const mergedHeaders = mergeHeaders(
    getSniffedHeaders(item.finalUrl || item.url),
    getSniffedHeaders(item.url),
    fallbackHeaders,
  );

  let leaf = '';
  if (typeof item.filename === 'string' && item.filename.length > 0) {
    leaf = item.filename.split(/[\\/]/).filter((part) => part.length > 0).pop() || '';
  }

  // Cancel and erase the native Chrome download immediately.
  try {
    await chrome.downloads.cancel(item.id);
  } catch {
    /* already cancelled or finished */
  }
  try {
    await chrome.downloads.erase({ id: item.id });
  } catch {
    /* erase failed or unavailable */
  }

  let activeNormalTabId = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
    if (tabs.length > 0 && Number.isInteger(tabs[0].id)) {
      activeNormalTabId = tabs[0].id;
    }
  } catch {
    /* tabs query failed */
  }

  await queueManager.enqueueTasks([{
    type: TASK_TYPE.RANGE_SPLIT,
    url: targetUrl,
    filename: filenameFor(targetUrl, leaf || 'download.bin'),
    headers: mergedHeaders,
  }]);

  if (config.autoPopupWindow === true) {
    await openOrFocusPopupWindow(activeNormalTabId);
  } else {
    notifyBadge();
  }
}

/**
 * @param {{ menuItemId: string|string, srcUrl?: string, linkUrl?: string,
 *          selectionText?: string, pageUrl?: string, mediaTypes?: string[] }} info
 * @param {{ id?: number, url?: string }|undefined} tab
 */
async function handleMenuClick(info, tab) {
  await queueManager.ensureInitialized();

  const candidates = [
    typeof info.srcUrl === 'string' ? info.srcUrl : '',
    typeof info.linkUrl === 'string' ? info.linkUrl : '',
    typeof info.selectionText === 'string' ? info.selectionText.trim() : '',
  ];

  let url = '';
  for (const candidate of candidates) {
    if (/^https?:\/\//i.test(candidate)) {
      url = candidate;
      break;
    }
  }
  if (url.length === 0) {
    return;
  }

  const referer = info.pageUrl || (tab && tab.url) || '';
  const headers = {};
  if (referer.length > 0 && /^https?:\/\//i.test(referer)) {
    headers.referer = referer;
    try {
      headers.origin = new URL(referer).origin;
    } catch {
      /* ignore */
    }
  }

  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }

  let type = TASK_TYPE.SINGLE_DIRECT_ARCHIVE;
  if (info.menuItemId === MENU_ID_IMAGE || IMAGE_EXT_RE.test(pathname)) {
    type = TASK_TYPE.SINGLE_DIRECT_IMAGE;
  } else if (STREAM_EXT_RE.test(pathname)) {
    type = TASK_TYPE.HLS_STREAM;
  }

  await queueManager.enqueueTasks([{
    type,
    url,
    filename: filenameFor(url, 'download.bin'),
    headers,
  }]);
}

// ---------------------------------------------------------------------------
// Listener registration: ALL of this runs synchronously, before any await.
// ---------------------------------------------------------------------------

initNetSniffer((tabId) => {
  pushMediaSnapshot(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') {
    return false;
  }

  const action = typeof message.action === 'string' ? message.action : '';
  const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};

  // Keep-alive heartbeat from the Offscreen document: answering is enough to
  // keep the Service Worker alive while the engine runs.
  if (action === MSG.EVT_KEEP_ALIVE) {
    sendResponse({ ok: true, activeCount: Number(payload.activeCount) || 0 });
    return false;
  }

  if (action === MSG.EVT_RESOLVED_META || action === MSG.EVT_PROGRESS
    || action === MSG.EVT_TOKEN_EXPIRED || action === MSG.EVT_READY_TO_EXPORT
    || action === MSG.EVT_TASK_ERROR) {
    void queueManager.ensureInitialized()
      .then(() => queueManager.onOffscreenEvent(action, payload))
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      });
    return true;
  }

  if (action.startsWith('CMD_')) {
    void queueManager.ensureInitialized()
      .then(() => handleCommand(action, payload, sender))
      .then((response) => sendResponse(response))
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      });
    return true;
  }

  return false;
});

chrome.downloads.onChanged.addListener((delta) => {
  void queueManager.onChromeDownloadChanged(delta).catch(() => undefined);
});

chrome.downloads.onCreated.addListener((item) => {
  // Synchronous guard: our own exports and extension downloads must never be re-intercepted.
  if (item.byExtensionId === chrome.runtime.id) {
    return;
  }
  if (queueManager.isManagedChromeDownload(item.id)) {
    return;
  }
  void handleUntrackedDownload(item).catch(() => undefined);
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === popupWindowId) {
    popupWindowId = null;
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void handleMenuClick(info, tab).catch(() => undefined);
});

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    // A fresh install owns downloads from this moment on. An `update` keeps the
    // original epoch so upgrading never orphans in-flight work.
    if (details && details.reason === 'install') {
      const now = Date.now();
      installEpochPromise = Promise.resolve(now);
      try {
        await chrome.storage.local.set({ [INSTALL_EPOCH_KEY]: now });
      } catch {
        /* storage unavailable */
      }
    }

    // Every SW listener initializes the queue manager first (constraint 5).
    await queueManager.ensureInitialized();

    // A fresh install must not inherit header rules from a previous session.
    await clearAllSessionRules();

    try {
      chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError;
        chrome.contextMenus.create({
          id: MENU_ID_SPLIT,
          title: 'All-in-One: accelerate this link',
          contexts: ['link', 'selection'],
          documentUrlPatterns: ['<all_urls>'],
        });
        chrome.contextMenus.create({
          id: MENU_ID_IMAGE,
          title: 'All-in-One: download this image',
          contexts: ['image', 'selection'],
          documentUrlPatterns: ['<all_urls>'],
        });
      });
    } catch {
      /* contextMenus unavailable on this platform */
    }
  })();
});

/**
 * Close any leftover 'popup' window owned by this extension. The auto-popup
 * window is a real Chrome window; if Chrome restores the previous session it
 * would otherwise reappear on every launch. Cleaned up on startup.
 * @returns {Promise<void>}
 */
async function closeStalePopupWindows() {
  try {
    const wins = await chrome.windows.getAll({ populate: true });
    const popupUrlPrefix = chrome.runtime.getURL('src/ui/popup.html');
    for (const win of wins) {
      if (win.type !== 'popup') {
        continue;
      }
      const isOurs = (win.tabs || []).some((t) =>
        typeof t.url === 'string' && t.url.startsWith(popupUrlPrefix));
      if (isOurs) {
        popupWindowId = null;
        await chrome.windows.remove(win.id);
      }
    }
  } catch {
    /* windows API unavailable / already closed */
  }
}

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await queueManager.ensureInitialized().catch(() => undefined);
    await closeStalePopupWindows();
  })();
});

// Warm the queue manager so a restart replays persisted tasks and re-arms the
// semaphore. Registered listeners above are already live at this point.
//
// The orphan sweep walks the whole OPFS directory, so it runs once per worker
// lifetime instead of on every wake-up (MV3 respawns the worker constantly while
// downloads are running). A sweep is still reachable on demand via message.
let orphanSweepDone = false;
void queueManager.ensureInitialized()
  .then(() => {
    if (orphanSweepDone) {
      return undefined;
    }
    orphanSweepDone = true;
    return queueManager.cleanupOrphanOpfs();
  })
  .catch(() => {
    orphanSweepDone = false;
    return undefined;
  });
