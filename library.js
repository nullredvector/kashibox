'use strict';
// The Library: video files from folders mounted into the container (chosen by browsing the container's filesystem).
// A source folder can be browsed (folders are read live from the disk; an index gives the counts and "with subfolders").
// Files join the library by hand, or by themselves when a folder is kept in sync ("watched"). The videos are served
// through /api/library/videos/<id>.mp4 so they play and cast like the archive's.
//   library.json       { dirs: [source folders], items: { id: { path, added, src? } }, skipped }   src: 'tg' (pins), 'w' (watched folder)
//   library-meta.json  { authors: { id: name }, folders: { path: { author } }, watch: { path: { since } } }
//   library-index.json what each source folder held when it was last scanned
// Nothing here ever deletes or changes a media file; "remove" only forgets it. Folder and file names are shown to
// the user in the page and are never logged.
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR || '/archive';
// The picker browses the whole container filesystem (the mounts are wherever compose puts them); it opens at START
// when that folder exists. The system's own pseudo folders are never offered.
const ROOT        = path.sep;
const START       = process.env.LIBRARY_START || '/library';
const PSEUDO      = ['/proc', '/sys', '/dev'];
const APPDATA     = path.join(ARCHIVE_DIR, 'data', '.appdata');
const FILE        = path.join(APPDATA, 'library.json');
const COVER_DIR   = path.join(APPDATA, 'library-covers');

// A folder with this file in it holds kashibox's own links (jellyfin.js): the same videos a second time, so nothing in it is listed
const LINKS_MARK  = '.kashibox-links';
const VIDEO_EXT   = /\.(mp4|m4v|f4v|mov|webm)$/i;
const MAX_FILES   = 100000;
const MAX_DEPTH   = 24;

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const within = (p, base) => base === path.sep || p === base || p.startsWith(base + path.sep);
const real = p => { try { return fs.realpathSync(p); } catch (_) { return null; } };

// A folder or file the user may use: it resolves (links followed) to a real place that is not a pseudo folder
function safe(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p)) return null;
  const r = real(p);
  return r && !PSEUDO.some(x => within(r, x)) ? r : null;
}

// A JSON file kept in memory and read again only when it changed on disk (every media request asks for the list).
// A file that exists but cannot be parsed is never written over.
const obj = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
function store(file, shape) {
  let stamp = null, data = null, bad = false;
  const stampOf = () => { try { const st = fs.statSync(file); return st.mtimeMs + ':' + st.size; } catch (_) { return 'none'; } };
  return {
    load() {
      const now = stampOf();
      if (data && now === stamp) return data;
      let raw = {};
      bad = false;
      if (now !== 'none') { try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { bad = true; } }
      stamp = now; data = shape(obj(raw));
      return data;
    },
    save(d) {
      if (bad) { data = null; throw Object.assign(new Error('unreadable'), { code: 'UNREADABLE' }); }
      fs.mkdirSync(APPDATA, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      try { fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 }); fs.renameSync(tmp, file); }
      catch (e) { data = null; throw e; }           // memory must not run ahead of the disk
      data = d; stamp = stampOf(); changes++;
    },
  };
}
let changes = 0;            // goes up with every change, so a page can ask "anything new?" cheaply
const libStore  = store(FILE, d => ({ dirs: Array.isArray(d.dirs) ? d.dirs.filter(x => typeof x === 'string') : [], items: obj(d.items), skipped: obj(d.skipped) }));
const metaStore = store(path.join(APPDATA, 'library-meta.json'), d => ({ authors: obj(d.authors), folders: obj(d.folders), watch: obj(d.watch) }));
const load = () => libStore.load(), save = d => libStore.save(d);
const loadMeta = () => metaStore.load(), saveMeta = d => metaStore.save(d);

const ID_RE = /^l[0-9a-f]{12}$/;
const idFor = file => 'l' + crypto.createHash('sha1').update(file).digest('hex').slice(0, 12);

// Folders directly below a folder (the settings picker). Hidden folders are left out.
function browse(p) {
  const dir = p ? safe(p) : (safe(START) || ROOT);
  if (!dir) return null;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
  const dirs = [];
  let videos = 0;
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(full).isDirectory(); } catch (_) { isDir = false; } }
    if (isDir) { const r = safe(full); if (r && r !== ROOT) dirs.push({ name: e.name, path: r }); }
    else if (VIDEO_EXT.test(e.name)) videos++;
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { root: ROOT, path: dir, parent: dir === ROOT ? null : path.dirname(dir), dirs, videos };
}

