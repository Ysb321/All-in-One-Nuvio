/**
 * Local harness for providers/yomovies.js
 *
 * This sandbox has no outbound network from bash, so the live site cannot be
 * reached from here. Instead we install a scripted `fetch` whose fixtures
 * mirror the structure verified against yomovies.energy:
 *   - `/?s=<query>` result items linking to *-Watch-online-full-movie/
 *   - `div.movieplay` iframe server tabs
 *   - `#list-dl` download table (server / language / quality / link)
 *   - `div.les-content a` episode list on season pages
 *   - speedostream1.com XFileSharing player (inline / download1 POST / packed)
 *
 * Everything under test is the real exported getStreams() – nothing is
 * stubbed or re-implemented here.
 *
 * Run: node tests/yomovies.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

/* ------------------------------------------------------------- fixture html */

/* Real yomovies pages are tens of KB; the provider treats a sub-250-byte
 * response as a dead mirror, so fixtures carry the same page chrome. */
function page(body) {
  return `<!DOCTYPE html><html lang="en-US"><head><meta charset="UTF-8">
<title>Search - YoMovies \u2013 Watch HD Bollywood Movies Online</title>
<link rel="stylesheet" href="https://yomovies.energy/wp-content/themes/PsyPlay/style.css"></head>
<body><header class="main"><div class="logo"><a href="https://yomovies.energy/">YoMovies</a></div>
<nav><a href="https://yomovies.energy/genre/bollywood/">Bollywood</a><a href="https://yomovies.energy/genre/hollywood/">Hollywood</a></nav></header>
<main id="main">${body}</main>
<footer class="main"><p>\u00a9 yomovies</p><p>Yomovies.energy is the only domain of yomovies.</p></footer>
</body></html>`;
}


let searchInception = `
<div class="result-item">
  <div class="image"><a href="https://yomovies.energy/inception-2010-hindi-dubbed-Watch-online-full-movie/" title="Inception (2010) Hindi Dubbed"><img src="data:"></a></div>
  <div class="details"><div class="title"><a href="https://yomovies.energy/inception-2010-hindi-dubbed-Watch-online-full-movie/">Inception (2010) Hindi Dubbed</a></div></div>
</div>
<div class="result-item">
  <div class="image"><a href="https://yomovies.energy/inception-2010-Watch-online-full-movie/" title="Inception (2010)"><img src="data:"></a></div>
  <div class="details"><div class="title"><a href="https://yomovies.energy/inception-2010-Watch-online-full-movie/">Inception (2010)</a></div></div>
</div>
<div class="result-item">
  <div class="image"><a href="https://yomovies.energy/bisi-bisi-ice-cream-2024-hindi-dubbed-Watch-online-full-movie/" title="Bisi-Bisi Ice-Cream (2024) Hindi Dubbed"><img src="data:"></a></div>
  <div class="details"><div class="title"><a href="https://yomovies.energy/bisi-bisi-ice-cream-2024-hindi-dubbed-Watch-online-full-movie/">Bisi-Bisi Ice-Cream (2024) Hindi Dubbed</a></div></div>
</div>`;

searchInception = page(searchInception);

const searchNotFound = page(`<div class="result-item">nothing relevant here</div>`);

