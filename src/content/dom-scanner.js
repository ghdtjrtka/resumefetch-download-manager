/**
 * DOM scanner (Phase 10).
 *
 * HARD RULE: this file is a SELF-CONTAINED IIFE with ZERO `import` / `export`.
 * It is injected with `chrome.scripting.executeScript({ files: [...] })`, so it
 * must run as a plain classic script and must never touch the module graph.
 *
 * It publishes plain, structured-clone-safe data on `globalThis`; the Service
 * Worker reads it back in a second `executeScript` round-trip.
 */

(function () {
  'use strict';

  // Do not return a previous page scan if this invocation fails.
  delete globalThis.__AIO_DL_SCAN_RESULT__;

  var MAX_PER_BUCKET = 1500;
  var MAX_TEXT_LEN = 120;

  var ARCHIVE_EXT_RE = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|lz4|zst|iso|apk|exe|msi|dmg|pkg|msu|jxr|pdf|epub|mobi|az3)(?:[?#]|$)/i;
  var IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|tiff?|svgz?|avif|ico|pjpeg|pjp)(?:[?#]|$)/i;
  var STREAM_EXT_RE = /\.(m3u8|mpd)(?:[?#]|$)/i;
  var MEDIA_EXT_RE = /\.(mp4|mkv|webm|mov|avi|flv|ts|m2ts|mp3|m4a|wav|flac|ogg|opus|aac)(?:[?#]|$)/i;

  var SKIP_SCHEME_RE = /^(data:|blob:|javascript:|about:|file:)/i;

  /**
   * @param {string|*} raw
   * @returns {string} absolute http(s) URL, or '' when unusable.
   */
  function absolutize(raw) {
    if (typeof raw !== 'string' || raw.length === 0) {
      return '';
    }
    var trimmed = raw.trim();
    if (SKIP_SCHEME_RE.test(trimmed)) {
      return '';
    }
    try {
      var resolved = new URL(trimmed, window.location.href);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        return '';
      }
      return resolved.href;
    } catch (err) {
      return '';
    }
  }

  /**
   * @param {string} url
   * @returns {string} last path segment, decoded, or 'download.bin'.
   */
  function filenameFrom(url) {
    try {
      var parsed = new URL(url);
      var segments = parsed.pathname.split('/');
      for (var i = segments.length - 1; i >= 0; i -= 1) {
        var segment = segments[i];
        if (segment && segment.length > 0) {
          return decodeURIComponent(segment);
        }
      }
      return 'download.bin';
    } catch (err) {
      return 'download.bin';
    }
  }

  /**
   * @param {string} url
   * @returns {string} lowercased pathname for extension tests.
   */
  function pathnameOf(url) {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch (err) {
      return url.toLowerCase();
    }
  }

  /**
   * @param {string|*} text
   * @returns {string}
   */
  function clip(text) {
    if (typeof text !== 'string') {
      return '';
    }
    var trimmed = text.replace(/\s+/g, ' ').trim();
    return trimmed.length > MAX_TEXT_LEN ? trimmed.slice(0, MAX_TEXT_LEN) : trimmed;
  }

  /**
   * @param {string} rawSrcset
   * @returns {string} the widest candidate URL, or ''.
   */
  function widestSrcset(rawSrcset) {
    if (typeof rawSrcset !== 'string' || rawSrcset.length === 0) {
      return '';
    }
    var best = '';
    var bestScore = -1;
    // Candidates are separated by a comma + whitespace; bare commas can be part of the URL.
    var parts = rawSrcset.split(/,\s+/);
    for (var i = 0; i < parts.length; i += 1) {
      var candidate = parts[i].trim();
      if (candidate.length === 0) {
        continue;
      }
      var pieces = candidate.split(/\s+/);
      var url = pieces[0];
      var descriptor = pieces[1] || '';
      var score = parseFloat(descriptor) || 0;
      if (score > bestScore) {
        bestScore = score;
        best = url;
      }
    }
    return best;
  }

  /**
   * @param {string} url
   * @returns {string} CSS url() target, or ''.
   */
  function unwrapCssUrl(value) {
    var trimmed = String(value || '').trim();
    if (trimmed.length < 5) {
      return '';
    }
    if (/^url\(/i.test(trimmed)) {
      var inner = trimmed.slice(4, trimmed.length - 1).trim();
      if ((inner.charAt(0) === '"' && inner.charAt(inner.length - 1) === '"')
        || (inner.charAt(0) === "'" && inner.charAt(inner.length - 1) === "'")) {
        inner = inner.slice(1, -1);
      }
      return inner;
    }
    return '';
  }

  /**
   * @param {Object} buckets
   * @param {string} bucketName
   * @param {string} url
   * @param {string} label
   */
  function push(buckets, bucketName, url, label) {
    var bucket = buckets[bucketName];
    if (bucket.length >= MAX_PER_BUCKET) {
      return;
    }
    for (var i = 0; i < bucket.length; i += 1) {
      if (bucket[i].url === url) {
        return;
      }
    }
    bucket.push({
      url: url,
      filename: filenameFrom(url),
      label: clip(label),
    });
  }

  var buckets = {
    archives: [],
    images: [],
    mediaLinks: [],
  };

  /**
   * @param {string} url
   * @param {string} label
   * @param {Element|null} element
   */
  function classify(url, label, element) {
    if (url.length === 0) {
      return;
    }
    var path = pathnameOf(url);

    if (STREAM_EXT_RE.test(path)) {
      push(buckets, 'mediaLinks', url, label);
      return;
    }

    var isImage = IMAGE_EXT_RE.test(path);
    var isArchive = ARCHIVE_EXT_RE.test(path);
    var isMedia = MEDIA_EXT_RE.test(path);

    if (element && element.tagName === 'IMG') {
      isImage = true;
    }
    if (element && (element.tagName === 'VIDEO' || element.tagName === 'AUDIO' || element.tagName === 'SOURCE')) {
      isMedia = true;
    }

    if (isMedia) {
      push(buckets, 'mediaLinks', url, label);
      return;
    }
    if (isArchive) {
      push(buckets, 'archives', url, label);
      return;
    }
    if (isImage) {
      push(buckets, 'images', url, label);
      return;
    }

    // Extension-less CDN links: keep them only when the element itself says so.
    if (element) {
      if (element.tagName === 'A' && element.hasAttribute('download')) {
        push(buckets, 'archives', url, label);
      } else if (element.tagName === 'IMG' || element.tagName === 'LINK') {
        push(buckets, 'images', url, label);
      }
    }
  }

  // --- anchors, download links, image maps ---------------------------------
  var anchors = document.querySelectorAll('a[href], area[href], link[download]');
  for (var a = 0; a < anchors.length; a += 1) {
    var anchor = anchors[a];
    var href = anchor.getAttribute('href') || anchor.getAttribute('src') || '';
    var text = anchor.getAttribute('download') || anchor.textContent || anchor.getAttribute('title') || '';
    classify(absolutize(href), text, anchor);
  }

  // --- <img>, <picture><source>, responsive srcset -------------------------
  var imgs = document.querySelectorAll('img');
  for (var i = 0; i < imgs.length; i += 1) {
    var img = imgs[i];
    // Lazy-load attributes first (currentSrc is a placeholder until loaded);
    // take the first candidate that resolves to a usable http(s) URL.
    var candidates = [
      img.getAttribute('data-original'),
      img.getAttribute('data-src'),
      img.getAttribute('data-lazy-src'),
      widestSrcset(img.getAttribute('data-srcset') || ''),
      widestSrcset(img.getAttribute('srcset') || ''),
      img.currentSrc,
      img.getAttribute('src'),
    ];
    var src = '';
    for (var ci = 0; ci < candidates.length; ci += 1) {
      src = absolutize(candidates[ci] || '');
      if (src.length > 0) {
        break;
      }
    }
    classify(src, img.getAttribute('alt') || '', img);
  }

  var pics = document.querySelectorAll('picture source[srcset], source[type]');
  for (var p = 0; p < pics.length; p += 1) {
    var source = pics[p];
    var sourceUrl = widestSrcset(source.getAttribute('srcset') || '') || source.getAttribute('src') || '';
    classify(absolutize(sourceUrl), '', source);
  }

  // --- <video> / <audio> / <source> inside media elements ------------------
  var mediaEls = document.querySelectorAll('video, audio');
  for (var m = 0; m < mediaEls.length; m += 1) {
    var mediaEl = mediaEls[m];
    var mediaSrc = mediaEl.currentSrc || mediaEl.getAttribute('src') || '';
    classify(absolutize(mediaSrc), mediaEl.getAttribute('title') || '', mediaEl);

    var poster = mediaEl.getAttribute('poster') || '';
    if (poster.length > 0) {
      classify(absolutize(poster), '', mediaEl);
    }

    var children = mediaEl.querySelectorAll('source[src]');
    for (var c = 0; c < children.length; c += 1) {
      classify(absolutize(children[c].getAttribute('src')), '', children[c]);
    }
  }

  // --- favicons, manifest icons, Open Graph ---------------------------------
  var metas = document.querySelectorAll(
    'link[rel~="icon"][href], link[rel="apple-touch-icon"][href], '
    + 'meta[property="og:image"][content], meta[name="twitter:image"][content]'
  );
  for (var g = 0; g < metas.length; g += 1) {
    var meta = metas[g];
    var metaUrl = meta.getAttribute('href') || meta.getAttribute('content') || '';
    classify(absolutize(metaUrl), '', meta);
  }

  // --- CSS background-image -------------------------------------------------
  // Bounded walk: reading computed styles is expensive, so the scan stops at
  // MAX_PER_BUCKET elements.
  var walk = document.querySelectorAll('*');
  var walked = 0;
  for (var w = 0; w < walk.length && walked < MAX_PER_BUCKET; w += 1) {
    var element = walk[w];
    walked += 1;

    var style = window.getComputedStyle(element);
    if (!style) {
      continue;
    }

    var background = style.backgroundImage || '';
    if (background.length === 0 || background === 'none') {
      continue;
    }

    var cursor = 0;
    while (cursor < background.length) {
      var open = background.indexOf('url(', cursor);
      if (open === -1) {
        break;
      }
      var close = background.indexOf(')', open);
      if (close === -1) {
        break;
      }
      classify(absolutize(unwrapCssUrl(background.slice(open, close + 1))), '', element);
      cursor = close + 1;
    }
  }

  // The page's own cover image: the thumbnail for HLS/DASH streams, whose
  // URLs carry no picture of their own.
  var posterEl = document.querySelector('video[poster]');
  var coverEl = document.querySelector('meta[property="og:image"][content], meta[name="twitter:image"][content]');
  var posterUrl = absolutize(
    (posterEl && posterEl.getAttribute('poster'))
    || (coverEl && coverEl.getAttribute('content'))
    || '',
  );

  var result = {
    pageUrl: window.location.href,
    pageTitle: clip(document.title),
    scannedAt: Date.now(),
    posterUrl: posterUrl,
    archives: buckets.archives,
    images: buckets.images,
    mediaLinks: buckets.mediaLinks,
  };

  // The Service Worker reads exactly this key back in its second round-trip.
  window.__AIO_DL_SCAN_RESULT__ = result;
})();
