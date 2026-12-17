/**
 * ResumeFetch Download Manager — Popup control surface (Phase 12).
 *
 * UI_SPEC_EN.md frozen contract. Every dynamic element below is built with
 * `document.createElement` + `textContent` (NEVER `innerHTML`) and uses the
 * exact class names from `src/ui/popup.css`.
 *
 * Focus preservation: `#task-list` is never rebuilt while an
 * `input.token-url-input` has focus; active task cards are updated in place
 * via `data-task-id` lookup.
 *
 * The ONLY inline style ever written is `progressFill.style.width` (allowed by
 * the spec's guardrail #3).
 */

import { TARGET, TASK_TYPE, TASK_STATUS, MSG, DEFAULT_CONFIG, buildMessage } from '../shared/protocol.js';
import {
  sanitizeFilename,
  inferFilenameFromUrl,
  expandUrlPattern,
  parseBulkUrls,
  formatBytes,
  clampConcurrency,
} from '../shared/utils.js';

/* ----------------------------------------------------------------------------
   State
   -------------------------------------------------------------------------- */

/** @type {number} */
let activeTabId = -1;

/** @type {string} */
let activeTabUrl = '';

/** @type {string} */
let currentPanel = 'tasks';

/** @type {Object} */
let engineConfig = { ...DEFAULT_CONFIG };

/** @type {'en'|'ko'} currently applied UI language */
let uiLang = 'en';

/** @type {Object[]} latest task records from the queue manager */
let tasksSnapshot = [];

/** @type {Object} latest scanned page (`archives` / `images` / `mediaLinks`) */
let scanData = { archives: [], images: [], mediaLinks: [], posterUrl: '' };

/** @type {Object[]} sniffed media items for the active tab */
let sniffedMedia = [];

/** @type {Map<string, Object>} taskId -> { root, refs } */
const taskCardById = new Map();

/** @type {Map<string, string>} taskId -> fresh URL draft (kept across syncs) */
const tokenDraftByTaskId = new Map();

/** @type {Map<string, Object>} archive key -> row refs */
const archiveRowByKey = new Map();

/** @type {Map<string, Object>} image URL -> card refs */
const imageCardByUrl = new Map();

/** @type {Map<string, Object>} stream key -> card refs */
const streamCardByKey = new Map();

/** @type {Set<string>} selected archive keys */
const selectedArchives = new Set();

/** @type {Set<string>} selected image URLs */
const selectedImages = new Set();

/** @type {Map<string, {w:number,h:number}>} tracked image dimensions */
const imageDims = new Map();

/** @type {string} current archive category filter */
let archiveCategory = 'all';

/** @type {ReturnType<typeof setTimeout>|null} */
let toastTimer = null;

/* ----------------------------------------------------------------------------
   DOM handles
   -------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);

const elToast = $('status-toast');

const elTabBtns = Array.from(document.querySelectorAll('.tab-btn'));
const elPanels = Array.from(document.querySelectorAll('.tab-panel'));
const elBadgeTasks = $('badge-tasks');
const elBadgeArchives = $('badge-archives');
const elBadgeImages = $('badge-images');
const elBadgeStreams = $('badge-streams');

const elManualUrl = $('manual-url-input');
const elManualFilename = $('manual-filename-input');
const elBtnManualSplit = $('btn-manual-split');
const elBtnClearFinished = $('btn-clear-finished');
const elBtnClearAll = $('btn-clear-all');
const elTaskList = $('task-list');

const elPatternUrl = $('pattern-url-input');
const elBtnPatternQueue = $('btn-pattern-add-queue');
const elBtnPatternSplit = $('btn-pattern-add-split');
const elArchiveSelectAll = $('archive-select-all');
const elArchiveFilter = $('archive-category-filter');
const elBtnArchiveQueue = $('btn-archive-dl-queue');
const elBtnArchiveSplit = $('btn-archive-dl-split');
const elArchiveList = $('archive-list');

const elImgMinWidth = $('img-min-width');
const elImgMinHeight = $('img-min-height');
const elImgIncludeUnknown = $('img-include-unknown');
const elImgSelectAll = $('img-select-all');
const elBtnImgBatch = $('btn-img-dl-batch');
const elImageGrid = $('image-grid');

const elStreamList = $('stream-list');

const elConcurrency = $('concurrency-select');
const elBtnRescan = $('btn-rescan');
const elBtnGcOpfs = $('btn-gc-opfs');
const elChkAutoIntercept = $('chk-auto-intercept');
const elChkSubfolder = $('chk-use-subfolder');
const elChkAutoPopup = $('chk-auto-popup');
const elBtnToggleExcludeDomain = $('btn-toggle-exclude-domain');
const elLangSelect = $('lang-select');
const elBtnUnlockRightClick = $('btn-unlock-rightclick');
const elBtnUnlockDrag = $('btn-unlock-drag');
const elBtnUnlockCopy = $('btn-unlock-copy');
const elBtnUnlockAll = $('btn-unlock-all');

/* ----------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

/**
 * @param {Node|null} node
 * @param {string|number} value
 */
function setText(node, value) {
  if (!node) {
    return;
  }
  const next = String(value);
  if (node.textContent !== next) {
    node.textContent = next;
  }
}

/**
 * @param {Element|null} node
 * @param {string} className
 * @param {boolean} on
 */
function setClass(node, className, on) {
  if (!node) {
    return;
  }
  node.classList.toggle(className, on === true);
}

/**
 * @param {string} message
 * @param {'info'|'success'|'warn'|'error'} [level='info']
 */
function toast(message, level = 'info') {
  elToast.textContent = message;
  elToast.className = `toast-${level}`;
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    elToast.textContent = 'Ready.';
    elToast.className = 'toast-info';
  }, 4000);
}

/**
 * @param {string} action
 * @param {Object} [payload]
 * @returns {Promise<Object>}
 */
async function sendCommand(action, payload) {
  try {
    const response = await chrome.runtime.sendMessage(
      buildMessage(TARGET.SW, action, payload || {}),
    );
    if (response && typeof response === 'object') {
      return response;
    }
    return { ok: false, error: 'no response' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'SW unavailable' };
  }
}

/**
 * Resolve the active target tab and URL (P16).
 * Handles standalone window mode (?window=1) and toolbar popup mode safely.
 * @returns {Promise<void>}
 */
async function resolveTargetTab() {
  const params = new URLSearchParams(window.location.search);
  const isWindow = params.get('window') === '1';
  if (isWindow) {
    document.body.classList.add('is-window-mode');
  }

  let tab = null;
  const sourceTabId = params.get('sourceTabId');
  if (sourceTabId) {
    try {
      tab = await chrome.tabs.get(Number(sourceTabId));
    } catch {
      tab = null;
    }
  }

  if (!tab && isWindow) {
    try {
      const tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
      for (const t of tabs) {
        if (t && typeof t.url === 'string' && /^https?:\/\//i.test(t.url)) {
          tab = t;
          break;
        }
      }
      if (!tab && tabs.length > 0) {
        tab = tabs[0];
      }
    } catch {
      tab = null;
    }
  }

  if (!tab) {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs.length > 0) {
        tab = tabs[0];
      }
    } catch {
      tab = null;
    }
  }

  activeTabId = tab && Number.isInteger(tab.id) ? tab.id : -1;
  activeTabUrl = (tab && typeof tab.url === 'string' && /^https?:\/\//i.test(tab.url)) ? tab.url : '';
}

/**
 * Per-element tooltip copy, keyed by element id: { en, ko }.
 */
