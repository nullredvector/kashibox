'use strict';
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { execFileSync } = require('child_process');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kashibox-iina-')));
process.env.ARCHIVE_DIR = path.join(root, 'archive');
const appdata = path.join(root, 'archive', 'data', '.appdata'), src = path.join(root, 'media');
const write = (f, b) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); };
const db = (n, o) => write(path.join(appdata, n + '.js'), `window.${n}_base64="${zlib.gzipSync(JSON.stringify(o)).toString('base64')}"`);
const ID = '700000000000000001';
db('db_videos', { [ID]: { authorId: 'a1', createTime: 1 } }); db('db_authors', { a1: { uniqueIds: ['maker'] } });
db('db_likes', { officialList: [ID] }); db('db_bookmarked', { officialList: [] }); db('db_following', { officialAuthorList: [] });
write(path.join(root, 'archive/data/Likes/videos', ID + '.mp4'), 'archive video');
write(path.join(src, 'trips/clip 01.mp4'), 'one'); write(path.join(src, 'other/clip 01.mp4'), 'one'); write(path.join(src, 'trips/caf\u00e9.mp4'), 'four');
write(path.join(src, 'trips/new.mp4'), 'not added');
write(path.join(appdata, 'stars.json'), JSON.stringify({ stars: {}, groups: [{ id: 'g1', name: 'One', videoIds: [] }], levels: {} }));
const library = require('../library'), stars = require('../db_stars'), iina = require('../iina');
const code = c => e => e.code === c;
const mine = p => '/Volumes/share/' + p;

test.before(async () => {
  library.addDir(src);
  library.addFiles(['trips/clip 01.mp4', 'other/clip 01.mp4', 'trips/caf\u00e9.mp4'].map(x => path.join(src, x)));
  library.rescan(src);
  for (let i = 0; i < 100 && library.scanState(src).scanning !== null && i < 50; i++) await new Promise(r => setTimeout(r, 20));
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a video is recognised by its address, its archive name, or the end of its path and its size', () => {
  const id = x => (iina.find(...x) || {}).id;
  const lib = library.idOf(path.join(src, 'trips/clip 01.mp4'));
  assert.equal(id([`http://h:1/data/Likes/videos/${ID}.mp4`]), ID);
  assert.equal(id([`http://h:1/api/library/videos/${lib}.mp4`]), lib);
  assert.equal(id([mine(ID + '.mp4')]), ID);
  assert.equal(id([mine(`maker [${ID}].mp4`)]), ID);
  assert.equal(id([mine('trips/clip 01.mp4'), 3]), lib);
  assert.equal(id(['file://' + encodeURI(mine('trips/clip 01.mp4')), 3]), lib);
  assert.equal(id([mine('trips/cafe\u0301.mp4'), 4]), library.idOf(path.join(src, 'trips/caf\u00e9.mp4')));      // a Mac spells it in two parts
  for (const no of [[mine('trips/clip 01.mp4'), 99], ['/Volumes/x/clip 01.mp4', 3], [mine('700000000000000009.mp4')], ['http://h/data/Likes/videos/../../x.mp4'], ['http://h/data/Likes/videos/700000000000000009.mp4'], [''], [null], [mine('notes.txt')]]) assert.equal(iina.find(...no), null, String(no[0]));
});

test('star, tag and hide are set to a stated value', () => {
  const f = mine(ID + '.mp4');
  for (const n of [1, 2]) assert.equal(iina.change({ f, star: true }).starred, true, 'time ' + n);
  const s = stars.load().stars[ID];
  assert.equal(s.coverSrc, `data/Likes/covers/${ID}.jpg`); assert.ok(s.added > 0);
  iina.change({ f, tag: 'g1', on: true });
  assert.deepEqual(iina.change({ f, tag: 'g1', on: true }).tags, [{ id: 'g1', name: 'One', on: true }]);
  assert.deepEqual(stars.load().groups[0].videoIds, [ID]);
  assert.equal(iina.change({ f, tag: 'g1', on: false }).tags[0].on, false);
  assert.equal(iina.change({ f, star: false }).starred, false);
  const before = iina.stamp();
  assert.equal(iina.change({ f, hide: true }).hidden, true);
  assert.notDeepEqual(iina.stamp(), before);
  assert.equal(iina.change({ f, hide: false }).hidden, false);
  assert.equal(iina.describe(iina.find(f)).username, 'maker');
  assert.throws(() => iina.change({ f, tag: 'nope', on: true }), code('NO_SUCH_TAG'));
  assert.throws(() => iina.change({ f }), code('BAD_REQUEST'));
  assert.throws(() => iina.change({ f: '/x/y.mp4', star: true }), code('NOT_IN_KASHIBOX'));
});

test('a file of a library folder that was not added yet joins the library when it is marked', () => {
  const f = mine('trips/new.mp4'), size = 9, d = iina.describe(iina.find(f, size));
  assert.equal(d.known, false); assert.equal(d.addable, true);
  const after = iina.change({ f, size, star: true });
  assert.equal(after.known, true); assert.equal(after.starred, true);
});

test('playlists hold only videos of kashibox', () => {
  const url = iina.makeList('http://h:1', [{ path: `data/Likes/videos/${ID}.mp4`, title: '@maker\n#EXTINF evil' }]);
  const text = iina.getList(/list\/(\w+)\.m3u8$/.exec(url)[1]);
  assert.deepEqual(text.trim().split('\n'), ['#EXTM3U', '#EXTINF:-1,@maker #EXTINF evil', `http://h:1/data/Likes/videos/${ID}.mp4`]);
  for (const bad of ['/etc/passwd', 'data/.appdata/stars.json', 'http://else/x.mp4', '']) assert.throws(() => iina.makeList('http://h:1', [{ path: bad }]), code('BAD_REQUEST'));
  assert.equal(iina.getList('nope'), null);
});

test('the plugin file unpacks and has the address filled in', () => {
  const z = path.join(root, 'p.iinaplgz'), out = path.join(root, 'p');
  fs.writeFileSync(z, iina.plugin('http://h:1'));
  try { execFileSync('unzip', ['-q', z, '-d', out]); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const info = JSON.parse(fs.readFileSync(path.join(out, 'Info.json')));
  assert.equal(info.preferenceDefaults.server, 'http://h:1');
  for (const n of [info.entry, info.preferencesPage, 'overlay.html']) assert.ok(fs.existsSync(path.join(out, n)), n);
});
