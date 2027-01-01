'use strict';
const http     = require('http');
const fs       = require('fs');
const path     = require('path');
const url      = require('url');
const zlib     = require('zlib');
const crypto   = require('crypto');
const dbStars  = require('./db_stars');
const tvAuthor = require('./tv_author');
const tvSessions = require('./tv_sessions');
const library  = require('./library');
const tgPins   = require('./tg_pins');
const jellyfin = require('./jellyfin');
const iina     = require('./iina');
const genJobs  = require('./gen_jobs');
const scoutStore = require('./scout_store');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR || '/archive';
const PORT        = parseInt(process.env.PORT || '8080', 10);
const TTPULL_URL  =(process.env.TTPULL_URL || 'http://ttpull:3847').replace(/\/$/, '');

// ── MIME types ──────────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.mp4':  'video/mp4',
  '.m4v':  'video/mp4',
  '.mov':  'video/quicktime',
  '.webm': 'video/webm',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.json': 'application/json',
};

// ── Disk counts ──────────────────────────────────────────────────────────────
// How many videos are really in each folder (a count of .mp4 files, nothing else), cached for a minute.
let diskMemo = null;
async function countMp4(dir) {
  try { return (await fs.promises.readdir(dir)).filter(f => f.endsWith('.mp4')).length; } catch (_) { return 0; }
}
async function diskCounts() {
  if (diskMemo && Date.now() - diskMemo.at < 60000) return diskMemo.out;
  const base = path.join(ARCHIVE_DIR, 'data');
  const out = { likes: await countMp4(path.join(base, 'Likes', 'videos')), favorites: await countMp4(path.join(base, 'Favorites', 'videos')), following: 0 };
  try {
    for (const e of await fs.promises.readdir(path.join(base, 'Following'), { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== 'Avatars') out.following += await countMp4(path.join(base, 'Following', e.name, 'videos'));
    }
  } catch (_) {}
  diskMemo = { at: Date.now(), out };
  return out;
}

// ── Account check ───────────────────────────────────────────────────────────
// Asks the address from the "profile link" setting whether a username still exists. A page that was
// removed answers 404/410, redirects to a /404 page or serves a page whose own data says the account doesn't exist; anything else that goes wrong (blocked, rate
// limited, offline) is "unknown", never "gone". Answers are cached so a tab is checked rarely.
const profileCache = new Map();    // name -> { state, at }
const profileBusy  = new Map();    // name -> Promise
const PROFILE_TTL  = { ok: 12 * 3600e3, gone: 12 * 3600e3, unknown: 30 * 60e3 };

function fetchStatus(target, hops) {
  return new Promise(resolve => {
    let u; try { u = new URL(target); } catch (_) { return resolve('unknown'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve('unknown');
    if (/(^|\/)404\/?$/.test(u.pathname)) return resolve('gone');
    const mod = u.protocol === 'https:' ? require('https') : http;
    const req = mod.get(u, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; kashibox)', 'Accept': 'text/html' } }, r => {
      const code = r.statusCode || 0;
      if (code === 404 || code === 410) { r.resume(); return resolve('gone'); }
      if (code >= 300 && code < 400 && r.headers.location) {
        r.resume();
        if (hops >= 5) return resolve('unknown');
        return fetchStatus(new URL(r.headers.location, u).toString(), hops + 1).then(resolve);
      }
      if (code < 200 || code >= 300) { r.resume(); return resolve('unknown'); }
      // A missing account can still answer 200 with a "couldn't find this account" page. That sentence also sits in
      // the script text of normal pages, so look at the page's own status for the profile instead (10202 / 10221 = no such account).
      let body = '', done = false;
      const finish = state => { if (!done) { done = true; r.destroy(); resolve(state); } };
      r.setEncoding('utf8');
      r.on('data', c => {
        body += c;
        const m = /"webapp\.user-detail":\{"statusCode":(\d+)/.exec(body);
        if (m) return finish(m[1] === '10202' || m[1] === '10221' ? 'gone' : 'ok');
        if (body.length > 3e6) finish('ok');
      });
      r.on('end', () => finish('ok'));
      r.on('error', () => finish('unknown'));
    });
    req.on('timeout', () => { req.destroy(); resolve('unknown'); });
    req.on('error', () => resolve('unknown'));
  });
}

function checkProfile(name) {
  const hit = profileCache.get(name);
  if (hit && Date.now() - hit.at < PROFILE_TTL[hit.state]) return Promise.resolve(hit.state);
  if (profileBusy.has(name)) return profileBusy.get(name);
  const tpl = String(dbStars.loadSettings().profileUrl || '');
  const p = (tpl && /^https?:\/\//i.test(tpl) && tpl.includes('{username}')
    ? fetchStatus(tpl.split('{username}').join(encodeURIComponent(name)), 0) : Promise.resolve('unknown'))
    .then(state => { profileCache.set(name, { state, at: Date.now() }); profileBusy.delete(name); return state; });
  profileBusy.set(name, p);
  return p;
}

// ── Compression and caching for text responses ─────────────────────────────
// The page, its script and the bigger JSON replies are sent gzipped when the browser accepts it, and files that
// do not change between loads (the page, the script, the db files) carry an ETag so a repeat visit is a tiny 304.
const wantsGzip = req => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
const MIN_GZIP = 1024;

// A whole body at once (JSON replies). Never cached: only compressed.
function sendBody(req, res, code, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buf.length >= MIN_GZIP && wantsGzip(req)) {
    zlib.gzip(buf, { level: 5 }, (err, gz) => {
      if (err) { res.writeHead(code, Object.assign({}, headers, { 'Content-Length': buf.length })); res.end(buf); return; }
      res.writeHead(code, Object.assign({}, headers, { 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': gz.length }));
      res.end(gz);
    });
    return;
  }
  res.writeHead(code, Object.assign({}, headers, { 'Content-Length': buf.length }));
  res.end(buf);
}

// A file from the image (page, script): read and compressed once per change, answered from memory afterwards
const gzMemo = new Map();      // archive text file + version -> gzipped bytes
const staticMemo = new Map();   // file -> { mtimeMs, buf, gz, etag }
function sendStatic(req, res, file, type) {
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(500); res.end(path.basename(file) + ' missing'); return; }
    let m = staticMemo.get(file);
    const reply = () => {
      const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', 'ETag': m.etag, 'Vary': 'Accept-Encoding' };
      if (req.headers['if-none-match'] === m.etag) { res.writeHead(304, headers); res.end(); return; }
      const gz = wantsGzip(req);
      if (gz) headers['Content-Encoding'] = 'gzip';
      const body = gz ? m.gz : m.buf;
      headers['Content-Length'] = body.length;
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (m && m.mtimeMs === st.mtimeMs) return reply();
    fs.readFile(file, (e2, buf) => {
      if (e2) { res.writeHead(500); res.end(path.basename(file) + ' missing'); return; }
      m = { mtimeMs: st.mtimeMs, buf, gz: zlib.gzipSync(buf, { level: 9 }), etag: 'W/"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + '"' };
      staticMemo.set(file, m);
      reply();
    });
  });
}

// ── Server ──────────────────────────────────────────────────────────────────
// App icons (Home Screen shortcut), baked into the image next to server.js
const ICONS = {
  '/apple-touch-icon.png': ['kashibox-180.png', 'image/png'],
  '/kashibox-icon-512.png': ['kashibox-512.png', 'image/png'],
  '/kashibox-icon.svg': ['kashibox-icon.svg', 'image/svg+xml'],
  '/kashibox-logo.svg': ['kashibox-logo.svg', 'image/svg+xml'],
};

// kashibox's own page (shell.html) and its script, both served from the image rather than from the archive folder
const SHELL_FILE    = path.join(__dirname, 'shell.html');
const SCRIPT_FILE   = path.join(__dirname, 'starplayer.js');
const CAST_RCV_FILE = path.join(__dirname, 'cast-receiver.html');

const TV_MAX_TILES = 12;
const tvClients = new Set();
let tvGrid = [];
let tvSessionId = null;   // the saved TV session the grid is being added to (null = none yet)
let tvFeed = [];          // the phone's Home feed order (video paths), published by the phone for the TV's click-to-advance
let tvSelectedId = null;  // the panel highlighted on the TV (the TV reports it while the highlight shows); a new video replaces it

// A file with range-request support (required for video), caching headers and a 304 when unchanged
function serveFile(req, res, filePath, opts) {
  opts = opts || {};
  const mime = opts.mime || MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  fs.stat(filePath, (err, stat) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500);
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Server error');
      return;
    }

    const total = stat.size;
    // Videos and covers never change once downloaded, so let the phone keep them: a looping video then does not
    // go back to the server on every round. Everything else (the db files, scripts) is revalidated each time.
    const cacheable = opts.cacheable !== undefined ? opts.cacheable : /\.(mp4|jpe?g|png|webp|gif)$/i.test(filePath) && !filePath.includes('.appdata');
    const etag = `W/"${total}-${Math.floor(stat.mtimeMs)}"`;
    const base = {
      'Accept-Ranges': 'bytes',
      'Content-Type':  mime,
      'Last-Modified': stat.mtime.toUTCString(),
      'ETag':          etag,
      'Cache-Control': cacheable ? 'public, max-age=604800' : 'no-cache',
    };
    const range = req.headers['range'];

    if (!range && req.headers['if-none-match'] === etag) { res.writeHead(304, base); res.end(); return; }

    // Stream a file section; when the client drops the request (a phone seeks, a video loops) close the file too
    const send = (opts) => {
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(filePath, opts);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    };

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let start = 0, end = total - 1, ok = Boolean(m) && total > 0;
      if (ok) {
        if (m[1] === '') { start = Math.max(0, total - parseInt(m[2] || '0', 10)); }
        else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), total - 1); }
        ok = start <= end && start < total;
      }
      if (!ok) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
      res.writeHead(206, Object.assign({}, base, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 }));
      send({ start, end });
    } else if (/\.(js|json|html)$/i.test(filePath) && total >= MIN_GZIP && wantsGzip(req) && req.method !== 'HEAD') {
      // text from the archive (the db files): compress once per change and keep it, up to a few files
      const key = filePath + '|' + etag;
      let gz = gzMemo.get(key);
      const out = body => {
        res.writeHead(200, Object.assign({}, base, { 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': body.length }));
        res.end(body);
      };
      if (gz) return out(gz);
      fs.readFile(filePath, (e2, buf) => {
        if (e2) { res.writeHead(500); res.end('Server error'); return; }
        zlib.gzip(buf, { level: 6 }, (e3, z) => {
          if (e3) { res.writeHead(200, Object.assign({}, base, { 'Content-Length': buf.length })); res.end(buf); return; }
          if (gzMemo.size >= 12) gzMemo.delete(gzMemo.keys().next().value);
          gzMemo.set(key, z);
          out(z);
        });
      });
    } else {
      res.writeHead(200, Object.assign({}, base, { 'Content-Length': total }));
      send(undefined);
    }
  });
}