// Every video below a source folder (limited depth and count). Asynchronous, so a big folder never blocks the server.
// A regular file is trusted by its place in the walk (links to folders are not followed); only a linked file is resolved.
// progress(n) is told how many videos have been found so far.
// known: Map(path -> { s, m }) from the index; those files are not looked at again, so a second look only reads the folders.
// The disk may be slow and shared with playback: few reads at a time, and only one walk at a time (walkQueue).
const WALK_READS = 4;
let walkQueue = Promise.resolve();
function walk(dir, progress, known) {
  const run = walkQueue.then(() => walkNow(dir, progress, known));
  walkQueue = run.catch(() => {});
  return run;
}
async function walkNow(dir, progress, known) {
  const found = [];
  const seen = new Set();
  const go = async (d, depth) => {
    if (found.length >= MAX_FILES || depth > MAX_DEPTH || seen.has(d)) return;
    seen.add(d);
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch (e) { if (depth === 0) throw e; return; }
    if (entries.some(e => e.name === LINKS_MARK)) return;
    for (const e of entries) {
      if (e.name.startsWith('.') || found.length >= MAX_FILES) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { await go(full, depth + 1); continue; }
      if (!VIDEO_EXT.test(e.name) || !(e.isFile() || e.isSymbolicLink())) continue;
      found.push({ full, link: e.isSymbolicLink() });
      if (progress && found.length % 500 === 0) progress(found.length);
    }
  };
  await go(dir, 0);
  if (progress) progress(found.length);
  // sizes, many at a time
  const out = [];
  let next = 0;
  const worker = async () => {
    while (next < found.length) {
      const f = found[next++];
      try {
        let p = f.full;
        const k = !f.link && known && known.get(p);
        if (k) { out.push({ path: p, rel: path.relative(dir, p), size: k.s, mtime: k.m }); continue; }
        if (f.link) { p = await fs.promises.realpath(f.full); if (PSEUDO.some(x => within(p, x))) continue; }
        const st = await fs.promises.stat(p);
        if (st.isFile()) out.push({ path: p, rel: path.relative(dir, f.full), size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch (_) {}
    }
  };
  await Promise.all(Array.from({ length: WALK_READS }, worker));
  return out;
}

function sourceDirs() { return load().dirs.filter(d => safe(d)); }

// ── The index: what a source folder held when it was last scanned, kept in the appdata folder ──
// Choosing a folder reads this instead of walking the disk; "Update index" (refresh) scans again on demand.
const indexStore = store(path.join(APPDATA, 'library-index.json'), d => d);
const loadIndex = () => indexStore.load(), saveIndex = d => indexStore.save(d);
const scanning = new Map();   // folder -> { found, error } while a scan is running
const entryPath = (d, f) => f.p || path.join(d, f.r);
// only a file reached through a link keeps its own resolved path
const toEntry = (d, f) => { const e = { r: path.relative(d, f.full || f.path), s: f.size, m: f.mtime }; if (path.join(d, e.r) !== f.path) e.p = f.path; return e; };

// Scans in the background (the caller polls listFiles); a failure is kept for the next poll to report, as a code only
const scanErrors = new Map();
// What the index knows about the files of a source: Map(path -> entry), only those with a size and a date
const knownCache = new Map();
function knownFiles(src) {
  const entry = loadIndex()[src];
  if (!entry) return null;
  const c = knownCache.get(src);
  if (c && c.entry === entry) return c.map;
  const map = new Map();
  for (const f of entry.files) if (!f.p && f.m) map.set(path.join(src, f.r), f);
  knownCache.set(src, { entry, map });
  return map;
}
// full: look at every file again, also the ones the index knows
function startScan(d, full) {
  const now = scanning.get(d);
  if (now) { if (full && !now.full) now.redo = true; return; }       // a full look asked for meanwhile follows right after
  const st = { found: 0, full: !!full };
  scanning.set(d, st);
  scanErrors.delete(d);
  walk(d, n => { st.found = n; }, full ? null : knownFiles(d)).then(files => {
    if (!load().dirs.includes(d)) return;             // the folder was removed meanwhile
    const idx = loadIndex();
    idx[d] = { at: Date.now(), files: files.map(f => toEntry(d, { ...f, full: path.join(d, f.rel) })) };
    saveIndex(idx);
  }).catch(e => { scanErrors.set(d, (e && e.code) || 'UNKNOWN'); }).finally(() => { scanning.delete(d); if (st.redo) startScan(d, true); });
}

// ── Browsing the source folders ──
// The source folder a path belongs to (the deepest one), or null
function sourceOf(p) {
  let best = null;
  for (const d of load().dirs) if (within(p, d) && (!best || d.length > best.length)) best = d;
  return best;
}

// ids of files that were shown while browsing but are not in the library: enough to show a thumbnail and play them
const seen = new Map();       // id -> path
const SEEN_MAX = 200000;
function remember(id, p) { if (seen.size >= SEEN_MAX) seen.clear(); seen.set(id, p); return id; }

// how many videos the index holds below each folder of a source: Map(folder -> count)
const countCache = new Map();
function countsFor(src) {
  const entry = loadIndex()[src];
  if (!entry) return null;
  const c = countCache.get(src);
  if (c && c.entry === entry) return c.map;
  const map = new Map();
  for (const f of entry.files) {
    let d = path.dirname(path.join(src, f.r));
    while (true) { map.set(d, (map.get(d) || 0) + 1); if (d === src || !within(d, src)) break; d = path.dirname(d); }
  }
  countCache.set(src, { entry, map });
  return map;
}

async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i]); } }));
  return out;
}