/* Exactly the shape seen on yomovies.energy: two server tabs + a dl table. */
const moviePage = `
<iframe id="iframe-trailer" src="https://www.youtube.com/embed/YoHD9XEg02w"></iframe>
<div class="movieplay">
  <div class="tab-content" id="tab1"><iframe src="https://vidsrc.icu/embed/movie/tt1375666" frameborder="0" allowfullscreen></iframe></div>
  <div class="tab-content" id="tab2"><iframe src="https://speedostream1.com/embed-ocigftv0zu2u.html" frameborder="0" allowfullscreen></iframe></div>
</div>
<ul class="smenu"><li><a href="#tab1">Server 1</a></li><li><a href="#tab2">Server 2</a></li></ul>
<div id="list-dl">
 <table>
  <tr><th>Server</th><th>Language</th><th>Quality</th><th>Links</th></tr>
  <tr><td><img src="https://www.google.com/s2/favicons?domain=HD">HD</td><td>Hindi</td><td>HD 1080p</td><td><a href="https://speedostream1.com/ytjbtki7flpi.html">Download</a></td></tr>
  <tr><td><img src="https://www.google.com/s2/favicons?domain=HD">HD</td><td>Hindi</td><td>HD 720p</td><td><a href="https://speedostream1.com/ocigftv0zu2u.html">Download</a></td></tr>
 </table>
</div>`;

/* speedostream page that exposes its source inline */
const xfsInline = `
<html><body>
<div id="player"></div>
<video id="v"><track src="https://cdn.speedostream1.com/sub/ytjbtki7flpi.vtt" srclang="en" label="English" kind="captions"></video>
<script>
jwplayer("player").setup({
  sources: [{ file: "https://cdn.speedostream1.com/hls/ytjbtki7flpi/master.m3u8", type: "hls" }]
});
</script>
</body></html>`;

/* speedostream page that only yields after the download1 POST */
const xfsForm = `
<html><body>
<form method="POST" action="">
  <input type="hidden" name="op" value="download1">
  <input type="hidden" name="id" value="ocigftv0zu2u">
  <input type="hidden" name="hash" value="4f2c9a1b">
  <input type="hidden" name="referer" value="https://yomovies.energy/">
</form>
</body></html>`;

const xfsPosted = `<html><body><script>
var file = "https://cdn2.speedostream1.com/ocigftv0zu2u/720p.mp4";
</script></body></html>`;

/* same, but the answer only appears after p.a.c.k.e.r. unpacking */
const xfsPostedPacked = (function () {
  const decoder = String.raw`eval(function(p,a,c,k,e,d){e=function(c){return(c<a?"":e(parseInt(c/a)))+((c=c%a)>35?String.fromCharCode(c+29):c.toString(36))};if(!"".replace(/^/,String)){while(d--)e[d]=k[d];k=[function(e){return k[e]}];d=function(){return"\w+"};c=1;};while(c--)if(k[c])p=p.replace(new RegExp("\b"+e(c)+"\b","g"),k[c]);return p;}`;
  const code = 'var playerSource = "https://cdn3.speedostream1.com/hls/packed/master.m3u8";';
  const dict = [...new Set(code.match(/[A-Za-z_]\w*/g))];
  const toBase = (n, b) =>
    (n < b ? '' : toBase(Math.floor(n / b), b)) +
    ((n % b) > 35 ? String.fromCharCode((n % b) + 29) : (n % b).toString(36));
  const payload = code.replace(/[A-Za-z_]\w*/g, (w) => toBase(dict.indexOf(w), dict.length));
  return `<script>${decoder}('${payload}',${dict.length},${dict.length},'${dict.join('|')}'.split('|'),0,{}))</script>`;
})();

const vidsrcPage = `<html><body><script>
window.__PLAYER__ = { source: "https://rcp.vidsrc.icu/hls/tt1375666/index.m3u8" };
</script></body></html>`;

/* ------------------------------- TV fixtures ------------------------------- */

let searchGotS1 = `
<div class="result-item">
  <div class="image"><a href="https://yomovies.energy/game-of-thrones-2011-season-1-Watch-online-full-movie/" title="Game of Thrones (2011) Season 1"><img src="data:"></a></div>
</div>
<div class="result-item">
  <div class="image"><a href="https://yomovies.energy/game-of-thrones-2012-season-2-Watch-online-full-movie/" title="Game of Thrones (2012) Season 2"><img src="data:"></a></div>
</div>`;

searchGotS1 = page(searchGotS1);

