'use strict';
// Tags as Jellyfin libraries (jellyfin.js) against a small stand-in for Jellyfin
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kashibox-jf-')));
process.env.JELLYFIN_SETTLE_MS = '40';
process.env.ARCHIVE_DIR = path.join(root, 'archive');
const appdata = path.join(root, 'archive', 'data', '.appdata');
const src = path.join(root, 'media'), links = path.join(root, 'links'), links2 = path.join(root, 'media', 'links2');
fs.mkdirSync(appdata, { recursive: true }); fs.mkdirSync(src);
const jellyfin = require('../jellyfin');
const library = require('../library');
const dbStars = require('../db_stars');

const KEY = 'k'.repeat(32);
let libs = [], calls = [], blind = false, server;
const setTag = (id, name, videoIds) => fs.writeFileSync(path.join(appdata, 'stars.json'), JSON.stringify({ stars: {}, levels: {}, groups: id ? [{ id, name, videoIds }] : [] }));
const folder = () => { const d = fs.readdirSync(links).find(n => n.startsWith('tag-')); return d && path.join(links, d); };
const files = () => (folder() ? fs.readdirSync(folder()).sort() : []);
const code = c => e => e.code === c;
let ids, shown = 1000;           // shown: how many videos Jellyfin says a library has

test.before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const d = body ? JSON.parse(body) : null, end = (s, o) => { res.writeHead(s); res.end(o === undefined ? '' : JSON.stringify(o)); };
      calls.push(req.method + ' ' + u.pathname);
      if (req.headers.authorization !== `MediaBrowser Token="${KEY}"`) return end(401);
      if (u.pathname === '/System/Info') return end(200, { Version: '12.4.0' });
      // Jellyfin sees `links` as /tags
      if (u.pathname === '/Environment/ValidatePath') return end(!blind && ((d.Path.startsWith('/tags/') && fs.existsSync(links + d.Path.slice(5))) || (d.Path.startsWith('/tags2/') && fs.existsSync(links2 + d.Path.slice(6)))) ? 204 : 404);
      if (u.pathname === '/Library/Media/Updated') return end(204);
      if (u.pathname === '/Items') return end(200, { TotalRecordCount: shown });
      if (/^\/Items\/[^/]+\/Refresh$/.test(u.pathname)) { shown = 1000; return end(204); }
      if (u.pathname === '/Library/VirtualFolders/Paths') { libs.find(l => l.Name === d.Name).Locations.push(d.PathInfo.Path); return end(204); }
      if (u.pathname === '/Library/VirtualFolders') {
        if (req.method === 'GET') return end(200, libs);
        if (req.method === 'POST') { libs.push({ ItemId: 'item' + libs.length, Name: u.searchParams.get('name'), Locations: d.LibraryOptions.PathInfos.map(p => p.Path) }); return end(204); }
        libs = libs.filter(l => l.Name !== u.searchParams.get('name')); return end(204);
      }
      end(404);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  ['a', 'b', 'c'].forEach(n => fs.writeFileSync(path.join(src, n + '.mp4'), 'video ' + n));
  library.addDir(src);
  library.addFiles(['a', 'b', 'c'].map(n => path.join(src, n + '.mp4')));
  ids = (await library.overview('')).items.sort((x, y) => x.path.localeCompare(y.path)).map(x => x.id);
  library.setAuthor([ids[0]], 'some.user');
});
test.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('settings: checked, the key is never shown, and it is dropped when the address changes', async () => {
  await assert.rejects(jellyfin.makeLibrary('g'), code('NOT_SET_UP'));
  assert.throws(() => jellyfin.configure({ url: 'ftp://x' }), code('BAD_URL'));
  assert.throws(() => jellyfin.configure({ url: 'http://u:p@x' }), code('BAD_URL'));
  assert.throws(() => jellyfin.configure({ places: [{ linkDir: 'relative', seenAs: '/x' }] }), code('BAD_PATH'));
  assert.throws(() => jellyfin.configure({ key: 'has "quotes" in it' }), code('BAD_KEY'));
  jellyfin.configure({ url: 'http://127.0.0.1:1', key: KEY, places: [{ linkDir: links, seenAs: '/tags/' }] });
  assert.ok(!JSON.stringify(jellyfin.status()).includes(KEY));
  assert.equal(jellyfin.status().hasKey, true);
  assert.equal(fs.statSync(path.join(appdata, 'jellyfin.json')).mode & 0o777, 0o600);
  jellyfin.configure({ url: `http://127.0.0.1:${server.address().port}/` });
  assert.equal(jellyfin.status().hasKey, false);
  jellyfin.configure({ key: KEY });
  assert.equal(jellyfin.status().places[0].seenAs, '/tags');
});