http.createServer((req, res) => {
  const pathname = url.parse(req.url).pathname;

  if (ICONS[pathname] && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const body = fs.readFileSync(path.join(__dirname, 'assets', ICONS[pathname][0]));
      res.writeHead(200, { 'Content-Type': ICONS[pathname][1], 'Cache-Control': 'public, max-age=86400', 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (_) { res.writeHead(404); res.end('Not found'); }
    return;
  }

  // ── Stars API ──────────────────────────────────────────────────────────────
  if (pathname === '/api/stars') {
    if (req.method === 'GET') {
      const data = dbStars.loadWithRev();
      sendBody(req, res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(data));
      return;
    }
    if (req.method === 'PUT') {
      let chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          let r;
          try {
            // Compare-and-swap: a save must name the revision it was based on (see db_stars.saveGuarded)
            r = dbStars.saveGuarded({ stars: data.stars || {}, groups: data.groups || [], levels: data.levels || {} }, data.rev);
          } catch (e) {
            // e.g. the file is not writable: say so instead of pretending the save worked (no paths in the response)
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end('{"error":"could not write stars.json"}');
            return;
          }
          const { code, ...rest } = r;
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rest));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"Invalid JSON"}');
        }
      });
      return;
    }
    res.writeHead(405); res.end('Method not allowed'); return;
  }

  // ── Account check (does this username still exist?) ───────────────────────
  if (pathname === '/api/profile-check' && req.method === 'GET') {
    const name = String(new URLSearchParams(url.parse(req.url).query || '').get('name') || '');
    const send = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
    if (!/^[\w.\-]{1,64}$/.test(name)) return send(400, { error: 'bad name' });
    checkProfile(name).then(state => send(200, { state }));
    return;
  }

  // ── Files on disk (counts only), to compare with what the database lists ──
  if (pathname === '/api/archive/disk' && req.method === 'GET') {
    diskCounts().then(out => {
      const b = JSON.stringify(out);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) });
      res.end(b);
    });
    return;
  }

  // ── ttpull live log (proxy) ────────────────────────────────────────────────
  // ttpull keeps its last log lines in memory (GET /logs) and exposes /status. The browser can't
  // reach it directly (other port, possibly HTTPS here), so the log tab polls this proxy.
  if (pathname === '/api/ttpull/logs' && req.method === 'GET') {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    Promise.all([
      fetch(TTPULL_URL + '/logs',   { signal: ctl.signal }).then(r => { if (!r.ok) throw new Error('logs ' + r.status); return r.text(); }),
      fetch(TTPULL_URL + '/status', { signal: ctl.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
    ]).then(([text, status]) => {
      const lines = text.split('\n').filter(Boolean);
      const body = JSON.stringify({
        ok: true, lines,
        status: status && { running: !!status.running, phase: status.phase || null, hasSession: !!status.hasSession },
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
    }).catch(e => {
      const reason = e.name === 'AbortError' ? 'timed out' : (e.cause && e.cause.code) || e.message;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: `ttpull unreachable at ${TTPULL_URL} (${reason})` }));
    }).finally(() => clearTimeout(timer));
    return;
  }

  // ttpull's view of the archive (counts only): used for the empty-archive message and the "last updated" line
  if (pathname === '/api/ttpull/archive-status' && req.method === 'GET') {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    fetch(TTPULL_URL + '/archive/status', { signal: ctl.signal })
      .then(r => { if (!r.ok) throw new Error('status ' + r.status); return r.json(); })
      .then(st => {
        const body = JSON.stringify({ ok: true, status: {
          initialized: Boolean(st && st.initialized),
          lastWrite: (st && typeof st.lastWrite === 'string') ? st.lastWrite : null,
        } });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(body);
      })
      .catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false }));
      })
      .finally(() => clearTimeout(timer));
    return;
  }

  // ttpull's check interval (how often it looks for new videos), shown and changed on the Settings page.
  // GET  /api/ttpull/settings                          → { ok, settings: { syncIntervalMinutes, paused, min, max, default, nextRunAt } }
  // POST /api/ttpull/settings { syncIntervalMinutes }  → the same, after saving (0 pauses, otherwise whole minutes)
  // Only that one field is forwarded. Changing it is state-changing, so it has the same same-origin JSON guard as the other POSTs.
  if (pathname === '/api/ttpull/settings') {
    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const pick = st => ({
      syncIntervalMinutes: Number(st.syncIntervalMinutes), paused: Boolean(st.paused),
      min: Number(st.min), max: Number(st.max), default: Number(st.default),
      nextRunAt: typeof st.nextRunAt === 'string' ? st.nextRunAt : null,
    });
    const callTtpull = (init) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      return fetch(TTPULL_URL + '/settings', { ...init, signal: ctl.signal })
        .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }))
        .finally(() => clearTimeout(timer));
    };
    const unreachable = (e, code = 200) => sendJson(code, { ok: false, error: `ttpull unreachable at ${TTPULL_URL} (${e.name === 'AbortError' ? 'timed out' : (e.cause && e.cause.code) || e.message})` });

    if (req.method === 'GET') {
      callTtpull({}).then(({ status, body }) => {
        if (status !== 200 || typeof body.syncIntervalMinutes !== 'number') return sendJson(200, { ok: false, error: 'this version of ttpull has no settings yet (update it)' });
        sendJson(200, { ok: true, settings: pick(body) });
      }).catch(unreachable);
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { ok: false, error: 'cross-origin request refused' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { ok: false, error: 'JSON required' });
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => { size += c.length; if (size > 1024) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return sendJson(413, { ok: false, error: 'body too large' });
      let d;
      try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { ok: false, error: 'Invalid JSON' }); }
      if (!d || typeof d !== 'object' || Array.isArray(d) || !('syncIntervalMinutes' in d)) return sendJson(400, { ok: false, error: 'syncIntervalMinutes is required' });
      callTtpull({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ syncIntervalMinutes: d.syncIntervalMinutes }) })
        .then(({ status, body }) => {
          if (status === 400) return sendJson(400, { ok: false, error: String(body.error || 'invalid value') });
          if (status !== 200 || typeof body.syncIntervalMinutes !== 'number') return sendJson(502, { ok: false, error: 'ttpull did not accept the change' });
          sendJson(200, { ok: true, settings: pick(body) });
        }).catch(e => unreachable(e, 502));
    });
    return;
  }

  // ── For You picks (the suggestion queue) ───────────────────────────────────
  // GET  /api/scout                       → { available, candidates, decisions, status }  (what the scout collected, what you decided)
  // POST /api/scout/feedback { id, decision } → decision: liked | skipped | opened | pending (forget); or { id, tag, value } → was a tag right (1), wrong (-1) or forget (0). Nothing is ever liked for you.
  // The scout and the scorer are other programs; they talk to kashibox only through files (see docs/scout/README.md).
  if (pathname === '/api/scout' && req.method === 'GET') {
    sendBody(req, res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(scoutStore.loadScout()));
    return;
  }
  if (pathname === '/api/scout/feedback') {
    const sendJson = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
    if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON required' });
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => { size += c.length; if (size > 4096) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return sendJson(413, { error: 'body too large' });
      let d;
      try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { error: 'Invalid JSON' }); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return sendJson(400, { error: 'Invalid JSON' });
      try { const r = d.tag !== undefined ? scoutStore.recordTagFeedback(d.id, d.tag, d.value) : scoutStore.recordDecision(d.id, d.decision); const { code, ...rest } = r; sendJson(code, rest); }
      catch (_) { sendJson(500, { error: 'could not save' }); }
    });
    return;
  }

  // ── autotagTT review API ───────────────────────────────────────────────────
  // GET  /api/autotag?tag=braces                      → pending suggestions + recorded decisions
  // POST /api/autotag/feedback {tag,id,decision,change?} → records one explicit decision
  // Never edits groups. Like every other endpoint here it has no login of its own (the server is
  // meant to sit behind the LAN/reverse proxy); state-changing calls additionally have to be
  // same-origin JSON so another website can't drive them from the user's browser.
  if (pathname === '/api/autotag' && req.method === 'GET') {
    const tag = String(new URLSearchParams(url.parse(req.url).query || '').get('tag') || 'braces').toLowerCase();
    const out = dbStars.loadAutotag(tag);
    sendBody(req, res, out.error ? 400 : 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(out));
    return;
  }
  if (pathname === '/api/autotag/ai' && req.method === 'GET') {
    sendBody(req, res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(dbStars.loadAiTags()));
    return;
  }
  if (pathname === '/api/autotag/run' && req.method === 'GET') {
    const body = JSON.stringify(dbStars.runStatus());
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (pathname === '/api/autotag/tags' && req.method === 'GET') {
    const body = JSON.stringify(dbStars.loadTagsConfig());
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (pathname === '/api/autotag/feedback' || pathname === '/api/autotag/tags' || pathname === '/api/autotag/run' || pathname === '/api/autotag/schedule' || pathname === '/api/autotag/notify-test' || pathname === '/api/autotag/frames') {
    if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON required' });
    const isTags = pathname === '/api/autotag/tags';
    const max = isTags ? 16384 : 4096;
    const which = pathname.slice('/api/autotag/'.length);
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => { size += c.length; if (size > max) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return sendJson(413, { error: 'body too large' });
      let d;
      try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { error: 'Invalid JSON' }); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return sendJson(400, { error: 'Invalid JSON' });
      let r;
      try {
        r = which === 'run' ? dbStars.requestRun()
          : which === 'notify-test' ? dbStars.requestNotifyTest()
          : which === 'frames' ? dbStars.saveFramesConfig(d)
          : which === 'schedule' ? dbStars.saveSchedule(d)
          : isTags
          ? dbStars.saveTagsConfig(d.enabled)
          : dbStars.recordFeedback(
              typeof d.tag === 'string' ? d.tag.toLowerCase() : '',
              typeof d.id === 'string' ? d.id : '',
              d.decision, d.change === true);
      } catch (_) { r = { code: 500, error: 'could not save' }; }  // no paths or details in the response
      const { code, ...rest } = r;
      sendJson(code, rest);
    });
    return;
  }

  // ── Watch statistics (feed ranking) ────────────────────────────────────────
  // ── Hidden videos ──────────────────────────────────────────────────────────
  // GET  /api/hidden                          → { hidden: { "<id>": <ms hidden> } }
  // POST /api/hidden { add?, remove?, clear? } → the same, after the change. Hiding only removes a video from view; it is never deleted.
  // Same-origin JSON only, like the other state-changing routes.
  if (pathname === '/api/hidden') {
    const sendJson = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
    if (req.method === 'GET') return sendJson(200, { hidden: dbStars.loadHidden() });
    if (req.method !== 'POST' && req.method !== 'PUT') { res.writeHead(405); res.end('Method not allowed'); return; }
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON required' });
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => { size += c.length; if (size > 1e6) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return sendJson(413, { error: 'body too large' });
      let d;
      try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { error: 'Invalid JSON' }); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return sendJson(400, { error: 'Invalid JSON' });
      const lists = ['add', 'remove'].every(k => d[k] === undefined || (Array.isArray(d[k]) && d[k].length <= 5000));
      if (!lists || (d.clear !== undefined && typeof d.clear !== 'boolean')) return sendJson(400, { error: 'add and remove must be lists of up to 5000 ids, clear a boolean' });
      try { sendJson(200, { hidden: dbStars.updateHidden({ add: d.add, remove: d.remove, clear: d.clear }) }); }
      catch (_) { sendJson(500, { error: 'could not save' }); }
    });
    return;
  }

  // ── Generate from this: new videos made locally from an archive video (gen_jobs.js, genvideo.js) ──
  // GET  /api/gen                     → { enabled, jobs: [{ id, mode, state, libId? }] }
  // POST /api/gen { src, mode, at, prompt?, denoise?, model? ('ltx2b' fast | 'ltx23' better) } → { id }; the result is added to the Library when done
  // Same-origin JSON only. Nothing leaves the machine except to the local generator (COMFY_URL).
  if (pathname === '/api/gen') {
    const sendJson = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
    if (req.method === 'GET') return sendJson(200, { enabled: genJobs.ENABLED, jobs: genJobs.list() });
    if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON required' });
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => { size += c.length; if (size > 1e5) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return sendJson(413, { error: 'body too large' });
      let d;
      try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { error: 'Invalid JSON' }); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return sendJson(400, { error: 'Invalid JSON' });
      const r = genJobs.start({ src: d.src, mode: d.mode, at: d.at, prompt: d.prompt, denoise: d.denoise, model: d.model });
      sendJson(r.error ? 400 : 202, r);
    });
    return;
  }

  if (pathname === '/api/watch') {
    if (req.method === 'GET') {
      const body = JSON.stringify({ watch: dbStars.loadWatch() });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.method === 'POST' || req.method === 'PUT') {   // POST is what navigator.sendBeacon uses
      let chunks = [], size = 0;
      req.on('data', c => { size += c.length; if (size <= 2e6) chunks.push(c); });
      req.on('end', () => {
        try {
          if (size > 2e6) throw new Error('too large');
          const data = JSON.parse(Buffer.concat(chunks).toString());
          const n = dbStars.mergeWatch(data.delta);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, updated: n }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"Invalid request"}');
        }
      });
      return;
    }
    res.writeHead(405); res.end('Method not allowed'); return;
  }

  // ── Tab sessions API ───────────────────────────────────────────────────────
  if (pathname === '/api/sessions') {
    if (req.method === 'GET') {
      const body = JSON.stringify({ sessions: dbStars.loadSessions() });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.method === 'PUT') {
      let chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          dbStars.saveSessions(Array.isArray(data.sessions) ? data.sessions : []);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"Invalid JSON"}');
        }
      });
      return;
    }
    res.writeHead(405); res.end('Method not allowed'); return;
  }

  // ── TV relay: the TV app listens on a stream, phones post what to show ─────
  if (pathname === '/api/tv/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write('data: ' + JSON.stringify({ type: 'state', items: tvGrid }) + '\n\n');
    tvClients.add(res);
    const beat = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(beat); tvClients.delete(res); if (!tvClients.size) tvSelectedId = null; });
    return;
  }
  if (pathname === '/api/tv/author' && req.method === 'GET') {
    (async () => {
      const v = String(url.parse(req.url, true).query.v || '');
      const hidden = dbStars.hiddenIds();
      let feed = tvAuthor.authorFeed(ARCHIVE_DIR, v, hidden);
      if (feed) {
        // the video asked for first, then the ones around it (what a swipe reaches first); the rest are read in the background
        const order = feed.videos.map((x, i) => ({ u: x.videoUrl, d: Math.abs(i - feed.index) })).sort((a, b) => a.d - b.d).map(x => x.u);
        await tvAuthor.wideWithin(ARCHIVE_DIR, order.slice(0, 60), 4000);
        tvAuthor.warmWide(ARCHIVE_DIR, order);
        feed = tvAuthor.authorFeed(ARCHIVE_DIR, v, hidden);
      }
      if (!feed) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Invalid video' })); return; }
      const body = JSON.stringify(feed);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    })().catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
    return;
  }
  const tvJson = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
  const tvBroadcast = () => {
    const line = 'data: ' + JSON.stringify({ type: 'state', items: tvGrid }) + '\n\n';
    tvClients.forEach(c => { try { c.write(line); } catch (_) {} });
  };
  // Same-origin JSON only (the TV app sends no Origin header; a web page on another site cannot send JSON without a preflight)
  const tvGuard = () => {
    const origin = req.headers['origin'];
    if (origin) {
      let same = false;
      try { same = new URL(origin).host === req.headers['host']; } catch (_) {}
      if (!same) { tvJson(403, { error: 'cross-origin request refused' }); return false; }
    }
    if (!/json/i.test(String(req.headers['content-type'] || ''))) { tvJson(415, { error: 'JSON required' }); return false; }
    return true;
  };
  const tvBody = (limit, done) => {
    if (!tvGuard()) return;
    let chunks = [], size = 0;
    req.on('data', c => { size += c.length; if (size < limit) chunks.push(c); });
    req.on('end', () => {
      let m;
      try { if (size >= limit) throw new Error('too large'); m = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { tvJson(400, { error: 'Invalid request' }); return; }
      Promise.resolve().then(() => done(m)).catch(() => { if (!res.headersSent) tvJson(400, { error: 'Invalid request' }); });
    });
  };

  // ── The IINA plugin (iina.js, tools/iina-plugin) ──
  // POST /api/iina/video { f, size, star? | tag?, on? | hide? | add? } → what is set on the video IINA is playing (after the change)
  // POST /api/iina/list { origin, items: [{ path, title }] } → { url } of a playlist; GET /api/iina/list/<token>.m3u8
  // GET  /api/iina/stamp → changes with every star, tag and hidden video; GET /api/iina/kashibox.iinaplgz → the plugin
  if (pathname.startsWith('/api/iina/')) {
    const oops = e => tvJson(e && e.code && /^[A-Z_]+$/.test(e.code) ? 400 : 500, { error: (e && e.code) || 'UNKNOWN' });
    if (pathname === '/api/iina/video' && req.method === 'POST') {
      tvBody(20000, m => { try { tvJson(200, ['star', 'tag', 'hide', 'add'].some(k => m[k] !== undefined) ? iina.change(m) : iina.describe(iina.find(m.f, m.size))); } catch (e) { oops(e); } });
      return;
    }
    if (pathname === '/api/iina/list' && req.method === 'POST') {
      tvBody(2e6, m => {
        let ok = false;
        try { const o = new URL(m.origin); ok = /^https?:$/.test(o.protocol) && o.host === req.headers['host'] && o.origin === m.origin; } catch (_) {}
        try { if (!ok) throw Object.assign(new Error('bad'), { code: 'BAD_REQUEST' }); tvJson(200, { url: iina.makeList(m.origin, m.items) }); } catch (e) { oops(e); }
      });
      return;
    }
    const lm = /^\/api\/iina\/list\/([0-9a-f]{18})\.m3u8$/.exec(pathname);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const send = (type, b, more) => { res.writeHead(200, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }, more)); res.end(req.method === 'HEAD' ? undefined : b); };
      if (lm && iina.getList(lm[1])) return send('audio/x-mpegurl; charset=utf-8', iina.getList(lm[1]));
      if (pathname === '/api/iina/stamp') return tvJson(200, { stamp: iina.stamp() });
      if (pathname === '/api/iina/kashibox.iinaplgz') {
        const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        try { return send('application/octet-stream', iina.plugin((https ? 'https://' : 'http://') + String(req.headers['host'] || '').replace(/[^\w.:\-[\]]/g, '')), { 'Content-Disposition': 'attachment; filename="kashibox.iinaplgz"' }); } catch (e) { return oops(e); }
      }
    }
    res.writeHead(404); res.end('Not found');
    return;
  }

  // Which of these videos are starred? (?v=/data/Likes/videos/1.mp4&v=...)
  if (pathname === '/api/tv/starred' && req.method === 'GET') {
    const ids = dbStars.starredIds();
    const asked = [].concat(url.parse(req.url, true).query.v || []).slice(0, 40);
    tvJson(200, { starred: asked.filter(v => { const p = tvAuthor.parseVideoPath(v); return p && ids.has(p.id); }) });
    return;
  }
  // Set a video's star to an explicit state, so a repeated press can never flip it back by accident
  if (pathname === '/api/tv/star' && req.method === 'POST') {
    tvBody(2000, m => {
      const p = tvAuthor.parseVideoPath(m.videoUrl);
      if (!p || typeof m.starred !== 'boolean') { tvJson(400, { error: 'Invalid request' }); return; }
      const cur = dbStars.loadWithRev();
      if (m.starred && !cur.stars[p.id]) cur.stars[p.id] = { id: p.id, coverSrc: p.coverSrc, authorName: '', desc: '', added: Date.now() };
      if (!m.starred) delete cur.stars[p.id];
      let r;
      try { r = dbStars.saveGuarded({ stars: cur.stars, groups: cur.groups, levels: cur.levels }, cur.rev); }
      catch (_) { tvJson(500, { error: 'could not write stars.json' }); return; }
      tvJson(r.code === 200 ? 200 : 409, { ok: r.code === 200, starred: dbStars.starredIds().has(p.id) });
    });
    return;
  }
  // The saved TV sessions (past grids), newest first, for the TV's picker
  if (pathname === '/api/tv/sessions' && req.method === 'GET') {
    const list = tvSessions.load(ARCHIVE_DIR).filter(x => x.items.length)
      .sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0))
      .map(x => ({
        id: String(x.id), count: x.items.length, updatedAt: x.updatedAt || 0,
        label: tvAuthor.labelFor(ARCHIVE_DIR, x.items.map(i => i.videoUrl)) || (x.items.length + ' video' + (x.items.length === 1 ? '' : 's')),
      }));
    tvJson(200, { sessions: list });
    return;
  }
  // Bring a saved TV session back onto the grid; further videos sent from a phone are added to it
  if (pathname === '/api/tv/session' && req.method === 'POST') {
    tvBody(2000, async m => {
      const saved = tvSessions.load(ARCHIVE_DIR).find(x => String(x.id) === String(m.id));
      if (!saved || !saved.items.length) { tvJson(404, { error: 'No such session' }); return; }
      const kept = saved.items.slice(-TV_MAX_TILES);
      await tvAuthor.wideWithin(ARCHIVE_DIR, kept.map(i => i.videoUrl), 2500);
      tvGrid = kept
        .map(i => ({ id: crypto.randomBytes(6).toString('hex'), videoUrl: i.videoUrl, coverUrl: i.coverUrl || '', wide: tvAuthor.wideCached(i.videoUrl) }));
      tvSelectedId = null;
      tvSessionId = tvSessions.record(ARCHIVE_DIR, saved.id, tvGrid);
      tvBroadcast();
      tvJson(200, { ok: true, count: tvGrid.length });
    });
    return;
  }
  // The TV tells the server which panel is selected on it ({ id } or { id: null })
  if (pathname === '/api/tv/select' && req.method === 'POST') {
    tvBody(500, m => {
      tvSelectedId = (typeof m.id === 'string' && tvGrid.some(i => i.id === m.id)) ? m.id : null;
      tvJson(200, { ok: true });
    });
    return;
  }
  // Take one panel off the grid ({ id })
  if (pathname === '/api/tv/remove' && req.method === 'POST') {
    tvBody(500, m => {
      const before = tvGrid.length;
      tvGrid = tvGrid.filter(i => i.id !== m.id);
      if (tvGrid.length === before) { tvJson(404, { error: 'No such panel' }); return; }
      if (tvSelectedId === m.id) tvSelectedId = null;
      if (!tvGrid.length) tvSessionId = null;   // an empty grid ends the session; it stays saved as it was
      else { try { tvSessionId = tvSessions.record(ARCHIVE_DIR, tvSessionId, tvGrid); } catch (_) {} }
      tvBroadcast();
      tvJson(200, { ok: true, count: tvGrid.length });
    });
    return;
  }
  // The Home feed order for the TV: published by a phone (its ranked list), else a random mix of the archive
  if (pathname === '/api/tv/feed' && req.method === 'GET') {
    (async () => {
      const fromPhone = tvFeed.length >= 5;
      const paths = fromPhone ? tvFeed : tvAuthor.shuffled(ARCHIVE_DIR, 200).map(v => v.videoUrl);
      // the first ones are what the TV shows next: wait a moment for those; the rest are read in the background and
      // are there on the next request (the TV asks again after a minute)
      await tvAuthor.wideWithin(ARCHIVE_DIR, paths.slice(0, 6), 1500);
      tvAuthor.warmWide(ARCHIVE_DIR, paths);
      const videos = fromPhone
        ? tvFeed.map(v => ({ videoUrl: v, coverUrl: v.replace('/videos/', '/covers/').replace(/\.mp4$/, '.jpg'), wide: tvAuthor.wideCached(v) }))
        : tvAuthor.shuffled(ARCHIVE_DIR, 200);
      tvJson(200, { videos, source: fromPhone ? 'phone' : 'shuffle' });
    })().catch(() => { if (!res.headersSent) tvJson(500, { error: 'failed' }); });
    return;
  }
  if (pathname === '/api/tv/feed' && req.method === 'POST') {
    tvBody(100000, m => {
      if (!Array.isArray(m.videos)) { tvJson(400, { error: 'Invalid request' }); return; }
      tvFeed = m.videos.filter(v => typeof v === 'string' && tvAuthor.parseVideoPath(v)).slice(0, 300);
      tvAuthor.warmWide(ARCHIVE_DIR, tvFeed);
      tvJson(200, { ok: true, count: tvFeed.length });
    });
    return;
  }
  if (pathname === '/api/tv/status' && req.method === 'GET') {
    const body = JSON.stringify({ tvs: tvClients.size, items: tvGrid.length });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (pathname === '/api/tv/cast' && req.method === 'POST') {
    if (!tvGuard()) return;
    let chunks = [], size = 0;
    req.on('data', c => { size += c.length; if (size < 4000) chunks.push(c); });
    req.on('end', async () => {
      try {
        if (size >= 4000) throw new Error('too large');
        const m = JSON.parse(Buffer.concat(chunks).toString());
        if (m.action === 'clear') {
          tvGrid = [];
          tvSelectedId = null;
          tvSessionId = null;   // the session stays saved; the next video starts a new one
        } else if (m.action === 'add') {
          const ok = u => typeof u === 'string' && u.length < 400 && u.startsWith('/') && !u.startsWith('//') && !u.includes('..');
          if (!ok(m.videoUrl) || (m.coverUrl && !ok(m.coverUrl))) throw new Error('bad url');
          await tvAuthor.wideWithin(ARCHIVE_DIR, [m.videoUrl], 1500);   // a moment to learn its shape, never longer
          tvGrid = tvGrid.filter(i => i.videoUrl !== m.videoUrl);
          const fresh = { id: crypto.randomBytes(6).toString('hex'), videoUrl: m.videoUrl, coverUrl: m.coverUrl || '', wide: tvAuthor.wideCached(m.videoUrl) };
          const at = tvGrid.findIndex(i => i.id === tvSelectedId);
          if (at >= 0) { tvGrid[at] = fresh; tvSelectedId = fresh.id; }   // a highlighted panel gives way to the new video, in place
          else { tvGrid.push(fresh); while (tvGrid.length > TV_MAX_TILES) tvGrid.shift(); }
          try { tvSessionId = tvSessions.record(ARCHIVE_DIR, tvSessionId, tvGrid); } catch (_) { /* the grid still works if saving fails */ }
        } else throw new Error('bad action');
        const line = 'data: ' + JSON.stringify({ type: 'state', items: tvGrid }) + '\n\n';
        tvClients.forEach(c => { try { c.write(line); } catch (_) {} });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tvs: tvClients.size }));
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request' }));
      }
    });
    return;
  }

  // ── Library: videos from folders anywhere in the container ────────────────
  // GET  /api/library[?rev=]               → { rev, dirs, watch, sync, items: [{ id, title, path, added, size, mtime, missing, from, author }] } | { rev, same: true }
  // GET  /api/library/browse?path=         → the folders below any folder of the container (the folder picker), and what is mounted
  // GET  /api/library/folder?path=[&deep=1&q=&out=1 | &dirs=1] → one folder of a source: subfolders and videos (deep: everything below it)
  // POST /api/library { addDir, watch? | removeDir | addFiles: [paths] | addFolder | remove: [ids] | watch | unwatch, drop? | rescan | sync
  //                     | setAuthor: { ids, name } | setFolderAuthor: { path, name } }
  // GET  /api/library/videos/<id>.mp4, /api/library/covers/<id>.jpg → the media, by id (never by path)
  // Nothing is ever deleted from disk; "remove" only takes a video out of the library.
  if (pathname.startsWith('/api/library')) {
    const sendJson = (code, obj) => { const b = JSON.stringify(obj); sendBody(req, res, code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, b); };
    const q = url.parse(req.url, true).query;
    const m = /^\/api\/library\/(videos|covers)\/(l[0-9a-f]{12})\.(mp4|jpg)$/.exec(pathname);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      if (m[1] === 'videos') {
        const file = library.fileFor(m[2]);
        if (!file) { res.writeHead(404); res.end('Not found'); return; }
        serveFile(req, res, file, { cacheable: true, mime: /\.(f4v|m4v)$/i.test(file) ? 'video/mp4' : undefined });
      } else {
        library.coverFor(m[2]).then(file => {
          if (!file) { res.writeHead(404); res.end('Not found'); return; }
          serveFile(req, res, file, { cacheable: true });
        });
      }
      return;
    }
    // The Telegram downloader's pins, kept in the Library (tg_pins.js). GET = what the last sync did; POST = sync now.
    if (pathname === '/api/library/tg-sync') {
      if (req.method === 'GET') return sendJson(200, tgPins.status());
      if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
      const origin = req.headers['origin'];
      let sameOrigin = true;
      if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
      if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
      tgPins.syncNow().then(() => sendJson(200, tgPins.status())).catch(() => sendJson(500, { error: 'UNKNOWN' }));
      return;
    }
    if (pathname === '/api/library' && req.method === 'GET') {
      library.overview(String(q.rev || '')).then(r => sendJson(200, r)).catch(() => sendJson(500, { error: 'UNKNOWN' }));
      return;
    }
    if (pathname === '/api/library/browse' && req.method === 'GET') {
      const r = library.browse(String(q.path || ''));
      if (!r) return sendJson(404, { error: 'That folder cannot be read' });
      sendJson(200, Object.assign({ mounts: library.mounts(), sources: library.sourceDirs() }, r));
      return;
    }
    if (pathname === '/api/library/find' && req.method === 'GET') return sendJson(200, { dirs: library.findDirs(q.q) });      // folders by name (Go to…)
    if (pathname === '/api/library/scan' && req.method === 'GET') return sendJson(200, library.scanState(q.path));      // is a source folder still being counted
    if (pathname === '/api/library/folder' && req.method === 'GET') {
      library.folder(String(q.path || ''), { deep: q.deep === '1', q: q.q, out: q.out === '1', dirsOnly: q.dirs === '1' })
        .then(r => sendJson(r.error ? 404 : 200, r)).catch(() => sendJson(500, { error: 'UNKNOWN' }));
      return;
    }
    if (pathname === '/api/library' && req.method === 'POST') {
      const origin = req.headers['origin'];
      let sameOrigin = true;
      if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
      if (!sameOrigin) return sendJson(403, { error: 'cross-origin request refused' });
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON required' });
      let size = 0, chunks = [], tooBig = false;
      req.on('data', c => { size += c.length; if (size > 4e6) tooBig = true; else chunks.push(c); });
      req.on('end', () => {
        if (tooBig) return sendJson(413, { error: 'body too large' });
        let d;
        try { d = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { return sendJson(400, { error: 'Invalid JSON' }); }
        if (!d || typeof d !== 'object' || Array.isArray(d)) return sendJson(400, { error: 'Invalid JSON' });
        const strs = a => Array.isArray(a) && a.every(x => typeof x === 'string');
        try {
          if (d.addDir !== undefined) {
            if (typeof d.addDir !== 'string' || path.resolve(d.addDir) === library.ROOT || !library.addDir(d.addDir)) return sendJson(400, { error: 'That folder cannot be used' });
            if (d.watch === true && library.watch(d.addDir)) library.syncFolders().catch(() => {});
            return sendJson(200, { ok: true, dirs: library.sourceDirs() });
          }
          if (d.removeDir !== undefined) {
            if (typeof d.removeDir !== 'string') return sendJson(400, { error: 'Invalid request' });
            library.removeDir(d.removeDir);
            return sendJson(200, { ok: true, dirs: library.sourceDirs() });
          }
          if (d.addFiles !== undefined) {
            if (!strs(d.addFiles)) return sendJson(400, { error: 'addFiles must be a list of paths' });
            return sendJson(200, { ok: true, added: library.addFiles(d.addFiles) });
          }
          if (d.addFolder !== undefined) {
            if (typeof d.addFolder !== 'string') return sendJson(400, { error: 'Invalid request' });
            library.addFolder(d.addFolder).then(n => (n === null ? sendJson(400, { error: 'That folder cannot be used' }) : sendJson(200, { ok: true, added: n })))
              .catch(() => sendJson(500, { error: 'That folder could not be read' }));
            return;
          }
          if (d.watch !== undefined) {
            if (typeof d.watch !== 'string' || !library.watch(d.watch)) return sendJson(400, { error: 'That folder cannot be used' });
            library.syncFolders().catch(() => {});
            return sendJson(200, { ok: true });
          }
          if (d.unwatch !== undefined) {
            if (typeof d.unwatch !== 'string') return sendJson(400, { error: 'Invalid request' });
            return sendJson(200, { ok: true, videos: library.unwatch(d.unwatch, d.drop === true) });
          }
          if (d.rescan !== undefined) {
            if (typeof d.rescan !== 'string' || !library.rescan(d.rescan)) return sendJson(400, { error: 'That folder cannot be used' });
            return sendJson(200, { ok: true });
          }
          if (d.sync === true) {
            library.syncFolders().then(r => sendJson(200, { ok: true, added: r.added, removed: r.removed })).catch(() => sendJson(500, { error: 'could not sync' }));
            return;
          }
          if (d.setAuthor !== undefined) {
            const a = d.setAuthor;
            const n = a && strs(a.ids) && typeof a.name === 'string' ? library.setAuthor(a.ids, a.name) : null;
            return n === null ? sendJson(400, { error: 'That username cannot be used' }) : sendJson(200, { ok: true, videos: n });
          }
          if (d.setFolderAuthor !== undefined) {
            const a = d.setFolderAuthor;
            const n = a && typeof a.path === 'string' && typeof a.name === 'string' ? library.setFolderAuthor(a.path, a.name) : null;
            return n === null ? sendJson(400, { error: 'That username cannot be used' }) : sendJson(200, { ok: true });
          }
          if (d.remove !== undefined) {
            if (!strs(d.remove)) return sendJson(400, { error: 'remove must be a list of ids' });
            return sendJson(200, { ok: true, removed: library.removeItems(d.remove) });
          }
        } catch (e) { return sendJson(500, { error: e && e.code === 'UNREADABLE' ? 'The library file on the server is damaged, so it was left alone.' : 'The server could not save that.' }); }
        sendJson(400, { error: 'Invalid request' });
      });
      return;
    }
    res.writeHead(404); res.end('Not found'); return;
  }

  // ── Tags as Jellyfin libraries (jellyfin.js) ──────────────────────────────
  // GET  /api/jellyfin → { ready, url, hasKey, places: [{ linkDir, seenAs }], tags: { <tag id>: { library, last } } }   (never the key itself)
  // POST /api/jellyfin { config: { url, key, places } } | { test: true } | { make: <tag id> } | { remove: <tag id> }
  if (pathname === '/api/jellyfin') {
    const sendJson = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
    const oops = e => sendJson(e && e.code ? 400 : 500, { error: (e && e.code) || 'UNKNOWN', place: e && e.place });
    if (req.method === 'GET') { try { return sendJson(200, jellyfin.status()); } catch (e) { return oops(e); } }
    if (req.method !== 'POST') { res.writeHead(405); res.end('Method not allowed'); return; }
    const origin = req.headers['origin'];
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers['host']; } catch (_) { sameOrigin = false; } }
    if (!sameOrigin) return sendJson(403, { error: 'CROSS_ORIGIN' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(415, { error: 'JSON_REQUIRED' });
    let chunks = [], size = 0;
    req.on('data', c => { size += c.length; if (size < 20000) chunks.push(c); });
    req.on('end', () => {
      let d;
      try { if (size >= 20000) throw 0; d = JSON.parse(Buffer.concat(chunks).toString()) || {}; } catch (_) { return sendJson(400, { error: 'BAD_REQUEST' }); }
      Promise.resolve().then(() => {
        if (d.config && typeof d.config === 'object') { jellyfin.configure(d.config); return {}; }
        if (d.test === true) return jellyfin.test();
        if (typeof d.make === 'string') return jellyfin.makeLibrary(d.make);
        if (typeof d.remove === 'string') return jellyfin.removeLibrary(d.remove);
        throw Object.assign(new Error('bad'), { code: 'BAD_REQUEST' });
      }).then(r => sendJson(200, Object.assign({ ok: true }, r, { status: jellyfin.status() })), oops);
    });
    return;
  }

  // ── Settings API ───────────────────────────────────────────────────────────
  if (pathname === '/api/settings') {
    if (req.method === 'GET') {
      const body = JSON.stringify({ settings: dbStars.loadSettings() });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.method === 'PUT') {
      let chunks = [], size = 0;
      req.on('data', c => { size += c.length; if (size < 20000) chunks.push(c); });
      req.on('end', () => {
        try {
          if (size >= 20000) throw new Error('too large');
          const data = JSON.parse(Buffer.concat(chunks).toString());
          const saved = dbStars.saveSettings(data.settings);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, settings: saved }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid settings' }));
        }
      });
      return;
    }
    res.writeHead(405); res.end('Method not allowed'); return;
  }

  if (pathname === '/' || pathname === '/index.html' || pathname === '/shell') {
    sendStatic(req, res, SHELL_FILE, 'text/html; charset=utf-8');
    return;
  }

  if (pathname === '/cast') {
    sendStatic(req, res, CAST_RCV_FILE, 'text/html; charset=utf-8');
    return;
  }

  if (pathname === '/starplayer.js') {
    sendStatic(req, res, SCRIPT_FILE, 'application/javascript');
    return;
  }

  const filePath = path.join(ARCHIVE_DIR, pathname);

  // Basic path traversal guard
  if (!filePath.startsWith(path.resolve(ARCHIVE_DIR))) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  // jellyfin.json holds an API key (case does not matter on some disks)
  if (/^jellyfin\.json/i.test(path.basename(filePath))) { res.writeHead(404); res.end('Not found'); return; }

  serveFile(req, res, filePath);
}).listen(PORT, () => { console.log(`[starplayer] listening on http://localhost:${PORT}`); tgPins.start(); jellyfin.start(); library.start(() => (dbStars.loadSettings().libScanMin || 10) * 60 * 1000); });