function fileRow(p, title, size, mtime, items, authorOf) {
  const id = remember(idFor(p), p), it = items[id];
  return { id, path: p, title, size, mtime, inLib: !!it, added: it ? it.added || 0 : 0, author: authorOf(id, p) };
}
const titleOf = p => path.basename(p).replace(/\.[^.]+$/, '');

// One folder below a source, read live from the disk.
// deep: every video below it instead, from the index (at most DEEP_MAX, newest first; q filters by name)
const DEEP_MAX = 3000;
const STALE_MS = 24 * 3600 * 1000;
async function folder(p, opts) {
  opts = opts || {};
  const dir = safe(p), src = dir && sourceOf(dir);
  if (!src) return { error: 'NOT_A_LIBRARY_FOLDER' };
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return { error: (e && e.code) || 'UNKNOWN' }; }
  if (entries.some(e => e.name === LINKS_MARK)) entries = [];
  const lib = load(), meta = loadMeta(), authorOf = authorResolver(meta);
  const idxEntry = loadIndex()[src], counts = countsFor(src);
  // the count is brought up to date once this folder has been read, so the two never compete for the disk
  const isDue = () => { const e = loadIndex()[src]; return (!e || Date.now() - e.at > STALE_MS) && !scanErrors.has(src) && !scanning.has(src) && load().dirs.includes(src); };
  const due = isDue();
  const countLater = () => { if (due) setTimeout(() => { if (isDue()) startScan(src); }, 300).unref(); };
  const inLib = new Map();       // child folder -> videos of it that are in the library
  let inHere = 0;
  for (const x of Object.values(lib.items)) {
    if (!within(x.path, dir)) continue;
    inHere++;
    const rest = x.path.slice(dir === ROOT ? 1 : dir.length + 1), cut = rest.indexOf(path.sep);
    if (cut > 0) { const c = path.join(dir, rest.slice(0, cut)); inLib.set(c, (inLib.get(c) || 0) + 1); }
  }
  const dirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => {
    const full = path.join(dir, e.name), own = meta.folders[full];
    return { name: e.name, path: full, videos: counts ? counts.get(full) || 0 : null, inLib: inLib.get(full) || 0, watch: !!meta.watch[full], author: (own && own.author) || '' };
  }).sort((a, b) => byName(a.name, b.name));
  const parents = [];
  for (let d = dir; ; d = path.dirname(d)) { parents.unshift({ path: d, name: path.basename(d) || d }); if (d === src || d === ROOT) break; }
  const own = meta.folders[dir];
  const out = {
    path: dir, source: src, parents, dirs, inLib: inHere, videos: counts ? counts.get(dir) || 0 : null, watch: watchedBy(dir, meta),
    author: (own && own.author) || '', indexedAt: idxEntry ? idxEntry.at : 0, scanning: scanning.has(src) ? { found: scanning.get(src).found } : due ? { found: 0 } : null,
    scanError: scanErrors.get(src) || null,
  };
  if (opts.dirsOnly) { countLater(); return out; }
  if (opts.deep) {
    const q = String(opts.q || '').trim().toLowerCase(), pre = dir === src ? '' : path.relative(src, dir) + path.sep;
    let list = ((idxEntry && idxEntry.files) || []).filter(f => (!pre || f.r.startsWith(pre)) && (!q || f.r.slice(pre.length).toLowerCase().includes(q)));
    if (opts.out) list = list.filter(f => !lib.items[idFor(entryPath(src, f))]);
    out.total = list.length;
    list = list.slice().sort((a, b) => (b.m || 0) - (a.m || 0) || byName(a.r, b.r)).slice(0, DEEP_MAX);
    out.files = list.map(f => fileRow(entryPath(src, f), titleOf(f.r), f.s, f.m || 0, lib.items, authorOf));
    countLater();
    return out;
  }
  const vids = entries.filter(e => !e.name.startsWith('.') && VIDEO_EXT.test(e.name) && (e.isFile() || e.isSymbolicLink()));
  const known = knownFiles(src);
  const rows = await mapLimit(vids, 16, async e => {
    try {
      let f = path.join(dir, e.name);
      const k = known && !e.isSymbolicLink() && known.get(f);
      if (k) return fileRow(f, titleOf(e.name), k.s, k.m, lib.items, authorOf);
      if (e.isSymbolicLink()) { f = await fs.promises.realpath(f); if (PSEUDO.some(x => within(f, x)) || !VIDEO_EXT.test(f)) return null; }
      const st = await fs.promises.stat(f);
      return st.isFile() ? fileRow(f, titleOf(e.name), st.size, Math.round(st.mtimeMs), lib.items, authorOf) : null;
    } catch (_) { return null; }
  });
  out.files = rows.filter(Boolean).sort((a, b) => byName(a.title, b.title));
  out.total = out.files.length;
  countLater();
  return out;
}

