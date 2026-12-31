'use strict';
// Tags as Jellyfin libraries. A tag you pick gets a folder of its own under the link folder (a folder kashibox can write to
// and Jellyfin can read), filled with links to the tag's videos, and Jellyfin gets a library with the tag's name on that
// folder. The folder then follows the tag: videos tagged later are linked, untagged or hidden ones are unlinked.
// Nothing is copied and no video is ever deleted: a link is only taken away while the file still has another name.
// The API key stays on the server: no route returns it, and jellyfin.json is not served. Tag, file and folder names are
// never logged.
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const library  = require('./library');
const dbStars  = require('./db_stars');
const tvAuthor = require('./tv_author');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR || '/archive';
const APPDATA     = path.join(ARCHIVE_DIR, 'data', '.appdata');
const FILE        = path.join(APPDATA, 'jellyfin.json');
const STARS_FILE  = path.join(APPDATA, 'stars.json');
const TICK_MS     = 60 * 1000;             // how often to look whether a tag changed
const FULL_MS     = 6 * 3600 * 1000;       // and how often to check every link even if none did
const LINK_RE     = /\[(\d{1,32}|l[0-9a-f]{12})\]\.[a-z0-9]{2,5}$/i;      // the names this module gives its links

const fail = code => Object.assign(new Error(code), { code });
const plain = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