const seasonPage = `
<div class="movieplay"><iframe src="https://speedostream1.com/embed-wholeseason.html"></iframe></div>
<div class="les-content">
  <a href="https://yomovies.energy/got-s01e01-Watch-online-full-movie/">Episode 1</a>
  <a href="https://yomovies.energy/got-s01e02-Watch-online-full-movie/">Episode 2</a>
  <a href="https://yomovies.energy/got-s01e03-Watch-online-full-movie/">Episode 3</a>
</div>`;

const episodePage = `
<div class="movieplay"><iframe src="https://speedostream1.com/embed-ep02.html"></iframe></div>
<div id="list-dl">
 <table>
  <tr><td>HD</td><td>English</td><td>HD 1080p</td><td><a href="https://speedostream1.com/gotep02.html">Download</a></td></tr>
 </table>
</div>`;

const epXfs = `<script>var f="https://cdn.speedostream1.com/hls/gotep02/1080p.m3u8";</script>`;
const epEmbed = `<script>var f="https://cdn.speedostream1.com/hls/ep02/720p.m3u8";</script>`;

/* --------------------------------------------------------- TMDB fixtures --- */

const tmdbInception = { id: 27205, imdb_id: 'tt1375666', title: 'Inception', original_title: 'Inception', release_date: '2010-07-15' };
const tmdbGot = { id: 1399, name: 'Game of Thrones', original_name: 'Game of Thrones', first_air_date: '2011-04-17' };
const tmdbGotS1 = { season_number: 1, episodes: [
  { episode_number: 1, name: 'Winter Is Coming' },
  { episode_number: 2, name: 'The Kingsroad' },
  { episode_number: 3, name: 'Lord Snow' }
] };

/* ------------------------------------------------------------- fetch mock --- */

const calls = [];

function makeFetch() {
  return function fetch(url, init) {
    const method = (init && init.method) || 'GET';
    calls.push({ url, method, headers: (init && init.headers) || {}, body: (init && init.body) || null, init: init || {} });

    let body = null;
    let status = 200;
    /* WordPress search is case-insensitive; normalise so fixtures match any casing. */
    const u = url.toLowerCase();

    if (method === 'POST') {
      if (url === 'https://speedostream1.com/ocigftv0zu2u.html') body = xfsPosted;
      else if (url === 'https://speedostream1.com/embed-ocigftv0zu2u.html') body = xfsPostedPacked;
      else status = 404;
    } else if (u.startsWith('https://api.themoviedb.org/3/movie/27205')) body = JSON.stringify(tmdbInception);
    else if (u.startsWith('https://api.themoviedb.org/3/tv/1399/season/1')) body = JSON.stringify(tmdbGotS1);
    else if (u.startsWith('https://api.themoviedb.org/3/tv/1399')) body = JSON.stringify(tmdbGot);
    else if (u.startsWith('https://api.themoviedb.org/3/movie/999999')) status = 404;
    else if (u === 'https://yomovies.energy/?s=inception') body = searchInception;
    else if (u === 'https://yomovies.energy/?s=inception%202010') body = searchInception;
    else if (u === 'https://yomovies.energy/?s=game%20of%20thrones%20season%201') body = searchGotS1;
    else if (u.startsWith('https://yomovies.energy/?s=')) body = searchNotFound;
    else if (u === 'https://yomovies.energy/inception-2010-watch-online-full-movie/') body = moviePage;
    else if (u === 'https://speedostream1.com/ytjbtki7flpi.html') body = xfsInline;
    else if (u === 'https://speedostream1.com/ocigftv0zu2u.html') body = xfsForm;
    else if (u === 'https://speedostream1.com/embed-ocigftv0zu2u.html') body = xfsForm;
    else if (u === 'https://vidsrc.icu/embed/movie/tt1375666') body = vidsrcPage;
    else if (u === 'https://yomovies.energy/game-of-thrones-2011-season-1-watch-online-full-movie/') body = seasonPage;
    else if (u === 'https://yomovies.energy/got-s01e02-watch-online-full-movie/') body = episodePage;
    else if (u === 'https://speedostream1.com/gotep02.html') body = epXfs;
    else if (u === 'https://speedostream1.com/embed-ep02.html') body = epEmbed;
    else status = 404;

    return Promise.resolve({
      ok: status < 400,
      status,
      url,
      headers: { get: () => null },
      text: () => Promise.resolve(body == null ? '' : body)
    });
  };
}

