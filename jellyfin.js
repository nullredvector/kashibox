'use strict';
// Tags as Jellyfin libraries. A tag you pick gets a folder of its own under a links folder (a folder kashibox can write to
// and Jellyfin can read; one per disk location, since a hard link cannot cross mounts), filled with links to the tag's videos, and Jellyfin gets a library with the tag's name on that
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

// ── The settings file: { url, key, linkDir, seenAs, more: [{ linkDir, seenAs }], tags: { <tag id>: { library, folder, last } } } ──
// linkDir/seenAs are the first links folder (as we see it / as Jellyfin sees it), more holds the others.
function load() {
  let raw;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { url: '', key: '', linkDir: '', seenAs: '', more: [], tags: {} }; throw fail('UNREADABLE'); }
  let d;
  try { d = plain(JSON.parse(raw)); } catch (_) { throw fail('UNREADABLE'); }        // never written over
  const s = k => (typeof d[k] === 'string' ? d[k] : '');
  return { url: s('url'), key: s('key'), linkDir: s('linkDir'), seenAs: s('seenAs'), tags: plain(d.tags),
    more: (Array.isArray(d.more) ? d.more : []).filter(m => m && typeof m.linkDir === 'string' && typeof m.seenAs === 'string') };
}
function save(d) {
  fs.mkdirSync(APPDATA, { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
const placesOf = c => [{ linkDir: c.linkDir, seenAs: c.seenAs }, ...c.more].map(({ linkDir, seenAs }) => ({ linkDir, seenAs }));
const ready = c => !!(c.url && c.key && c.linkDir && c.seenAs);

// What the page may know: everything but the key
function status() {
  const c = load();
  const tags = {};
  for (const [id, t] of Object.entries(c.tags)) tags[id] = { library: t.library, last: t.last || null };
  return { ready: ready(c), url: c.url, hasKey: !!c.key, places: placesOf(c).filter(p => p.linkDir), tags };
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
  if (p.places !== undefined) {
    if (!Array.isArray(p.places) || !p.places.length || p.places.length > 8) throw fail('BAD_PATH');
    const next = p.places.map(x => ({ linkDir: abs(x && x.linkDir), seenAs: abs(x && x.seenAs) }));
    if (next.some(x => !x.linkDir || !x.seenAs || x.linkDir === '/' || x.seenAs === '/')) throw fail('BAD_PATH');
    const clash = (a, b) => within(a, b) || within(b, a);
    if (next.some((x, n) => next.some((y, m) => m < n && (clash(x.linkDir, y.linkDir) || clash(x.seenAs, y.seenAs))))) throw fail('SAME_FOLDER');
    // libraries point at the folders in use: more can be added, but those must stay
    if (Object.keys(c.tags).length && !placesOf(c).every(o => next.some(x => x.linkDir === o.linkDir && x.seenAs === o.seenAs))) throw fail('IN_USE');
    c.linkDir = next[0].linkDir; c.seenAs = next[0].seenAs; c.more = next.slice(1);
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
  for (const [n, p] of placesOf(c).entries()) {
    const at = e => Object.assign(e, { place: n + 1 });
    const name = '.check-' + crypto.randomBytes(6).toString('hex'), dir = path.join(p.linkDir, name);
    try { mark(p); fs.mkdirSync(dir); } catch (_) { throw at(fail('CANNOT_WRITE')); }
    try { if (!(await sees(c, p.seenAs + '/' + name, false))) throw at(fail('NOT_THE_SAME_FOLDER')); } finally { try { fs.rmdirSync(dir); } catch (_) {} }
  }
  await apart(c);
  return { version: String(info.Version).slice(0, 20) };
}

// The Library does not list what is in a folder with this file: the links are videos it already has
function mark(p) {
  fs.mkdirSync(p.linkDir, { recursive: true });
  const f = path.join(p.linkDir, library.LINKS_MARK);
  if (!fs.existsSync(f)) fs.writeFileSync(f, '');
}

// A links folder must not sit inside a library Jellyfin already has: every linked video would show up there a second time
async function apart(c) {
  const libs = (await call(c, 'GET', '/Library/VirtualFolders')) || [];
  placesOf(c).forEach((p, n) => { if (libs.some(v => (v.Locations || []).some(l => within(p.seenAs, String(l).replace(/(.)\/+$/, '$1'))))) throw Object.assign(fail('INSIDE_LIBRARY'), { place: n + 1 }); });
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

// Make the tag's folders hold one link for each wanted video, and nothing else of ours. A video is linked in the first links
// folder that is on the same mount; without one, a symlink in the first folder does if Jellyfin sees the file at our path.
async function fillFolders(c, folder, ids, table) {
  const out = { videos: ids.length, linked: 0, added: 0, removed: 0, missing: 0, unreachable: 0, kept: 0 };
  const spots = placesOf(c).map(p => ({ dir: path.join(p.linkDir, folder), changed: false, have: new Map(), count: 0 }));
  for (const s of spots) {
    let names = [];
    try { names = await fs.promises.readdir(s.dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const n of names) { const m = LINK_RE.exec(n); if (m) (s.have.get(m[1]) || s.have.set(m[1], []).get(m[1])).push(n); }
  }
  const authors = library.authorsOf(ids), archive = tvAuthor.locate(ARCHIVE_DIR);
  const seenThere = new Map();                    // mount -> can Jellyfin read files at the same path as we do?

  // takes a name away, unless that would delete the last copy of a video
  const drop = async (s, name, spare) => {
    const p = path.join(s.dir, name), st = await lstat(p);
    if (!st) return;
    if (!st.isSymbolicLink() && !(st.isFile() && st.nlink > 1) && !spare) { out.kept++; s.count++; return; }
    await fs.promises.unlink(p); s.changed = true; out.removed++;
  };

  for (const id of ids) {
    const olds = spots.flatMap(s => (s.have.get(id) || []).map(name => ({ s, name })));
    spots.forEach(s => s.have.delete(id));
    let file = null, who = '', title = '';
    if (id[0] === 'l') { file = library.fileFor(id); who = authors.get(id) || ''; title = file ? path.basename(file, path.extname(file)) : ''; }
    else { const a = archive(id); if (a) { file = a.file; who = a.name; } }
    const src = file && await fs.promises.stat(file).catch(() => null);
    if (!src || !src.isFile()) { out.missing++; if (olds.length) out.linked++; olds.forEach(o => { o.s.count++; }); continue; }       // gone or not mounted: leave what is there
    const name = linkName(id, who, title, path.extname(file).toLowerCase());

    let to = null, near = null;
    for (const s of spots) {
      const n = nameInMount(table, file, s.dir), st = n && await fs.promises.stat(n).catch(() => null);
      if (st && st.ino === src.ino && st.dev === src.dev) { to = s; near = n; break; }
    }
    const isGood = async s => {
      const cur = await lstat(path.join(s.dir, name));
      return !!cur && (cur.isSymbolicLink() ? !near && (await fs.promises.readlink(path.join(s.dir, name))) === file : cur.ino === src.ino && cur.dev === src.dev);
    };
    if (!to || !(await isGood(to))) {
      let made = false;
      if (to) {
        const tmp = path.join(to.dir, '.new-' + id);
        await fs.promises.mkdir(to.dir, { recursive: true });
        await fs.promises.unlink(tmp).catch(() => {});
        made = await fs.promises.link(near, tmp).then(() => true, e => { if (['EXDEV', 'EPERM', 'EMLINK'].includes(e.code)) return false; throw e; });
        if (made) await fs.promises.rename(tmp, path.join(to.dir, name));         // an older copy of the same video is replaced by the current one
      }
      if (!made) {
        to = spots[0]; near = null;
        const m = mountOf(table, file), key = m ? m.at : '';
        if (!seenThere.has(key)) seenThere.set(key, await sees(c, file, true));
        if (!seenThere.get(key)) { out.unreachable++; olds.forEach(o => { o.s.count++; }); continue; }
        if (await isGood(to)) made = null;
        else {
          const tmp = path.join(to.dir, '.new-' + id);
          await fs.promises.mkdir(to.dir, { recursive: true });
          await fs.promises.unlink(tmp).catch(() => {});
          await fs.promises.symlink(file, tmp); await fs.promises.rename(tmp, path.join(to.dir, name)); made = true;
        }
      }
      if (made) { out.added++; to.changed = true; }
    }
    out.linked++; to.count++;
    for (const o of olds) if (o.s !== to || o.name !== name) await drop(o.s, o.name, true);      // the same video under an old name or in another folder
  }
  for (const s of spots) for (const names of s.have.values()) for (const n of names) await drop(s, n);
  return { out, spots };
}

// Jellyfin's own scan can miss a library that changed while another scan was running. So look again a little later, and
// have it scan that one library when videos are missing (a few tries at most, spaced out).
const SETTLE_MS = Number(process.env.JELLYFIN_SETTLE_MS) || 20000;
const settling = new Map();                       // tag id -> timer
function settle(id, want, tries = 4) {
  clearTimeout(settling.get(id));
  const t = setTimeout(async () => {
    settling.delete(id);
    try {
      const c = load(), tag = c.tags[id];
      if (!tag || !ready(c)) return;
      const mine = await findLibrary(c, holds(pathsThere(c, tag)));
      if (!mine || !mine.ItemId) return;
      const q = await call(c, 'GET', '/Items', { parentId: mine.ItemId, recursive: 'true', includeItemTypes: 'Video,Movie', limit: '0' });
      if (!q || !(q.TotalRecordCount < want)) return;
      await call(c, 'POST', `/Items/${encodeURIComponent(mine.ItemId)}/Refresh`, { metadataRefreshMode: 'Default', imageRefreshMode: 'Default' });
    } catch (_) {}
    if (tries > 1 && !settling.has(id)) settle(id, want, tries - 1);
  }, SETTLE_MS);
  t.unref();
  settling.set(id, t);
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

const pathsThere = (c, t) => placesOf(c).map(p => p.seenAs + '/' + t.folder);
const findLibrary = async (c, test) => ((await call(c, 'GET', '/Library/VirtualFolders')) || []).find(test);
const locations = v => (v.Locations || []).map(l => String(l).replace(/(.)\/+$/, '$1'));
const holds = paths => v => locations(v).some(l => paths.includes(l));

async function syncTag(c, id, g, force) {
  const t = c.tags[id], ids = wantedIds(g), stamp = stampOf(ids), was = checked.get(id);
  if (!force && was && was.stamp === stamp && Date.now() - was.at < FULL_MS) return null;
  let r;
  try {
    const done = await fillFolders(c, t.folder, ids, mountTable()), there = pathsThere(c, t);
    r = done.out;
    const changed = there.filter((_, n) => done.spots[n].changed), used = there.filter((_, n) => done.spots[n].count);
    if (changed.length) {
      // the first video from another disk: the library gets that folder too
      const mine = await findLibrary(c, holds(there));
      if (mine) for (const p of used) if (!locations(mine).includes(p)) await call(c, 'POST', '/Library/VirtualFolders/Paths', { refreshLibrary: 'true' }, { Name: mine.Name, PathInfo: { Path: p } });
      await call(c, 'POST', '/Library/Media/Updated', null, { Updates: changed.map(p => ({ Path: p, UpdateType: 'Modified' })) });
      if (mine) settle(id, r.linked);
    }
    Object.defineProperty(r, 'used', { value: used, enumerable: false });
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
  const there = pathsThere(c, t);
  await apart(c);
  const mine = await findLibrary(c, holds(there));
  if (!mine && await findLibrary(c, v => String(v.Name).toLowerCase() === t.library.toLowerCase())) throw fail('NAME_TAKEN');
  if (mine) t.library = mine.Name;                 // it may have been renamed in Jellyfin
  const ids = wantedIds(g);
  if (!ids.length && !had) throw fail('EMPTY_TAG');
  placesOf(c).forEach(mark);
  c.tags[id] = t; save(c);
  const r = await syncTag(c, id, g, true);
  if (!r.ok) throw fail(r.error);
  if (!mine && !r.linked) {                        // nothing to show: no empty library
    const now = load(); delete now.tags[id]; save(now); checked.delete(id);
    throw fail(r.unreachable ? 'OTHER_DISK' : 'NO_FILES');
  }
  for (const p of r.used) if (!mine && !(await sees(c, p, false))) throw fail('NOT_THE_SAME_FOLDER');
  if (!mine) {
    await call(c, 'POST', '/Library/VirtualFolders', { name: t.library, collectionType: 'homevideos', refreshLibrary: 'true' }, {
      LibraryOptions: { Enabled: true, EnablePhotos: false, EnableRealtimeMonitor: true, EnableInternetProviders: false, EnableEmbeddedTitles: false, SaveLocalMetadata: false, PathInfos: r.used.map(p => ({ Path: p })) },
    });
  }
  settle(id, r.linked);
  return Object.assign({ library: t.library, created: !mine }, r);
});

// Take the library away again: the library in Jellyfin (only the one on our folder) and the links
const removeLibrary = id => oneByOne(async () => {
  const c = load(), t = c.tags[id];
  if (!t) throw fail('NO_SUCH_TAG');
  if (!ready(c)) throw fail('NOT_SET_UP');
  const there = pathsThere(c, t), mine = await findLibrary(c, holds(there));
  if (mine) {
    if (!locations(mine).every(l => there.includes(l))) throw fail('SHARED_LIBRARY');         // more folders were added to it in Jellyfin
    await call(c, 'DELETE', '/Library/VirtualFolders', { name: mine.Name, refreshLibrary: 'true' });
  }
  const r = (await fillFolders(c, t.folder, [], mountTable())).out;
  for (const p of placesOf(c)) { try { fs.rmdirSync(path.join(p.linkDir, t.folder)); } catch (_) {} }      // stays when something else is in it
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