// ── The settings file: { url, key, linkDir, seenAs, tags: { <tag id>: { library, folder, last } } } ──
function load() {
  let raw;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { url: '', key: '', linkDir: '', seenAs: '', tags: {} }; throw fail('UNREADABLE'); }
  let d;
  try { d = plain(JSON.parse(raw)); } catch (_) { throw fail('UNREADABLE'); }        // never written over
  const s = k => (typeof d[k] === 'string' ? d[k] : '');
  return { url: s('url'), key: s('key'), linkDir: s('linkDir'), seenAs: s('seenAs'), tags: plain(d.tags) };
}
function save(d) {
  fs.mkdirSync(APPDATA, { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
const ready = c => !!(c.url && c.key && c.linkDir && c.seenAs);

// What the page may know: everything but the key
function status() {
  const c = load();
  const tags = {};
  for (const [id, t] of Object.entries(c.tags)) tags[id] = { library: t.library, last: t.last || null };
  return { ready: ready(c), url: c.url, hasKey: !!c.key, linkDir: c.linkDir, seenAs: c.seenAs, tags };
}

function configure(p) {
  const c = load();
  const abs = v => typeof v === 'string' && v.length < 500 && v.startsWith('/') && !v.includes('\0') && path.posix.normalize(v).replace(/(.)\/$/, '$1');
  if (p.url !== undefined) {
    let u;
    try { u = new URL(String(p.url).trim()); } catch (_) { throw fail('BAD_URL'); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw fail('BAD_URL');
    const url = (u.origin + u.pathname).replace(/\/+$/, '');
    if (url !== c.url) { c.key = ''; c.url = url; }            // a key is only ever sent to the address it was typed in for
  }
  if (typeof p.key === 'string' && p.key.trim()) {
    if (!/^[\w-]{8,200}$/.test(p.key.trim())) throw fail('BAD_KEY');
    c.key = p.key.trim();
  }
  for (const k of ['linkDir', 'seenAs']) {
    if (p[k] === undefined) continue;
    const v = abs(p[k]);
    if (!v || v === '/') throw fail('BAD_PATH');
    if (v !== c[k] && Object.keys(c.tags).length) throw fail('IN_USE');      // the libraries point at the old place
    c[k] = v;
  }
  save(c);
}

// ── Jellyfin's API ──
async function api(c, method, route, query, body) {
  const u = new URL(c.url + route);
  Object.entries(query || {}).forEach(([k, v]) => u.searchParams.set(k, v));
  let r;
  try {
    r = await fetch(u, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: Object.assign({ Authorization: `MediaBrowser Token="${c.key}"` }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (_) { throw fail('NO_ANSWER'); }
  if (r.status === 401 || r.status === 403) throw fail('KEY_REFUSED');
  if (r.status === 503) throw fail('STARTING');
  return r;
}
async function call(c, method, route, query, body) {
  const r = await api(c, method, route, query, body);
  if (!r.ok) throw fail('JELLYFIN_' + r.status);
  const text = await r.text();
  try { return text ? JSON.parse(text) : null; } catch (_) { throw fail('NOT_JELLYFIN'); }
}
const sees = async (c, p, isFile) => (await api(c, 'POST', '/Environment/ValidatePath', null, { Path: p, IsFile: !!isFile, ValidateWritable: false })).ok;

// Does the key work, and are the two folders really the same one? A new folder made here must be visible there.
async function test() {
  const c = load();
  if (!ready(c)) throw fail('NOT_SET_UP');
  const info = await call(c, 'GET', '/System/Info');
  if (!info || !info.Version) throw fail('NOT_JELLYFIN');
  const name = '.check-' + crypto.randomBytes(6).toString('hex'), dir = path.join(c.linkDir, name);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { throw fail('CANNOT_WRITE'); }
  try { if (!(await sees(c, c.seenAs + '/' + name, false))) throw fail('NOT_THE_SAME_FOLDER'); } finally { try { fs.rmdirSync(dir); } catch (_) {} }
  await apart(c);
  return { version: String(info.Version).slice(0, 20) };
}

// The link folder must not sit inside a library Jellyfin already has: every linked video would show up there a second time
async function apart(c) {
  if (await findLibrary(c, v => (v.Locations || []).some(l => within(c.seenAs, String(l).replace(/(.)\/+$/, '$1'))))) throw fail('INSIDE_LIBRARY');
}

// ── Links ──
// The same folder can be mounted more than once, and the system refuses a hard link from one mount to another even when both
// are the same disk. So find the name a file has inside the link folder's own mount.
function mountTable() {
  let text = '';
  try { text = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch (_) { return []; }
  const un = s => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  return text.split('\n').map(l => l.split(' ')).filter(f => f.length > 5).map(f => ({ dev: f[2], root: un(f[3]), at: un(f[4]) }));
}
const within = (p, base) => base === '/' || p === base || p.startsWith(base + '/');
const mountOf = (table, p) => table.reduce((best, m) => (within(p, m.at) && (!best || m.at.length >= best.at.length) ? m : best), null);
function nameInMount(table, file, dir) {
  const a = mountOf(table, file), b = mountOf(table, dir);
  if (!a || !b || a === b) return file;
  if (a.dev !== b.dev) return null;
  const onDisk = path.posix.join(a.root, path.posix.relative(a.at, file));
  return within(onDisk, b.root) ? path.posix.join(b.at, path.posix.relative(b.root, onDisk)) : null;
}

const safeName = s => String(s || '').replace(/[\0-\x1f\x7f/\\:*?"<>|[\]]+/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+/, '').trim();
function linkName(id, who, title, ext) {
  let s = [who, title].map(safeName).filter(Boolean).join(' - ');
  while (Buffer.byteLength(s) > 160) s = [...s].slice(0, -1).join('');
  return (s ? s.trim() + ' ' : '') + `[${id}]${ext}`;
}

const lstat = p => fs.promises.lstat(p).catch(e => { if (e.code === 'ENOENT') return null; throw e; });

// Make `dir` hold one link for each wanted video, and nothing else of ours
async function fillFolder(c, dir, ids, table) {
  const out = { videos: ids.length, linked: 0, added: 0, removed: 0, missing: 0, unreachable: 0, kept: 0 };
  await fs.promises.mkdir(dir, { recursive: true });
  const have = new Map();                         // id -> [names]
  for (const n of await fs.promises.readdir(dir)) { const m = LINK_RE.exec(n); if (m) (have.get(m[1]) || have.set(m[1], []).get(m[1])).push(n); }
  const authors = library.authorsOf(ids), archive = tvAuthor.locate(ARCHIVE_DIR);
  const seenThere = new Map();                    // mount -> can Jellyfin read files at the same path as we do?

  // takes a name away, unless that would delete the last copy of a video
  const drop = async (name, spare) => {
    const p = path.join(dir, name), st = await lstat(p);
    if (!st) return true;
    if (!st.isSymbolicLink() && !(st.isFile() && st.nlink > 1) && !spare) { out.kept++; return false; }
    await fs.promises.unlink(p); return true;
  };

  for (const id of ids) {
    const names = have.get(id) || [];
    have.delete(id);
    let file = null, who = '', title = '';
    if (id[0] === 'l') { file = library.fileFor(id); who = authors.get(id) || ''; title = file ? path.basename(file, path.extname(file)) : ''; }
    else { const a = archive(id); if (a) { file = a.file; who = a.name; } }
    const src = file && await fs.promises.stat(file).catch(() => null);
    if (!src || !src.isFile()) { out.missing++; if (names.length) out.linked++; continue; }       // gone or not mounted: leave what is there
    const name = linkName(id, who, title, path.extname(file).toLowerCase()), dest = path.join(dir, name);

    const near = nameInMount(table, file, dir), nearSt = near && await fs.promises.stat(near).catch(() => null);
    const hard = nearSt && nearSt.ino === src.ino && nearSt.dev === src.dev;
    const cur = await lstat(dest);
    const good = cur && (cur.isSymbolicLink() ? !hard && (await fs.promises.readlink(dest)) === file : cur.ino === src.ino && cur.dev === src.dev);
    if (!good) {
      const tmp = path.join(dir, '.new-' + id);
      await fs.promises.unlink(tmp).catch(() => {});
      let made = false;
      if (hard) made = await fs.promises.link(near, tmp).then(() => true, e => { if (['EXDEV', 'EPERM', 'EMLINK'].includes(e.code)) return false; throw e; });
      if (!made) {
        const m = mountOf(table, file), key = m ? m.at : '';
        if (!seenThere.has(key)) seenThere.set(key, await sees(c, file, true));
        if (seenThere.get(key)) { await fs.promises.symlink(file, tmp); made = true; }
      }
      if (!made) { out.unreachable++; continue; }
      await fs.promises.rename(tmp, dest);         // an older copy of the same video is replaced by the current one
      out.added++;
    }
    out.linked++;
    for (const old of names) if (old !== name && await drop(old, true)) out.removed++;      // the same video under its old name
  }
  for (const names of have.values()) for (const n of names) if (await drop(n)) out.removed++;
  return out;
}

// ── Tags ──
let queue = Promise.resolve();
const oneByOne = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };

function readTags() {
  let d;
  try { d = JSON.parse(fs.readFileSync(STARS_FILE, 'utf8')); } catch (_) { throw fail('NO_TAGS'); }
  return Array.isArray(d.groups) ? d.groups : [];
}
function wantedIds(g) {
  const hidden = dbStars.hiddenIds();
  return [...new Set((g.videoIds || []).map(String))].filter(id => /^(\d{1,32}|l[0-9a-f]{12})$/.test(id) && !hidden.has(id));
}
const stampOf = ids => crypto.createHash('sha1').update(ids.slice().sort().join()).digest('hex');
const checked = new Map();     // tag id -> { stamp, at }

const pathThere = (c, t) => c.seenAs.replace(/\/$/, '') + '/' + t.folder;
const findLibrary = async (c, test) => ((await call(c, 'GET', '/Library/VirtualFolders')) || []).find(test);
const holds = p => v => (v.Locations || []).some(l => String(l).replace(/\/+$/, '') === p);

async function syncTag(c, id, g, force) {
  const t = c.tags[id], ids = wantedIds(g), stamp = stampOf(ids), was = checked.get(id);
  if (!force && was && was.stamp === stamp && Date.now() - was.at < FULL_MS) return null;
  let r;
  try {
    r = await fillFolder(c, path.join(c.linkDir, t.folder), ids, mountTable());
    if (r.added || r.removed) await call(c, 'POST', '/Library/Media/Updated', null, { Updates: [{ Path: pathThere(c, t), UpdateType: 'Modified' }] });
    checked.set(id, { stamp, at: Date.now() });
    r.ok = true;
  } catch (e) { r = { ok: false, error: e.code || 'UNKNOWN' }; }
  r.at = Date.now();
  const now = load();
  if (now.tags[id]) { now.tags[id].last = r; save(now); }
  return r;
}

// Make the library of a tag (or bring it up to date when it is there already)
const makeLibrary = id => oneByOne(async () => {
  const c = load();
  if (!ready(c)) throw fail('NOT_SET_UP');
  const g = readTags().find(x => x && x.id === id);
  if (!g) throw fail('NO_SUCH_TAG');
  const had = c.tags[id];
  const t = had || { library: safeName(g.name).slice(0, 80).replace(/[. ]+$/, '') || 'kashibox', folder: 'tag-' + crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 12) };
  const there = pathThere(c, t);
  await apart(c);
  const mine = await findLibrary(c, holds(there));
  if (!mine && await findLibrary(c, v => String(v.Name).toLowerCase() === t.library.toLowerCase())) throw fail('NAME_TAKEN');
  if (mine) t.library = mine.Name;                 // it may have been renamed in Jellyfin
  const ids = wantedIds(g);
  if (!ids.length && !had) throw fail('EMPTY_TAG');
  fs.mkdirSync(path.join(c.linkDir, t.folder), { recursive: true });
  if (!(await sees(c, there, false))) { if (!had) { try { fs.rmdirSync(path.join(c.linkDir, t.folder)); } catch (_) {} } throw fail('NOT_THE_SAME_FOLDER'); }
  c.tags[id] = t; save(c);
  const r = await syncTag(c, id, g, true);
  if (!r.ok) throw fail(r.error);
  if (!mine && !r.linked) {                        // nothing to show: no empty library
    try { fs.rmdirSync(path.join(c.linkDir, t.folder)); } catch (_) {}
    const now = load(); delete now.tags[id]; save(now); checked.delete(id);
    throw fail(r.unreachable ? 'OTHER_DISK' : 'NO_FILES');
  }
  if (!mine) {
    await call(c, 'POST', '/Library/VirtualFolders', { name: t.library, collectionType: 'homevideos', refreshLibrary: 'true' }, {
      LibraryOptions: { Enabled: true, EnablePhotos: false, EnableRealtimeMonitor: true, EnableInternetProviders: false, EnableEmbeddedTitles: false, SaveLocalMetadata: false, PathInfos: [{ Path: there }] },
    });
  }
  return Object.assign({ library: t.library, created: !mine }, r);
});

// Take the library away again: the library in Jellyfin (only the one on our folder) and the links
const removeLibrary = id => oneByOne(async () => {
  const c = load(), t = c.tags[id];
  if (!t) throw fail('NO_SUCH_TAG');
  if (!ready(c)) throw fail('NOT_SET_UP');
  const mine = await findLibrary(c, holds(pathThere(c, t)));
  if (mine) {
    if (mine.Locations.length > 1) throw fail('SHARED_LIBRARY');         // more folders were added to it in Jellyfin
    await call(c, 'DELETE', '/Library/VirtualFolders', { name: mine.Name, refreshLibrary: 'true' });
  }
  const dir = path.join(c.linkDir, t.folder);
  const r = fs.existsSync(dir) ? await fillFolder(c, dir, [], mountTable()) : { removed: 0, kept: 0 };
  try { fs.rmdirSync(dir); } catch (_) {}          // stays when something else is in it
  delete c.tags[id]; save(c); checked.delete(id);
  return { library: t.library, removed: r.removed, kept: r.kept };
});

// Every library follows its tag. A tag that was deleted leaves its library as it is until you remove it.
const syncAll = force => oneByOne(async () => {
  const c = load();
  if (!ready(c) || !Object.keys(c.tags).length) return;
  const groups = readTags();
  for (const id of Object.keys(c.tags)) { const g = groups.find(x => x && x.id === id); if (g) await syncTag(c, id, g, force); }
});

function start() { setInterval(() => syncAll().catch(() => {}), TICK_MS).unref(); }

module.exports = { status, configure, test, makeLibrary, removeLibrary, syncAll, start, linkName, nameInMount };
