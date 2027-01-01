// kashibox in IINA: star, tag or hide the video that is playing. The buttons on the video are overlay.html; the same actions are in
// the Plugin menu with shortcuts. What is known about a video, and every change, is kept by the kashibox server (/api/iina/video).
const { core, http, event, input, overlay, menu, playlist, preferences, mpv, utils } = iina;

let now = null;            // { f, size, base, v } of the file that is playing; v = the server's answer
let ready = false, chain = Promise.resolve(), last = '';
const lastAt = {};

const KASHIBOX = /^(https?:\/\/[^/]+)\/(data\/(Likes|Favorites|Following\/[^/]+)\/videos\/|api\/library\/videos\/)/;
const baseFor = f => { const m = KASHIBOX.exec(f); return m ? m[1] : /^https?:/i.test(f) ? '' : String(preferences.get('server') || '').trim().replace(/\/+$/, ''); };
const buttonsOn = () => { const b = preferences.get('buttons'); return b !== false && b !== 0 && b !== '0'; };

function paint() {
  if (!ready) return;
  overlay.postMessage('state', { v: (now && now.v) || null, buttons: buttonsOn() });
}
function ask(n, change) {
  const data = Object.assign({ f: n.f }, n.size ? { size: n.size } : {}, change || {});
  return http.post(n.base + '/api/iina/video', { headers: { 'Content-Type': 'application/json' }, data }).then(r => {
    if (!r.data || typeof r.data !== 'object') throw new Error('not kashibox');
    n.v = r.data;
    if (now === n) paint();
    return n.v;
  });
}
function look() {
  const f = String(core.status.url || '');
  now = f ? { f, size: Number(mpv.getNumber('file-size')) || 0, base: baseFor(f), v: null } : null;
  paint();
  if (now && now.base) ask(now).catch(() => {});       // no answer: IINA simply stays as it is
}

// One click can arrive twice, so the same action within a moment counts once. Changes go out one after the other.
function once(key) { const t = Date.now(), again = t - (lastAt[key] || 0) < 300; lastAt[key] = t; return !again; }
function act(key, change, done) {
  if (!once(key)) return;
  const n = now;
  if (!n) return;
  if (!n.base) { core.osd(/^https?:/i.test(n.f) ? 'Not a kashibox video' : 'Set the kashibox address in the plugin’s preferences'); return; }
  chain = chain.then(() => (n.v ? n.v : ask(n))).then(v => {
    if (!v.known && !v.addable) { core.osd('This video is not in kashibox'); return null; }
    const c = change(v);
    return c && ask(n, c).then(after => done(after, n));
  }).catch(e => { core.osd(e && e.statusCode ? 'kashibox could not save that' : 'kashibox did not answer'); });
}
const star = () => act('star', v => ({ star: !v.starred }), v => core.osd(v.starred ? 'Starred in kashibox' : 'Star removed'));
const tag = id => act('tag' + id, v => { const t = (v.tags || []).find(x => x.id === id); return t && { tag: id, on: !t.on }; },
  v => { const t = v.tags.find(x => x.id === id); if (t) core.osd((t.on ? 'Tagged: ' : 'Tag removed: ') + t.name); });
const hide = () => act('hide', v => ({ hide: !v.hidden }), (v, n) => {
  const go = v.hidden && now === n && playlist.count() > 1;
  core.osd(v.hidden ? 'Hidden in kashibox (file kept)' : 'Not hidden any more');
  if (go) playlist.playNext();
});
const add = () => act('add', () => ({ add: true }), () => core.osd('Added to your kashibox library'));
const show = () => { if (once('show') && now && now.v && now.v.known) utils.open(now.base + '/#v=' + now.v.id); };
const tags = () => {
  if (!once('tags')) return;
  if (!now || !now.v || (!now.v.known && !now.v.addable)) { core.osd('This video is not in kashibox'); return; }
  overlay.postMessage('tags', {});
};

event.on('iina.window-loaded', () => overlay.loadFile('overlay.html'));
event.on('iina.plugin-overlay-loaded', () => {
  if (ready) return;                                     // other plugins' overlays announce themselves here too
  ready = true;
  overlay.onMessage('do', m => { ({ star, hide, show, add, tag: () => tag(String(m.id)) }[m.what] || (() => {}))(); });
  overlay.onMessage('ready', paint);
  overlay.setClickable(true);
  overlay.show();
  paint();
});
event.on('iina.file-loaded', look);
// a click on the picture is IINA's, but it wakes the buttons too (the page only hears the mouse in the active window)
input.onMouseDown(input.MOUSE, () => { if (ready) overlay.postMessage('wake', {}); return false; }, input.PRIORITY_LOW);

const item = (title, fn, key) => menu.addItem(menu.item(title, fn, key ? { keyBinding: key } : {}));
item('Star or unstar', star, 'Alt+s');
item('Tags…', tags, 'Alt+t');
item('Hide and play next', hide, 'Alt+h');
item('Show in kashibox', show, 'Alt+k');
item('Show or hide the buttons', () => { preferences.set('buttons', !buttonsOn()); preferences.sync(); paint(); });
