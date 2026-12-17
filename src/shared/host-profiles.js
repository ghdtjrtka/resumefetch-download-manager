/**
 * Known-host starting points for multi-connection acceleration.
 *
 * Build from published community/operator information, not from measurement:
 * no host publishes an "optimal connection count", so each entry encodes the
 * *reason* a host behaves the way it does, expressed as a number. Codes below
 * appear in each rule's `b` field so a value can be traced to its evidence.
 *
 *   idm8    Internet Download Manager ships 8 threads by default (max 32) and
 *           the community consensus is "start at 8, adjust down if the server
 *           complains" - the de-facto anchor for CDN/object-storage hosts.
 *   chrome6 Browsers cap HTTP/1.1 sockets per host at 6. Above 6 a host only
 *           gains from parallel streams over HTTP/2, so 6 is the neutral value.
 *   perconn Per-connection throttle: the server serves the first few MB fast and
 *           then strangles that socket (youtube-dl issue #6923 documents this
 *           for SoundCloud/Mixcloud-style hosts; MediaFire and TeraBox free
 *           tiers are reported around 100-200 KB/s per connection). Parallel
 *           connections are the standard fix, so these get a moderate value.
 *   quota   Account/bandwidth quota rather than socket limit: Rapidgator free is
 *           3 files/day and 2 files/hour, Pixeldrain throttles once a file's
 *           shared bandwidth is spent. Extra sockets cannot help, so start low.
 *   ratelimit Explicit documented 429 behaviour (GitHub codeload archive builds,
 *           Google Drive) - start low and let the backoff+AIMD loop climb.
 *   referer Referer/UA validation, not concurrency, is the access gate
 *           (Bilibili, Naver, Daum, Baidu). Keep a normal value; failures here
 *           surface as 403, not as slowness.
 *   rangeoff Range is either unsupported or meaningless (MEGA is an encrypted
 *           container, codeload builds archives on the fly) - use 1.
 *   polite  Operator asks clients to be gentle (Wikimedia, donation-funded
 *           catbox/litterbox) - stay minimal on principle.
 *
 * PRIORITY (highest wins), always clamped to the user's configured ceiling:
 *   1. learned value for this exact host (queue-manager `hostProfiles`)
 *   2. entry in this table
 *   3. the user's configured ceiling (config.rangeConcurrency)
 *
 * These are STARTING POINTS, not measured optima: they only decide the first
 * attempt on a host. One 429 is cheap and the AIMD loop absorbs it, whereas
 * starting too low wastes a whole download, so values lean conservative. After
 * the first completed file the learned value replaces the guess entirely.
 *
 * ORDER MATTERS: the first matching rule wins, so specific hosts must precede
 * the broad suffix rules that would otherwise swallow them.
 *
 * CEILING: no entry exceeds 8. aria2 hard-codes max-connection-per-server at 16
 * and defaults to 1 (aria2 issues #1039 / #1212); community guides land on 4-8,
 * which is also IDM's default, so 8 is the top of the credible band and values
 * above it only add queued sockets.
 */

/** @typedef {{ m: RegExp, c: number, b: string, why: string }} HostRule */