// Folders of the sources whose own name holds q, from the index (so only ones with videos in or below them) -> paths
function findDirs(q, max = 40) {
  const want = String(q || '').trim().toLowerCase().slice(0, 100);
  if (!want) return [];
  const out = new Set();
  for (const src of sourceDirs()) for (const d of (countsFor(src) || new Map()).keys()) if (path.basename(d).toLowerCase().includes(want)) out.add(d);
  const rank = d => (path.basename(d).toLowerCase().startsWith(want) ? 0 : 1);
  return [...out].sort((a, b) => rank(a) - rank(b) || a.length - b.length || byName(a, b)).slice(0, max);
}

// How far the count of a folder's source is: { scanning: { found } | null }
function scanState(dir) {
  const src = sourceOf(String(dir || '')), st = src && scanning.get(src);
  return { scanning: st ? { found: st.found } : null };
}

// Scan a source folder again in the background
function rescan(dir) {
  const d = safe(dir), src = d && sourceOf(d);
  if (!src) return false;
  scanErrors.delete(src);
  startScan(src, true);
  return true;
}

// Places worth offering first in the folder picker: what was mounted into the container
function mounts() {
  let text = '';
  try { text = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch (_) { return []; }
  const out = new Set();
  for (const line of text.split('\n')) {
    const at = line.split(' ')[4];
    if (!at) continue;
    const p = at.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    if (p === ROOT || p === '/etc' || p.startsWith('/etc/') || PSEUDO.some(x => within(p, x))) continue;
    try { if (fs.statSync(p).isDirectory()) out.add(p); } catch (_) {}
  }
  return [...out].sort(byName);
}

function addDir(dir) {
  const d = safe(dir);
  if (!d) return null;
  const cur = load();
  if (!cur.dirs.includes(d)) cur.dirs.push(d);
  save(cur);
  return cur.dirs;
}

function removeDir(dir) {
  const cur = load();
  cur.dirs = cur.dirs.filter(x => x !== dir);
  save(cur);
  // folders kept in sync below it stop being watched (their videos stay in the library)
  Object.keys(loadMeta().watch).filter(w => !sourceOf(w)).forEach(w => unwatch(w, false));
  try { const idx = loadIndex(); if (idx[dir]) { delete idx[dir]; saveIndex(idx); } } catch (_) {}
  return cur.dirs;
}

// Add files; only files below a chosen source folder are accepted. Returns how many were new.
function addFiles(files) {
  const cur = load();
  const dirs = cur.dirs.filter(d => safe(d));
  let added = 0;
  const now = Date.now();
  files.slice(0, MAX_FILES).forEach((f, i) => {
    const r = safe(f);
    if (!r || !VIDEO_EXT.test(r) || !dirs.some(d => within(r, d))) return;
    const id = idFor(r);
    if (cur.items[id]) return;
    delete cur.skipped[id];                        // asked for by hand, so an earlier removal no longer counts
    cur.items[id] = { path: r, added: now - i };   // keeps the order the files were picked in
    added++;
  });
  if (added) save(cur);
  return added;
}

// Add every video below a folder (scanned now). -> how many were new
async function addFolder(dir) {
  const d = safe(dir);
  if (!d || !sourceOf(d)) return null;
  const files = await walk(d, null, knownFiles(sourceOf(d)));
  files.sort((a, b) => b.mtime - a.mtime);
  const cur = load(), now = Date.now();
  let added = 0;
  files.forEach(f => {
    const id = idFor(f.path);
    if (cur.items[id]) return;
    delete cur.skipped[id];
    cur.items[id] = { path: f.path, added: now - added++ };
  });
  if (added) save(cur);
  return added;
}

// ── Folders kept in sync: every video below them is in the library, new ones join and deleted ones leave ──
const WATCH = 'w';
let syncState = { at: 0, running: false, errors: {} };     // errors: folder -> system error code (shown in the page, never logged)

// the folder that keeps this one in sync (itself or one above it), or null
function watchedBy(p, meta) {
  const w = (meta || loadMeta()).watch;
  for (let d = p; ; d = path.dirname(d)) { if (w[d]) return d; if (d === path.dirname(d)) return null; }
}

function watch(dir) {
  const d = safe(dir);
  if (!d || !sourceOf(d)) return null;
  const meta = loadMeta();
  if (watchedBy(d, meta)) return d;
  Object.keys(meta.watch).forEach(w => { if (within(w, d)) delete meta.watch[w]; });     // the outer folder takes over
  meta.watch[d] = { since: Date.now() };
  saveMeta(meta);
  // starting to keep a folder in sync asks for all of it, including what was removed by hand before
  const cur = load(), back = Object.keys(cur.skipped).filter(id => typeof cur.skipped[id] === 'string' && within(cur.skipped[id], d));
  if (back.length) { back.forEach(id => { delete cur.skipped[id]; }); save(cur); }
  return d;
}

// Stop keeping it in sync. Its videos stay (as if added by hand) unless drop is true.
function unwatch(dir, drop) {
  const meta = loadMeta();
  if (!meta.watch[dir]) return 0;
  delete meta.watch[dir];
  saveMeta(meta);
  delete syncState.errors[dir];
  const cur = load();
  let n = 0;
  for (const [id, x] of Object.entries(cur.items)) if (x.src === WATCH && within(x.path, dir)) { if (drop) delete cur.items[id]; else delete x.src; n++; }
  if (n) save(cur);
  return n;
}

async function syncWatched(dir) {
  const d = safe(dir), src = d && sourceOf(d);
  if (!src) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  const files = await walk(d, null, knownFiles(src));
  const want = new Set(files.map(f => idFor(f.path)));
  // Off the disk = really gone, not just unreadable for a moment. An empty folder that held videos before looks like a
  // drive that is not mounted, so nothing is taken out then.
  const lost = Object.entries(load().items).filter(([id, x]) => x.src === WATCH && within(x.path, d) && !want.has(id));
  if (!files.length && lost.length) throw Object.assign(new Error('empty'), { code: 'EMPTY' });
  const gone = (await mapLimit(lost, 16, ([id, x]) => fs.promises.stat(x.path).then(() => null, e => (e.code === 'ENOENT' ? id : null)))).filter(Boolean);
  if (!loadMeta().watch[dir]) return { added: 0, removed: 0 };       // switched off while it was being read
  const cur = load(), now = Date.now();
  let added = 0;
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files) {
    const id = idFor(f.path);
    if (cur.items[id] || cur.skipped[id]) continue;
    cur.items[id] = { path: f.path, added: now - added++, src: WATCH };
  }
  gone.forEach(id => { delete cur.items[id]; });
  if (added || gone.length) save(cur);
  // the same walk brings the index up to date
  const idx = loadIndex(), entry = idx[src];
  if (entry || d === src) {
    const pre = d === src ? '' : path.relative(src, d) + path.sep;
    const fresh = files.map(f => toEntry(src, { ...f, full: path.join(d, f.rel) }));
    const old = entry ? entry.files.filter(f => pre && f.r.startsWith(pre)) : [];
    const key = l => l.map(f => f.r + '|' + f.s + '|' + (f.m || 0)).sort().join('\n');
    const before = d === src ? (entry ? entry.files : null) : old;
    if (!before || before.length !== fresh.length || key(before) !== key(fresh)) {
      idx[src] = { at: d === src ? Date.now() : entry.at, files: d === src ? fresh : entry.files.filter(f => !f.r.startsWith(pre)).concat(fresh) };
      saveIndex(idx);
    } else if (d === src) entry.at = Date.now();
  }
  return { added, removed: gone.length };
}

