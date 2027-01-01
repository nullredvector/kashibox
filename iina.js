'use strict';
// The IINA plugin's side of the server (tools/iina-plugin): which video of kashibox is the file IINA is playing, what is set on it
// (star, tags, hidden), changing that, and playlists for "Play in IINA". A file opened from Finder is recognised by its place and
// size: the server knows the same file under another path (/library2/trips/a.mp4 is /Volumes/share/trips/a.mp4 on the Mac), so
// the end of the path is compared. File names are never logged.
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const dbStars  = require('./db_stars');
const tvAuthor = require('./tv_author');
const library  = require('./library');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR || '/archive';
const PLUGIN_DIR  = path.join(__dirname, 'tools', 'iina-plugin');
const LIB_ID = /^l[0-9a-f]{12}$/;
const LIB_PATH = /^\/api\/library\/videos\/(l[0-9a-f]{12})\.mp4$/;
const fail = code => Object.assign(new Error(code), { code });

// ── Which video is it? ──
// f: a kashibox address, or the path of a file on the user's computer. -> { id, dir? } | { addable: path on the server } | null
function find(f, size) {
  if (typeof f !== 'string' || !f || f.length > 4096 || f.includes('\0')) return null;
  if (/^https?:/i.test(f)) {
    let p;
    try { p = decodeURIComponent(new URL(f).pathname); } catch (_) { return null; }
    const lib = LIB_PATH.exec(p);
    if (lib) return library.fileFor(lib[1]) ? known(lib[1]) : null;
    const v = tvAuthor.parseVideoPath(p);
    return v && fs.existsSync(path.join(ARCHIVE_DIR, path.normalize(p))) ? { id: v.id, cover: v.coverSrc } : null;
  }
  if (/^file:/i.test(f)) { try { f = decodeURIComponent(new URL(f).pathname); } catch (_) { return null; } }
  const base = path.basename(f);
  // the archive's files are named by their id; the links Jellyfin plays have it in brackets
  const m = /^(\d{6,25})\.mp4$/i.exec(base) || /\[(\d{6,25}|l[0-9a-f]{12})\]\.\w+$/.exec(base);
  if (m) {
    const lib = LIB_ID.test(m[1]);
    if (lib && library.fileFor(m[1])) return known(m[1]);
    const a = !lib && tvAuthor.locate(ARCHIVE_DIR)(m[1]);
    if (a && fs.existsSync(a.file)) return { id: m[1], cover: path.relative(ARCHIVE_DIR, a.file).replace('/videos/', '/covers/').replace(/\.mp4$/, '.jpg') };
  }
  const file = library.findLike(f, size);
  return file ? known(library.idOf(file), file) : null;
}
function known(id, file) { return library.has(id) ? { id, cover: `api/library/covers/${id}.jpg` } : { addable: file || library.fileFor(id) }; }

function describe(v) {
  if (!v) return { known: false };
  if (!v.id) return { known: false, addable: true, where: whereOf(v.addable) };
  const d = dbStars.load(), lib = LIB_ID.test(v.id);
  const a = lib ? null : tvAuthor.locate(ARCHIVE_DIR)(v.id);
  return {
    known: true, id: v.id, starred: !!d.stars[v.id], hidden: dbStars.hiddenIds().has(v.id),
    username: lib ? library.authorsOf([v.id]).get(v.id) || '' : (a && a.name) || '',
    where: lib ? whereOf(library.fileFor(v.id)) : v.cover.split('/')[1],
    tags: d.groups.map(g => ({ id: String(g.id), name: String(g.name), on: g.videoIds.includes(v.id) })),
  };
}
const whereOf = file => (file ? path.dirname(file).split(path.sep).filter(Boolean).slice(-2).join(' \u203a ') : '');