/* ------------------------------------------------------------------- tests --- */

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('  \u2713 ' + name); })
    .catch((err) => { failed++; console.log('  \u2717 ' + name + '\n      ' + err.message); });
}

const { getStreams } = require(path.join(__dirname, '..', 'providers', 'yomovies.js'));

console.log('\nYoMovies provider tests\n');

(async function main() {
  globalThis.fetch = makeFetch();

  /* ---- movie: download rows + embeds, XFS inline / POST / packed, vidsrc ---- */
  await test('movie: resolves every server into a direct stream', () => {
    calls.length = 0;
    return getStreams('27205', 'movie').then((streams) => {
      assert.ok(Array.isArray(streams), 'expected an array');
      assert.strictEqual(streams.length, 4, 'expected 4 unique streams, got ' + streams.length);

      const urls = streams.map((s) => s.url).sort();
      assert.deepStrictEqual(urls, [
        'https://cdn.speedostream1.com/hls/ytjbtki7flpi/master.m3u8',
        'https://cdn2.speedostream1.com/ocigftv0zu2u/720p.mp4',
        'https://cdn3.speedostream1.com/hls/packed/master.m3u8',
        'https://rcp.vidsrc.icu/hls/tt1375666/index.m3u8'
      ], 'unexpected url set: ' + JSON.stringify(urls));

      /* every stream must be shaped for Nuvio's integrated player */
      for (const s of streams) {
        assert.strictEqual(s.name, 'YoMovies');
        assert.ok(s.title && s.title.length > 0, 'missing title');
        assert.strictEqual(s.isDirect, true, 'isDirect must be true for integrated playback');
        assert.ok(s.headers && s.headers.Referer, 'missing Referer header');
        assert.strictEqual(s.headers['User-Agent'].indexOf('Mozilla'), 0, 'missing UA');
        assert.ok(['hls', 'mp4'].includes(s.type), 'bad type: ' + s.type);
        assert.ok(s.quality, 'missing quality');
        assert.ok(Array.isArray(s.subtitles), 'subtitles must be an array');
      }

      /* quality-descending sort */
      assert.strictEqual(streams[0].quality, '1080p',
        '1080p should lead, got ' + JSON.stringify(streams.map((s) => s.quality)));

      /* the inline XFS page also carried a subtitle track */
      const withSubs = streams.find((s) => s.subtitles.length > 0);
      assert.ok(withSubs, 'expected at least one stream with subtitles');
      assert.strictEqual(withSubs.subtitles[0].language, 'en');
      assert.strictEqual(withSubs.subtitles[0].name, 'English');
      assert.ok(/\.vtt$/.test(withSubs.subtitles[0].url), 'subtitle url should be .vtt');

      /* Referer must be the player page, so the CDN accepts the segment requests */
      const fromRow = streams.find((s) => s.url.includes('ytjbtki7flpi'));
      assert.strictEqual(fromRow.headers.Referer, 'https://speedostream1.com/ytjbtki7flpi.html',
        'Referer should be the player page, got ' + fromRow.headers.Referer);

      /* trailer iframe and favicon host must be filtered out */
      assert.ok(!streams.some((s) => /youtube/.test(s.originalUrl || '')), 'trailer leaked');
      assert.ok(!streams.some((s) => /google\.com/.test(s.originalUrl || '')), 'favicon leaked');
    });
  });

  await test('movie: issues the XFileSharing download1 POST when needed', () => {
    const posts = calls.filter((c) => c.method === 'POST');
    assert.ok(posts.length >= 2, 'expected download1 POSTs, got ' + posts.length);
    const p = posts[0];
    assert.ok(/op=download1/.test(p.body), 'POST body should carry op=download1: ' + p.body);
    assert.ok(/id=ocigftv0zu2u/.test(p.body), 'POST body should carry the file id: ' + p.body);
    assert.strictEqual(p.headers['Content-Type'], 'application/x-www-form-urlencoded');
  });

  await test('movie: sends a Referer to the referer-gated player host', () => {
    const hit = calls.find((c) => c.url === 'https://speedostream1.com/ytjbtki7flpi.html');
    assert.ok(hit, 'player host was never requested');
    assert.strictEqual(hit.headers.Referer, 'https://yomovies.energy/inception-2010-Watch-online-full-movie/');
  });

  /* ------------------------------------------------------------- TV flow ---- */
  await test('tv: navigates season page -> episode page -> stream', () => {
    calls.length = 0;
    return getStreams('1399', 'tv', 1, 2).then((streams) => {
      assert.ok(streams.length >= 2, 'expected >=2 streams, got ' + streams.length);
      const urls = streams.map((s) => s.url).sort();
      assert.ok(urls.includes('https://cdn.speedostream1.com/hls/gotep02/1080p.m3u8'),
        'episode 2 stream missing: ' + JSON.stringify(urls));

      /* it must have visited the episode 2 page, picked out of les-content */
      assert.ok(calls.some((c) => c.url === 'https://yomovies.energy/got-s01e02-Watch-online-full-movie/'),
        'episode 2 page was never fetched');

      /* and it must have asked TMDB for the episode name */
      assert.ok(calls.some((c) => c.url.includes('/tv/1399/season/1')), 'episode metadata not requested');
    });
  });

  /* ---------------------------------------------------------- guard rails ---- */
  await test('tv: rejects a request with no season/episode', () =>
    getStreams('1399', 'tv').then((s) => assert.deepStrictEqual(s, [])));

  await test('empty tmdbId returns []', () =>
    getStreams('', 'movie').then((s) => assert.deepStrictEqual(s, [])));

  await test('unknown TMDB id returns [] instead of throwing', () =>
    getStreams('999999', 'movie').then((s) => assert.deepStrictEqual(s, [])));

  await test('no search match returns []', () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = function (url, init) {
      if (url.startsWith('https://yomovies.energy/?s=')) {
        return Promise.resolve({ ok: true, status: 200, url, headers: { get: () => null }, text: () => Promise.resolve(searchNotFound) });
      }
      return realFetch(url, init);
    };
    return getStreams('27205', 'movie')
      .then((s) => assert.deepStrictEqual(s, [], 'expected [] for an unmatched title'))
      .finally(() => { globalThis.fetch = realFetch; });
  });

  await test('origin outage returns [] instead of throwing', () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = function () { return Promise.reject(new Error('network down')); };
    return getStreams('27205', 'movie')
      .then((s) => assert.deepStrictEqual(s, []))
      .finally(() => { globalThis.fetch = realFetch; });
  });

  /* --------------------------------------------- Cloudflare / key handling ---- */

  await test('every request asks Nuvio to kill Cloudflare and skip the size cap', () => {
    calls.length = 0;
    return getStreams('27205', 'movie').then(() => {
      assert.ok(calls.length > 0, 'no requests were made');
      for (const c of calls) {
        assert.strictEqual(c.init.cfKiller, true, 'cfKiller missing on ' + c.url);
        assert.strictEqual(c.init.skipSizeCheck, true, 'skipSizeCheck missing on ' + c.url);
      }
    });
  });

  await test('a Cloudflare 403 is retried through globalThis.Cloudflare.bypass', () => {
    const realFetch = globalThis.fetch;
    const seen = [];
    let challenged = false;
    globalThis.Cloudflare = {
      bypass: (url) => Promise.resolve({ Cookie: 'cf_clearance=abc123', 'User-Agent': 'CF-UA' })
    };
    globalThis.fetch = function (url, init) {
      seen.push({ url, headers: init.headers });
      if (url.startsWith('https://yomovies.energy/?s=') && !(init.headers || {}).Cookie) {
        challenged = true;
        return Promise.resolve({ ok: false, status: 403, url, headers: { get: () => null }, text: () => Promise.resolve(page('<p>Just a moment...</p>')) });
      }
      return realFetch(url, init);
    };
    return getStreams('27205', 'movie')
      .then((streams) => {
        assert.ok(challenged, 'the fixture never issued a 403');
        const retried = seen.find((c) => c.url.startsWith('https://yomovies.energy/?s=') && c.headers.Cookie);
        assert.ok(retried, 'search was never retried with bypass headers');
        assert.strictEqual(retried.headers.Cookie, 'cf_clearance=abc123');
        assert.strictEqual(retried.headers['User-Agent'], 'CF-UA', 'bypass UA should override the default');
        assert.ok(streams.length > 0, 'expected streams after the bypass succeeded, got ' + streams.length);
      })
      .finally(() => { globalThis.fetch = realFetch; delete globalThis.Cloudflare; });
  });

  await test('all mirrors blocked with no bypass available -> [] and no throw', () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = function (url, init) {
      if (url.indexOf('yomovies') !== -1 || url.indexOf('prmovies') !== -1) {
        return Promise.resolve({ ok: false, status: 403, url, headers: { get: () => null }, text: () => Promise.resolve(page('<p>Just a moment...</p>')) });
      }
      return realFetch(url, init);
    };
    return getStreams('27205', 'movie')
      .then((s) => assert.deepStrictEqual(s, []))
      .finally(() => { globalThis.fetch = realFetch; });
  });

  await test('a rejected TMDB key rotates to the next one', () => {
    const realFetch = globalThis.fetch;
    const tried = [];
    globalThis.fetch = function (url, init) {
      if (url.startsWith('https://api.themoviedb.org/3/movie/27205')) {
        const key = (url.match(/api_key=([0-9a-f]+)/) || [])[1];
        tried.push(key);
        if (tried.length === 1) {
          return Promise.resolve({ ok: false, status: 401, url, headers: { get: () => null }, text: () => Promise.resolve('{"status_code":7,"status_message":"Invalid API key"}') });
        }
      }
      return realFetch(url, init);
    };
    return getStreams('27205', 'movie')
      .then((streams) => {
        assert.ok(tried.length >= 2, 'expected a second key attempt, got ' + tried.length);
        assert.notStrictEqual(tried[0], tried[1], 'the same key was retried');
        assert.ok(streams.length > 0, 'expected streams after rotating keys');
      })
      .finally(() => { globalThis.fetch = realFetch; });
  });

  await test('a TMDB 404 does not burn the remaining keys', () => {
    const realFetch = globalThis.fetch;
    let keyAttempts = 0;
    globalThis.fetch = function (url, init) {
      if (url.startsWith('https://api.themoviedb.org/3/movie/999999')) {
        keyAttempts++;
        return Promise.resolve({ ok: false, status: 404, url, headers: { get: () => null }, text: () => Promise.resolve('{"status_code":34,"status_message":"The resource you requested could not be found."}') });
      }
      return realFetch(url, init);
    };
    return getStreams('999999', 'movie')
      .then((s) => {
        assert.deepStrictEqual(s, []);
        assert.strictEqual(keyAttempts, 1, 'a 404 is a real answer; got ' + keyAttempts + ' key attempts');
      })
      .finally(() => { globalThis.fetch = realFetch; });
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed === 0 ? 0 : 1);
})();