let syncing = null, again = false;
function syncFolders() {
  if (syncing) { again = true; return syncing; }
  syncing = (async () => {
    const total = { added: 0, removed: 0 };
    syncState.running = true;
    do {
      again = false;
      for (const d of Object.keys(loadMeta().watch)) {
        try { const r = await syncWatched(d); total.added += r.added; total.removed += r.removed; delete syncState.errors[d]; }
        catch (e) { syncState.errors[d] = (e && e.code) || 'UNKNOWN'; }
      }
    } while (again);
    return total;
  })().finally(() => { syncState.at = Date.now(); syncState.running = false; syncing = null; });
  return syncing;
}

// everyMs() is asked each time, so a change in Settings counts at once
function start(everyMs) {
  setTimeout(() => { syncFolders().catch(() => {}); }, 20000).unref();
  setInterval(() => { if (!syncing && Date.now() - syncState.at >= everyMs()) syncFolders().catch(() => {}); }, 30000).unref();
}

// ── Usernames ── set on a video, or on a folder for everything in it (the nearest folder counts; a video's own wins)
function cleanName(x) {
  const n = String(x || '').trim().replace(/^@+/, '').trim();
  return n.length > 60 || /[\x00-\x1f\\/<>"]/.test(n) ? null : n;
}
function authorResolver(meta) {
  const byDir = new Map();
  const ofDir = d => {
    if (byDir.has(d)) return byDir.get(d);
    const own = meta.folders[d], up = path.dirname(d);
    const n = own && own.author ? own.author : up === d ? '' : ofDir(up);
    byDir.set(d, n);
    return n;
  };
  return (id, p) => (typeof meta.authors[id] === 'string' ? meta.authors[id] : ofDir(path.dirname(p)));
}
// name '' takes the username away. -> how many videos, or null for a name that cannot be used
function setAuthor(ids, name) {
  const n = cleanName(name);
  if (n === null) return null;
  const meta = loadMeta(), items = load().items, bare = authorResolver({ folders: meta.folders, authors: {} });
  let done = 0;
  ids.forEach(id => {
    const p = ID_RE.test(id) && pathOf(id, items);
    if (!p) return;
    if (n === bare(id, p)) delete meta.authors[id]; else meta.authors[id] = n;      // '' is kept only where a folder would name it
    done++;
  });
  if (done) saveMeta(meta);
  return done;
}
function setFolderAuthor(dir, name) {
  const n = cleanName(name), d = safe(dir);
  if (n === null || !d || !sourceOf(d)) return null;
  const meta = loadMeta();
  if (n) meta.folders[d] = { ...obj(meta.folders[d]), author: n };
  else if (meta.folders[d]) { delete meta.folders[d].author; if (!Object.keys(meta.folders[d]).length) delete meta.folders[d]; }
  saveMeta(meta);
  return n;
}

// Items kept in step with another program's list (the Telegram downloader's pins): added when they appear on the list,
// forgotten when they leave it. A file you removed by hand does not come back. Files are never touched.
// paths: absolute paths of the files on the list. -> { added, removed, total, addedIds, removedIds, allIds }
function syncManaged(src, paths) {
  const cur = load();
  const want = new Map();
  for (const p of paths) {
    const r = safe(p);
    if (r && VIDEO_EXT.test(r)) want.set(idFor(r), r);
  }
  let added = 0, removed = 0, i = 0;
  const addedIds = [], removedIds = [];
  const now = Date.now();
  for (const [id, r] of want) {
    if (cur.items[id] || cur.skipped[id]) continue;
    cur.items[id] = { path: r, added: now - i++, src };    // list order: first on the list = newest
    added++; addedIds.push(id);
  }
  for (const [id, x] of Object.entries(cur.items)) if (x.src === src && !want.has(id)) { delete cur.items[id]; removed++; removedIds.push(id); }
  let cleared = 0;
  for (const id of Object.keys(cur.skipped)) if (cur.skipped[id] === 1 && !want.has(id)) { delete cur.skipped[id]; cleared++; }     // off the list: a later re-pin counts as new
  if (added || removed || cleared) save(cur);
  return { added, removed, total: want.size, addedIds, removedIds, allIds: Object.entries(cur.items).filter(([, x]) => x.src === src).map(([id]) => id) };
}

// A video this app made itself (in the appdata "generated" folder) goes straight into the library
function addGenerated(file) {
  const r = safe(file);
  if (!r || !VIDEO_EXT.test(r) || !within(r, path.join(real(APPDATA) || APPDATA, 'generated'))) return null;
  const cur = load();
  const id = idFor(r);
  if (!cur.items[id]) { cur.items[id] = { path: r, added: Date.now() }; save(cur); }
  return id;
}

function removeItems(ids) {
  const cur = load();
  let n = 0;
  const meta = loadMeta();
  // an item that would be added again by itself stays removed: 1 = a pin still on the list, a path = in a folder kept in sync
  ids.forEach(id => {
    const x = cur.items[id];
    if (!x) return;
    if (watchedBy(path.dirname(x.path), meta)) cur.skipped[id] = x.path; else if (x.src && x.src !== WATCH) cur.skipped[id] = 1;
    delete cur.items[id]; n++;
  });
  if (n) save(cur);
  return n;
}

// Sizes and dates of the library's files, read in the background so a long list never waits on the disk
const stats = new Map();      // id -> { size, mtime, missing }
let statsAt = 0, statsBusy = null;
function refreshStats() {
  if (statsBusy) return statsBusy;
  statsBusy = (async () => {
    const items = Object.entries(load().items);
    let diff = false;
    await mapLimit(items, 6, async ([id, x]) => {
      let st;
      try { const f = await fs.promises.stat(x.path); st = { size: f.size, mtime: Math.round(f.mtimeMs), missing: false }; } catch (_) { st = { size: 0, mtime: 0, missing: true }; }
      const old = stats.get(id);
      if (!old || old.size !== st.size || old.mtime !== st.mtime || old.missing !== st.missing) { stats.set(id, st); diff = true; }
    });
    for (const id of stats.keys()) if (!load().items[id]) stats.delete(id);
    statsAt = Date.now();
    if (diff) changes++;
  })().finally(() => { statsBusy = null; });
  return statsBusy;
}

const BOOT = Date.now().toString(36);
const GENERATED = () => path.join(real(APPDATA) || APPDATA, 'generated');

// The library, newest added first
function list() {
  const cur = load(), authorOf = authorResolver(loadMeta()), gen = GENERATED();
  return Object.entries(cur.items).map(([id, x]) => {
    const st = stats.get(id) || {};
    return { id, title: titleOf(x.path), path: x.path, added: x.added || 0, size: st.size || 0, mtime: st.mtime || 0, missing: !!st.missing,
      from: x.src === 'tg' ? 'tg' : within(x.path, gen) ? 'gen' : 'dir', author: authorOf(id, x.path) };
  }).sort((a, b) => b.added - a.added);
}

// Everything the Library page needs. since = the rev it already has: then only { rev, same: true } if nothing changed.
async function overview(since) {
  load(); loadMeta();
  const fresh = Object.keys(load().items).some(id => !stats.has(id));
  if (fresh) { await Promise.race([(async () => { if (statsBusy) await statsBusy; await refreshStats(); })(), new Promise(r => setTimeout(r, 3000).unref())]); }   // new items: worth a short wait for their dates and sizes
  else if (Date.now() - statsAt > (stats.size > 2000 ? 1800000 : 300000)) refreshStats().catch(() => {});
  const sync = { at: syncState.at, running: syncState.running, errors: { ...syncState.errors } };
  const rev = BOOT + '.' + changes;
  if (since && since === rev) return { rev, same: true, sync };
  const meta = loadMeta();
  return { rev, root: ROOT, dirs: sourceDirs(), watch: Object.keys(meta.watch), sync, items: list() };
}

// Where the file behind an id is: in the library, shown while browsing, or in the index of a source folder
let indexIds = { idx: null, map: new Map() };
function pathOf(id, items) {
  const x = (items || load().items)[id];
  if (x) return x.path;
  if (seen.has(id)) return seen.get(id);
  const idx = loadIndex();
  if (indexIds.idx !== idx || indexIds.at !== changes) {
    const map = new Map();
    for (const d of load().dirs) if (idx[d]) idx[d].files.forEach(f => { const p = entryPath(d, f); map.set(idFor(p), p); });
    indexIds = { idx, at: changes, map };
  }
  return indexIds.map.get(id) || null;
}

// The file behind an id: one that is in the library, or one below a source folder you chose
function fileFor(id) {
  if (!ID_RE.test(id)) return null;
  const inLib = load().items[id], p = pathOf(id);
  const r = p && safe(p);
  return r && VIDEO_EXT.test(r) && (inLib || (idFor(r) === id && sourceOf(r))) ? r : null;
}

// ── Covers: one frame per video, made by ffmpeg once and kept in the appdata folder ──
const coverBusy = new Map();   // id -> Promise<string|null>
const coverFailed = new Set();
let running = 0;
const waiting = [];
function slot() { return new Promise(res => { const go = () => { running++; res(); }; running < 2 ? go() : waiting.push(go); }); }
function release() { running--; const n = waiting.pop(); if (n) n(); }     // the newest request first: that is what is on screen now

function ffmpegFrame(src, out, at) {
  return new Promise(resolve => {
    let p;
    try { p = spawn('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', src, '-frames:v', '1', '-vf', 'scale=400:-2', '-q:v', '5', out], { stdio: 'ignore' }); }
    catch (_) { return resolve(false); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, 30000);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('close', code => { clearTimeout(t); resolve(code === 0 && fs.existsSync(out)); });
  });
}