test('test: both sides must see the same folder, outside of every library', async () => {
  assert.equal((await jellyfin.test()).version, '12.4.0');
  assert.deepEqual(fs.readdirSync(links), ['.kashibox-links']);
  blind = true; await assert.rejects(jellyfin.test(), code('NOT_THE_SAME_FOLDER')); blind = false;
  libs = [{ Name: 'x', Locations: ['/tags/'] }];
  await assert.rejects(jellyfin.test(), code('INSIDE_LIBRARY'));
  libs = [];
});

test('a tag becomes a library of links', async () => {
  setTag('g', 'Name/with: signs', ids);
  libs = [{ Name: 'name with signs', Locations: ['/other'] }];
  await assert.rejects(jellyfin.makeLibrary('g'), code('NAME_TAKEN'));
  assert.equal(folder(), undefined);
  libs = [];
  setTag('g', 'Name/with: signs', ['l00000000dead']);
  await assert.rejects(jellyfin.makeLibrary('g'), code('NO_FILES'));
  assert.deepEqual([libs, jellyfin.status().tags, folder()], [[], {}, undefined]);
  setTag('g', 'Name/with: signs', ids);
  const r = await jellyfin.makeLibrary('g');
  assert.equal(r.created, true); assert.equal(r.linked, 3);
  assert.equal(libs[0].Name, 'Name with signs');
  assert.equal(libs[0].Locations[0], '/tags/' + path.basename(folder()));
  assert.ok(files().includes(`some.user - a [${ids[0]}].mp4`));
  assert.equal(fs.statSync(path.join(src, 'a.mp4')).nlink, 2);        // a second name, not a copy
  calls = [];
  const again = await jellyfin.makeLibrary('g');
  assert.equal(again.created, false); assert.equal(again.added + again.removed, 0);
  assert.ok(!calls.includes('POST /Library/Media/Updated'));
});

test('the folder follows the tag: hidden and untagged videos go, a new username renames', async () => {
  dbStars.updateHidden({ add: [ids[2]] });
  await jellyfin.syncAll();
  assert.equal(files().length, 2);
  dbStars.updateHidden({ clear: true });
  setTag('g', 'x', ids.slice(0, 2)); library.setAuthor([ids[0]], 'new.user');
  await jellyfin.syncAll(true);
  assert.deepEqual(files(), [`b [${ids[1]}].mp4`, `new.user - a [${ids[0]}].mp4`].sort());
  assert.equal(fs.readFileSync(path.join(src, 'c.mp4'), 'utf8'), 'video c');
});

test('a file that was replaced is linked again', async () => {
  const f = path.join(src, 'a.mp4');
  fs.writeFileSync(f + '.new', 'repaired'); fs.renameSync(f + '.new', f);
  await jellyfin.syncAll(true);
  assert.equal(fs.readFileSync(path.join(folder(), files().find(n => n.includes(ids[0]))), 'utf8'), 'repaired');
});

test('the last copy of a video is never deleted, and other files in the folder are left alone', async () => {
  fs.unlinkSync(path.join(src, 'b.mp4'));
  fs.writeFileSync(path.join(folder(), 'mine.txt'), 'x');
  await jellyfin.syncAll(true);
  assert.equal(files().filter(n => n.includes(ids[1])).length, 1);
  setTag('g', 'x', [ids[0]]);
  await jellyfin.syncAll(true);
  assert.equal(jellyfin.status().tags.g.last.kept, 1);
  assert.equal(files().length, 3);
});

