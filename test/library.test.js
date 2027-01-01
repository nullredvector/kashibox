'use strict';
// Run with: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kashibox-lib-')));
process.env.ARCHIVE_DIR = path.join(root, 'archive');
const APP = path.join(process.env.ARCHIVE_DIR, 'data', '.appdata');
fs.mkdirSync(APP, { recursive: true });
const library = require('../library');

const src = path.join(root, 'media');
const put = (rel, at) => { const f = path.join(src, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); if (at) fs.utimesSync(f, at, at); return f; };
const titles = () => library.list().map(x => x.title).sort();
const byTitle = t => library.list().find(x => x.title === t);
const scanned = async dir => { for (let i = 0; i < 100; i++) { const r = await library.folder(dir); if (!r.scanning && r.indexedAt) return r; await new Promise(z => setTimeout(z, 10)); } throw new Error('no scan'); };

put('a.mp4', 1000); put('b.mov', 2000); put('notes.txt'); put('one/c.mp4', 3000); put('one/deep/d.mp4', 4000); put('two/e.mp4', 5000);

test('a folder must be chosen before it can be browsed', async () => {
  assert.equal((await library.folder(src)).error, 'NOT_A_LIBRARY_FOLDER');
  library.addDir(src);
  const r = await scanned(src);
  assert.deepEqual(r.files.map(f => f.title), ['a', 'b']);
  assert.deepEqual(r.dirs.map(d => [d.name, d.videos, d.inLib]), [['one', 2, 0], ['two', 1, 0]]);
  assert.equal(r.videos, 5);
  assert.equal((await library.folder(root)).error, 'NOT_A_LIBRARY_FOLDER', 'nothing above the source');
  assert.equal((await library.folder(path.join(src, '..'))).error, 'NOT_A_LIBRARY_FOLDER');
});

test('a folder is read live; with subfolders comes from the index, newest first, searchable', async () => {
  put('one/late.mp4', 6000);
  assert.deepEqual((await library.folder(path.join(src, 'one'))).files.map(f => f.title), ['c', 'late']);
  fs.unlinkSync(path.join(src, 'one/late.mp4'));
  const deep = await library.folder(src, { deep: true });
  assert.deepEqual(deep.files.map(f => f.title), ['e', 'd', 'c', 'b', 'a']);
  assert.deepEqual((await library.folder(src, { deep: true, q: 'DEEP' })).files.map(f => f.title), ['d'], 'a folder name matches too');
  assert.deepEqual((await library.folder(path.join(src, 'one'), { deep: true })).files.map(f => f.title), ['d', 'c']);
});

test('folders are found by their name, wherever they are', () => {
  assert.deepEqual(library.findDirs('DEE'), [path.join(src, 'one/deep')]);
  assert.deepEqual(library.findDirs('o').map(d => path.basename(d)), ['one', 'two'], 'names that start with it come first');
  assert.deepEqual([library.findDirs(''), library.findDirs('nowhere')], [[], []]);
});

test('pins are kept as folders and tags; anything else is dropped', () => {
  const db = require('../db_stars');
  assert.deepEqual(db.saveSettings({ libPins: ['d:/a', 't:g1', 'd:/a', 'x', 5, 'd:rel'] }).libPins, ['d:/a', 't:g1']);
  assert.deepEqual(db.loadSettings().libPins, ['d:/a', 't:g1']);
  assert.deepEqual(db.saveSettings({ libPins: [] }).libPins, []);
});

test('a file that is only browsed can be played by id; a file outside the sources cannot', async () => {
  const f = (await library.folder(src)).files[0];
  assert.equal(f.inLib, false);
  assert.equal(library.fileFor(f.id), path.join(src, 'a.mp4'));
  assert.equal(library.fileFor('l000000000000'), null);
  assert.equal(library.fileFor('../etc/passwd'), null);
});

test('adding files and whole folders', async () => {
  assert.equal(library.addFiles([path.join(src, 'a.mp4'), path.join(src, 'notes.txt'), '/etc/hosts']), 1);
  assert.equal(await library.addFolder(path.join(src, 'one')), 2);
  assert.deepEqual(titles(), ['a', 'c', 'd']);
  assert.equal(await library.addFolder(root), null);
  assert.deepEqual((await library.folder(src)).dirs.map(d => d.inLib), [2, 0]);
  assert.deepEqual((await library.folder(src, { deep: true, out: true })).files.map(f => f.title), ['e', 'b']);
});

test('a folder kept in sync: all of it joins, new files join, deleted ones leave, removed ones stay out', async () => {
  const two = path.join(src, 'two');
  assert.equal(library.watch(root), null);
  assert.equal(library.watch(two), two);
  assert.deepEqual(await library.syncFolders(), { added: 1, removed: 0 });
  put('two/f.mp4', 7000);
  assert.equal((await library.syncFolders()).added, 1);
  assert.equal((await library.folder(src, { deep: true })).files[0].title, 'f', 'the index follows');
  library.removeItems([byTitle('e').id]);
  assert.deepEqual(await library.syncFolders(), { added: 0, removed: 0 });
  assert.equal(byTitle('e'), undefined);
  put('two/g.mp4', 8000); await library.syncFolders();
  fs.unlinkSync(path.join(two, 'f.mp4'));
  assert.deepEqual(await library.syncFolders(), { added: 0, removed: 1 });
  assert.deepEqual(titles(), ['a', 'c', 'd', 'g']);
});