function coverFor(id) {
  const src = fileFor(id);
  if (!src) return Promise.resolve(null);
  const out = path.join(COVER_DIR, id + '.jpg');
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (coverFailed.has(id)) return Promise.resolve(null);
  if (coverBusy.has(id)) return coverBusy.get(id);
  const p = (async () => {
    await slot();
    try {
      fs.mkdirSync(COVER_DIR, { recursive: true });
      // a frame from a second in; a very short clip falls back to its first frame
      const ok = (await ffmpegFrame(src, out, 1)) || (await ffmpegFrame(src, out, 0));
      if (!ok) { coverFailed.add(id); return null; }
      return out;
    } finally { release(); coverBusy.delete(id); }
  })();
  coverBusy.set(id, p);
  return p;
}

// The usernames of these library videos: Map(id -> name)
// The file of the library, or of one of its source folders, that is this one seen from another computer: same name, same size, and
// the longest matching end of the path. null when none fits, or when two fit equally well.
function findLike(p, size) {
  const parts = x => x.normalize('NFC').split(path.sep).filter(Boolean).reverse();
  const want = parts(p), tail = path.sep + want[0], cand = new Set();
  if (!want.length || !VIDEO_EXT.test(want[0])) return null;
  const add = f => { if (f.endsWith(want[0]) || f.normalize('NFC').endsWith(tail)) cand.add(f); };
  for (const x of Object.values(load().items)) add(x.path);
  const idx = loadIndex();
  for (const d of sourceDirs()) for (const f of (idx[d] && idx[d].files) || []) add(entryPath(d, f));
  let best = null, score = 0, tie = false;
  for (const f of cand) {
    const have = parts(f);
    let n = 0;
    while (n < want.length && n < have.length && want[n] === have[n]) n++;
    if (!n || (!size && n < 2) || n < score) continue;
    const r = safe(f);
    try { if (!r || (size && fs.statSync(r).size !== size)) continue; } catch (_) { continue; }
    if (n === score) tie = true; else { best = r; score = n; tie = false; }
  }
  return tie ? null : best;
}
const has = id => ID_RE.test(id) && !!load().items[id];

function authorsOf(ids) {
  const items = load().items, of = authorResolver(loadMeta()), out = new Map();
  ids.forEach(id => { const p = pathOf(id, items), a = p && of(id, p); if (a) out.set(id, a); });
  return out;
}

module.exports = { findLike, has, idOf: idFor, LINKS_MARK, authorsOf, syncManaged, addGenerated, ROOT, browse, folder, scanState, findDirs, rescan, mounts, addDir, removeDir, addFiles, addFolder, removeItems, watch, unwatch, syncFolders, start,
  setAuthor, setFolderAuthor, overview, list, fileFor, coverFor, sourceDirs };