test('a library Jellyfin did not read completely is scanned again, once', async () => {
  const id = Object.keys(jellyfin.status().tags)[0];
  await new Promise(r => setTimeout(r, 150));
  shown = 0; calls.length = 0;
  await jellyfin.makeLibrary(id);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(calls.filter(c => /Refresh$/.test(c)).length, 1);
});

test('a deleted tag or unreadable tags change nothing', async () => {
  const before = files();
  setTag(null); await jellyfin.syncAll(true);
  fs.writeFileSync(path.join(appdata, 'stars.json'), '{ broken'); await assert.rejects(jellyfin.syncAll(true), code('NO_TAGS'));
  assert.deepEqual(files(), before);
});

test('a second links folder can be added while libraries exist; the first one cannot be changed', async () => {
  const one = { linkDir: links, seenAs: '/tags' }, two = { linkDir: links2, seenAs: '/tags2' };
  assert.throws(() => jellyfin.configure({ places: [two] }), code('IN_USE'));
  assert.throws(() => jellyfin.configure({ places: [one, { linkDir: links + '/in', seenAs: '/z' }] }), code('SAME_FOLDER'));
  jellyfin.configure({ places: [one, two] });
  assert.deepEqual(jellyfin.status().places, [one, two]);
  await jellyfin.test();
  // the links folder lies inside a source folder of the Library: nothing in it is listed there
  fs.mkdirSync(path.join(links2, 'tag-x')); fs.linkSync(path.join(src, 'a.mp4'), path.join(links2, 'tag-x', 'dup.mp4'));
  assert.equal(await library.addFolder(src), 0);
  assert.deepEqual((await library.folder(links2)).dirs, []);
  fs.unlinkSync(path.join(links2, 'tag-x', 'dup.mp4')); fs.rmdirSync(path.join(links2, 'tag-x'));
  jellyfin.configure({ places: [two, one] });
  blind = true; await assert.rejects(jellyfin.test(), e => e.code === 'NOT_THE_SAME_FOLDER' && e.place === 1); blind = false;
  jellyfin.configure({ places: [one, two] });
});

test('removing takes the library and the links away, not the videos', async () => {
  libs[0].Locations.push('/more'); await assert.rejects(jellyfin.removeLibrary('g'), code('SHARED_LIBRARY'));
  libs[0].Locations.pop();
  const r = await jellyfin.removeLibrary('g');
  assert.equal(r.removed, 1); assert.equal(r.kept, 1);
  assert.deepEqual(libs, []); assert.deepEqual(jellyfin.status().tags, {});
  assert.equal(fs.readFileSync(path.join(src, 'a.mp4'), 'utf8'), 'repaired');
});

test('a damaged settings file is not written over', () => {
  const f = path.join(appdata, 'jellyfin.json');
  fs.writeFileSync(f, '{ broken');
  assert.throws(() => jellyfin.configure({ places: [{ linkDir: '/x', seenAs: '/y' }] }), code('UNREADABLE'));
  assert.equal(fs.readFileSync(f, 'utf8'), '{ broken');
});

test('names: no path signs, a sane length; the same disk mounted twice', () => {
  assert.equal(jellyfin.linkName('l0123456789ab', '../a/b', '..x', '.mp4'), 'a b - x [l0123456789ab].mp4');
  assert.ok(Buffer.byteLength(jellyfin.linkName('1', 'u', '\u{1F600}'.repeat(200), '.mp4')) < 200);
  const t = [{ dev: '1', root: '/big/shorts', at: '/archive' }, { dev: '1', root: '/other', at: '/lib1' }, { dev: '1', root: '/big', at: '/lib2' }, { dev: '2', root: '/', at: '/' }];
  assert.equal(jellyfin.nameInMount(t, '/archive/x.mp4', '/lib2/links'), '/lib2/shorts/x.mp4');
  assert.equal(jellyfin.nameInMount(t, '/lib1/x.mp4', '/lib2/links'), null);
  assert.equal(jellyfin.nameInMount(t, '/lib2/x.mp4', '/lib2/links'), '/lib2/x.mp4');
  assert.equal(jellyfin.nameInMount(t, '/tmp/x.mp4', '/lib2/links'), null);
});