/** @type {HostRule[]} */
const HOST_RULES = [
  /* ---------- Code hosting: specific hosts before the broad github rule ---------- */
  // Raw/objects are static CDN blobs and honour Range. Archive builds do not.
  { m: /(^|\.)(raw|objects|gist)\.githubusercontent\.com$/, c: 6, b: 'chrome6', why: 'static CDN blob, range-native' },
  { m: /(^|\.)codeload\.github\.com$/, c: 3, b: 'ratelimit', why: 'builds archive on the fly, 429s under load' },
  { m: /(^|\.)(github\.com|githubusercontent\.com)$/, c: 4, b: 'ratelimit', why: 'releases are CDN, codeload 429s' },
  { m: /(^|\.)(gitlab\.com|gitlab\.io|bitbucket\.org)$/, c: 4, b: 'ratelimit', why: 'archive builds are rate limited' },

  /* ---------- Google ---------- */
  { m: /(^|\.)drive\.google\.com$/, c: 4, b: 'ratelimit', why: '429s per user, confirm token for big files' },
  { m: /(^|\.)docs\.google\.com$/, c: 4, b: 'ratelimit', why: 'same backend as Drive' },
  { m: /(^|\.)googlevideo\.com$/, c: 6, b: 'perconn', why: 'strangles long pulls, more sockets recover speed' },
  { m: /(^|\.)(youtube\.com|youtu\.be|ytimg\.com)$/, c: 6, b: 'perconn', why: 'served from googlevideo' },
  { m: /(^|\.)(googleusercontent\.com|gstatic\.com|blogspot\.com)$/, c: 6, b: 'idm8', why: 'plain CDN, scales' },
  { m: /(^|\.)(dl\.google\.com|dl\.android\.com)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)storage\.googleapis\.com$/, c: 8, b: 'idm8', why: 'object storage, range-native' },

  /* ---------- Microsoft ---------- */
  { m: /(^|\.)blob\.core\.windows\.net$/, c: 8, b: 'idm8', why: 'Azure blob, range-native' },
  { m: /(^|\.)windows\.net$/, c: 6, b: 'chrome6', why: 'Azure edge' },
  { m: /(^|\.)(onedrive\.live\.com|1drv\.ms|sharepoint\.com|onedrive\.com|live\.com)$/, c: 4, b: 'ratelimit', why: 'auth-scoped URL, throttles bursts' },

  /* ---------- Cloud storage ---------- */
  { m: /(^|\.)dropbox(usercontent)?\.com$/, c: 6, b: 'idm8', why: 'fast CDN' },
  { m: /(^|\.)box\.com$/, c: 4, b: 'ratelimit', why: 'throttles bursts' },
  { m: /(^|\.)(pcloud\.(com|link)|icedrive\.net|sync\.com|koofr\.(eu|net))$/, c: 4, b: 'chrome6', why: 'moderate limits' },
  { m: /(^|\.)disk\.yandex\.(net|ru)$/, c: 4, b: 'ratelimit', why: 'quota + burst limits' },
  { m: /(^|\.)mega\.(nz|io)$/, c: 1, b: 'rangeoff', why: 'encrypted container, plain Range does not apply' },

  /* ---------- Object storage / CDN ---------- */
  { m: /(^|\.)amazonaws\.com$/, c: 8, b: 'idm8', why: 'S3, range-native' },
  { m: /(^|\.)cloudfront\.net$/, c: 8, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(r2\.cloudflarestorage\.com|cloudflare\.com|cfcdn\.net)$/, c: 6, b: 'chrome6', why: 'CDN, per-IP budget' },
  { m: /(^|\.)digitaloceanspaces\.com$/, c: 8, b: 'idm8', why: 'object storage' },
  { m: /(^|\.)backblazeb2\.com$/, c: 6, b: 'idm8', why: 'object storage' },
  { m: /(^|\.)(aliyuncs\.com|alicdn\.com|myqcloud\.com|qcloud\.com)$/, c: 6, b: 'chrome6', why: 'object storage / CDN' },
  { m: /(^|\.)(akamaized\.net|akamaihd\.net|edgekey\.net|edgesuite\.net)$/, c: 8, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(fastly\.net|fastlylb\.net)$/, c: 8, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(jsdelivr\.net|unpkg\.com|esm\.sh)$/, c: 8, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(npmjs\.org|npmjs\.com|yarnpkg\.com|pypi\.org|pythonhosted\.org|crates\.io|maven\.org)$/, c: 6, b: 'chrome6', why: 'package CDN' },

  /* ---------- Mirrors / archives ---------- */
  { m: /(^|\.)archive\.org$/, c: 6, b: 'perconn', why: 'slow per connection, parallel is the known fix' },
  { m: /(^|\.)sourceforge\.(net|jp)$/, c: 4, b: 'chrome6', why: 'mirror redirects' },
  { m: /(^|\.)(ftp\.gnu\.org|mirrors\.edge\.kernel\.org|kernel\.org)$/, c: 6, b: 'idm8', why: 'mirror, range-native' },
  { m: /(^|\.)(debian\.org|ubuntu\.com|centos\.org|fedoraproject\.org)$/, c: 6, b: 'idm8', why: 'mirror, range-native' },

  /* ---------- File lockers ---------- */
  { m: /(^|\.)mediafire\.com$/, c: 6, b: 'perconn', why: 'reported ~100 KB/s per connection' },
  { m: /(^|\.)gofile\.io$/, c: 4, b: 'chrome6', why: 'soft limit' },
  { m: /(^|\.)pixeldrain\.com$/, c: 2, b: 'quota', why: 'bandwidth quota per file, sockets do not help' },
  { m: /(^|\.)(rapidgator\.net|keep2share\.cc|k2s\.cc|nitroflare\.com|uploaded\.net|ddownload\.com|filefactory\.com|1fichier\.com)$/, c: 2, b: 'quota', why: 'free tier: few files/hour, strict account checks' },
  { m: /(^|\.)(4shared\.com|sendspace\.com|filedropper\.com|megaup\.net|anonfiles\.com)$/, c: 2, b: 'quota', why: 'hard free-tier limits' },
  { m: /(^|\.)(streamtape\.com|doodstream\.com|mixdrop\.co|streamable\.com)$/, c: 2, b: 'quota', why: 'strict per-IP' },
  { m: /(^|\.)(terabox\.com|1024tera\.com|freeterabox\.com)$/, c: 4, b: 'perconn', why: 'free tier capped ~200 KB/s per connection' },
  { m: /(^|\.)(baidu\.com|bdstatic\.com|baidupcs\.com|aliyundrive\.com|alipan\.com|quark\.cn|uc\.cn|115\.com|weiyun\.com)$/, c: 4, b: 'referer', why: 'client-bound, referer/UA checks' },
  { m: /(^|\.)(123pan\.com|123684\.com|lanzou[a-z]?\.com)$/, c: 2, b: 'quota', why: 'strict per-IP' },
  { m: /(^|\.)(catbox\.moe|litterbox\.catbox\.moe)$/, c: 2, b: 'polite', why: 'donation-funded, unwritten but real limit' },

  /* ---------- Media CDNs ---------- */
  { m: /(^|\.)(bilivideo\.(com|cn)|hdslb\.com|biliapi\.net)$/, c: 4, b: 'referer', why: 'Referer required, soft limit' },
  { m: /(^|\.)(douyincdn\.com|douyinpic\.com|ixigua\.com|bytecdn\.cn)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(ncloud\.com|naver\.com|pstatic\.net|naver\.net)$/, c: 4, b: 'referer', why: 'Referer required' },
  { m: /(^|\.)(daumcdn\.net|kakaocdn\.net|kakao\.com|daum\.net)$/, c: 4, b: 'referer', why: 'Referer required' },
  { m: /(^|\.)(twimg\.com|fbcdn\.net|cdninstagram\.com|tiktokcdn\.com|tiktokv\.com)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(pinimg\.com|imgur\.com|giphy\.com)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(vimeocdn\.com|vimeo\.com|dailymotion\.com|dmcdn\.net)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(sndcdn\.com|soundcloud\.com|scdn\.co|spotify\.com)$/, c: 6, b: 'perconn', why: 'first MB fast then throttled per connection' },
  { m: /(^|\.)(twitch\.tv|ttvnw\.net)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(redditmedia\.com|redd\.it|redditstatic\.com)$/, c: 6, b: 'idm8', why: 'CDN' },
  { m: /(^|\.)(wikimedia\.org|wikipedia\.org)$/, c: 4, b: 'polite', why: 'operator asks clients to be gentle' },
  { m: /(^|\.)wetransfer\.com$/, c: 4, b: 'chrome6', why: 'signed URL, short lived' },
];

/**
 * @param {string} url
 * @returns {{ host: string, concurrency: number, why: string }|null}
 *   null when the host is not in the table (caller falls back to config).
 */
export function lookupHostHint(url) {
  let host = '';
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) {
    return null;
  }
  for (const rule of HOST_RULES) {
    if (rule.m.test(host)) {
      return { host, concurrency: rule.c, why: rule.why };
    }
  }
  return null;
}

/** Exposed for diagnostics / tests. */
export function knownHostCount() {
  return HOST_RULES.length;
}