test('a pin sync does not undo a removal from a synced folder', async () => {
  library.syncManaged('tg', []);
  assert.equal((await library.syncFolders()).added, 0);
});

test('an unmounted or empty folder never empties the library', async () => {
  const two = path.join(src, 'two'), away = path.join(root, 'away');
  fs.renameSync(two, away);
  await library.syncFolders();
  assert.ok(byTitle('g'));
  assert.equal((await library.overview()).sync.errors[two], 'ENOENT');
  fs.mkdirSync(two);
  await library.syncFolders();
  assert.ok(byTitle('g'));
  assert.equal((await library.overview()).sync.errors[two], 'EMPTY');
  fs.rmdirSync(two); fs.renameSync(away, two);
  await library.syncFolders();
  assert.deepEqual((await library.overview()).sync.errors, {});
});

test('an outer folder takes over an inner one; stopping keeps the videos unless told otherwise', async () => {
  library.watch(src);
  assert.deepEqual((await library.overview()).watch, [src]);
  await library.syncFolders();
  assert.deepEqual(titles(), ['a', 'b', 'c', 'd', 'e', 'g'], 'asking for the whole folder brings back what was removed');
  library.unwatch(src, false);
  assert.equal(titles().length, 6);
  library.watch(src); put('h.mp4', 9000); await library.syncFolders();
  assert.equal(library.unwatch(src, true), 1, 'only what syncing added');
  assert.equal(byTitle('h'), undefined);
  assert.ok(fs.existsSync(path.join(src, 'h.mp4')), 'files are never touched');
});

test('a second look trusts the index for files it knows, "count again" reads them all', async () => {
  const f = path.join(src, 'a.mp4');
  await scanned(src);
  const before = (await library.folder(src)).files.find(x => x.title === 'a').size;
  fs.writeFileSync(f, 'a longer file than before');
  library.watch(src); await library.syncFolders(); library.unwatch(src, false);
  assert.equal((await library.folder(src)).files.find(x => x.title === 'a').size, before);
  library.rescan(src);
  assert.ok(library.scanState(src).scanning);
  await scanned(src);
  assert.equal(library.scanState(src).scanning, null);
  assert.equal((await library.folder(src)).files.find(x => x.title === 'a').size, 25);
});

test('usernames: on a video, on a folder, the nearest wins, and they can be cleared', async () => {
  const a = byTitle('a').id, c = byTitle('c').id, d = byTitle('d').id;
  assert.equal(library.setAuthor([a, 'nope'], ' @some.one '), 1);
  assert.equal(byTitle('a').author, 'some.one');
  assert.equal(library.setFolderAuthor(path.join(src, 'one'), 'folder_user'), 'folder_user');
  assert.deepEqual([byTitle('c').author, byTitle('d').author], ['folder_user', 'folder_user']);
  library.setFolderAuthor(path.join(src, 'one', 'deep'), 'inner');
  assert.equal(byTitle('d').author, 'inner');
  library.setAuthor([c], ''); assert.equal(byTitle('c').author, '', 'a video can opt out of its folder');
  library.setAuthor([c], 'folder_user'); assert.equal(byTitle('c').author, 'folder_user');
  library.setAuthor([d], 'mine'); library.setAuthor([d], 'inner');
  assert.equal(library.setAuthor([a], '<b>'), null);
  assert.equal(library.setFolderAuthor(root, 'x'), null);
  library.setAuthor([a], ''); assert.equal(byTitle('a').author, '');
  library.setFolderAuthor(path.join(src, 'one'), ''); assert.equal(byTitle('c').author, '');
});

test('overview: the same rev answers short, a change gives a new one', async () => {
  const one = await library.overview();
  assert.equal((await library.overview(one.rev)).same, true);
  library.setAuthor([byTitle('a').id], 'z');
  const two = await library.overview(one.rev);
  assert.notEqual(two.rev, one.rev);
  assert.equal(two.items.find(x => x.title === 'a').author, 'z');
  assert.ok(two.items.every(x => x.size > 0));
});

test('removing a source folder keeps its videos and stops its syncing', async () => {
  library.watch(path.join(src, 'two'));
  const n = library.list().length;
  library.removeDir(src);
  assert.deepEqual((await library.overview()).watch, []);
  assert.equal(library.list().length, n);
  assert.ok(library.fileFor(byTitle('a').id));
});

test('a damaged library file is left alone', () => {
  const file = path.join(APP, 'library.json');
  fs.writeFileSync(file, '{ "dirs": [');
  assert.throws(() => library.addDir(src), { code: 'UNREADABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "dirs": [');
});
