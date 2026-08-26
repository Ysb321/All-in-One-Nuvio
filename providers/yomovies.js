/**
 * YoMovies - Nuvio local scraper
 *
 * Source site : https://yomovies.energy/
 * Content     : Bollywood / Hollywood dubbed movies, Indian & English web series
 *
 * Every link is resolved down to a direct .m3u8 / .mp4 / .mkv URL with the
 * headers the CDN expects, so the result plays in Nuvio's integrated
 * (built-in) player instead of handing off to an external player / webview.
 *
 * Reference implementations consulted while porting this:
 *   - recloudstream/cloudstream-extensions-hexated  -> YomoviesProvider.kt
 *       * `div.movieplay iframe` is the server iframe container
 *       * `div.les-content a`    is the episode list on series pages
 *       * `iframe#iframe-trailer` must be skipped
 *   - LagradOst/CloudStream-3                       -> movieproviders/YomoviesProvider.kt
 *   - yoruix/nuvio-providers  + phisher98/phisher-nuvio-providers -> DOCUMENTATION.md
 *       * getStreams(tmdbId, mediaType, season, episode) contract
 *       * Promise-only code (no async/await) for the Hermes sandbox
 *       * stream object shape { name, title, url, quality, headers, subtitles }
 *   - easylist/easylist #7331                       -> confirms yomovies embeds
 *       speedostream (XFileSharing style) players
 *
 * Written Promise-only on purpose: Nuvio evaluates plugins dynamically inside
 * Hermes, where `async` functions in dynamically evaluated code are unreliable.
 */

/* ------------------------------------------------------------------ config */

var PROVIDER_NAME = 'YoMovies';
var TAG = '[YoMovies]';

/* yomovies rotates domains often; every one is probed until one answers. */
var BASE_URLS = [
  'https://yomovies.energy',
  'https://yomovies.news',
  'https://prmovies.energy',
  'https://yomovies.makeup',
  'https://yomovies.cheap',
  'https://watchomovies.beauty'
];

var TMDB_BASE = 'https://api.themoviedb.org/3';
/* Rotated on auth failure only – a 404 is a real answer, not a key problem. */
var TMDB_API_KEYS = [
  '439c478a771f35c05022f9feabcca01c',
  '1865f43a0549ca50d341dd9ab8b29f49',
  'f3d757824f08ea2cff45eb8f47ca3a1e',
  'd131017ccc6e5462a81c9304d21476de'
];

var USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

var REQUEST_TIMEOUT = 25000;   /* per request  */
var TOTAL_TIMEOUT   = 60000;   /* whole scrape */
var MAX_RESOLVE_DEPTH = 4;
var MAX_SEARCH_RESULTS = 25;

/*
 * A parked/expired yomovies domain answers with a stub page. Anything shorter
 * than this is treated as "mirror is dead, try the next one".
 */
var MIN_PAGE_LENGTH = 250;

/* Hosts we must never treat as a video source. */
var BLOCKED_HOSTS = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com',
  'google.com', 'gstatic.com', 'doubleclick.net', 'google-analytics.com',
  'recaptcha.net', 'disqus.com', 'facebook.com', 'twitter.com', 'sharethis.com',
  't.me', 'telegram.me', 'bit.ly', 'shorturl.at', 'wp.com', 'gravatar.com',
  'media-amazon.com', 'image.tmdb.org', 'tmdb.org'
];

/* ---------------------------------------------------------------- utilities */

function log() {
  try {
    var args = [TAG];
    for (var i = 0; i < arguments.length; i++) args.push(arguments[i]);
    console.log.apply(console, args);
  } catch (e) { /* console may be unavailable */ }
}

function warn() {
  try {
    var args = [TAG];
    for (var i = 0; i < arguments.length; i++) args.push(arguments[i]);
    console.warn.apply(console, args);
  } catch (e) { /* noop */ }
}

/** Promise.race helper – Hermes has AbortController on recent builds only. */
function withTimeout(promise, ms, label) {
  if (!ms || ms <= 0) return promise;
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      reject(new Error('timeout: ' + (label || 'operation') + ' (' + ms + 'ms)'));
    }, ms);

    promise.then(
      function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      function (e) { if (!done) { done = true; clearTimeout(timer); reject(e); } }
    );
  });
}

/** Small concurrency limiter so we do not hammer the origin. */
function mapLimit(items, limit, fn) {
  var results = new Array(items.length);
  var cursor = 0;

  function worker() {
    if (cursor >= items.length) return Promise.resolve();
    var index = cursor++;
    return Promise.resolve()
      .then(function () { return fn(items[index], index); })
      .then(
        function (value) { results[index] = value; return worker(); },
        function () { results[index] = null; return worker(); }
      );
  }

  var workers = [];
  var n = Math.min(limit, items.length);
  for (var i = 0; i < n; i++) workers.push(worker());
  return Promise.all(workers).then(function () { return results; });
}

/* ------------------------------------------------------------- html helpers */

function decodeEntities(input) {
  return String(input == null ? '' : input)
    .replace(/&#(\d+);/g, function (_, d) {
      try { return String.fromCharCode(parseInt(d, 10)); } catch (e) { return ''; }
    })
    .replace(/&#x([0-9a-f]+);/gi, function (_, h) {
      try { return String.fromCharCode(parseInt(h, 16)); } catch (e) { return ''; }
    })
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#0*39;/g, "'")
    .replace(/&ndash;/gi, '-')
    .replace(/&mdash;/gi, '-');
}

