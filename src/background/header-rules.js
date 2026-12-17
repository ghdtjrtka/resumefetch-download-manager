/**
 * declarativeNetRequest dynamic header rules (Phase 07).
 *
 * MV3 rule: `chrome.webRequest` is read-only, so Referer / Origin
 * for hotlink-protected hosts MUST be injected through session rules.
 *
 * HARD RULES:
 *  - every rule sets `condition.tabIds: [-1]`
 *  - `urlFilter` NEVER contains a query string or `#` fragment
 */

import { stripUrlToPathFilter } from '../shared/utils.js';
import { ALLOWED_HEADER_NAMES } from '../shared/protocol.js';

const RULE_ID_FLOOR = 10000;

const RESOURCE_TYPES = ['xmlhttprequest', 'other', 'media', 'image', 'main_frame'];

/** @type {number} */
let nextRuleId = RULE_ID_FLOOR;

/** @type {Promise<void>|null} */
let idSpaceReady = null;

/**
 * Whitelist the headers this extension is allowed to inject (P13: all
 * ALLOWED_HEADER_NAMES, capped at 6 non-empty headers).
 * @param {Object|undefined|null} headers
 * @returns {Object}
 */
function pickHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') {
    return out;
  }
  for (const key of ALLOWED_HEADER_NAMES) {
    const value = headers[key];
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
 * Align `nextRuleId` above every id currently present in the session rule
 * table. Required because a Service Worker restart can leave the previous
 * session rules in place while the module-level counter resets.
 * @returns {Promise<void>}
 */
async function alignRuleIdSpace() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    let max = RULE_ID_FLOOR - 1;
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        if (Number.isInteger(rule.id) && rule.id > max) {
          max = rule.id;
        }
      }
    }
    nextRuleId = Math.max(RULE_ID_FLOOR, max + 1);
  } catch {
    nextRuleId = RULE_ID_FLOOR;
  }
}

/**
 * @returns {Promise<void>}
 */
function ensureIdSpace() {
  if (idSpaceReady === null) {
    idSpaceReady = alignRuleIdSpace();
  }
  return idSpaceReady;
}

/**
 * Register a session rule that injects Referer / Origin for
 * the scope derived from `url`.
 *
 * @param {string} url
 * @param {Object} headers
 * @param {'exact'|'prefix'|'origin'} [scopeMode='exact']
 * @returns {Promise<number|null>} the rule id, or `null` when there is nothing
 *   to inject (or the filter could not be built).
 */
export async function registerHeaderRule(url, headers, scopeMode = 'exact') {
  const safeHeaders = pickHeaders(headers);
  if (Object.keys(safeHeaders).length === 0) {
    return null;
  }

  const urlFilter = stripUrlToPathFilter(url, scopeMode);
  if (urlFilter.length === 0) {
    return null;
  }

  await ensureIdSpace();

  const requestHeaders = [];

  // Map a whitelisted lowercase header key to its canonical HTTP header name.
  const CANONICAL_HEADER = {
    referer: 'Referer',
    origin: 'Origin',
  };

  for (const key of Object.keys(safeHeaders)) {
    const canonical = CANONICAL_HEADER[key];
    if (!canonical) {
      continue;
    }

    // Never re-inject cookie (browser cookies handled by credentials).
    if (key === 'cookie') {
      continue;
    }

    if (key === 'referer') {
      requestHeaders.push({ header: canonical, operation: 'set', value: safeHeaders[key] });
      // Many CDNs also validate Origin; mirror it unless explicitly provided.
      if (!safeHeaders.origin) {
        try {
          const originValue = new URL(safeHeaders[key]).origin;
          requestHeaders.push({ header: 'Origin', operation: 'set', value: originValue });
        } catch {
          /* referer was not a URL: leave Origin alone */
        }
      }
      continue;
    }

    requestHeaders.push({ header: canonical, operation: 'set', value: safeHeaders[key] });
  }

  if (requestHeaders.length === 0) {
    return null;
  }

  const id = nextRuleId;

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders,
        },
        condition: {
          urlFilter,
          tabIds: [-1],
          resourceTypes: RESOURCE_TYPES,
        },
      }],
    });
  } catch {
    return null;
  }

  nextRuleId += 1;
  return id;
}

/**
 * Remove one session rule. Never throws.
 * @param {number|null} ruleId
 * @returns {Promise<void>}
 */
export async function removeHeaderRule(ruleId) {
  if (!Number.isInteger(ruleId)) {
    return;
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch {
    /* rule already gone (SW restart or tab close) */
  }
}

/**
 * Drop every session rule. Called on Service Worker start so a crash cannot
 * leave stale header injection in place, and to keep rule ids uncluttered.
 * @returns {Promise<void>}
 */
export async function clearAllSessionRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    if (Array.isArray(rules) && rules.length > 0) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: rules.map((rule) => rule.id),
      });
    }
  } catch {
    /* API unavailable in this context */
  }

  // Clearing the table also resets the id space.
  idSpaceReady = null;
  nextRuleId = RULE_ID_FLOOR;
  await ensureIdSpace();
}