// Changes one thing, always to a stated value (never "the other way round"), so a repeated message does no harm.
//   { star: bool } | { tag: id, on: bool } | { hide: bool } | { add: true }
function change(m) {
  let v = find(m.f, m.size);
  if (!v) throw fail('NOT_IN_KASHIBOX');
  if (!v.id) {                                   // a file of a library folder that was not added yet: marking it adds it
    library.addFiles([v.addable]);
    v = find(m.f, m.size);
    if (!v || !v.id) throw fail('NOT_IN_KASHIBOX');
  }
  if (typeof m.hide === 'boolean') dbStars.updateHidden(m.hide ? { add: [v.id] } : { remove: [v.id] });
  else if (typeof m.star === 'boolean' || m.tag !== undefined) {
    const cur = dbStars.loadWithRev();
    if (typeof m.star === 'boolean') {
      if (m.star && !cur.stars[v.id]) cur.stars[v.id] = { id: v.id, coverSrc: v.cover, authorName: '', desc: '', added: Date.now() };
      if (!m.star) delete cur.stars[v.id];
    } else {
      const g = cur.groups.find(x => String(x.id) === String(m.tag));
      if (!g || typeof m.on !== 'boolean') throw fail('NO_SUCH_TAG');
      const has = g.videoIds.includes(v.id);
      if (m.on && !has) g.videoIds.push(v.id);
      if (!m.on && has) g.videoIds = g.videoIds.filter(x => x !== v.id);
    }
    const r = dbStars.saveGuarded({ stars: cur.stars, groups: cur.groups, levels: cur.levels }, cur.rev);
    if (r.code !== 200) throw fail('BUSY');
  } else if (m.add !== true) throw fail('BAD_REQUEST');
  return describe(v);
}

// ── Playlists: a page posts the videos it shows, IINA then opens the list by its address ──
const lists = new Map();                          // token -> text, the newest 40
const MAX_LIST = 2000;
const line = s => String(s || '').replace(/[\r\n]+/g, ' ').slice(0, 120).trim();
function makeList(origin, items) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_LIST) throw fail('BAD_REQUEST');
  const out = ['#EXTM3U'];
  for (const x of items) {
    const p = '/' + String((x && x.path) || '').replace(/^\//, '');
    if (!LIB_PATH.test(p) && !tvAuthor.parseVideoPath(p)) throw fail('BAD_REQUEST');
    out.push('#EXTINF:-1,' + (line(x.title) || path.basename(p, '.mp4')), origin + encodeURI(p));
  }
  const token = crypto.randomBytes(9).toString('hex');
  lists.set(token, out.join('\n') + '\n');
  if (lists.size > 40) lists.delete(lists.keys().next().value);
  return `${origin}/api/iina/list/${token}.m3u8`;
}
const getList = token => lists.get(token) || null;

// ── A stamp that changes with every star, tag or hidden video, for pages that are open beside IINA ──
function stamp() {
  return ['stars.json', 'hidden.json'].map(n => { try { const s = fs.statSync(path.join(ARCHIVE_DIR, 'data', '.appdata', n)); return s.mtimeMs + '.' + s.size; } catch (_) { return '-'; } });
}

// ── The plugin as one file to open with IINA, with this server's address already filled in ──
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) {                             // stored, not compressed
  const parts = [], dir = [];
  let at = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), h = Buffer.alloc(30), c = Buffer.alloc(46), crc = crc32(data);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x5821, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x5821, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, data); dir.push(c, n);
    at += 30 + n.length + data.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
}
function plugin(origin) {
  return zip(fs.readdirSync(PLUGIN_DIR).filter(n => /\.(js|json|html)$/.test(n)).sort().map(n => {
    let b = fs.readFileSync(path.join(PLUGIN_DIR, n));
    if (n === 'Info.json') { const d = JSON.parse(b); d.preferenceDefaults.server = origin; b = Buffer.from(JSON.stringify(d, null, 2)); }
    return [n, b];
  }));
}

module.exports = { find, describe, change, makeList, getList, stamp, plugin };