const TOOLTIPS = {
  'lang-select': {
    en: 'UI language: English / Korean',
    ko: 'UI 언어: 영어 / 한국어',
  },
  'concurrency-select': {
    en: 'Number of simultaneous connections for split downloads (Range/HLS)',
    ko: '분할 다운로드(Range/HLS)에 사용할 동시 연결 수',
  },
  'btn-rescan': {
    en: 'Scan the active page for files, images and streams',
    ko: '활성 페이지에서 파일/이미지/스트림을 스캔합니다',
  },
  'btn-gc-opfs': {
    en: 'Delete orphaned temporary download files',
    ko: '고아 상태인 임시 다운로드 파일을 정리합니다',
  },
  'chk-auto-intercept': {
    en: 'Automatically intercept large downloads (≥ threshold) and accelerate them',
    ko: '큰 파일 다운로드를 자동으로 가로채 가속합니다',
  },
  'chk-use-subfolder': {
    en: 'Save batch/scanned files into a subfolder',
    ko: '배치/스캔 파일을 하위 폴더에 저장합니다',
  },
  'chk-auto-popup': {
    en: 'Open/focus the compact popup window on auto-intercept or token expiry',
    ko: '자동 인터셉트 또는 토큰 만료 시 작은 팝업 창을 엽니다',
  },
  'btn-toggle-exclude-domain': {
    en: 'Skip auto-intercept on the current site',
    ko: '현재 사이트에서 자동 인터셉트를 건너뜁니다',
  },
  'manual-url-input': {
    en: 'Paste URL, brace pattern like {01..15}, or multiple URLs (one per line)',
    ko: 'URL 또는 {01..15} 형태의 패턴, 여러 URL(줄바꿈 구분)을 붙여넣기',
  },
  'manual-filename-input': {
    en: 'Optional custom filename (overrides detected name)',
    ko: '사용자 지정 파일명 (선택, 감지된 이름 대체)',
  },
  'btn-manual-split': {
    en: 'Enqueue downloads using the best engine for each URL',
    ko: '각 URL에 가장 적합한 방식으로 다운로드를 추가합니다',
  },
  'btn-clear-finished': {
    en: 'Remove finished/failed tasks from the list',
    ko: '완료/실패 작업을 목록에서 제거합니다',
  },
  'btn-clear-all': {
    en: 'Cancel all downloads and clear the entire list',
    ko: '모든 다운로드를 취소하고 전체 목록을 비웁니다',
  },
  'pattern-url-input': {
    en: 'Pattern URL with {01..15} padding, e.g. https://cdn/f{3}.jpg',
    ko: '{01..15} 패딩이 있는 패턴 URL, 예: https://cdn/f{3}.jpg',
  },
  'btn-pattern-add-queue': {
    en: 'Add pattern URLs to the direct download queue',
    ko: '패턴 URL을 직접 다운로드 큐에 추가합니다',
  },
  'btn-pattern-add-split': {
    en: 'Add pattern URLs as multi-connection split downloads',
    ko: '패턴 URL을 멀티-커넥션 분할 다운로드로 추가합니다',
  },
  'archive-select-all': {
    en: 'Select / deselect all files',
    ko: '전체 파일 선택/해제',
  },
  'archive-category-filter': {
    en: 'Filter files by category',
    ko: '카테고리별 파일 필터',
  },
  'btn-archive-dl-queue': {
    en: 'Download selected files directly in parallel',
    ko: '선택한 파일을 병렬로 직접 다운로드합니다',
  },
  'btn-archive-dl-split': {
    en: 'Download selected files with multi-connection splitting',
    ko: '선택한 파일을 멀티-커넥션 분할로 다운로드합니다',
  },
  'img-min-width': {
    en: 'Minimum image width filter',
    ko: '최소 이미지 너비 필터',
  },
  'img-min-height': {
    en: 'Minimum image height filter',
    ko: '최소 이미지 높이 필터',
  },
  'img-include-unknown': {
    en: 'Include images with unknown dimensions (0×0)',
    ko: '크기를 알 수 없는(0×0) 이미지를 포함합니다',
  },
  'img-select-all': {
    en: 'Select / deselect all images',
    ko: '전체 이미지 선택/해제',
  },
  'btn-img-dl-batch': {
    en: 'Download all selected images directly',
    ko: '선택한 이미지를 직접 다운로드합니다',
  },
  'btn-unlock-rightclick': {
    en: 'Re-enable right-click (context menu) on the active page',
    ko: '활성 페이지에서 우클릭(컨텍스트 메뉴)을 다시 활성화합니다',
  },
  'btn-unlock-drag': {
    en: 'Re-enable dragging (images / links / text) on the active page',
    ko: '활성 페이지에서 드래그를 다시 활성화합니다',
  },
  'btn-unlock-copy': {
    en: 'Re-enable copying and text selection on the active page',
    ko: '활성 페이지에서 복사/텍스트 선택을 다시 활성화합니다',
  },
  'btn-unlock-all': {
    en: 'Remove all copy / drag / right-click restrictions at once',
    ko: '복사/드래그/우클릭 차단을 한 번에 모두 해제합니다',
  },
};

/**
 * Resolve the current-language tooltip for an element id.
 * @param {string} id
 * @returns {string}
 */
function tipText(id) {
  const tips = TOOLTIPS[id];
  return tips ? (uiLang === 'ko' ? tips.ko : tips.en) : '';
}

/**
 * Apply localized static text (labels, buttons, placeholders, tab names)
 * to fixed elements tagged with data-i18n.
 */
function applyStaticText() {
  const L10N = {
    'header-title': { en: 'ResumeFetch', ko: '올인원 다운로더' },
    'tab-tasks': { en: 'Tasks', ko: '작업' },
    'tab-archives': { en: 'Files', ko: '파일' },
    'tab-images': { en: 'Images', ko: '이미지' },
    'tab-streams': { en: 'Streams', ko: '스트림' },
    'tab-mouse': { en: 'Mouse', ko: '마우스' },
    'lbl-auto-intercept': { en: 'Auto ≥20MB', ko: '자동 ≥20MB' },
    'lbl-subfolder': { en: 'Subfolder', ko: '하위 폴더' },
    'lbl-auto-popup': { en: 'Auto Popup', ko: '자동 팝업' },
    'btn-rescan': { en: 'Scan', ko: '스캔' },
    'btn-gc-opfs': { en: 'GC', ko: '정리' },
    'manual-url-input': { en: 'Paste URL, {01..15} pattern, or multiple URLs (1 per line)', ko: 'URL 또는 {01..15} 패턴, 여러 URL(한 줄에 하나) 붙여넣기' },
    'manual-filename-input': { en: 'Filename (optional)', ko: '파일명 (선택)' },
    'btn-manual-split': { en: 'Download', ko: '다운로드' },
    'btn-clear-finished': { en: 'Clear done', ko: '완료 삭제' },
    'btn-clear-all': { en: 'Clear all', ko: '전체 지우기' },
    'pattern-url-input': { en: 'Pattern URL — {01..15} pads, e.g. https://cdn/f{3}.jpg', ko: '패턴 URL — {01..15} 패딩, 예: https://cdn/f{3}.jpg' },
    'btn-pattern-add-queue': { en: 'Add to queue', ko: '큐에 추가' },
    'btn-pattern-add-split': { en: 'Add split', ko: '분할 추가' },
    'lbl-archive-select-all': { en: 'Select all', ko: '전체 선택' },
    'btn-archive-dl-queue': { en: 'DL queue', ko: '큐로 다운로드' },
    'btn-archive-dl-split': { en: 'DL split', ko: '분할 다운로드' },
    'img-min-width': { en: 'W', ko: '폭' },
    'img-min-height': { en: 'H', ko: '높이' },
    'lbl-img-include-unknown': { en: '0×0', ko: '0×0' },
    'lbl-img-select-all': { en: 'Select all', ko: '전체 선택' },
    'btn-img-dl-batch': { en: 'DL batch', ko: '배치 다운로드' },
    'btn-unlock-rightclick': { en: 'Right-click', ko: '우클릭' },
    'btn-unlock-drag': { en: 'Drag', ko: '드래그' },
    'btn-unlock-copy': { en: 'Copy/Select', ko: '복사/선택' },
    'btn-unlock-all': { en: 'Remove all restrictions', ko: '모든 차단 해제' },
    'mouse-hint': { en: 'Remove site-level copy / drag / right-click blocks on the active page.', ko: '활성 페이지에서 복사/드래그/우클릭 차단을 해제합니다.' },
  };
  const isKo = uiLang === 'ko';
  for (const [key, pair] of Object.entries(L10N)) {
    const node = document.querySelector(`[data-i18n="${key}"]`);
    if (!node) {
      continue;
    }
    const text = isKo ? pair.ko : pair.en;
    if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') {
      node.placeholder = text;
    } else {
      node.textContent = text;
    }
  }

  const catEl = document.getElementById('archive-category-filter');
  if (catEl) {
    const catMap = {
      all: ['All categories', '전체 카테고리'],
      archive: ['Archive', '아카이브'],
      document: ['Document', '문서'],
      installer: ['Installer', '설치 프로그램'],
      media: ['Media', '미디어'],
      other: ['Other', '기타'],
    };
    for (const opt of Array.from(catEl.options)) {
      const pair = catMap[opt.value];
      if (pair) {
        opt.textContent = isKo ? pair[1] : pair[0];
      }
    }
  }

  const ccEl = document.getElementById('concurrency-select');
  if (ccEl) {
    for (const opt of Array.from(ccEl.options)) {
      const m = /^(\d+)/.exec(opt.textContent);
      if (m) {
        opt.textContent = isKo ? `${m[1]} 스레드` : `${m[1]} threads`;
      }
    }
  }
}