function stripTags(html) {
  return decodeEntities(String(html == null ? '' : html).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function attr(tag, name) {
  var m = String(tag == null ? '' : tag).match(
    new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i')
  );
  if (!m) return '';
  return decodeEntities(m[1] || m[2] || m[3] || '');
}

function absoluteUrl(maybeUrl, baseUrl) {
  if (!maybeUrl) return '';
  var raw = decodeEntities(String(maybeUrl)).trim();
  if (!raw || raw.charAt(0) === '#') return '';
  if (/^(javascript|data|mailto|blob):/i.test(raw)) return '';
  if (raw.indexOf('//') === 0) return 'https:' + raw;
  try { return new URL(raw, baseUrl).toString(); }
  catch (e) { return ''; }
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}

function isBlockedHost(url) {
  var host = hostOf(url);
  if (!host) return true;
  for (var i = 0; i < BLOCKED_HOSTS.length; i++) {
    if (host === BLOCKED_HOSTS[i] || host.slice(-BLOCKED_HOSTS[i].length - 1) === '.' + BLOCKED_HOSTS[i]) {
      return true;
    }
  }
  return false;
}

/** Every <a href> with its visible text. */
function anchors(html, baseUrl) {
  var out = [];
  var re = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
  var m;
  while ((m = re.exec(String(html == null ? '' : html))) !== null) {
    var href = absoluteUrl(attr(m[0], 'href'), baseUrl);
    if (!href) continue;
    out.push({ href: href, text: stripTags(m[0]), html: m[0] });
  }
  return out;
}

/** Every <iframe> src (incl. lazy-load attributes). */
function iframes(html, baseUrl) {
  var out = [];
  var re = /<iframe\b[^>]*>/gi;
  var m;
  while ((m = re.exec(String(html == null ? '' : html))) !== null) {
    var tag = m[0];
    if (/id\s*=\s*["']?iframe-trailer/i.test(tag)) continue;
    var src = attr(tag, 'src') || attr(tag, 'data-src') ||
              attr(tag, 'data-lazy-src') || attr(tag, 'data-url');
    var abs = absoluteUrl(src, baseUrl);
    if (abs) out.push(abs);
  }
  return out;
}

/** Standard p.a.c.k.e.r. unpacker – most of these players ship packed JS. */
function unpack(source) {
  var text = String(source == null ? '' : source);
  if (text.indexOf('p,a,c,k,e,d') === -1 && text.indexOf('eval(function(p,a,c,k') === -1) {
    return text;
  }

  function getPayload() {
    var payloads = [];
    var from = 0;
    while (true) {
      var start = text.indexOf('eval(function(p,a,c,k,e,d)', from);
      if (start === -1) break;
      var depth = 0, end = -1, inSingle = false, inDouble = false, escaped = false;
      for (var i = start; i < text.length; i++) {
        var ch = text.charAt(i);
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (!inSingle && !inDouble) {
          if (ch === '(') depth++;
          else if (ch === ')') { depth--; if (depth === 0) { end = i + 1; break; } }
        }
      }
      if (end === -1) break;
      payloads.push(text.slice(start, end));
      from = end;
    }
    return payloads;
  }

  function unpackOne(chunk) {
    function readString(s, i) {
      var quote = s.charAt(i);
      if (quote !== "'" && quote !== '"') return null;
      var j = i + 1, out = '', esc = false;
      while (j < s.length) {
        var c = s.charAt(j);
        if (esc) { out += c; esc = false; j++; continue; }
        if (c === '\\') { esc = true; j++; continue; }
        if (c === quote) return { value: out, end: j + 1 };
        out += c; j++;
      }
      return null;
    }
    function skipWs(s, i) { while (i < s.length && /\s/.test(s.charAt(i))) i++; return i; }
    function readInt(s, i) {
      var m = s.slice(i).match(/^\d+/);
      return m ? { value: parseInt(m[0], 10), end: i + m[0].length } : null;
    }

    var brace = chunk.indexOf('}(');
    if (brace === -1) return null;
    var p = skipWs(chunk, brace + 2);
    var payload = readString(chunk, p);
    if (!payload) return null;
    p = skipWs(chunk, payload.end);
    if (chunk.charAt(p) !== ',') return null;
    var radixTok = readInt(chunk, p + 1);
    if (!radixTok) return null;
    var radix = radixTok.value;
    p = skipWs(chunk, radixTok.end);
    if (chunk.charAt(p) !== ',') return null;
    var countTok = readInt(chunk, p + 1);
    if (!countTok) return null;
    var count = countTok.value;
    p = skipWs(chunk, countTok.end);
    if (chunk.charAt(p) !== ',') return null;
    var dictTok = readString(chunk, skipWs(chunk, p + 1));
    if (!dictTok) return null;
    if (!/\.split\(\s*['"]\|['"]\s*\)/.test(chunk.slice(dictTok.end, dictTok.end + 24))) return null;

    var parts = dictTok.value.split('|');
    function toBase(num, base) {
      return (num < base ? '' : toBase(Math.floor(num / base), base)) +
        ((num = num % base) > 35 ? String.fromCharCode(num + 29) : num.toString(36));
    }
    var map = {};
    for (var k = count; k--;) map[toBase(k, radix)] = parts[k] || toBase(k, radix);
    return payload.value.replace(/\b\w+\b/g, function (word) { return map[word] || word; });
  }

  var chunks = getPayload();
  for (var i = 0; i < chunks.length; i++) {
    try {
      var out = unpackOne(chunks[i]);
      if (out) text += '\n' + out;
    } catch (e) { /* keep going */ }
  }
  return text;
}

/* ------------------------------------------------------------- quality/lang */

var QUALITY_ORDER = ['2160p', '1440p', '1080p', '720p', '480p', '360p'];

function normalizeQuality(input) {
  var s = String(input == null ? '' : input).toLowerCase();
  if (!s) return 'Unknown';
  if (/\b(4k|uhd|2160)\b/.test(s)) return '2160p';
  if (/1440/.test(s)) return '1440p';
  if (/\b(fhd|1080)\b/.test(s)) return '1080p';
  if (/\b(hd|720)\b/.test(s)) return '720p';
  if (/480/.test(s)) return '480p';
  if (/360/.test(s)) return '360p';
  if (/cam|ts\b|hdts|hdrip-cam/.test(s)) return 'CAM';
  var m = s.match(/(\d{3,4})\s*p?/);
  if (m) return m[1] + 'p';
  return 'Unknown';
}

function qualityRank(quality) {
  var i = QUALITY_ORDER.indexOf(normalizeQuality(quality));
  return i === -1 ? 0 : QUALITY_ORDER.length - i;
}

/**
 * Pull a quality out of a label such as "HD Hindi HD 1080p Download".
 * An explicit resolution always wins – a bare "HD" alone would otherwise
 * be read as 720p and outrank a genuine 1080p row.
 */
function qualityFromText(text) {
  var s = String(text == null ? '' : text);
  var res = s.match(/\b(2160|1440|1080|720|480|360)\s*p?\b/i);
  if (res) return res[1] + 'p';
  if (/\b4k\b|\buhd\b/i.test(s)) return '2160p';
  if (/\bfhd\b/i.test(s)) return '1080p';
  if (/\bhd\b/i.test(s)) return '720p';
  return '';
}

var LANG_HINTS = [
  { re: /\b(hindi|हिन्दी)\b/i, code: 'hi', name: 'Hindi' },
  { re: /\b(tamil)\b/i, code: 'ta', name: 'Tamil' },
  { re: /\b(telugu)\b/i, code: 'te', name: 'Telugu' },
  { re: /\b(malayalam)\b/i, code: 'ml', name: 'Malayalam' },
  { re: /\b(kannada)\b/i, code: 'kn', name: 'Kannada' },
  { re: /\b(bengali|bangla)\b/i, code: 'bn', name: 'Bengali' },
  { re: /\b(punjabi)\b/i, code: 'pa', name: 'Punjabi' },
  { re: /\b(marathi)\b/i, code: 'mr', name: 'Marathi' },
  { re: /\b(gujarati)\b/i, code: 'gu', name: 'Gujarati' },
  { re: /\b(english)\b/i, code: 'en', name: 'English' },
  { re: /\b(dual\s*audio)\b/i, code: 'multi', name: 'Dual Audio' }
];

function detectLanguage(text) {
  var s = String(text == null ? '' : text);
  for (var i = 0; i < LANG_HINTS.length; i++) {
    if (LANG_HINTS[i].re.test(s)) return LANG_HINTS[i];
  }
  return null;
}

function isDirectMedia(url) {
  if (!url) return false;
  try {
    var u = new URL(url);
    var path = u.pathname.toLowerCase();
    if (/\.(m3u8|mpd|mp4|mkv|webm|ts)$/.test(path)) return true;
    if (/\/(hls|hls2|dash|stream)\//.test(path)) return true;
    if (/master\.m3u8|playlist\.m3u8|index\.m3u8/.test(path)) return true;
    return false;
  } catch (e) { return false; }
}

function mediaTypeOf(url) {
  var s = String(url || '').toLowerCase();
  if (s.indexOf('.m3u8') !== -1 || s.indexOf('.mpd') !== -1) return 'hls';
  if (s.indexOf('.mp4') !== -1) return 'mp4';
  if (s.indexOf('.mkv') !== -1) return 'mkv';
  if (s.indexOf('.webm') !== -1) return 'webm';
  return null;
}

/* --------------------------------------------------------------- http layer */

function baseHeaders(referer) {
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,hi;q=0.8'
  };
  if (referer) h['Referer'] = referer;
  return h;
}

/**
 * fetch() wrapper.
 *  - follows redirects
 *  - falls back to globalThis.Cloudflare.bypass() when the app exposes one and
 *    the origin answers 403/503 (same hook the other scrapers in this repo use)
 *  - resolves `null` instead of rejecting, so callers never need try/catch
 */
function httpGet(url, options) {
  var opts = options || {};
  var init = {
    headers: Object.assign({}, baseHeaders(opts.referer), opts.headers || {}),
    redirect: 'follow',
    /*
     * Nuvio patches fetch. These two options are load-bearing:
     *   cfKiller      - solves the Cloudflare JS challenge before returning.
     *                   yomovies.energy sits behind Cloudflare and answers a
     *                   plain client with 403 "Just a moment...", so without
     *                   it every mirror looks dead and nothing is found.
     *   skipSizeCheck - stops the runtime discarding large HTML bodies.
     * Both mirror providers/1shows.js; a stock fetch just ignores them.
     */
    cfKiller: true,
    skipSizeCheck: true
  };
  if (opts.method) init.method = opts.method;
  if (opts.body != null) init.body = opts.body;

  return withTimeout(
    fetch(url, init).then(function (res) {
      if ((res.status === 403 || res.status === 503) &&
          typeof globalThis !== 'undefined' && globalThis.Cloudflare &&
          typeof globalThis.Cloudflare.bypass === 'function') {
        return Promise.resolve(globalThis.Cloudflare.bypass(url)).then(function (extra) {
          return fetch(url, Object.assign({}, init, {
            headers: Object.assign({}, init.headers, extra || {})
          }));
        });
      }
      if (res.status === 403 || res.status === 503) {
        warn('blocked (HTTP ' + res.status + ') and no Cloudflare bypass is exposed: ' + url);
      }
      return res;
    }),
    opts.timeout || REQUEST_TIMEOUT,
    'GET ' + url
  ).then(
    function (res) {
      return res.text().then(
        function (text) { return { text: text, status: res.status, url: res.url || url, ok: res.ok !== false && res.status < 400 }; },
        function () { return { text: '', status: res.status, url: res.url || url, ok: false }; }
      );
    },
    function (err) { warn('request failed', url, err && err.message); return null; }
  );
}

/** yomovies rotates domains – try each until one serves a real page. */
function httpGetAnyBase(path, options) {
  function attempt(index) {
    if (index >= BASE_URLS.length) return Promise.resolve(null);
    var url = BASE_URLS[index] + path;
    return httpGet(url, options).then(function (res) {
      if (res && res.ok && res.text && res.text.length > MIN_PAGE_LENGTH) {
        return { response: res, base: BASE_URLS[index] };
      }
      warn('mirror not usable, trying next: ' + BASE_URLS[index] +
           ' (status ' + (res ? res.status : 'no response') + ')');
      return attempt(index + 1);
    });
  }
  return attempt(0);
}

function tmdb(path, params) {
  var base = Object.keys(params || {}).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  });

  function attempt(keyIndex) {
    if (keyIndex >= TMDB_API_KEYS.length) return Promise.resolve(null);
    var qs = base.concat(['api_key=' + TMDB_API_KEYS[keyIndex]]);
    return httpGet(TMDB_BASE + path + '?' + qs.join('&'), { timeout: 12000 }).then(function (res) {
      /* No response at all, or an auth/rate-limit rejection: try the next key. */
      if (!res) return attempt(keyIndex + 1);
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        warn('TMDB key ' + (keyIndex + 1) + ' rejected (HTTP ' + res.status + '), rotating');
        return attempt(keyIndex + 1);
      }
      /* A 404 is a genuine "not found" – do not burn the other keys on it. */
      if (!res.ok) return null;
      try { return JSON.parse(res.text); } catch (e) { return null; }
    });
  }

  return attempt(0);
}

/* ------------------------------------------------------------- TMDB metadata */

function getMetadata(tmdbId, mediaType) {
  var type = mediaType === 'tv' ? 'tv' : 'movie';
  return tmdb('/' + type + '/' + tmdbId, {}).then(function (data) {
    if (!data || (!data.title && !data.name)) return null;
    var date = data.release_date || data.first_air_date || '';
    return {
      title: data.title || data.name || '',
      originalTitle: data.original_title || data.original_name || '',
      year: date ? parseInt(date.slice(0, 4), 10) : null,
      imdbId: data.imdb_id || null,
      type: type
    };
  });
}

function getEpisodeName(tmdbId, season, episode) {
  return tmdb('/tv/' + tmdbId + '/season/' + season, {}).then(function (data) {
    if (!data || !data.episodes) return null;
    for (var i = 0; i < data.episodes.length; i++) {
      if (Number(data.episodes[i].episode_number) === Number(episode)) {
        return data.episodes[i].name || null;
      }
    }
    return null;
  });
}

/* ------------------------------------------------------------- title helpers */

/**
 * Strip the noise yomovies adds around a real title: quality tags, dub tags,
 * studio tags, "(2024)" years, "[Hindi Dubbed]", "Season 3", trailing platform.
 */
function cleanTitle(input) {
  var s = decodeEntities(String(input == null ? '' : input));
  s = s.replace(/\[[^\]]*\]/g, ' ');
  s = s.replace(/\([^)]*\)/g, ' ');          // (2024), (Hindi Dubbed), (Netflix)
  s = s.replace(/\b(19|20)\d{2}\b/g, ' ');   // bare years
  s = s.replace(/\b(hindi|english|tamil|telugu|malayalam|kannada|bengali|punjabi|marathi|gujarati)\b/gi, ' ');
  s = s.replace(/\b(dubbed|dual\s*audio|multi\s*audio|subbed|subs?)\b/gi, ' ');
  s = s.replace(/\b(season|series|web\s*series|webseries|complete|full\s*movie|movie|episodes?|ep)\b/gi, ' ');
  s = s.replace(/\b(netflix|amazon\s*prime|prime\s*video|hotstar|zee5|voot|altbalaji|sony\s*liv|mx\s*player|disney\s*plus|jio\s*cinema|ullu)\b/gi, ' ');
  s = s.replace(/\b\d{3,4}p\b/gi, ' ');
  s = s.replace(/\b(4k|hd|sd|fhd|uhd|cam|hdrip|webrip|web-?dl|bluray|brrip)\b/gi, ' ');
  s = s.replace(/[^a-z0-9]+/gi, ' ').toLowerCase().trim();
  return s;
}

function titleWords(input) {
  var cleaned = cleanTitle(input);
  return cleaned ? cleaned.split(' ').filter(Boolean) : [];
}

/** Dice-style bigram similarity in [0,1] – tolerant to word order/particles. */
function similarity(a, b) {
  var wa = titleWords(a);
  var wb = titleWords(b);
  if (!wa.length || !wb.length) return 0;

  var contained = 0;
  for (var i = 0; i < wa.length; i++) {
    if (wb.indexOf(wa[i]) !== -1) contained++;
  }
  var overlap = contained / Math.max(wa.length, wb.length);

  function bigrams(list) {
    var out = [];
    for (var i = 0; i + 1 < list.length; i++) out.push(list[i] + ' ' + list[i + 1]);
    return out;
  }
  var ba = bigrams(wa), bb = bigrams(wb);
  var hits = 0;
  for (var j = 0; j < ba.length; j++) if (bb.indexOf(ba[j]) !== -1) hits++;
  var dice = (ba.length + bb.length) === 0 ? 0 : (2 * hits) / (ba.length + bb.length);

  return Math.max(overlap * 0.9, dice);
}

function yearFromText(text) {
  var m = String(text == null ? '' : text).match(/\b(19|20)\d{2}\b/);
  return m ? parseInt(m[0], 10) : null;
}

/* ------------------------------------------------------------------- search */

var DETAIL_SLUG = /-Watch-online-full-movie\/?$/i;

/** Parse a `?s=` (or any listing) page into candidate detail pages. */
function parseCandidates(html, baseUrl) {
  var byUrl = Object.create(null);
  var list = anchors(html, baseUrl);

  for (var i = 0; i < list.length; i++) {
    var a = list[i];
    if (!DETAIL_SLUG.test(a.href)) continue;
    if (hostOf(a.href).indexOf('yomovies') === -1 &&
        hostOf(a.href).indexOf('prmovies') === -1 &&
        hostOf(a.href).indexOf('watchomovies') === -1) continue;

    /* The poster anchor usually carries title="Real Title (2024)". */
    var label = a.text;
    if (!label || label.length < 3) {
      var t = attr(a.html, 'title');
      if (t) label = t;
    }
    /* Fall back to the URL slug: inception-2010-hindi-dubbed-Watch-... */
    if (!label || label.length < 3) {
      try {
        label = new URL(a.href).pathname
          .split('/').filter(Boolean).pop()
          .replace(DETAIL_SLUG, '')
          .replace(/[-_]+/g, ' ');
      } catch (e) { label = ''; }
    }
    if (!label) continue;

    var prev = byUrl[a.href];
    if (prev) {
      if (label.length > prev.title.length) prev.title = label;
      continue;
    }
    byUrl[a.href] = { url: a.href, title: decodeEntities(label), year: yearFromText(label) };
  }

  return Object.keys(byUrl).map(function (k) { return byUrl[k]; }).slice(0, MAX_SEARCH_RESULTS);
}

function searchSite(query) {
  return httpGetAnyBase('/?s=' + encodeURIComponent(query), { timeout: REQUEST_TIMEOUT })
    .then(function (hit) {
      if (!hit) {
        warn('search "' + query + '": every mirror failed ' +
             '(Cloudflare block or unreachable) - see the HTTP codes above');
        return [];
      }
      var found = parseCandidates(hit.response.text, hit.response.url);
      if (!found.length) {
        warn('search "' + query + '" on ' + hit.base + ' returned a page with no ' +
             '"-Watch-online-full-movie/" links (HTTP ' + hit.response.status + ', ' +
             hit.response.text.length + ' bytes) - the layout may have changed or ' +
             'Cloudflare served a challenge page');
      } else {
        log('search "' + query + '" -> ' + found.length + ' candidate(s) on ' + hit.base);
      }
      return found;
    });
}

/**
 * Rank candidates against the TMDB record.
 * A year match is worth more than fuzzy title overlap because yomovies lists
 * several dubs of the same film side by side.
 */
function scoreCandidate(candidate, meta, season) {
  var score = similarity(meta.title, candidate.title);
  if (meta.originalTitle) score = Math.max(score, similarity(meta.originalTitle, candidate.title));

  if (candidate.year && meta.year) {
    if (candidate.year === meta.year) score += 0.45;
    else if (Math.abs(candidate.year - meta.year) === 1) score += 0.15;
    else score -= 0.35;
  }

  var lower = String(candidate.title).toLowerCase();
  var wantsSeason = Number(season) > 0;
  var seasonMatch = lower.match(/season\s*(\d+)/);

  if (wantsSeason) {
    if (seasonMatch && Number(seasonMatch[1]) === Number(season)) score += 0.5;
    else if (seasonMatch) score -= 0.3;
  } else if (seasonMatch) {
    score -= 0.25; /* asked for a movie, got a season pack */
  }
  if (/bonus\s*episode|special/i.test(lower)) score -= 0.15;
  if (/dubbed/i.test(lower) && !/\b(hindi|dubbed)\b/i.test(meta.title)) score -= 0.05;

  return score;
}

function buildSearchQueries(meta, mediaType, season, episode, episodeName) {
  var base = meta.title || meta.originalTitle || '';
  var queries = [];

  function push(q) {
    q = String(q || '').replace(/\s+/g, ' ').trim();
    if (q && queries.indexOf(q) === -1) queries.push(q);
  }

  if (mediaType === 'tv') {
    push(base + ' season ' + season);
    if (episodeName) push(base + ' ' + episodeName);
    push(base);
    if (meta.originalTitle) push(meta.originalTitle + ' season ' + season);
  } else {
    push(base);
    if (meta.year) push(base + ' ' + meta.year);
    if (meta.originalTitle && meta.originalTitle !== base) push(meta.originalTitle);
  }
  return queries.slice(0, 4);
}

function findPage(meta, mediaType, season, episode, episodeName) {
  var queries = buildSearchQueries(meta, mediaType, season, episode, episodeName);

  return queries.reduce(function (chain, query, index) {
    return chain.then(function (best) {
      /* A confident hit short-circuits the remaining queries. */
      if (best && best.score >= 1.0) return Promise.resolve(best);
      return searchSite(query).then(function (candidates) {
        if (!candidates.length) return best;
        var ranked = candidates
          .map(function (c) { return { candidate: c, score: scoreCandidate(c, meta, season) }; })
          .sort(function (a, b) { return b.score - a.score; });
        var top = ranked[0];
        log('  query ' + (index + 1) + ' best: "' + top.candidate.title + '" score=' + top.score.toFixed(2));
        if (!best || top.score > best.score) return top;
        return best;
      });
    });
  }, Promise.resolve(null)).then(function (best) {
    if (!best || best.score < 0.34) {
      log('no confident match (best score ' + (best ? best.score.toFixed(2) : 'n/a') + ')');
      return null;
    }
    return best.candidate;
  });
}

/* ------------------------------------------------------ player page parsing */

/**
 * Return the full `<div>...</div>` block that starts at `startIndex`,
 * tracking nesting depth. A lazy `[\s\S]*?</div>` regex would stop at the
 * first nested tab div and drop every server after the first one.
 */
function sliceDiv(html, startIndex) {
  var re = /<div\b|<\/div\s*>/gi;
  re.lastIndex = startIndex;
  var depth = 0;
  var m;
  while ((m = re.exec(html)) !== null) {
    if (m[0].charAt(1) === '/') {
      depth--;
      if (depth <= 0) return html.slice(startIndex, re.lastIndex);
    } else {
      depth++;
    }
  }
  return html.slice(startIndex, startIndex + 8000);
}

/**
 * The PsyPlay theme yomovies runs keeps the active player inside
 * `<div class="movieplay">`, with one tab per server. Older/foreign mirrors
 * vary the wrapper class, so we also collect every non-ad iframe on the page.
 */
function extractEmbeds(html, pageUrl) {
  var out = [];
  var text = String(html == null ? '' : html);

  var openRe = /<div[^>]*class\s*=\s*["'][^"']*movieplay[^"']*["'][^>]*>/gi;
  var open;
  while ((open = openRe.exec(text)) !== null) {
    var block = sliceDiv(text, open.index);
    var inner = iframes(block, pageUrl);
    for (var j = 0; j < inner.length; j++) out.push({ url: inner[j], label: 'Server ' + (out.length + 1) });
    openRe.lastIndex = open.index + block.length;
  }

  if (!out.length) {
    var all = iframes(text, pageUrl);
    for (var k = 0; k < all.length; k++) {
      if (isBlockedHost(all[k])) continue;
      out.push({ url: all[k], label: 'Server ' + (out.length + 1) });
    }
  }

  var seen = Object.create(null);
  return out.filter(function (e) {
    if (!e.url || isBlockedHost(e.url) || seen[e.url]) return false;
    seen[e.url] = true;
    return true;
  });
}

/**
 * Parse the `#list-dl` download table. Each row is
 *   <td>server</td><td>language</td><td>quality</td><td><a href>Download</a></td>
 * These rows are the most reliable links on yomovies (they carry explicit
 * quality + language labels), so they are preferred over blind iframes.
 */
function extractDownloadRows(html, pageUrl) {
  var out = [];
  var text = String(html == null ? '' : html);

  var section = text.match(/<[^>]*id\s*=\s*["']?list-dl["']?[\s\S]*?(?:<\/table>|<\/div>\s*<\/div>)/i);
  var scope = section ? section[0] : text;

  var rows = scope.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  for (var i = 0; i < rows.length; i++) {
    var cells = rows[i].match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi) || [];
    var link = null;
    for (var c = 0; c < cells.length; c++) {
      var found = anchors(cells[c], pageUrl);
      for (var f = 0; f < found.length; f++) {
        if (found[f].href && !isBlockedHost(found[f].href) &&
            hostOf(found[f].href).indexOf('yomovies') === -1) {
          link = found[f].href;
          break;
        }
      }
      if (link) break;
    }
    if (!link) continue;

    var rowText = stripTags(rows[i]);
    var lang = detectLanguage(rowText);
    out.push({
      url: link,
      label: 'Download ' + (out.length + 1),
      quality: qualityFromText(rowText),
      language: lang ? lang.name : ''
    });
  }

  /* Some mirrors drop the table and just inline anchors. */
  if (!out.length) {
    var loose = anchors(text, pageUrl).filter(function (a) {
      return /download|watch now|server\s*\d/i.test(a.text) &&
             !isBlockedHost(a.href) &&
             hostOf(a.href).indexOf('yomovies') === -1;
    });
    for (var l = 0; l < loose.length; l++) {
      out.push({ url: loose[l].href, label: loose[l].text || ('Download ' + (out.length + 1)), quality: '', language: '' });
    }
  }

  var seen = Object.create(null);
  return out.filter(function (r) {
    if (!r.url || seen[r.url]) return false;
    seen[r.url] = true;
    return true;
  }).slice(0, 8);
}

/** `div.les-content a` holds the episode list on series pages. */
function extractEpisodes(html, pageUrl) {
  var out = [];
  var text = String(html == null ? '' : html);
  var section = text.match(/<[^>]*class\s*=\s*["'][^"']*les-content[^"']*["'][^>]*>[\s\S]*?(?:<\/div>|<\/ul>)/i);
  var scope = section ? section[0] : text;
  var links = anchors(scope, pageUrl);

  for (var i = 0; i < links.length; i++) {
    var label = links[i].text;
    var num = null;
    var m = label.match(/(?:episode|ep\.?|ep)\s*(\d{1,3})/i) ||
            label.match(/\b(\d{1,3})\b/);
    if (m) num = parseInt(m[1], 10);
    if (!links[i].href) continue;
    out.push({ url: links[i].href, label: label, episode: num });
  }
  return out;
}

/* ------------------------------------------------------------- subtitle pull */

function extractSubtitles(html) {
  var out = [];
  var text = String(html == null ? '' : html);

  var tracks = text.match(/<track\b[^>]*>/gi) || [];
  for (var i = 0; i < tracks.length; i++) {
    var src = attr(tracks[i], 'src');
    if (!src || isBlockedHost(src)) continue;
    var lang = attr(tracks[i], 'srclang') || attr(tracks[i], 'label') || 'en';
    out.push({ url: src, language: lang, name: attr(tracks[i], 'label') || lang.toUpperCase() });
  }

  var jsonTracks = text.match(/"tracks"\s*:\s*\[[\s\S]*?\]/g) || [];
  for (var j = 0; j < jsonTracks.length; j++) {
    try {
      var parsed = JSON.parse(jsonTracks[j].slice(jsonTracks[j].indexOf('[')));
      for (var t = 0; t < parsed.length; t++) {
        var file = parsed[t].file || parsed[t].src || parsed[t].url;
        if (!file || isBlockedHost(file)) continue;
        out.push({ url: file, language: parsed[t].code || parsed[t].language || 'en', name: parsed[t].label || 'Subtitles' });
      }
    } catch (e) { /* malformed JSON, skip */ }
  }

  var seen = Object.create(null);
  return out.filter(function (s) {
    if (!s.url || seen[s.url]) return false;
    seen[s.url] = true;
    return true;
  });
}

/* ----------------------------------------------------------- stream resolver */

var MEDIA_URL_RE =
  /https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4|mkv|webm)(?:\?[^\s"'<>\\]*)?/gi;

/** Everything that looks like a playable URL inside a page/script body. */
function scanForMedia(text, baseUrl) {
  var out = [];
  var body = String(text == null ? '' : text);

  function add(raw) {
    if (!raw) return;
    var cleaned = decodeEntities(raw).replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
    var abs = absoluteUrl(cleaned, baseUrl);
    if (abs && out.indexOf(abs) === -1) out.push(abs);
  }

  /* Explicit player config first – those are the authoritative sources. */
  var patterns = [
    /(?:sources?|file|src|url|hls|playlist|mp4)\s*[:=]\s*["']([^"']+?\.(?:m3u8|mp4|mkv|webm|mpd)[^"']*?)["']/gi,
    /\{\s*file\s*:\s*["']([^"']+)["']/gi,
    /"(?:file|src|url)"\s*:\s*"([^"]+?\.(?:m3u8|mp4|mkv|webm|mpd)[^"]*?)"/gi,
    MEDIA_URL_RE
  ];
  for (var p = 0; p < patterns.length; p++) {
    var m;
    patterns[p].lastIndex = 0;
    while ((m = patterns[p].exec(body)) !== null) add(m[1] || m[0]);
  }

  return out.filter(function (u) { return !isBlockedHost(u); });
}

/**
 * XFileSharing-style hosts (speedostream and friends) serve the player at
 * `/<code>.html` and hide the source behind a `download1` POST form.
 * Returns a direct media URL when one can be resolved.
 */
function resolveXfs(url, referer) {
  var refererToUse = referer || (function () {
    try { var u = new URL(url); return u.protocol + '//' + u.host + '/'; } catch (e) { return undefined; }
  })();

  return httpGet(url, { referer: refererToUse }).then(function (res) {
    if (!res) return null;
    var body = unpack(res.text);

    var direct = scanForMedia(body, res.url);
    if (direct.length) {
      /* The CDN expects the player page as Referer, not the site origin. */
      return { url: direct[0], headers: { Referer: res.url }, pageUrl: res.url, html: body };
    }

    /* POST the hidden download1 form – classic XFS second step. */
    var form = body.match(/<form\b[^>]*>([\s\S]*?)<\/form>/i);
    if (!form) return null;

    var fields = {};
    var inputs = form[0].match(/<input\b[^>]*>/gi) || [];
    for (var i = 0; i < inputs.length; i++) {
      var name = attr(inputs[i], 'name');
      var value = attr(inputs[i], 'value');
      if (name) fields[name] = value;
    }
    if (!fields.op || fields.op.indexOf('download') !== 0) return null;

    var action = absoluteUrl(attr(form[0], 'action'), res.url) || res.url;
    var payload = Object.keys(fields).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(fields[k]);
    }).join('&');

    return httpGet(action, {
      method: 'POST',
      body: payload,
      referer: res.url,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    }).then(function (posted) {
      if (!posted) return null;
      var postedBody = unpack(posted.text);
      var after = scanForMedia(postedBody, posted.url);
      if (!after.length) return null;
      return { url: after[0], headers: { Referer: posted.url }, pageUrl: posted.url, html: postedBody };
    });
  });
}

/** Generic embed: fetch, unpack, look for media, then recurse into iframes. */
function resolveEmbed(url, referer, depth) {
  if (depth > MAX_RESOLVE_DEPTH) return Promise.resolve(null);

  return httpGet(url, { referer: referer }).then(function (res) {
    if (!res) return null;
    var body = unpack(res.text);

    var direct = scanForMedia(body, res.url);
    if (direct.length) {
      return { url: direct[0], headers: { Referer: res.url }, pageUrl: res.url, html: body };
    }

    /* Recurse one level into nested iframes (very common on these hosts). */
    var nested = iframes(body, res.url).filter(function (u) { return !isBlockedHost(u); });
    if (!nested.length) return null;

    return mapLimit(nested.slice(0, 4), 2, function (child) {
      return resolveEmbed(child, res.url, depth + 1);
    }).then(function (results) {
      for (var i = 0; i < results.length; i++) if (results[i]) return results[i];
      return null;
    });
  });
}

/** Turn one candidate link (iframe or download row) into a playable stream. */
function resolveSource(source, pageUrl) {
  var url = source.url;
  if (!url) return Promise.resolve(null);

  var play = isDirectMedia(url)
    ? Promise.resolve({ url: url, headers: { Referer: pageUrl }, pageUrl: url, html: '' })
    : /speedostream|xfilesharing|vidbom|vidhide|streamwish|upstream|dood/i.test(hostOf(url))
      ? resolveXfs(url, pageUrl)
      : resolveEmbed(url, pageUrl, 1);

  return play.then(function (hit) {
    if (!hit || !hit.url || !isDirectMedia(hit.url)) return null;

    var labelParts = [source.label, source.quality, source.language].filter(Boolean).join(' ');
    var quality = normalizeQuality(source.quality || detectQualityFromUrl(hit.url) || labelParts);
    var lang = detectLanguage(labelParts || hit.url);

    var subtitles = [];
    try { subtitles = extractSubtitles(hit.html || ''); } catch (e) { /* ignore */ }

    return {
      name: PROVIDER_NAME,
      title: buildStreamTitle(labelParts, quality, lang),
      url: hit.url,
      quality: quality,
      type: mediaTypeOf(hit.url),
      language: lang ? lang.code : null,
      isDirect: true,
      originalUrl: url,
      headers: Object.assign(
        { 'User-Agent': USER_AGENT, Referer: hit.pageUrl || pageUrl },
        hit.headers || {}
      ),
      subtitles: subtitles
    };
  });
}

function detectQualityFromUrl(url) {
  var m = String(url || '').match(/(2160|1440|1080|720|480|360)p?/i);
  return m ? m[1] + 'p' : '';
}

function buildStreamTitle(label, quality, lang) {
  var bits = [PROVIDER_NAME];
  var base = String(label || '').replace(/^\s*Download\s*\d*\s*/i, '').trim();
  if (base) bits.push(base);
  if (quality && quality !== 'Unknown' && String(base).indexOf(quality) === -1) bits.push(quality);
  if (lang && String(base).toLowerCase().indexOf(lang.name.toLowerCase()) === -1) bits.push(lang.name);
  return bits.join(' | ');
}

/* ------------------------------------------------------------------ pipeline */

function collectSourcesFromPage(pageUrl, referer) {
  return httpGet(pageUrl, { referer: referer }).then(function (res) {
    if (!res || !res.ok) return [];

    var rows = extractDownloadRows(res.text, res.url);
    var embeds = extractEmbeds(res.text, res.url);

    /* Download rows carry explicit quality/language, so they lead. */
    var sources = rows.concat(embeds);

    var seen = Object.create(null);
    sources = sources.filter(function (s) {
      if (!s || !s.url || isBlockedHost(s.url) || seen[s.url]) return false;
      seen[s.url] = true;
      return true;
    });

    log('page ' + pageUrl + ' -> ' + rows.length + ' download row(s), ' +
        embeds.length + ' embed(s)');
    return sources.slice(0, 12);
  });
}

/**
 * For a series, prefer the per-episode page. If the season page has no
 * episode list (yomovies often ships a whole season as one player) fall back
 * to the season page itself.
 */
function resolveEpisodePage(pageUrl, episode) {
  return httpGet(pageUrl, {}).then(function (res) {
    if (!res || !res.ok) return pageUrl;
    var episodes = extractEpisodes(res.text, res.url);
    if (!episodes.length) return pageUrl;

    for (var i = 0; i < episodes.length; i++) {
      if (episodes[i].episode === Number(episode)) return episodes[i].url;
    }
    /* Fall back to positional index when labels are unnumbered. */
    if (episodes.length >= Number(episode)) return episodes[Number(episode) - 1].url;
    return pageUrl;
  });
}

function run(tmdbId, mediaType, season, episode) {
  var type = String(mediaType || '').toLowerCase();
  var isTv = type === 'tv' || type === 'series' || type === 'show' || type === 'tvshow';

  if (!tmdbId) return Promise.resolve([]);
  if (isTv && (!Number.isInteger(Number(season)) || Number(season) < 1 ||
               !Number.isInteger(Number(episode)) || Number(episode) < 1)) {
    return Promise.resolve([]);
  }

  return getMetadata(tmdbId, isTv ? 'tv' : 'movie').then(function (meta) {
    if (!meta) { warn('TMDB lookup failed for id ' + tmdbId); return []; }
    log('resolved TMDB ' + tmdbId + ' -> "' + meta.title + '" (' + (meta.year || '?') + ')');

    var episodePromise = isTv
      ? getEpisodeName(tmdbId, season, episode)
      : Promise.resolve(null);

    return episodePromise.then(function (episodeName) {
      return findPage(meta, isTv ? 'tv' : 'movie', season, episode, episodeName);
    }).then(function (page) {
      if (!page) return [];
      log('using page ' + page.url);

      var pagePromise = isTv ? resolveEpisodePage(page.url, episode) : Promise.resolve(page.url);
      return pagePromise.then(function (finalUrl) {
        return collectSourcesFromPage(finalUrl, page.url).then(function (sources) {
          if (!sources.length) return [];
          return mapLimit(sources, 4, function (s) { return resolveSource(s, finalUrl); });
        });
      });
    });
  }).then(function (streams) {
    var resolved = (streams || []).filter(function (s) { return s && s.url; });

    /* Dedupe: keep the highest quality entry per final URL. */
    var byUrl = Object.create(null);
    for (var i = 0; i < resolved.length; i++) {
      var s = resolved[i];
      var prev = byUrl[s.url];
      if (!prev || qualityRank(s.quality) > qualityRank(prev.quality)) byUrl[s.url] = s;
    }

    var unique = Object.keys(byUrl).map(function (k) { return byUrl[k]; });
    unique.sort(function (a, b) {
      var q = qualityRank(b.quality) - qualityRank(a.quality);
      if (q !== 0) return q;
      return String(a.title).localeCompare(String(b.title));
    });

    log('returning ' + unique.length + ' stream(s)');
    return unique;
  });
}

/**
 * Nuvio entry point.
 * @param {string} tmdbId    TMDB id, e.g. "872585"
 * @param {string} mediaType "movie" | "tv"
 * @param {number} season    season number (tv only)
 * @param {number} episode   episode number (tv only)
 * @returns {Promise<Array>} stream objects for the integrated player
 */
function getStreams(tmdbId, mediaType, season, episode) {
  var started = Date.now();
  log('getStreams(' + tmdbId + ', ' + mediaType + ', ' + season + ', ' + episode + ')');

  return withTimeout(
    Promise.resolve()
      .then(function () { return run(tmdbId, mediaType, season, episode); })
      .catch(function (err) {
        warn('scrape failed:', err && err.message);
        return [];
      }),
    TOTAL_TIMEOUT,
    'YoMovies scrape'
  ).then(
    function (streams) {
      log('done in ' + (Date.now() - started) + 'ms with ' + (streams ? streams.length : 0) + ' stream(s)');
      return streams || [];
    },
    function (err) {
      warn('timed out or failed:', err && err.message);
      return [];
    }
  );
}

/* ------------------------------------------------------------------- exports */

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams: getStreams };
}
if (typeof globalThis !== 'undefined') globalThis.getStreams = getStreams;
if (typeof global !== 'undefined') global.getStreams = getStreams;
if (typeof self !== 'undefined') self.getStreams = getStreams;