/**
 * Apply the active UI language to the language control, tooltips, and labels.
 */
function applyLanguage() {
  if (elLangSelect) {
    elLangSelect.value = uiLang === 'ko' ? 'ko' : 'en';
  }
  applyStaticText();
  for (const id of Object.keys(TOOLTIPS)) {
    const node = document.getElementById(id);
    if (node) {
      node.title = tipText(id);
    }
  }
  updateExcludeDomainBtn();
}

/**
 * Update the Skip Site (#btn-toggle-exclude-domain) button state and label (P16).
 */
function updateExcludeDomainBtn() {
  if (!elBtnToggleExcludeDomain) {
    return;
  }
  let host = '';
  try {
    if (activeTabUrl) {
      host = new URL(activeTabUrl).hostname.toLowerCase();
    }
  } catch {
    host = '';
  }
  if (!host) {
    elBtnToggleExcludeDomain.disabled = true;
    elBtnToggleExcludeDomain.textContent = uiLang === 'ko' ? '건너뛰기' : 'Skip Site';
    elBtnToggleExcludeDomain.classList.remove('is-excluded');
    elBtnToggleExcludeDomain.title = uiLang === 'ko'
      ? '건너뛸 활성 웹페이지 도메인이 없습니다'
      : 'No active webpage domain to skip';
    return;
  }
  elBtnToggleExcludeDomain.disabled = false;
  const isExcluded = Array.isArray(engineConfig.excludedDomains) && engineConfig.excludedDomains.includes(host);
  if (isExcluded) {
    elBtnToggleExcludeDomain.textContent = uiLang === 'ko' ? '건너뜀 ✓' : 'Skipped ✓';
    elBtnToggleExcludeDomain.classList.add('is-excluded');
    elBtnToggleExcludeDomain.title = uiLang === 'ko'
      ? `자동 인터셉트가 ${host}에서 건너뛰집니다. 클릭하여 다시 활성화합니다.`
      : `Auto-intercept is skipped for ${host}. Click to re-enable.`;
  } else {
    elBtnToggleExcludeDomain.textContent = uiLang === 'ko' ? '건너뛰기' : 'Skip Site';
    elBtnToggleExcludeDomain.classList.remove('is-excluded');
    elBtnToggleExcludeDomain.title = uiLang === 'ko'
      ? `${host}에서 자동 인터셉트 건너뛰기`
      : `Skip auto-intercept on ${host}`;
  }
}

/**
 * @returns {{ referer?: string, origin?: string }}
 */
function readEnvHeaders() {
  if (!activeTabUrl) {
    return {};
  }
  try {
    return {
      referer: activeTabUrl,
      origin: new URL(activeTabUrl).origin,
    };
  } catch {
    return { referer: activeTabUrl };
  }
}

/**
 * @returns {string}
 */
function readSubfolder() {
  if (engineConfig.useSubfolderForBatch) {
    return 'aio-batch';
  }
  return '';
}

/**
 * @param {string} url
 * @param {string} engine  'auto' | 'direct' | 'split'
 * @returns {string}
 */
function typeForUrl(url, engine) {
  if (/\.(m3u8|mpd)(?:[?#]|$)/i.test(url)) {
    return TASK_TYPE.HLS_STREAM;
  }
  if (engine === 'split') {
    return TASK_TYPE.RANGE_SPLIT;
  }
  if (/\.(jpe?g|png|webp|gif|bmp|tiff?|svg|avif|ico)(?:[?#]|$)/i.test(url)) {
    return TASK_TYPE.SINGLE_DIRECT_IMAGE;
  }
  if (engine === 'direct') {
    return TASK_TYPE.SINGLE_DIRECT_ARCHIVE;
  }
  if (/\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso|apk|exe|msi|dmg|pkg|bin|mp4|mkv|webm|mov|avi)(?:[?#]|$)/i.test(url)) {
    return TASK_TYPE.RANGE_SPLIT;
  }
  return TASK_TYPE.SINGLE_DIRECT_ARCHIVE;
}

/**
 * @returns {Object[]}
 */
function itemsFromManual() {
  const raw = elManualUrl.value;
  const headers = readEnvHeaders();
  const subfolder = readSubfolder();
  const typedName = elManualFilename.value.trim();
  const items = [];

  // Brace pattern (e.g. "{01..15}" or "{1..3}")
  if (raw.includes('{')) {
    try {
      const urls = expandUrlPattern(raw, 1, 1, 1);
      for (const url of urls) {
        items.push({
          type: typeForUrl(url, 'auto'),
          url,
          filename: typedName || inferFilenameFromUrl(url),
          subfolder,
          headers,
        });
      }
      return items;
    } catch {
      /* fall through to line-by-line */
    }
  }

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && /^https?:\/\//i.test(line));
  for (const url of lines) {
    items.push({
      type: typeForUrl(url, 'auto'),
      url,
      filename: (lines.length === 1 && typedName) ? typedName : inferFilenameFromUrl(url),
      subfolder,
      headers,
    });
  }
  return items;
}

/* ----------------------------------------------------------------------------
   Tab switching
   -------------------------------------------------------------------------- */

/**
 * @param {string} panel
 */
function setPanel(panel) {
  currentPanel = panel;
  for (const btn of elTabBtns) {
    setClass(btn, 'active', btn.dataset.panel === panel);
  }
  for (const panelEl of elPanels) {
    setClass(panelEl, 'active', panelEl.id === `panel-${panel}`);
  }
}

/* ----------------------------------------------------------------------------
   Task cards (Tab 1) — in-place update, never rebuilt while token field focused
   -------------------------------------------------------------------------- */

const STATUS_LABEL = {
  [TASK_STATUS.QUEUED]: 'Queued',
  [TASK_STATUS.PROBING]: 'Probing',
  [TASK_STATUS.DOWNLOADING]: 'Downloading',
  [TASK_STATUS.PAUSED_USER]: 'Paused',
  [TASK_STATUS.PAUSED_TOKEN_EXPIRED]: 'Token expired',
  [TASK_STATUS.EXPORTING]: 'Exporting',
  [TASK_STATUS.COMPLETED]: 'Done',
  [TASK_STATUS.FAILED]: 'Failed',
};

const STATUS_MODIFIER = {
  [TASK_STATUS.QUEUED]: 'status-queued',
  [TASK_STATUS.PROBING]: 'status-probing',
  [TASK_STATUS.DOWNLOADING]: 'status-downloading',
  [TASK_STATUS.PAUSED_USER]: 'status-paused',
  [TASK_STATUS.PAUSED_TOKEN_EXPIRED]: 'status-expired',
  [TASK_STATUS.EXPORTING]: 'status-exporting',
  [TASK_STATUS.COMPLETED]: 'status-completed',
  [TASK_STATUS.FAILED]: 'status-failed',
};

const ACTIVE_STATUSES = [
  TASK_STATUS.PROBING,
  TASK_STATUS.DOWNLOADING,
  TASK_STATUS.EXPORTING,
];

const RESUMABLE_STATUSES = [
  TASK_STATUS.PAUSED_USER,
  TASK_STATUS.PAUSED_TOKEN_EXPIRED,
];

/**
 * @param {Object} task
 * @returns {Object}
 */
function createTaskCard(task) {
  const root = el('div', 'task-card');
  root.dataset.taskId = task.id;

  const header = el('div', 'task-header');
  const filename = el('div', 'task-filename', task.filename);
  filename.title = task.filename;
  const badge = el('span', 'status-badge', STATUS_LABEL[task.status] || task.status);
  header.append(filename, badge);

  const track = el('div', 'progress-track');
  const fill = el('div', 'progress-bar-fill');
  track.appendChild(fill);

  const meta = el('div', 'task-meta');

  const actions = el('div', 'task-actions');
  const pauseBtn = el('button', 'btn btn-sm', 'Pause');
  const resumeBtn = el('button', 'btn btn-sm', 'Resume');
  const cancelBtn = el('button', 'btn btn-sm', 'Cancel');
  actions.append(pauseBtn, resumeBtn, cancelBtn);

  const errEl = el('div', 'task-error');
  errEl.hidden = true;

  const tokenBox = el('div', 'token-recovery-box');
  const tokenHint = el('div', 'token-recovery-hint');
  tokenHint.hidden = true;
  const tokenInput = el('input', 'token-url-input input');
  tokenInput.type = 'text';
  tokenInput.spellcheck = false;
  tokenInput.placeholder = 'Paste fresh signed URL';
  const tokenBtn = el('button', 'btn-token-resume btn btn-primary btn-sm', 'Swap URL & Resume');
  tokenBox.append(tokenHint, tokenInput, tokenBtn);

  root.append(header, track, meta, actions, errEl, tokenBox);

  pauseBtn.addEventListener('click', () => {
    void sendCommand(MSG.CMD_PAUSE_TASK, { taskId: task.id });
  });
  resumeBtn.addEventListener('click', () => {
    void sendCommand(MSG.CMD_RESUME_TASK, { taskId: task.id });
  });
  cancelBtn.addEventListener('click', () => {
    void sendCommand(MSG.CMD_CANCEL_TASK, { taskId: task.id });
  });
  tokenInput.addEventListener('input', () => {
    const value = tokenInput.value.trim();
    if (value.length > 0) {
      tokenDraftByTaskId.set(task.id, value);
    } else {
      tokenDraftByTaskId.delete(task.id);
    }
  });
  tokenBtn.addEventListener('click', () => {
    const draft = tokenDraftByTaskId.get(task.id) || tokenInput.value.trim();
    if (draft.length === 0) {
      toast('Fresh URL required before resume.', 'warn');
      return;
    }
    void (async () => {
      const updated = await sendCommand(MSG.CMD_UPDATE_TOKEN_URL, { taskId: task.id, newUrl: draft });
      if (!updated.ok) {
        toast(`Token swap failed: ${updated.error}`, 'error');
        return;
      }
      tokenDraftByTaskId.delete(task.id);
      await sendCommand(MSG.CMD_RESUME_TASK, { taskId: task.id });
      toast('URL swapped; resuming from saved bytes.', 'success');
    })();
  });

  const refs = { root, filename, badge, fill, meta, errEl, tokenBox, tokenHint, tokenInput, pauseBtn, resumeBtn, cancelBtn };
  taskCardById.set(task.id, refs);
  elTaskList.appendChild(root);
  return refs;
}

/**
 * @param {Object} refs
 * @param {Object} task
 */
function updateTaskCard(refs, task) {
  const { filename, badge, fill, meta, errEl, tokenBox, tokenHint, tokenInput, pauseBtn, resumeBtn, cancelBtn } = refs;

  if (filename.textContent !== task.filename) {
    filename.textContent = task.filename;
    filename.title = task.filename;
  }

  const statusLabel = STATUS_LABEL[task.status] || task.status;
  if (badge.textContent !== statusLabel) {
    badge.textContent = statusLabel;
  }
  const modifier = STATUS_MODIFIER[task.status] || 'status-queued';
  for (const cls of Object.values(STATUS_MODIFIER)) {
    setClass(badge, cls, cls === modifier);
  }

  const total = Number(task.totalSize) || 0;
  const downloaded = Number(task.downloadedBytes) || 0;
  const speed = Number(task.speedBps) || 0;
  const pct = total > 0 ? (downloaded / total) * 100 : 0;

  // The single permitted dynamic inline style (spec guardrail #3).
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  setClass(fill, 'is-done', task.status === TASK_STATUS.COMPLETED);
  setClass(fill, 'is-error', task.status === TASK_STATUS.FAILED);

  const throttledText = (Number(task.effectiveConcurrency) > 0 && Number(task.concurrency) > 0 && task.effectiveConcurrency < task.concurrency)
    ? ` · ${task.effectiveConcurrency}/${task.concurrency} threads`
    : '';

  // Where the starting connection count came from. 'config' is the plain default
  // and needs no label; 'host' means the built-in per-host table applied, so a
  // surprise value is explainable instead of looking like a bug.
  const seedLabel = task.seedSource === 'host' ? ' · host seed'
    : task.seedSource === 'learned' ? ' · learned'
      : '';
  const seedWhy = typeof task.seedNote === 'string' ? task.seedNote : '';
  // Always assign: cards are reused between renders, so a missing note must
  // clear the previous tooltip instead of leaving a stale explanation.
  if (meta.title !== seedWhy) {
    meta.title = seedWhy;
  }

  const metaText = total > 0
    ? `${formatBytes(downloaded)} / ${formatBytes(total)} · ${formatBytes(speed)}/s${throttledText}${seedLabel}`
    : `${formatBytes(downloaded)} · ${formatBytes(speed)}/s${throttledText}${seedLabel}`;
  if (meta.textContent !== metaText) {
    meta.textContent = metaText;
  }

  const hasError = typeof task.error === 'string' && task.error.length > 0;
  if (hasError) {
    errEl.textContent = task.error;
  }
  errEl.hidden = !hasError;

  const needsToken = task.status === TASK_STATUS.PAUSED_TOKEN_EXPIRED;
  tokenBox.hidden = !needsToken;

  if (needsToken) {
    const hasZeroChunks = !Array.isArray(task.completedChunks) || task.completedChunks.length === 0;
    if (hasZeroChunks) {
      tokenHint.textContent = "Token rejected (may be single-use). Paste a fresh link below, or right-click the link -> 'All-in-One: accelerate this link' next time.";
      tokenHint.hidden = false;
    } else {
      tokenHint.hidden = true;
    }

    if (document.activeElement !== tokenInput) {
      const draft = tokenDraftByTaskId.get(task.id);
      const desired = draft || task.url;
      if (tokenInput.value !== desired) {
        tokenInput.value = desired;
      }
    }
  } else if (tokenHint) {
    tokenHint.hidden = true;
  }

  pauseBtn.disabled = !ACTIVE_STATUSES.includes(task.status);
  resumeBtn.disabled = !RESUMABLE_STATUSES.includes(task.status);
}

/**
 * @param {Object[]} tasks
 */
function renderTasks(tasks) {
  const seen = new Set();

  for (const task of tasks) {
    seen.add(task.id);
    const existing = taskCardById.get(task.id);
    if (existing) {
      updateTaskCard(existing, task);
    } else {
      createTaskCard(task);
    }
  }

  for (const [taskId, refs] of Array.from(taskCardById.entries())) {
    if (!seen.has(taskId)) {
      refs.root.remove();
      taskCardById.delete(taskId);
      tokenDraftByTaskId.delete(taskId);
    }
  }

  const empty = elTaskList.querySelector('.empty-state');
  if (tasks.length === 0) {
    if (!empty) {
      elTaskList.appendChild(el('div', 'empty-state', 'No tasks yet. Paste a URL above to download.'));
    }
  } else if (empty) {
    empty.remove();
  }

  setText(elBadgeTasks, String(tasks.length));
}

/* ----------------------------------------------------------------------------
   Archives (Tab 2)
   -------------------------------------------------------------------------- */

const CATEGORY_EXT = [
  ['archive', /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst)(?:[?#]|$)/i],
  ['document', /\.(pdf|epub|mobi|azw3|docx?|xlsx?|pptx?|txt|md)(?:[?#]|$)/i],
  ['installer', /\.(exe|msi|dmg|pkg|apk|msu|deb|rpm|iso)(?:[?#]|$)/i],
  ['media', /\.(mp4|mkv|webm|mov|avi|mp3|m4a|wav|flac|ogg|opus)(?:[?#]|$)/i],
];

/**
 * @param {string} url
 * @returns {string}
 */
function categoryForUrl(url) {
  for (const [cat, re] of CATEGORY_EXT) {
    if (re.test(url)) {
      return cat;
    }
  }
  return 'other';
}

/**
 * @param {string} url
 * @returns {string}
 */
function archiveKey(url) {
  return `a|${url}`;
}

/**
 * @param {Object} entry
 * @returns {Object}
 */
function createArchiveRow(entry) {
  const key = archiveKey(entry.url);
  const root = el('div', 'archive-row');

  const check = el('input', 'archive-check');
  check.type = 'checkbox';
  check.checked = selectedArchives.has(key);
  check.addEventListener('change', () => {
    if (check.checked) {
      selectedArchives.add(key);
    } else {
      selectedArchives.delete(key);
    }
  });

  const info = el('div', 'archive-info');
  const nameEl = el('div', 'archive-name', entry.filename || entry.url);
  const subEl = el('div', 'archive-sub', entry.url);
  info.append(nameEl, subEl);

  const cat = categoryForUrl(entry.url);
  const catBadge = el('span', `cat-badge cat-${cat}`, cat);

  root.append(check, info, catBadge);

  root.addEventListener('click', (e) => {
    if (e.target === check) {
      return;
    }
    check.checked = !check.checked;
    if (check.checked) {
      selectedArchives.add(key);
    } else {
      selectedArchives.delete(key);
    }
  });

  const refs = { root, check };
  archiveRowByKey.set(key, refs);
  elArchiveList.appendChild(root);
  return refs;
}

/**
 * Render rows for the current category filter. Selection is preserved in
 * `selectedArchives`, independent of the DOM.
 */
function renderArchives() {
  const data = scanData.archives || [];

  const visibleKeys = new Set();
  for (const entry of data) {
    const cat = categoryForUrl(entry.url);
    if (archiveCategory !== 'all' && cat !== archiveCategory) {
      continue;
    }
    visibleKeys.add(archiveKey(entry.url));
  }

  for (const [key, refs] of Array.from(archiveRowByKey.entries())) {
    if (!visibleKeys.has(key)) {
      refs.root.remove();
      archiveRowByKey.delete(key);
    }
  }

  for (const entry of data) {
    const key = archiveKey(entry.url);
    const cat = categoryForUrl(entry.url);
    if (archiveCategory !== 'all' && cat !== archiveCategory) {
      continue;
    }
    if (!archiveRowByKey.has(key)) {
      createArchiveRow(entry);
    }
  }

  const empty = elArchiveList.querySelector('.empty-state');
  if (archiveRowByKey.size === 0) {
    if (!empty) {
      elArchiveList.appendChild(el('div', 'empty-state', 'No files found. Run Scan in the header.'));
    }
  } else if (empty) {
    empty.remove();
  }

  setText(elBadgeArchives, String(data.length));
}

/**
 * @returns {Object[]}
 */
function selectedArchiveEntries() {
  const out = [];
  for (const entry of scanData.archives || []) {
    if (selectedArchives.has(archiveKey(entry.url))) {
      out.push(entry);
    }
  }
  return out;
}

/* ----------------------------------------------------------------------------
   Images (Tab 3)
   -------------------------------------------------------------------------- */

/**
 * @param {string} url
 * @returns {Promise<{w:number,h:number}>}
 */
function loadImageDims(url) {
  if (imageDims.has(url)) {
    return Promise.resolve(imageDims.get(url));
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const dims = { w: img.naturalWidth || 0, h: img.naturalHeight || 0 };
      imageDims.set(url, dims);
      resolve(dims);
    };
    img.onerror = () => {
      const dims = { w: 0, h: 0 };
      imageDims.set(url, dims);
      resolve(dims);
    };
    img.src = url;
  });
}

/**
 * @param {Object} entry
 * @returns {Promise<void>}
 */
async function createImageCard(entry) {
  const dims = await loadImageDims(entry.url);

  if (imageCardByUrl.has(entry.url)) {
    const existing = imageCardByUrl.get(entry.url);
    const metaText = dims.w > 0
      ? `${entry.filename} · ${dims.w}×${dims.h}`
      : `${entry.filename} · 0×0`;
    if (existing.meta.textContent !== metaText) {
      existing.meta.textContent = metaText;
    }
    return existing;
  }

  const root = el('div', 'image-card');
  if (selectedImages.has(entry.url)) {
    root.classList.add('selected');
  }

  const wrap = el('div', 'image-thumb-wrap');
  const img = el('img', 'image-thumb');
  img.loading = 'lazy';
  img.src = entry.url;
  img.alt = entry.filename;

  const ext = (entry.filename.split('.').pop() || 'IMG').toUpperCase();
  const fallback = el('div', 'image-fallback', `${ext} · Preview Blocked`);
  fallback.hidden = true;

  img.addEventListener('error', () => {
    img.hidden = true;
    fallback.hidden = false;
  });

  const overlay = el('input', 'image-check-overlay');
  overlay.type = 'checkbox';
  overlay.checked = selectedImages.has(entry.url);
  overlay.addEventListener('change', (event) => {
    event.stopPropagation();
    if (overlay.checked) {
      selectedImages.add(entry.url);
      root.classList.add('selected');
    } else {
      selectedImages.delete(entry.url);
      root.classList.remove('selected');
    }
  });

  wrap.append(img, fallback, overlay);

  const metaText = dims.w > 0
    ? `${entry.filename} · ${dims.w}×${dims.h}`
    : `${entry.filename} · 0×0`;
  const meta = el('div', 'image-meta', metaText);

  root.addEventListener('click', () => {
    overlay.checked = !overlay.checked;
    if (overlay.checked) {
      selectedImages.add(entry.url);
      root.classList.add('selected');
    } else {
      selectedImages.delete(entry.url);
      root.classList.remove('selected');
    }
  });

  root.append(wrap, meta);
  const refs = { root, img, fallback, overlay, meta };
  imageCardByUrl.set(entry.url, refs);
  elImageGrid.appendChild(root);
  return refs;
}

/**
 * Re-render the image grid against the current min-size filter.
 * @returns {Promise<void>}
 */
async function renderImages() {
  const minW = Number(elImgMinWidth.value) || 0;
  const minH = Number(elImgMinHeight.value) || 0;
  const includeUnknown = elImgIncludeUnknown.checked;

  const visible = new Set();

  for (const entry of scanData.images || []) {
    const dims = await loadImageDims(entry.url);
    let keep = true;
    if (dims.w === 0 && dims.h === 0) {
      keep = includeUnknown;
    } else if (dims.w < minW || dims.h < minH) {
      keep = false;
    }
    if (keep) {
      visible.add(entry.url);
    }
  }

  for (const [url, card] of Array.from(imageCardByUrl.entries())) {
    if (!visible.has(url)) {
      card.root.remove();
      imageCardByUrl.delete(url);
    }
  }

  for (const entry of scanData.images || []) {
    if (visible.has(entry.url) && !imageCardByUrl.has(entry.url)) {
      await createImageCard(entry);
    }
  }

  const empty = elImageGrid.querySelector('.empty-state');
  if (imageCardByUrl.size === 0) {
    if (!empty) {
      elImageGrid.appendChild(el('div', 'empty-state', 'No matching images. Run Scan in the header.'));
    }
  } else if (empty) {
    empty.remove();
  }

  setText(elBadgeImages, String((scanData.images || []).length));
}

/* ----------------------------------------------------------------------------
   Streams (Tab 4)
   -------------------------------------------------------------------------- */

const STREAM_BADGE = {
  m3u8: 'badge-m3u8',
  mpd: 'badge-mpd',
  direct: 'badge-direct',
  audio: 'badge-audio',
  live: 'badge-live',
};

const STREAM_LABEL = {
  m3u8: 'm3u8',
  mpd: 'mpd',
  direct: 'direct',
  audio: 'audio',
  live: 'live',
};

const VIDEO_FILE_RE = /\.(mp4|m4v|webm|mkv|mov|ogv)(?:[?#]|$)/i;

/**
 * What a stream card can show as its picture: a real first frame for plain
 * video files, the page's cover image for HLS/DASH (their URLs hold no
 * picture), nothing for the rest.
 * @param {Object} entry
 * @returns {{ kind: 'video'|'image'|'none', src: string }}
 */
function streamThumbSource(entry) {
  if (entry.type === 'direct' && VIDEO_FILE_RE.test(entry.url)) {
    return { kind: 'video', src: entry.url };
  }
  if ((entry.type === 'm3u8' || entry.type === 'mpd') && scanData.posterUrl) {
    return { kind: 'image', src: scanData.posterUrl };
  }
  return { kind: 'none', src: '' };
}

/**
 * Fill a card's thumbnail slot. Re-running with the same source is a no-op,
 * so the periodic state sync never reloads the video.
 * @param {{ thumbWrap: Element, thumbKey: string|null }} refs
 * @param {Object} entry
 */
function fillStreamThumb(refs, entry) {
  const source = streamThumbSource(entry);
  const key = `${source.kind}|${source.src}`;
  if (refs.thumbKey === key) {
    return;
  }
  refs.thumbKey = key;

  const showFallback = () => {
    refs.thumbWrap.replaceChildren(el('div', 'stream-thumb-fallback', STREAM_LABEL[entry.type] || 'media'));
  };

  if (source.kind === 'video') {
    const video = el('video', 'stream-thumb');
    video.muted = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.addEventListener('error', showFallback);
    video.src = `${source.src.split('#')[0]}#t=0.1`;
    refs.thumbWrap.replaceChildren(video);
  } else if (source.kind === 'image') {
    const img = el('img', 'stream-thumb');
    img.loading = 'lazy';
    img.alt = entry.filename || '';
    img.addEventListener('error', showFallback);
    img.src = source.src;
    refs.thumbWrap.replaceChildren(img);
  } else {
    showFallback();
  }
}

/**
 * @param {string} url
 * @returns {string}
 */
function streamKey(url) {
  return `s|${url}`;
}

/**
 * @param {Object} entry
 * @returns {Object}
 */
function createStreamCard(entry) {
  const key = streamKey(entry.url);
  const root = el('div', 'stream-card');

  const header = el('div', 'stream-header');
  const type = entry.type === 'live' ? 'live' : (entry.type || 'direct');
  const badge = el('span', 'stream-type-badge', STREAM_LABEL[type] || type);
  badge.classList.add(STREAM_BADGE[type] || 'badge-direct');
  const nameEl = el('div', 'stream-name', entry.filename || entry.url);
  header.append(badge, nameEl);

  const urlEl = el('div', 'stream-url', entry.url);

  const actions = el('div', 'stream-actions');
  const dlBtn = el('button', 'btn', 'Download');
  actions.appendChild(dlBtn);

  // HLS/MPD cards get a Probe button (renders `.variant-controls` on success).
  if (type === 'm3u8' || type === 'mpd') {
    const probeBtn = el('button', 'btn', 'Probe');
    probeBtn.addEventListener('click', () => {
      probeBtn.disabled = true;
      probeBtn.textContent = 'Probing…';
      void probeAndRenderVariants(entry.url, root).finally(() => {
        probeBtn.disabled = false;
        probeBtn.textContent = 'Probe';
      });
    });
    actions.insertBefore(probeBtn, dlBtn);
  }

  const thumbWrap = el('div', 'stream-thumb-wrap');
  root.append(thumbWrap, header, urlEl, actions);

  dlBtn.addEventListener('click', () => {
    const taskType = (type === 'm3u8' || type === 'mpd')
      ? TASK_TYPE.HLS_STREAM
      : TASK_TYPE.SINGLE_DIRECT_ARCHIVE;
    void sendCommand(MSG.CMD_ENQUEUE_TASKS, {
      items: [{
        type: taskType,
        url: entry.url,
        filename: entry.filename || inferFilenameFromUrl(entry.url),
        subfolder: readSubfolder(),
        headers: readEnvHeaders(),
      }],
    }).then((r) => {
      if (r.ok && (Array.isArray(r.taskIds) ? r.taskIds.length : 0) > 0) {
        toast(`Queued stream: ${entry.filename || 'stream'}`, 'success');
      } else if (r.ok) {
        toast('Already downloaded — skipped.', 'warn');
      } else {
        toast(`Enqueue failed: ${r.error}`, 'error');
      }
    });
  });

  // Live streams are auto-detected during probe and reported back.
  const refs = { root, badge, nameEl, urlEl, dlBtn, thumbWrap, thumbKey: null };
  fillStreamThumb(refs, entry);
  streamCardByKey.set(key, refs);
  elStreamList.appendChild(root);
  return refs;
}

/**
 * Probe an HLS/MPD stream and render `.variant-controls` (and an optional
 * `.audio-track-row`) into the given card root.
 * @param {string} streamUrl
 * @param {Element} cardRoot
 */
async function probeAndRenderVariants(streamUrl, cardRoot) {
  const existing = cardRoot.querySelector('.variant-controls');
  if (existing) {
    existing.remove();
  }

  const response = await sendCommand(MSG.CMD_PROBE_HLS_VARIANTS, { url: streamUrl });
  if (!response.ok || !response.result) {
    toast(`Probe failed: ${response.error || 'no result'}`, 'error');
    return;
  }

  const result = response.result;
  const controls = el('div', 'variant-controls');
  const variants = Array.isArray(result.variants) ? result.variants : [];

  if (variants.length > 0) {
    const row = el('div', 'variant-row');
    const select = el('select', 'variant-select select');
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = `Auto (highest ${variants[0].bandwidth} bps)`;
    select.appendChild(autoOpt);
    for (const v of variants) {
      const opt = document.createElement('option');
      opt.value = v.url;
      opt.textContent = v.resolution ? `${v.bandwidth} bps · ${v.resolution}` : `${v.bandwidth} bps`;
      select.appendChild(opt);
    }
    const dlVariant = el('button', 'btn-dl-variant btn btn-primary btn-sm', 'Download variant');
    dlVariant.addEventListener('click', () => {
      const targetUrl = select.value || (variants[0] && variants[0].url);
      if (!targetUrl) {
        return;
      }
      void enqueueAndReport([{
        type: TASK_TYPE.HLS_STREAM,
        url: targetUrl,
        filename: inferFilenameFromUrl(targetUrl).replace(/\.(m3u8|mpd)$/i, '.mp4'),
        subfolder: readSubfolder(),
        headers: readEnvHeaders(),
      }], 'variant');
    });
    row.append(select, dlVariant);
    controls.appendChild(row);
  }

  const audioTracks = Array.isArray(result.audioTracks) ? result.audioTracks : [];
  if (audioTracks.length > 0) {
    const audioRow = el('div', 'audio-track-row');
    const notice = el('span', 'badge-audio', 'Separate audio track detected');
    const dlAudio = el('button', 'btn-dl-audio btn btn-sm', 'Download audio');
    dlAudio.addEventListener('click', () => {
      void enqueueAndReport([{
        type: TASK_TYPE.SINGLE_DIRECT_ARCHIVE,
        url: audioTracks[0].url,
        filename: inferFilenameFromUrl(audioTracks[0].url),
        subfolder: readSubfolder(),
        headers: readEnvHeaders(),
      }], 'audio track');
    });
    audioRow.append(notice, dlAudio);
    controls.appendChild(audioRow);
  }

  cardRoot.appendChild(controls);
}

/**
 * Re-render the streams list from sniffed media + scanned mediaLinks.
 */
function renderStreams() {
  const entries = [];
  const seenUrls = new Set();

  for (const item of sniffedMedia) {
    const itemType = item.type || 'direct';
    if (!seenUrls.has(item.url)) {
      seenUrls.add(item.url);
      entries.push({ url: item.url, filename: item.filename, type: itemType, live: false });
    }
  }

  for (const link of scanData.mediaLinks || []) {
    if (seenUrls.has(link.url)) {
      continue;
    }
    seenUrls.add(link.url);
    let type = 'direct';
    if (/\.(m3u8)(?:[?#]|$)/i.test(link.url)) {
      type = 'm3u8';
    } else if (/\.(mpd)(?:[?#]|$)/i.test(link.url)) {
      type = 'mpd';
    }
    entries.push({ url: link.url, filename: link.filename, type, live: false });
  }

  const currentKeys = new Set(entries.map((e) => streamKey(e.url)));

  for (const [key, refs] of Array.from(streamCardByKey.entries())) {
    if (!currentKeys.has(key)) {
      refs.root.remove();
      streamCardByKey.delete(key);
    }
  }

  for (const entry of entries) {
    const key = streamKey(entry.url);
    if (!streamCardByKey.has(key)) {
      createStreamCard(entry);
    } else {
      fillStreamThumb(streamCardByKey.get(key), entry);
    }
  }

  const empty = elStreamList.querySelector('.empty-state');
  if (streamCardByKey.size === 0) {
    if (!empty) {
      elStreamList.appendChild(el('div', 'empty-state', 'No streams detected. Run Scan in the header.'));
    }
  } else if (empty) {
    empty.remove();
  }

  setText(elBadgeStreams, String(entries.length));
}

/* ----------------------------------------------------------------------------
   State application + scan
   -------------------------------------------------------------------------- */

/**
 * @param {Object} state
 */
function applyState(state) {
  if (!state || typeof state !== 'object') {
    return;
  }

  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  tasksSnapshot = tasks;
  renderTasks(tasks);

  if (state.config) {
    engineConfig = { ...DEFAULT_CONFIG, ...(state.config) };
    if (document.activeElement !== elConcurrency) {
      elConcurrency.value = String(clampConcurrency(engineConfig.rangeConcurrency));
    }
    if (document.activeElement !== elChkAutoIntercept) {
      elChkAutoIntercept.checked = engineConfig.autoInterceptEnabled === true;
    }
    if (document.activeElement !== elChkSubfolder) {
      elChkSubfolder.checked = engineConfig.useSubfolderForBatch === true;
    }
    if (elChkAutoPopup && document.activeElement !== elChkAutoPopup) {
      elChkAutoPopup.checked = engineConfig.autoPopupWindow === true;
    }
    uiLang = engineConfig.language === 'ko' ? 'ko' : 'en';
    applyLanguage();
  }

  const tabBucket = state.mediaByTab || {};
  const mediaList = Array.isArray(tabBucket[String(activeTabId)]) ? tabBucket[String(activeTabId)] : [];
  sniffedMedia = mediaList;
  renderStreams();
}

/**
 * Run the DOM scanner on the active tab and re-render Files/Images/Streams.
 * @returns {Promise<void>}
 */
async function scanActiveTab() {
  toast('Scanning page…', 'info');
  const response = await sendCommand(MSG.CMD_SCAN_ACTIVE_TAB, { tabId: activeTabId });
  if (!response.ok || !response.result) {
    toast(`Scan failed: ${response.error}`, 'error');
    return;
  }

  scanData = {
    archives: Array.isArray(response.result.archives) ? response.result.archives : [],
    images: Array.isArray(response.result.images) ? response.result.images : [],
    mediaLinks: Array.isArray(response.result.mediaLinks) ? response.result.mediaLinks : [],
    posterUrl: typeof response.result.posterUrl === 'string' ? response.result.posterUrl : '',
  };

  renderArchives();
  void renderImages();
  renderStreams();
  toast(
    `Scan complete — ${scanData.archives.length} files, ${scanData.images.length} images, ${scanData.mediaLinks.length} streams.`,
    'success',
  );
}

/* ----------------------------------------------------------------------------
   Wiring
   -------------------------------------------------------------------------- */

for (const btn of elTabBtns) {
  btn.addEventListener('click', () => setPanel(btn.dataset.panel));
}

elBtnManualSplit.addEventListener('click', () => {
  const items = itemsFromManual();
  if (items.length === 0) {
    toast('Nothing to download — paste a URL first.', 'warn');
    return;
  }
  void (async () => {
    const response = await enqueueAndReport(items, 'task(s)');
    if (!response.ok) {
      return;
    }
    elManualUrl.value = '';
    elManualFilename.value = '';
  })();
});

elBtnClearFinished.addEventListener('click', () => {
  void (async () => {
    const response = await sendCommand(MSG.CMD_CLEAR_FINISHED, {});
    if (!response.ok) {
      toast(`Clear failed: ${response.error}`, 'error');
      return;
    }
    toast(`Cleared ${response.removed} finished task(s).`, 'success');
  })();
});

if (elBtnClearAll) {
  elBtnClearAll.addEventListener('click', () => {
    const msg = uiLang === 'ko'
      ? '모든 다운로드를 취소하고 목록을 비울까요?'
      : 'Cancel all downloads and clear the entire list?';
    if (!window.confirm(msg)) {
      return;
    }
    void (async () => {
      const response = await sendCommand(MSG.CMD_CLEAR_ALL_TASKS, {});
      if (!response.ok) {
        toast(`Clear all failed: ${response.error}`, 'error');
        return;
      }
      toast(`Cleared ${response.result.clearedCount} task(s).`, 'success');
    })();
  });
}

elBtnPatternQueue.addEventListener('click', () => {
  const url = elPatternUrl.value.trim();
  if (!url) {
    toast('Enter a pattern URL.', 'warn');
    return;
  }
  const items = [];
  if (url.includes('{')) {
    try {
      const urls = expandUrlPattern(url, 1, 1, 1);
      for (const u of urls) {
        items.push({
          type: typeForUrl(u, 'direct'),
          url: u,
          filename: inferFilenameFromUrl(u),
          subfolder: readSubfolder(),
          headers: readEnvHeaders(),
        });
      }
    } catch {
      /* fall through */
    }
  }
  if (items.length === 0) {
    items.push({
      type: typeForUrl(url, 'direct'),
      url,
      filename: inferFilenameFromUrl(url),
      subfolder: readSubfolder(),
      headers: readEnvHeaders(),
    });
  }
  void enqueueAndReport(items, 'file(s)');
});

elBtnPatternSplit.addEventListener('click', () => {
  const url = elPatternUrl.value.trim();
  if (!url) {
    toast('Enter a pattern URL.', 'warn');
    return;
  }
  const items = [];
  if (url.includes('{')) {
    try {
      const urls = expandUrlPattern(url, 1, 1, 1);
      for (const u of urls) {
        items.push({
          type: TASK_TYPE.RANGE_SPLIT,
          url: u,
          filename: inferFilenameFromUrl(u),
          subfolder: readSubfolder(),
          headers: readEnvHeaders(),
        });
      }
    } catch {
      /* fall through */
    }
  }
  if (items.length === 0) {
    items.push({
      type: TASK_TYPE.RANGE_SPLIT,
      url,
      filename: inferFilenameFromUrl(url),
      subfolder: readSubfolder(),
      headers: readEnvHeaders(),
    });
  }
  void enqueueAndReport(items, 'split download(s)');
});

elArchiveSelectAll.addEventListener('change', () => {
  for (const entry of scanData.archives || []) {
    const key = archiveKey(entry.url);
    if (elArchiveSelectAll.checked) {
      selectedArchives.add(key);
    } else {
      selectedArchives.delete(key);
    }
  }
  for (const refs of archiveRowByKey.values()) {
    refs.check.checked = elArchiveSelectAll.checked;
  }
});

elArchiveFilter.addEventListener('change', () => {
  archiveCategory = elArchiveFilter.value;
  renderArchives();
});

/**
 * Enqueue and report the outcome in one place. `skipped` counts links the
 * background refused because the file is already on disk - re-queuing those
 * used to produce "name (1).zip" duplicates.
 * @param {Object[]} items
 * @param {string} noun  e.g. 'file(s)' -> "Queued 2 file(s)."
 * @returns {Promise<Object>}
 */
async function enqueueAndReport(items, noun) {
  const response = await sendCommand(MSG.CMD_ENQUEUE_TASKS, { items });
  if (!response.ok) {
    toast(`Enqueue failed: ${response.error}`, 'error');
    return response;
  }
  const queued = Array.isArray(response.taskIds) ? response.taskIds.length : 0;
  const skipped = Number(response.skipped) || 0;
  // One toast only: a second call would overwrite the first before it is read.
  if (queued > 0 && skipped > 0) {
    toast(`Queued ${queued} ${noun}. Skipped ${skipped} already on disk.`, 'success');
  } else if (queued > 0) {
    toast(`Queued ${queued} ${noun}.`, 'success');
  } else if (skipped > 0) {
    toast(`Skipped ${skipped}: already downloaded (remove the finished task to get it again).`, 'warn');
  } else {
    toast('Nothing new to queue.', 'warn');
  }
  return response;
}

/**
 * @param {boolean} split
 */
function dlSelectedArchives(split) {
  const entries = selectedArchiveEntries();
  if (entries.length === 0) {
    toast('No files selected.', 'warn');
    return;
  }
  const items = entries.map((e) => ({
    type: split ? TASK_TYPE.RANGE_SPLIT : typeForUrl(e.url, 'direct'),
    url: e.url,
    filename: e.filename || inferFilenameFromUrl(e.url),
    subfolder: readSubfolder(),
    headers: readEnvHeaders(),
  }));
  void enqueueAndReport(items, 'file(s)');
}

elBtnArchiveQueue.addEventListener('click', () => dlSelectedArchives(false));
elBtnArchiveSplit.addEventListener('click', () => dlSelectedArchives(true));

elImgMinWidth.addEventListener('input', () => void renderImages());
elImgMinHeight.addEventListener('input', () => void renderImages());
elImgIncludeUnknown.addEventListener('change', () => void renderImages());

elImgSelectAll.addEventListener('change', () => {
  for (const entry of scanData.images || []) {
    if (elImgSelectAll.checked) {
      selectedImages.add(entry.url);
    } else {
      selectedImages.delete(entry.url);
    }
  }
  for (const card of imageCardByUrl.values()) {
    card.overlay.checked = elImgSelectAll.checked;
    setClass(card.root, 'selected', elImgSelectAll.checked);
  }
});

elBtnImgBatch.addEventListener('click', () => {
  const urls = Array.from(selectedImages);
  if (urls.length === 0) {
    toast('No images selected.', 'warn');
    return;
  }
  const items = urls.map((url) => ({
    type: TASK_TYPE.SINGLE_DIRECT_IMAGE,
    url,
    filename: inferFilenameFromUrl(url),
    subfolder: readSubfolder(),
    headers: readEnvHeaders(),
  }));
  void enqueueAndReport(items, 'image(s)');
});

elBtnRescan.addEventListener('click', () => {
  void (async () => {
    await resolveTargetTab();
    updateExcludeDomainBtn();
    await scanActiveTab();
  })();
});

/**
 * Firefox MV3 treats `host_permissions` as user-granted, and without them every
 * cross-origin fetch, header rule and download intercept silently fails. Chromium
 * grants them at install, so `contains()` is already true there and the button
 * never shows.
 */
const elBtnGrantHostAccess = document.getElementById('btn-grant-host-access');

async function refreshHostAccessBanner() {
  let granted = true;
  try {
    granted = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  } catch {
    granted = true;
  }
  elBtnGrantHostAccess.hidden = granted;
}

elBtnGrantHostAccess.addEventListener('click', () => {
  // permissions.request() must run inside the click's user gesture.
  void chrome.permissions.request({ origins: ['<all_urls>'] }).then(refreshHostAccessBanner);
});

void refreshHostAccessBanner();

window.addEventListener('focus', () => {
  void resolveTargetTab().then(applyLanguage);
  void refreshHostAccessBanner();
});

elBtnGcOpfs.addEventListener('click', () => {
  void (async () => {
    const response = await sendCommand(MSG.CMD_CLEANUP_ORPHAN_OPFS, {});
    if (!response.ok) {
      toast(`GC failed: ${response.error}`, 'error');
      return;
    }
    toast(`Storage GC removed ${response.result.deletedCount} orphan file(s).`, 'success');
  })();
});

elConcurrency.addEventListener('change', () => {
  void sendCommand(MSG.CMD_UPDATE_CONFIG, { rangeConcurrency: clampConcurrency(elConcurrency.value) });
});

elChkAutoIntercept.addEventListener('change', () => {
  void sendCommand(MSG.CMD_UPDATE_CONFIG, { autoInterceptEnabled: elChkAutoIntercept.checked });
});

elChkSubfolder.addEventListener('change', () => {
  void sendCommand(MSG.CMD_UPDATE_CONFIG, { useSubfolderForBatch: elChkSubfolder.checked });
});

if (elChkAutoPopup) {
  elChkAutoPopup.addEventListener('change', () => {
    void sendCommand(MSG.CMD_UPDATE_CONFIG, { autoPopupWindow: elChkAutoPopup.checked });
  });
}

if (elLangSelect) {
  elLangSelect.addEventListener('change', () => {
    uiLang = elLangSelect.value === 'ko' ? 'ko' : 'en';
    applyLanguage();
    void sendCommand(MSG.CMD_UPDATE_CONFIG, { language: uiLang });
  });
}

if (elBtnToggleExcludeDomain) {
  elBtnToggleExcludeDomain.addEventListener('click', () => {
    let host = '';
    try {
      if (activeTabUrl) {
        host = new URL(activeTabUrl).hostname.toLowerCase();
      }
    } catch {
      host = '';
    }
    if (!host) {
      toast('No active webpage domain to skip.', 'warn');
      return;
    }
    void sendCommand(MSG.CMD_TOGGLE_EXCLUDED_DOMAIN, { domain: host }).then((r) => {
      if (r.ok) {
        if (Array.isArray(r.excludedDomains)) {
          engineConfig.excludedDomains = r.excludedDomains;
        }
        updateExcludeDomainBtn();
        toast(`Toggled auto-intercept skip for ${host}`, 'info');
      } else {
        toast(`Failed: ${r.error}`, 'error');
      }
    });
  });
}

/**
 * Ask the service worker to inject the unlock script into the active tab.
 * @param {'all'|'contextmenu'|'drag'|'copy'} mode
 */
function unlockPage(mode) {
  if (!Number.isInteger(activeTabId) || activeTabId < 0) {
    toast(uiLang === 'ko' ? '수정할 활성 웹페이지가 없습니다.' : 'No active webpage to modify.', 'warn');
    return;
  }
  void sendCommand(MSG.CMD_UNLOCK_MOUSE, { tabId: activeTabId, mode }).then((r) => {
    if (r.ok) {
      toast(uiLang === 'ko' ? '차단 해제를 적용했습니다.' : 'Unlocked on the active page.', 'success');
    } else {
      toast(`Failed: ${r.error}`, 'error');
    }
  });
}

if (elBtnUnlockRightClick) {
  elBtnUnlockRightClick.addEventListener('click', () => unlockPage('contextmenu'));
}
if (elBtnUnlockDrag) {
  elBtnUnlockDrag.addEventListener('click', () => unlockPage('drag'));
}
if (elBtnUnlockCopy) {
  elBtnUnlockCopy.addEventListener('click', () => unlockPage('copy'));
}
if (elBtnUnlockAll) {
  elBtnUnlockAll.addEventListener('click', () => unlockPage('all'));
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== TARGET.POPUP) {
    return false;
  }
  if (message.action === MSG.EVT_STATE_SYNC) {
    applyState(message.payload);
  }
  return false;
});

/* ----------------------------------------------------------------------------
   Init
   -------------------------------------------------------------------------- */

setPanel('tasks');

(async () => {
  await resolveTargetTab();
  applyLanguage();

  const response = await sendCommand(MSG.CMD_GET_STATE, { tabId: activeTabId });
  if (response.ok && response.state) {
    applyState(response.state);
  } else {
    toast(response.error || 'Service worker not reachable yet.', 'warn');
  }
})();
