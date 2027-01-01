(function () {
  'use strict';


  // ═══════════════════════════════════════════════════════════════════════════
  // PERSISTENCE  (server-first with localStorage fallback)
  // ═══════════════════════════════════════════════════════════════════════════

  const STARS_KEY  = 'kashibox_stars_v1';
  const GROUPS_KEY = 'kashibox_groups_v1';
  const LEVELS_KEY = 'kashibox_levels_v1';
  const OLD_KEY    = 'kashibox_favorites_v1';

  // Browsers that saved data under the earlier names keep it: move it over once, then drop the old names
  (function migrateStorageNames() {
    try {
      [['myfavett_stars_v1', STARS_KEY], ['myfavett_groups_v1', GROUPS_KEY], ['myfavett_levels_v1', LEVELS_KEY], ['myfavett_favorites_v1', OLD_KEY]].forEach(([from, to]) => {
        const v = localStorage.getItem(from);
        if (v === null) return;
        if (localStorage.getItem(to) === null) localStorage.setItem(to, v);
        localStorage.removeItem(from);
      });
    } catch (_) {}
  })();

  let serverAvailable = false;
  let _syncTimer      = null;

  function loadStarsLocal() {
    try {
      const v = localStorage.getItem(STARS_KEY);
      if (v) return JSON.parse(v);
      const old = localStorage.getItem(OLD_KEY);
      if (old) {
        const d = JSON.parse(old);
        localStorage.setItem(STARS_KEY, JSON.stringify(d));
        localStorage.removeItem(OLD_KEY);
        return d;
      }
    } catch (_) {}
    return {};
  }

  function loadGroupsLocal()  {
    try { return JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]'); }
    catch (_) { return []; }
  }

  function loadLevelsLocal() {
    try { return JSON.parse(localStorage.getItem(LEVELS_KEY) || '{}'); }
    catch (_) { return {}; }
  }

  let _starsStamp = 0;   // bumped on every save of the stars, so cached answers about super stars can be refreshed
  function saveStarsLocal()  { _starsStamp++; try { localStorage.setItem(STARS_KEY,  JSON.stringify(stars));  } catch (_) {} }
  function saveGroupsLocal() { try { localStorage.setItem(GROUPS_KEY, JSON.stringify(groups)); } catch (_) {} }
  function saveLevelsLocal() { try { localStorage.setItem(LEVELS_KEY, JSON.stringify(levels)); } catch (_) {} }

  // ── Saving to the server without ever overwriting newer changes ─────────────────────────────────────
  // The server gives every version of stars.json a revision and refuses a save that was based on an older one. When that
  // happens the browser fetches the latest, merges (three-way: what this window last saw, what it has now, what the
  // server has now) and saves the merge. Additions made in any window survive; removals made here stay removed.
  let serverRev = null;      // revision this window's data is based on
  let baseSnap  = null;      // JSON of {stars, groups, levels} as last known to be on the server
  let _pushing  = false;
  let _pushAgain = false;
  let _dirty    = false;     // local changes not yet confirmed saved

  function stateSnap() { return JSON.stringify({ stars, groups, levels }); }

  // Pure function (also embedded into pop-out windows via toString, so it must not use anything outside itself).
  function merge3(base, local, theirs) {
    function jstr(x) { return JSON.stringify(x); }
    function mergeIds(b, l, t) {
      var bs = new Set(b || []), ls = new Set(l || []), out = (t || []).slice(), seen = new Set(out);
      (l || []).forEach(function (x) { if (!bs.has(x) && !seen.has(x)) { out.push(x); seen.add(x); } });   // added here
      return out.filter(function (x) { return !(bs.has(x) && !ls.has(x)); });                            // removed here
    }
    function mergeMap(b, l, t) {
      var out = {}, k;
      b = b || {}; l = l || {}; t = t || {};
      for (k in t) out[k] = t[k];
      for (k in l) { if (!(k in b) || jstr(l[k]) !== jstr(b[k])) out[k] = l[k]; }   // added or changed here
      for (k in b) { if (!(k in l)) delete out[k]; }                                  // removed here
      return out;
    }
    function byId(arr) { var m = {}; (arr || []).forEach(function (g) { m[g.id] = g; }); return m; }
    var bg = byId(base.groups), lg = byId(local.groups), tg = byId(theirs.groups), groups = [];
    (theirs.groups || []).forEach(function (t) {
      var l = lg[t.id], b = bg[t.id];
      if (!l) { if (!b) groups.push(t); return; }                  // not here: created elsewhere (keep) or deleted here (drop)
      groups.push({ id: t.id, name: b && l.name !== b.name ? l.name : t.name, videoIds: mergeIds(b && b.videoIds, l.videoIds, t.videoIds) });
    });
    (local.groups || []).forEach(function (l) { if (!tg[l.id] && !bg[l.id]) groups.push(l); });   // created here
    return { stars: mergeMap(base.stars, local.stars, theirs.stars), groups: groups, levels: mergeMap(base.levels, local.levels, theirs.levels) };
  }

  let _noteEl = null;
  function showSyncNote(text, warn) {
    if (!document.body) return;
    if (!_noteEl) {
      _noteEl = document.createElement('div');
      _noteEl.id = 'sp-sync-note';
      _noteEl.addEventListener('click', () => { _noteEl.style.display = 'none'; });
      document.body.appendChild(_noteEl);
    }
    _noteEl.textContent = text;
    _noteEl.className = warn ? 'warn' : '';
    _noteEl.style.display = 'block';
    clearTimeout(_noteEl._t);
    if (!warn) _noteEl._t = setTimeout(() => { _noteEl.style.display = 'none'; }, 5000);
  }
  function clearSaveWarning() { if (_noteEl && _noteEl.className === 'warn') _noteEl.style.display = 'none'; }

  function applyServerState(m, rev, serverData) {
    stars = m.stars; groups = m.groups; levels = m.levels;
    saveStarsLocal(); saveGroupsLocal(); saveLevelsLocal();
    serverRev = rev;
    baseSnap = JSON.stringify({ stars: serverData.stars || {}, groups: serverData.groups || [], levels: serverData.levels || {} });
    refreshToolButtons();
    if (starsTabActive) renderStarsView();
    if (typeof autotagTabActive !== 'undefined' && autotagTabActive) renderAutotagView();
    if (typeof listTabKind !== 'undefined' && listTabKind === 'library' && !selMode && !document.getElementById('sp-lib-modal')) renderListView();
  }

  async function reconcile() {
    try {
      const r = await fetch('/api/stars', { cache: 'no-store' });
      if (!r.ok) return false;
      const d = await r.json();
      const base = baseSnap ? JSON.parse(baseSnap) : { stars: {}, groups: [], levels: {} };
      const m = merge3(base, { stars, groups, levels }, { stars: d.stars || {}, groups: d.groups || [], levels: d.levels || {} });
      applyServerState(m, d.rev, d);
      showSyncNote('Your tags were updated in another window. Merged, nothing lost.');
      return true;
    } catch (_) { return false; }
  }

  async function pushState() {
    if (!serverAvailable) return;
    if (_pushing) { _pushAgain = true; return; }
    _pushing = true;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        let r;
        try {
          r = await fetch('/api/stars', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stars, groups, levels, rev: serverRev }),
          });
        } catch (_) { showSyncNote('Cannot reach the server. Your changes are kept in this tab and will be retried.', true); return; }
        if (r.ok) {
          const d = await r.json();
          serverRev = d.rev; baseSnap = stateSnap(); _dirty = false; clearSaveWarning();
          return;
        }
        if (r.status === 409 || r.status === 428) { if (!(await reconcile())) break; continue; }   // out of date: merge, then save the merge
        showSyncNote('The server could not save your changes (error ' + r.status + '). They are kept in this tab only: check the server\'s file permissions.', true);
        return;
      }
      showSyncNote('Could not save: the server keeps changing. Reload this page.', true);
    } finally {
      _pushing = false;
      if (_pushAgain) { _pushAgain = false; syncToServer(); }
    }
  }

  function syncToServer() {
    if (!serverAvailable) return;
    _dirty = true;
    clearTimeout(_syncTimer);
    _syncTimer = setTimeout(pushState, 300);
  }

  // Coming back to this window: pick up changes made elsewhere before the user acts on a stale view
  async function refreshFromServer() {
    if (!serverAvailable || _pushing || _dirty || document.hidden) return;
    try {
      const r = await fetch('/api/stars', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (d.rev === serverRev || _dirty || _pushing) return;
      const base = baseSnap ? JSON.parse(baseSnap) : { stars: {}, groups: [], levels: {} };
      applyServerState(merge3(base, { stars, groups, levels }, { stars: d.stars || {}, groups: d.groups || [], levels: d.levels || {} }), d.rev, d);
    } catch (_) {}
  }
  window.addEventListener('focus', refreshFromServer);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshFromServer(); });
  // A page left open beside IINA follows what is starred, tagged or hidden there (nothing is fetched but a small stamp until it changes)
  let elseStamp = null;
  setInterval(() => {
    if (document.hidden || isMobilePlayer() || !serverAvailable) return;
    fetch('/api/iina/stamp', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d) return;
      const was = elseStamp;
      elseStamp = d.stamp;
      if (!was) return;
      if (was[0] !== d.stamp[0]) refreshFromServer();
      if (was[1] !== d.stamp[1]) {
        const before = Object.keys(hidden).sort().join();
        fetch('/api/hidden', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(h => { if (h && h.hidden) { hidden = h.hidden; if (Object.keys(hidden).sort().join() !== before) afterHiddenChange(); } }).catch(() => {});
      }
    }).catch(() => {});
  }, 4000);

  function saveStars()  { saveStarsLocal();  syncToServer(); refreshToolButtons(); }
  function saveGroups() { saveGroupsLocal(); syncToServer(); refreshToolButtons(); }
  function saveLevels() { saveLevelsLocal(); syncToServer(); refreshToolButtons(); }

  let stars  = loadStarsLocal();
  let groups = loadGroupsLocal();

  // ── Hidden videos ───────────────────────────────────────────────────────────
  // Hiding only takes a video out of view: nothing is deleted, and it can be brought back. The list lives in
  // hidden.json on the server, so every device agrees. isHidden() is checked wherever a list of videos is built.
  let hidden = {};                                   // { "<video id>": <time hidden, ms> }
  const isHidden = id => Object.prototype.hasOwnProperty.call(hidden, String(id));
  const hiddenCount = () => Object.keys(hidden).length;
  const visibleOnly = list => (hiddenCount() ? list.filter(v => !isHidden(v.id)) : list);
  const HIDE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 6.1A10.9 10.9 0 0 1 12 6c5.5 0 9.5 4.6 10.5 6-.5.7-1.7 2.1-3.4 3.4M6.6 6.7C4.3 8.1 2.8 10.2 1.5 12c1 1.4 5 6 10.5 6 1.5 0 2.9-.4 4.1-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

  function postHidden(change) {
    return fetch('/api/hidden', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) })
      .then(r => { if (!r.ok) throw new Error('hidden ' + r.status); return r.json(); })
      .then(d => { if (d && d.hidden) hidden = d.hidden; return true; });
  }
  function loadHidden() {
    return fetch('/api/hidden', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null))
      .then(d => { if (d && d.hidden) { hidden = d.hidden; afterHiddenChange(); } }).catch(() => {});
  }
  function hideVideo(id) {
    id = String(id);
    if (isHidden(id)) return;
    hidden[id] = Date.now();
    afterHiddenChange();
    spToast('Video hidden', () => unhideVideos([id]));
    postHidden({ add: [id] }).catch(() => { delete hidden[id]; afterHiddenChange(); spToast('Could not hide it (the server did not answer)'); });
  }
  function unhideVideos(ids) {
    ids = ids.map(String).filter(isHidden);
    if (!ids.length) return Promise.resolve();
    const was = ids.map(id => [id, hidden[id]]);
    ids.forEach(id => { delete hidden[id]; });
    afterHiddenChange();
    return postHidden({ remove: ids }).catch(() => { was.forEach(([id, t]) => { hidden[id] = t; }); afterHiddenChange(); spToast('Could not unhide it (the server did not answer)'); });
  }
  function unhideAll() {
    const was = hidden;
    hidden = {};
    afterHiddenChange();
    return postHidden({ clear: true }).catch(() => { hidden = was; afterHiddenChange(); spToast('Could not unhide (the server did not answer)'); });
  }
  // Refresh whatever is on screen after the set of hidden videos changed
  function afterHiddenChange() {
    libAllMemo = null;
    try {
      if (listTabKind) renderListView();
      if (activeAuthorId) renderAuthorView();
      if (starsTabActive) renderStarsView();
      if (settingsTabActive) renderSettingsView();
    } catch (_) { /* a view that is not built yet */ }
  }
  loadHidden();
  let levels = loadLevelsLocal();

  // Migrate levels that were stored inside star objects (old format)
  Object.entries(stars).forEach(([id, s]) => {
    if (s.level != null && levels[id] == null) { levels[id] = s.level; }
  });
  saveLevelsLocal();

  // Attempt to load from server (async, upgrades data on success)
  (function initServerSync() {
    fetch('/api/stars').then(r => {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    }).then(data => {
      serverAvailable = true;
      serverRev = data.rev || null;
      baseSnap = JSON.stringify({ stars: data.stars || {}, groups: data.groups || [], levels: data.levels || {} });
      stars  = data.stars  || {};
      groups = data.groups || [];
      levels = data.levels || {};
      Object.entries(stars).forEach(([id, s]) => {
        if (s.level != null && levels[id] == null) { levels[id] = s.level; }
      });
      saveStarsLocal();
      saveGroupsLocal();
      saveLevelsLocal();
      if (starsTabActive) renderStarsView();
    }).catch(() => { /* no server — localStorage is fine */ });
  })();

  // Listen for changes broadcast from pop-out windows
  (() => {
    try {
      const ch = new BroadcastChannel('kashibox_popout');
      ch.onmessage = e => {
        const { s, g, l, base, openAuthor } = e.data || {};
        if (openAuthor) { openAuthorByName(openAuthor); try { window.focus(); } catch (_) {} }
        // A pop-out window sends its whole copy plus the copy it started from: merge only what it changed.
        // (Messages without a base come from an old pop-out and are ignored, so they cannot overwrite anything.)
        if (base && (s || g || l)) {
          const m = merge3(base, { stars: s || base.stars, groups: g || base.groups, levels: l || base.levels }, { stars, groups, levels });
          stars = m.stars; groups = m.groups; levels = m.levels;
          saveStarsLocal(); saveGroupsLocal(); saveLevelsLocal();
          refreshToolButtons();
          syncToServer();
        }
        if (starsTabActive) renderStarsView();
      };
    } catch (_) {}
  })();

  // ═══════════════════════════════════════════════════════════════════════════
  // HELPERS
  // ═══════════════════════════════════════════════════════════════════════════

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  // Toggle a video in/out of a named group (creates the group if it doesn't exist).
  // Returns true if the video is now IN the group.
  function toggleQuickGroup(videoId, groupName) {
    let g = groups.find(x => x.name === groupName);
    if (!g) { g = { id: uid(), name: groupName, videoIds: [] }; groups.push(g); }
    const idx = g.videoIds.indexOf(videoId);
    if (idx === -1) { g.videoIds.push(videoId); } else { g.videoIds.splice(idx, 1); }
    saveGroups();
    if (starsTabActive) renderStarsView();
    return g.videoIds.includes(videoId);
  }

  function inQuickGroup(videoId, groupName) {
    const g = groups.find(x => x.name === groupName);
    return g ? g.videoIds.includes(videoId) : false;
  }

  // ── "braces" tag: membership in the user's existing group named "braces" ──
  const BRACES_SVG = size =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">` +
    '<rect x="2" y="6" width="20" height="12" rx="5"/><path d="M7 6v12M12 6v12M17 6v12"/><path d="M2 12h20" stroke-width="1.3"/>' +
    '<g fill="currentColor" stroke="none"><rect x="3.4" y="10.9" width="2.2" height="2.2" rx=".5"/><rect x="8.4" y="10.9" width="2.2" height="2.2" rx=".5"/>' +
    '<rect x="13.4" y="10.9" width="2.2" height="2.2" rx=".5"/><rect x="18.4" y="10.9" width="2.2" height="2.2" rx=".5"/></g></svg>';

  function findBracesGroup() {
    return groups.find(g => String(g.name).trim().toLowerCase() === 'braces');
  }

  function inBraces(videoId) {
    const g = findBracesGroup();
    return g ? g.videoIds.includes(videoId) : false;
  }

  // Toggles the video in the braces group (the group is created only if it doesn't exist yet)
  function toggleBraces(videoId) {
    const g = findBracesGroup();
    return toggleQuickGroup(videoId, g ? g.name : 'braces');
  }

  // A braces button. Its video id lives in data-vid so one button can follow a changing video.
  function makeBracesBtn(className, videoId, iconSize) {
    const b = document.createElement('button');
    b.className = className + ' braces-btn';
    b.innerHTML = BRACES_SVG(iconSize);
    if (videoId) b.dataset.vid = videoId;
    b._refresh = () => {
      const on = inBraces(b.dataset.vid);
      b.classList.toggle('braces-on', on);
      b.title = on ? 'Remove from braces' : 'Add to braces';
    };
    b._refresh();
    b.addEventListener('click', e => {
      e.stopPropagation();
      e.preventDefault();
      if (b.dataset.vid) toggleBraces(b.dataset.vid);
    });
    return b;
  }

  function refreshToolButtons() {
    if (typeof libTouch === 'function') libTouch();
    document.querySelectorAll('.braces-btn, .thumb-tool').forEach(b => b._refresh && b._refresh());
  }

  // Right-center tool stack on a thumbnail (username page + stars grid): star, braces, group picker, level
  function buildThumbTools(videoId, coverSrc, authorName, desc) {
    const wrap = document.createElement('div');
    wrap.className = 'thumb-tools';
    const mk = cls => {
      const b = document.createElement('button');
      b.className = 'thumb-tool ' + cls;
      return b;
    };

    const star = mk('thumb-star');
    star._refresh = () => paintStarBtn(star, videoId, true);
    star._refresh();
    starGesture(star,
      () => { toggleStar(videoId, coverSrc, authorName, desc); star._refresh(); },
      () => { toggleSuperStar(videoId, coverSrc, authorName, desc); star._refresh(); });

    const braces = makeBracesBtn('thumb-tool', videoId, 16);

    const grp = mk('thumb-grp');
    grp.textContent = '⊕';
    grp.title = 'Add to group';
    grp.addEventListener('click', e => { e.stopPropagation(); showGroupPicker(grp, videoId); });

    const lvl = mk('thumb-lvl');
    lvl._refresh = () => {
      const n = levels[videoId];
      lvl.textContent = n != null ? String(n) : NUM_EMPTY;
      lvl.title = n != null ? numName() + ': ' + n : 'Set ' + numName();
      lvl.classList.toggle('on', n != null);
    };
    lvl._refresh();
    lvl.addEventListener('click', e => {
      e.stopPropagation();
      showLevelPicker(lvl, videoId, () => {
        lvl._refresh();
        if (starsTabActive) renderStarsView();
      });
    });

    const hide = mk('thumb-hide');
    hide.innerHTML = HIDE_SVG;
    hide.title = 'Hide this video';
    hide.addEventListener('click', e => { e.stopPropagation(); hideVideo(videoId); });

    wrap.append(star, braces, grp, lvl, hide);
    return wrap;
  }

  // ── The ⋯ menu of a video, the same everywhere ──
  // Opens the folder a video is in: a folder of the Library, Likes, Favorites, or the followed account's page
  function showVideoFolder(id) {
    if (!LIB_ID.test(id)) {
      const dir = videoDirFor(id);
      closeVideoOverlay();
      if (dir.startsWith('Following/')) {
        const aid = dir.slice(10), a = _dbCache && _dbCache.authors[aid];
        showAuthorTab(aid, (a && a.uniqueIds && a.uniqueIds[0]) || aid);
      } else libReveal({ src: dir === 'Favorites' ? 'bookmarked' : 'likes', dir: '' }, id);
      return;
    }
    const v = libKnown.get(id);
    if (!v || !v.path) { spToast('That video is not in your Library any more.'); return; }
    const dir = libDirOf(v.path);
    const open = () => { closeVideoOverlay(); libReveal({ src: 'dir', dir, deep: false, show: 'all' }, id); };
    if (libInfo && libInfo.dirs.some(d => libUnder(v.path, d))) { open(); return; }
    if (!libConfirm('This video\u2019s folder is not in your Library\u2019s list of folders yet. Add it so you can open it?')) return;
    libPost({ addDir: dir }).then(r => { if (r.error) { spToast(r.error); return null; } return loadLibrary(true).then(open); });
  }
  // null when there is nowhere to go (the folder is the one on screen)
  function videoFolderItem(id) {
    if (!LIB_ID.test(id)) {
      const dir = videoDirFor(id);
      return [dir === 'Likes' ? 'Show in Likes' : dir === 'Favorites' ? 'Show in Favorites' : 'Show in the account\u2019s folder', () => showVideoFolder(id)];
    }
    const v = libKnown.get(id);
    if (!v || !v.path || (listTabKind === 'library' && libView.src === 'dir' && !libView.deep && libView.dir === libDirOf(v.path) && !document.querySelector('.overlay-video'))) return null;
    return ['Show in its folder', () => showVideoFolder(id)];
  }
  // Playing in IINA: the server makes a playlist of the videos, IINA opens it by its own link (iina://)
  const ON_MAC = /Mac/.test(navigator.platform || '') && !(navigator.maxTouchPoints > 0);
  function playInIina(list) {
    const items = list.slice(0, 2000).map(v => ({ path: new URL(v.videoPath, location.href).pathname, title: [v.authorName && '@' + v.authorName, v.desc].filter(Boolean).join(' \u00b7 ') }));
    fetch('/api/iina/list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ origin: location.origin, items: items.map(x => ({ path: decodeURIComponent(x.path), title: x.title })) }) })
      .then(r => r.json()).then(d => {
        if (!d.url) throw new Error('no list');
        const a = el('a'); a.href = 'iina://open?url=' + encodeURIComponent(d.url); a.click();
      }).catch(() => spToast('IINA could not be started (the server did not answer)'));
  }
  // What a click on this thumbnail would play, without playing it: { idx, list }
  let overlayGrab = null;
  function cardList(card) {
    const cover = card && card.querySelector('.stars-grid-cover');
    if (!cover) return null;
    let got = null;
    overlayGrab = (idx, list) => { got = { idx: Math.max(0, idx), list }; };
    try { cover.click(); } finally { overlayGrab = null; }
    return got;
  }
  function playItems(card) {
    const g = !selMode && !isMobilePlayer() && cardList(card);
    if (!g || !g.list[g.idx]) return [];
    const rest = g.list.slice(g.idx);
    return [...(ON_MAC ? [['Play in IINA', () => playInIina(rest.slice(0, 1))]] : []), ...(ON_MAC && rest.length > 1 ? [['Play all from here in IINA', () => playInIina(rest)]] : []),
      ['Pop-out player', () => popoutPlayer(g.list, g.idx)]];
  }
  // A right-click on a thumbnail opens its \u22ef menu at the pointer
  document.addEventListener('contextmenu', e => {
    const card = e.target.closest && e.target.closest('.stars-grid-card'), more = card && card.querySelector('.lib-more');
    if (!card || selMode || isMobilePlayer() || (e.pointerType && e.pointerType !== 'mouse') || !e.target.closest('.stars-grid-cover')) return;
    const at = { closest: () => card, getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }) };
    e.preventDefault();
    if (more) { menuAt = at; try { more.click(); } finally { menuAt = null; } }
    else { const items = playItems(card); if (items.length) libMenu(at, items); }
  });
  let menuAt = null;
  function videoMenu(anchor, id, more) {
    const folder = videoFolderItem(id);
    anchor = menuAt || anchor;
    libMenu(anchor, [...playItems(anchor.closest('.stars-grid-card')), ...(folder ? [folder] : []), ['Tags\u2026', () => showBulkTagger([id])],
      ...(LIB_ID.test(id) ? [['Username\u2026', () => showUsernameDialog({ ids: [id] })]] : []), ...(more || [])]);
  }
  // The row under a thumbnail: who it is by, and the ⋯ menu
  function videoCardRow(id, authorName) {
    const row = el('div', 'lib-card-row');
    if (authorName) { const a = el('div', 'stars-grid-author'); setAuthorLink(a, authorName); row.appendChild(a); }
    row.appendChild(btn('lib-more', '⋯', e => { e.stopPropagation(); videoMenu(e.currentTarget, id); }, 'More'));
    return row;
  }

  function getVideoIdFromSrc(src) {
    const m = src && src.match(/covers\/(\d+|l[0-9a-f]{12})\.jpg/);
    return m ? m[1] : null;
  }

  function getVideoPath(coverSrc) {
    return coverSrc.replace('/covers/', '/videos/').replace(/\.jpg$/, '.mp4');
  }

  // The archive database (db_*.js) is read straight from the files, once, and kept here.
  let _dbCache = null, _dbLoading = false, _dbFailed = false;

  async function loadArchiveDb() {
    // required: needed for names/descriptions; optional: only used to locate an author's files
    const files = [
      ['videos', 'db_videos.js', true], ['authors', 'db_authors.js', true],
      ['videoDescriptions', 'db_texts.js', true],
      ['likes', 'db_likes.js', false], ['bookmarked', 'db_bookmarked.js', false],
      ['following', 'db_following.js', false],
    ];
    const out = {};
    // all the files at once; a missing optional one is skipped, a missing required one fails the whole load
    await Promise.all(files.map(async ([key, file, required]) => {
      try {
        out[key] = await readDbFile(file);
      } catch (e) {
        if (required) throw e;
        console.warn('[starplayer] optional db file unavailable:', file, e);
      }
    }));
    if (out.likes && out.likes.likes) out.likes = out.likes.likes;
    return out;
  }

  async function readDbFile(file) {
    const text = await (await fetch('data/.appdata/' + file)).text();
    const b64 = text.match(/_base64\s*=\s*"([^"]+)"/);
    let json;
    if (b64) {
      // let the browser decode the base64 natively (about twice as fast as a JS loop, and off the main thread)
      const blob = await (await fetch('data:application/octet-stream;base64,' + b64[1])).blob();
      json = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
    } else {
      const raw = text.match(/String\.raw`([\s\S]*)`/);
      if (!raw) throw new Error('unrecognised format: ' + file);
      json = raw[1].replace(/背𓄹剃/g, '`').replace(/⑀⦃/g, '${');
    }
    return JSON.parse(json);
  }

  let _dbPromise = null;
  function archiveDbPromise() {
    if (!_dbPromise) {
      _dbLoading = true;
      _dbPromise = loadArchiveDb()
        .then(d => {
          _dbCache = d;
          if (starsTabActive) renderStarsView();
          if (autotagTabActive) renderAutotagView();
          if (scoutTabActive) renderScoutView();
          return d;
        })
        .catch(e => { _dbFailed = true; console.warn('[starplayer] archive db load failed', e); throw e; })
        .finally(() => { _dbLoading = false; });
    }
    return _dbPromise;
  }

  function ensureArchiveDb() {
    if (_dbCache || _dbLoading || _dbFailed) return;
    archiveDbPromise().catch(() => {});
  }

  function getVideoInfo(videoId) {
    const id = String(videoId);
    if (LIB_ID.test(id)) { const v = libKnown.get(id); return { desc: v ? v.desc : '', authorName: v ? v.authorName : '' }; }
    const data = _dbCache;
    if (!data) { ensureArchiveDb(); return { desc: '', authorName: '' }; }

    const desc = (data.videoDescriptions[id] || data.videoDescriptions[videoId]) || '';
    const v    = data.videos[id] || data.videos[videoId];
    const a    = v && data.authors && data.authors[v.authorId];
    const authorName = (a && a.uniqueIds && a.uniqueIds[0]) || '';
    return { desc, authorName };
  }

  // Resolve a username to its author id (authors can have several past usernames)
  function authorIdForName(name) {
    const d = _dbCache;
    if (!d || !name) return null;
    const n = String(name).toLowerCase();
    for (const [id, a] of Object.entries(d.authors)) {
      if ((a.uniqueIds || []).some(u => String(u).toLowerCase() === n)) return id;
    }
    return libUsers().has(n) ? 'u:' + n : null;      // a username only library videos have
  }

  // Which folder holds a video's files: Likes, Favorites or Following/<author>? Falls back to Likes.
  let _dirIndex = null;
  function videoDirFor(id) {
    const d = _dbCache;
    if (!d) return 'Likes';
    if (!_dirIndex || _dirIndex.src !== d) {
      const idx = {
        src: d,
        likes: new Set((d.likes && d.likes.downloaded) || []),
        marks: new Set((d.bookmarked && d.bookmarked.downloaded) || []),
        following: new Map(),
      };
      Object.entries((d.following && d.following.authorItems) || {}).forEach(([aid, it]) => {
        [...(it.inFolder || []), ...(it.disappeared || [])].forEach(v => idx.following.set(v, aid));
      });
      _dirIndex = idx;
    }
    if (_dirIndex.likes.has(id)) return 'Likes';
    if (_dirIndex.marks.has(id)) return 'Favorites';
    if (_dirIndex.following.has(id)) return 'Following/' + _dirIndex.following.get(id);
    return 'Likes';
  }

  function coverSrcFor(id) { return LIB_ID.test(id) ? `api/library/covers/${id}.jpg` : `data/${videoDirFor(id)}/covers/${id}.jpg`; }

  // Videos that are in the archive but gone from the official lists, newest download first.
  // A video counts as disappeared when it is downloaded but not in the official list.
  let _disappearedCache = null;
  function disappearedIds() {
    const d = _dbCache;
    if (!d) return [];
    if (_disappearedCache && _disappearedCache.src === d) return _disappearedCache.ids;
    const known = id => { const v = d.videos[id]; return Boolean(v && d.authors[v.authorId]); };
    const out = [];
    const seen = new Set();
    const add = id => { if (!seen.has(id) && known(id)) { seen.add(id); out.push(id); } };
    // Without an official list every download would look "disappeared", so skip a missing or empty one
    const gone = src => {
      const official = src && src.officialList;
      if (!Array.isArray(official) || !official.length) return [];
      const set = new Set(official);
      return [...(src.downloaded || [])].filter(id => !set.has(id)).reverse();
    };
    gone(d.likes).forEach(add);
    gone(d.bookmarked).forEach(add);
    Object.values((d.following && d.following.authorItems) || {}).forEach(it => (it.disappeared || []).forEach(add));
    _disappearedCache = { src: d, ids: out };
    return out;
  }

  // Every downloaded video by this author, newest first, with the folder it lives in
  function authorVideos(authorId) {
    if (String(authorId).startsWith('u:')) return libVideosBy([String(authorId).slice(2)]);
    const d = _dbCache;
    if (!d) return [];
    const likes = new Set((d.likes && d.likes.downloaded) || []);
    const marks = new Set((d.bookmarked && d.bookmarked.downloaded) || []);
    const fi    = d.following && d.following.authorItems && d.following.authorItems[authorId];
    const fol   = new Set([...((fi && fi.inFolder) || []), ...((fi && fi.disappeared) || [])]);
    const a     = d.authors[authorId];
    const name  = (a && a.uniqueIds && a.uniqueIds[0]) || '';
    const out = [];
    for (const [id, v] of Object.entries(d.videos)) {
      if (v.authorId !== authorId || isHidden(id)) continue;
      const dir = likes.has(id) ? 'Likes' : marks.has(id) ? 'Favorites' : fol.has(id) ? `Following/${authorId}` : null;
      if (!dir) continue;
      out.push({
        id, authorName: name, desc: d.videoDescriptions[id] || '', createTime: v.createTime || 0,
        coverSrc: `data/${dir}/covers/${id}.jpg`, videoPath: `data/${dir}/videos/${id}.mp4`,
      });
    }
    // library videos given one of this account's usernames follow the archive's
    return out.sort((x, y) => y.createTime - x.createTime).concat(libVideosBy((a && a.uniqueIds) || []));
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TOGGLE STAR
  // ═══════════════════════════════════════════════════════════════════════════

  // ── Super stars ────────────────────────────────────────────────────────────
  // A star can be upgraded to a super star (stars[id].super = true): shown as a blue sparkle star, collected in its own
  // Stars category, and its creator is lifted to the top of the Following page. Long-press a star to flip it.
  const SUPER_STAR_SVG = (size) =>
    '<svg viewBox="0 0 24 24"' + (size ? ' width="' + size + '" height="' + size + '"' : '') + ' aria-hidden="true">' +
    '<path fill="#4fc3f7" d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>' +
    '<path fill="#e6f7ff" d="M20 .6l.8 2L22.8 3.4l-2 .8L20 6.2l-.8-2-2-.8 2-.8z"/>' +
    '<path fill="#e6f7ff" d="M4.3 14.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z"/></svg>';
  // The star you actually picked is the same sparkle star in rainbow colours (each copy needs its own gradient id)
  let _gradN = 0;
  const ORIGIN_STAR_SVG = (size) => {
    const g = 'spg' + (++_gradN);
    return '<svg viewBox="0 0 24 24"' + (size ? ' width="' + size + '" height="' + size + '"' : '') + ' aria-hidden="true">' +
      '<defs><linearGradient id="' + g + '" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#ff5f6d"/><stop offset=".28" stop-color="#ffc371"/><stop offset=".52" stop-color="#7bed9f"/>' +
      '<stop offset=".76" stop-color="#4fc3f7"/><stop offset="1" stop-color="#b388ff"/></linearGradient></defs>' +
      '<path fill="url(#' + g + ')" d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>' +
      '<path fill="#fff6b8" d="M20 .6l.8 2L22.8 3.4l-2 .8L20 6.2l-.8-2-2-.8 2-.8z"/>' +
      '<path fill="#c8f7ff" d="M4.3 14.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z"/></svg>';
  };

  // 'origin' = a video you super-starred; 'inherited' = any other video by an account that has one; otherwise null
  let _superMemo = null;
  function superAuthorSet() {
    if (_superMemo && _superMemo.stamp === _starsStamp && _superMemo.db === _dbCache) return _superMemo.set;
    const set = new Set(), d = _dbCache;
    if (d) for (const id in stars) { if (stars[id].super) { const v = d.videos[id]; if (v) set.add(String(v.authorId)); } }
    _superMemo = { stamp: _starsStamp, db: _dbCache, set };
    return set;
  }
  function superState(id) {
    if (stars[id] && stars[id].super) return 'origin';
    const d = _dbCache, v = d && d.videos[id];
    return v && superAuthorSet().has(String(v.authorId)) ? 'inherited' : null;
  }

  // Tap and long-press on a star button: the tap does onTap, holding for about half a second does onHold
  function starGesture(btn, onTap, onHold) {
    let timer = null, held = false, sx = 0, sy = 0;
    // Touch and pointer events both start the hold (whichever arrives first wins). A pointercancel does not end it:
    // iOS can send one in the middle of a long press even though the finger is still down; touchend/touchcancel end it.
    const start = (x, y) => {
      if (timer) return;
      held = false; sx = x; sy = y;
      timer = setTimeout(() => { timer = null; held = true; try { navigator.vibrate && navigator.vibrate(15); } catch (_) {} onHold(); }, 450);
    };
    const cancel = () => { clearTimeout(timer); timer = null; };
    btn.addEventListener('pointerdown', e => start(e.clientX, e.clientY));
    btn.addEventListener('touchstart', e => { const t = e.touches[0]; start(t.clientX, t.clientY); }, { passive: true });
    btn.addEventListener('touchmove', e => { const t = e.touches[0]; if (Math.hypot(t.clientX - sx, t.clientY - sy) > 16) cancel(); }, { passive: true });
    ['pointerup', 'touchend', 'touchcancel', 'mouseleave'].forEach(t => btn.addEventListener(t, cancel, { passive: true }));
    btn.addEventListener('click', e => { e.stopPropagation(); if (held) { held = false; return; } onTap(e); });
    btn.addEventListener('contextmenu', e => e.preventDefault());
  }

  function toggleSuperStar(videoId, coverSrc, authorName, desc) {
    if (!stars[videoId]) toggleStar(videoId, coverSrc, authorName, desc);   // a super star is always a star too
    const st = stars[videoId];
    if (!st) return false;
    if (st.super) delete st.super; else st.super = true;
    saveStars();
    afterStarChange();
    return Boolean(st.super);
  }

  function afterStarChange() {
    refreshToolButtons();
    if (starsTabActive) renderStarsView();
    if (listTabKind === 'following') renderListView();   // the highlighted accounts may have changed
  }

  // Show the right glyph and colour on a star button: plain (hollow/filled), gold when starred, blue sparkle star on every
  // video of a super-star account, rainbow sparkle star on the video that was actually picked
  function paintStarBtn(btn, id, hollowWhenOff) {
    const st = stars[id], state = superState(id);
    btn.classList.toggle('active', Boolean(st));
    btn.classList.toggle('on', Boolean(st));
    btn.classList.toggle('super', state !== null);
    btn.classList.toggle('origin', state === 'origin');
    if (state === 'origin') { if (btn._glyph !== 'origin') { btn.innerHTML = ORIGIN_STAR_SVG(); btn._glyph = 'origin'; } }
    else if (state === 'inherited') { if (btn._glyph !== 'inherited') { btn.innerHTML = SUPER_STAR_SVG(); btn._glyph = 'inherited'; } }
    else { btn._glyph = 'text'; btn.textContent = st ? '★' : (hollowWhenOff ? '☆' : '★'); }
    btn.title = state === 'origin' ? 'Super star: the video you picked (tap to remove the star, hold to make it a normal star)'
      : state === 'inherited' ? 'Super star: this creator has a super-starred video (hold to make this one a super star too)'
      : st ? 'Remove from Stars (hold for a super star)' : 'Add to Stars (hold for a super star)';
  }

  function toggleStar(videoId, coverSrc, authorName, desc) {
    if (stars[videoId]) {
      delete stars[videoId];
    } else {
      if (!authorName || !desc) {
        const info = getVideoInfo(videoId);
        authorName = authorName || info.authorName;
        desc       = desc       || info.desc;
      }
      stars[videoId] = { id: videoId, coverSrc, authorName: authorName || '', desc: desc || '', added: Date.now() };
    }
    saveStars();
    afterStarChange();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STAR BUTTONS ON MAIN-LIST CARDS
  // ═══════════════════════════════════════════════════════════════════════════


  // ═══════════════════════════════════════════════════════════════════════════
  // OPEN VIDEO (from panel or Stars tab)
  // ═══════════════════════════════════════════════════════════════════════════

  function starItemToCtx(s) {
    const info = getVideoInfo(s.id);
    return {
      id: s.id,
      coverSrc: s.coverSrc,
      videoPath: getVideoPath(s.coverSrc),
      authorName: info.authorName || s.authorName || '',
      desc:       info.desc       || s.desc       || '',
    };
  }

  function openVideo(coverSrc) {
    const videoId = getVideoIdFromSrc(coverSrc);
    if (!videoId) return;
    // In stars view, use the exact rendered list so order and lvl-only entries match
    if (starsTabActive && starsContextItems.length > 0) {
      const ctx = getStarsContext();
      const idx = ctx.findIndex(v => v.id === videoId);
      openVideoOverlay(idx >= 0 ? idx : 0, ctx);
      return;
    }
    const s0 = stars[videoId];
    const contextList = [starItemToCtx(s0 || { id: videoId, coverSrc })];
    openVideoOverlay(0, contextList);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // VIDEO OVERLAY PLAYER
  // ═══════════════════════════════════════════════════════════════════════════

  let overlayEl      = null;
  let overlayCtx     = [];    // context list of { id, coverSrc, videoPath }
  let overlayIdx     = 0;
  let overlayVideo   = null;
  let overlayMuted   = true;

  function openVideoOverlay(startIdx, contextList) {
    if (overlayGrab) { overlayGrab(startIdx, contextList); return; }
    // On mobile route to the scroll-snap feed instead of the small overlay
    if (isMobilePlayer()) {
      const fromAuthor = authorViewOpen();
      if (activeMobileTab === 'home' && playerOpen && !playerReturnTab && playerViewEl && !homeStash) stashHomeFeed();
      playerReturnTab = fromAuthor ? '__author__'
                     : activeMobileTab === 'stars' ? 'stars'
                     : activeMobileTab === 'recents' ? 'recents'
                     : activeMobileTab === 'review' ? 'review'
                     : activeMobileTab === 'favs' ? 'favs'
                     : null;
      playerOpen = true;
      playerVideoList = contextList;
      playerColumnOffsets = [startIdx];
      document.querySelector('nav .player-tab')?.classList.add('active');
      if (!playerViewEl) {
        playerViewEl = document.createElement('div');
        playerViewEl.id = 'player-view';
        document.body.appendChild(playerViewEl);
      }
      playerViewEl.style.display = 'flex';
      playerViewEl.style.zIndex = fromAuthor ? '3600' : '';
      setPreviewsSuspended(true);
      renderMobilePlayerContent();
      if (playerReturnTab) navPush('player');
      return;
    }

    closeVideoOverlay();
    overlayCtx = contextList;
    overlayIdx = startIdx;
    overlayMuted = true;

    overlayEl = document.createElement('div');
    overlayEl.id = 'video-overlay';
    overlayEl.setAttribute('tabindex', '0');

    // Backdrop click closes
    overlayEl.addEventListener('click', e => {
      if (e.target === overlayEl) closeVideoOverlay();
    });

    // Top bar: position in the list on the left; pop out, sound and close on the right
    const top = document.createElement('div');
    top.className = 'overlay-topbar ov-fade';
    const count = document.createElement('div');
    count.className = 'overlay-counter';
    const tools = document.createElement('div');
    tools.className = 'overlay-tools';
    const mkTool = (cls, title, html, fn) => {
      const b = document.createElement('button');
      b.className = 'overlay-tool ' + cls; b.title = title; b.innerHTML = html;
      b.addEventListener('click', e => { e.stopPropagation(); fn(b); });
      tools.appendChild(b);
      return b;
    };
    mkTool('overlay-popout-btn', 'Open in a new window (P)', POPOUT_SVG, () => overlayPopOut());
    const topMute = mkTool('overlay-mute-btn', 'Sound (M)', muteIcon(overlayMuted), () => overlayToggleMute());
    mkTool('overlay-close', 'Close (Esc)', '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>', closeVideoOverlay);
    top.append(count, tools);
    overlayEl.appendChild(top);
    overlayEl._count = count;
    overlayEl._muteBtn = topMute;

    // Previous / next, at the sides
    ['prev', 'next'].forEach(k => {
      const b = document.createElement('button');
      b.className = 'overlay-arrow ov-fade overlay-arrow-' + k;
      b.title = k === 'prev' ? 'Previous (↑)' : 'Next (↓)';
      b.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="' + (k === 'prev' ? 'M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z' : 'M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z') + '"/></svg>';
      b.addEventListener('click', e => { e.stopPropagation(); navigateOverlay(k === 'prev' ? -1 : 1); });
      overlayEl.appendChild(b);
      overlayEl['_' + k] = b;
    });

    // The stage: sized to the video's own shape, as large as fits the window
    const content = document.createElement('div');
    content.id = 'video-overlay-content';
    overlayEl.appendChild(content);

    // Controls fade out while the mouse is still
    let idleTimer = null;
    const wake = () => {
      overlayEl && overlayEl.classList.remove('idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (overlayEl && overlayVideo && !overlayVideo.paused && !document.querySelector('.picker, .sp-sheet')) overlayEl.classList.add('idle'); }, 2600);
    };
    overlayEl.addEventListener('mousemove', wake);
    overlayEl.addEventListener('mousedown', wake);
    overlayEl._wake = wake;
    overlayEl._stop = () => clearTimeout(idleTimer);
    const onResize = () => fitOverlayStage();
    window.addEventListener('resize', onResize);
    overlayEl._onResize = onResize;

    // Keyboard
    overlayEl.addEventListener('keydown', e => {
      wake();
      if (e.target && /^(input|textarea|select)$/i.test(e.target.tagName)) return;
      if (e.key === 'Escape') { closeVideoOverlay(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { navigateOverlay(1); return; }
      if (e.key === 'ArrowUp'   || e.key === 'ArrowLeft')  { navigateOverlay(-1); return; }
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); overlayVideo && (overlayVideo.paused ? overlayVideo.play().catch(() => {}) : overlayVideo.pause()); return; }
      if (e.key === 'm') { overlayToggleMute(); return; }
      if (e.key === 'p') { overlayPopOut(); return; }
    });

    // Swipe / tap (mobile)
    let _sy = 0;
    overlayEl.addEventListener('touchstart', e => { _sy = e.touches[0].clientY; }, { passive: true });
    overlayEl.addEventListener('touchend', e => {
      const dy = _sy - e.changedTouches[0].clientY;
      if (Math.abs(dy) < 50) {
        // tap — toggle play/pause
        if (overlayVideo) overlayVideo.paused ? overlayVideo.play().catch(() => {}) : overlayVideo.pause();
        return;
      }
      navigateOverlay(dy > 0 ? 1 : -1);
    }, { passive: true });

    document.body.appendChild(overlayEl);
    setPreviewsSuspended(true);
    renderOverlayContent();
    overlayEl.focus();
  }

  function closeVideoOverlay() {
    if (!overlayEl) return;
    if (overlayVideo) { overlayVideo.pause(); overlayVideo.src = ''; }
    if (overlayEl._onResize) window.removeEventListener('resize', overlayEl._onResize);
    if (overlayEl._stop) overlayEl._stop();
    overlayEl.remove();
    overlayEl = null;
    overlayVideo = null;
    overlayCtx = [];
    setPreviewsSuspended(false);
    // If player tab was active, deactivate it
    if (playerOpen) {
      playerOpen = false;
      document.querySelector('nav .player-tab')?.classList.remove('active');
    }
  }

  function navigateOverlay(dir) {
    const next = overlayIdx + dir;
    if (next < 0 || next >= overlayCtx.length) return;
    overlayIdx = next;
    renderOverlayContent();
  }

  const POPOUT_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>';

  // Size the stage to the video's own shape, as large as the window allows (room is left for the side arrows and the top bar)
  function fitOverlayStage(w, h) {
    if (!overlayEl) return;
    const content = overlayEl.querySelector('#video-overlay-content');
    if (!content) return;
    if (w && h) overlayEl._dim = { w, h };
    const d = overlayEl._dim || { w: 9, h: 16 };
    const side = window.innerWidth < 900 ? 16 : 84;
    const aw = Math.max(200, window.innerWidth - 2 * side), ah = Math.max(200, window.innerHeight - 2 * 56);
    const k = Math.min(aw / d.w, ah / d.h);
    content.style.width = Math.round(d.w * k) + 'px';
    content.style.height = Math.round(d.h * k) + 'px';
  }

  function overlayToggleMute() {
    overlayMuted = !overlayMuted;
    if (overlayVideo) overlayVideo.muted = overlayMuted;
    if (overlayEl && overlayEl._muteBtn) overlayEl._muteBtn.innerHTML = muteIcon(overlayMuted);
  }

  // Open the video that is showing in its own window, shaped like the video
  function overlayPopOut() {
    if (!overlayEl) return;
    const list = overlayCtx, idx = overlayIdx, dim = overlayEl._dim;
    closeVideoOverlay();
    popoutPlayer(list, idx, dim);
  }

  function renderOverlayContent() {
    if (!overlayEl) return;
    const content = overlayEl.querySelector('#video-overlay-content');
    if (!content) return;

    // Pause old video
    if (overlayVideo) { overlayVideo.pause(); overlayVideo.src = ''; }
    content.innerHTML = '';

    const item = overlayCtx[overlayIdx];
    if (!item) return;

    const info = getVideoInfo(item.id);
    const authorName = info.authorName || item.authorName || '';
    const desc = info.desc || item.desc || '';

    if (overlayEl._count) overlayEl._count.textContent = overlayCtx.length > 1 ? `${overlayIdx + 1} / ${overlayCtx.length}` : '';
    if (overlayEl._prev) overlayEl._prev.disabled = overlayIdx <= 0;
    if (overlayEl._next) overlayEl._next.disabled = overlayIdx >= overlayCtx.length - 1;
    if (overlayEl._muteBtn) overlayEl._muteBtn.innerHTML = muteIcon(overlayMuted);
    overlayEl.classList.remove('idle');
    if (overlayEl._wake) overlayEl._wake();

    // The stage takes the cover's shape right away and the video's own once it is known
    fitOverlayStage();
    const probe = new Image();
    probe.onload = () => { if (overlayVideo === video && !video.videoWidth) fitOverlayStage(probe.naturalWidth, probe.naturalHeight); };
    probe.src = item.coverSrc;

    // Video
    const video = document.createElement('video');
    video.src = item.videoPath;
    video.muted = overlayMuted;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.poster = item.coverSrc;
    video.className = 'overlay-video';
    video.addEventListener('playing', () => { video.poster = ''; }, { once: true });
    video.addEventListener('loadedmetadata', () => fitOverlayStage(video.videoWidth, video.videoHeight));
    video.addEventListener('contextmenu', e => { e.preventDefault(); video.paused ? video.play().catch(() => {}) : video.pause(); });
    // a click on the picture pauses or resumes (touch screens use the tap handler on the overlay)
    video.addEventListener('pointerup', e => { if (e.pointerType === 'mouse' && e.button === 0) video.paused ? video.play().catch(() => {}) : video.pause(); });
    content.appendChild(video);
    overlayVideo = video;

    // Controls layer
    const controls = document.createElement('div');
    controls.className = 'overlay-controls-layer';

    // Right center: star, braces, number, group, hide
    const rightCenter = document.createElement('div');
    rightCenter.className = 'overlay-right-center ov-fade';

    const starBtn = document.createElement('button');
    starBtn.className = 'overlay-ctrl-btn overlay-star-btn';
    paintStarBtn(starBtn, item.id, false);
    starGesture(starBtn,
      () => { toggleStar(item.id, item.coverSrc, authorName, desc); paintStarBtn(starBtn, item.id, false); },
      () => { toggleSuperStar(item.id, item.coverSrc, authorName, desc); paintStarBtn(starBtn, item.id, false); });
    rightCenter.appendChild(starBtn);
    rightCenter.appendChild(makeBracesBtn('overlay-ctrl-btn overlay-braces-btn', item.id, 24));

    const lvlBtn = document.createElement('button');
    lvlBtn.className = 'overlay-ctrl-btn overlay-lvl-btn';
    lvlBtn.textContent = levels[item.id] != null ? String(levels[item.id]) : NUM_EMPTY;
    lvlBtn.addEventListener('click', e => {
      e.stopPropagation();
      showLevelPicker(lvlBtn, item.id, newLvl => {
        lvlBtn.textContent = newLvl != null ? String(newLvl) : NUM_EMPTY;
        if (starsTabActive) renderStarsView();
      });
    });
    rightCenter.appendChild(lvlBtn);

    const groupBtn = document.createElement('button');
    groupBtn.className = 'overlay-ctrl-btn overlay-group-btn';
    groupBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';
    groupBtn.addEventListener('click', e => { e.stopPropagation(); showGroupPicker(groupBtn, item.id); });
    rightCenter.appendChild(groupBtn);

    const hideBtn = document.createElement('button');
    hideBtn.className = 'overlay-ctrl-btn overlay-hide-btn';
    hideBtn.title = 'Hide this video';
    hideBtn.innerHTML = HIDE_SVG;
    hideBtn.addEventListener('click', e => { e.stopPropagation(); hideVideo(item.id); closeVideoOverlay(); });
    rightCenter.appendChild(hideBtn);
    rightCenter.appendChild(btn('overlay-ctrl-btn overlay-more-btn', '⋯', e => { e.stopPropagation(); videoMenu(e.currentTarget, item.id); }, 'More'));
    if (genEnabled) {
      const genBtn = document.createElement('button');
      genBtn.className = 'overlay-ctrl-btn overlay-gen-btn';
      genBtn.title = 'Generate a new video from this one';
      genBtn.innerHTML = GEN_SVG;
      genBtn.addEventListener('click', e => { e.stopPropagation(); showGenerateDialog(item.videoPath, () => video.currentTime); });
      rightCenter.appendChild(genBtn);
    }
    controls.appendChild(rightCenter);

    // Bottom-left: author + caption
    const meta = document.createElement('div');
    meta.className = 'overlay-meta ov-fade';
    if (authorName) {
      const authEl = document.createElement('div');
      authEl.className = 'overlay-author';
      setAuthorLink(authEl, authorName);
      meta.appendChild(authEl);
    }
    if (desc) {
      const capEl = document.createElement('div');
      capEl.className = 'overlay-caption';
      capEl.textContent = desc.length > 150 ? desc.slice(0, 150) + '…' : desc;
      meta.appendChild(capEl);
    }
    controls.appendChild(meta);

    // Seek bar along the bottom edge: click or drag to scrub
    const seek = document.createElement('div');
    seek.className = 'overlay-seek';
    seek.innerHTML = '<div class="overlay-seek-track"><div class="overlay-seek-fill"></div></div><div class="overlay-seek-time"></div>';
    const fill = seek.querySelector('.overlay-seek-fill'), timeEl = seek.querySelector('.overlay-seek-time');
    const fmt = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    let scrubbing = false;
    const paintSeek = () => {
      const d = video.duration;
      if (!d || !isFinite(d)) { fill.style.width = '0%'; timeEl.textContent = ''; return; }
      fill.style.width = (Math.min(1, video.currentTime / d) * 100) + '%';
      timeEl.textContent = `${fmt(video.currentTime)} / ${fmt(d)}`;
    };
    const scrubTo = x => {
      const d = video.duration;
      if (!d || !isFinite(d)) return;
      const r = seek.getBoundingClientRect();
      video.currentTime = Math.max(0, Math.min(1, (x - r.left) / (r.width || 1))) * d;
      paintSeek();
    };
    seek.addEventListener('pointerdown', e => { e.stopPropagation(); scrubbing = true; seek.classList.add('scrubbing'); try { seek.setPointerCapture(e.pointerId); } catch (_) {} scrubTo(e.clientX); });
    seek.addEventListener('pointermove', e => { if (scrubbing) scrubTo(e.clientX); });
    const endScrub = () => { scrubbing = false; seek.classList.remove('scrubbing'); };
    seek.addEventListener('pointerup', endScrub);
    seek.addEventListener('pointercancel', endScrub);
    seek.addEventListener('click', e => e.stopPropagation());
    controls.appendChild(seek);
    (function seekLoop() { if (!video.isConnected) return; paintSeek(); requestAnimationFrame(seekLoop); })();

    content.appendChild(controls);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GRID PREVIEWS — hover/play-all thumbnails and a size slider (stars + author pages)
  // ═══════════════════════════════════════════════════════════════════════════

  let gridPlayAll = false;        // play every thumbnail near the viewport
  let previewsSuspended = false;  // paused while a full-screen player is open
  const canHover = typeof matchMedia === 'function' && matchMedia('(hover: hover)').matches;
  const THUMB_DEFAULTS = { stars: 110, 'stars-m': 85, author: 220, 'author-m': 160, autotag: 150, 'autotag-m': 150, likes: 220, 'likes-m': 160, favs: 220, 'favs-m': 160, library: 190, 'library-m': 160 };

  function thumbKey(page) { return isMobilePlayer() ? page + '-m' : page; }

  function loadThumbSize(key) {
    try {
      const v = parseInt(localStorage.getItem('sp_thumb_' + key), 10);
      if (v >= 60 && v <= 420) return v;
    } catch (_) {}
    return THUMB_DEFAULTS[key];
  }

  function saveThumbSize(key, px) {
    try { localStorage.setItem('sp_thumb_' + key, String(px)); } catch (_) {}
  }

  function applyThumbSize(grid, px) {
    grid.style.gridTemplateColumns = `repeat(auto-fill, minmax(${px}px, 1fr))`;
    grid.style.setProperty('--tool', Math.max(20, Math.min(32, Math.round(px * 0.15))) + 'px');
    // How many label bubbles fit under a thumbnail of this width
    grid.dataset.cap = String(px < 80 ? 1 : px < 120 ? 2 : px < 170 ? 3 : px < 230 ? 4 : 5);
  }

  // ── Sort order for the stars, username and review grids ──────────────────
  // Latest/Oldest use the video's post date, Popular its like count; the Stars grid also offers Newest (when it was starred). The review page also offers
  // "Best match", which keeps the order the model ranked its suggestions in.
  // The Stars grid in AI mode has its own remembered sort (default: best match)
  function sortPage(page) { return page === 'stars' && labelMode === 'ai' ? 'stars-ai' : page; }

  function sortOptions(page) {
    page = sortPage(page);
    const opts = [['latest', 'Latest'], ['popular', 'Popular'], ['oldest', 'Oldest']];
    if (page === 'stars') return [['newest', 'Newest'], ...opts];   // Newest = the most recently starred first
    if (page === 'library') return [['recent', 'Added'], ['latest', 'Newest'], ['oldest', 'Oldest'], ['name', 'Name'], ['size', 'Size']];
    if (page === 'likes' || page === 'favs') return [['recent', 'Added'], ...opts];
    return page === 'autotag' || page === 'stars-ai' ? [['score', 'Best match'], ...opts] : opts;
  }

  function getSort(page) {
    page = sortPage(page);
    const fallback = page === 'autotag' || page === 'stars-ai' ? 'score' : (page === 'likes' || page === 'favs' || page === 'library') ? 'recent' : 'latest';
    try {
      const v = localStorage.getItem('sp_sort_' + page);
      if (sortOptions(page).some(([k]) => k === v)) return v;
    } catch (_) {}
    return fallback;
  }

  function saveSort(page, mode) {
    page = sortPage(page);
    try { localStorage.setItem('sp_sort_' + page, mode); } catch (_) {}
  }

  // Returns a sorted copy of items ({ id, ... }). Videos with no data in the archive database go last.
  function sortVideos(items, page) {
    const mode = getSort(page);
    const d = _dbCache;
    if (mode === 'newest') {
      // Most recently starred first. A star remembers when it was added; older stars have no date, so they follow in the
      // order they were saved (later = newer), and videos that are not stars at all come last.
      const pos = new Map(); let n = 0;
      for (const id in stars) pos.set(id, n++);
      const rank = it => { const st = stars[it.id]; return !st ? -1 : typeof st.added === 'number' ? 1e13 + st.added : pos.get(String(it.id)); };
      return items.map((item, i) => ({ item, i, r: rank(item) })).sort((a, b) => (b.r - a.r) || (a.i - b.i)).map(k => k.item);
    }
    if (mode === 'score' || mode === 'recent' || !d) return items;
    const keyed = items.map((item, i) => {
      const v = d.videos[item.id];
      return { item, i, known: Boolean(v), t: v ? (v.createTime || 0) : 0, likes: v ? (v.diggCount || 0) : 0, plays: v ? (v.playCount || 0) : 0 };
    });
    keyed.sort((a, b) => {
      if (a.known !== b.known) return a.known ? -1 : 1;
      let r;
      if (mode === 'oldest') r = a.t - b.t;
      else if (mode === 'popular') r = (b.likes - a.likes) || (b.plays - a.plays) || (b.t - a.t);
      else r = b.t - a.t;
      return r || a.i - b.i;
    });
    return keyed.map(k => k.item);
  }

  // Mark a thumbnail as previewable and add mouse-over playback
  function attachPreview(cover, videoPath) {
    if (!videoPath || !/\/videos\/.+\.mp4$/.test(videoPath)) return;
    cover.classList.add('preview-cover');
    cover.dataset.video = videoPath;
    if (!canHover) return;
    cover.draggable = true;                     // drag a thumbnail out of the page: see the dragstart handler below
    cover.addEventListener('mouseenter', () => { cover._spHover = true;  syncCoverPlayback(cover); });
    cover.addEventListener('mouseleave', () => { cover._spHover = false; syncCoverPlayback(cover); });
  }

  // Dragging a thumbnail out of the page. Chrome and Edge drop the video file itself (DownloadURL) into a folder, the desktop or a
  // window that accepts files; every browser also carries the address (a link for a tab, a chat box or another kashibox window).
  document.addEventListener('dragstart', e => {
    const cover = e.target && e.target.closest ? e.target.closest('.preview-cover') : null;
    const rel = cover && cover.dataset.video;
    if (!rel || !e.dataTransfer) return;
    const abs = new URL(rel, location.href).href;
    const name = (rel.match(/([^/]+\.mp4)$/) || [])[1] || 'video.mp4';
    e.dataTransfer.effectAllowed = 'copy';
    libDrag = (selVideos.has(rel) ? [...selVideos] : [rel]).map(idOfVideoPath);      // for dropping on a tag in the Library
    if (selVideos.size > 1 && selVideos.has(rel)) {     // a browser drags only one file at a time: with several picked, carry their addresses
      const all = [...selVideos].map(r => new URL(r, location.href).href).join('\n');
      e.dataTransfer.setData('text/uri-list', all);
      e.dataTransfer.setData('text/plain', all);
      return;
    }
    e.dataTransfer.setData('DownloadURL', 'video/mp4:' + name + ':' + abs);
    e.dataTransfer.setData('text/uri-list', abs);
    e.dataTransfer.setData('text/plain', abs);
    const img = cover.querySelector('img');
    if (img) e.dataTransfer.setDragImage(img, Math.round(img.clientWidth / 2), Math.round(img.clientHeight / 2));
  }, true);

  document.addEventListener('dragend', () => { libDrag = null; });

  // Picking several thumbnails (desktop): Cmd/Ctrl-click toggles one, Shift-click picks a range, and once something is picked a plain click
  // toggles too. A bar offers Download (one file after another; a browser cannot drag many files out at once), Copy links and Clear.
  const selVideos = new Set();           // video paths (data-video), kept across re-renders
  let selAnchor = null, selBar = null, selTimer = null;
  let selMode = false;                   // the Library's Select button: plain clicks (and taps) pick
  const videoName = rel => (rel.match(/([^/]+\.mp4)$/) || [])[1] || 'video.mp4';

  function paintSelection() {
    document.querySelectorAll('.preview-cover').forEach(c => c.classList.toggle('sel', selVideos.has(c.dataset.video)));
    if (!selVideos.size) { if (selBar) { selBar.remove(); selBar = null; } return; }
    if (!selBar) {
      selBar = document.createElement('div'); selBar.id = 'sel-bar';
      const label = document.createElement('span'); label.className = 'sel-count';
      const btn = (text, fn, title, cls) => { const b = document.createElement('button'); b.textContent = text; b.title = title; if (cls) b.className = cls; b.addEventListener('click', fn); selBar.appendChild(b); };
      const ids = () => [...selVideos].map(idOfVideoPath);
      selBar.appendChild(label);
      btn('Tag…', () => showBulkTagger(ids()), 'Tag the picked videos');
      btn('Username…', () => showUsernameDialog({ ids: ids().filter(id => LIB_ID.test(id)) }), 'Give the picked videos a username', 'sel-lib');
      btn('Add to library', () => { const n = ids(); libEnsure(n).then(k => { selVideos.clear(); paintSelection(); spToast('Added ' + plural(k, 'video')); libReload(); }); }, 'Add the picked videos to your library', 'sel-out');
      btn('Remove', () => libRemove(ids()), 'Take the picked videos out of your library (the files stay)', 'sel-in');
      btn('Download', async () => {
        const list = [...selVideos];
        for (const rel of list) {
          const a = document.createElement('a'); a.href = rel; a.download = videoName(rel); document.body.appendChild(a); a.click(); a.remove();
          await new Promise(r => setTimeout(r, 400));
        }
        spToast('Downloading ' + list.length + ' video' + (list.length === 1 ? '' : 's'));
      }, 'Save the picked videos to your Downloads folder');
      btn('Copy links', () => {
        const text = [...selVideos].map(r => new URL(r, location.href).href).join('\n');
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => spToast('Links copied'), () => spToast('Could not copy'));
      }, 'Copy the addresses of the picked videos');
      btn('Clear', () => { selVideos.clear(); selAnchor = null; paintSelection(); }, 'Drop the selection (Esc)');
      document.body.appendChild(selBar);
    }
    selBar.querySelector('.sel-count').textContent = selVideos.size + ' selected';
    // username, add and remove are for library videos only
    let nLib = 0, nIn = 0;
    selVideos.forEach(rel => { const v = libKnown.get(idOfVideoPath(rel)); if (v) { nLib++; if (v.inLib) nIn++; } });
    selBar.querySelector('.sel-lib').hidden = !(nLib && nLib === selVideos.size);
    selBar.querySelector('.sel-out').hidden = !(nLib > nIn);
    selBar.querySelector('.sel-in').hidden = !(nIn && listTabKind === 'library');
  }

  {
    document.addEventListener('click', e => {
      if (!canHover && !selMode) return;
      const cover = e.target && e.target.closest ? e.target.closest('.preview-cover') : null;
      const rel = cover && cover.dataset.video;
      if (!rel || !(e.metaKey || e.ctrlKey || e.shiftKey || selVideos.size || selMode)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey && selAnchor && selAnchor.isConnected) {
        const grid = selAnchor.closest('.preview-grid') || selAnchor.parentElement;
        const all = [...grid.querySelectorAll('.preview-cover')];
        const a = all.indexOf(selAnchor), b = all.indexOf(cover);
        if (a >= 0 && b >= 0) all.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(c => selVideos.add(c.dataset.video));
        else selVideos.add(rel);
      } else {
        if (selVideos.has(rel)) selVideos.delete(rel); else selVideos.add(rel);
        selAnchor = cover;
      }
      paintSelection();
    }, true);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && selVideos.size && !(e.target && e.target.closest && e.target.closest('input, textarea, select'))) { selVideos.clear(); selAnchor = null; paintSelection(); }
    });
    // grids are rebuilt as you browse: re-mark what is still picked
    new MutationObserver(() => { if (selVideos.size) { clearTimeout(selTimer); selTimer = setTimeout(paintSelection, 150); } })
      .observe(document.body, { childList: true, subtree: true });
  }

  // Attach or release the preview <video> of one thumbnail
  function syncCoverPlayback(cover) {
    let vid = cover.querySelector('video.preview-video');
    const want = !previewsSuspended && (cover._spHover || (gridPlayAll && cover._spVisible));
    if (want) {
      if (vid) { vid.play().catch(() => {}); return; }
      const img = cover.querySelector('img');
      vid = document.createElement('video');
      vid.className = 'preview-video';
      vid.src = cover.dataset.video;
      vid.muted = true; vid.loop = true; vid.playsInline = true; vid.preload = 'auto';
      cover.insertBefore(vid, img ? img.nextSibling : cover.firstChild);
      cover.classList.add('is-playing');
      vid.play().catch(() => {});
    } else if (vid) {
      vid.pause(); vid.removeAttribute('src'); vid.load(); vid.remove();
      cover.classList.remove('is-playing');
    }
  }

  // Only thumbnails near the grid's viewport may hold a <video>, so a long list can't exhaust memory
  function observeGridPreviews(grid) {
    if (grid._spIO) grid._spIO.disconnect();
    grid._spIO = new IntersectionObserver(entries => {
      entries.forEach(e => { e.target._spVisible = e.isIntersecting; syncCoverPlayback(e.target); });
    }, { root: grid, rootMargin: '200px' });
    grid.querySelectorAll('.preview-cover').forEach(c => grid._spIO.observe(c));
  }

  function refreshPreviews(container) {
    if (container) container.querySelectorAll('.preview-cover').forEach(c => syncCoverPlayback(c));
  }

  // Drop every preview <video> under a container (before it is hidden or re-rendered)
  function releaseGridPreviews(container) {
    if (!container) return;
    container.querySelectorAll('.preview-grid').forEach(g => {
      if (g._spIO) { g._spIO.disconnect(); g._spIO = null; }
      if (g._fillIO) { g._fillIO.disconnect(); g._fillIO = null; }
    });
    container.querySelectorAll('.preview-cover').forEach(c => {
      c._spVisible = false; c._spHover = false; syncCoverPlayback(c);
    });
  }

  // Fill a grid in chunks as the user scrolls instead of building every card at once.
  // A category can hold tens of thousands of videos; makeCard(item, index) is only called for
  // the ones that get near the viewport.
  const GRID_CHUNK = window.innerWidth < 768 ? 24 : 60;   // phones: fewer decoded covers at a time
  function fillGrid(grid, items, makeCard) {
    let next = 0;
    const sentinel = document.createElement('div');
    sentinel.className = 'grid-sentinel';

    function addChunk() {
      const end = Math.min(next + GRID_CHUNK, items.length);
      const frag = document.createDocumentFragment();
      const cards = [];
      for (; next < end; next++) {
        const card = makeCard(items[next], next);
        cards.push(card);
        frag.appendChild(card);
      }
      grid.insertBefore(frag, sentinel.parentNode === grid ? sentinel : null);
      if (grid._spIO) cards.forEach(c => c.querySelectorAll('.preview-cover').forEach(cv => grid._spIO.observe(cv)));
      if (next >= items.length) {
        sentinel.remove();
        if (grid._fillIO) { grid._fillIO.disconnect(); grid._fillIO = null; }
      }
    }

    function pump() {
      while (next < items.length) {
        const g = grid.getBoundingClientRect(), s = sentinel.getBoundingClientRect();
        if (s.top > g.bottom + 800) break;
        addChunk();
      }
    }

    if (items.length > GRID_CHUNK) grid.appendChild(sentinel);
    addChunk();
    if (items.length <= GRID_CHUNK) return;
    grid._fillTo = target => { while (next < items.length && next < target) addChunk(); };
    grid._fillIO = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) pump();
    }, { root: grid, rootMargin: '800px' });
    grid._fillIO.observe(sentinel);
  }

  function setPreviewsSuspended(v) {
    if (previewsSuspended === v) return;
    previewsSuspended = v;
    refreshPreviews(starsViewEl);
    refreshPreviews(authorViewEl);
  }

  // Play-all button + thumbnail size slider shown in a page header
  function buildGridControls(page, grid, container) {
    const key = thumbKey(page);
    const wrap = document.createElement('div');
    wrap.className = 'grid-controls';

    const play = document.createElement('button');
    play.className = 'grid-playall';
    const refresh = () => {
      play.textContent = gridPlayAll ? '⏸' : '▶';
      play.title = gridPlayAll ? 'Stop playing thumbnails' : 'Play all thumbnails';
      play.classList.toggle('on', gridPlayAll);
    };
    refresh();
    play.addEventListener('click', e => {
      e.stopPropagation();
      gridPlayAll = !gridPlayAll;
      refresh();
      refreshPreviews(container);
    });

    const size = document.createElement('input');
    size.type = 'range';
    size.className = 'grid-size';
    size.min = '60'; size.max = '420'; size.step = '10';
    size.title = 'Thumbnail size';
    const start = loadThumbSize(key);
    size.value = String(start);
    applyThumbSize(grid, start);
    size.addEventListener('input', () => {
      const px = parseInt(size.value, 10);
      applyThumbSize(grid, px);
      saveThumbSize(key, px);
    });

    // One button per sort order, the selected one highlighted
    const sort = document.createElement('div');
    sort.className = 'grid-sort';
    sort.setAttribute('role', 'group');
    sort.title = 'Sort order';
    const current = getSort(page);
    sortOptions(page).forEach(([value, label]) => {
      const b = document.createElement('button');
      b.className = 'grid-sort-btn' + (value === current ? ' on' : '');
      b.textContent = label;
      b.setAttribute('aria-pressed', value === current ? 'true' : 'false');
      b.addEventListener('click', e => {
        e.stopPropagation();
        if (getSort(page) === value) return;
        saveSort(page, value);
        sort.querySelectorAll('.grid-sort-btn').forEach(x => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
        });
        if (page === 'stars') renderStarsView();
        else if (page === 'author') renderAuthorView();
        else if (page === 'autotag') renderAutotagView();
        else if (page === 'likes' || page === 'favs' || page === 'library') renderListView();
      });
      sort.appendChild(b);
    });

    wrap.append(play, size, sort);
    return wrap;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STARS TAB — NAV + CONTENT
  // ═══════════════════════════════════════════════════════════════════════════


  // ═══════════════════════════════════════════════════════════════════════════
  // LIBRARY PAGES — Likes, Favorites and Following, built from the archive database
  // ═══════════════════════════════════════════════════════════════════════════

  let listTabKind = null;      // 'likes' | 'bookmarked' | 'following' while one of the pages is showing
  let listViewEl  = null;
  let listQuery   = '';
  const listScope = { likes: 'official', bookmarked: 'official', following: 'with', library: 'all' };   // official | gone | all  (Following: with | everyone)
  const LIST_PAGES = {
    likes:      { title: 'Likes',     sort: 'likes' },
    bookmarked: { title: 'Favorites', sort: 'favs' },
    following:  { title: 'Following', sort: 'following' },
    library:    { title: 'Library',   sort: 'library' },   // videos from folders mounted into the container and more: see LIBRARY below
  };

  // Downloaded videos of a collection, newest first.
  //   'official'  what the platform still lists (the default Likes / Favorites view)
  //   'gone'      downloaded, but no longer in the official list
  //   'all'       the official ones first, then the gone ones
  function collectionItems(kind, mode) {
    const d = _dbCache;
    if (!d) return [];
    const src = kind === 'likes' ? d.likes : d.bookmarked;
    const dir = kind === 'likes' ? 'Likes' : 'Favorites';
    const have = new Set((src && src.downloaded) || []);
    const official = (src && src.officialList) || [];
    const inOfficial = new Set(official);
    mode = mode || 'all';
    if (mode === 'official' && !official.length) mode = 'all';   // no official list yet: show everything downloaded
    const order = [], seen = new Set();
    if (mode !== 'gone') official.forEach(id => { if (have.has(id) && !seen.has(id)) { seen.add(id); order.push(id); } });
    if (mode !== 'official') [...have].reverse().forEach(id => {
      if (seen.has(id) || (mode === 'gone' && (inOfficial.has(id) || !official.length))) return;
      seen.add(id); order.push(id);
    });
    const out = [];
    for (const id of order) {
      if (isHidden(id)) continue;
      const v = d.videos[id];
      if (!v) continue;
      const a = d.authors[v.authorId];
      out.push({
        id, authorName: (a && a.uniqueIds && a.uniqueIds[0]) || '', desc: d.videoDescriptions[id] || '', createTime: v.createTime || 0,
        coverSrc: `data/${dir}/covers/${id}.jpg`, videoPath: `data/${dir}/videos/${id}.mp4`,
      });
    }
    return out;
  }

  // Every downloaded video id (likes, favorites and followed accounts), computed once per database load
  let _dlSet = null;
  function downloadedSet() {
    const d = _dbCache;
    if (_dlSet && _dlSet.src === d) return _dlSet.set;
    const set = new Set([...((d.likes && d.likes.downloaded) || []), ...((d.bookmarked && d.bookmarked.downloaded) || [])]);
    Object.values((d.following && d.following.authorItems) || {}).forEach(it => [...(it.inFolder || []), ...(it.disappeared || [])].forEach(id => set.add(id)));
    _dlSet = { src: d, set };
    return set;
  }

  // The Super stars category: only the videos that were actually super-starred (a creator's other videos get the blue
  // icon, but do not appear here)
  function superVideoItems() {
    return Object.entries(stars).filter(([id, x]) => x.super && !isHidden(id)).map(([id, x]) => ({ ...x, id }));
  }

  // Downloaded videos per author, counted once per database load
  let _followCounts = null;
  function followCounts() {
    const d = _dbCache;
    if (_followCounts && _followCounts.src === d) return _followCounts.map;
    const have = downloadedSet();
    const map = new Map();
    have.forEach(id => { const v = d.videos[id]; if (v) map.set(v.authorId, (map.get(v.authorId) || 0) + 1); });
    _followCounts = { src: d, map };
    return map;
  }

  function followedAuthors() {
    const d = _dbCache;
    if (!d || !d.following) return [];
    const f = d.following;
    const counts = followCounts();
    const ids = new Set((f.officialAuthorList || []).map(x => (x && typeof x === 'object') ? (x.id || x.authorId || x.uid) : x).filter(Boolean).map(String));
    Object.keys(f.authorItems || {}).forEach(id => ids.add(id));
    const supers = superAuthorSet();
    return [...ids].map(id => {
      const a = d.authors[id] || {};
      return { id, name: (a.uniqueIds && a.uniqueIds[0]) || '', nick: (a.nicknames && a.nicknames[0]) || '', followers: a.followerCount || 0, videos: counts.get(id) || 0, super: supers.has(id) };
    });
  }

  function fmtCount(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return String(n);
  }

  function showListTab(kind) {
    if (!LIST_PAGES[kind]) return;
    const mobile = isMobilePlayer();
    if (settingsTabActive) hideSettingsView();
    // Already showing this page (e.g. coming back from a video): leave the scroll position alone
    if (listTabKind === kind && listViewEl && listViewEl.style.display !== 'none') { syncNavActive(); return; }
    if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
    if (logTabActive) hideLogView();
    if (activeAuthorId) hideAuthorView(false);
    if (starsTabActive) {
      starsTabActive = false;
      if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
    }
    if (!mobile) closePlayer();
    closeVideoOverlay();
    const main = document.querySelector('main');
    main?.style.setProperty('display', 'none');
    if (listTabKind !== kind) { listQuery = ''; }
    if (kind !== 'library' && selMode) { selMode = false; selVideos.clear(); paintSelection(); }      // the Select button belongs to the Library
    listTabKind = kind;
    if (!listViewEl) {
      listViewEl = document.createElement('div');
      listViewEl.id = 'list-view';
      if (main) main.parentNode.insertBefore(listViewEl, main); else document.body.appendChild(listViewEl);
    }
    listViewEl.style.display = 'flex';
    document.body.classList.add('sp-list-open');
    if (mobile) { activeMobileTab = 'favs'; updateMobileNavActive(); }
    if (kind === 'library') { openLibraryPage(); syncNavActive(); return; }
    archiveDbPromise().then(() => { if (listTabKind === kind) renderListView(); }).catch(() => {
      if (!listViewEl) return;
      listViewEl.innerHTML = '<div class="author-empty" style="padding:24px">No archive found yet. Once ttpull has downloaded something into this folder, it shows up here.</div>';
      ttpullStatus().then(st => {
        if (st && st.initialized === false && listViewEl && listTabKind === kind) {
          listViewEl.innerHTML = '<div class="author-empty" style="padding:24px">ttpull has not created the archive yet. Set DB_UPDATE=write on the ttpull container so it can create and update it.</div>';
        }
      });
    });
    renderListView();
    syncNavActive();
  }

  function hideListView() {
    if (listViewEl) { releaseGridPreviews(listViewEl); listViewEl.style.display = 'none'; }
    if (listTabKind === 'library' && selMode) { selMode = false; selVideos.clear(); paintSelection(); }
    listTabKind = null;
    document.body.classList.remove('sp-list-open');
    syncNavActive();
  }

  // Which nav tab is highlighted
  function syncNavActive() {
    const nav = document.querySelector('nav');
    if (!nav) return;
    const sel = activeAuthorId ? null
      : settingsTabActive ? '.settings-tab'
      : listTabKind ? ({ likes: '.likes', bookmarked: '.bookmarked', following: '.following', library: '.library-tab' })[listTabKind]
      : starsTabActive ? '.stars-tab' : logTabActive ? '.log-tab' : autotagTabActive ? '.autotag-tab' : scoutTabActive ? '.scout-tab' : null;
    ['.likes', '.bookmarked', '.following', '.library-tab', '.stars-tab', '.log-tab', '.autotag-tab', '.scout-tab', '.settings-tab'].forEach(x => {
      nav.querySelector(x)?.classList.toggle('active', x === sel);
    });
  }

  // phones reach all these pages from the one Archive tab
  function buildListSeg(kind) {
    const seg = document.createElement('div');
    seg.className = 'list-seg';
    Object.entries(LIST_PAGES).sort(([a], [b]) => (b === 'library') - (a === 'library')).forEach(([k, m]) => {      // the Library first
      const b = document.createElement('button');
      b.className = 'list-seg-btn' + (k === kind ? ' on' : '');
      b.textContent = m.title;
      b.addEventListener('click', () => { if (k !== listTabKind) { listTabKind = null; showListTab(k); } });
      seg.appendChild(b);
    });
    return seg;
  }
  function buildListGear() {
    const gear = document.createElement('button');
    gear.className = 'list-gear';
    gear.title = 'Settings';
    gear.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">' + GEAR_PATH + '</svg>';
    gear.addEventListener('click', () => showSettingsTab());
    return gear;
  }

  function renderListView() {
    if (!listViewEl || !listTabKind) return;
    if (listTabKind === 'library') { renderLibraryPage(); return; }
    const kind = listTabKind, meta = LIST_PAGES[kind];
    const following = kind === 'following';
    releaseGridPreviews(listViewEl);
    listViewEl.innerHTML = '';

    const grid = document.createElement('div');
    grid.id = 'list-grid';
    grid.classList.add('preview-grid');
    if (following) grid.classList.add('follow-grid');

    const header = document.createElement('div');
    header.id = 'list-view-header';
    const title = document.createElement('span');
    title.className = 'stars-main-title';
    title.textContent = meta.title;
    const count = document.createElement('span');
    count.className = 'stars-main-count';

    // scope: all / disappeared (Likes, Favorites); with videos / everyone (Following)
    const scope = document.createElement('div');
    scope.className = 'list-scope';
    const scopes = following ? [['with', 'With videos'], ['everyone', 'Everyone']] : [['official', 'Current'], ['gone', 'Disappeared'], ['all', 'All']];
    scopes.forEach(([v, label]) => {
      const b = document.createElement('button');
      b.className = 'list-scope-btn' + (listScope[kind] === v ? ' on' : '');
      b.textContent = label;
      b.addEventListener('click', () => { listScope[kind] = v; scope.querySelectorAll('.list-scope-btn').forEach(x => x.classList.toggle('on', x === b)); body(); });
      scope.appendChild(b);
    });

    const search = document.createElement('input');
    search.className = 'list-search';
    search.type = 'search';
    search.placeholder = following ? 'Search accounts' : 'Search captions and usernames';
    search.value = listQuery;
    let searchTimer = null;
    search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { listQuery = search.value; body(); }, 200); });

    header.append(title, count, buildListGear(), buildListSeg(kind), scope);
    header.appendChild(search);
    if (!following) header.appendChild(buildGridControls(meta.sort, grid, listViewEl));
    listViewEl.append(header, grid);

    function body() {
      releaseGridPreviews(listViewEl);
      grid.innerHTML = '';
      const q = listQuery.trim().toLowerCase();
      if (!_dbCache) { grid.textContent = 'Loading…'; return; }
      if (following && !_dbCache.following) {
        count.textContent = '0 accounts';
        grid.appendChild(Object.assign(document.createElement('div'), { className: 'author-empty', textContent: 'This archive has no Following data. ttpull does not download the accounts you follow; this page fills in when the archive has a db_following.js file.' }));
        return;
      }
      if (following) {
        let list = followedAuthors();
        if (listScope.following === 'with') list = list.filter(a => a.videos > 0 || a.super);
        if (q) list = list.filter(a => (a.name + ' ' + a.nick).toLowerCase().includes(q));
        list.sort((a, b) => (Number(b.super) - Number(a.super)) || (b.videos - a.videos) || (b.followers - a.followers) || a.name.localeCompare(b.name));
        count.textContent = `${list.length} account${list.length !== 1 ? 's' : ''}`;
        if (!list.length) grid.appendChild(Object.assign(document.createElement('div'), { className: 'author-empty', textContent: 'Nothing here.' }));
        fillGrid(grid, list, a => buildFollowCard(a));
        return;
      }
      let items = collectionItems(kind, listScope[kind]);
      if (q) items = items.filter(v => (v.desc + ' ' + v.authorName).toLowerCase().includes(q));
      items = sortVideos(items, meta.sort);
      count.textContent = `${items.length} video${items.length !== 1 ? 's' : ''}`;
      if (!items.length) grid.appendChild(Object.assign(document.createElement('div'), { className: 'author-empty', textContent: q ? 'No matches.' : listScope[kind] === 'gone' ? 'No disappeared videos.' : 'Nothing downloaded yet.' }));
      fillGrid(grid, items, (v, idx) => buildListCard(v, idx, items));
      observeGridPreviews(grid);
    }
    body();
  }

  function buildListCard(v, idx, list) {
    const card = document.createElement('div');
    card.className = 'stars-grid-card';
    const cover = document.createElement('div');
    cover.className = 'stars-grid-cover';
    attachPreview(cover, v.videoPath);
    cover.addEventListener('click', () => openVideoOverlay(idx, list));
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = v.coverSrc;
    img.onerror = () => { img.style.display = 'none'; };
    cover.appendChild(img);
    cover.appendChild(buildThumbTools(v.id, v.coverSrc, v.authorName, v.desc));
    card.appendChild(cover);
    card.appendChild(videoCardRow(v.id, v.authorName));
    if (v.desc) {
      const dsc = document.createElement('div');
      dsc.className = 'stars-grid-desc';
      dsc.textContent = v.desc.length > 80 ? v.desc.slice(0, 80) + '…' : v.desc;
      card.appendChild(dsc);
    }
    return card;
  }

  function buildFollowCard(a) {
    const card = document.createElement('div');
    card.className = 'follow-card';
    const label = a.name || a.nick || a.id;
    const av = document.createElement('div');
    av.className = 'follow-avatar';
    av.textContent = (a.nick || a.name || '?').trim().charAt(0).toUpperCase();
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = `data/Following/Avatars/small_${a.id}.jpg`;
    img.onerror = () => img.remove();
    av.appendChild(img);
    const name = document.createElement('div');
    name.className = 'follow-name';
    name.textContent = a.nick || ('@' + label);
    const sub = document.createElement('div');
    sub.className = 'follow-sub';
    sub.textContent = a.name ? '@' + a.name : a.id;
    const stats = document.createElement('div');
    stats.className = 'follow-stats';
    stats.textContent = `${a.videos} video${a.videos !== 1 ? 's' : ''}` + (a.followers ? ` · ${fmtCount(a.followers)} followers` : '');
    card.append(av, name, sub, stats);
    card.classList.toggle('no-videos', !a.videos && !a.super);
    if (a.super) {
      card.classList.add('is-super');
      const badge = document.createElement('span');
      badge.className = 'follow-super';
      badge.title = 'Has a super star';
      badge.innerHTML = SUPER_STAR_SVG(22);
      card.appendChild(badge);
    }
    card.addEventListener('click', () => showAuthorTab(a.id, label));
    return card;
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // LIBRARY — one place for videos from every source: folders mounted into the container, the Telegram downloader's pins,
  // videos made here, and the archive's own Likes and Favorites. Left: sources (with the folder tree), then filters
  // (tags, usernames). Right: a grid. The tags are the same ones the Stars page uses.
  // ═══════════════════════════════════════════════════════════════════════════

  let libItems = null;   // the library's own videos (see libVideo) | null until loaded
  let libInfo  = null;   // { root, dirs, watch, sync, rev } from the server
  // What the Telegram pin sync says when it could not finish (codes from tg_pins.js)
  const TG_ERR = { NOT_SET: 'Not set up.', NO_DATABASE: 'That is not a database file this server can read.', NO_SQLITE3: 'This server has no sqlite tool (update the image).',
    QUERY_FAILED: 'The database could not be read (is the downloader mid-write? try again).', BAD_OUTPUT: 'The database answered something unexpected.',
    FILES_NOT_FOUND: 'Pins found, but their files were not found next to the database. The Library was left as it was.', TAG_RETRY: 'Synced, but the \u201ctg\u201d tag will be added on the next check.' };
  const LIB_SCAN_ERR = { ENOENT: 'the folder is not there (is the drive mounted?)', EMPTY: 'the folder is empty now (is the drive mounted?), so nothing was removed', EACCES: 'the server may not read it', NOT_A_LIBRARY_FOLDER: 'it is no longer one of your folders' };
  let libTimer = null, libStale = false;
  const libKnown = new Map();        // id -> video, for every library or browsed file seen by this page (names, usernames, paths)
  const LIB_ID = /^l[0-9a-f]{12}$/;

  // What the page shows: a place (left column), plus filters on top of it (the Filter button)
  const LIB_SOURCES = { all: 'All videos', likes: 'Likes', bookmarked: 'Favorites', tg: 'Telegram pins', gen: 'Made here', dir: 'Folder' };
  let libView = { src: 'all', dir: '', deep: false, show: 'all' };       // show (folders only): all | in | out
  try { const v = JSON.parse(localStorage.getItem('sp_lib_view') || 'null'); if (v && LIB_SOURCES[v.src] && (v.src !== 'dir' || v.dir)) libView = Object.assign(libView, v); } catch (_) {}
  const libGroupIds = new Set(), libLvl = new Set();     // every picked tag, any picked number
  let libUser = null, libStarred = false, libUntagged = false, libNoUser = false;
  let libPanelOpen = false, libFilterOpen = false, libFilterText = '', libAllTags = false, libAllUsers = false;
  let libTagsOpen = false, libTagText = '';               // the folded list of tags in the left column
  try { libTagsOpen = localStorage.getItem('sp_lib_tags') === '1'; } catch (_) {}
  let libFolder = null, libFolderSeq = 0, libFolderErr = ''; // the open folder, from the server
  const libTree = new Map(), libOpen = new Set();         // folder tree: path -> its subfolders; which ones are unfolded
  let libShown = [], libBase = [];                        // what the grid holds now, after / before the filters
  let libPaintSide = null, libKeep = null, libRestore = null;

  const libVideo = x => {
    const v = { id: x.id, authorName: x.author || '', desc: x.title, createTime: x.added || x.mtime || 0, library: true, inLib: x.inLib !== false,
      path: x.path, size: x.size || 0, mtime: x.mtime || 0, added: x.added || 0, from: x.from || 'dir',
      coverSrc: `api/library/covers/${x.id}.jpg`, videoPath: `api/library/videos/${x.id}.mp4` };
    libKnown.set(v.id, v);
    return v;
  };
  const libDirOf = p => p.slice(0, p.lastIndexOf('/')) || '/';
  const libBaseName = p => p.slice(p.lastIndexOf('/') + 1) || p;
  const libUnder = (p, d) => p === d || p.startsWith(d === '/' ? '/' : d + '/');
  const libWatchedBy = p => ((libInfo && libInfo.watch) || []).find(w => libUnder(p, w)) || null;
  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

  // -> true when something changed since the last time
  function loadLibrary(force) {
    if (libItems && !force) return Promise.resolve(false);
    const rev = libInfo && libInfo.rev;
    return fetch('/api/library' + (rev ? '?rev=' + encodeURIComponent(rev) : ''), { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d) return false;
      if (d.same) { libInfo.sync = d.sync; return false; }
      libInfo = { root: d.root, dirs: d.dirs, watch: d.watch || [], sync: d.sync, rev: d.rev, missing: d.items.filter(x => x.missing).map(x => x.id) };
      if (libItems) libItems.forEach(v => { const k = libKnown.get(v.id); if (k) k.inLib = false; });
      libItems = d.items.filter(x => !x.missing).map(libVideo);
      libUsersMemo = null;
      if (listTabKind === 'library') libRefreshTree();
      return true;
    }).catch(() => false);
  }
  function libPost(body) {
    return fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(r => r.json().then(d => Object.assign({ status: r.status }, d))).catch(() => ({ error: 'The server could not be reached.' }));
  }
  // After a change on the server: read it again and repaint whatever shows library videos
  function libReload() {
    return Promise.all([loadLibrary(true), listTabKind === 'library' ? libLoadFolder() : null]).then(() => {
      if (listTabKind === 'library') renderListView();
      else if (activeAuthorId) renderAuthorView();
      else if (starsTabActive) renderStarsView();
    });
  }
  // The library is read once in the background too, so the names of its videos are known on the other pages
  setTimeout(() => { jfLoad(); loadLibrary().then(ch => { if (ch && starsTabActive && Object.keys(stars).some(id => LIB_ID.test(id))) renderStarsView(); }); }, 1500);

  // usernames given to library videos: lower-case name -> { name, count }
  let libUsersMemo = null;
  function libUsers() {
    if (libUsersMemo) return libUsersMemo;
    const m = new Map();
    (libItems || []).forEach(v => { if (!v.authorName) return; const k = v.authorName.toLowerCase(), e = m.get(k); if (e) e.count++; else m.set(k, { name: v.authorName, count: 1 }); });
    return (libUsersMemo = m);
  }
  const libVideosBy = names => { const set = new Set(names.map(n => String(n).toLowerCase())); return (libItems || []).filter(v => v.authorName && set.has(v.authorName.toLowerCase()) && !isHidden(v.id)); };

  const libSize = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
  const LIB_ICON = {
    folder: '<path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/>',
    all: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
    tg: '<path d="M2 21l21-9L2 3v7l15 2-15 2z"/>',
    gen: '<path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2z"/>',
    likes: '<path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>',
    bookmarked: '<path d="M17 3H7a2 2 0 0 0-2 2v16l7-3 7 3V5a2 2 0 0 0-2-2z"/>',
    tag: '<path d="M21.4 11.6l-9-9A2 2 0 0 0 11 2H4a2 2 0 0 0-2 2v7c0 .6.2 1.1.6 1.4l9 9a2 2 0 0 0 2.8 0l7-7a2 2 0 0 0 0-2.8zM5.5 7A1.5 1.5 0 1 1 7 5.5 1.5 1.5 0 0 1 5.5 7z"/>',
    user: '<path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z"/>',
    sync: '<path d="M12 4V1L8 5l4 4V6a6 6 0 0 1 5.3 8.8l1.5 1.5A8 8 0 0 0 12 4zm0 14a6 6 0 0 1-5.3-8.8L5.2 7.7A8 8 0 0 0 12 20v3l4-4-4-4v3z"/>',
  };
  const libIcon = (name, size) => `<svg class="lib-ico" viewBox="0 0 24 24" width="${size || 16}" height="${size || 16}" fill="currentColor" aria-hidden="true">${LIB_ICON[name]}</svg>`;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const btn = (cls, text, onClick, title) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', onClick); return b; };

  // A small window in the middle of the screen (a sheet on phones)
  function libModal(titleText, wide) {
    document.getElementById('sp-lib-modal')?.remove();
    const wrap = el('div'); wrap.id = 'sp-lib-modal';
    const box = el('div', 'lib-modal' + (wide ? ' wide' : '')); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', titleText);
    const head = el('div', 'lib-modal-head');
    const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    head.append(el('div', 'lib-modal-title', titleText), btn('lib-x', '✕', close, 'Close'));
    const body = el('div', 'lib-modal-body');
    box.append(head, body); wrap.appendChild(box);
    wrap.addEventListener('pointerdown', e => { if (e.target === wrap) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    return { wrap, box, body, close };
  }

  // ── Going places ──
  // Back and Forward, like in a file browser: the places you were with their filters, for as long as the page is open
  let libPast = [], libNext = [];
  const libFilterState = () => ({ tags: [...libGroupIds], lvl: [...libLvl], user: libUser, starred: libStarred, untagged: libUntagged, noUser: libNoUser });
  function libSetFilterState(f) {
    libClearFilters();
    if (!f) return;
    (f.tags || []).forEach(x => libGroupIds.add(x)); (f.lvl || []).forEach(x => libLvl.add(x));
    libUser = f.user || null; libStarred = !!f.starred; libUntagged = !!f.untagged; libNoUser = !!f.noUser;
  }
  function libSpot() {
    const grid = listTabKind === 'library' && document.getElementById('list-grid');
    return { view: Object.assign({}, libView), filters: libFilterState(), q: listQuery, at: grid ? { loaded: grid.querySelectorAll('.stars-grid-card').length, scroll: grid.scrollTop } : null };
  }
  function libRemember() { libPast.push(libSpot()); if (libPast.length > 100) libPast.shift(); libNext = []; }
  // Every change of a filter is a step that Back takes back
  function libFilter(change) { libRemember(); change(); renderListView(); }
  function libTravel(from, to) {
    const spot = from.pop();
    if (!spot) return;
    to.push(libSpot());
    libSetFilterState(spot.filters);
    libRestore = spot.at; libFolder = null;
    libGo(spot.view, { travel: true, q: spot.q });
  }
  // One folder up (the filters stay); above the folders you added is All videos
  function libUp() {
    if (libView.src !== 'dir') return;
    const d = libView.dir, inside = libInfo && libInfo.dirs.some(x => x !== d && libUnder(d, x));
    if (inside) libOpenFolder(libDirOf(d), true); else libGo({ src: 'all', dir: '' }, { keep: true });
  }
  document.addEventListener('keydown', e => {
    if (listTabKind !== 'library' || !e.altKey || e.key !== 'ArrowUp' || document.querySelector('.overlay-video, #sp-lib-modal')) return;
    e.preventDefault(); libUp();
  });
  function buildPathBar() {
    const bar = el('div', 'lib-path');
    const nav = (cls, icon, label, on, go) => { const b = btn('lib-path-btn ' + cls, '', go, label); b.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="${icon}"/></svg>`; b.setAttribute('aria-label', label); b.disabled = !on; bar.appendChild(b); };
    nav('back', 'M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z', 'Back', libPast.length, () => libTravel(libPast, libNext));
    nav('fwd', 'M4 13h12.2l-5.6 5.6L12 20l8-8-8-8-1.4 1.4 5.6 5.6H4z', 'Forward', libNext.length, () => libTravel(libNext, libPast));
    nav('up', 'M13 20V7.8l5.6 5.6L20 12l-8-8-8 8 1.4 1.4L11 7.8V20z', 'Up one folder (Alt + Up)', libView.src === 'dir', libUp);
    const crumbs = el('div', 'lib-path-crumbs');
    const crumb = (name, title, go) => {
      if (crumbs.children.length) crumbs.appendChild(el('span', 'lib-crumb-sep', '›'));
      const c = go ? btn('lib-crumb-btn', name, go) : el('span', 'lib-crumb-here', name);
      c.title = title; crumbs.appendChild(c);
    };
    const inDir = libView.src === 'dir';
    crumb(LIB_SOURCES[inDir ? 'all' : libView.src], '', inDir ? () => libGo({ src: 'all', dir: '' }) : null);
    if (inDir) {
      let parents = libFolder && libFolder.parents;
      if (!parents) {              // still loading: the path is known already
        const root = ((libInfo && libInfo.dirs) || []).filter(d => libUnder(libView.dir, d)).sort((a, b) => b.length - a.length)[0] || libView.dir;
        parents = [];
        for (let d = libView.dir; ; d = libDirOf(d)) { parents.unshift({ path: d, name: libBaseName(d) }); if (d === root || d === '/') break; }
      }
      parents.forEach((p, i) => crumb(p.name, p.path, i < parents.length - 1 ? () => libOpenFolder(p.path) : null));
    }
    bar.appendChild(crumbs);
    const pin = libPinHere();
    if (pin) {
      const on = libPins().includes(pin);
      const b = btn('lib-path-btn lib-pin' + (on ? ' on' : ''), on ? 'Unpin' : 'Pin', () => { libTogglePin(pin); renderListView(); }, on ? 'Take it off the top of the left column' : 'Keep it at the top of the left column');
      b.setAttribute('aria-pressed', String(on)); bar.appendChild(b);
    }
    requestAnimationFrame(() => { crumbs.scrollLeft = crumbs.scrollWidth; });      // a long path: the end is what matters
    return bar;
  }

  // Go to a place. Its filters start empty, unless keep (a subfolder, one folder up) or filters says otherwise.
  // Without a src only the view of the open folder changes.
  function libGo(view, opt) {
    opt = opt || {};
    const place = view.src !== undefined;
    if (place && !opt.travel) {
      const was = JSON.stringify(libFilterState()), old = libView.src + libView.dir, spot = libSpot();
      if (!opt.keep) libSetFilterState(opt.filters);
      if (old !== view.src + (view.dir || '') || was !== JSON.stringify(libFilterState())) { libPast.push(spot); if (libPast.length > 100) libPast.shift(); libNext = []; }
    }
    libView = Object.assign({}, libView, view);
    try { localStorage.setItem('sp_lib_view', JSON.stringify(libView)); } catch (_) {}
    libShown = []; libPanelOpen = false;
    if (isMobilePlayer()) libFilterOpen = false;
    if (place) { listQuery = opt.q || ''; selMode = false; selVideos.clear(); paintSelection(); }
    if (libView.src === 'dir' && libFolder && libFolder.path !== libView.dir) libFolder = null;
    if (listTabKind !== 'library') { showListTab('library'); return; }
    renderListView();
    if (libView.src === 'dir') libLoadFolder().then(() => { if (listTabKind === 'library') renderListView(); });
  }
  const libOpenFolder = (dir, keep) => libGo({ src: 'dir', dir }, { keep });
  const libOpenTag = id => libGo({ src: 'all', dir: '' }, { filters: { tags: [id] } });

  // ── Pins: folders and tags kept at the top of the left column, on every device (settings.json) ──
  // 'd:<folder>' or 't:<tag id>'
  const libPins = () => (Array.isArray(settings.libPins) ? settings.libPins : []);
  function libTogglePin(key) {
    const have = libPins();
    saveSettings({ libPins: have.includes(key) ? have.filter(x => x !== key) : [...have, key].slice(-60) }).then(err => { if (err) spToast(err); });
  }
  // the one tag that is all there is to this view, or null
  function libTagHere() {
    return libView.src === 'all' && libGroupIds.size === 1 && libFilterCount() === 1 ? [...libGroupIds][0] : null;
  }
  // what the Pin button would pin now, or null
  function libPinHere() {
    if (libView.src === 'dir') return libFilterCount() ? null : 'd:' + libView.dir;
    const t = libTagHere();
    return t && groups.some(g => g.id === t) ? 't:' + t : null;
  }

  // ── Go to… (⌘K / Ctrl+K): type part of a place, folder, tag or username ──
  document.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k' || isMobilePlayer() || document.querySelector('.overlay-video, #sp-lib-modal')) return;
    e.preventDefault(); showGoTo();
  });
  function showGoTo() {
    const { body, close } = libModal('Go to');
    const find = el('input', 'set-input'); find.type = 'text'; find.placeholder = 'A folder, tag or username'; find.autocomplete = 'off'; find.spellcheck = false; find.setAttribute('aria-label', find.placeholder);
    const list = el('div', 'lib-list'); list.setAttribute('role', 'listbox');
    body.append(find, list);
    let rows = [], at = 0, found = [], seq = 0, timer = null;
    const folderName = d => { const root = ((libInfo && libInfo.dirs) || []).filter(x => libUnder(d, x)).sort((a, b) => b.length - a.length)[0]; return root && root !== d ? libBaseName(root) + '/' + libDirOf(d).slice(root.length + 1) : ''; };
    const paint = () => {
      const q = find.value.trim().toLowerCase().replace(/^@/, ''), out = [], seen = new Set();
      const add = (kind, key, name, sub, icon, go) => { if (seen.has(kind + key)) return; seen.add(kind + key); out.push({ name, sub, icon, go, rank: !q ? 0 : name.toLowerCase().replace(/^@/, '').startsWith(q) ? 0 : 1 }); };
      const folder = d => add('d', d, libBaseName(d), folderName(d) || 'Folder', 'folder', () => libOpenFolder(d));
      const tag = g => add('t', g.id, g.name, 'Tag', 'tag', () => libOpenTag(g.id));
      if (!q) {
        libPins().forEach(k => { if (k[0] === 'd') folder(k.slice(2)); else { const g = groups.find(x => x.id === k.slice(2)); if (g) tag(g); } });
        ['all', 'likes', 'bookmarked'].forEach(k => add('p', k, LIB_SOURCES[k], '', k, () => libGo({ src: k, dir: '' })));
        ((libInfo && libInfo.dirs) || []).forEach(folder);
      } else {
        const has = n => n.toLowerCase().includes(q);
        ['all', 'likes', 'bookmarked'].concat(settings.tgDb ? ['tg'] : []).forEach(k => { if (has(LIB_SOURCES[k])) add('p', k, LIB_SOURCES[k], '', k, () => libGo({ src: k, dir: '' })); });
        ((libInfo && libInfo.dirs) || []).concat([...libTree.values()].flatMap(k => k.map(x => x.path)), found).forEach(d => { if (has(libBaseName(d))) folder(d); });
        groups.forEach(g => { if (has(g.name)) tag(g); });
        libAllUsersMap().forEach((n, k) => { if (k.includes(q)) add('u', k, '@' + n, 'Username', 'user', () => libGo({ src: 'all', dir: '' }, { filters: { user: k } })); });
      }
      rows = out.map((r, i) => [r, i]).sort((a, b) => a[0].rank - b[0].rank || a[1] - b[1]).map(x => x[0]).slice(0, 40);
      at = Math.min(at, Math.max(0, rows.length - 1));
      list.innerHTML = '';
      rows.forEach((r, i) => {
        const b = btn('lib-row' + (i === at ? ' at' : ''), '', () => { close(); r.go(); });
        b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(i === at));
        b.innerHTML = libIcon(r.icon, 18); b.append(el('span', '', r.name), el('span', 'lib-tag-n', r.sub)); list.appendChild(b);
      });
      if (!rows.length) list.appendChild(el('div', 'lib-side-note', 'Nothing by that name.'));
    };
    const move = d => { at = (at + d + rows.length) % (rows.length || 1); [...list.children].forEach((b, i) => { b.classList.toggle('at', i === at); b.setAttribute('aria-selected', String(i === at)); }); list.children[at]?.scrollIntoView({ block: 'nearest' }); };
    find.addEventListener('input', () => {
      at = 0; paint();
      // folders that were not unfolded yet are known to the server only
      clearTimeout(timer);
      const q = find.value.trim(), me = ++seq;
      if (q.length > 1) timer = setTimeout(() => fetch('/api/library/find?q=' + encodeURIComponent(q), { cache: 'no-store' }).then(r => r.json()).then(d => { if (me === seq && list.isConnected) { found = d.dirs || []; paint(); } }).catch(() => {}), 150);
    });
    find.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter' && rows[at]) { e.preventDefault(); close(); rows[at].go(); }
    });
    paint(); find.focus();
    if (!libItems) loadLibrary().then(() => { if (list.isConnected) paint(); });
  }
  // every username of the videos in All videos: lower-case -> as written
  function libAllUsersMap() {
    const m = new Map();
    libAllItems().forEach(v => { if (v.authorName) { const k = v.authorName.toLowerCase(); if (!m.has(k)) m.set(k, v.authorName); } });
    return m;
  }
  // Open a source or folder at one video: no filters, scrolled to it, and it lights up for a moment
  let libRevealId = null;
  function libReveal(view, id) {
    libRevealId = id;
    libFolder = null;
    libGo(view);
  }
  function libPaintReveal(grid) {
    if (!libRevealId || (libView.src === 'dir' && !libFolder)) return;
    const i = libShown.findIndex(v => v.id === libRevealId);
    libRevealId = null;
    if (i < 0) { spToast('That video is not in this folder any more.'); return; }
    if (grid._fillTo) grid._fillTo(i + 1);
    const card = grid.querySelectorAll('.stars-grid-card')[i];
    if (!card) return;
    card.scrollIntoView({ block: 'center' });
    card.classList.add('lib-found');
    setTimeout(() => card.classList.remove('lib-found'), 2600);
  }

  // Read the open folder from the server (nothing to do for the other sources)
  function libLoadFolder() {
    if (libView.src !== 'dir') return Promise.resolve();
    const seq = ++libFolderSeq, v = libView;
    // "in library" with subfolders comes from what the page already has; the server is asked for the rest
    const ask = '/api/library/folder?path=' + encodeURIComponent(v.dir) + (v.deep && v.show !== 'in' ? '&deep=1' + (v.show === 'out' ? '&out=1' : '') + (listQuery.trim() ? '&q=' + encodeURIComponent(listQuery.trim()) : '') : '');
    return fetch(ask, { cache: 'no-store' }).then(r => r.json()).then(d => {
      if (seq !== libFolderSeq) return;
      if (d.error) { libFolder = null; libFolderErr = LIB_SCAN_ERR[d.error] || 'it could not be read (' + d.error + ')'; return; }
      libFolderErr = '';
      if (libFolder && libFolder.scanning && !d.scanning) libRefreshTree();      // the counts are known now
      if (!libFolder || libFolder.path !== d.path) d.parents.slice(0, -1).forEach(p => libOpen.add(p.path));      // unfold the tree down to it
      d.videosList = d.files.map(libVideo);
      libFolder = d;
      libTree.set(d.path, d.dirs);
      if (d.scanning) libWatchScan(d.path, seq);
    }).catch(() => { if (seq === libFolderSeq) { libFolder = null; libFolderErr = 'the server did not answer'; } });
  }

  // While a folder is being counted: ask only how far it is, and read the folder again once it is done
  function libWatchScan(dir, seq) {
    setTimeout(() => {
      const here = () => seq === libFolderSeq && listTabKind === 'library' && libView.src === 'dir';
      if (!here()) return;
      if (document.hidden) { libWatchScan(dir, seq); return; }
      fetch('/api/library/scan?path=' + encodeURIComponent(dir), { cache: 'no-store' }).then(r => r.json()).then(d => {
        if (!here()) return;
        if (d.scanning) {
          const note = document.querySelector('.lib-folder-note');
          if (note) note.textContent = `Reading the folder… ${d.scanning.found.toLocaleString()} videos so far`;
          libWatchScan(dir, seq);
        } else libLoadFolder().then(() => { if (listTabKind === 'library' && !selMode && !document.getElementById('sp-lib-modal')) renderListView(); });
      }).catch(() => libWatchScan(dir, seq));
    }, 2500);
  }

  // All videos: the library's own, then Likes and Favorites. Kept until one of them changes (the left column counts it often)
  let libAllMemo = null;
  function libAllItems() {
    const hid = Object.keys(hidden).length;
    if (libAllMemo && libAllMemo.db === _dbCache && libAllMemo.items === libItems && libAllMemo.hid === hid) return libAllMemo.list;
    const seen = new Set();
    const list = [...(libItems || []), ...(_dbCache ? [...collectionItems('likes', 'all'), ...collectionItems('bookmarked', 'all')] : [])].filter(v => !isHidden(v.id) && !seen.has(v.id) && seen.add(v.id));
    libAllMemo = { db: _dbCache, items: libItems, hid, list, ids: seen };
    return list;
  }

  // The videos of the current place, before any filter
  function libSourceItems() {
    const mine = libItems || [];
    switch (libView.src) {
      case 'tg': case 'gen': return mine.filter(v => v.from === libView.src);
      case 'likes': case 'bookmarked': return collectionItems(libView.src, 'all');
      case 'dir':
        if (libView.show === 'in') return mine.filter(v => (libView.deep ? libUnder(v.path, libView.dir) : libDirOf(v.path) === libView.dir));
        if (!libFolder) return [];
        return libView.show === 'out' ? libFolder.videosList.filter(v => !v.inLib) : libFolder.videosList;
      default: return libAllItems();
    }
  }

  function sortLibrary(items) {
    const mode = getSort('library');
    if (mode === 'recent') return libView.src === 'dir' && libView.show !== 'in' ? items : items.slice().sort((a, b) => (b.added || 0) - (a.added || 0));   // the archive's own lists are already newest first
    const when = v => (v.library ? v.mtime || v.added : (v.createTime || 0) * 1000);
    const by = { latest: (a, b) => when(b) - when(a), oldest: (a, b) => when(a) - when(b), size: (a, b) => (b.size || 0) - (a.size || 0),
      name: (a, b) => a.desc.localeCompare(b.desc, undefined, { numeric: true, sensitivity: 'base' }) }[mode];
    return by ? items.slice().sort(by) : items;
  }

  const libFilterCount = () => libGroupIds.size + libLvl.size + [libUser, libStarred, libUntagged, libNoUser].filter(Boolean).length;
  function libClearFilters() { libGroupIds.clear(); libLvl.clear(); libUser = null; libStarred = libUntagged = libNoUser = false; }

  function libApplyFilters(items) {
    const picked = [...libGroupIds].map(gid => groups.find(g => g.id === gid)).filter(Boolean);
    if (picked.length) { const sets = picked.map(g => new Set(g.videoIds)); items = items.filter(v => sets.every(s => s.has(v.id))); }
    if (libUntagged) { const any = new Set(groups.flatMap(g => g.videoIds)); items = items.filter(v => !any.has(v.id)); }
    if (libLvl.size) items = items.filter(v => libLvl.has(levels[v.id]));
    if (libStarred) items = items.filter(v => stars[v.id]);
    if (libUser) items = items.filter(v => v.authorName.toLowerCase() === libUser);
    if (libNoUser) items = items.filter(v => !v.authorName);
    return items;
  }

  // ── The page ──
  function renderLibraryPage() {
    const mobile = isMobilePlayer();
    const viewKey = JSON.stringify([libView, listQuery, [...libGroupIds], [...libLvl], libUser, libStarred, libUntagged, libNoUser, getSort('library'), libBy]);
    const prev = listViewEl.querySelector('#list-grid');
    const keep = prev && libKeep === viewKey ? { loaded: prev.querySelectorAll('.stars-grid-card').length, scroll: prev.scrollTop } : null;
    const sideScroll = listViewEl.querySelector('#lib-sidebar')?.scrollTop || 0, filterScroll = listViewEl.querySelector('.lib-filter')?.scrollTop || 0;
    // the field being typed in keeps the cursor when the page is drawn again under it
    const typing = ['list-search', 'lib-filter-find', 'lib-side-find'].find(c => document.activeElement && document.activeElement.classList.contains(c));
    const caret = typing ? document.activeElement.selectionStart : 0;
    libKeep = viewKey;
    releaseGridPreviews(listViewEl);
    listViewEl.innerHTML = '';

    const layout = el('div'); layout.id = 'lib-layout';
    const sidebar = el('div'); sidebar.id = 'lib-sidebar';
    if (libPanelOpen) sidebar.classList.add('open');
    const main = el('div'); main.id = 'lib-main';
    // phones: the panel slides over the page; a tap anywhere else puts it away
    main.addEventListener('click', e => { if (libPanelOpen && isMobilePlayer()) { e.stopPropagation(); e.preventDefault(); libPanelOpen = false; sidebar.classList.remove('open'); } }, true);
    const grid = el('div', 'preview-grid'); grid.id = 'list-grid';
    const header = el('div'); header.id = 'list-view-header'; header.className = 'lib-header';
    layout.append(sidebar, main);
    listViewEl.appendChild(layout);

    const count = el('span', 'stars-main-count'); count.setAttribute('aria-live', 'polite');

    const search = el('input', 'list-search');
    search.type = 'search'; search.value = listQuery;
    search.placeholder = libView.src === 'dir' ? 'Search this folder' : 'Search names';
    search.setAttribute('aria-label', search.placeholder);
    let timer = null;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => {
      listQuery = search.value;
      if (libView.src === 'dir' && libView.deep && libView.show !== 'in') libLoadFolder().then(body); else body();
    }, 220); });

    const left = el('div', 'lib-left'), actions = el('div', 'lib-actions'), chips = el('div', 'lib-chips'), panel = el('div', 'lib-filter');
    if (mobile) left.appendChild(btn('set-btn lib-add-btn', 'Places', () => { libPanelOpen = !libPanelOpen; sidebar.classList.toggle('open', libPanelOpen); }));
    const fb = btn('set-btn lib-add-btn lib-filter-btn', '', () => { libFilterOpen = !libFilterOpen; fb.setAttribute('aria-expanded', String(libFilterOpen)); paintLibFilter(panel); }, 'Narrow down what this place shows');
    fb.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M10 18h4v-2h-4v2zM3 6v2h18V6H3zm3 7h12v-2H6v2z"/></svg>Filter';
    fb.setAttribute('aria-expanded', String(libFilterOpen));
    left.append(fb, chips);
    if (selMode) actions.appendChild(btn('set-btn lib-add-btn lib-pick-all', 'All', () => { libShown.forEach(v => selVideos.add(v.videoPath)); paintSelection(); }, 'Pick everything this page is showing'));
    actions.appendChild(btn('set-btn lib-add-btn' + (selMode ? ' on' : ''), selMode ? 'Done' : 'Select', () => { selMode = !selMode; if (!selMode) selVideos.clear(); paintSelection(); renderListView(); }, 'Pick several videos to tag, name or remove them together'));
    const dots = btn('set-btn lib-add-btn lib-dots', '⋯', e => libPageMenu(e.currentTarget), 'More'); dots.setAttribute('aria-label', 'More'); actions.appendChild(dots);

    const path = buildPathBar();
    if (mobile) { left.appendChild(count); header.append(path, buildListGear(), buildListSeg('library'), left, actions, search, buildGridControls('library', grid, listViewEl)); main.append(header); }
    else { header.append(left, count, search, buildGridControls('library', grid, listViewEl), actions); main.append(path, header); }
    main.append(panel);
    if (libView.src === 'dir') main.append(buildFolderBar());
    const errs = libInfo && libInfo.sync ? Object.entries(libInfo.sync.errors) : [];
    errs.forEach(([d, code]) => main.append(el('div', 'lib-warn', `“${libBaseName(d)}” could not be synced: ${LIB_SCAN_ERR[code] || code}.`)));
    main.append(grid);

    function body() {
      releaseGridPreviews(listViewEl);
      grid.innerHTML = '';
      paintChips(chips);
      const waits = ['all', 'likes', 'bookmarked'].includes(libView.src) && !_dbCache && !_dbFailed;
      if (waits) archiveDbPromise().then(() => { if (listTabKind === 'library') renderListView(); }).catch(() => { if (listTabKind === 'library') renderListView(); });
      // All videos starts with the library's own while the archive's lists are still coming
      if (!libItems || (waits && !(libView.src === 'all' && libItems.length)) || (libView.src === 'dir' && !libFolder && !libFolderErr)) { libBase = libShown = []; grid.appendChild(el('div', 'author-empty', 'Loading…')); paintLibSidebar(sidebar); paintLibFilter(panel); return; }
      const q = listQuery.trim().toLowerCase();
      let items = libSourceItems().filter(v => !isHidden(v.id));
      const served = libView.src === 'dir' && libView.deep && libView.show !== 'in';     // the server already searched (folder names too)
      if (q && !served) items = items.filter(v => (v.desc + ' ' + v.authorName).toLowerCase().includes(q));
      libBase = items;
      items = libShown = sortLibrary(libApplyFilters(items));
      const pickAll = header.querySelector('.lib-pick-all'); if (pickAll) pickAll.textContent = 'All ' + items.length.toLocaleString();
      const capped = served && libFolder && libFolder.total > libFolder.files.length;
      count.textContent = capped && !libFilterCount() ? `${plural(libFolder.total, 'video')}, newest ${items.length.toLocaleString()} shown` : plural(items.length, 'video');
      if (libView.src === 'dir' && libFolder) paintSubfolders(grid, q);
      if (!items.length) grid.appendChild(libEmptyNote(q));
      if (libIsTree()) paintLibTree(grid, items); else fillGrid(grid, items, (v, idx) => buildLibraryCard(v, idx, items));
      const back = keep || libRestore; libRestore = null;
      if (back) { if (grid._fillTo) grid._fillTo(back.loaded); grid.scrollTop = back.scroll; }
      observeGridPreviews(grid);
      if (selVideos.size) paintSelection();
      libPaintReveal(grid);
      libPaintSide = () => { if (sidebar.isConnected) { paintLibSidebar(sidebar); paintLibFilter(panel); } };
      libPaintSide();
      sidebar.scrollTop = sideScroll;
    }
    body();
    panel.scrollTop = filterScroll;
    const field = typing && listViewEl.querySelector('.' + typing);
    if (field) { field.focus({ preventScroll: true }); field.setSelectionRange(caret, caret); }
  }

  // Once, when the page opens: read what is new, then keep an eye on it while it stays open
  function openLibraryPage() {
    renderListView();
    const refresh = () => Promise.all([loadLibrary(true), refreshFromServer()]).then(([changed]) => {
      if (listTabKind !== 'library' || !changed) return;
      if (selMode || document.getElementById('sp-lib-modal')) { libStale = true; return; }      // not under your hands
      return libLoadFolder().then(() => renderListView());
    });
    const first = !libItems;
    Promise.all([loadLibrary(true), libView.src === 'dir' ? libLoadFolder() : null]).then(([changed]) => { if (listTabKind === 'library' && (changed || first || libView.src === 'dir')) renderListView(); });
    clearInterval(libTimer);
    libTimer = setInterval(() => {
      if (listTabKind !== 'library') { clearInterval(libTimer); libTimer = null; return; }
      if (!document.hidden) refresh();
    }, 30000);
  }

  function libEmptyNote(q) {
    const n = el('div', 'author-empty');
    if (libView.src === 'dir' && libFolderErr) n.textContent = 'This folder cannot be shown: ' + libFolderErr + '.';
    else if (q) n.textContent = 'No matches.';
    else if (libFilterCount()) n.append('Nothing here has all of these filters. ', btn('lib-link', 'Clear filters', () => libFilter(libClearFilters)));
    else if (libView.src === 'dir' && !libView.deep && libView.show === 'all' && libFolder && libFolder.dirs.length && libFolder.videos !== 0) n.append('No videos directly in this folder. ', btn('lib-link', libFolder.videos ? `Show the ${libFolder.videos.toLocaleString()} in its subfolders` : 'Look in its subfolders', () => { libFolder = null; libGo({ deep: true }); }));
    else if (libView.src === 'dir') n.textContent = libFolder && libFolder.scanning && libView.deep ? 'Reading the folder for the first time…' : libView.show === 'in' ? 'Nothing from this folder is in your library yet.' : libView.show === 'out' ? 'Everything here is already in your library.' : libFolder && libFolder.dirs.length ? 'No videos directly in this folder.' : 'This folder has no videos.';
    else if (libView.src === 'tg') n.textContent = settings.tgDb ? 'No pinned videos yet. Pin one in the Telegram downloader and it shows up here.' : 'Not set up yet: name the downloader’s database in Settings.';
    else if (libView.src === 'gen') n.textContent = 'Videos you generate from another video show up here.';
    else if (libView.src === 'likes' || libView.src === 'bookmarked') n.textContent = 'Nothing downloaded yet.';
    else n.append('Your library is empty. ', btn('lib-link', 'Add a folder', () => showLibraryFolderPicker()), ' to start.');
    return n;
  }

  function paintChips(box) {
    box.innerHTML = '';
    const chip = (text, off) => { const b = btn('lib-chip', text + ' ✕', () => libFilter(off), 'Remove this filter'); b.setAttribute('aria-label', 'Remove filter ' + text); box.appendChild(b); };
    libGroupIds.forEach(gid => { const g = groups.find(x => x.id === gid); if (g) chip(g.name, () => libGroupIds.delete(gid)); else libGroupIds.delete(gid); });
    libLvl.forEach(n => chip(numName() + ' ' + n, () => libLvl.delete(n)));
    if (libUser) chip('@' + libUserName(libUser), () => { libUser = null; });
    if (libStarred) chip('Starred', () => { libStarred = false; });
    if (libUntagged) chip('Untagged', () => { libUntagged = false; });
    if (libNoUser) chip('No username', () => { libNoUser = false; });
    if (libFilterCount() > 1) box.appendChild(btn('lib-link', 'Clear all', () => libFilter(libClearFilters)));
  }
  const libUserName = k => { const v = libAllItems().find(x => x.authorName && x.authorName.toLowerCase() === k); return v ? v.authorName : k; };

  // ── The Filter panel: what the videos of this place can be narrowed down by ──
  function paintLibFilter(box) {
    const scroll = box.scrollTop, typing = document.activeElement && document.activeElement.classList.contains('lib-filter-find');
    box.style.display = libFilterOpen ? '' : 'none';
    box.innerHTML = '';
    if (!libFilterOpen) return;
    const shown = libShown, f = libFilterText.trim().toLowerCase().replace(/^@/, '');
    const head = text => box.appendChild(el('div', 'lib-filter-head', text));
    const opt = (row, label, on, n, change) => {
      const b = btn('lib-opt' + (on ? ' on' : '') + (!on && n === 0 ? ' dim' : ''), label, () => libFilter(change));
      b.setAttribute('aria-pressed', String(on));
      if (n !== null) b.appendChild(el('span', 'lib-opt-n', n.toLocaleString()));
      row.appendChild(b);
    };
    const line = () => box.appendChild(el('div', 'lib-filter-row'));

    const ids = new Set(shown.map(v => v.id));
    const cnt = list => { let c = 0; for (const id of new Set(list)) if (ids.has(id)) c++; return c; };
    const um = new Map();
    shown.forEach(v => { if (!v.authorName) return; const k = v.authorName.toLowerCase(), e = um.get(k); if (e) e.n++; else um.set(k, { name: v.authorName, n: 1 }); });
    if (libUser && !um.has(libUser)) um.set(libUser, { name: libUserName(libUser), n: 0 });

    if (groups.length + um.size > 12) {
      const find = el('input', 'lib-side-find lib-filter-find'); find.type = 'search'; find.placeholder = 'Find a tag or username'; find.value = libFilterText; find.setAttribute('aria-label', find.placeholder);
      find.addEventListener('input', () => { libFilterText = find.value; paintLibFilter(box); });
      box.appendChild(find);
    }
    if (!f) {
      head('Show');
      const r = line(), any = new Set(groups.flatMap(g => g.videoIds));
      opt(r, 'Starred', libStarred, shown.filter(v => stars[v.id]).length, () => { libStarred = !libStarred; });
      opt(r, 'Untagged', libUntagged, libGroupIds.size ? null : shown.filter(v => !any.has(v.id)).length, () => { libUntagged = !libUntagged; if (libUntagged) libGroupIds.clear(); });
      opt(r, 'No username', libNoUser, libUser ? null : shown.filter(v => !v.authorName).length, () => { libNoUser = !libNoUser; if (libNoUser) libUser = null; });
      const have = new Map(); libBase.forEach(v => { const k = levels[v.id]; if (k !== undefined) have.set(k, (have.get(k) || 0) + 1); });
      const nums = numFilterList().filter(k => libLvl.has(k) || have.has(k));
      if (nums.length) { head(numName()); const l = line(); nums.forEach(k => opt(l, String(k), libLvl.has(k), have.get(k) || 0, () => { if (!libLvl.delete(k)) libLvl.add(k); })); }
    }
    const tags = groups.filter(g => !f || g.name.toLowerCase().includes(f)).map(g => ({ g, n: cnt(g.videoIds) }))
      .sort((a, b) => (libGroupIds.has(b.g.id) - libGroupIds.has(a.g.id)) || ((b.n > 0) - (a.n > 0)) || (groupSortOrder === 'count' ? b.n - a.n : 0) || a.g.name.localeCompare(b.g.name));
    const some = tags.filter(t => t.n || libGroupIds.has(t.g.id)), show = f || libAllTags ? tags : some;
    head('Tags');
    const tr = line();
    show.forEach(({ g, n }) => { const on = libGroupIds.has(g.id); opt(tr, g.name, on, n, () => { if (on) libGroupIds.delete(g.id); else { libGroupIds.add(g.id); libUntagged = false; } }); });
    if (!show.length) tr.appendChild(el('span', 'lib-folder-note', f ? 'No tag by that name.' : groups.length ? 'None of these videos has a tag.' : 'No tags yet.'));
    if (!f && tags.length > some.length) tr.appendChild(btn('lib-link', libAllTags ? 'Hide unused tags' : `Show all ${tags.length}`, () => { libAllTags = !libAllTags; paintLibFilter(box); }));

    const users = [...um.entries()].filter(([k]) => !f || k.includes(f)).sort((a, b) => ((b[0] === libUser) - (a[0] === libUser)) || b[1].n - a[1].n || a[0].localeCompare(b[0]));
    if (users.length) {
      head('Usernames');
      const ur = line(), cap = f ? 60 : libAllUsers ? 200 : 12, more = users.length - cap;
      users.slice(0, cap).forEach(([k, u]) => opt(ur, '@' + u.name, libUser === k, u.n, () => { libUser = libUser === k ? null : k; libNoUser = false; }));
      if (more > 0) ur.appendChild(f || libAllUsers ? el('span', 'lib-folder-note', `${more.toLocaleString()} more: use the search above`) : btn('lib-link', `Show more (${more.toLocaleString()})`, () => { libAllUsers = true; paintLibFilter(box); }));
    }
    box.scrollTop = scroll;
    const i = typing && box.querySelector('.lib-filter-find');
    if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
  }

  // ── The ⋯ menu of the page ──
  function libPageMenu(anchor) {
    const items = [['Add a folder…', () => showLibraryFolderPicker()]];
    if (settings.tgDb || (libInfo && libInfo.watch.length)) items.push(['Sync now', () => libSyncNow()]);
    if (libView.src === 'dir' && libFolder) items.push(['This folder'], ...libFolderItems(libFolder));
    if (libView.src === 'all') {
      items.push(['Group by']);
      LIB_BY.forEach(([k, label]) => items.push([(libBy === k ? '✓ ' : '') + label, () => { if (libBy === k) return; libBy = k; libSaveTree(); renderListView(); }]));
      if (libIsTree()) items.push(['Fold all groups', () => { libNodeOpen.clear(); libNodeShown.clear(); libSaveTree(); renderListView(); }]);
    }
    libMenu(anchor, items);
  }

  // ── All videos in groups (⋯, Group by): folders, sources or tags that fold out, with their videos inside ──
  const LIB_BY = [['none', 'No groups'], ['folders', 'Folders'], ['sources', 'Sources'], ['tags', 'Tags']];
  let libBy = 'none';
  const libNodeOpen = new Set(), libNodeShown = new Map();      // node key -> unfolded / how many of its videos are drawn
  try {
    const t = JSON.parse(localStorage.getItem('sp_lib_groups') || 'null');
    if (t && LIB_BY.some(x => x[0] === t.by)) libBy = t.by;
    if (t && Array.isArray(t.open)) t.open.forEach(k => typeof k === 'string' && libNodeOpen.add(k));
  } catch (_) {}
  const libSaveTree = () => { try { localStorage.setItem('sp_lib_groups', JSON.stringify({ by: libBy, open: [...libNodeOpen].slice(-400) })); } catch (_) {} };
  const libIsTree = () => libView.src === 'all' && libBy !== 'none';

  // node: { key, name, title, icon, path?, tag?, items (its own videos), kids, total (with everything below) }
  function libFolderNodes(items, prefix) {
    const roots = new Map(), dirs = (libInfo && libInfo.dirs) || [];
    const make = path => ({ key: prefix + path, name: libBaseName(path), title: path, icon: 'folder', path, items: [], kidMap: new Map() });
    items.forEach(v => {
      const dir = libDirOf(v.path);
      const root = dirs.filter(d => libUnder(dir, d)).sort((a, b) => b.length - a.length)[0] || dir;      // a video from elsewhere: its own folder
      let n = roots.get(root);
      if (!n) roots.set(root, n = make(root));
      let at = root;
      dir.slice(root === '/' ? 1 : root.length + 1).split('/').filter(Boolean).forEach(part => {
        at = (at === '/' ? '' : at) + '/' + part;
        let k = n.kidMap.get(part);
        if (!k) n.kidMap.set(part, k = make(at));
        n = k;
      });
      n.items.push(v);
    });
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    const finish = (n, isRoot) => {
      let kids = [...n.kidMap.values()].map(k => finish(k));
      // a folder that only holds one other folder is shown together with it
      if (!isRoot && !n.items.length && kids.length === 1) return Object.assign({}, kids[0], { name: n.name + '/' + kids[0].name });
      n.kids = kids.sort(byName);
      n.total = n.items.length + kids.reduce((t, k) => t + k.total, 0);
      return n;
    };
    const out = [...roots.values()].map(n => finish(n, true)).sort(byName);
    const seen = new Map(); out.forEach(n => seen.set(n.name, (seen.get(n.name) || 0) + 1));
    out.forEach(n => { if (seen.get(n.name) > 1) n.name = libBaseName(libDirOf(n.path)) + '/' + n.name; });
    return out;
  }
  function libTreeNodes(items) {
    // Likes and Favorites are not folders of the library: one group each
    const own = items.filter(v => v.library);
    const rest = ['likes', 'bookmarked'].map(k => {
      const list = items.filter(v => !v.library && v.videoPath.startsWith(k === 'likes' ? 'data/Likes/' : 'data/Favorites/'));
      return { key: 'x:' + k, name: LIB_SOURCES[k], title: LIB_SOURCES[k], icon: k, items: list, kids: [], total: list.length };
    }).filter(n => n.total);
    if (libBy === 'folders') return [...libFolderNodes(own, 'f:'), ...rest];
    if (libBy === 'sources') {
      items = own;
      const kinds = [['tg', LIB_SOURCES.tg, 'tg'], ['sync', 'Folders kept in sync', 'sync'], ['hand', 'Added by hand', 'folder'], ['gen', LIB_SOURCES.gen, 'gen']];
      const of = v => (v.from === 'tg' || v.from === 'gen' ? v.from : libWatchedBy(v.path) ? 'sync' : 'hand');
      return kinds.map(([k, name, icon]) => {
        const own = items.filter(v => of(v) === k);
        return { key: 's:' + k, name, title: name, icon, items: [], kids: own.length ? libFolderNodes(own, 's:' + k + ':') : [], total: own.length };
      }).filter(n => n.total).concat(rest);
    }
    const byId = new Map(items.map((v, i) => [v.id, i])), tagged = new Set();
    const nodes = groups.map(g => {
      const own = [...new Set(g.videoIds)].filter(id => byId.has(id)).map(id => byId.get(id)).sort((a, b) => a - b).map(i => items[i]);      // in the order of the page
      own.forEach(v => tagged.add(v.id));
      return { key: 't:' + g.id, name: g.name, title: g.name, icon: 'tag', tag: g, items: own, kids: [], total: own.length };
    }).filter(n => n.total).sort((a, b) => (groupSortOrder === 'count' ? b.total - a.total : 0) || a.name.localeCompare(b.name));
    const bare = items.filter(v => !tagged.has(v.id));
    if (bare.length) nodes.push({ key: 't:', name: 'Untagged', title: 'Untagged', icon: 'tag', items: bare, kids: [], total: bare.length });
    return nodes;
  }

  function paintLibTree(grid, items) {
    const nodes = libTreeNodes(items);
    // few results of a search or filter, or a single group: show them without a click
    const auto = (listQuery.trim() || libFilterCount()) && items.length <= 60;
    const isOpen = n => auto ? !libNodeOpen.has('-' + n.key) : libNodeOpen.has(n.key) || (nodes.length === 1 && n === nodes[0] && !libNodeOpen.has('-' + n.key));
    const first = isMobilePlayer() ? 12 : 24;
    const watch = box => { if (grid._spIO) box.querySelectorAll('.preview-cover').forEach(c => grid._spIO.observe(c)); if (selVideos.size) paintSelection(); };

    const draw = (n, depth, parent) => {
      const box = el('div', 'lib-node'), inner = el('div', 'lib-node');
      const row = el('div', 'lib-node-row'); row.style.setProperty('--depth', depth);
      const main = btn('lib-node-main', '', () => toggle(), n.title);
      const arrow = el('span', 'lib-node-arrow');
      const icon = el('span', 'lib-node-icon'); icon.innerHTML = libIcon(n.icon, 18);
      main.append(arrow, icon, el('span', 'lib-node-name', n.name), el('span', 'lib-node-count', n.total.toLocaleString()));
      row.appendChild(main);
      const all = () => { const out = [], add = k => { out.push(...k.items); k.kids.forEach(add); }; add(n); return out; };
      if (selMode) row.appendChild(btn('lib-link', 'Select all', () => { all().forEach(v => selVideos.add(v.videoPath)); paintSelection(); }));
      if (n.path && libInfo && libInfo.dirs.some(d => libUnder(n.path, d))) row.appendChild(btn('lib-link', 'Open', () => libOpenFolder(n.path, true), 'Open this folder, with the videos that are not in your library too'));
      if (n.tag) row.appendChild(btn('lib-more', '⋯', e => libMenu(e.currentTarget, libTagItems(n.tag)), 'More'));
      box.append(row, inner);
      parent.appendChild(box);

      const videos = () => {
        const list = el('div', 'lib-node'), more = el('div', 'lib-node-more');
        inner.append(list, more);
        let at = 0;
        const add = to => {
          const part = el('div', 'lib-node');
          for (; at < Math.min(to, n.items.length); at++) part.appendChild(buildLibraryCard(n.items[at], at, n.items));
          list.appendChild(part); watch(part);
          more.innerHTML = '';
          if (at < n.items.length) more.appendChild(btn('lib-link', `Show more (${(n.items.length - at).toLocaleString()} left)`, () => { libNodeShown.set(n.key, at + 120); add(at + 120); }));
          more.style.display = at < n.items.length ? '' : 'none';
        };
        add(libNodeShown.get(n.key) || first);
      };
      const paint = open => {
        arrow.textContent = open ? '▾' : '▸';
        main.setAttribute('aria-expanded', String(open));
        inner.querySelectorAll('.preview-cover').forEach(c => { if (grid._spIO) grid._spIO.unobserve(c); c._spVisible = c._spHover = false; syncCoverPlayback(c); });
        inner.innerHTML = '';
        if (!open) return;
        n.kids.forEach(k => draw(k, depth + 1, inner));
        if (n.items.length) videos();
      };
      let open = isOpen(n);
      const toggle = () => {
        open = !open;
        // "-key" remembers that something which opens by itself was folded
        if (open) { libNodeOpen.delete('-' + n.key); if (!auto) libNodeOpen.add(n.key); } else { libNodeOpen.delete(n.key); if (auto || nodes.length === 1) libNodeOpen.add('-' + n.key); libNodeShown.delete(n.key); }
        libSaveTree(); paint(open);
      };
      paint(open);
    };
    nodes.forEach(n => draw(n, 0, grid));
  }
  // ── The bar of an open folder ──
  function buildFolderBar() {
    const bar = el('div', 'lib-folder-bar');
    const seg = (opts, cur, pick) => {
      const s = el('div', 'list-scope');
      opts.forEach(([v, label]) => { const b = btn('list-scope-btn' + (v === cur ? ' on' : ''), label, () => { if (v !== cur) pick(v); }); b.setAttribute('aria-pressed', String(v === cur)); s.appendChild(b); });
      return s;
    };
    bar.append(seg([[false, 'This folder'], [true, 'With subfolders']], libView.deep, deep => { libFolder = null; libGo({ deep }); }),
      seg([['all', 'All'], ['in', 'In library'], ['out', 'Not added']], libView.show, show => { if (libView.deep) libFolder = null; libGo({ show }); }));
    const f = libFolder;
    if (!f) return bar;
    const by = libWatchedBy(f.path);
    const tog = el('label', 'lib-toggle');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!by; cb.disabled = !!by && by !== f.path;
    tog.append(cb, el('span', '', 'Keep in sync'));
    tog.title = cb.disabled ? `Already kept in sync with “${libBaseName(by)}”` : 'Everything in this folder and its subfolders joins your library, and new videos follow by themselves';
    cb.addEventListener('change', () => (cb.checked ? libWatch(f) : libUnwatch(f)).then(ok => { if (!ok) cb.checked = !cb.checked; }));
    bar.append(tog);
    const left = f.videos === null ? null : Math.max(0, f.videos - f.inLib);
    if (!by && left !== 0) bar.append(btn('set-btn lib-add-btn', left === null ? 'Add all' : `Add all ${left.toLocaleString()}`, e => libAddAll(f, left, e.currentTarget), 'Add every video in this folder and its subfolders once'));
    bar.append(btn('set-btn lib-add-btn', f.author ? '@' + f.author : 'Username…', () => showUsernameDialog({ folder: f }), 'A username for everything in this folder, new videos included'));
    const st = f.scanning ? `Reading the folder… ${(f.scanning.found || 0).toLocaleString()} videos so far` : f.scanError ? 'The folder could not be read completely' : `${f.inLib.toLocaleString()}${f.videos === null ? '' : ' of ' + f.videos.toLocaleString()} in your library`;
    bar.append(el('span', 'lib-folder-note', st));
    return bar;
  }
  const libConfirm = text => window.confirm(text);
  function libWatch(f) {
    const n = f.videos === null ? 0 : Math.max(0, f.videos - f.inLib);
    if (n > 500 && !libConfirm(`Add ${n.toLocaleString()} videos from this folder to your library and keep adding new ones?`)) return Promise.resolve(false);
    return libPost({ watch: f.path }).then(r => { if (r.error) { spToast(r.error); return false; } spToast('Kept in sync. Adding its videos…'); libFollowSync(); return true; });
  }
  function libUnwatch(f) {
    return libPost({ unwatch: f.path }).then(r => { if (r.error) { spToast(r.error); return false; } spToast('No longer kept in sync. Its videos stay in your library.'); libReload(); return true; });
  }
  // Repaint when the sync that was just started is done
  function libFollowSync(tries = 0) {
    setTimeout(() => libReload().then(() => { if (libInfo && libInfo.sync && libInfo.sync.running && tries < 300) libFollowSync(tries + 1); }), tries < 5 ? 700 : 2000);
  }
  function libAddAll(f, left, b) {
    if (left > 500 && !libConfirm(`Add ${left.toLocaleString()} videos to your library?`)) return;
    b.disabled = true; b.textContent = 'Adding…';
    libPost({ addFolder: f.path }).then(r => { spToast(r.error || `Added ${plural(r.added, 'video')}`); return libReload(); });
  }
  function libFolderItems(f) {
    const items = [];
    if (libInfo.dirs.includes(f.path)) items.push(['Remove this folder from the list', () => {
      if (!libConfirm('Take this folder off the list? Its videos that are in your library stay there, and no file is touched.')) return;
      libPost({ removeDir: f.path }).then(r => { if (r.error) { spToast(r.error); return; } libFolder = null; libTree.clear(); loadLibrary(true).then(() => libGo({ src: 'all', dir: '' })); });
    }]);
    if (libWatchedBy(f.path) === f.path) items.push(['Stop syncing and take its videos out', () => {
      if (!libConfirm('Stop keeping this folder in sync and take the videos it added out of your library? No file is touched, and their tags are kept.')) return;
      libPost({ unwatch: f.path, drop: true }).then(r => { spToast(r.error || `${plural(r.videos, 'video')} taken out of the library`); libReload(); });
    }]);
    items.push(['Count the videos again', () => { libPost({ rescan: f.path }).then(r => { if (r.error) spToast(r.error); libLoadFolder().then(() => renderListView()); }); }]);
    return items;
  }
  // items: [label, what it does]; one without the second is a heading
  function libMenu(anchor, items) {
    document.getElementById('sp-lib-menu')?.remove();
    const m = el('div'); m.id = 'sp-lib-menu';
    items.forEach(([label, fn]) => m.appendChild(fn ? btn('lib-menu-item', label, () => { m.remove(); fn(); }) : el('div', 'lib-menu-head', label)));
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    m.style.top = Math.max(6, Math.min(r.bottom + 4, window.innerHeight - m.offsetHeight - 6)) + 'px';
    m.style.left = Math.max(6, Math.min(r.left, window.innerWidth - m.offsetWidth - 6)) + 'px';
    setTimeout(() => document.addEventListener('pointerdown', function h(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('pointerdown', h, true); } }, true), 0);
  }

  // ── Tags as Jellyfin libraries (the work is done by the server, jellyfin.js) ──
  const JF_ERR = {
    NOT_SET_UP: 'Jellyfin is not set up yet: see Settings.', NO_ANSWER: 'Jellyfin did not answer at that address.', KEY_REFUSED: 'Jellyfin did not accept the API key.',
    STARTING: 'Jellyfin is still starting. Try again in a minute.', NOT_JELLYFIN: 'Something answered at that address, but it is not Jellyfin.',
    CANNOT_WRITE: 'This server cannot write to the links folder.', NOT_THE_SAME_FOLDER: 'Jellyfin does not see the links folder at that path.',
    INSIDE_LIBRARY: 'That folder is inside a library Jellyfin already has, so every video would show up there twice. Use a folder outside of it.',
    NAME_TAKEN: 'Jellyfin already has another library with that name.', EMPTY_TAG: 'That tag has no videos yet.', NO_SUCH_TAG: 'That tag is not there any more.',
    SAME_FOLDER: 'The links folders must be separate, not the same or inside each other.',
    NO_FILES: 'None of that tag\u2019s videos has a file on this server.', OTHER_DISK: 'That tag\u2019s videos are in a place without a links folder. Add one for it in Settings, Jellyfin.',
    SHARED_LIBRARY: 'That library has other folders in it too, so it was left alone. Remove it in Jellyfin.', BAD_URL: 'The address must look like http://server:8096.',
    BAD_KEY: 'That does not look like an API key.', BAD_PATH: 'Use full paths, starting with /.', IN_USE: 'The folders cannot be changed while there are tag libraries. Remove those first.',
    NO_TAGS: 'The tags could not be read.', UNREADABLE: 'The Jellyfin settings file on the server is damaged, so it was left alone.', ENOSPC: 'The disk is full.', EACCES: 'This server cannot write to the links folder.', EPERM: 'This server cannot write to the links folder.',
  };
  const jfError = (code, place) => (JF_ERR[code] || 'That did not work (' + code + ').') + (place && jf && jf.places.length > 1 ? ` (links folder ${place})` : '');
  let jf = null;            // what the server says: { ready, url, hasKey, places, tags }
  const jfLoad = () => fetch('/api/jellyfin', { cache: 'no-store' }).then(r => r.json()).then(d => { if (!d.error) jf = d; return d; }).catch(() => ({ error: 'UNKNOWN' }));
  const jfPost = body => fetch('/api/jellyfin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(r => r.json()).then(d => { if (d.status) jf = d.status; return d; }).catch(() => ({ error: 'UNKNOWN' }));
  function jfSummary(r) {
    const s = [`${plural(r.linked, 'video')}`];
    if (r.missing) s.push(`${r.missing.toLocaleString()} without a file on the server`);
    if (r.unreachable) s.push(`${r.unreachable.toLocaleString()} in a place without a links folder`);
    return s.join(', ');
  }
  function jellyfinItems(g) {
    const t = jf && jf.tags[g.id];
    if (!t) return [['Make a Jellyfin library', () => jfMake(g)]];
    return [['Update the Jellyfin library now', () => jfMake(g)], ['Remove the Jellyfin library', () => jfRemove(g.id)]];
  }
  function jfMake(g) {
    if (!jf || !jf.ready) { if (libConfirm('Jellyfin is not set up yet. Open Settings to connect it?')) showSettingsTab(); return; }
    const had = jf.tags[g.id];
    if (!had && !libConfirm(`Make a Jellyfin library called \u201c${g.name}\u201d with this tag\u2019s videos? It follows the tag from then on. Everyone who may see all libraries in Jellyfin will see it.`)) return;
    spToast(had ? 'Updating the library…' : 'Making the library…');
    jfPost({ make: g.id }).then(r => spToast(r.error ? jfError(r.error) : `Jellyfin library ${r.created ? 'made' : 'up to date'}: ${jfSummary(r)}.`));
  }
  function jfRemove(id, done) {
    const t = jf && jf.tags[id];
    if (!t || !libConfirm(`Remove the library \u201c${t.library}\u201d from Jellyfin? What was watched in it is forgotten there. The videos and the tag stay.`)) return;
    jfPost({ remove: id }).then(r => { spToast(r.error ? jfError(r.error) : 'Library removed from Jellyfin.' + (r.kept ? ` ${plural(r.kept, 'video')} stayed in the links folder: no other copy exists.` : '')); if (done) done(); });
  }

  function libSyncNow() {
    spToast('Syncing…');
    const tg = settings.tgDb ? fetch('/api/library/tg-sync', { method: 'POST' }).then(r => (r.ok ? r.json() : null)).then(st => (st && st.last) || { error: 'UNKNOWN' }).catch(() => ({ error: 'UNKNOWN' })) : null;
    Promise.all([tg, libInfo && libInfo.watch.length ? libPost({ sync: true }) : null]).then(([t, w]) => {
      const added = ((t && t.added) || 0) + ((w && w.added) || 0), removed = ((t && t.removed) || 0) + ((w && w.removed) || 0);
      const bad = (t && !t.ok && ('Telegram: ' + (TG_ERR[t.error] || 'sync failed.'))) || (w && w.error);
      spToast(bad || `Synced: ${added} added, ${removed} removed.`);
      return Promise.all([libReload(), refreshFromServer()]);
    }).finally(() => { if (listTabKind === 'library') renderListView(); });
  }

  // Subfolders come first in the grid, as tiles across its whole width
  let libAllSubs = '';
  function paintSubfolders(grid, q) {
    const list = libFolder.dirs.filter(d => !q || d.name.toLowerCase().includes(q));
    if (!list.length) return;
    const box = el('div', 'lib-subs');
    const all = libAllSubs === libFolder.path || q, max = isMobilePlayer() ? 12 : 48;
    (all ? list : list.slice(0, max)).forEach(d => {
      const b = btn('lib-sub', '', () => libOpenFolder(d.path, true), d.name);
      b.innerHTML = libIcon('folder', 22);
      const t = el('span', 'lib-sub-text');
      const nm = el('span', 'lib-sub-name', d.name);
      const sub = el('span', 'lib-sub-count', (d.videos === null ? '' : plural(d.videos, 'video')) + (d.inLib ? `${d.videos === null ? '' : ' · '}${d.inLib.toLocaleString()} in library` : '') + (d.author ? ` · @${d.author}` : ''));
      t.append(nm, sub); b.append(t);
      if (libWatchedBy(d.path)) { const s = el('span', 'lib-synced'); s.innerHTML = libIcon('sync', 14); s.title = 'Kept in sync'; b.append(s); }
      box.appendChild(b);
    });
    if (!all && list.length > max) box.appendChild(btn('lib-sub more', `Show all ${list.length.toLocaleString()} folders`, () => { libAllSubs = libFolder.path; renderListView(); }));
    grid.appendChild(box);
  }

  function buildLibraryCard(v, idx, list) {
    const card = el('div', 'stars-grid-card lib-card' + (v.library && !v.inLib ? ' lib-out' : ''));
    const cover = el('div', 'stars-grid-cover');
    attachPreview(cover, v.videoPath);
    cover.addEventListener('click', () => openVideoOverlay(idx, list));
    const img = el('img'); img.loading = 'lazy'; img.src = v.coverSrc; img.onerror = () => { img.style.display = 'none'; };
    const tools = buildThumbTools(v.id, v.coverSrc, v.authorName, v.desc);
    // a star, tag or number on a file that is only being browsed puts it in the library
    if (v.library && !v.inLib) tools.addEventListener('click', e => { if (!e.target.closest('.thumb-hide')) libEnsure([v.id]); }, true);
    cover.append(img, tools);
    if (labelMode !== 'ai') appendLabelBubbles(cover, v.id);
    card.appendChild(cover);
    const row = el('div', 'lib-card-row');
    if (v.authorName) { const a = el('div', 'stars-grid-author'); setAuthorLink(a, v.authorName); row.appendChild(a); }
    else if (v.library) row.appendChild(btn('lib-add-user', '+ username', () => showUsernameDialog({ ids: [v.id] })));
    if (v.library) {
      if (!v.inLib) row.appendChild(btn('lib-add-one', '+ Add', e => { e.currentTarget.disabled = true; libEnsure([v.id]).then(() => libReload()); }, 'Add to your library'));
    }
    row.appendChild(btn('lib-more', '⋯', e => videoMenu(e.currentTarget, v.id, v.library && v.inLib ? [['Remove from library', () => libRemove([v.id])]] : []), 'More'));
    card.appendChild(row);
    if (v.desc) { const d = el('div', 'stars-grid-desc', v.desc.length > 80 ? v.desc.slice(0, 80) + '…' : v.desc); d.title = v.library ? v.path : v.desc; card.appendChild(d); }
    return card;
  }

  // Files that are only being browsed join the library before anything is attached to them
  function libEnsure(ids) {
    const paths = ids.map(id => libKnown.get(id)).filter(v => v && !v.inLib).map(v => v.path);
    if (!paths.length) return Promise.resolve(0);
    let done = 0;
    const step = i => (i >= paths.length ? Promise.resolve(done) : libPost({ addFiles: paths.slice(i, i + 3000) }).then(r => {
      if (r.error) { spToast(r.error); return done; }
      done += r.added; return step(i + 3000);
    }));
    return step(0).then(n => { ids.forEach(id => { const v = libKnown.get(id); if (v) v.inLib = true; }); libMarkAdded(ids); return loadLibrary(true).then(() => n); });
  }
  // the cards and the folder bar follow without rebuilding the grid
  function libMarkAdded(ids) {
    if (listTabKind !== 'library') return;
    const set = new Set(ids);
    document.querySelectorAll('#list-grid .lib-out').forEach(card => {
      if (!set.has(idOfVideoPath(card.querySelector('.preview-cover').dataset.video))) return;
      card.classList.remove('lib-out'); card.querySelector('.lib-add-one')?.remove();
    });
    if (libView.src === 'dir') libLoadFolder().then(() => { const bar = listTabKind === 'library' && document.querySelector('.lib-folder-bar'); if (bar) bar.replaceWith(buildFolderBar()); });
  }
  function libRemove(ids) {
    const own = ids.filter(id => { const v = libKnown.get(id); return v && v.inLib; });
    if (!own.length) return;
    if (own.length > 1 && !libConfirm(`Remove ${plural(own.length, 'video')} from your library? The files stay where they are, and their tags are kept.`)) return;
    const paths = own.map(id => libKnown.get(id).path);
    libPost({ remove: own }).then(r => {
      if (r.error) { spToast(r.error); return; }
      selVideos.clear(); paintSelection();
      spToast(`${plural(r.removed, 'video')} removed from the library`, () => libPost({ addFiles: paths }).then(() => libReload()));
      return libReload();
    });
  }

  // ── The left column: only places. Pinned ones first, then the sources, the folder tree and the (folded) tags ──
  // what can be done with a tag, for its ⋯ menu
  function libTagItems(g) {
    const key = 't:' + g.id, again = () => { if (listTabKind === 'library') renderListView(); };
    return [[libPins().includes(key) ? 'Unpin' : 'Pin to the top', () => { libTogglePin(key); again(); }],
      ['Rename…', () => { const name = (window.prompt('New name of the tag', g.name) || '').trim().slice(0, 40), cur = groups.find(x => x.id === g.id); if (name && cur) { cur.name = name; saveGroups(); again(); } }],
      ...jellyfinItems(g),
      ['Delete…', () => {
        if (!libConfirm(`Delete the tag “${g.name}”? Its ${plural(g.videoIds.length, 'video')} stay, they only lose the tag.`)) return;
        groups = groups.filter(x => x.id !== g.id); saveGroups();
        libGroupIds.delete(g.id); activeGroupIds.delete(g.id);
        if (libPins().includes(key)) libTogglePin(key);
        again();
      }]];
  }
  function paintLibSidebar(side) {
    const scroll = side.scrollTop, typing = document.activeElement && document.activeElement.classList.contains('lib-tag-find');
    side.innerHTML = '';
    const row = (o) => {
      const it = el('div', 'stars-group-item lib-side-row' + (o.active ? ' active' : '') + (o.dim ? ' dim' : ''));
      it.tabIndex = 0; it.setAttribute('role', 'button');
      if (o.active) it.setAttribute('aria-current', 'page');
      if (o.icon) it.innerHTML = libIcon(o.icon);
      const nm = el('span', 'stars-group-name', o.label); nm.title = o.title || o.label;
      it.appendChild(nm);
      if (o.synced) { const s = el('span', 'lib-synced'); s.innerHTML = libIcon('sync', 12); s.title = 'Kept in sync'; it.appendChild(s); }
      if (o.count !== undefined && o.count !== null) it.appendChild(el('span', 'stars-group-count', o.count.toLocaleString()));
      it.addEventListener('click', o.go);
      it.addEventListener('keydown', e => { if (e.target === it && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); o.go(); } });
      side.appendChild(it);
      return it;
    };
    const head = (text, extra) => { const h = el('div', 'lib-side-head'); h.appendChild(typeof text === 'string' ? el('span', '', text) : text); if (extra) h.appendChild(extra); side.appendChild(h); return h; };

    const all = libAllItems(), ids = libAllMemo.ids;
    const cnt = g => { if (!_dbCache && !_dbFailed) return null; let c = 0; for (const id of new Set(g.videoIds)) if (ids.has(id)) c++; return c; };
    const dirs = (libInfo && libInfo.dirs) || [];
    const pins = libPins().map(k => (k[0] === 'd' ? (!libInfo || dirs.some(d => libUnder(k.slice(2), d)) ? { key: k, dir: k.slice(2) } : null) : { key: k, tag: groups.find(g => g.id === k.slice(2)) })).filter(x => x && (x.dir || x.tag));
    const here = libPinHere(), onPin = pins.some(x => x.key === here) ? here : null, tagHere = libTagHere();

    // a tag as a place: All videos with that one tag. Videos can be dropped on it
    const tagRow = (g, active, icon) => {
      const n = cnt(g);
      const it = row({ label: g.name, icon, count: n, active, dim: !active && n === 0, title: g.name + ' (drop videos here to tag them)', go: () => libOpenTag(g.id) });
      const more = btn('lib-tag-more', '⋯', e => { e.stopPropagation(); libMenu(e.currentTarget, libTagItems(g)); }, 'More');
      more.setAttribute('aria-label', 'More for ' + g.name);
      it.appendChild(more);
      it.addEventListener('dragover', e => { if (libDrag) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; it.classList.add('drop'); } });
      it.addEventListener('dragleave', () => it.classList.remove('drop'));
      it.addEventListener('drop', e => {
        if (!libDrag) return;
        e.preventDefault(); it.classList.remove('drop');
        const dropped = libDrag; libDrag = null;
        libTag(dropped, g.id, true).then(() => spToast(`${plural(dropped.length, 'video')} tagged ${g.name}`));
      });
    };

    const jump = btn('lib-goto', 'Go to…', () => showGoTo(), 'Find a folder, tag or username');
    if (!isMobilePlayer()) jump.appendChild(el('span', 'lib-goto-key', ON_MAC ? '⌘K' : 'Ctrl K'));
    side.appendChild(jump);

    if (pins.length) {
      head('Pinned');
      pins.forEach(x => { if (x.tag) tagRow(x.tag, onPin === x.key, 'tag'); else row({ label: libBaseName(x.dir), title: x.dir, icon: 'folder', active: onPin === x.key, go: () => libOpenFolder(x.dir) }); });
    }

    const mine = (libItems || []).filter(v => !isHidden(v.id));
    const nOf = k => (_dbCache ? collectionItems(k, 'all').length : null), tg = mine.filter(v => v.from === 'tg').length, gen = mine.filter(v => v.from === 'gen').length;
    head('Places');
    const src = (k, count) => row({ label: LIB_SOURCES[k], icon: k, count, active: libView.src === k && !onPin && !(tagHere && libTagsOpen), go: () => libGo({ src: k, dir: '' }) });
    src('all', _dbCache || _dbFailed ? all.length : null);
    src('likes', nOf('likes')); src('bookmarked', nOf('bookmarked'));
    if (settings.tgDb || tg) src('tg', tg);
    if (gen) src('gen', gen);

    // folders, as a tree
    head('Folders', btn('lib-side-add', '+ Add', () => showLibraryFolderPicker(), 'Choose a folder of the server'));
    const names = dirs.map(libBaseName);
    const branch = (d, name, depth, count) => {
      const kids = libTree.get(d), open = libOpen.has(d);
      const it = row({ label: name, title: d, icon: 'folder', count, active: libView.src === 'dir' && libView.dir === d && !onPin, synced: !!libWatchedBy(d), go: () => { libOpen.add(d); libOpenFolder(d); } });
      it.style.paddingLeft = 6 + depth * 14 + 'px';
      const tw = btn('lib-twist', kids && !kids.length ? '' : open ? '▾' : '▸', e => { e.stopPropagation(); if (open) { libOpen.delete(d); libPaintSide && libPaintSide(); } else { libOpen.add(d); libFetchTree(d); } });
      tw.setAttribute('aria-label', (open ? 'Fold ' : 'Unfold ') + name);
      it.insertBefore(tw, it.firstChild);
      if (open) {
        if (kids) kids.slice(0, 300).forEach(k => branch(k.path, k.name, depth + 1, k.videos)); else libFetchTree(d);
        if (kids && kids.length > 300) side.appendChild(el('div', 'lib-side-note', `${(kids.length - 300).toLocaleString()} more: open the folder to see them`));
      }
    };
    dirs.forEach((d, i) => branch(d, names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? libBaseName(libDirOf(d)) + '/' + names[i] : names[i], 0, null));
    if (!dirs.length) side.appendChild(el('div', 'lib-side-note', 'No folders yet.'));
    if (libInfo && libInfo.missing && libInfo.missing.length) {
      const m = el('div', 'lib-side-note', `${plural(libInfo.missing.length, 'video')} cannot be found on the disk. `);
      m.appendChild(btn('lib-link', 'Forget them', () => { if (libConfirm('Take the videos whose files are missing out of your library? If a drive is just not mounted, wait until it is back instead.')) libPost({ remove: libInfo.missing }).then(() => libReload()); }));
      side.appendChild(m);
    }

    // tags: folded until wanted; it opens by itself when videos are dragged over it
    const openTags = on => { libTagsOpen = on; try { localStorage.setItem('sp_lib_tags', on ? '1' : '0'); } catch (_) {} paintLibSidebar(side); };
    const fold = btn('lib-side-fold', (libTagsOpen ? '▾ ' : '▸ ') + 'Tags', () => openTags(!libTagsOpen));
    fold.setAttribute('aria-expanded', String(libTagsOpen));
    fold.appendChild(el('span', 'stars-group-count', groups.length.toLocaleString()));
    const th = head(fold, btn('lib-side-add', '+ New', () => { const name = window.prompt('Name of the new tag'); if (name && name.trim()) { libMakeTag(name); openTags(true); } }, 'Make a new tag'));
    th.addEventListener('dragenter', () => { if (libDrag && !libTagsOpen) openTags(true); });
    if (libTagsOpen) {
      if (groups.length > 12) {
        const find = el('input', 'lib-side-find lib-tag-find'); find.type = 'search'; find.placeholder = 'Find a tag'; find.value = libTagText; find.setAttribute('aria-label', 'Find a tag');
        find.addEventListener('input', () => { libTagText = find.value; paintLibSidebar(side); });
        side.appendChild(find);
      }
      const f = groups.length > 12 ? libTagText.trim().toLowerCase() : '';
      const list = groups.filter(g => !f || g.name.toLowerCase().includes(f)).sort((a, b) => (groupSortOrder === 'count' ? b.videoIds.length - a.videoIds.length : 0) || a.name.localeCompare(b.name));
      list.forEach(g => tagRow(g, tagHere === g.id && !onPin));
      if (!list.length) side.appendChild(el('div', 'lib-side-note', f ? 'No tag by that name.' : 'No tags yet.'));
    }
    side.scrollTop = scroll;
    const i = typing && side.querySelector('.lib-tag-find');
    if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
  }
  const libTreeBusy = new Set();
  function libFetchTree(d) {
    if (libTreeBusy.has(d)) return;
    libTreeBusy.add(d);
    fetch('/api/library/folder?dirs=1&path=' + encodeURIComponent(d), { cache: 'no-store' }).then(r => r.json())
      .then(r => { libTree.set(d, r.dirs || []); if (r.error) libOpen.delete(d); }).catch(() => { libOpen.delete(d); })
      .finally(() => { libTreeBusy.delete(d); if (libPaintSide) libPaintSide(); });
  }
  const libRefreshTree = () => libOpen.forEach(d => { if (libTree.has(d)) libFetchTree(d); });
  // Tags, stars or numbers changed: fresh counts in the left column, while the grid stays put under your hands
  let libSideTimer = null;
  function libTouch() {
    if (listTabKind !== 'library' || !libPaintSide) return;
    clearTimeout(libSideTimer);
    libSideTimer = setTimeout(() => { if (listTabKind === 'library' && libPaintSide) { libShown = libShown.slice(); libPaintSide(); } }, 120);
  }

  // ── Tagging many videos at once ──
  let libDrag = null;            // ids being dragged from the grid (dropping them on a tag tags them)
  const idOfVideoPath = rel => (rel.match(/([^/]+)\.mp4$/) || [])[1];
  function libMakeTag(name) {
    name = String(name).trim().slice(0, 40);
    let g = groups.find(x => x.name.trim().toLowerCase() === name.toLowerCase());
    if (!g) { g = { id: uid(), name, videoIds: [] }; groups.push(g); saveGroups(); }
    return g;
  }
  function libTag(ids, groupId, on) {
    return libEnsure(ids).then(() => {
      const g = groups.find(x => x.id === groupId);
      if (!g) return;
      if (on) { const have = new Set(g.videoIds); ids.forEach(id => { if (!have.has(id)) g.videoIds.push(id); }); }
      else { const drop = new Set(ids); g.videoIds = g.videoIds.filter(id => !drop.has(id)); }
      const rec = tagRecent(); rec[g.id] = Date.now();
      try { localStorage.setItem(TAG_RECENT_KEY, JSON.stringify(rec)); } catch (_) {}
      saveGroups();
      libRefreshBubbles(ids);
    });
  }
  // redraw the tag labels on the thumbnails that are on screen
  function libRefreshBubbles(ids) {
    const set = new Set(ids);
    document.querySelectorAll('#list-grid .preview-cover').forEach(c => {
      const id = idOfVideoPath(c.dataset.video);
      if (!set.has(id)) return;
      c.querySelector('.sp-bubbles')?.remove();
      if (labelMode !== 'ai') appendLabelBubbles(c, id);
    });
    if (starsTabActive) renderStarsView();
  }
  function showBulkTagger(ids) {
    const { body } = libModal(ids.length === 1 ? 'Tags' : `Tag ${plural(ids.length, 'video')}`);
    const find = el('input', 'set-input'); find.type = 'text'; find.placeholder = 'Find a tag, or type a new one'; find.maxLength = 40; find.autocomplete = 'off';
    const list = el('div', 'lib-tag-list');
    body.append(find, list);
    const paint = () => {
      list.innerHTML = '';
      const q = find.value.trim().toLowerCase();
      const all = tagsOrdered().concat(groups.filter(g => isQuickGroupName(g.name))).filter(g => !q || g.name.toLowerCase().includes(q));
      all.forEach(g => {
        const have = new Set(g.videoIds), n = ids.filter(id => have.has(id)).length;
        const state = n === ids.length ? 'on' : n ? 'some' : '';
        const b = btn('lib-tag ' + state, '', () => { libTag(ids, g.id, n !== ids.length).then(paint); });
        b.setAttribute('aria-pressed', state === 'on' ? 'true' : state ? 'mixed' : 'false');
        b.append(el('span', 'lib-tag-box', state === 'on' ? '✓' : state ? '–' : ''), el('span', 'lib-tag-name', g.name), el('span', 'lib-tag-n', state === 'some' ? `${n} of ${ids.length}` : ''));
        list.appendChild(b);
      });
      if (q && !groups.some(g => g.name.trim().toLowerCase() === q)) list.appendChild(btn('lib-tag new', `+ Make the tag “${find.value.trim()}”`, make));
      if (!list.children.length) list.appendChild(el('div', 'lib-side-note', 'No tags yet. Type a name to make one.'));
    };
    const make = () => { const g = libMakeTag(find.value); find.value = ''; libTag(ids, g.id, true).then(paint); };
    find.addEventListener('input', paint);
    find.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || !find.value.trim()) return;
      const hit = groups.filter(g => g.name.toLowerCase().includes(find.value.trim().toLowerCase()));
      const g = hit.find(x => x.name.trim().toLowerCase() === find.value.trim().toLowerCase()) || (hit.length === 1 ? hit[0] : null);
      if (g) { find.value = ''; libTag(ids, g.id, true).then(paint); } else make();
    });
    const nums = el('div', 'lib-tag-nums');
    nums.appendChild(el('span', 'lib-tag-n', numName()));
    const paintNums = () => { nums.querySelectorAll('button').forEach(b => b.remove()); numList().forEach(k => {
      const on = ids.every(id => levels[id] === k);
      nums.appendChild(btn('stars-lvl-btn' + (on ? ' active' : ''), String(k), () => libEnsure(ids).then(() => { ids.forEach(id => { if (on) delete levels[id]; else levels[id] = k; }); saveLevels(); paintNums(); })));
    }); };
    paintNums();
    body.append(nums);
    paint();
    if (!isMobilePlayer()) find.focus();
  }

  // ── Usernames ── { ids } names videos, { folder } names everything in a folder
  function showUsernameDialog(o) {
    const n = o.folder ? 0 : o.ids.length;
    const { body, close } = libModal(o.folder ? 'Username for this folder' : n === 1 ? 'Username' : `Username for ${plural(n, 'video')}`);
    if (o.folder) body.appendChild(el('p', 'set-note', 'Used for every video in this folder and its subfolders, including ones that arrive later. A username set on a single video stays.'));
    const inp = el('input', 'set-input'); inp.type = 'text'; inp.placeholder = 'username'; inp.maxLength = 61; inp.autocomplete = 'off'; inp.autocapitalize = 'off'; inp.spellcheck = false;
    const now = o.folder ? o.folder.author : [...new Set(o.ids.map(id => (libKnown.get(id) || {}).authorName || ''))];
    inp.value = o.folder ? now : now.length === 1 ? now[0] : '';
    const sug = el('div', 'lib-sug');
    const err = el('div', 'set-status');
    const foot = el('div', 'lib-modal-foot');
    const save = name => {
      const send = o.folder ? libPost({ setFolderAuthor: { path: o.folder.path, name } }) : libEnsure(o.ids).then(() => libPost({ setAuthor: { ids: o.ids, name } }));
      send.then(r => {
        if (r.error) { err.textContent = r.error + ' (up to 60 letters, digits, dots and dashes)'; return; }
        close(); selVideos.clear(); paintSelection();
        spToast(name ? 'Username saved' : 'Username removed');
        libReload();
      });
    };
    foot.append(btn('set-btn', 'Remove username', () => save('')), btn('set-btn lib-go', 'Save', () => { if (inp.value.trim()) save(inp.value); }));
    // names already known: the library's own, then the archive's accounts
    const paint = () => {
      sug.innerHTML = '';
      const q = inp.value.trim().toLowerCase().replace(/^@/, ''), out = [], seen = new Set();
      const add = (name, note) => { const k = name.toLowerCase(); if (!seen.has(k) && out.length < 8) { seen.add(k); out.push([name, note]); } };
      if (!q && o.folder) { add(libBaseName(o.folder.path).replace(/^@/, ''), 'the folder’s name'); }
      [...libUsers().values()].filter(u => !q || u.name.toLowerCase().includes(q)).sort((a, b) => b.count - a.count).forEach(u => add(u.name, plural(u.count, 'video') + ' in your library'));
      if (q && _dbCache) searchArchive(q).users.forEach(u => add(u.name, u.videos ? plural(u.videos, 'video') + ' in the archive' : 'in the archive'));
      out.forEach(([name, note]) => { const b = btn('lib-sug-row', '', () => save(name)); b.append(el('span', '', '@' + name), el('span', 'lib-tag-n', note)); sug.appendChild(b); });
    };
    inp.addEventListener('input', () => { err.textContent = ''; paint(); });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter' && inp.value.trim()) save(inp.value); });
    body.append(inp, err, sug, foot);
    if (!_dbCache) { ensureArchiveDb(); archiveDbPromise().then(paint).catch(() => {}); }
    paint();
    if (!isMobilePlayer()) { inp.focus(); inp.select(); }
  }

  // ── Adding a folder: go to it (or start from what is mounted), then say how it should work ──
  function showLibraryFolderPicker(onChange) {
    const { body, close } = libModal('Add a folder', true);
    const pathIn = el('input', 'set-input'); pathIn.type = 'text'; pathIn.placeholder = '/path/in/the/container'; pathIn.autocomplete = 'off'; pathIn.spellcheck = false; pathIn.setAttribute('aria-label', 'Folder path');
    const quick = el('div', 'lib-quick'), crumb = el('div', 'lib-crumbs'), find = el('input', 'set-input'), list = el('div', 'lib-list'), how = el('div', 'lib-how'), foot = el('div', 'lib-modal-foot');
    find.type = 'search'; find.placeholder = 'Filter these folders'; find.autocomplete = 'off';
    body.append(quick, crumb, find, list, how, foot);
    let cur = null, mode = 'pick', seq = 0;
    const err = el('span', 'set-status');
    const use = btn('set-btn lib-go', 'Add this folder', () => {
      if (!cur) return;
      use.disabled = true;
      libPost({ addDir: cur.path, watch: mode === 'sync' }).then(r => {
        if (r.error) { err.textContent = r.error; use.disabled = false; return; }
        close();
        loadLibrary(true).then(() => { if (onChange) onChange(); if (!onChange) libOpenFolder(cur.path); if (mode === 'sync') libFollowSync(); });
      });
    });
    [['pick', 'Let me pick', 'Browse the folder and add the videos you want.'], ['sync', 'Keep in sync', 'Everything in it joins your library, and new videos follow by themselves.']].forEach(([v, t, d]) => {
      const l = el('label', 'lib-how-opt'); const r = el('input'); r.type = 'radio'; r.name = 'lib-how'; r.checked = v === mode;
      r.addEventListener('change', () => { mode = v; });
      const tx = el('span'); tx.append(el('b', '', t), el('span', '', d)); l.append(r, tx); how.appendChild(l);
    });
    foot.append(err, use);
    const paintList = () => {
      list.innerHTML = '';
      const q = find.value.trim().toLowerCase();
      const dirs = cur.dirs.filter(x => !q || x.name.toLowerCase().includes(q));
      dirs.slice(0, 500).forEach(x => {
        const b = btn('lib-row', '', () => go(x.path)); b.innerHTML = libIcon('folder', 18); b.appendChild(el('span', '', x.name));
        if (cur.sources.includes(x.path)) b.appendChild(el('span', 'lib-tag-n', 'added'));
        list.appendChild(b);
      });
      if (dirs.length > 500) list.appendChild(el('div', 'lib-side-note', `${dirs.length - 500} more: use the filter`));
      if (!dirs.length) list.appendChild(el('div', 'lib-side-note', cur.dirs.length ? 'No folder by that name.' : 'No folders in here.'));
    };
    const go = p => {
      const me = ++seq;
      err.textContent = ''; use.disabled = true;
      fetch('/api/library/browse' + (p ? '?path=' + encodeURIComponent(p) : ''), { cache: 'no-store' }).then(r => (r.ok ? r.json() : Promise.reject())).then(d => {
        if (me !== seq) return;
        cur = d; find.value = '';
        quick.innerHTML = '';
        if (d.mounts.length) { quick.appendChild(el('span', 'lib-tag-n', 'Mounted:')); d.mounts.forEach(m => { const b = btn('lib-chip' + (libUnder(d.path, m) ? ' on' : ''), m, () => go(m)); quick.appendChild(b); }); }
        crumb.innerHTML = '';
        const parts = d.path.split('/').filter(Boolean);
        crumb.appendChild(btn('lib-crumb-btn', '/', () => go('/')));
        parts.forEach((name, i) => { if (i) crumb.appendChild(el('span', 'lib-crumb-sep', '/')); crumb.appendChild(btn('lib-crumb-btn', name, () => go('/' + parts.slice(0, i + 1).join('/')))); });
        const type = btn('lib-link', 'Type a path', () => { crumb.innerHTML = ''; pathIn.value = d.path; crumb.appendChild(pathIn); pathIn.focus(); });
        crumb.appendChild(type);
        paintList();
        const root = d.path === d.root, dup = d.sources.includes(d.path);
        use.disabled = root || dup;
        err.textContent = dup ? 'This folder is already on your list.' : root ? 'Open a folder first.' : d.videos ? `${plural(d.videos, 'video')} directly in this folder` : '';
      }).catch(() => { if (me === seq) { err.textContent = 'That folder cannot be read. Is it mounted in the container?'; use.disabled = !cur || cur.path === cur.root; } });
    };
    pathIn.addEventListener('keydown', e => { if (e.key === 'Enter' && pathIn.value.trim()) go(pathIn.value.trim()); });
    find.addEventListener('input', () => { if (cur) paintList(); });
    list.textContent = 'Loading…';
    go('');
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // SETTINGS — the gear page. Stored on the server (settings.json) so every device shares them.
  // ═══════════════════════════════════════════════════════════════════════════

  const GEAR_PATH = '<path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>';
  const SETTINGS_KEY = 'sp_settings';
  let settings = { profileUrl: '', tgDb: '', tgSyncMin: 1, libScanMin: 10, debugBanner: false, numericName: '', numericMin: 10, numericMax: 23, scoutEnabled: false, scoutDaily: 100, scoutMin: 60, scoutFrom: 0, scoutTo: 23 };
  // The one-per-video number (10–23) is called "numeric tags" unless the user renames it in Settings
  const NUM_EMPTY = '#';
  const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // The numbers a video can be given: numericMin..numericMax (default 10–23, at most 50 of them)
  function numRange() {
    const lo = Number(settings.numericMin), hi = Number(settings.numericMax);
    return Number.isInteger(lo) && Number.isInteger(hi) && lo >= 0 && hi <= 999 && lo <= hi && hi - lo < 50 ? [lo, hi] : [10, 23];
  }
  const numList = () => { const [lo, hi] = numRange(), a = []; for (let n = lo; n <= hi; n++) a.push(n); return a; };
  // the choices to filter by: the range plus any number already in use outside it, so nothing becomes unreachable
  function numFilterList() {
    const set = new Set(numList());
    for (const id in levels) if (Number.isInteger(levels[id])) set.add(levels[id]);
    return [...set].sort((a, b) => a - b);
  }
  const numName = () => String(settings.numericName || '').trim() || 'numeric tags';
  let settingsTabActive = false;
  let settingsViewEl = null;

  (function loadSettingsInit() {
    try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch (_) {}
    fetch('/api/settings').then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d || !d.settings) return;
      Object.assign(settings, d.settings);
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
      if (typeof syncAuthorTabs === 'function') syncAuthorTabs();
      syncDebugBanner();
      if (listTabKind === 'library' && libPaintSide) libPaintSide();      // the pins
      if (settingsTabActive) renderSettingsView();
    }).catch(() => {});
  })();

  // Save changes; resolves to an error message, or '' when it was saved
  function saveSettings(patch) {
    Object.assign(settings, patch);
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
    return fetch('/api/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: patch }),
    }).then(r => (r.ok ? '' : 'The server did not accept that value.')).catch(() => 'Saved on this device only (the server could not be reached).');
  }

  // ttpull's own view of the archive (counts only), or null when ttpull is not reachable
  function ttpullStatus() {
    return fetch('/api/ttpull/archive-status').then(r => (r.ok ? r.json() : null)).then(d => (d && d.ok ? d.status : null)).catch(() => null);
  }

  // Address template -> address for one username ('' when no valid template is set)
  function profileUrlTemplateOk(t) { return /^https?:\/\//i.test(t) && t.includes('{username}'); }
  function profileUrlFor(name) {
    const t = String(settings.profileUrl || '').trim();
    return profileUrlTemplateOk(t) ? t.split('{username}').join(encodeURIComponent(name)) : '';
  }

  function showSettingsTab() {
    const mobile = isMobilePlayer();
    if (settingsTabActive && settingsViewEl && settingsViewEl.style.display !== 'none') return;
    if (!mobile) {
      if (listTabKind) hideListView();
      if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
      if (logTabActive) hideLogView();
      if (activeAuthorId) hideAuthorView(false);
      if (starsTabActive) {
        starsTabActive = false;
        if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
      }
      closePlayer();
      document.querySelector('main')?.style.setProperty('display', 'none');
    }
    closeVideoOverlay();
    settingsTabActive = true;
    if (!settingsViewEl) {
      settingsViewEl = document.createElement('div');
      settingsViewEl.id = 'settings-view';
      const main = document.querySelector('main');
      if (main && !mobile) main.parentNode.insertBefore(settingsViewEl, main); else document.body.appendChild(settingsViewEl);
    }
    settingsViewEl.style.display = 'flex';
    _dlCfg = null;            // re-read ttpull's setting every time the page is opened
    renderSettingsView();
    syncNavActive();
    archiveDbPromise().then(() => { if (settingsTabActive) renderSettingsView(); }).catch(() => {});
  }

  function hideSettingsView() {
    settingsTabActive = false;
    if (settingsViewEl) settingsViewEl.style.display = 'none';
    syncNavActive();
  }

  // ── Downloader check interval (ttpull) ───────────────────────────────────────
  // The value lives in ttpull; kashibox reads and changes it through /api/ttpull/settings.
  let _dlCfg = null;          // { syncIntervalMinutes, paused, min, max, nextRunAt } | { error } | null while unknown
  let _dlLoading = false;

  function loadDownloaderSettings() {
    if (_dlLoading) return;
    _dlLoading = true;
    fetch('/api/ttpull/settings', { cache: 'no-store' })
      .then(r => r.json())
      .then(j => { _dlCfg = j && j.ok ? j.settings : { error: (j && j.error) || 'ttpull is not reachable' }; })
      .catch(() => { _dlCfg = { error: 'ttpull is not reachable' }; })
      .finally(() => { _dlLoading = false; if (settingsTabActive) renderSettingsView(); });
  }

  function dlWhen(iso) {
    const d = iso ? new Date(iso) : null;
    return d && !isNaN(d) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  }

  function dlStatusText(cfg) {
    if (cfg.paused) return 'Paused: ttpull will not check for new videos on its own.';
    const t = dlWhen(cfg.nextRunAt);
    return t ? `Checking every ${cfg.syncIntervalMinutes} minutes. Next check about ${t}.` : `Checking every ${cfg.syncIntervalMinutes} minutes.`;
  }

  // Hidden videos: the ones you hid, newest first, each with an Unhide button
  function showHiddenManager() {
    document.getElementById('sp-hidden-mgr')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'sp-hidden-mgr';
    const head = document.createElement('div');
    head.className = 'hm-head';
    const title = document.createElement('div');
    title.className = 'hm-title';
    const allBtn = document.createElement('button');
    allBtn.className = 'set-btn';
    allBtn.textContent = 'Unhide all';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'set-btn';
    closeBtn.textContent = 'Close';
    head.append(title, allBtn, closeBtn);
    const grid = document.createElement('div');
    grid.className = 'hm-grid';
    wrap.append(head, grid);
    document.body.appendChild(wrap);
    const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    closeBtn.addEventListener('click', close);
    const LIMIT = 150;
    const paint = () => {
      const ids = Object.entries(hidden).sort((a, b) => b[1] - a[1]).map(([id]) => id);
      title.textContent = ids.length ? `Hidden videos (${ids.length.toLocaleString()})` : 'No hidden videos';
      allBtn.style.display = ids.length ? '' : 'none';
      grid.innerHTML = '';
      if (!ids.length) { const n = document.createElement('div'); n.className = 'hm-note'; n.textContent = 'Videos you hide appear here, so you can bring them back.'; grid.appendChild(n); return; }
      ids.slice(0, LIMIT).forEach(id => {
        const card = document.createElement('div');
        card.className = 'hm-card';
        const img = document.createElement('img');
        img.loading = 'lazy'; img.src = coverSrcFor(id); img.alt = '';
        img.onerror = () => { img.style.visibility = 'hidden'; };
        const b = document.createElement('button');
        b.className = 'set-btn'; b.textContent = 'Unhide';
        b.addEventListener('click', () => { unhideVideos([id]); card.remove(); paintCount(); });
        card.append(img, b);
        grid.appendChild(card);
      });
      if (ids.length > LIMIT) { const n = document.createElement('div'); n.className = 'hm-note'; n.textContent = `Showing the ${LIMIT} most recently hidden of ${ids.length.toLocaleString()}.`; grid.appendChild(n); }
    };
    const paintCount = () => { if (!hiddenCount()) paint(); else title.textContent = `Hidden videos (${hiddenCount().toLocaleString()})`; };
    allBtn.addEventListener('click', () => {
      if (!window.confirm(`Unhide all ${hiddenCount().toLocaleString()} videos?`)) return;
      unhideAll(); paint();
    });
    paint();
  }

  function renderSettingsView() {
    if (!settingsViewEl || !settingsTabActive) return;
    const keepFocus = settingsViewEl.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    if (keepFocus) return;   // do not rebuild the page under someone who is typing
    settingsViewEl.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'set-wrap';

    const head = document.createElement('div');
    head.className = 'set-head';
    const back = document.createElement('button');
    back.className = 'set-back';
    back.textContent = '‹ Back';
    back.addEventListener('click', () => hideSettingsView());
    const h = document.createElement('h2');
    h.textContent = 'Settings';
    head.append(back, h);
    wrap.appendChild(head);

    const section = (title, note) => {
      const sec = document.createElement('section');
      sec.className = 'set-section';
      const t = document.createElement('h3'); t.textContent = title; sec.appendChild(t);
      if (note) { const n = document.createElement('p'); n.className = 'set-note'; n.textContent = note; sec.appendChild(n); }
      wrap.appendChild(sec);
      return sec;
    };

    // ── profile link ──
    const prof = section('Profile link', 'Double-click a username tab to open that account’s profile. Enter the web address of a profile page and put {username} where the username goes. Keep any characters the site needs around it, for example an @ before {username}. Use \u201cTry it\u201d below to check the result. Leave it empty to turn this off.');
    const input = document.createElement('input');
    input.className = 'set-input';
    input.type = 'url';
    input.placeholder = 'https://example.com/@{username}';
    input.value = settings.profileUrl || '';
    input.autocomplete = 'off'; input.autocapitalize = 'off'; input.spellcheck = false;
    const status = document.createElement('div');
    status.className = 'set-status';
    const preview = document.createElement('div');
    preview.className = 'set-preview';
    const paint = () => {
      const v = input.value.trim();
      const ok = !v || profileUrlTemplateOk(v);
      input.classList.toggle('bad', !ok);
      if (!v) { status.textContent = 'Off: double-clicking a username tab does nothing.'; preview.textContent = ''; return; }
      if (!ok) { status.textContent = 'Needs to start with http:// or https:// and contain {username}.'; preview.textContent = ''; return; }
      preview.textContent = 'Example: ' + v.split('{username}').join('example');
    };
    let timer = null;
    input.addEventListener('input', () => {
      paint();
      clearTimeout(timer);
      const v = input.value.trim();
      if (v && !profileUrlTemplateOk(v)) return;
      timer = setTimeout(() => {
        saveSettings({ profileUrl: v }).then(msg => {
          status.textContent = msg || (v ? 'Saved.' : 'Off: double-clicking a username tab does nothing.');
          syncAuthorTabs();
        });
      }, 450);
    });
    // Try it: type a real username and open the address this setting produces
    const tryRow = document.createElement('div');
    tryRow.className = 'set-try';
    const tryIn = document.createElement('input');
    tryIn.className = 'set-input set-try-input';
    tryIn.type = 'text';
    tryIn.placeholder = 'Try a username';
    tryIn.autocomplete = 'off'; tryIn.autocapitalize = 'off'; tryIn.spellcheck = false;
    const tryBtn = document.createElement('button');
    tryBtn.className = 'set-btn';
    tryBtn.textContent = 'Open';
    const tryNow = () => {
      const name = tryIn.value.trim().replace(/^@/, '');
      // use what is typed above even if it has not finished saving
      const t = input.value.trim();
      const url = name && profileUrlTemplateOk(t) ? t.split('{username}').join(encodeURIComponent(name)) : '';
      if (!url) { status.textContent = !name ? 'Type a username to try.' : 'Fix the address above first.'; return; }
      status.textContent = 'Opened: ' + url;
      window.open(url, '_blank', 'noopener');
    };
    tryBtn.addEventListener('click', tryNow);
    tryIn.addEventListener('keydown', e => { if (e.key === 'Enter') tryNow(); });
    tryRow.append(tryIn, tryBtn);
    prof.append(input, status, preview, tryRow);
    paint();
    if (settings.profileUrl) status.textContent = 'Saved.';

    // ── numeric tags ──
    const numSec = section('Numeric tags', 'A video can carry one number from the range you set below (10 to 23 to start with). The name is shown across the app (buttons, the Stars filter and its page). Pick whatever fits how you use it; leave the name empty to go back to \u201cnumeric tags\u201d.');
    const numIn = document.createElement('input');
    numIn.className = 'set-input';
    numIn.type = 'text'; numIn.maxLength = 30;
    numIn.placeholder = 'numeric tags';
    numIn.value = settings.numericName || '';
    numIn.autocomplete = 'off'; numIn.spellcheck = false;
    const numStatus = document.createElement('div');
    numStatus.className = 'set-status';
    let numTimer = null;
    numIn.addEventListener('input', () => {
      clearTimeout(numTimer);
      numTimer = setTimeout(() => {
        saveSettings({ numericName: numIn.value.trim() }).then(msg => {
          numStatus.textContent = msg || 'Saved. Buttons already on screen update when you next open them.';
          if (starsTabActive) renderStarsView();
        });
      }, 450);
    });
    const rangeRow = document.createElement('div');
    rangeRow.className = 'set-try';
    const mkNum = (val, label) => {
      const i = document.createElement('input');
      i.className = 'set-input set-try-input'; i.type = 'number'; i.min = '0'; i.max = '999'; i.step = '1';
      i.value = String(val); i.setAttribute('aria-label', label); i.style.maxWidth = '90px';
      return i;
    };
    const [curLo, curHi] = numRange();
    const loIn = mkNum(curLo, 'Lowest number'), hiIn = mkNum(curHi, 'Highest number');
    const dash = document.createElement('span'); dash.textContent = ' to '; dash.style.color = '#aaa';
    let rangeTimer = null;
    const saveRange = () => {
      const lo = parseInt(loIn.value, 10), hi = parseInt(hiIn.value, 10);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi > 999 || lo > hi) { numStatus.textContent = 'Use whole numbers from 0 to 999, lowest first.'; return; }
      if (hi - lo >= 50) { numStatus.textContent = 'At most 50 numbers in the range.'; return; }
      clearTimeout(rangeTimer);
      rangeTimer = setTimeout(() => {
        saveSettings({ numericMin: lo, numericMax: hi }).then(msg => {
          numStatus.textContent = msg || 'Saved. Videos that already have a number outside this range keep it.';
          if (starsTabActive) renderStarsView();
        });
      }, 450);
    };
    loIn.addEventListener('input', saveRange); hiIn.addEventListener('input', saveRange);
    rangeRow.append(loIn, dash, hiIn);
    numSec.append(numIn, rangeRow, numStatus);

    // ── archive summary ──
    const d = _dbCache;
    const arch = section('Archive');
    const list = document.createElement('div');
    list.className = 'set-facts';
    const fact = (label, value) => {
      const row = document.createElement('div');
      const a = document.createElement('span'); a.textContent = label;
      const b = document.createElement('b'); b.textContent = value;
      row.append(a, b); list.appendChild(row);
    };
    if (d) {
      const likesN = ((d.likes && d.likes.downloaded) || []).length, favsN = ((d.bookmarked && d.bookmarked.downloaded) || []).length;
      fact('Videos the database knows about (downloaded or not)', Object.keys(d.videos).length.toLocaleString());
      fact('Likes the database lists as downloaded', likesN.toLocaleString());
      fact('Favorites the database lists as downloaded', favsN.toLocaleString());
      fetch('/api/archive/disk').then(r => (r.ok ? r.json() : null)).then(k => {
        if (!k || !settingsTabActive || !list.isConnected) return;
        const gap = (disk, listed) => (disk === listed ? '' : ' (' + Math.abs(disk - listed).toLocaleString() + (disk > listed ? ' more' : ' fewer') + ' than the database lists)');
        fact('Video files in the Likes folder', k.likes.toLocaleString() + gap(k.likes, likesN));
        fact('Video files in the Favorites folder', k.favorites.toLocaleString() + gap(k.favorites, favsN));
        if (k.following) fact('Video files in the Following folders', k.following.toLocaleString());
      }).catch(() => {});
      fact('Accounts followed', followedAuthors().length.toLocaleString());
      fact('Stars / groups', `${Object.keys(stars).length.toLocaleString()} / ${groups.length.toLocaleString()}`);
    } else {
      fact('Archive', _dbFailed ? 'not available yet' : 'loading…');
    }
    arch.appendChild(list);
    ttpullStatus().then(st => {
      if (!st || !settingsTabActive || !list.isConnected) return;
      fact('ttpull', st.initialized ? 'connected' : 'connected, archive not created yet');
      if (st.lastWrite) {
        const when = new Date(st.lastWrite);
        if (!isNaN(when)) fact('Archive last updated', when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
      }
    });

    // ── downloader schedule ──
    const dl = section('Downloader', 'How often ttpull looks for new likes and favorites. Each check opens a browser and makes some requests on your account, so a longer interval is gentler. 0 pauses the checks.');
    const dlRow = document.createElement('div');
    dlRow.className = 'set-try';
    const dlIn = document.createElement('input');
    dlIn.className = 'set-input set-try-input';
    dlIn.type = 'number'; dlIn.min = '0'; dlIn.max = '1440'; dlIn.step = '1';
    dlIn.setAttribute('aria-label', 'Minutes between checks');
    dlIn.style.maxWidth = '110px';
    const dlUnit = document.createElement('span');
    dlUnit.textContent = ' minutes'; dlUnit.style.color = '#aaa';
    const dlStatus = document.createElement('div');
    dlStatus.className = 'set-status';
    const dlPresets = document.createElement('div');
    dlPresets.className = 'set-try';
    dlRow.append(dlIn, dlUnit);
    dl.append(dlRow, dlPresets, dlStatus);

    const cfg = _dlCfg;
    if (!cfg) {
      dlIn.disabled = true; dlStatus.textContent = 'Loading…';
      loadDownloaderSettings();
    } else if (cfg.error) {
      dlIn.disabled = true; dlStatus.textContent = cfg.error;
    } else {
      dlIn.value = String(cfg.syncIntervalMinutes);
      dlStatus.textContent = dlStatusText(cfg);
      const lo = cfg.min || 10, hi = cfg.max || 1440;
      const apply = (minutes) => {
        dlStatus.textContent = 'Saving…';
        fetch('/api/ttpull/settings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncIntervalMinutes: minutes }),
        }).then(r => r.json().catch(() => ({ ok: false, error: 'unexpected reply' })))
          .then(j => {
            if (j && j.ok) { _dlCfg = j.settings; dlStatus.textContent = 'Saved. ' + dlStatusText(j.settings); }
            else dlStatus.textContent = (j && j.error) || 'Could not save.';
          })
          .catch(() => { dlStatus.textContent = 'Could not reach the server.'; });
      };
      let dlTimer = null;
      dlIn.addEventListener('input', () => {
        clearTimeout(dlTimer);
        const raw = dlIn.value.trim();
        const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
        if (!Number.isInteger(n) || (n !== 0 && (n < lo || n > hi))) {
          dlStatus.textContent = `Use 0 to pause, or a whole number from ${lo} to ${hi}.`;
          return;
        }
        dlTimer = setTimeout(() => apply(n), 600);
      });
      [[15, '15 min'], [30, '30 min'], [60, '1 hour'], [360, '6 hours'], [0, 'Pause']].forEach(([m, label]) => {
        const b = document.createElement('button');
        b.className = 'set-btn';
        b.textContent = label;
        b.addEventListener('click', () => { clearTimeout(dlTimer); dlIn.value = String(m); apply(m); });
        dlPresets.appendChild(b);
      });
    }

    // ── library folders ──
    const libSec = section('Library', 'Folders of the server (the ones you mounted in compose) whose videos you can browse and add on the Library page. Files are never changed or deleted.');
    const libList = document.createElement('div');
    libList.className = 'lib-dirs';
    const libRow = document.createElement('div');
    libRow.className = 'set-try';
    libRow.append(btn('set-btn', 'Add a folder…', () => showLibraryFolderPicker(paintLib)), btn('set-btn', 'Open the Library', () => { hideSettingsView(); if (isMobilePlayer()) setMobileTab('favs'); showListTab('library'); }));
    libSec.append(libList, libRow);
    const scanRow = document.createElement('label'); scanRow.className = 'set-check lib-scan';
    const scanIn = document.createElement('input'); scanIn.type = 'number'; scanIn.min = '1'; scanIn.max = '1440'; scanIn.className = 'set-input lib-scan-min'; scanIn.value = String(settings.libScanMin || 10);
    scanIn.addEventListener('change', () => { const m = Math.round(Number(scanIn.value)); if (m >= 1 && m <= 1440) saveSettings({ libScanMin: m }); else scanIn.value = String(settings.libScanMin || 10); });
    scanRow.append('Look for new videos in synced folders every', scanIn, 'minutes');
    libSec.appendChild(scanRow);
    function paintLib() {
      loadLibrary(true).then(() => {
        if (!libList.isConnected) return;
        libList.innerHTML = '';
        const dirs = (libInfo && libInfo.dirs) || [];
        if (!dirs.length) libList.appendChild(el('div', 'set-status', 'No folders yet.'));
        dirs.forEach(d => {
          const row = el('div', 'lib-dir-row');
          row.append(el('span', '', d + (libInfo.watch.includes(d) ? ' (kept in sync)' : '')), btn('set-btn', 'Remove', () => { if (libConfirm('Take this folder off the list? Its videos that are in your library stay there, and no file is touched.')) libPost({ removeDir: d }).then(() => paintLib()); }));
          libList.appendChild(row);
        });
        libList.appendChild(el('div', 'set-status', `${plural((libItems || []).length, 'video')} in your library.`));
      });
    }
    paintLib();

    // ── For You scout ──
    const sc = section('For You scout', 'A program on your server can look through the For You feed and suggest videos for you to open and like yourself, judged by the tags you taught the AI tagger. It never likes, follows or posts anything, and it stops and tells you if the site asks it to verify. Picks appear in the For You tab. It is off until you turn it on.');
    const scStatus = document.createElement('div');
    scStatus.className = 'set-status';
    const scOn = document.createElement('label');
    scOn.className = 'set-check';
    const scCb = document.createElement('input');
    scCb.type = 'checkbox';
    scCb.checked = Boolean(settings.scoutEnabled);
    const scTxt = document.createElement('span');
    scTxt.textContent = 'Look for picks';
    scCb.addEventListener('change', () => saveSettings({ scoutEnabled: scCb.checked }).then(m => {
      scStatus.textContent = m || (scCb.checked ? 'On. The scout starts at its next check.' : 'Off. The scout stops at its next check.');
    }));
    scOn.append(scCb, scTxt);
    sc.appendChild(scOn);
    const scNum = (label, unit, key, min, max, fallback) => {
      const row = document.createElement('div');
      row.className = 'set-try';
      const lab = document.createElement('span'); lab.textContent = label; lab.style.cssText = 'color:#ccc;font-size:14px;flex:1;min-width:0';
      const inp = document.createElement('input');
      inp.className = 'set-input set-try-input'; inp.type = 'number'; inp.min = String(min); inp.max = String(max); inp.step = '1';
      inp.value = String(Number.isInteger(settings[key]) ? settings[key] : fallback); inp.style.maxWidth = '84px';
      const u = document.createElement('span'); u.textContent = unit; u.style.cssText = 'color:#888;font-size:13px';
      let t = null;
      inp.addEventListener('input', () => {
        clearTimeout(t);
        const v = parseInt(inp.value, 10);
        if (!Number.isInteger(v) || v < min || v > max) { scStatus.textContent = label + ': a whole number from ' + min + ' to ' + max + '.'; return; }
        t = setTimeout(() => saveSettings({ [key]: v }).then(m => { scStatus.textContent = m || 'Saved.'; }), 450);
      });
      row.append(lab, inp, u);
      sc.appendChild(row);
    };
    scNum('Videos to look at per day', 'videos', 'scoutDaily', 0, 1000, 100);
    scNum('Only suggest picks scoring at least', '%', 'scoutMin', 0, 100, 60);
    const hoursRow = document.createElement('div');
    hoursRow.className = 'set-try';
    const hLab = document.createElement('span'); hLab.textContent = 'Only look between these hours'; hLab.style.cssText = 'color:#ccc;font-size:14px;flex:1;min-width:0';
    const mkHour = key => {
      const i = document.createElement('input');
      i.className = 'set-input set-try-input'; i.type = 'number'; i.min = '0'; i.max = '23'; i.step = '1'; i.style.maxWidth = '64px';
      i.value = String(Number.isInteger(settings[key]) ? settings[key] : (key === 'scoutFrom' ? 0 : 23));
      return i;
    };
    const hFrom = mkHour('scoutFrom'), hTo = mkHour('scoutTo');
    let hTimer = null;
    const hSave = () => {
      const a = parseInt(hFrom.value, 10), b = parseInt(hTo.value, 10);
      if (![a, b].every(v => Number.isInteger(v) && v >= 0 && v <= 23)) { scStatus.textContent = 'Hours are whole numbers from 0 to 23.'; return; }
      clearTimeout(hTimer);
      hTimer = setTimeout(() => saveSettings({ scoutFrom: a, scoutTo: b }).then(m => { scStatus.textContent = m || (a <= b ? 'Saved: from ' + a + ':00 to ' + b + ':59.' : 'Saved: from ' + a + ':00 through the night to ' + b + ':59.'); }), 450);
    };
    hFrom.addEventListener('input', hSave); hTo.addEventListener('input', hSave);
    const hDash = document.createElement('span'); hDash.textContent = 'to'; hDash.style.cssText = 'color:#888;font-size:13px';
    hoursRow.append(hLab, hFrom, hDash, hTo);
    sc.append(hoursRow, scStatus);
    scStatus.textContent = 'Checking the scout…';
    fetch('/api/scout', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(d => {
      if (!scStatus.isConnected || scStatus.textContent !== 'Checking the scout…') return;
      scStatus.textContent = d && d.status ? scoutStatusText(d.status) : (d && d.available ? 'No status from the scout yet.' : 'The scout has not run yet.');
    }).catch(() => { if (scStatus.textContent === 'Checking the scout…') scStatus.textContent = ''; });

    // ── hidden videos ──
    const hid = section('Hidden videos', 'Hide a video from a thumbnail, the player or the Home feed. It disappears from every list, the feed and the TV, and is never deleted. Bring videos back here.');
    const hidStatus = document.createElement('div');
    hidStatus.className = 'set-status';
    const nHid = hiddenCount();
    hidStatus.textContent = nHid ? `${nHid.toLocaleString()} hidden video${nHid !== 1 ? 's' : ''}.` : 'Nothing is hidden.';
    const hidRow = document.createElement('div');
    hidRow.className = 'set-try';
    const reviewBtn = document.createElement('button');
    reviewBtn.className = 'set-btn';
    reviewBtn.textContent = 'Review hidden videos';
    reviewBtn.disabled = !nHid;
    reviewBtn.addEventListener('click', () => showHiddenManager());
    hidRow.appendChild(reviewBtn);
    hid.append(hidStatus, hidRow);

    // ── Telegram downloader pins ──
    const tg = section('Telegram downloader', 'Videos you pin in the Telegram downloader show up in the Library tab by themselves, tagged \u201ctg\u201d. Unpin one there and it leaves the Library. The downloader’s files and database are only read, never changed. Give the path to its db.sqlite as this server sees it; its downloads folder must sit next to it.');
    const tgRow = document.createElement('div');
    tgRow.className = 'set-try';
    const tgIn = document.createElement('input');
    tgIn.className = 'set-input'; tgIn.type = 'text'; tgIn.placeholder = '/library2/telegram/db.sqlite'; tgIn.autocomplete = 'off'; tgIn.spellcheck = false;
    tgIn.value = settings.tgDb || '';
    const tgBtn = document.createElement('button');
    tgBtn.className = 'set-btn'; tgBtn.textContent = 'Sync now';
    const tgStatus = document.createElement('div'); tgStatus.className = 'set-status';
    const tgShow = st => {
      const l = st && st.last;
      if (!st || !st.configured) { tgStatus.textContent = 'Off. Enter the path to turn it on.'; return; }
      if (!l) { tgStatus.textContent = 'Waiting for the first sync…'; return; }
      const when = scoutAgo(l.at);
      tgStatus.textContent = l.ok
        ? l.rows + ' pinned video' + (l.rows === 1 ? '' : 's') + ' (' + l.found + ' file' + (l.found === 1 ? '' : 's') + ' found); ' + l.added + ' added, ' + l.removed + ' removed. Synced ' + when + '.' + (l.tagError ? ' ' + (TG_ERR[l.tagError] || 'The \u201ctg\u201d tag could not be saved yet.') : '')
        : (TG_ERR[l.error] || 'Sync failed (' + l.error + ').') + ' (' + when + ')';
    };
    const tgSync = () => {
      tgBtn.disabled = true; tgStatus.textContent = 'Syncing…';
      return fetch('/api/library/tg-sync', { method: 'POST' }).then(r => (r.ok ? r.json() : null)).then(st => {
        tgShow(st);
        if (st && st.last && st.last.ok && (st.last.added || st.last.removed)) loadLibrary(true).catch(() => {});
      }).catch(() => { tgStatus.textContent = 'Could not reach the server.'; }).finally(() => { tgBtn.disabled = false; });
    };
    let tgTimer = null;
    tgIn.addEventListener('input', () => {
      clearTimeout(tgTimer);
      tgTimer = setTimeout(() => {
        const v = tgIn.value.trim();
        if (v && !(v.startsWith('/') && /\.(sqlite3?|db)$/i.test(v))) { tgStatus.textContent = 'Use the full path to the .sqlite file, starting with /.'; return; }
        saveSettings({ tgDb: v }).then(m => { if (m) { tgStatus.textContent = m; return; } if (v) tgSync(); else tgShow({ configured: false }); });
      }, 600);
    });
    tgBtn.addEventListener('click', tgSync);
    tgRow.append(tgIn, tgBtn);
    const tgEvery = document.createElement('div');
    tgEvery.className = 'set-try';
    const tgEveryLab = document.createElement('span'); tgEveryLab.textContent = 'Check for new pins every'; tgEveryLab.style.cssText = 'color:#ccc;font-size:14px;flex:1;min-width:0';
    const tgEveryIn = document.createElement('input');
    tgEveryIn.className = 'set-input set-try-input'; tgEveryIn.type = 'number'; tgEveryIn.min = '1'; tgEveryIn.max = '1440'; tgEveryIn.step = '1'; tgEveryIn.style.maxWidth = '84px';
    tgEveryIn.value = String(Number.isInteger(settings.tgSyncMin) ? settings.tgSyncMin : 1);
    const tgEveryUnit = document.createElement('span'); tgEveryUnit.textContent = 'min'; tgEveryUnit.style.cssText = 'color:#888;font-size:13px';
    let tgEveryTimer = null;
    tgEveryIn.addEventListener('input', () => {
      clearTimeout(tgEveryTimer);
      const v = parseInt(tgEveryIn.value, 10);
      if (!Number.isInteger(v) || v < 1 || v > 1440) { tgStatus.textContent = 'Minutes between checks: a whole number from 1 to 1440.'; return; }
      tgEveryTimer = setTimeout(() => saveSettings({ tgSyncMin: v }).then(m => { tgStatus.textContent = m || 'Saved: every ' + v + ' minute' + (v === 1 ? '' : 's') + '.'; }), 450);
    });
    tgEvery.append(tgEveryLab, tgEveryIn, tgEveryUnit);
    tg.append(tgRow, tgEvery, tgStatus);
    fetch('/api/library/tg-sync', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(st => { if (tgStatus.isConnected && tgStatus.textContent === '') tgShow(st); }).catch(() => {});

    // ── IINA (the video player on a Mac) ──
    if (ON_MAC) {
      const ii = section('IINA', 'Star, tag and hide videos while you watch them in IINA. Download the plugin and open the file with IINA (1.4 or later), then allow what it asks for and restart IINA. This server\u2019s address is already filled in. Right-click a video here to play it in IINA.');
      const a = el('a', 'set-btn', 'Download the IINA plugin'); a.href = '/api/iina/kashibox.iinaplgz'; a.style.textDecoration = 'none';
      ii.appendChild(a);
    }

    // ── Jellyfin ──
    const jfs = section('Jellyfin', 'Turn a tag into a Jellyfin library: open the \u22ef next to a tag. The library gets links to the tag\u2019s videos (no copies) and follows the tag. Jellyfin only needs to see the links folders, not your video folders. Links cannot cross mounts, so each place your videos are in (like /library1 and /library2) needs a links folder inside it. Make an API key in Jellyfin under Dashboard, API Keys; it is kept on this server and never sent to the browser.');
    const jfIn = (label, placeholder, type, into) => {
      const r = el('label', 'set-try jf-row'), i = el('input', 'set-input');
      i.type = type || 'text'; i.placeholder = placeholder; i.autocomplete = type === 'password' ? 'new-password' : 'off'; i.spellcheck = false;
      r.append(el('span', 'jf-label', label), i); (into || jfs).appendChild(r);
      return i;
    };
    const jfUrl = jfIn('Address', 'http://192.168.1.10:8096'), jfKey = jfIn('API key', 'Paste the key', 'password');
    const jfPlaces = el('div'); jfs.appendChild(jfPlaces);
    let jfRows = [];
    const jfAddRow = p => {
      const box = el('div', 'jf-place'), n = jfRows.length;
      jfPlaces.appendChild(box);
      const row = { box, dir: jfIn('Links folder, on this server', `/library${n + 1}/.kashibox-jellyfin`, 'text', box), seen: jfIn('The same folder, in Jellyfin', '/kashibox' + (n ? n + 1 : ''), 'text', box) };
      if (p) { row.dir.value = p.linkDir; row.seen.value = p.seenAs; }
      if (n) box.appendChild(btn('lib-link', 'Remove this folder', () => { box.remove(); jfRows = jfRows.filter(x => x !== row); }));
      jfRows.push(row);
    };
    jfAddRow();
    jfs.appendChild(btn('lib-link jf-more', '+ Another links folder', () => jfAddRow()));
    const jfStatus = el('div', 'set-status'), jfList = el('div', 'jf-list');
    const jfPaint = () => {
      jfList.innerHTML = '';
      if (!jf) return;
      Object.entries(jf.tags).forEach(([id, t]) => {
        const g = groups.find(x => x.id === id), l = t.last;
        const r = el('div', 'jf-item');
        const text = el('div', 'jf-item-text');
        text.append(el('div', '', t.library), el('div', 'jf-item-note', (g ? '' : 'The tag was deleted. ') + (!l ? 'Not filled yet.' : (l.ok ? jfSummary(l) : jfError(l.error)) + ' \u00b7 changed ' + scoutAgo(l.at))));
        r.append(text);
        if (g) r.append(btn('set-btn', 'Update', () => { jfStatus.textContent = 'Updating…'; jfPost({ make: id }).then(x => { jfStatus.textContent = x.error ? jfError(x.error) : 'Up to date.'; jfPaint(); }); }));
        r.append(btn('set-btn', 'Remove', () => jfRemove(id, jfPaint)));
        jfList.appendChild(r);
      });
    };
    const jfShow = () => {
      if (!jf) return;
      jfUrl.value = jf.url; jfKey.value = '';
      jfPlaces.innerHTML = ''; jfRows = []; (jf.places.length ? jf.places : [null]).forEach(jfAddRow);
      jfKey.placeholder = jf.hasKey ? 'Saved. Paste a new one to replace it' : 'Paste the key';
      jfPaint();
    };
    const jfSave = btn('set-btn', 'Save and test', () => {
      const places = jfRows.map(r => ({ linkDir: r.dir.value.trim(), seenAs: r.seen.value.trim() })).filter((p, i) => !i || p.linkDir || p.seenAs);
      if (!jfUrl.value.trim() || places.some(p => !p.linkDir || !p.seenAs) || !(jfKey.value.trim() || (jf && jf.hasKey && jfUrl.value.trim().replace(/\/+$/, '') === jf.url))) { jfStatus.textContent = 'Fill in all the fields.'; return; }
      jfSave.disabled = true; jfStatus.textContent = 'Testing…';
      jfPost({ config: { url: jfUrl.value.trim(), key: jfKey.value.trim(), places } })
        .then(r => { if (r.error) return r; jfShow(); return jfPost({ test: true }); })
        .then(r => { jfStatus.textContent = r.error ? jfError(r.error, r.place) : `Connected to Jellyfin ${r.version}. Use the \u22ef next to a tag to make a library.`; })
        .finally(() => { jfSave.disabled = false; });
    });
    jfs.append(jfSave, jfStatus, jfList);
    jfLoad().then(d => { if (d.error) jfStatus.textContent = jfError(d.error); else if (jfs.isConnected) jfShow(); });

    // ── this device ──
    const dev = section('This device');
    const dbgRow = document.createElement('label');
    dbgRow.className = 'set-check';
    const dbg = document.createElement('input');
    dbg.type = 'checkbox';
    dbg.checked = Boolean(settings.debugBanner);
    const dbgText = document.createElement('span');
    dbgText.textContent = 'Show the debug banner at startup (app and Cast diagnostics, visible for 20 seconds)';
    dbg.addEventListener('change', () => { saveSettings({ debugBanner: dbg.checked }); syncDebugBanner(true); });
    dbgRow.append(dbg, dbgText);
    dev.appendChild(dbgRow);
    const info = document.createElement('button');
    info.className = 'set-btn';
    info.textContent = 'Show device info';
    info.addEventListener('click', () => showDeviceInfo());
    dev.appendChild(info);

    settingsViewEl.appendChild(wrap);
  }

  let starsTabActive = false;
  let starsViewEl    = null;
  let activeView       = '__tagged__'; // null (All Stars / selected groups) | '__tagged__' | '__super__' | '__lvl_groups__' | '__ungrouped__' (Untagged) | '__disappeared__'
  let activeGroupIds   = new Set();   // empty = all stars; non-empty = videos that are in every selected group (a filter)
  let activeLvl        = new Set();   // empty = no filter; set of numbers = multi-select
  let mobileStarsLvlOpen = false;     // mobile: whether inline lvl strip is visible
  let mobileStarsGroupsOpen = false;  // mobile: whether group picker panel is expanded
  let groupSortOrder   = 'alpha';     // 'alpha' | 'count'
  let starsViewKey = '';            // which view/filters the stars grid last showed
  let starsContextItems = [];       // items of the rendered grid, in order
  let starsContextCache = null;     // player contexts built from them when a video is opened (lists can be huge)
  function setStarsContext(items) { starsContextItems = items; starsContextCache = null; }
  function getStarsContext() {
    // Light entries on purpose: the players look up the author and caption themselves, and the
    // list can hold tens of thousands of videos
    if (!starsContextCache) {
      starsContextCache = starsContextItems.map(item => {
        const s = item.lvlOnly ? item : (stars[item.id] || item);
        return { id: s.id, coverSrc: s.coverSrc, videoPath: getVideoPath(s.coverSrc), authorName: s.authorName || '', desc: s.desc || '' };
      });
    }
    return starsContextCache;
  }

  function showStarsTab() {
    if (settingsTabActive) hideSettingsView();
    if (listTabKind) hideListView();
    if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
    if (logTabActive) hideLogView();
    if (activeAuthorId) hideAuthorView();
    starsTabActive = true;
    if (!isMobilePlayer()) closePlayer();
    document.querySelector('main')?.style.setProperty('display', 'none');

    if (isMobilePlayer()) { activeMobileTab = 'stars'; updateMobileNavActive(); }
    else {
      document.querySelectorAll('nav .author-tab.active, nav .log-tab.active, nav .autotag-tab.active, nav .scout-tab.active').forEach(el => el.classList.remove('active'));
      document.querySelector('nav .stars-tab')?.classList.add('active');
    }

    const main = document.querySelector('main');
    if (!starsViewEl) {
      starsViewEl = document.createElement('div');
      starsViewEl.id = 'stars-view';
      main?.parentNode.insertBefore(starsViewEl, main);
    }
    starsViewEl.style.display = 'flex';
    renderStarsView();
  }

  function showMainContent() {
    if (settingsTabActive) hideSettingsView();
    if (listTabKind) hideListView();
    if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
    if (logTabActive) hideLogView();
    if (activeAuthorId) hideAuthorView();
    starsTabActive = false;
    document.querySelector('main')?.style.removeProperty('display');
    if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
    if (!isMobilePlayer()) document.querySelector('nav .stars-tab')?.classList.remove('active');
  }

  function renderStarsView() {
    if (!starsViewEl) return;
    // Re-rendering after a tag/star/level change must not throw you back to the top of a long list:
    // remember how far the same view was loaded and scrolled
    const viewKey = [activeView, [...activeGroupIds].sort().join(','), [...activeLvl].sort().join(','), getSort('stars'), labelMode, activeAiTag].join('|');
    const prevGrid = starsViewEl.querySelector('#stars-grid');
    const keep = (prevGrid && starsViewKey === viewKey)
      ? { loaded: prevGrid.querySelectorAll('.stars-grid-card').length, scroll: prevGrid.scrollTop }
      : null;
    starsViewKey = viewKey;
    releaseGridPreviews(starsViewEl);
    starsViewEl.innerHTML = '';
    if (labelMode === 'ai') { renderAiStarsView(keep); return; }

    // ── Sidebar ──────────────────────────────────────────────────────────────
    const sidebar = document.createElement('div');
    sidebar.id = 'stars-sidebar';

    function makeSidebarItem(id, label, count) {
      let isActive;
      if      (id === '__lvl_groups__') isActive = activeView === '__lvl_groups__';
      else if (id === '__ungrouped__')  isActive = activeView === '__ungrouped__';
      else if (id === '__tagged__')     isActive = activeView === '__tagged__';
      else if (id === '__disappeared__') isActive = activeView === '__disappeared__';
      else if (id === '__super__')      isActive = activeView === '__super__';
      else if (id === 'all')            isActive = activeView === null && activeGroupIds.size === 0;
      else                              isActive = activeGroupIds.has(id);
      const item = document.createElement('div');
      item.className = 'stars-group-item' + (isActive ? ' active' : '');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'stars-group-name';
      nameSpan.textContent = label;
      const countSpan = document.createElement('span');
      countSpan.className = 'stars-group-count';
      countSpan.textContent = count;
      item.appendChild(nameSpan);
      item.appendChild(countSpan);
      return item;
    }

    sidebar.appendChild(buildLabelToggle());

    // ── Lvl nav item + numbered filter buttons ────────────────────────────────
    const lvlNavItem = makeSidebarItem('__lvl_groups__', numName(), '');
    lvlNavItem.addEventListener('click', () => { activeView = '__lvl_groups__'; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(lvlNavItem);

    const lvlGrid = document.createElement('div');
    lvlGrid.id = 'stars-lvl-grid';
    for (const n of numFilterList()) {
      const count = Object.keys(levels).filter(id => levels[id] === n && !isHidden(id)).length;
      const btn = document.createElement('button');
      btn.className = 'stars-lvl-btn' + (activeLvl.has(n) ? ' active' : '');
      btn.textContent = n;
      btn.title = count + ' video' + (count !== 1 ? 's' : '');
      btn.addEventListener('click', () => {
        if (activeLvl.has(n)) activeLvl.delete(n); else activeLvl.add(n);
        if (activeView === '__lvl_groups__') { activeView = null; activeGroupIds.clear(); }
        renderStarsView();
      });
      lvlGrid.appendChild(btn);
    }
    sidebar.appendChild(lvlGrid);

    const lvlDivider = document.createElement('hr');
    lvlDivider.className = 'stars-sidebar-divider';
    sidebar.appendChild(lvlDivider);

    // ── All tagged (every video that is in at least one group) ───────────────
    const taggedIds = new Set(groups.flatMap(g => g.videoIds));
    const taggedItem = makeSidebarItem('__tagged__', 'All tagged', taggedIds.size);
    taggedItem.addEventListener('click', () => { activeView = '__tagged__'; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(taggedItem);

    // ── All Stars ─────────────────────────────────────────────────────────────
    const allItem = makeSidebarItem('all', 'All Stars', Object.keys(stars).filter(id => !isHidden(id)).length);
    allItem.addEventListener('click', () => { activeView = null; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(allItem);

    // ── Super stars (a star you long-pressed) ───────────────────────────────
    const superCount = superVideoItems().length;
    const superItem = makeSidebarItem('__super__', '\u2726 Super stars', superCount);
    superItem.classList.add('stars-super-item');
    superItem.addEventListener('click', () => { activeView = '__super__'; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(superItem);

    // ── Untagged ──────────────────────────────────────────────────────────────
    const groupedIds = new Set(groups.flatMap(g => g.videoIds));
    const ungroupedStarCount  = Object.keys(stars).filter(id => !groupedIds.has(id) && !isHidden(id)).length;
    const ungroupedLvlCount   = Object.keys(levels).filter(id => !stars[id] && !groupedIds.has(id) && !isHidden(id)).length;
    const ungroupedTotal      = ungroupedStarCount + ungroupedLvlCount;
    const ungroupedItem = makeSidebarItem('__ungrouped__', 'Untagged', ungroupedTotal);
    ungroupedItem.addEventListener('click', () => { activeView = '__ungrouped__'; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(ungroupedItem);

    // Disappeared: every archived video removed from the official lists, tagged or not
    const disappearedItem = makeSidebarItem('__disappeared__', 'Disappeared', _dbCache ? disappearedIds().length.toLocaleString() : '');
    disappearedItem.title = 'Videos removed from the official lists';
    disappearedItem.addEventListener('click', () => { activeView = '__disappeared__'; activeGroupIds.clear(); renderStarsView(); });
    sidebar.appendChild(disappearedItem);
    if (!_dbCache) ensureArchiveDb();

    const divider = document.createElement('hr');
    divider.className = 'stars-sidebar-divider';
    sidebar.appendChild(divider);

    // sort before rendering
    const sortedGroups = [...groups].sort((a, b) => {
      if (groupSortOrder === 'count') return b.videoIds.length - a.videoIds.length;
      return a.name.localeCompare(b.name);
    });

    sortedGroups.forEach(g => {
      const count = g.videoIds.filter(id => !isHidden(id)).length;
      const row = document.createElement('div');
      row.className = 'stars-group-row';

      const item = makeSidebarItem(g.id, g.name, count);
      item.addEventListener('click', () => {
        activeView = null;
        if (activeGroupIds.has(g.id)) activeGroupIds.delete(g.id); else activeGroupIds.add(g.id);
        renderStarsView();
      });

      const renameBtn = document.createElement('button');
      renameBtn.className = 'stars-group-action';
      renameBtn.title = 'Rename';
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', e => {
        e.stopPropagation();
        startRenameGroup(g.id, row);
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'stars-group-action stars-group-delete';
      delBtn.title = 'Delete group';
      delBtn.textContent = '🗑';
      delBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (!confirm(`Delete group "${g.name}"?`)) return;
        groups = groups.filter(x => x.id !== g.id);
        saveGroups();
        activeGroupIds.delete(g.id);
        renderStarsView();
      });

      row.appendChild(item);
      row.appendChild(btn('stars-group-action', '⋯', e => { e.stopPropagation(); libMenu(e.currentTarget, jellyfinItems(g)); }, 'More'));
      row.appendChild(renameBtn);
      row.appendChild(delBtn);
      sidebar.appendChild(row);
    });

    const newBtn = document.createElement('button');
    newBtn.id = 'stars-new-group-btn';
    newBtn.textContent = '+ New Group';
    newBtn.addEventListener('click', () => startNewGroup(sidebar));
    sidebar.appendChild(newBtn);

    const sortSel = document.createElement('select');
    sortSel.id = 'stars-group-sort';
    sortSel.title = 'Sort groups';
    [['alpha','A – Z'],['count','By count']].forEach(([val, label]) => {
      const opt = document.createElement('option');
      opt.value = val; opt.textContent = label;
      if (val === groupSortOrder) opt.selected = true;
      sortSel.appendChild(opt);
    });
    sortSel.addEventListener('change', () => { groupSortOrder = sortSel.value; renderStarsView(); });
    sidebar.appendChild(sortSel);

    starsViewEl.appendChild(sidebar);

    // ── Main area ─────────────────────────────────────────────────────────────
    const mainArea = document.createElement('div');
    mainArea.id = 'stars-main';

    // ── Build level groups map (used by both lvl view and filter) ─────────────
    const levelGroupMap = {};
    Object.entries(levels).forEach(([id, n]) => {
      if (n != null) { if (!levelGroupMap[n]) levelGroupMap[n] = []; levelGroupMap[n].push(id); }
    });

    const mainHeader = document.createElement('div');
    mainHeader.id = 'stars-main-header';
    mainArea.appendChild(mainHeader);

    // ── Mobile compact header (replaces sidebar on small screens) ─────────────
    const mobileHdr = document.createElement('div');
    mobileHdr.id = 'stars-mobile-header';

    // Top row: title (left) + filter buttons (right) — all in one line
    const mobileTopRow = document.createElement('div');
    mobileHdr.appendChild(mobileTopRow);

    const mobileTitle = document.createElement('div');
    mobileTitle.id = 'stars-mobile-title';
    mobileTopRow.appendChild(mobileTitle);

    const mobileFilters = document.createElement('div');
    mobileFilters.id = 'stars-mobile-filters';
    mobileTopRow.appendChild(mobileFilters);

    function makeFilterBtn(cls, html, title, isActive, onClick) {
      const btn = document.createElement('button');
      btn.className = 'stars-filter-btn ' + cls + (isActive ? ' active' : '');
      btn.innerHTML = html;
      btn.title = title;
      btn.addEventListener('click', e => { e.stopPropagation(); onClick(); });
      return btn;
    }

    // tag — All tagged (the default view)
    const tagSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M21.41 11.58l-9-9A2 2 0 0 0 11 2H4a2 2 0 0 0-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58s1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41s-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>';
    mobileFilters.appendChild(makeFilterBtn('stars-filter-tagged', tagSvg, 'All tagged', activeView === '__tagged__', () => {
      activeView = '__tagged__'; activeGroupIds.clear(); activeLvl.clear(); mobileStarsLvlOpen = false; mobileStarsGroupsOpen = false; renderStarsView();
    }));

    // ★ All Stars
    const isAll = activeView === null && activeGroupIds.size === 0 && activeLvl.size === 0 && !mobileStarsLvlOpen;
    mobileFilters.appendChild(makeFilterBtn('stars-filter-all', '★', 'All Stars', isAll, () => {
      activeView = null; activeGroupIds.clear(); activeLvl.clear(); mobileStarsLvlOpen = false; mobileStarsGroupsOpen = false; renderStarsView();
    }));

    // ✦ Super stars
    mobileFilters.appendChild(makeFilterBtn('stars-filter-super', SUPER_STAR_SVG(18), 'Super stars', activeView === '__super__', () => {
      activeView = '__super__'; activeGroupIds.clear(); activeLvl.clear(); mobileStarsLvlOpen = false; mobileStarsGroupsOpen = false; renderStarsView();
    }));

    // 👍 Liked group
    const likedG   = groups.find(g => g.name === 'liked');
    const likedActive = likedG ? activeGroupIds.has(likedG.id) : false;
    const thumbUpSvg  = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>';
    mobileFilters.appendChild(makeFilterBtn('stars-filter-thumb-up', thumbUpSvg, 'Liked', likedActive, () => {
      const g = groups.find(x => x.name === 'liked');
      if (!g) return;
      activeView = null; activeLvl.clear(); mobileStarsLvlOpen = false;
      if (activeGroupIds.has(g.id)) activeGroupIds.delete(g.id); else { activeGroupIds.clear(); activeGroupIds.add(g.id); }
      renderStarsView();
    }));

    // 👎 Disliked group
    const dislikedG   = groups.find(g => g.name === 'disliked');
    const dislikedActive = dislikedG ? activeGroupIds.has(dislikedG.id) : false;
    const thumbDownSvg   = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z"/></svg>';
    mobileFilters.appendChild(makeFilterBtn('stars-filter-thumb-down', thumbDownSvg, 'Disliked', dislikedActive, () => {
      const g = groups.find(x => x.name === 'disliked');
      if (!g) return;
      activeView = null; activeLvl.clear(); mobileStarsLvlOpen = false;
      if (activeGroupIds.has(g.id)) activeGroupIds.delete(g.id); else { activeGroupIds.clear(); activeGroupIds.add(g.id); }
      renderStarsView();
    }));

    // lvl filter button — tap: toggle inline lvl number strip / long-press: lvl groups view
    const lvlBtnActive = activeLvl.size > 0 || mobileStarsLvlOpen || activeView === '__lvl_groups__';
    const lvlFilterBtn = makeFilterBtn('stars-filter-lvl', NUM_EMPTY, numName() + ' filter (hold for groups)', lvlBtnActive, () => {});
    let _lvlTimer = null;
    lvlFilterBtn.addEventListener('pointerdown', () => {
      _lvlTimer = setTimeout(() => {
        _lvlTimer = null;
        mobileStarsLvlOpen = false;
        activeView = '__lvl_groups__'; activeGroupIds.clear(); activeLvl.clear(); renderStarsView();
      }, 500);
    });
    lvlFilterBtn.addEventListener('pointerup', () => {
      if (_lvlTimer) {
        clearTimeout(_lvlTimer); _lvlTimer = null;
        if (mobileStarsLvlOpen || activeLvl.size > 0) {
          mobileStarsLvlOpen = false; activeLvl.clear();
        } else {
          mobileStarsLvlOpen = true;
        }
        if (activeView === '__lvl_groups__') { activeView = null; activeGroupIds.clear(); }
        renderStarsView();
      }
    });
    lvlFilterBtn.addEventListener('pointercancel', () => { clearTimeout(_lvlTimer); _lvlTimer = null; });
    mobileFilters.appendChild(lvlFilterBtn);

    // "grp" toggle button — opens/closes the group picker panel
    const nonSystemGroups = groups.filter(g => g.name !== 'liked' && g.name !== 'disliked');
    if (nonSystemGroups.length) {
      const grpActiveCount = [...activeGroupIds].filter(id => nonSystemGroups.some(g => g.id === id)).length;
      const grpLabel = grpActiveCount > 0 ? `grp ${grpActiveCount}` : 'grp';
      const grpBtnActive = grpActiveCount > 0 || mobileStarsGroupsOpen;
      const grpBtn = makeFilterBtn('stars-filter-grp', grpLabel, 'Groups', grpBtnActive, () => {
        mobileStarsGroupsOpen = !mobileStarsGroupsOpen;
        renderStarsView();
      });
      mobileFilters.appendChild(grpBtn);

      // Expandable group picker panel (shown when open)
      if (mobileStarsGroupsOpen) {
        const groupWrap = document.createElement('div');
        groupWrap.id = 'stars-mobile-groups-wrap';
        const groupPanel = document.createElement('div');
        groupPanel.id = 'stars-mobile-groups';
        const sortedNS = [...nonSystemGroups].sort((a, b) => {
          if (groupSortOrder === 'count') return b.videoIds.length - a.videoIds.length;
          return a.name.localeCompare(b.name);
        });
        sortedNS.forEach(g => {
          const pill = document.createElement('button');
          pill.className = 'stars-mobile-group-pill' + (activeGroupIds.has(g.id) ? ' active' : '');
          pill.textContent = g.name + (g.videoIds.length ? ` ${g.videoIds.length}` : '');
          pill.addEventListener('click', () => {
            activeView = null; activeLvl.clear();
            if (activeGroupIds.has(g.id)) activeGroupIds.delete(g.id); else activeGroupIds.add(g.id);
            renderStarsView();
          });
          groupPanel.appendChild(pill);
        });
        groupWrap.appendChild(groupPanel);
        mobileHdr.appendChild(groupWrap);
      }
    }

    // Lvl number strip (visible when strip open or a lvl is already selected)
    if (mobileStarsLvlOpen || activeLvl.size > 0) {
      const lvlStrip = document.createElement('div');
      lvlStrip.id = 'stars-mobile-lvl-strip';
      for (const n of numFilterList()) {
        const count = Object.keys(levels).filter(id => levels[id] === n && !isHidden(id)).length;
        if (!count) continue;
        const btn = document.createElement('button');
        btn.className = 'stars-filter-btn stars-filter-lvl-num' + (activeLvl.has(n) ? ' active' : '');
        btn.textContent = n;
        btn.title = count + ' video' + (count !== 1 ? 's' : '');
        btn.addEventListener('click', e => {
          e.stopPropagation();
          activeView = null;
          if (activeLvl.has(n)) activeLvl.delete(n); else activeLvl.add(n);
          renderStarsView();
        });
        lvlStrip.appendChild(btn);
      }
      mobileHdr.appendChild(lvlStrip);
    }

    mainArea.insertBefore(mobileHdr, mainHeader);

    const grid = document.createElement('div');
    grid.id = 'stars-grid';

    if (activeView === '__lvl_groups__') {
      // ── Lvl groups view ─────────────────────────────────────────────────────
      const occupiedLvls = Object.keys(levelGroupMap).map(Number).sort((a, b) => a - b);
      mainHeader.innerHTML =
        `<span class="stars-main-title">${esc(numName())}</span>` +
        `<span class="stars-main-count">${occupiedLvls.length} group${occupiedLvls.length !== 1 ? 's' : ''}</span>`;
      mobileTitle.innerHTML =
        `<span class="stars-main-title">${esc(numName())}</span><span class="stars-main-count">${occupiedLvls.length} group${occupiedLvls.length !== 1 ? 's' : ''}</span>`;

      if (!occupiedLvls.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.textContent = 'Nothing in ' + numName() + ' yet.';
        grid.appendChild(empty);
      } else {
        occupiedLvls.forEach(n => {
          const ids = levelGroupMap[n];
          // prefer starred video for cover, fall back to guessed local path
          const coverId = ids.find(id => stars[id]) || ids[ids.length - 1];
          const coverSrc = stars[coverId]?.coverSrc || `data/Likes/covers/${coverId}.jpg`;
          const card = document.createElement('div');
          card.className = 'stars-lvl-group-card';
          const img = document.createElement('img');
          img.src = coverSrc; img.className = 'stars-lvl-group-img';
          img.onerror = () => { img.style.display = 'none'; };
          card.appendChild(img);
          const badge = document.createElement('div');
          badge.className = 'stars-lvl-group-badge';
          badge.textContent = n;
          card.appendChild(badge);
          const countEl = document.createElement('div');
          countEl.className = 'stars-lvl-group-count';
          countEl.textContent = ids.length + ' video' + (ids.length !== 1 ? 's' : '');
          card.appendChild(countEl);
          card.addEventListener('click', () => {
            activeView = null; activeGroupIds.clear(); activeLvl.clear(); activeLvl.add(n); renderStarsView();
          });
          grid.appendChild(card);
        });
      }
    } else if (activeView === '__tagged__') {
      // ── All tagged: every video that belongs to at least one group ───────────
      const seen = new Set();
      const baseVideos = [];
      groups.forEach(g => g.videoIds.forEach(id => {
        if (seen.has(id)) return;
        seen.add(id);
        baseVideos.push(stars[id]
          ? { ...stars[id], id }
          : { id, coverSrc: coverSrcFor(id), authorName: '', desc: '', lvlOnly: true });
      }));
      const videosToShow = visibleOnly(sortVideos(activeLvl.size > 0
        ? baseVideos.filter(s => activeLvl.has(levels[s.id]))
        : baseVideos, 'stars'));

      const countText = `${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}`;
      mainHeader.innerHTML =
        `<span class="stars-main-title">All tagged</span><span class="stars-main-count">${countText}</span>`;
      mobileTitle.innerHTML =
        `<span class="stars-main-title">All tagged</span><span class="stars-main-count">${countText}</span>`;

      setStarsContext(videosToShow);
      if (!videosToShow.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.innerHTML = activeLvl.size > 0
          ? 'No tagged videos with this number.'
          : 'No tagged videos yet.<br>Use ⊕ or the braces button on a video to add it to a group.';
        grid.appendChild(empty);
      } else {
        fillGrid(grid, videosToShow, star => {
          const info = getVideoInfo(star.id);
          const authorName = info.authorName || star.authorName || '';
          const desc       = info.desc       || star.desc       || '';
          return buildStarsGridCard(star, authorName, desc, null);
        });
      }
    } else if (activeView === '__super__') {
      // ── Super stars: every starred video that was long-pressed into a super star ─────────
      const baseVideos = superVideoItems();
      const videosToShow = visibleOnly(sortVideos(activeLvl.size > 0 ? baseVideos.filter(x => activeLvl.has(levels[x.id])) : baseVideos, 'stars'));
      const countText = `${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}`;
      mainHeader.innerHTML = `<span class="stars-main-title">Super stars</span><span class="stars-main-count">${countText}</span>`;
      mobileTitle.innerHTML = `<span class="stars-main-title">Super stars</span><span class="stars-main-count">${countText}</span>`;
      setStarsContext(videosToShow);
      if (!videosToShow.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.textContent = 'No super stars yet. Press and hold a star to make one.';
        grid.appendChild(empty);
      } else {
        fillGrid(grid, videosToShow, star => {
          const info = getVideoInfo(star.id);
          return buildStarsGridCard(star, info.authorName || star.authorName || '', info.desc || star.desc || '', null);
        });
      }
    } else if (activeView === '__disappeared__') {
      // ── Disappeared: every archived video removed from the official lists (tagging does not hide it) ──
      const baseVideos = disappearedIds()
        .map(id => stars[id]
          ? { ...stars[id], id }
          : { id, coverSrc: coverSrcFor(id), authorName: '', desc: '', lvlOnly: true });
      const videosToShow = visibleOnly(sortVideos(activeLvl.size > 0
        ? baseVideos.filter(s => activeLvl.has(levels[s.id]))
        : baseVideos, 'stars'));

      const countText = `${videosToShow.length.toLocaleString()} video${videosToShow.length !== 1 ? 's' : ''}`;
      mainHeader.innerHTML =
        `<span class="stars-main-title">Disappeared</span><span class="stars-main-count">${countText}</span>`;
      mobileTitle.innerHTML =
        `<span class="stars-main-title">Disappeared</span><span class="stars-main-count">${countText}</span>`;

      setStarsContext(videosToShow);
      if (!videosToShow.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.textContent = _dbCache
          ? (activeLvl.size > 0 ? 'No disappeared videos with this number.' : 'No disappeared videos.')
          : 'Loading the archive database…';
        grid.appendChild(empty);
      } else {
        fillGrid(grid, videosToShow, star => {
          const info = getVideoInfo(star.id);
          const authorName = info.authorName || star.authorName || '';
          const desc       = info.desc       || star.desc       || '';
          return buildStarsGridCard(star, authorName, desc, null);
        });
      }
    } else if (activeView === '__ungrouped__') {
      // ── Untagged view (stars and level-only videos that are in no group) ─────
      const groupedIdsSet = new Set(groups.flatMap(g => g.videoIds));
      const ungroupedStars = Object.entries(stars)
        .filter(([id]) => !groupedIdsSet.has(id))
        .map(([key, s]) => ({ ...s, id: key }));
      const lvlOnlyVideos = Object.entries(levels)
        .filter(([id]) => !stars[id] && levels[id] != null && !groupedIdsSet.has(id))
        .map(([id, n]) => ({
          id,
          coverSrc: coverSrcFor(id),
          authorName: '', desc: '', lvlOnly: true
        }));
      const baseVideos = [...ungroupedStars, ...lvlOnlyVideos];
      const videosToShow = visibleOnly(sortVideos(activeLvl.size > 0
        ? baseVideos.filter(s => activeLvl.has(levels[s.id]))
        : baseVideos, 'stars'));

      mainHeader.innerHTML =
        `<span class="stars-main-title">Untagged</span>` +
        `<span class="stars-main-count">${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}</span>`;
      mobileTitle.innerHTML =
        `<span class="stars-main-title">Untagged</span><span class="stars-main-count">${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}</span>`;

      setStarsContext(videosToShow);
      if (!videosToShow.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.textContent = 'No untagged videos.';
        grid.appendChild(empty);
      } else {
        fillGrid(grid, videosToShow, star => {
          const info = getVideoInfo(star.id);
          const authorName = info.authorName || star.authorName || '';
          const desc       = info.desc       || star.desc       || '';
          const onRemove = star.lvlOnly
            ? () => { delete levels[star.id]; saveLevels(); renderStarsView(); }
            : null;
          return buildStarsGridCard(star, authorName, desc, onRemove);
        });
      }
    } else {
      // ── Normal video grid (all stars or multi-select groups) ─────────────────
      const isAll = activeGroupIds.size === 0;

      let baseVideos;
      if (isAll) {
        // all starred videos + all lvl-only unstarred (when lvl filter active)
        baseVideos = Object.entries(stars).map(([key, s]) => ({ ...s, id: key }));
        if (activeLvl.size > 0) {
          const starredIds = new Set(baseVideos.map(s => s.id));
          const lvlOnly = Object.entries(levels)
            .filter(([id, n]) => !starredIds.has(id) && activeLvl.has(n))
            .map(([id]) => ({ id, coverSrc: coverSrcFor(id), authorName: '', desc: '', lvlOnly: true }));
          baseVideos = [...baseVideos, ...lvlOnly];
        }
      } else {
        // only videos that are in every selected group (starred + lvl-only): the tags work as a filter
        const sel = [...activeGroupIds].map(gid => groups.find(x => x.id === gid)).filter(Boolean);
        baseVideos = [];
        if (sel.length) {
          const inAll = sel.slice(1).map(g => new Set(g.videoIds));
          const seen = new Set();
          sel[0].videoIds.forEach(id => {
            if (seen.has(id) || !inAll.every(set => set.has(id))) return; seen.add(id);
            if (stars[id]) baseVideos.push({ ...stars[id], id });
            else baseVideos.push({ id, coverSrc: coverSrcFor(id), authorName: '', desc: '', lvlOnly: true });
          });
        }
      }

      const videosToShow = visibleOnly(sortVideos(activeLvl.size > 0
        ? baseVideos.filter(s => activeLvl.has(levels[s.id]))
        : baseVideos, 'stars'));

      let titleText;
      if (isAll) titleText = 'All Stars';
      else if (activeGroupIds.size === 1) {
        const gid = [...activeGroupIds][0];
        titleText = groups.find(g => g.id === gid)?.name || 'Group';
      } else titleText = [...activeGroupIds].map(gid => groups.find(g => g.id === gid)?.name || '?').join(' + ');

      mainHeader.innerHTML =
        `<span class="stars-main-title">${titleText}</span>` +
        `<span class="stars-main-count">${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}</span>`;
      mobileTitle.innerHTML =
        `<span class="stars-main-title">${titleText}</span><span class="stars-main-count">${videosToShow.length} video${videosToShow.length !== 1 ? 's' : ''}</span>`;

      setStarsContext(videosToShow);
      if (!videosToShow.length) {
        const empty = document.createElement('div');
        empty.id = 'stars-empty';
        empty.innerHTML = isAll
          ? 'No starred videos yet.<br>Click ★ on any video in Likes, Favorites, or Following.'
          : activeGroupIds.size > 1 ? 'No video has all of these tags.<br>Pick fewer tags to widen the filter.' : 'No videos in this group yet.<br>Star videos and use ⊕ to add them here.';
        grid.appendChild(empty);
      } else {
        fillGrid(grid, videosToShow, star => {
          const info = getVideoInfo(star.id);
          const authorName = info.authorName || star.authorName || '';
          const desc       = info.desc       || star.desc       || '';
          // For unstarred cards in group view: ✕ removes from the selected groups (not the level)
          const onRemove = (star.lvlOnly && !isAll)
            ? () => {
                activeGroupIds.forEach(gid => {
                  const g = groups.find(x => x.id === gid);
                  if (g) g.videoIds = g.videoIds.filter(id => id !== star.id);
                });
                saveGroups(); renderStarsView();
              }
            : null;
          return buildStarsGridCard(star, authorName, desc, onRemove);
        });
      }
    }

    const isVideoGrid = activeView !== '__lvl_groups__';
    if (isVideoGrid) {
      grid.classList.add('preview-grid');
      mainHeader.appendChild(buildGridControls('stars', grid, starsViewEl));
      mobileTopRow.appendChild(buildGridControls('stars', grid, starsViewEl));
      mobileTopRow.appendChild(buildLabelToggle());
    }

    mainArea.appendChild(grid);
    starsViewEl.appendChild(mainArea);
    if (keep) {
      if (grid._fillTo) grid._fillTo(keep.loaded);
      grid.scrollTop = keep.scroll;
    }
    if (isVideoGrid) observeGridPreviews(grid);
  }

  function buildStarsGridCard(star, authorName, desc, onRemoveOverride, noRemove) {
    const card = document.createElement('div');
    card.className = 'stars-grid-card';

    const cover = document.createElement('div');
    cover.className = 'stars-grid-cover';
    attachPreview(cover, star.coverSrc ? getVideoPath(star.coverSrc) : null);
    cover.addEventListener('click', () => openVideo(star.coverSrc));

    const img = document.createElement('img');
    img.src = star.coverSrc;
    img.loading = 'lazy';
    img.onerror = () => { img.style.display = 'none'; };
    cover.appendChild(img);

    const rmBtn = document.createElement('button');
    rmBtn.className = 'stars-grid-remove stars-grid-x';
    const isGlobalView = activeView === null && activeGroupIds.size === 0;
    const isInGroup    = activeView === null && activeGroupIds.size > 0;
    rmBtn.title = onRemoveOverride ? 'Remove ' + numName()
      : (isGlobalView || activeView === '__ungrouped__' || activeView === '__super__') ? 'Remove from Stars'
      : 'Remove from group';
    rmBtn.textContent = '✕';
    rmBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (onRemoveOverride) { onRemoveOverride(); return; }
      if (isGlobalView || activeView === '__ungrouped__' || activeView === '__super__') {
        toggleStar(star.id, star.coverSrc);
      } else if (isInGroup) {
        activeGroupIds.forEach(gid => {
          const g = groups.find(x => x.id === gid);
          if (g) { g.videoIds = g.videoIds.filter(id => id !== star.id); }
        });
        saveGroups(); renderStarsView();
      }
    });
    if (!noRemove && activeView !== '__tagged__' && activeView !== '__disappeared__') cover.appendChild(rmBtn);
    cover.appendChild(buildThumbTools(star.id, star.coverSrc, authorName, desc));
    appendLabelBubbles(cover, star.id);

    card.appendChild(cover);
    card.appendChild(videoCardRow(star.id, authorName));
    if (desc) {
      const d = document.createElement('div');
      d.className = 'stars-grid-desc';
      d.textContent = desc.length > 80 ? desc.slice(0, 80) + '…' : desc;
      card.appendChild(d);
    }
    return card;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GROUP PICKER
  // ═══════════════════════════════════════════════════════════════════════════

  function showGroupPicker(anchorBtn, videoId) {
    const targetDoc = anchorBtn.ownerDocument || document;
    targetDoc.getElementById('stars-group-picker')?.remove();

    const picker = document.createElement('div');
    picker.id = 'stars-group-picker';

    const list = document.createElement('div');
    list.className = 'grp-picker-list';

    const buildRows = () => {
      list.innerHTML = '';
      const sorted = [...groups].sort((a, b) => b.videoIds.length - a.videoIds.length);
      if (!sorted.length) {
        const empty = document.createElement('div');
        empty.className = 'grp-picker-empty';
        empty.textContent = 'No groups yet';
        list.appendChild(empty);
      }
      sorted.forEach(g => {
        const row = document.createElement('label');
        row.className = 'grp-picker-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = g.videoIds.includes(videoId);
        cb.addEventListener('change', () => {
          if (cb.checked) { if (!g.videoIds.includes(videoId)) g.videoIds.push(videoId); }
          else g.videoIds = g.videoIds.filter(id => id !== videoId);
          saveGroups();
          if (starsTabActive) renderStarsView();
        });
        const nameSpan = document.createElement('span');
        nameSpan.className = 'grp-picker-name';
        nameSpan.textContent = g.name;
        const countSpan = document.createElement('span');
        countSpan.className = 'grp-picker-count';
        countSpan.textContent = g.videoIds.length;
        row.appendChild(cb); row.appendChild(nameSpan); row.appendChild(countSpan);
        list.appendChild(row);
      });
    };
    buildRows();
    picker.appendChild(list);

    // ＋ New group inline form
    const newRow = document.createElement('div');
    newRow.className = 'grp-picker-new-row';
    const addBtn = document.createElement('button');
    addBtn.className = 'grp-picker-add-btn';
    addBtn.textContent = '＋ New group';
    addBtn.addEventListener('click', e => {
      e.stopPropagation();
      addBtn.style.display = 'none';
      inp.style.display = 'flex';
      inp.querySelector('input').focus();
    });
    const inp = document.createElement('div');
    inp.className = 'grp-picker-inp';
    inp.style.display = 'none';
    const field = document.createElement('input');
    field.type = 'text'; field.placeholder = 'Group name'; field.maxLength = 40;
    const ok = document.createElement('button');
    ok.textContent = '✓'; ok.className = 'grp-picker-ok';
    const commit = () => {
      const name = field.value.trim();
      if (name) {
        const newG = { id: (Math.random().toString(36).slice(2)), name, videoIds: [videoId] };
        groups.push(newG);
        saveGroups();
        if (starsTabActive) renderStarsView();
        buildRows();
      }
      field.value = '';
      inp.style.display = 'none';
      addBtn.style.display = '';
    };
    ok.addEventListener('click', commit);
    field.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); e.stopPropagation(); });
    inp.appendChild(field); inp.appendChild(ok);
    newRow.appendChild(addBtn); newRow.appendChild(inp);
    picker.appendChild(newRow);

    targetDoc.body.appendChild(picker);
    const rect = anchorBtn.getBoundingClientRect();
    const pw = picker.offsetWidth || 180;
    const ph = picker.offsetHeight || 120;
    picker.style.top  = Math.max(4, Math.min(rect.top + rect.height / 2 - ph / 2, window.innerHeight - ph - 8)) + 'px';
    picker.style.left = Math.max(4, rect.left - pw - 6) + 'px';

    setTimeout(() => {
      targetDoc.addEventListener('click', function h(e) {
        if (!picker.contains(e.target)) { picker.remove(); targetDoc.removeEventListener('click', h); }
      });
    }, 0);
  }

  function showLevelPicker(anchorBtn, videoId, onUpdate) {
    const targetDoc = anchorBtn.ownerDocument || document;
    targetDoc.getElementById('level-picker')?.remove();

    const picker = document.createElement('div');
    picker.id = 'level-picker';

    const currentLvl = levels[videoId] ?? null;

    for (const n of numList()) {
      const btn = document.createElement('button');
      btn.className = 'lvl-picker-btn' + (currentLvl === n ? ' cur' : '');
      btn.textContent = n;
      btn.addEventListener('click', () => {
        if (currentLvl === n) { delete levels[videoId]; saveLevels(); onUpdate(null); }
        else { levels[videoId] = n; saveLevels(); onUpdate(n); }
        picker.remove();
      });
      picker.appendChild(btn);
    }

    targetDoc.body.appendChild(picker);
    const rect = anchorBtn.getBoundingClientRect();
    const pw = picker.offsetWidth || 120;
    const ph = picker.offsetHeight || 120;
    picker.style.top  = Math.max(4, rect.top + rect.height / 2 - ph / 2) + 'px';
    picker.style.left = Math.max(4, rect.left - pw - 6) + 'px';

    setTimeout(() => {
      targetDoc.addEventListener('click', function h(e) {
        if (!picker.contains(e.target) && e.target !== anchorBtn) {
          picker.remove(); targetDoc.removeEventListener('click', h);
        }
      });
    }, 0);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GROUP CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  function startNewGroup(sidebar) {
    const existing = sidebar.querySelector('#stars-new-group-btn');
    if (!existing) return;
    const form = document.createElement('div');
    form.className = 'stars-inline-form';
    const input = document.createElement('input');
    input.type = 'text'; input.placeholder = 'Group name';
    input.className = 'stars-inline-input'; input.maxLength = 40;
    const ok = document.createElement('button'); ok.textContent = '✓'; ok.className = 'stars-inline-confirm';
    const cancel = document.createElement('button'); cancel.textContent = '✕'; cancel.className = 'stars-inline-cancel';
    function commit() {
      const name = input.value.trim();
      if (name) { groups.push({ id: uid(), name, videoIds: [] }); saveGroups(); }
      renderStarsView();
    }
    ok.addEventListener('click', commit);
    cancel.addEventListener('click', () => renderStarsView());
    input.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') renderStarsView(); });
    form.appendChild(input); form.appendChild(ok); form.appendChild(cancel);
    existing.replaceWith(form);
    input.focus();
  }

  function startRenameGroup(groupId, rowEl) {
    const nameSpan = rowEl.querySelector('.stars-group-name');
    const g = groups.find(x => x.id === groupId);
    if (!nameSpan || !g) return;
    const input = document.createElement('input');
    input.type = 'text'; input.value = g.name;
    input.className = 'stars-inline-input'; input.maxLength = 40; input.style.width = '100%';
    function commit() { const name = input.value.trim(); if (name) { g.name = name; saveGroups(); } renderStarsView(); }
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') renderStarsView(); });
    nameSpan.replaceWith(input);
    input.select();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PLAYER — VIDEO LIST
  // ═══════════════════════════════════════════════════════════════════════════

  let playerOpen           = false;
  let playerVideoList      = [];
  let playerWinStart       = 0;     // index in playerVideoList of the first rendered phone-feed slide
  let playerColumnOffsets  = [];   // one index per column, independently navigable
  let playerViewEl         = null;  // mobile tab-view element (like starsViewEl)
  let playerReturnTab      = null;  // tab to return to when player is closed via X button
  let playerStartId        = null;  // if set, player will start at this video ID
  let recentsGridEl        = null;  // custom recents grid element
  let recentsGridBuilt     = false; // true once grid has been populated

  // ── Mobile tab state ───────────────────────────────────────────────────────
  let activeMobileTab = 'favs';    // the phone app opens on the Library (see showDefaultView)

  function updateMobileNavActive() {
    document.querySelectorAll('#sp-mobile-nav .sp-nav-btn').forEach(btn => {
      btn.classList.toggle('sp-active', btn.dataset.tab === activeMobileTab);
    });
  }

  function setMobileTab(tab) {
    if (settingsTabActive) hideSettingsView();
    if (listTabKind && tab !== 'favs') hideListView();
    // Leaving the Home feed: remember the list and the video the user was on, so coming back resumes there
    if (tab !== 'home' && activeMobileTab === 'home' && playerOpen && !playerReturnTab && !homeStash && playerVideoList.length) {
      homeResume = { list: playerVideoList, pos: playerColumnOffsets[0] || 0, pool: homeFeedPool };
      spTrace('home: left at ' + homeResume.pos);
    }
    if (homeStash) {
      if (playerOpen) closePlayer();
      if (tab === 'home') restoreHomeStash(); else dropHomeStash();
    }
    if (activeAuthorId) hideAuthorView(false);
    if (autotagTabActive && tab !== 'review') hideAutotagView();
    if (scoutTabActive && tab !== 'scout') hideScoutView();
    if (tab !== 'stars') releaseGridPreviews(starsViewEl);
    activeMobileTab = tab;
    updateMobileNavActive();
    if (tab === 'home') {
      hideRecentsView();
      showMainContent();
      if (!playerOpen) {
        openPlayer();
      } else {
        if (playerViewEl) playerViewEl.style.display = '';
      }
    } else if (tab === 'stars') {
      if (playerOpen) closePlayer();
      hideRecentsView();
      showStarsTab();
    } else if (tab === 'recents') {
      if (playerOpen) closePlayer();
      showRecentsView();
    } else if (tab === 'scout') {
      if (playerOpen) closePlayer();
      hideRecentsView();
      showScoutTab();
    } else if (tab === 'review') {
      if (playerOpen) closePlayer();
      hideRecentsView();
      showAutotagTab();
    } else {
      // favs: the Library tab (Library, Likes, Favorites, Following)
      if (playerOpen) closePlayer();
      hideRecentsView();
      showListTab(listTabKind || 'library');
    }
  }

  // ── Crash breadcrumbs ─────────────────────────────────────────────────────
  // A page iOS kills for memory leaves no error. The last steps are kept in localStorage, and if the
  // previous visit never said goodbye (hidden/unloaded) a banner shows them on the next load.
  function spTrace(msg) {
    try {
      const t = JSON.parse(localStorage.getItem('sp_trace') || '[]');
      t.push(new Date().toISOString().slice(11, 23) + ' ' + msg);
      while (t.length > 40) t.shift();
      localStorage.setItem('sp_trace', JSON.stringify(t));
    } catch (_) {}
  }
  function setupCrashWatch() {
    let was = false;
    try { was = localStorage.getItem('sp_alive') === '1'; localStorage.setItem('sp_alive', '1'); } catch (_) {}
    const alive = v => { try { localStorage.setItem('sp_alive', v ? '1' : '0'); } catch (_) {} };
    document.addEventListener('visibilitychange', () => { alive(document.visibilityState === 'visible'); spTrace('vis ' + document.visibilityState); });
    window.addEventListener('pagehide', () => { alive(false); spTrace('pagehide'); });
    window.addEventListener('error', e => spTrace('ERR ' + e.message + ' @' + (e.lineno || '')));
    window.addEventListener('unhandledrejection', e => spTrace('REJ ' + String(e.reason).slice(0, 120)));
    if (!was) return;
    let t = [];
    try { t = JSON.parse(localStorage.getItem('sp_trace') || '[]'); } catch (_) {}
    const box = document.createElement('div');
    box.id = 'sp-crash';
    box.innerHTML = '<b>The page reloaded unexpectedly.</b> Last steps:<pre></pre><button>Dismiss</button>';
    box.querySelector('pre').textContent = t.slice(-14).join('\n') || '(nothing recorded)';
    box.querySelector('button').addEventListener('click', () => box.remove());
    document.body.appendChild(box);
  }

  // Let the page draw under the notch/status bar (viewport-fit=cover) and, when added to the Home Screen,
  // use a translucent status bar so the video runs edge to edge.
  function setupPhoneChrome() {
    const meta = (name, content) => {
      let m = document.querySelector(`meta[name="${name}"]`);
      if (!m) { m = document.createElement('meta'); m.name = name; document.head.appendChild(m); }
      m.content = content;
      return m;
    };
    let vp = document.querySelector('meta[name="viewport"]');
    if (!vp) vp = meta('viewport', 'width=device-width, initial-scale=1');
    if (!/viewport-fit/.test(vp.content)) vp.content += ', viewport-fit=cover';
    meta('apple-mobile-web-app-capable', 'yes');
    meta('mobile-web-app-capable', 'yes');
    meta('apple-mobile-web-app-status-bar-style', 'black-translucent');
    meta('theme-color', '#000000');
    setupCrashWatch();
  }

  // Hidden diagnostics (long-press the Home tab): is the page full screen, and how big is the notch inset?
  function showDeviceInfo() {
    document.getElementById('sp-devinfo')?.remove();
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const ins = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join(' / ');
    probe.remove();
    const meta = n => (document.querySelector(`meta[name="${n}"]`) || {}).content || '(none)';
    const rect = sel => { const e = document.querySelector(sel); if (!e) return 'n/a'; const r = e.getBoundingClientRect(); return `top ${Math.round(r.top)} h ${Math.round(r.height)}`; };
    const vv = window.visualViewport;
    const lines = [
      'standalone: ' + (navigator.standalone === true) + ' | display-mode standalone: ' + (window.matchMedia && matchMedia('(display-mode: standalone)').matches),
      'viewport: ' + meta('viewport'),
      'status bar: ' + meta('apple-mobile-web-app-status-bar-style') + ' | capable: ' + meta('apple-mobile-web-app-capable'),
      'safe inset t/r/b/l: ' + ins,
      'inner: ' + innerWidth + 'x' + innerHeight + ' | screen: ' + screen.width + 'x' + screen.height + (vv ? ' | visual: ' + Math.round(vv.width) + 'x' + Math.round(vv.height) : ''),
      'player-view: ' + rect('#player-view') + ' | nav: ' + rect('#sp-mobile-nav'),
      'events: ' + ((() => { try { return JSON.parse(localStorage.getItem('sp_trace') || '[]').slice(-6).join(' | ') || '(none)'; } catch (_) { return '?'; } })()),
      'loops: ' + ((() => { try { return JSON.parse(localStorage.getItem('sp_looplog') || '[]').slice(-5).join(' | ') || '(none yet)'; } catch (_) { return '?'; } })()),
      'ua: ' + (navigator.userAgent.match(/OS [\d_]+|Version\/[\d.]+/g) || []).join(' ')
    ];
    const box = document.createElement('div');
    box.id = 'sp-devinfo';
    box.innerHTML = '<b>Device info</b><pre></pre><button>Close</button>';
    box.querySelector('pre').textContent = lines.join('\n');
    box.querySelector('button').addEventListener('click', () => box.remove());
    document.body.appendChild(box);
  }

  function createMobileNav() {
    if (document.getElementById('sp-mobile-nav')) return;
    const nav = document.createElement('div');
    nav.id = 'sp-mobile-nav';
    const tabs = [
      { id: 'favs',    label: 'Library', svg: LIB_ICON.mine },
      { id: 'home',    label: 'Home',    svg: '<path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>' },
      { id: 'stars',   label: 'Stars',   svg: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>' },
      { id: 'recents', label: 'Recents', svg: '<path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zm4.24 16L11 13.5V7h1.5v5.87l4.75 2.82-1.01 1.74z"/>' },
      { id: 'scout',   label: 'For You', svg: '<path d="M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z"/>' },
      { id: 'review',  label: 'Review',  svg: '<path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/>' },
    ];
    tabs.forEach(({ id, label, svg }) => {
      const btn = document.createElement('button');
      btn.className = 'sp-nav-btn' + (id === activeMobileTab ? ' sp-active' : '');
      btn.dataset.tab = id;
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">${svg}</svg><span>${label}</span>`;
      let held = false, holdTimer = null;
      if (id === 'home') {
        // Press and hold the Home tab: a small fan with the feed orders; slide onto one and let go to pick it
        let fan = null, fanItems = [], hover = -1;
        const closeFan = () => { if (fan) fan.remove(); fan = null; fanItems = []; hover = -1; };
        const openFan = () => {
          const r = btn.getBoundingClientRect();
          const cur = feedMode();
          fan = document.createElement('div');
          fan.className = 'sp-fan';
          const opts = [['ranked', '★ Ranked'], ['shuffle', '⤨ Shuffle']];
          fanItems = opts.map(([value, label], i) => {
            const el = document.createElement('div');
            el.className = 'sp-fan-item' + (value === cur ? ' on' : '');
            el.textContent = (value === cur ? '✓ ' : '') + label;
            el.style.left = Math.max(10, r.left + r.width / 2 - 24) + 'px';
            el.style.top = (r.top - 26 - 46 * i) + 'px';
            el.addEventListener('click', () => { closeFan(); if (value !== feedMode()) setFeedMode(value); });
            fan.appendChild(el);
            return { value, el };
          });
          fan.addEventListener('click', e => { if (e.target === fan) closeFan(); });   // tap outside the options
          document.body.appendChild(fan);
          try { navigator.vibrate && navigator.vibrate(12); } catch (_) {}
        };
        const track = (x, y) => {
          let h = -1;
          fanItems.forEach((it, i) => {
            const b = it.el.getBoundingClientRect();
            if (x >= b.left - 8 && x <= b.right + 8 && y >= b.top - 10 && y <= b.bottom + 10) h = i;
          });
          if (h !== hover) { hover = h; fanItems.forEach((it, i) => it.el.classList.toggle('hot', i === h)); }
        };
        btn.addEventListener('pointerdown', e => {
          held = false; clearTimeout(holdTimer);
          try { btn.setPointerCapture(e.pointerId); } catch (_) {}
          holdTimer = setTimeout(() => { held = true; openFan(); }, 420);
        });
        btn.addEventListener('pointermove', e => { if (fan) track(e.clientX, e.clientY); });
        btn.addEventListener('pointerup', () => {
          clearTimeout(holdTimer);
          if (!fan) return;
          const pick = fanItems[hover];
          if (pick) { closeFan(); if (pick.value !== feedMode()) setFeedMode(pick.value); return; }
          // let go without sliding onto an option (the tab bar is too low to drag up from): keep the menu open to tap
          fan.classList.add('sticky');
        });
        ['pointercancel'].forEach(t => btn.addEventListener(t, () => { clearTimeout(holdTimer); closeFan(); }));
        btn.addEventListener('contextmenu', e => e.preventDefault());
      }
      btn.addEventListener('click', () => { if (held) { held = false; return; } setMobileTab(id); });
      nav.appendChild(btn);
    });
    document.body.appendChild(nav);
  }

  function getSwipeViewEl() {
    if (activeMobileTab === 'home')    return playerViewEl;
    if (activeMobileTab === 'stars')   return document.getElementById('stars-view');
    if (activeMobileTab === 'recents') return recentsGridEl;
    if (activeMobileTab === 'review')  return autotagViewEl;
    if (activeMobileTab === 'scout')   return scoutViewEl;
    if (activeMobileTab === 'favs') return listViewEl;
    return document.querySelector('main');
  }

  // The video in the phone feed that is currently showing, and who posted it
  function feedAuthorName() {
    const item = playerVideoList[playerColumnOffsets[0] || 0];
    if (!item) return '';
    const info = getVideoInfo(item.id);
    return (info && info.authorName) || item.authorName || '';
  }

  // ── Browser history ↔ phone overlays ──────────────────────────────────────
  // iOS treats a swipe right from the screen edge as "back". Every overlay (a username page, a video opened
  // from a grid) therefore owns a history entry, so that gesture closes the overlay instead of leaving the page.
  const navStack = [];
  let navIgnorePop = 0;
  function navPush(kind) {
    if (!isMobilePlayer() || navStack.includes(kind)) return;
    try { history.pushState({ sp: kind }, ''); navStack.push(kind); } catch (_) {}
  }
  // The overlay was closed by our own UI: take its history entry away again (quietly)
  function navPopQuiet(kind) {
    const i = navStack.lastIndexOf(kind);
    if (i < 0) return;
    const top = i === navStack.length - 1;
    navStack.splice(i, 1);
    if (top) { navIgnorePop++; try { history.back(); } catch (_) { navIgnorePop--; } }
  }
  window.addEventListener('popstate', () => {
    if (navIgnorePop > 0) { navIgnorePop--; return; }
    const kind = navStack.pop();
    if (kind === 'author' && authorViewOpen()) closeAuthorTab(activeAuthorId);
    else if (kind === 'player' && playerReturnTab) closeReturnPlayer();
  });

  // Slide a top view (and the view under it, with a little parallax) to x px from the left edge.
  // x = innerWidth: top view fully off to the right; x = 0: fully covering the screen.
  function dragPair(top, under, x) {
    const W = window.innerWidth || 1;
    if (top) { top._spx = x; top.style.transition = 'none'; top.style.transform = `translateX(${x}px)`; }
    if (under) { under.style.transition = 'none'; under.style.transform = `translateX(${-(W - x) * 0.3}px)`; }
  }

  // Finish a drag: glide to x with per-frame transforms (the same thing the drag itself does; a CSS transition
  // on these two full-screen layers made some phones drop the page), then tidy up and call done
  function settlePair(top, under, x, done) {
    const W = window.innerWidth || 1;
    const x0 = top && top._spx != null ? top._spx : (x === 0 ? W : 0);
    const t0 = performance.now(), dur = 240;
    let over = false;
    const finish = () => {
      if (over) return;
      over = true;
      [top, under].forEach(n => { if (n) { n.style.transition = ''; n.style.transform = ''; } });
      if (top) top._spx = null;
      if (done) done();
    };
    const frame = now => {
      if (over) return;
      const k = Math.min(1, (now - t0) / dur);
      dragPair(top, under, x0 + (x - x0) * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(frame); else finish();
    };
    requestAnimationFrame(frame);
    setTimeout(finish, dur + 150);   // frames can stall (hidden tab); never leave the page half-way
  }

  function dragAuthorTo(x) { dragPair(authorViewEl, getSwipeViewEl(), x); }
  function settleAuthorTo(x, done) { settlePair(authorViewEl, getSwipeViewEl(), x, done); }

  // A video opened from a grid (username page, Stars, Recents, Review) sits on top of that view
  function returnPlayerUnder() { return playerReturnTab === '__author__' ? authorViewEl : getSwipeViewEl(); }
  // A video opened from a grid reuses the player container; park the Home feed so it comes back as it was
  // (same videos, same place) instead of being rebuilt from the top.
  let homeStash = null;
  function stashHomeFeed() {
    const el = playerViewEl;
    if (!el) return;
    const feedEl = el.querySelector('#player-feed');
    if (endFeedVisit) endFeedVisit();
    el.querySelectorAll('video').forEach(v => v.pause());
    homeStash = { el, list: playerVideoList, offsets: playerColumnOffsets, win: playerWinStart, endVisit: endFeedVisit, feedEl };
    el.style.visibility = 'hidden';
    el.style.pointerEvents = 'none';
    playerViewEl = null;
  }
  function restoreHomeStash() {
    const h = homeStash;
    if (!h) return;
    homeStash = null;
    if (playerViewEl && playerViewEl !== h.el) playerViewEl.remove();
    playerViewEl = h.el;
    h.el.style.visibility = '';
    h.el.style.pointerEvents = '';
    h.el.style.zIndex = '';
    h.el.style.display = 'flex';
    playerVideoList = h.list; playerColumnOffsets = h.offsets; playerWinStart = h.win; endFeedVisit = h.endVisit;
    playerOpen = true;
    if (!authorViewOpen()) h.el.querySelectorAll('video')[(h.offsets[0] || 0) - h.win]?.play().catch(() => {});
  }
  function dropHomeStash() {
    if (!homeStash) return;
    homeStash.el.remove();
    homeStash = null;
  }

  function closeReturnPlayer() {
    const rt = playerReturnTab;
    closePlayer();
    playerReturnTab = null;
    restoreHomeStash();
    if (rt && rt !== '__author__') setMobileTab(rt);
  }

  // While a sideways pull is under way the feed must not scroll up or down
  function lockFeed(on) {
    const f = playerViewEl && playerViewEl.querySelector('#player-feed');   // the visible player, not a parked one
    if (f) f.style.overflowY = on ? 'hidden' : '';
  }

  // Swipe right on a username page: slide it away and go back to what was underneath
  function swipeBackFromAuthor() {
    const id = activeAuthorId;
    if (!authorViewEl || !id) return;
    spTrace('swipe back');
    settleAuthorTo(window.innerWidth || 1, () => { spTrace('settled'); closeAuthorTab(id); spTrace('closed'); });
  }

  function setupMobileSwipe() {
    // _ctx: where the touch started. 'author' = a username page (drag right = pull it off),
    // 'feed' = the video feed (drag left = pull that user's page over), 'pr' = a video opened from a grid,
    // 'none' = everything else: other pages switch only with the bottom buttons, and controls such as the size slider,
    // the seek bar or the review cards keep their own gestures.
    let _tsx = 0, _tsy = 0, _tt = 0, _swipeDir = null, _swiping = false, _ctx = 'none', _pull = null, _under = null;

    document.addEventListener('touchstart', e => {
      _tsx = e.touches[0].clientX;
      _tsy = e.touches[0].clientY;
      _tt = Date.now();
      _swipeDir = null; _swiping = false; _pull = null; _under = null;
      const t = e.target;
      if (t.closest && t.closest('input, .grid-controls, select, textarea, .sp-seek, .sp-tag-btn, .sp-sheet, .sp-sheet-back, .sp-radial, #settings-view')) _ctx = 'none';
      else if (authorViewOpen() && authorViewEl.contains(t)) _ctx = 'author';
      else if (playerViewEl && playerViewEl.style.display !== 'none' && playerViewEl.contains(t)) _ctx = playerReturnTab ? 'pr' : 'feed';
      else _ctx = 'none';
    }, { passive: true });

    document.addEventListener('touchmove', e => {
      if (_ctx === 'none') return;
      const dx = e.touches[0].clientX - _tsx;
      const dy = e.touches[0].clientY - _tsy;
      if (!_swipeDir && (Math.abs(dx) > 8 || Math.abs(dy) > 8))
        _swipeDir = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (_swipeDir !== 'h') return;
      const W = window.innerWidth || 1;
      if (_ctx === 'author') {          // the page follows the finger; only a rightward drag does anything
        if (dx > 0) { _swiping = true; if (e.cancelable) e.preventDefault(); dragAuthorTo(Math.min(W, dx)); }
        return;
      }
      if (_ctx === 'pr') {              // a video opened from a grid: drag it off to the right to go back
        if (dx > 0) {
          if (!_under) _under = returnPlayerUnder();
          _swiping = true; lockFeed(true); if (e.cancelable) e.preventDefault();
          dragPair(playerViewEl, _under, Math.min(W, dx));
        }
        return;
      }
      if (_ctx === 'feed' && (dx < 0 || _pull)) {   // leftward drag on a video: the user's page rides in from the right
        if (!_pull) {
          const name = feedAuthorName();
          const id = _dbCache && name ? authorIdForName(name) : null;
          if (!id) return;
          _pull = { id, wasOpen: openAuthors.some(a => a.id === id) };
          spTrace('pull start');
          showAuthorTab(id, name);
          spTrace('pull shown');
        }
        _swiping = true; lockFeed(true); if (e.cancelable) e.preventDefault();
        dragAuthorTo(Math.max(0, Math.min(W, W + dx)));
        return;
      }
    }, { passive: false });

    function endTouch(dx, dy) {
      lockFeed(false);
      if (_ctx === 'none') return;
      const W = window.innerWidth || 1;
      const vel = dx / Math.max(1, Date.now() - _tt);
      spTrace('touch end ' + _ctx + ' dx=' + Math.round(dx));   // px per ms; fast flicks commit even when short
      if (_ctx === 'author') {
        if (!_swiping) return;
        if (dx > W * 0.3 || (dx > 40 && vel > 0.5)) swipeBackFromAuthor();
        else settleAuthorTo(0);
        return;
      }
      if (_ctx === 'pr') {
        if (!_swiping) return;
        const u = _under;
        if (dx > W * 0.3 || (dx > 40 && vel > 0.5)) settlePair(playerViewEl, u, W, closeReturnPlayer);
        else settlePair(playerViewEl, u, 0);
        return;
      }
      if (_pull) {
        const p = _pull;
        _pull = null;
        if (-dx > W * 0.3 || (-dx > 40 && vel < -0.5)) {
          settleAuthorTo(0);            // user page now covers the screen
        } else {
          settleAuthorTo(W, () => { if (p.wasOpen) hideAuthorView(true); else closeAuthorTab(p.id); });
        }
        return;
      }
    }
    document.addEventListener('touchend', e => {
      endTouch(e.changedTouches[0].clientX - _tsx, e.changedTouches[0].clientY - _tsy);
    }, { passive: true });
    document.addEventListener('touchcancel', () => endTouch(0, 0), { passive: true });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PLAYER — OVERLAY
  // ═══════════════════════════════════════════════════════════════════════════

  function isMobilePlayer() { return window.innerWidth < 768; }

  // ═══════════════════════════════════════════════════════════════════════════
  // RECENTS GRID (mobile) — the most recent likes as a cover grid
  // ═══════════════════════════════════════════════════════════════════════════

  async function showRecentsView() {
    if (!recentsGridEl) {
      recentsGridEl = document.createElement('div');
      recentsGridEl.id = 'recents-grid-view';
      document.body.appendChild(recentsGridEl);
    }
    recentsGridEl.style.display = 'flex';
    if (recentsGridBuilt) return;

    recentsGridEl.innerHTML = '<div id="recents-grid-loading">Loading…</div>';
    await archiveDbPromise().catch(() => {});
    const ids = collectionItems('likes', 'official').map(v => v.id);
    recentsGridEl.innerHTML = '';

    // Build context list for the video overlay (same shape as stars context)
    const contextList = ids.map(id => ({
      id,
      coverSrc:  `data/Likes/covers/${id}.jpg`,
      videoPath: `data/Likes/videos/${id}.mp4`,
      authorName: '', desc: '',
    }));

    // ── Stats overlay (shown/hidden by button) ──────────────────────────────
    const statsOverlay = document.createElement('div');
    statsOverlay.id = 'recents-stats-overlay';

    const statsBtn = document.createElement('button');
    statsBtn.id = 'recents-stats-btn';
    statsBtn.textContent = '📈';
    statsBtn.title = 'Stats';
    statsBtn.addEventListener('click', e => {
      e.stopPropagation();
      const open = statsOverlay.classList.toggle('recents-stats-open');
      if (open) {
        statsOverlay.innerHTML = '';

        // ── Stats from the archive database
        const lk = _dbCache && _dbCache.likes;
        const total      = (lk && lk.total) || ids.length;
        const downloaded = (lk && lk.downloaded && lk.downloaded.length) || 0;

        // disappeared = downloaded videos no longer in the official list
        let disappeared = 0;
        if (lk && lk.downloaded && lk.officialList && lk.officialList.length) {
          const offSet = new Set(lk.officialList);
          disappeared = lk.downloaded.filter(n => !offSet.has(n)).length;
        }

        // date from lastRun (seconds or milliseconds)
        let lastRunDate = null;
        if (lk && lk.lastRun) {
          const ts = Math.max(lk.lastRun.start || 0, lk.lastRun.finish || 0);
          if (ts > 0) lastRunDate = ts;
        }

        // ── Render stats row ─────────────────────────────────────────────────
        const p = document.createElement('p');
        p.style.cssText = 'display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin:0;padding:12px 16px;font-size:14px;color:#ccc;';

        const mkSpan = (text, clickFn) => {
          const s = document.createElement('span');
          s.textContent = text;
          if (clickFn) { s.style.cssText = 'cursor:pointer;text-decoration:underline;color:#f66;'; s.addEventListener('click', clickFn); }
          return s;
        };

        p.appendChild(mkSpan(`❤️ ${total}`));

        if (disappeared > 0) {
          p.appendChild(mkSpan(`⛔️ ${disappeared}`, ev => {
            ev.stopPropagation();
            statsOverlay.classList.remove('recents-stats-open');
            listScope.likes = 'gone'; listTabKind = null; setMobileTab('favs'); showListTab('likes');
          }));
        }

        if (downloaded > 0) p.appendChild(mkSpan(`⬇️ ${downloaded}`));

        if (lastRunDate) {
          // ttpull writes milliseconds, the original extension wrote seconds: accept both
          const d = new Date(lastRunDate > 1e12 ? lastRunDate : lastRunDate * 1000);
          p.appendChild(mkSpan(`🏃🏼‍♀️ ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`));
        }

        statsOverlay.appendChild(p);
      }
    });
    recentsGridEl.appendChild(statsOverlay);
    recentsGridEl.appendChild(statsBtn);

    // ── Grid ────────────────────────────────────────────────────────────────
    const grid = document.createElement('div');
    grid.id = 'recents-grid';

    ids.forEach((id, idx) => {
      const card = document.createElement('div');
      card.className = 'recents-card';

      // Cover wrapper — reuse stars-grid-cover for consistent styling
      const cover = document.createElement('div');
      cover.className = 'stars-grid-cover recents-cover-wrap';
      card.appendChild(cover);

      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = `data/Likes/covers/${id}.jpg`;
      cover.appendChild(img);

      // Tap cover → open video overlay (same as stars, returns to recents)
      cover.addEventListener('click', () => {
        const info = getVideoInfo(id);
        contextList[idx].authorName = info.authorName || '';
        contextList[idx].desc       = info.desc       || '';
        openVideoOverlay(idx, contextList);
      });

      // Star button (top-right) ── same position as stars-grid-remove
      const starBtn = document.createElement('button');
      starBtn.className = 'stars-grid-remove recents-star-btn';
      const refreshStarBtn = () => {
        const on = Boolean(stars[id]);
        starBtn.textContent = on ? '★' : '☆';
        starBtn.title = on ? 'Remove from Stars' : 'Add to Stars';
        starBtn.classList.toggle('recents-star-active', on);
      };
      refreshStarBtn();
      starBtn.addEventListener('click', e => {
        e.stopPropagation();
        toggleStar(id, `data/Likes/covers/${id}.jpg`);
        refreshStarBtn();
      });
      cover.appendChild(starBtn);
      cover.appendChild(makeBracesBtn('stars-grid-remove grid-braces-btn', id, 13));

      // Group button (top-left) ── same position as stars-grid-add-group
      const grpBtn = document.createElement('button');
      grpBtn.className = 'stars-grid-add-group recents-grp-btn';
      grpBtn.textContent = '⊕';
      grpBtn.title = 'Add to group';
      grpBtn.addEventListener('click', e => {
        e.stopPropagation();
        showGroupPicker(grpBtn, id);
      });
      cover.appendChild(grpBtn);

      grid.appendChild(card);
    });

    recentsGridEl.appendChild(grid);
    recentsGridBuilt = true;
  }

  function hideRecentsView() {
    if (recentsGridEl) recentsGridEl.style.display = 'none';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // WATCH LOG + RANKED FEED
  // ═══════════════════════════════════════════════════════════════════════════
  // How you watch is kept as counters per video (ids and numbers only): s = times shown,
  // m = ms watched, k = quick skips, e = plays to the end (a replay counts again), t = last shown.
  // They live in localStorage and go to /api/watch as deltas so every device adds to one picture.
  // The ranker below never needs to know what any group is called: it only sees which videos
  // share a group, how big the groups are, and which videos were starred or watched.

  const WATCH_KEY = 'sp_watch';
  const SKIP_MS   = 2500;
  let watchStats  = {};      // id -> { s, m, k, e, t }
  let watchDelta  = {};      // counters not yet sent to the server
  let watchTimer  = null;
  let endFeedVisit = null;   // set by the phone feed; closes the visit being timed

  (function loadWatchLocal() {
    try {
      const raw = JSON.parse(localStorage.getItem(WATCH_KEY) || 'null');
      if (raw && typeof raw === 'object') { watchStats = raw.stats || {}; watchDelta = raw.delta || {}; }
    } catch (_) {}
  })();

  function saveWatchLocal() {
    try { localStorage.setItem(WATCH_KEY, JSON.stringify({ stats: watchStats, delta: watchDelta })); } catch (_) {}
  }

  function addCounters(target, id, d) {
    const c = target[id] || (target[id] = { s: 0, m: 0, k: 0, e: 0, t: 0 });
    c.s += d.s || 0; c.m += d.m || 0; c.k += d.k || 0; c.e += d.e || 0; c.t = Math.max(c.t || 0, d.t || 0);
  }

  function watchAdd(id, d) {
    const full = { s: 0, m: 0, k: 0, e: 0, t: Date.now(), ...d };
    addCounters(watchStats, id, full);
    addCounters(watchDelta, id, full);
    saveWatchLocal();
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => flushWatch(false), 20000);
  }

  function flushWatch(useBeacon) {
    if (!Object.keys(watchDelta).length) return;
    const sent = watchDelta;
    const body = JSON.stringify({ delta: sent });
    watchDelta = {};
    saveWatchLocal();
    const restore = () => { Object.entries(sent).forEach(([id, d]) => addCounters(watchDelta, id, d)); saveWatchLocal(); };
    if (useBeacon && navigator.sendBeacon) {
      if (!navigator.sendBeacon('/api/watch', new Blob([body], { type: 'application/json' }))) restore();
      return;
    }
    fetch('/api/watch', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })
      .then(r => { if (!r.ok) throw new Error(r.status); })
      .catch(restore);   // no server, or it failed: keep the counters for the next try
  }

  // The server's totals (all devices) plus whatever this device has not sent yet
  const watchReady = fetch('/api/watch', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if (!d || !d.watch) return;
      const merged = JSON.parse(JSON.stringify(d.watch));
      Object.entries(watchDelta).forEach(([id, x]) => addCounters(merged, id, x));
      watchStats = merged;
      saveWatchLocal();
    })
    .catch(() => { /* no server */ });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (endFeedVisit) endFeedVisit(); flushWatch(true); }
  });
  window.addEventListener('pagehide', () => { if (endFeedVisit) endFeedVisit(); flushWatch(true); });

  // ── Ranking ────────────────────────────────────────────────────────────────
  // score = how much your own habits favour the video + a little novelty. Every number is here so
  // it is easy to tune.
  const RANK = {
    lift: 1.0,         // groups whose videos you star more often than average pull their videos up
    interest: 1.0,     // ...and so do groups you have put many videos in
    star: 1.5, level: 0.3, liked: 1.2, disliked: -4,
    engagement: 1.6,   // finishing/replaying lifts a video, skipping it quickly lowers it
    unseen: 0.4,       // a small push for videos the feed has never shown
    recent: -2.5, recentDays: 2,   // just shown: keep it out for a while
    cooldownDays: 0.5, // a shown video goes to the back of the line for this long (x times it was shown, up to cooldownMax)
    cooldownMax: 30,
    repeat: -0.2,      // shown many times overall
    maxRewatch: 2,     // replays beyond this add nothing to a video's engagement score
    popularity: 0.15,  // like count from the archive, a gentle prior
    temperature: 1.6,  // higher = more variety between runs
    authorGap: 3,      // avoid the same author within this many videos
    lookahead: 25,     // how far ahead to look for a different author
    explore: 0.2,      // chance a slot in the first 200 is given to a random unseen video
  };
  const QUICK_POSITIVE = 'liked', QUICK_NEGATIVE = 'disliked';

  // list: [{ id, ... }]. Returns a new array in feed order. rng/now are injectable for tests.
  function rankVideos(list, rng, now) {
    rng = rng || Math.random;
    now = now || Date.now();
    const n = list.length;
    if (n < 2) return list.slice();
    const d = _dbCache;
    const inList = new Set(list.map(v => v.id));

    // Group statistics over the videos being ranked
    const starCount = list.reduce((k, v) => k + (stars[v.id] ? 1 : 0), 0);
    const base = (starCount + 1) / (n + 2);
    const PRIOR = 8;
    const stat = [];
    let maxN = 1;
    const liked = new Set(), disliked = new Set();
    const member = new Map();                      // video id -> [group ids that count as tags]
    groups.forEach(g => {
      const name = String(g.name).trim().toLowerCase();
      if (name === QUICK_POSITIVE || name === QUICK_NEGATIVE) {
        g.videoIds.forEach(id => (name === QUICK_POSITIVE ? liked : disliked).add(id));
        return;
      }
      let ng = 0, sg = 0;
      g.videoIds.forEach(id => {
        if (!inList.has(id)) return;
        ng++; if (stars[id]) sg++;
        (member.get(id) || member.set(id, []).get(id)).push(g.id);
      });
      if (ng) { stat.push({ id: g.id, ng, sg }); if (ng > maxN) maxN = ng; }
    });
    const weight = new Map();
    stat.forEach(({ id, ng, sg }) => {
      const rate = (sg + PRIOR * base) / (ng + PRIOR);
      // capped both ways: a group with no stars is not a dislike, and one huge lift must not drown the rest
      const lift = Math.max(-1, Math.min(2, Math.log(rate / base)));
      weight.set(id, RANK.lift * lift + RANK.interest * (Math.log1p(ng) / Math.log1p(maxN)));
    });

    let maxLog = 1;
    if (d) list.forEach(v => { const x = d.videos[v.id]; if (x) maxLog = Math.max(maxLog, Math.log10(1 + (x.diggCount || 0))); });

    const scored = list.map(item => {
      const id = item.id;
      const gs = member.get(id);
      let sc = 0;
      if (gs) sc = gs.reduce((a, g) => a + (weight.get(g) || 0), 0) / Math.sqrt(gs.length);
      if (stars[id]) sc += RANK.star;
      if (levels[id] != null) sc += RANK.level;
      if (liked.has(id)) sc += RANK.liked;
      if (disliked.has(id)) sc += RANK.disliked;
      const w = watchStats[id];
      if (w && w.s) {
        sc += RANK.engagement * Math.max(-1.2, Math.min(1.2, (0.8 * Math.min(w.e, RANK.maxRewatch * w.s) - 1.2 * w.k) / (w.s + 1)));
        sc += RANK.recent * Math.exp(-((now - (w.t || 0)) / 864e5) / RANK.recentDays);
        sc += RANK.repeat * Math.log1p(w.s);
      } else sc += RANK.unseen;
      const x = d && d.videos[id];
      if (x) sc += RANK.popularity * (Math.log10(1 + (x.diggCount || 0)) / maxLog);
      return { item, id, score: sc, author: x ? x.authorId : null };
    });

    // Sample an order in proportion to the scores (adds Gumbel noise), so every run differs
    scored.forEach(r => { r.key = r.score / RANK.temperature - Math.log(-Math.log(Math.max(rng(), 1e-12))); });
    scored.sort((a, b) => b.key - a.key);

    // Spread authors out: take the best-ranked video whose author wasn't just shown
    const out = [], recent = [], taken = new Uint8Array(n);
    let head = 0;
    while (out.length < n) {
      while (taken[head]) head++;
      let pick = head;
      for (let j = head, seen = 0; j < n && seen < RANK.lookahead; j++) {
        if (taken[j]) continue;
        seen++;
        if (!scored[j].author || !recent.includes(scored[j].author)) { pick = j; break; }
      }
      taken[pick] = 1;
      out.push(scored[pick]);
      recent.push(scored[pick].author);
      if (recent.length > RANK.authorGap) recent.shift();
    }

    // Cooldown: anything shown lately goes behind everything that wasn't, however well it scores
    // (the longer ago it was shown, and the fewer times, the sooner it may come back)
    const fresh = [], cooling = [];
    out.forEach(r => {
      const w = watchStats[r.id];
      const days = w && w.s && w.t ? Math.min(RANK.cooldownMax, RANK.cooldownDays * w.s) : 0;
      (days && (now - w.t) < days * 864e5 ? cooling : fresh).push(r);
    });
    if (cooling.length) { out.length = 0; fresh.forEach(r => out.push(r)); cooling.forEach(r => out.push(r)); }

    // A little exploration near the top so the feed can't lock itself in
    const pool = [];
    out.forEach((r, i) => { if (!watchStats[r.id] && !disliked.has(r.id)) pool.push(i); });
    for (let i = 0; i < Math.min(200, n) && pool.length; i++) {
      if (rng() < RANK.explore) {
        const j = pool[Math.floor(rng() * pool.length)];
        if (j > i) [out[i], out[j]] = [out[j], out[i]];
      }
    }
    return out.map(r => r.item);
  }

  function shuffleList(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // Change how the Home feed is ordered (Ranked or Shuffle). A new order starts from the top.
  function setFeedMode(mode) {
    try { localStorage.setItem('sp_feed_mode', mode === 'shuffle' ? 'shuffle' : 'ranked'); } catch (_) {}
    homeResume = null;
    try { localStorage.removeItem('sp_home_last'); } catch (_) {}   // a new order starts from the top
    spToast('Home feed: ' + (mode === 'shuffle' ? 'Shuffle' : 'Ranked'));
    if (isMobilePlayer() && activeMobileTab === 'home' && playerOpen && !playerReturnTab) { closePlayer(); openPlayer(); }
  }

  function feedMode() {
    try { return localStorage.getItem('sp_feed_mode') === 'shuffle' ? 'shuffle' : 'ranked'; } catch (_) { return 'ranked'; }
  }

  // Order a list of candidate videos for the Home feed / pop-out player
  async function orderHomeList(list) {
    let ordered;
    if (feedMode() !== 'ranked') ordered = shuffleList(list);
    else {
      try { await Promise.race([watchReady, new Promise(r => setTimeout(r, 1500))]); } catch (_) {}
      ordered = rankVideos(list);
    }
    publishTvFeed(ordered);
    return ordered;
  }

  // The Home feed's videos: from the archive database when it is available (fast, nothing flickers);
  // otherwise the app's own lists are read (that switches tabs behind the scenes)
  async function buildHomeList() {
    try { const l = await buildVideoListFromDb(); if (l.length) return l; } catch (e) { console.warn('[Feed] database list failed', e); }
    return [];
  }

  let spFeedMuted = true;   // one mute setting for every phone feed and video: on until the user turns sound on
  let homeResume = null;   // { list, pos, pool }: where the Home feed was when the user left it
  let homeFeedPool = [];   // every video the Home feed can serve; re-ranked to keep it endless

  async function openPlayer() {
    if (!isMobilePlayer()) { launchPlayerWindow(); return; }
    if (starsTabActive) showMainContent();

    // Mobile: show loading screen, build list, then scroll-snap feed
    playerOpen = true;
    activeMobileTab = 'home'; updateMobileNavActive();
    showMobilePlayerLoading();
    if (homeResume && !playerStartId) {   // coming back to Home: same list, same video
      const r = homeResume; homeResume = null;
      spTrace('home: resumed at ' + r.pos);
      playerVideoList = r.list; homeFeedPool = r.pool; playerColumnOffsets = [r.pos];
      renderMobilePlayerContent();
      return;
    }
    homeResume = null;
    playerVideoList = await buildHomeList();
    if (!playerOpen) { hideMobilePlayerView(); return; }
    // The page was reloaded a moment ago (the phone can discard a page that used a lot of memory): reopen on the video
    // that was showing instead of a brand new order
    if (!playerStartId) {
      try {
        const last = JSON.parse(localStorage.getItem('sp_home_last') || 'null');
        if (last && last.id && Date.now() - last.at < 10 * 60 * 1000) { playerStartId = last.id; spTrace('home: reopened on the last video'); }
        else spTrace('home: new list');
      } catch (_) {}
    }
    // If a specific video was requested (e.g. tapped from recents grid), put it first
    if (playerStartId) {
      const si = playerVideoList.findIndex(v => v.id === playerStartId);
      if (si > 0) { const [it] = playerVideoList.splice(si, 1); playerVideoList.unshift(it); }
      playerStartId = null;
    }
    playerColumnOffsets = [0];
    homeFeedPool = playerVideoList.slice();   // the Home feed refills from this when it runs out
    renderMobilePlayerContent();
  }

  // Desktop: open a new pop-out player window without touching the current tab.
  // The list comes from the archive db.
  async function launchPlayerWindow() {
    let list = [];
    try { list = await buildVideoListFromDb(); } catch (e) { console.warn('[Player] db list failed', e); }
    if (list.length) popoutPlayer(list, 0);
  }

  async function buildVideoListFromDb() {
    const d = await archiveDbPromise();
    const list = [];
    const seen = new Set();
    const add = (ids, dir) => {
      for (const id of ids) {
        const v = d.videos[id];
        if (!v || seen.has(id) || isHidden(id)) continue;
        seen.add(id);
        const a = d.authors[v.authorId];
        list.push({
          id, authorName: (a && a.uniqueIds && a.uniqueIds[0]) || '', desc: d.videoDescriptions[id] || '',
          videoPath: `data/${dir}/videos/${id}.mp4`, coverSrc: `data/${dir}/covers/${id}.jpg`,
        });
        seen.add(id);
      }
    };
    const dl = new Set((d.likes && d.likes.downloaded) || []);
    add(((d.likes && d.likes.officialList) || []).filter(id => dl.has(id)), 'Likes');
    const bm = new Set((d.bookmarked && d.bookmarked.downloaded) || []);
    add(((d.bookmarked && d.bookmarked.officialList) || []).filter(id => bm.has(id)), 'Favorites');
    return orderHomeList(list);
  }

  function closePlayer() {
    playerOpen = false;
    navPopQuiet('player');
    closeVideoOverlay();
    document.getElementById('player-overlay')?.remove();
    hideMobilePlayerView();
    if (!isMobilePlayer()) document.querySelector('nav .player-tab')?.classList.remove('active');
  }

  // Show #player-view immediately as a fixed loading screen.
  // The fixed overlay covers the page, so nothing else needs to be hidden.
  function showMobilePlayerLoading() {
    if (!playerViewEl) {
      playerViewEl = document.createElement('div');
      playerViewEl.id = 'player-view';
      document.body.appendChild(playerViewEl);
    }
    playerViewEl.innerHTML = '';
    playerViewEl.style.display = 'flex';
    const loading = document.createElement('div');
    loading.id = 'player-view-loading';
    loading.textContent = 'Loading videos…';
    playerViewEl.appendChild(loading);
  }

  function hideMobilePlayerView() {
    if (endFeedVisit) endFeedVisit();
    if (!playerViewEl) return;
    // Pause any playing videos before hiding
    playerViewEl.querySelectorAll('video').forEach(v => v.pause());
    playerViewEl.style.display = 'none';
    playerViewEl.style.zIndex = '';
    playerViewEl.innerHTML = '';
    setPreviewsSuspended(false);
  }

  function renderMobilePlayerContent() {
    if (!playerViewEl) return;
    playerViewEl.innerHTML = '';

    if (!playerVideoList.length) {
      const empty = document.createElement('div');
      empty.id = 'player-view-loading';
      empty.textContent = 'No videos found.';
      playerViewEl.appendChild(empty);
      return;
    }

    renderMobileScrollFeed(playerViewEl);
  }

  // ── Mobile scroll-snap player feed ─────────────────────────────────────────
  // ═══════════════════════════════════════════════════════════════════════════
  // PHONE TAGGING: tag button -> bottom sheet (tap) / radial fan of top tags (press and hold)
  // Works on whatever groups exist; nothing here knows or cares what the tags are called.
  // ═══════════════════════════════════════════════════════════════════════════
  const TAG_RECENT_KEY = 'sp_tag_recent';
  const isQuickGroupName = n => n === 'liked' || n === 'disliked';   // these have their own buttons
  const tagRecent = () => { try { return JSON.parse(localStorage.getItem(TAG_RECENT_KEY) || '{}') || {}; } catch (_) { return {}; } };

  // Tags the user can pick: recently used first, then biggest first
  function tagsOrdered() {
    const rec = tagRecent();
    return groups.filter(g => !isQuickGroupName(g.name))
      .sort((a, b) => ((rec[b.id] || 0) - (rec[a.id] || 0)) || (b.videoIds.length - a.videoIds.length));
  }
  function videoTagged(videoId) { return groups.some(g => !isQuickGroupName(g.name) && g.videoIds.includes(videoId)); }

  // Flip a tag on a video; returns true when the video now has it
  function toggleTagFor(videoId, groupId) {
    const g = groups.find(x => x.id === groupId);
    if (!g) return false;
    const i = g.videoIds.indexOf(videoId);
    if (i === -1) {
      g.videoIds.push(videoId);
      const rec = tagRecent(); rec[g.id] = Date.now();
      try { localStorage.setItem(TAG_RECENT_KEY, JSON.stringify(rec)); } catch (_) {}
    } else g.videoIds.splice(i, 1);
    saveGroups();
    return g.videoIds.includes(videoId);
  }

  function spToast(msg, undo) {
    document.getElementById('sp-toast')?.remove();
    const t = document.createElement('div');
    t.id = 'sp-toast';
    const span = document.createElement('span');
    span.textContent = msg;
    t.appendChild(span);
    if (undo) {
      const b = document.createElement('button');
      b.textContent = 'Undo';
      b.addEventListener('click', () => { undo(); t.remove(); });
      t.appendChild(b);
    }
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  // ── Generate from this: new videos made locally from the video on screen (server: gen_jobs.js) ──
  // Offered only when the server has a local generator set up (COMFY_URL). The result lands in the Library.
  const GEN_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z"/><path d="M19 15l.9 2.6 2.6.9-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9z"/></svg>';
  const GEN_MODES = [
    ['i2v', 'Animate this frame', 'The frame on screen becomes a short new clip.'],
    ['extend', 'Continue the clip', 'Picks up where the video is now and makes what comes next.'],
    ['restyle', 'Restyle', 'Keeps the motion of the next few seconds and changes the look.'],
  ];
  let genEnabled = false, genPolling = false, genSeen = {};
  fetch('/api/gen', { cache: 'no-store' }).then(r => r.json()).then(d => { genEnabled = !!(d && d.enabled); }).catch(() => {});

  function genPoll() {
    if (genPolling) return;
    genPolling = true;
    const tick = async () => {
      let d = null;
      try { d = await (await fetch('/api/gen', { cache: 'no-store' })).json(); } catch (_) {}
      const jobs = (d && d.jobs) || [];
      jobs.forEach(j => {
        const prev = genSeen[j.id];
        genSeen[j.id] = j.state;
        if (!prev || prev === j.state) return;
        if (j.state === 'done') { spToast('Generated video added to Library'); try { loadLibrary(true); } catch (_) {} }
        if (j.state === 'failed') spToast('Generation failed');
      });
      if (jobs.some(j => j.state === 'queued' || j.state === 'running')) setTimeout(tick, 4000); else genPolling = false;
    };
    tick();
  }

  function showGenerateDialog(src, getTime) {
    document.getElementById('sp-gen')?.remove();
    const at = Math.max(0, getTime ? getTime() : 0);
    const wrap = document.createElement('div');
    wrap.id = 'sp-gen';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px';
    const box = document.createElement('div');
    box.style.cssText = 'background:#1c1c1e;color:#fff;border-radius:14px;padding:18px;width:min(420px,100%);max-height:100%;overflow:auto;font:14px system-ui,sans-serif';
    let mode = 'i2v';
    box.innerHTML = '<div style="font-size:16px;font-weight:600;margin-bottom:4px">Generate from this</div>'
      + '<div style="opacity:.65;margin-bottom:12px">Made on your own machine. Nothing is uploaded.</div>';
    const opts = document.createElement('div');
    GEN_MODES.forEach(([id, name, hint]) => {
      const lab = document.createElement('label');
      lab.style.cssText = 'display:flex;gap:10px;align-items:flex-start;padding:8px 0;cursor:pointer';
      lab.innerHTML = '<input type="radio" name="sp-gen-mode" style="margin-top:3px"' + (id === mode ? ' checked' : '') + '><span><b>' + name + '</b><br><span style="opacity:.65">' + hint + '</span></span>';
      lab.querySelector('input').addEventListener('change', () => { mode = id; strength.style.display = id === 'restyle' ? '' : 'none'; });
      opts.appendChild(lab);
    });
    let model = 'ltx2b';
    const quality = document.createElement('label');
    quality.style.cssText = 'display:block;margin-top:8px;opacity:.85';
    quality.innerHTML = 'Quality <select style="margin-left:6px;padding:4px 6px;border-radius:6px;border:1px solid #444;background:#111;color:#fff;font:inherit">'
      + '<option value="ltx2b">Fast (about a minute)</option><option value="ltx23">Better, with sound (several minutes)</option></select>';
    quality.querySelector('select').addEventListener('change', e => { model = e.target.value; });
    const prompt = document.createElement('textarea');
    prompt.rows = 2; prompt.placeholder = 'Describe it (optional)';
    prompt.style.cssText = 'width:100%;box-sizing:border-box;margin-top:6px;padding:8px;border-radius:8px;border:1px solid #444;background:#111;color:#fff;font:inherit';
    const strength = document.createElement('label');
    strength.style.cssText = 'display:none;margin-top:8px;opacity:.85';
    strength.innerHTML = 'How much to change <input type="range" min="0.3" max="0.9" step="0.05" value="0.6" style="width:100%">';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px';
    const cancel = document.createElement('button'), go = document.createElement('button');
    cancel.textContent = 'Cancel'; go.textContent = 'Generate';
    [cancel, go].forEach(b => { b.style.cssText = 'padding:8px 16px;border-radius:8px;border:none;font:inherit;cursor:pointer;color:#fff;background:#3a3a3c'; });
    go.style.background = '#0a84ff';
    cancel.addEventListener('click', () => wrap.remove());
    wrap.addEventListener('click', e => { if (e.target === wrap) wrap.remove(); });
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const r = await fetch('/api/gen', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ src, mode, at, model, prompt: prompt.value, denoise: Number(strength.querySelector('input').value) }) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'failed');
        wrap.remove();
        spToast('Generating… it will appear in Library');
        genPoll();
      } catch (e) { go.disabled = false; spToast(e.message || 'Could not start'); }
    });
    row.append(cancel, go);
    box.append(opts, quality, prompt, strength, row);
    wrap.appendChild(box);
    document.body.appendChild(wrap);
  }

  // Builds the tag button plus its sheet and radial. host = the player view; getVideoId() = the video on screen.
  const THUMB_UP_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>';
  const THUMB_DOWN_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z"/></svg>';

  function buildTagControls(host, getVideoId) {
    const btn = document.createElement('button');
    btn.className = 'player-ctrl-btn player-tag-btn sp-tag-btn';
    btn.title = 'Tag (hold for quick tags)';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58s1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41s-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>';

    const apply = (g) => {
      const vid = getVideoId();
      if (!vid) return;
      const now = toggleTagFor(vid, g.id);
      spToast((now ? 'Tagged ' : 'Removed ') + g.name, () => { toggleTagFor(vid, g.id); refresh(); });
      refresh();
    };

    // ── bottom sheet ──
    let sheet = null, back = null, query = '';
    function renderChips() {
      if (!sheet) return;
      const vid = getVideoId();
      const list = sheet.querySelector('.sp-sheet-chips');
      list.innerHTML = '';
      const q = query.trim().toLowerCase();
      const all = tagsOrdered();
      all.filter(g => !q || g.name.toLowerCase().includes(q)).forEach(g => {
        const on = g.videoIds.includes(vid);
        const c = document.createElement('button');
        c.className = 'sp-chip' + (on ? ' on' : '');
        c.textContent = (on ? '✓ ' : '') + g.name;
        c.addEventListener('click', () => { apply(g); });
        list.appendChild(c);
      });
      if (q && !all.some(g => g.name.toLowerCase() === q)) {
        const c = document.createElement('button');
        c.className = 'sp-chip new';
        c.textContent = '+ Create "' + query.trim() + '"';
        c.addEventListener('click', () => {
          const g = { id: uid(), name: query.trim(), videoIds: [] };
          groups.push(g);
          apply(g);
          query = '';
          if (sheet) sheet.querySelector('.sp-sheet-search').value = '';
          renderChips();
        });
        list.appendChild(c);
      }
      if (!list.children.length) {
        const e = document.createElement('div');
        e.className = 'sp-sheet-empty';
        e.textContent = 'No tags yet. Type a name to create one.';
        list.appendChild(e);
      }
    }
    function closeSheet() {
      if (back) back.remove();
      if (sheet) sheet.remove();
      sheet = back = null;
    }
    function openSheet() {
      if (sheet) return;
      query = '';
      back = document.createElement('div');
      back.className = 'sp-sheet-back';
      back.addEventListener('click', closeSheet);
      sheet = document.createElement('div');
      sheet.className = 'sp-sheet';
      sheet.innerHTML = '<div class="sp-sheet-grab"><span></span></div>' +
        '<input class="sp-sheet-search" type="text" placeholder="Search or create a tag" autocomplete="off" autocapitalize="off">' +
        '<div class="sp-sheet-chips"></div>';
      sheet.querySelector('.sp-sheet-search').addEventListener('input', e => { query = e.target.value; renderChips(); });
      // drag the handle down to dismiss
      const grab = sheet.querySelector('.sp-sheet-grab');
      let y0 = null;
      grab.addEventListener('pointerdown', e => { y0 = e.clientY; try { grab.setPointerCapture(e.pointerId); } catch (_) {} });
      grab.addEventListener('pointermove', e => { if (y0 != null) sheet.style.transform = `translateY(${Math.max(0, e.clientY - y0)}px)`; });
      const end = e => {
        if (y0 == null) return;
        const dy = e.clientY - y0; y0 = null;
        if (dy > 70) closeSheet(); else sheet.style.transform = '';
      };
      grab.addEventListener('pointerup', end);
      grab.addEventListener('pointercancel', end);
      host.appendChild(back);
      host.appendChild(sheet);
      renderChips();
    }

    // ── radial fan (press and hold, slide onto a tag, let go) ──
    let radial = null, radialItems = [], hover = -1;
    function openRadial() {
      const all = tagsOrdered().slice(0, 6);
      const hr = host.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const cx0 = br.left + br.width / 2 - hr.left, cy0 = br.top + br.height / 2 - hr.top;
      radial = document.createElement('div');
      radial.className = 'sp-radial';
      const vid = getVideoId();
      const items = all.map(g => ({ g })).concat([{ more: true }]);
      const n = items.length;
      // The button sits low on the screen, so the tags fan upward in a curve: the first (most recent) is nearest the thumb
      radialItems = items.map((it, i) => {
        const t = n === 1 ? 0 : i / (n - 1);
        const el = document.createElement('div');
        el.className = 'sp-radial-item' + (it.more ? ' more' : '') + (it.g && it.g.videoIds.includes(vid) ? ' on' : '');
        el.textContent = it.more ? '⋯  All tags' : ((it.g.videoIds.includes(vid) ? '✓ ' : '') + it.g.name);
        el.style.left = Math.min(hr.width - 8, cx0 + 26 - 96 * Math.cos(t * Math.PI / 2)) + 'px';
        el.style.top = (cy0 - 34 - 44 * i) + 'px';
        radial.appendChild(el);
        return Object.assign(it, { el });
      });
      host.appendChild(radial);
      hover = -1;
      try { navigator.vibrate && navigator.vibrate(12); } catch (_) {}
    }
    function hoverRadial(x, y) {
      let h = -1;
      radialItems.forEach((it, i) => {
        const r = it.el.getBoundingClientRect();
        if (x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 8 && y <= r.bottom + 8) h = i;
      });
      if (h !== hover) {
        hover = h;
        radialItems.forEach((it, i) => it.el.classList.toggle('hot', i === h));
      }
    }
    function closeRadial() {
      if (radial) radial.remove();
      radial = null; radialItems = []; hover = -1;
    }

    let lp = null, held = false, p0 = null;
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      held = false; p0 = { x: e.clientX, y: e.clientY };
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
      clearTimeout(lp);
      lp = setTimeout(() => { held = true; openRadial(); }, 420);
    });
    btn.addEventListener('pointermove', e => {
      if (held) hoverRadial(e.clientX, e.clientY);
      else if (p0 && Math.hypot(e.clientX - p0.x, e.clientY - p0.y) > 12) { clearTimeout(lp); p0 = null; }
    });
    btn.addEventListener('pointerup', e => {
      clearTimeout(lp);
      if (!p0 && !held) return;     // the finger wandered off before the hold: nothing to do
      p0 = null;
      if (held) {
        held = false;
        const it = radialItems[hover];
        closeRadial();
        if (it) { if (it.more) openSheet(); else apply(it.g); }
      } else openSheet();
    });
    btn.addEventListener('pointercancel', () => { clearTimeout(lp); held = false; p0 = null; closeRadial(); });
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('click', e => e.stopPropagation());

    function refresh() {
      const vid = getVideoId();
      btn.classList.toggle('active', Boolean(vid) && videoTagged(vid));
      renderChips();
    }
    return { btn, refresh, close: closeSheet };
  }

  function renderMobileScrollFeed(overlay) {
    const counter = overlay.querySelector('#player-counter');
    const total   = playerVideoList.length;

    const feed = document.createElement('div');
    feed.id = 'player-feed';
    overlay.appendChild(feed);

    if (!total) return;

    // Cap rendered slides on mobile to avoid OOM crash from creating hundreds
    // of <video> elements at once. 60 gives ~30 min of content to scroll through.
    const MOBILE_CAP = 60;
    // For long lists (tens of thousands) render a window around the starting video, not the first 60
    const globalStart = Math.max(0, Math.min(playerColumnOffsets[0] || 0, total - 1));
    let winStart = total > MOBILE_CAP ? Math.max(0, Math.min(globalStart - 10, total - MOBILE_CAP)) : 0;
    playerWinStart = winStart;
    const renderList = (total > MOBILE_CAP ? playerVideoList.slice(winStart, winStart + MOBILE_CAP) : playerVideoList).slice();
    // The Home feed never ends: it keeps adding slides (and re-ranks the whole list when it is used up)
    const endless = activeMobileTab === 'home' && !playerReturnTab && homeFeedPool.length > 0;
    let io = null;
    if (counter && total > MOBILE_CAP) {
      counter.title = `Showing ${renderList.length} of ${total}`;
    }

    // ── Single fixed controls layer (stays put while videos scroll) ──────────
    let currentMuted = spFeedMuted;
    let currentItem  = null;
    let currentVid   = null;

    const ctrlLayer = document.createElement('div');
    ctrlLayer.id = 'player-overlay-controls';

    const rightCenter = document.createElement('div');
    rightCenter.className = 'player-right-center';

    const thumbUpBtn = document.createElement('button');
    thumbUpBtn.className = 'player-ctrl-btn player-thumb-btn player-thumb-up';
    thumbUpBtn.title = 'Add to Liked';
    thumbUpBtn.innerHTML = THUMB_UP_SVG;;
    thumbUpBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (!currentItem) return;
      const now = toggleQuickGroup(currentItem.id, 'liked');
      thumbUpBtn.classList.toggle('active', now);
      // Mutually exclusive: remove from disliked if adding to liked
      if (now) {
        const dg = groups.find(x => x.name === 'disliked');
        if (dg) { dg.videoIds = dg.videoIds.filter(id => id !== currentItem.id); saveGroups(); }
        thumbDownBtn.classList.remove('active');
      }
    });

    // Double tap on the video: like it (never un-like), with a heart where the finger was
    function likeFromDoubleTap(slide, x, y) {
      if (!currentItem) return;
      const id = currentItem.id;
      if (!inQuickGroup(id, 'liked')) {
        toggleQuickGroup(id, 'liked');
        const dg = groups.find(g => g.name === 'disliked');
        if (dg && dg.videoIds.includes(id)) { dg.videoIds = dg.videoIds.filter(v => v !== id); saveGroups(); }
        thumbUpBtn.classList.add('active');
        thumbDownBtn.classList.remove('active');
      }
      const r = slide.getBoundingClientRect();
      const heart = document.createElement('div');
      heart.className = 'sp-heart';
      heart.innerHTML = '<svg viewBox="0 0 24 24" width="96" height="96" fill="#ff2d55"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
      heart.style.left = (x - r.left) + 'px';
      heart.style.top = (y - r.top) + 'px';
      slide.appendChild(heart);
      setTimeout(() => heart.remove(), 750);
    }

    const thumbDownBtn = document.createElement('button');
    thumbDownBtn.className = 'player-ctrl-btn player-thumb-btn player-thumb-down';
    thumbDownBtn.title = 'Add to Disliked';
    thumbDownBtn.innerHTML = THUMB_DOWN_SVG;;
    thumbDownBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (!currentItem) return;
      const now = toggleQuickGroup(currentItem.id, 'disliked');
      thumbDownBtn.classList.toggle('active', now);
      // Mutually exclusive: remove from liked if adding to disliked
      if (now) {
        const lg = groups.find(x => x.name === 'liked');
        if (lg) { lg.videoIds = lg.videoIds.filter(id => id !== currentItem.id); saveGroups(); }
        thumbUpBtn.classList.remove('active');
      }
    });

    const starBtn = document.createElement('button');
    starBtn.className = 'player-ctrl-btn player-star-btn';
    starBtn.innerHTML = '★';
    starGesture(starBtn,
      () => { if (!currentItem) return; toggleStar(currentItem.id, currentItem.coverSrc); paintStarBtn(starBtn, currentItem.id, false); },
      () => {
        if (!currentItem) return;
        const now = toggleSuperStar(currentItem.id, currentItem.coverSrc);
        paintStarBtn(starBtn, currentItem.id, false);
        spToast(now ? 'Super star' : 'Normal star');
      });

    const bracesBtn = makeBracesBtn('player-ctrl-btn player-braces-btn', null, 24);

    const lvlBtn = document.createElement('button');
    lvlBtn.className = 'player-ctrl-btn player-lvl-btn';
    lvlBtn.title = 'Set ' + numName();
    lvlBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (!currentItem) return;
      showLevelPicker(lvlBtn, currentItem.id, newLvl => {
        lvlBtn.textContent = newLvl != null ? String(newLvl) : NUM_EMPTY;
        lvlBtn.classList.toggle('active', newLvl != null);
        if (starsTabActive) renderStarsView();
      });
    });

    const tagUI = buildTagControls(overlay, () => currentItem && currentItem.id);
    const groupBtn = tagUI.btn;

    const muteBtn = document.createElement('button');
    muteBtn.className = 'player-ctrl-btn player-mute-btn';
    muteBtn.innerHTML = muteIcon(true);
    muteBtn.title = 'Unmute';
    const paintMute = () => {
      muteBtn.innerHTML = muteIcon(currentMuted);
      muteBtn.title = currentMuted ? 'Unmute' : 'Mute';
    };
    paintMute();
    muteBtn.addEventListener('click', e => {
      e.stopPropagation();
      currentMuted = !currentMuted;
      spFeedMuted = currentMuted;
      videoEls.forEach(v => { v.muted = currentMuted; });
      paintMute();
    });

    rightCenter.appendChild(thumbUpBtn);
    rightCenter.appendChild(thumbDownBtn);
    rightCenter.appendChild(starBtn);
    rightCenter.appendChild(bracesBtn);
    rightCenter.appendChild(lvlBtn);
    rightCenter.appendChild(groupBtn);
    const hideBtn = document.createElement('button');
    hideBtn.className = 'player-ctrl-btn player-hide-btn';
    hideBtn.title = 'Hide this video';
    hideBtn.innerHTML = HIDE_SVG;
    hideBtn.addEventListener('click', e => {
      e.stopPropagation();
      // the video marked current, or else the slide that is actually in view
      const item = currentItem || renderList[Math.round(feed.scrollTop / Math.max(1, feed.clientHeight))];
      if (!item) return;
      hideVideo(item.id);
      skipHidden(renderList.findIndex(x => x.id === item.id));
    });
    rightCenter.appendChild(hideBtn);
    rightCenter.insertBefore(muteBtn, rightCenter.firstChild);   // mute sits at the top of the button column, above like

    // Send the video in view to the TV: first in the column, above mute (shown only while a TV app or a Cast session is there)
    const tvBtn = document.createElement('button');
    tvBtn.className = 'player-ctrl-btn player-tv-btn sp-tv-send';
    tvBtn.title = 'Show on the TV (hold to clear it)';
    tvBtn.innerHTML = CAST_SVG;
    tvBtn.style.display = castActive() ? '' : 'none';
    starGesture(tvBtn,
      () => {
        if (!currentItem) return;
        castItem(currentItem.videoPath || getVideoPath(currentItem.coverSrc), currentItem.coverSrc);
        tvBtn.classList.add('sp-sent');
        setTimeout(() => tvBtn.classList.remove('sp-sent'), 500);
      },
      () => { tvSend({ action: 'clear' }); spToast('TV cleared'); });
    rightCenter.insertBefore(tvBtn, rightCenter.firstChild);
    ctrlLayer.appendChild(rightCenter);

    // Username above the caption in one box anchored to the bottom: with no caption the username drops down
    const metaEl = document.createElement('div');
    metaEl.className = 'player-meta';
    const authorEl  = document.createElement('div');
    authorEl.className = 'player-author';
    const captionEl = document.createElement('div');
    captionEl.className = 'player-caption';
    metaEl.append(authorEl, captionEl);
    ctrlLayer.appendChild(metaEl);


    overlay.appendChild(ctrlLayer);

    // Thin seek bar along the bottom edge, right above the tab bar; drag it to scrub the playing video
    const seek = document.createElement('div');
    seek.className = 'sp-seek';
    seek.innerHTML = '<div class="sp-seek-track"><div class="sp-seek-fill"></div></div><div class="sp-seek-time"></div>';
    const seekFill = seek.querySelector('.sp-seek-fill');
    const seekTime = seek.querySelector('.sp-seek-time');
    let scrubbing = false;
    const fmtT = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    function paintSeek() {
      const v = currentVid;
      if (!v || !v.duration || !isFinite(v.duration)) { seekFill.style.width = '0%'; return; }
      seekFill.style.width = (Math.min(1, v.currentTime / v.duration) * 100) + '%';
      if (scrubbing) seekTime.textContent = `${fmtT(v.currentTime)} / ${fmtT(v.duration)}`;
    }
    function scrubTo(clientX) {
      const v = currentVid;
      if (!v || !v.duration || !isFinite(v.duration)) return;
      const r = seek.getBoundingClientRect();
      v.currentTime = Math.max(0, Math.min(1, (clientX - r.left) / (r.width || 1))) * v.duration;
      paintSeek();
    }
    seek.addEventListener('pointerdown', e => {
      e.stopPropagation();
      scrubbing = true;
      seek.classList.add('scrubbing');
      try { seek.setPointerCapture(e.pointerId); } catch (_) {}
      scrubTo(e.clientX);
    });
    seek.addEventListener('pointermove', e => { if (scrubbing) scrubTo(e.clientX); });
    const endScrub = () => { scrubbing = false; seek.classList.remove('scrubbing'); };
    seek.addEventListener('pointerup', endScrub);
    seek.addEventListener('pointercancel', endScrub);
    ctrlLayer.appendChild(seek);
    (function seekLoop() {
      if (!feed.isConnected) return;
      paintSeek();
      requestAnimationFrame(seekLoop);
    })();

    // Called by IntersectionObserver each time a new slide becomes dominant
    function updateControls(item, vid) {
      currentItem = item;
      currentVid  = vid;
      vid.muted   = currentMuted;

      thumbUpBtn.classList.toggle('active', inQuickGroup(item.id, 'liked'));
      thumbDownBtn.classList.toggle('active', inQuickGroup(item.id, 'disliked'));

      paintStarBtn(starBtn, item.id, false);

      bracesBtn.dataset.vid = item.id;
      bracesBtn._refresh();

      lvlBtn.textContent = levels[item.id] != null ? String(levels[item.id]) : NUM_EMPTY;
      lvlBtn.classList.toggle('active', levels[item.id] != null);
      tagUI.refresh();

      const info    = getVideoInfo(item.id);
      const name    = info.authorName || item.authorName || '';
      const caption = info.desc || '';
      if (name) setAuthorLink(authorEl, name); else clearAuthorLink(authorEl);
      captionEl.textContent = caption.length > 120 ? caption.slice(0, 120) + '…' : caption;
    }
    // ── End fixed controls layer ─────────────────────────────────────────────

    const videoEls = [];
    const coverEls = [];

    // Only the covers around the playing slide are loaded: 60 full-size images decoded at once can
    // exhaust a phone's memory (iOS then reloads the page, which looks like the feed refreshing).
    function coverWindow(idx) {
      coverEls.forEach((c, j) => {
        if (Math.abs(j - idx) <= 2) { if (!c.getAttribute('src')) c.src = c._src; }
        else if (c.getAttribute('src')) c.removeAttribute('src');
      });
    }

    // Start a video and cope with browsers refusing autoplay (common on phones):
    // - sound refused (e.g. after you unmuted, the next video has no tap of its own): play muted instead
    //   and show the muted state on the button
    // - even muted play refused: mark the slide so a tap on it starts the video
    // - a play() cut short by pause()/a new load is normal while scrolling, not a refusal
    function startPlayback(vid) {
      const p = vid.play();
      if (!p || !p.catch) return;
      p.catch(err => {
        if (vid !== currentVid || (err && err.name === 'AbortError')) return;
        if (!vid.muted) {
          currentMuted = true;   // the browser refused sound (no tap yet): fall back to muted
          spFeedMuted = true;
          vid.muted = true;
          paintMute();
          startPlayback(vid);
        } else {
          vid.parentElement?.classList.add('needs-tap');
        }
      });
    }

    // Time how long each video is watched (see WATCH LOG): a visit starts when a slide becomes active
    // and ends when another one does, or the feed closes or the page is hidden.
    let visit = null;
    function endVisit() {
      if (!visit) return;
      const v = visit;
      visit = null;
      const dur = v.vid.duration;
      const ms = Math.min(Date.now() - v.t0, dur && isFinite(dur) ? dur * 3000 : 120000);
      if (ms < 400) return;   // flicked past while scrolling: not a view
      watchAdd(v.id, { s: 1, m: Math.round(ms), k: (v.loops === 0 && ms < SKIP_MS) ? 1 : 0, e: v.loops });
    }
    endFeedVisit = endVisit;

    // A video that was hidden while the feed is open never plays: move on to the next slide
    function skipHidden(idx, tries = 0) {
      if (idx < 0) return;
      if (renderList.length - idx <= 10) appendMore();
      const next = feed.querySelector('.player-slide[data-idx="' + (idx + 1) + '"]');
      if (next) {
        next.scrollIntoView({ block: 'start' });
        // the feed can still be settling (restoring its position): check it really moved on, and try again if not
        if (tries < 6) setTimeout(() => { if (Math.round(feed.scrollTop / Math.max(1, feed.clientHeight)) <= idx) skipHidden(idx, tries + 1); }, 450);
        return;
      }
      if (tries < 6) setTimeout(() => skipHidden(idx, tries + 1), 250);
    }

    // Make the slide at idx the active one: controls, counter, playback
    function activate(idx) {
      const vid = videoEls[idx];
      if (!vid) return;
      if (renderList[idx] && isHidden(renderList[idx].id)) { skipHidden(idx); return; }
      // The observer can report the same slide again (drags, page pulls, layout changes): that is not a new view
      if (visit && visit.vid === vid && currentVid === vid) {
        if (vid.paused && !vid._userPaused) startPlayback(vid);
        return;
      }
      if (currentVid && currentVid !== vid) { currentVid.playbackRate = 1; }
      endVisit();
      coverWindow(idx);
      visit = { id: renderList[idx].id, vid, t0: Date.now(), loops: 0 };
      playerColumnOffsets[0] = winStart + idx;
      if (endless) { try { localStorage.setItem('sp_home_last', JSON.stringify({ id: renderList[idx].id, at: Date.now() })); } catch (_) {} }
      updateControls(renderList[idx], vid);
      vid._userPaused = false;
      vid.parentElement?.classList.remove('sp-paused');
      startPlayback(vid);
      feed.dataset.pos = winStart + idx;
      feed.dataset.total = playerVideoList.length;
      if (counter) counter.textContent = endless ? String(winStart + idx + 1) : `${winStart + idx + 1} / ${playerVideoList.length}`;
      if (renderList.length - idx <= 10) appendMore();
      // a little head start for the next video
      const next = videoEls[idx + 1];
      if (next && next.preload !== 'auto') next.preload = 'auto';
      if (vid.preload !== 'auto') vid.preload = 'auto';
    }

    // Safety net for the observer: once scrolling settles, the slide in view must be the one playing
    let settleTimer = null;
    function syncToView() {
      const h = feed.clientHeight;
      if (!h) return;
      const idx = Math.max(0, Math.min(videoEls.length - 1, Math.round(feed.scrollTop / h)));
      const vid = videoEls[idx];
      if (!vid) return;
      if (currentVid !== vid) {
        videoEls.forEach((v, j) => { if (j !== idx && !v.paused) v.pause(); });
        activate(idx);
      } else if (vid.paused && !vid._userPaused) {
        startPlayback(vid);
      }
    }

    const MID_ASPECT = 0.62;   // 9:16 is 0.5625; wider than this is centred, narrower stays at the top
    function makeSlide(item, idx) {
      const slide = document.createElement('div');
      slide.className = 'player-slide';
      slide.dataset.idx = idx;
      if (item.library) slide.classList.add('sp-mid');   // library clips are mostly wide: centred from the first frame, so nothing moves once the size is known

      // Video — preload=none so only the playing one downloads
      const video = document.createElement('video');
      video.src = item.videoPath;
      video._netSrc = item.videoPath;
      video.preload = 'none';
      video.muted = currentMuted;
      video.playsInline = true;
      video.className = 'player-video';
      // The cover image stays up until the first video frame is really on screen, so there is no black flash
      const cover = document.createElement('img');
      cover.className = 'player-cover';
      cover.alt = '';
      cover.decoding = 'async';
      cover._src = item.coverSrc;
      coverEls.push(cover);
      // Videos that nearly fill the screen are zoomed to fill it (this also covers the notch); very wide ones stay letterboxed
      const fit = (w, h) => {
        const fw = feed.clientWidth, fh = feed.clientHeight;
        if (!w || !h || !fw || !fh) return;
        const a = fw / w, b = fh / h;
        slide.classList.toggle('sp-fill', Math.max(a, b) / Math.min(a, b) <= 1.25);
        slide.classList.toggle('sp-mid', w / h > MID_ASPECT);   // anything that is not clearly vertical sits in the middle of the screen, not pinned to the top
      };
      cover.addEventListener('load', () => fit(cover.naturalWidth, cover.naturalHeight));
      video.addEventListener('loadedmetadata', () => fit(video.videoWidth, video.videoHeight));
      const dropCover = () => cover.classList.add('gone');
      video.addEventListener('playing', () => {
        if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(dropCover);
        setTimeout(dropCover, 400);
      }, { once: true });
      video.addEventListener('playing', () => { slide.classList.remove('needs-tap'); });
      // Looping is left to the browser (loop attribute): restarting from an 'ended' handler needs a fresh play()
      // that iOS can refuse or leave black after a few rounds. The loop count is read from the clock wrapping round.
      video.loop = true;
      let lastT = 0;
      video.addEventListener('timeupdate', () => {
        const t = video.currentTime, d = video.duration;
        if (d && isFinite(d) && lastT > d * 0.6 && t < lastT - d * 0.4 && visit && visit.vid === video) visit.loops++;
        lastT = t;
        if (video === currentVid) paintSeek();
      });
      video.addEventListener('ended',   () => { video.currentTime = 0; video.play().catch(() => {}); });   // only if loop were ignored
      video.addEventListener('contextmenu', e => e.preventDefault());   // a long press is the 2x gesture, not a menu

      let _stx = 0, _sty = 0, _lastTap = null, _tapTimer = null, _holdTimer = null, _held = false, _badge = null;
      // Hold a finger on the video: 2x speed until it lifts
      const endHold = () => {
        clearTimeout(_holdTimer);
        if (!_held) return;
        _held = false;
        video.playbackRate = 1;
        if (_badge) { _badge.remove(); _badge = null; }
      };
      slide.addEventListener('touchstart', e => {
        _stx = e.touches[0].clientX; _sty = e.touches[0].clientY; _held = false;
        clearTimeout(_holdTimer);
        if (e.touches.length !== 1) return;
        _holdTimer = setTimeout(() => {
          if (video.paused || video !== currentVid) return;
          _held = true;
          video.playbackRate = 2;
          _badge = document.createElement('div');
          _badge.className = 'sp-speed';
          _badge.textContent = '▶▶ 2×';
          slide.appendChild(_badge);
          try { navigator.vibrate && navigator.vibrate(8); } catch (_) {}
        }, 380);
      }, { passive: true });
      slide.addEventListener('touchmove', e => {
        const t = e.touches[0];
        if (Math.hypot(t.clientX - _stx, t.clientY - _sty) > 18) { clearTimeout(_holdTimer); endHold(); }
      }, { passive: true });
      slide.addEventListener('touchcancel', endHold, { passive: true });
      slide.addEventListener('touchend', e => {
        const wasHeld = _held;
        endHold();
        if (wasHeld) { _lastTap = null; return; }   // lifting after a hold is not a tap
        const t = e.changedTouches[0];
        const dx = t.clientX - _stx;
        const dy = t.clientY - _sty;
        // Tap only — overlay handles horizontal swipe, feed handles vertical scroll
        if (Math.abs(dx) < 15 && Math.abs(dy) < 15) {
          const now = Date.now();
          if (_lastTap && now - _lastTap.t < 300 && Math.hypot(t.clientX - _lastTap.x, t.clientY - _lastTap.y) < 60) {
            // second tap: a like, not a pause
            clearTimeout(_tapTimer); _lastTap = null;
            likeFromDoubleTap(slide, t.clientX, t.clientY);
            return;
          }
          _lastTap = { t: now, x: t.clientX, y: t.clientY };
          // single tap: pause/resume, once we know no second tap is coming
          _tapTimer = setTimeout(() => {
            _lastTap = null;
            if (video.paused) { video._userPaused = false; slide.classList.remove('sp-paused'); video.play().catch(() => {}); }
            else { video._userPaused = true; slide.classList.add('sp-paused'); video.pause(); }
          }, 260);
        }
      }, { passive: true });

      slide.appendChild(video);
      slide.appendChild(cover);
      feed.appendChild(slide);
      videoEls.push(video);
      if (io) { slide.style.height = feed.clientHeight + 'px'; io.observe(slide); }   // added after the feed is live
    }
    renderList.forEach(makeSlide);

    // ── Keeping loops alive (watches only the video in view) ──
    // Looping is left to the browser (the loop attribute). A loop only restarts without a black gap if the file's video
    // starts at time 0 like its audio (see "Video files" in CLAUDE.md). What is watched here: if the clock stops moving
    // (iOS can stall a looping video) the video is nudged back to life.
    let clock = { v: null, t: -1, at: 0 }, kicks = 0;
    function loopLog(msg) {
      try {
        const l = JSON.parse(localStorage.getItem('sp_looplog') || '[]');
        l.push(new Date().toISOString().slice(14, 23) + ' ' + msg);
        while (l.length > 8) l.shift();
        localStorage.setItem('sp_looplog', JSON.stringify(l));
      } catch (_) {}
    }
    const loopTimer = setInterval(() => {
      if (!feed.isConnected) { clearInterval(loopTimer); return; }   // this feed was replaced (the container is reused, so test the feed itself)
      const v = currentVid;
      const hidden = !v || v._userPaused || document.hidden || authorViewOpen() || overlay.style.visibility === 'hidden' || overlay.getClientRects().length === 0;
      if (hidden) { clock.at = Date.now(); return; }
      const d = v.duration, t = v.currentTime;
      if (!d || !isFinite(d)) return;
      // stall watchdog: playing (or wrongly paused/ended) with a clock that is not moving
      if (clock.v !== v || t !== clock.t) { clock = { v, t, at: Date.now() }; kicks = 0; }
      else if (Date.now() - clock.at > 2000 && !v.parentElement.classList.contains('needs-tap') && !v.seeking) {
        clock.at = Date.now();
        kicks++;
        loopLog('stall kick ' + kicks);
        if (kicks > 2) { try { v.load(); } catch (_) {} kicks = 0; }   // last resort: reload the file
        try { v.currentTime = 0; } catch (_) {}
        startPlayback(v);
      }
    }, 500);

    // More slides as the end gets near: from the list, then (Home feed) a fresh ranking of everything
    let appending = false;
    function appendMore() {
      if (appending) return;
      const g = winStart + renderList.length;
      if (g >= playerVideoList.length) {
        if (!endless) return;
        appending = true;
        orderHomeList(homeFeedPool.slice()).then(next => {
          const recent = new Set(playerVideoList.slice(-300).map(v => v.id));
          const fresh = next.filter(v => !recent.has(v.id));
          for (const v of (fresh.length ? fresh : next)) playerVideoList.push(v);   // not push(...list): a huge archive would overflow the call
          appending = false;
          appendMore();
        }).catch(() => { appending = false; });
        return;
      }
      playerVideoList.slice(g, g + 20).forEach(it => { renderList.push(it); makeSlide(it, renderList.length - 1); });
    }

    // Drop slides far behind the one in view so a long session stays light on memory
    function trimBehind() {
      const cur = videoEls.indexOf(currentVid);
      const n = cur - 25;
      const h = feed.clientHeight;
      if (n < 20 || !h) return;
      const slides = [...feed.children].slice(0, n);
      // the new scroll position is worked out before anything is removed: near the end of a list the browser clamps the
      // position by itself once the slides are gone, and subtracting afterwards would throw the feed onto an earlier video
      const keepTop = Math.max(0, feed.scrollTop - n * h);
      slides.forEach(sl => {
        if (io) io.unobserve(sl);
        const v = sl.querySelector('video');
        if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
        sl.remove();
      });
      videoEls.splice(0, n); coverEls.splice(0, n); renderList.splice(0, n);
      winStart += n; playerWinStart = winStart;
      feed.style.scrollSnapType = 'none';
      feed.scrollTop = keepTop;
      [...feed.children].forEach((sl, i) => { sl.dataset.idx = i; });
      requestAnimationFrame(() => { feed.style.scrollSnapType = ''; });
    }

    const startIdx = globalStart - winStart;

    // Size each slide to exactly fill the feed container (resolved after layout).
    // scrollIntoView and IO setup are deferred until heights are applied so that
    // the browser can resolve the correct scroll target position.
    const setSlideHeights = () => {
      const h = feed.clientHeight;
      if (h > 0) {
        feed.querySelectorAll('.player-slide').forEach(s => { s.style.height = h + 'px'; });

        // Scroll to starting position NOW that slides have real heights
        if (startIdx > 0 && feed.children[startIdx]) {
          const snap = feed.style.scrollSnapType;
          feed.style.scrollSnapType = 'none';
          feed.scrollTop = startIdx * h;   // every slide is exactly one screen tall
          requestAnimationFrame(() => { feed.style.scrollSnapType = snap; });
        }

        // IntersectionObserver: play the centered slide, pause everything else.
        // Set up AFTER scrollIntoView so slide 0 doesn't incorrectly fire first.
        io = new IntersectionObserver(entries => {
          entries.forEach(entry => {
            const idx = parseInt(entry.target.dataset.idx);
            const vid = videoEls[idx];
            if (!vid) return;
            if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
              activate(idx);
            } else {
              vid.pause();
            }
          });
        }, { threshold: 0.6 });

        feed.querySelectorAll('.player-slide').forEach(s => io.observe(s));

        // Kick off the starting video
        activate(startIdx);

        feed.addEventListener('scroll', () => {
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => { syncToView(); trimBehind(); }, 140);
        }, { passive: true });
      } else {
        requestAnimationFrame(setSlideHeights);
      }
    };
    requestAnimationFrame(setSlideHeights);
  }

  function muteIcon(muted) {
    return muted
      ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PLAYER — POP-OUT WINDOW
  // ═══════════════════════════════════════════════════════════════════════════

  // A pop-out opens as a document Picture-in-Picture window where the browser has them (Chrome): it has no address
  // row, only a slim title strip. Elsewhere it is an ordinary small window. dim = { w, h } shapes the window like the video.
  async function popoutPlayer(startList, startIdx, dim) {
    let w = 360, h = 640;
    if (dim && dim.w && dim.h) {
      const k = Math.min(Math.min(screen.availWidth * 0.8, 1400) / dim.w, Math.min(screen.availHeight * 0.85, 900) / dim.h);
      w = Math.max(320, Math.round(dim.w * k)); h = Math.max(240, Math.round(dim.h * k));
    }
    let win = null;
    if (window.documentPictureInPicture && window.documentPictureInPicture.requestWindow) {
      try { win = await window.documentPictureInPicture.requestWindow({ width: w, height: h }); } catch (_) { win = null; }
    }
    if (!win) win = window.open(
      'about:blank', '',   // empty name = new window every time
      `width=${w},height=${h},resizable=yes,menubar=no,toolbar=no,location=no,status=no`
    );
    if (!win) { alert('Pop-out was blocked. Please allow pop-ups for this file and try again.'); return; }

    const safeJson  = obj => JSON.stringify(obj).replace(/<\/script>/gi, '<\\/script>');
    const vidList   = startList != null ? startList : playerVideoList;
    const vidOffset = startIdx  != null ? startIdx  : (playerColumnOffsets[0] || 0);
    // Snapshot current in-memory state so pop-out starts with fresh data
    const initStars  = safeJson(stars);
    const initInh    = safeJson(vidList.filter(v => superState(v.id) === 'inherited').map(v => v.id));
    const initGroups = safeJson(groups);
    const initLevels = safeJson(levels);
    const initNumName = safeJson(numName());
    const initNumRange = safeJson(numRange());
    const apiOrigin  = location.origin;

    win.document.write(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>kashibox</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;overflow:hidden;background:#000;color:#ddd;font-family:system-ui,sans-serif;position:relative}
video{width:100%;height:100%;object-fit:contain;display:block}
.ctl{position:absolute;inset:0;pointer-events:none;opacity:0;transition:opacity .2s}
body:hover .ctl,.ctl.pinned{opacity:1}
.close{position:absolute;top:10px;right:10px;background:rgba(0,0,0,.5);border:none;border-radius:50%;color:#fff;width:32px;height:32px;font-size:16px;cursor:pointer;display:flex;align-items:center;justify-content:center;pointer-events:auto}
.close:hover{background:rgba(0,0,0,.85)}
.rc{position:absolute;right:10px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:10px;pointer-events:auto;align-items:center}
.b{background:rgba(0,0,0,.5);border:none;border-radius:50%;color:#ddd;width:40px;height:40px;font-size:18px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s;pointer-events:auto;flex-shrink:0}
.b:hover{background:rgba(0,0,0,.85)}
.b.on{color:gold}
.b.sup{color:#4fc3f7}
.bbr.on{color:#4fc3f7}
.blvl{font-size:12px;font-weight:700;letter-spacing:-.5px}
.bgrp svg{pointer-events:none}
.scrim{position:absolute;bottom:0;left:0;right:0;height:180px;background:linear-gradient(transparent,rgba(0,0,0,.8));pointer-events:none}
.meta{position:absolute;bottom:12px;left:12px;max-width:calc(100% - 70px);pointer-events:none}
.au{font-size:13px;font-weight:600;color:#fff;text-shadow:0 1px 4px rgba(0,0,0,.9);margin-bottom:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.au.lnk{display:inline-block;max-width:100%;vertical-align:top;pointer-events:auto;cursor:pointer}
.au.lnk:hover{text-decoration:underline}
.cap{font-size:11px;color:rgba(255,255,255,.85);text-shadow:0 1px 3px rgba(0,0,0,.8);line-height:1.4;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.mu{position:absolute;bottom:10px;right:10px;pointer-events:auto}
.ct{position:absolute;top:10px;left:50%;transform:translateX(-50%);font-size:11px;color:rgba(255,255,255,.35);pointer-events:none;white-space:nowrap}
.nav{position:absolute;bottom:14px;left:50%;transform:translateX(-50%);display:flex;gap:8px;pointer-events:auto}
.navbtn{background:rgba(0,0,0,.5);border:none;border-radius:50%;color:#ddd;width:36px;height:36px;font-size:20px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s}
.navbtn:hover{background:rgba(0,0,0,.85)}
.navbtn:disabled{opacity:.25;cursor:default}
.picker{position:fixed;z-index:9999;background:#252525;border:1px solid #555;border-radius:8px;padding:8px;box-shadow:0 4px 20px rgba(0,0,0,.8)}
.lpicker{display:flex;flex-direction:column;gap:3px}
.lpbtn{background:#1e1e1e;border:1px solid #3a3a3a;border-radius:4px;color:#bbb;font-size:13px;font-weight:600;padding:5px 20px;cursor:pointer;text-align:center;white-space:nowrap}
.lpbtn:hover{background:#2a2a2a;color:#fff}
.lpbtn.cur{background:#fe2c55;border-color:#fe2c55;color:#fff}
.gpicker{display:flex;flex-direction:column;min-width:170px;max-height:320px}
.gplst{overflow-y:auto;max-height:220px;display:flex;flex-direction:column;gap:1px;padding:4px 0}
.gpempty{padding:8px 12px;font-size:12px;color:#555}
.gprow{display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:13px;cursor:pointer;color:#ccc;white-space:nowrap;border-radius:4px}
.gprow:hover{background:#333}
.gpname{flex:1;overflow:hidden;text-overflow:ellipsis}
.gpcnt{font-size:11px;color:#666;flex-shrink:0}
.gpnew{border-top:1px solid #333;padding:6px 8px}
.gpaddbt{background:none;border:none;color:#888;font-size:12px;cursor:pointer;padding:2px 4px;width:100%;text-align:left}
.gpaddbt:hover{color:#ccc}
.gpinf{display:flex;gap:4px;align-items:center}
.gpinf input{flex:1;background:#1a1a1a;border:1px solid #444;border-radius:4px;color:#ccc;font-size:12px;padding:4px 6px;outline:none}
.gpok{background:#333;border:none;border-radius:4px;color:#aaa;cursor:pointer;font-size:13px;padding:3px 7px}
.gpok:hover{background:#444;color:#fff}
</style></head><body>
<video id="v" muted autoplay playsinline></video>
<div class="ctl" id="c">
  <div class="scrim"></div>
  <button class="close" id="x">✕</button>
  <div class="rc" id="rc"></div>
  <div class="meta"><div class="au" id="au"></div><div class="cap" id="cp"></div></div>
  <div class="ct" id="ct"></div>
  <div class="nav" id="nv">
    <button class="navbtn" id="nb" title="Previous">&#8679;</button>
    <button class="navbtn" id="pb" title="Next">&#8681;</button>
  </div>
  <button class="b mu" id="mb"></button>
</div>
<script>
const API='${apiOrigin}/api/stars';
const BR='${BRACES_SVG(20)}';
let vids=${safeJson(vidList)};
let idx=${vidOffset};
let muted=true;

// Start with a snapshot of the main window's current in-memory state
let starsData=${initStars};
let groupsData=${initGroups};
let levelsData=${initLevels};
const NUMRANGE=${initNumRange}, NUMLO=NUMRANGE[0], NUMHI=NUMRANGE[1];

function ls(){return starsData;}
function lg(){return groupsData;}
function ll(){return levelsData;}

let _bc=null;
try{_bc=new BroadcastChannel('kashibox_popout');}catch(_){}

// Saving: the server refuses a save made from an out-of-date copy. This window keeps the copy it last saw (base) and, on a
// conflict, merges its own changes into the server's latest instead of overwriting it.
let rev=${JSON.stringify(serverRev)};
let base=JSON.parse(JSON.stringify({stars:starsData,groups:groupsData,levels:levelsData}));
const merge3=${merge3.toString()};
let _saving=false,_again=false;
async function putServer(){
  if(_saving){_again=true;return;}
  _saving=true;
  try{
    for(let i=0;i<4;i++){
      let r;
      try{r=await fetch(API,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({stars:starsData,groups:groupsData,levels:levelsData,rev})});}catch(_){return;}
      if(r.ok){rev=(await r.json()).rev;base=JSON.parse(JSON.stringify({stars:starsData,groups:groupsData,levels:levelsData}));return;}
      if(r.status!==409&&r.status!==428)return;
      const d=await (await fetch(API,{cache:'no-store'})).json();
      const theirs={stars:d.stars||{},groups:d.groups||[],levels:d.levels||{}};
      const m=merge3(base,{stars:starsData,groups:groupsData,levels:levelsData},theirs);
      starsData=m.stars;groupsData=m.groups;levelsData=m.levels;rev=d.rev;base=JSON.parse(JSON.stringify(theirs));
    }
  }finally{_saving=false;if(_again){_again=false;putServer();}}
}
function syncAll(s,g,l){
  // Tell the main window what changed (it merges this window's changes with its own), and save to the server ourselves
  if(_bc) _bc.postMessage({s,g,l,base});
  putServer();
}
function openAuthor(name){
  if(_bc) _bc.postMessage({openAuthor:name});
  try{ if(window.opener&&!window.opener.closed) window.opener.focus(); }catch(_){}
}
function ss(s){starsData=s;syncAll(s,groupsData,levelsData);}
function sg(g){groupsData=g;syncAll(starsData,g,levelsData);}
function sl(l){levelsData=l;syncAll(starsData,groupsData,l);}

function mi(m){
  return m
    ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>'
    : '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
}

function closePicker(){document.querySelectorAll('.picker').forEach(p=>p.remove());document.getElementById('c').classList.remove('pinned');}

function positionLeft(el, anchorRect){
  document.body.appendChild(el);
  const ew=el.offsetWidth||160, eh=el.offsetHeight||200;
  el.style.top=Math.max(4,Math.min(anchorRect.top+anchorRect.height/2-eh/2,window.innerHeight-eh-4))+'px';
  el.style.left=Math.max(4,anchorRect.left-ew-8)+'px';
}

function showLvlPicker(btn,id){
  closePicker();
  document.getElementById('c').classList.add('pinned');
  const cur=(ll()[id]??null);
  const p=document.createElement('div');
  p.className='picker lpicker';
  for(let n=NUMLO;n<=NUMHI;n++){
    const b=document.createElement('button');
    b.className='lpbtn'+(cur===n?' cur':'');
    b.textContent=n;
    b.addEventListener('click',()=>{
      const lv=ll();
      if(cur===n){delete lv[id];}else{lv[id]=n;}
      sl(lv);
      const newCur=lv[id]??null;
      btn.textContent=newCur!=null?String(newCur):'#';
      closePicker();
    });
    p.appendChild(b);
  }
  positionLeft(p,btn.getBoundingClientRect());
  setTimeout(()=>{document.addEventListener('click',function h(e){if(!p.contains(e.target)){closePicker();document.removeEventListener('click',h);}});},0);
}

function showGrpPicker(btn,id){
  closePicker();
  document.getElementById('c').classList.add('pinned');
  const p=document.createElement('div');
  p.className='picker gpicker';

  const lst=document.createElement('div'); lst.className='gplst'; p.appendChild(lst);
  const buildRows=()=>{
    lst.innerHTML='';
    const sorted=[...lg()].sort((a,b)=>b.videoIds.length-a.videoIds.length);
    if(!sorted.length){const e=document.createElement('div');e.className='gpempty';e.textContent='No groups yet';lst.appendChild(e);return;}
    sorted.forEach(g=>{
      const row=document.createElement('label'); row.className='gprow';
      const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=g.videoIds.includes(id);
      cb.addEventListener('change',()=>{
        const gs=lg(); const gi=gs.find(x=>x.id===g.id);
        if(gi){if(cb.checked){if(!gi.videoIds.includes(id))gi.videoIds.push(id);}else gi.videoIds=gi.videoIds.filter(x=>x!==id); sg(gs);}
        buildRows();
      });
      const ns=document.createElement('span'); ns.className='gpname'; ns.textContent=g.name;
      const cs=document.createElement('span'); cs.className='gpcnt'; cs.textContent=g.videoIds.length;
      row.appendChild(cb); row.appendChild(ns); row.appendChild(cs); lst.appendChild(row);
    });
  };
  buildRows();

  const nr=document.createElement('div'); nr.className='gpnew'; p.appendChild(nr);
  const ab=document.createElement('button'); ab.className='gpaddbt'; ab.textContent='＋ New group';
  const inf=document.createElement('div'); inf.className='gpinf'; inf.style.display='none';
  const fi=document.createElement('input'); fi.type='text'; fi.placeholder='Group name'; fi.maxLength=40;
  const ok=document.createElement('button'); ok.textContent='✓'; ok.className='gpok';
  const commit=()=>{
    const name=fi.value.trim();
    if(name){
      const gs=lg();
      gs.push({id:(Math.random().toString(36).slice(2)),name,videoIds:[id]});
      sg(gs); buildRows();
    }
    fi.value=''; inf.style.display='none'; ab.style.display='';
  };
  ok.addEventListener('click',commit);
  fi.addEventListener('keydown',e=>{if(e.key==='Enter')commit(); e.stopPropagation();});
  ab.addEventListener('click',e=>{e.stopPropagation();ab.style.display='none';inf.style.display='flex';fi.focus();});
  inf.appendChild(fi); inf.appendChild(ok); nr.appendChild(ab); nr.appendChild(inf);

  positionLeft(p,btn.getBoundingClientRect());
  setTimeout(()=>{document.addEventListener('click',function h(e){if(!p.contains(e.target)){closePicker();document.removeEventListener('click',h);}});},0);
}

// Keep the window shaped like the video that is playing: the width stays, the height follows the video's aspect ratio
// (a very tall or wide video is limited to what the screen allows, narrowing the other side instead)
let fitPending=false;
function fitWin(){
  const vw=v.videoWidth, vh=v.videoHeight; if(!vw||!vh) return;
  try{
    const fw=window.outerWidth-window.innerWidth, fh=window.outerHeight-window.innerHeight;
    const maxW=Math.floor(screen.availWidth*0.9)-fw, maxH=Math.floor(screen.availHeight*0.9)-fh;
    let w=window.innerWidth, h=Math.round(w*vh/vw);
    if(h>maxH){h=maxH; w=Math.round(h*vw/vh);}
    if(w>maxW){w=maxW; h=Math.round(w*vh/vw);}
    if(Math.abs(w-window.innerWidth)<=2&&Math.abs(h-window.innerHeight)<=2){fitPending=false;return;}
    window.resizeTo(w+fw,h+fh);
    // a Picture-in-Picture window only obeys a resize made right after a click or key press: try again on the next one
    setTimeout(()=>{fitPending=Math.abs(window.innerWidth-w)>2||Math.abs(window.innerHeight-h)>2;},300);
  }catch(_){}
}
function fitOnGesture(){ if(fitPending){fitPending=false;fitWin();} }
['pointerdown','keydown','touchend'].forEach(ev=>window.addEventListener(ev,fitOnGesture,true));
let fitTimer=null;
window.addEventListener('resize',()=>{clearTimeout(fitTimer);fitTimer=setTimeout(fitWin,250);});

function render(){
  closePicker();
  v.pause();
  const item=vids[idx]; if(!item)return;
  v.onloadedmetadata=fitWin;
  v.poster=item.coverSrc; v.src=item.videoPath; v.muted=muted;
  v.play().catch(()=>{});
  v.onended=()=>{v.currentTime=0;v.play().catch(()=>{});};

  const rc=document.getElementById('rc'); rc.innerHTML='';

  // ★ Star
  const sb=document.createElement('button');
  const SSVG='<svg viewBox="0 0 24 24" width="24" height="24"><path fill="#4fc3f7" d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/><path fill="#e6f7ff" d="M20 .6l.8 2L22.8 3.4l-2 .8L20 6.2l-.8-2-2-.8 2-.8z"/><path fill="#e6f7ff" d="M4.3 14.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z"/></svg>';
  const OSVG='<svg viewBox="0 0 24 24" width="24" height="24"><defs><linearGradient id="og" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff5f6d"/><stop offset=".28" stop-color="#ffc371"/><stop offset=".52" stop-color="#7bed9f"/><stop offset=".76" stop-color="#4fc3f7"/><stop offset="1" stop-color="#b388ff"/></linearGradient></defs><path fill="url(#og)" d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/><path fill="#fff6b8" d="M20 .6l.8 2L22.8 3.4l-2 .8L20 6.2l-.8-2-2-.8 2-.8z"/><path fill="#c8f7ff" d="M4.3 14.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z"/></svg>';
  const INH=new Set(${initInh});
  const paintStar=()=>{const st=ls()[item.id]; const org=Boolean(st&&st.super); const inh=!org&&INH.has(item.id); sb.className='b'+(st?' on':'')+((org||inh)?' sup':''); if(org)sb.innerHTML=OSVG; else if(inh)sb.innerHTML=SSVG; else sb.textContent='★'; sb.title=org?'Super star (hold to make it a normal star)':inh?'Super star account (hold to make this video a super star too)':'Star (hold for a super star)';};
  const addStar=s=>{s[item.id]={id:item.id,coverSrc:item.coverSrc,authorName:item.authorName||'',desc:item.desc||'',added:Date.now()};};
  paintStar();
  let starHold=null, starHeld=false;
  sb.addEventListener('pointerdown',()=>{starHeld=false;clearTimeout(starHold);starHold=setTimeout(()=>{
    starHeld=true; const s=ls(); if(!s[item.id])addStar(s);
    if(s[item.id].super)delete s[item.id].super; else s[item.id].super=true;
    ss(s); paintStar();
  },450);});
  ['pointerup','pointerleave','pointercancel'].forEach(t=>sb.addEventListener(t,()=>clearTimeout(starHold)));
  sb.addEventListener('contextmenu',e=>e.preventDefault());
  sb.addEventListener('click',()=>{
    if(starHeld){starHeld=false;return;}
    const s=ls();
    if(s[item.id])delete s[item.id]; else addStar(s);
    ss(s); paintStar();
  });
  rc.appendChild(sb);

  // braces tag (toggles the shared "braces" group)
  const bb=document.createElement('button');
  bb.className='b bbr'; bb.innerHTML=BR;
  const bracesOf=gs=>gs.find(x=>String(x.name).trim().toLowerCase()==='braces');
  const inBr=()=>{const g=bracesOf(lg());return !!(g&&g.videoIds.includes(item.id));};
  const paintBr=()=>{const on=inBr();bb.classList.toggle('on',on);bb.title=on?'Remove from braces':'Add to braces';};
  paintBr();
  bb.addEventListener('click',e=>{
    e.stopPropagation();
    const gs=lg(); let g=bracesOf(gs);
    if(!g){g={id:Math.random().toString(36).slice(2),name:'braces',videoIds:[]};gs.push(g);}
    const i=g.videoIds.indexOf(item.id);
    if(i<0)g.videoIds.push(item.id); else g.videoIds.splice(i,1);
    sg(gs); paintBr();
  });
  rc.appendChild(bb);

  const NUMNAME=${initNumName};
  const lb=document.createElement('button');
  const curL=ll()[item.id]??null;
  lb.className='b blvl'; lb.textContent=curL!=null?String(curL):'#'; lb.title='Set '+NUMNAME;
  lb.addEventListener('click',e=>{e.stopPropagation();showLvlPicker(lb,item.id);});
  rc.appendChild(lb);

  // ⊕ Group
  const gb=document.createElement('button');
  gb.className='b bgrp';
  gb.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';
  gb.title='Add to group';
  gb.addEventListener('click',e=>{e.stopPropagation();showGrpPicker(gb,item.id);});
  rc.appendChild(gb);

  const au=document.getElementById('au');
  au.textContent=item.authorName?'@'+item.authorName:'';
  au.classList.toggle('lnk',Boolean(item.authorName));
  au.title=item.authorName?'All videos by @'+item.authorName:'';
  au.onclick=item.authorName?function(e){e.stopPropagation();openAuthor(item.authorName);}:null;
  document.getElementById('cp').textContent=item.desc||'';
  document.getElementById('ct').textContent=vids.length>1?(idx+1)+' / '+vids.length:'';
  document.getElementById('mb').innerHTML=mi(muted);
  document.getElementById('nb').disabled=idx<=0;
  document.getElementById('pb').disabled=idx>=vids.length-1;
  document.getElementById('nv').style.display=vids.length>1?'flex':'none';
}

const v=document.getElementById('v');
v.addEventListener('contextmenu',e=>{e.preventDefault();v.paused?v.play().catch(()=>{}):v.pause();});
document.getElementById('x').addEventListener('click',()=>window.close());
document.getElementById('mb').addEventListener('click',()=>{
  muted=!muted; v.muted=muted; document.getElementById('mb').innerHTML=mi(muted);
});
document.getElementById('nb').addEventListener('click',()=>{if(idx>0){idx--;render();}});
document.getElementById('pb').addEventListener('click',()=>{if(idx<vids.length-1){idx++;render();}});
document.addEventListener('keydown',e=>{
  if(e.key==='ArrowDown'||e.key==='ArrowRight'){if(idx<vids.length-1){idx++;render();}}
  else if(e.key==='ArrowUp'||e.key==='ArrowLeft'){if(idx>0){idx--;render();}}
  else if(e.key==='Escape'){if(document.querySelector('.picker'))closePicker();else window.close();}
});
let sy=0;
document.addEventListener('touchstart',e=>{sy=e.touches[0].clientY;},{passive:true});
document.addEventListener('touchend',e=>{
  const dy=sy-e.changedTouches[0].clientY;
  if(Math.abs(dy)<50){v.paused?v.play().catch(()=>{}):v.pause();return;}
  if(dy>0&&idx<vids.length-1){idx++;render();}
  else if(dy<0&&idx>0){idx--;render();}
},{passive:true});
render();
<\/script></body></html>`);
    win.document.close();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NAV INJECTION
  // ═══════════════════════════════════════════════════════════════════════════

  // ═══════════════════════════════════════════════════════════════════════════
  // AUTHOR TABS — click a username to see all of that author's videos
  // ═══════════════════════════════════════════════════════════════════════════

  let authorViewEl   = null;
  let activeAuthorId = null;
  const openAuthors  = [];   // { id, name }, in nav-tab order

  function setAuthorLink(el, name) {
    el.textContent = '@' + name;
    el.classList.add('sp-author-link');
    el.title = 'All videos by @' + name;
    el.onclick = e => { e.stopPropagation(); openAuthorByName(name); };
  }

  function clearAuthorLink(el) {
    el.textContent = '';
    el.classList.remove('sp-author-link');
    el.onclick = null;
  }

  function openAuthorByName(name, after) {
    if (!_dbCache && !_dbFailed) {
      archiveDbPromise().then(() => openAuthorByName(name, after)).catch(() => openAuthorByName(name, after));
      return;
    }
    const id = authorIdForName(name) || (libUsers().has(String(name).toLowerCase()) ? 'u:' + String(name).toLowerCase() : null);
    if (id) { showAuthorTab(id, name); if (after) after(); }
  }

  function authorViewOpen() {
    return Boolean(activeAuthorId && authorViewEl && authorViewEl.style.display !== 'none');
  }

  // ── Where did focus come from? ────────────────────────────────────────────
  // Each username tab remembers the view that was showing the last time it was focused, so closing
  // it returns there (browser-style) instead of always landing on the same tab.
  const authorReturn = new Map();   // author id -> { kind, id? }

  function currentViewDescriptor() {
    if (activeAuthorId) return { kind: 'author', id: activeAuthorId };
    if (autotagTabActive) return { kind: 'autotag' };
    if (scoutTabActive) return { kind: 'scout' };
    if (logTabActive) return { kind: 'log' };
    if (settingsTabActive) return { kind: 'settings' };
    if (listTabKind) return { kind: 'list', list: listTabKind };
    if (starsTabActive) return { kind: 'stars' };
    return { kind: 'stars' };   // the app's own pages (Likes, Favorites, Following, Explain)
  }

  // Where to go when username tab `id` closes: its remembered view, skipping username tabs that are
  // gone themselves (follow where those came from); Stars if nothing usable is left.
  function resolveReturn(id) {
    let d = authorReturn.get(id);
    for (let hops = 0; d && d.kind === 'author' && hops < 10; hops++) {
      if (d.id !== id && openAuthors.some(a => a.id === d.id)) return d;
      d = authorReturn.get(d.id);
    }
    return d && d.kind !== 'author' ? d : { kind: 'stars' };
  }

  function restoreView(d) {
    if (isMobilePlayer()) return;
    switch (d && d.kind) {
      case 'author': {
        const a = openAuthors.find(x => x.id === d.id);
        if (a) { showAuthorTab(a.id, a.name, true); return; }
        break;
      }
      case 'list':    showListTab(d.list); return;
      case 'settings': showSettingsTab(); return;
      case 'autotag': showAutotagTab(); return;
      case 'scout':   showScoutTab();   return;
      case 'log':     showLogTab();     return;
    }
    showStarsTab();
  }

  function showAuthorTab(id, name, keepReturn) {
    if (!keepReturn) {
      const from = currentViewDescriptor();
      if (!(from.kind === 'author' && from.id === id)) authorReturn.set(id, from);
    }
    if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
    if (logTabActive) hideLogView();
    if (!openAuthors.some(a => a.id === id)) openAuthors.push({ id, name });
    activeAuthorId = id;
    closeVideoOverlay();
    document.body.classList.add('sp-author-open');

    const main = document.querySelector('main');
    if (isMobilePlayer()) {
      // Mobile: the view overlays whatever is underneath. A player launched from an
      // author view sits above it, so close that one; otherwise just silence the feed.
      if (playerReturnTab === '__author__') { closePlayer(); playerReturnTab = null; restoreHomeStash(); }
      if (endFeedVisit) endFeedVisit();
      document.querySelectorAll('#player-view video').forEach(v => v.pause());
      navPush('author');
    } else {
      if (settingsTabActive) hideSettingsView();
      if (listTabKind) hideListView();
      if (starsTabActive) {
        starsTabActive = false;
        if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
        document.querySelector('nav .stars-tab')?.classList.remove('active');
      }
      main?.style.setProperty('display', 'none');
    }

    if (!authorViewEl) {
      authorViewEl = document.createElement('div');
      authorViewEl.id = 'author-view';
      if (main) main.parentNode.insertBefore(authorViewEl, main);
      else document.body.appendChild(authorViewEl);
    }
    authorViewEl.style.display = 'flex';
    renderAuthorView();
    syncAuthorTabs();
    autosaveSession();
  }

  function hideAuthorView(resumePlayback = true) {
    releaseGridPreviews(authorViewEl);
    activeAuthorId = null;
    if (authorViewEl) authorViewEl.style.display = 'none';
    document.body.classList.remove('sp-author-open');
    navPopQuiet('author');
    spTrace('hide author');
    // Free the page's thumbnails (the page is rebuilt every time it opens) before the feed starts decoding video again
    if (isMobilePlayer() && authorViewEl) authorViewEl.textContent = '';
    syncAuthorTabs();
    // A video opened from this page replaced the Home feed; rebuild it for the tab underneath
    if (isMobilePlayer() && activeMobileTab === 'home' && !playerOpen) openPlayer();
    spTrace('resume feed');
    if (resumePlayback && isMobilePlayer() && playerOpen && playerViewEl && playerViewEl.style.display !== 'none') {
      playerViewEl.querySelectorAll('video')[(playerColumnOffsets[0] || 0) - playerWinStart]?.play().catch(() => {});
    }
  }

  function closeAuthorTab(id) {
    const i = openAuthors.findIndex(a => a.id === id);
    if (i >= 0) openAuthors.splice(i, 1);
    if (activeAuthorId === id) {
      const back = resolveReturn(id);
      hideAuthorView();
      // Closing the tab you were on returns to the one you came from (on a phone the view just closes)
      restoreView(back);
    }
    syncAuthorTabs();
    autosaveSession();
  }

  function renderAuthorView() {
    if (!authorViewEl || !activeAuthorId) return;
    if (!libItems) loadLibrary().then(ch => { if (ch && activeAuthorId && libUsers().size) renderAuthorView(); });
    const author = openAuthors.find(a => a.id === activeAuthorId);
    const videos = sortVideos(authorVideos(activeAuthorId), 'author');
    releaseGridPreviews(authorViewEl);
    authorViewEl.innerHTML = '';

    const grid = document.createElement('div');
    grid.id = 'author-grid';
    grid.classList.add('preview-grid');

    const header = document.createElement('div');
    header.id = 'author-view-header';
    const title = document.createElement('span');
    title.className = 'stars-main-title';
    title.textContent = '@' + author.name;
    if (superAuthorSet().has(String(activeAuthorId))) { const sp = document.createElement('span'); sp.className = 'author-super'; sp.title = 'Super star account'; sp.innerHTML = SUPER_STAR_SVG(18); title.appendChild(sp); }
    const count = document.createElement('span');
    count.className = 'stars-main-count';
    count.textContent = `${videos.length} video${videos.length !== 1 ? 's' : ''}`;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'author-view-close';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Close';
    closeBtn.addEventListener('click', () => closeAuthorTab(activeAuthorId));
    header.append(title, count, buildGridControls('author', grid, authorViewEl), closeBtn);
    authorViewEl.appendChild(header);

    if (!videos.length) {
      const empty = document.createElement('div');
      empty.className = 'author-empty';
      empty.textContent = 'No downloaded videos found for this author.';
      grid.appendChild(empty);
    }
    fillGrid(grid, videos, (v, idx) => buildAuthorCard(v, idx, videos));
    authorViewEl.appendChild(grid);
    observeGridPreviews(grid);
  }

  function buildAuthorCard(v, idx, list) {
    const card = document.createElement('div');
    card.className = 'stars-grid-card';

    const cover = document.createElement('div');
    cover.className = 'stars-grid-cover';
    attachPreview(cover, v.videoPath);
    cover.addEventListener('click', () => openVideoOverlay(idx, list));
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = v.coverSrc;
    img.onerror = () => { img.style.display = 'none'; };
    cover.appendChild(img);

    cover.appendChild(buildThumbTools(v.id, v.coverSrc, v.authorName, v.desc));
    card.appendChild(cover);
    card.appendChild(videoCardRow(v.id, ''));

    if (v.desc) {
      const d = document.createElement('div');
      d.className = 'stars-grid-desc';
      d.textContent = v.desc.length > 80 ? v.desc.slice(0, 80) + '…' : v.desc;
      card.appendChild(d);
    }
    return card;
  }

  // Keep the nav's author tabs in sync with openAuthors
  // Desktop: ask the server (which asks the profile-link address) whether an account is still there; gone ones are red
  const goneCache = new Map();   // name -> 'ok' | 'gone' | 'unknown'
  function paintGone(tab, gone) {
    tab.classList.toggle('author-gone', gone);
    if (gone) tab.title = '@' + tab.dataset.name + ' — this account is no longer available';
  }
  function checkAuthorGone(name, tab) {
    tab.dataset.name = name;
    if (isMobilePlayer() || !profileUrlFor(name)) return;
    if (goneCache.has(name)) { paintGone(tab, goneCache.get(name) === 'gone'); return; }
    fetch('/api/profile-check?name=' + encodeURIComponent(name)).then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d) return;
      goneCache.set(name, d.state);
      document.querySelectorAll('.author-tab').forEach(t => { if (t.dataset.name === name) paintGone(t, d.state === 'gone'); });
    }).catch(() => {});
  }

  function syncAuthorTabs() {
    const nav = document.querySelector('nav');
    if (!nav) return;
    nav.querySelectorAll('.author-tab').forEach(t => {
      if (!openAuthors.some(a => a.id === t.dataset.id)) t.remove();
    });
    openAuthors.forEach(a => {
      let tab = nav.querySelector(`.author-tab[data-id="${a.id}"]`);
      if (!tab) {
        tab = document.createElement('div');
        tab.className = 'author-tab pressable';
        tab.dataset.id = a.id;
        tab.title = '@' + a.name;
        const label = document.createElement('span');
        label.className = 'author-tab-label';
        label.textContent = '@' + a.name;
        const x = document.createElement('span');
        x.className = 'author-tab-close';
        x.textContent = '✕';
        x.title = 'Close tab';
        x.addEventListener('click', e => { e.stopPropagation(); closeAuthorTab(a.id); });
        tab.append(label, x);
        if (!String(a.id).startsWith('u:')) checkAuthorGone(a.name, tab);
        tab.addEventListener('click', () => { if (activeAuthorId !== a.id) showAuthorTab(a.id, a.name); });
        tab.addEventListener('dblclick', e => {
          if (e.target.closest('.author-tab-close')) return;
          const url = profileUrlFor(a.name);
          if (url) window.open(url, '_blank', 'noopener');
        });
        const last = [...nav.querySelectorAll('.author-tab')].pop()
          || nav.querySelector('.player-tab') || nav.querySelector('.stars-tab');
        last?.insertAdjacentElement('afterend', tab);
      }
      tab.classList.toggle('active', a.id === activeAuthorId);
      if (goneCache.get(a.name) === 'gone') paintGone(tab, true);
      else tab.title = '@' + a.name + (profileUrlFor(a.name) ? ' — double-click to open the profile' : '');
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TAB SESSIONS — open username tabs are autosaved and can be restored later
  // ═══════════════════════════════════════════════════════════════════════════

  let tabSessions       = [];    // { id, name, createdAt, updatedAt, tabs: [{id, name}], activeId }
  let currentSessionId  = null;  // the session open tabs are autosaved into
  let sessionsMenuEl    = null;
  let _sessionSyncTimer = null;

  function saveSessions() {
    try { localStorage.setItem('sp_sessions', JSON.stringify(tabSessions)); } catch (_) {}
    clearTimeout(_sessionSyncTimer);
    _sessionSyncTimer = setTimeout(() => {
      fetch('/api/sessions', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessions: tabSessions }),
      }).catch(() => { /* no server — localStorage is fine */ });
    }, 400);
  }

  (() => {
    try { tabSessions = JSON.parse(localStorage.getItem('sp_sessions') || '[]'); } catch (_) {}
    if (!Array.isArray(tabSessions)) tabSessions = [];
    fetch('/api/sessions').then(r => r.ok ? r.json() : null).then(d => {
      if (!d || !Array.isArray(d.sessions)) return;
      if (d.sessions.length || !tabSessions.length) {
        const cur = tabSessions.find(x => x.id === currentSessionId);
        tabSessions = d.sessions;
        if (cur && !tabSessions.some(x => x.id === cur.id)) tabSessions.unshift(cur);
        try { localStorage.setItem('sp_sessions', JSON.stringify(tabSessions)); } catch (_) {}
        if (dedupeSessions()) saveSessions();
      } else {
        saveSessions();   // first run against a server: push what is stored locally
      }
      renderSessionsMenu();
    }).catch(() => { /* no server */ });
  })();

  const sessionKey = s => (s.tabs || []).map(t => t.id).sort().join('|');

  // Collapse sessions holding exactly the same set of tabs: named ones always stay; otherwise the newest wins.
  // Returns true when something was removed.
  function dedupeSessions() {
    const groups = new Map();
    tabSessions.forEach(s => {
      const k = sessionKey(s);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    });
    const drop = new Set();
    groups.forEach(list => {
      if (list.length < 2) return;
      const named = list.filter(x => x.name);
      const keep = named.length ? new Set(named) : new Set([list.reduce((a, b) => ((b.updatedAt || b.createdAt || 0) > (a.updatedAt || a.createdAt || 0) ? b : a))]);
      list.forEach(x => { if (!keep.has(x)) drop.add(x); });
    });
    if (!drop.size) return false;
    tabSessions = tabSessions.filter(x => !drop.has(x));
    return true;
  }

  function sessionLabel(s) {
    return s.name || s.tabs.map(t => '@' + t.name).join(', ');
  }

  // Called whenever the set of open username tabs changes
  function autosaveSession() {
    if (isMobilePlayer()) return;   // on a phone a username page is a passing view, not a tab set worth saving
    if (!openAuthors.length) { currentSessionId = null; return; }  // the last non-empty state stays saved
    let s = tabSessions.find(x => x.id === currentSessionId);
    if (!s) {
      // the same set of tabs was saved before: carry on in that session instead of making a twin
      const key = openAuthors.map(a => a.id).sort().join('|');
      s = tabSessions.find(x => sessionKey(x) === key);
      if (s) currentSessionId = s.id;
    }
    if (!s) {
      s = { id: uid(), name: '', createdAt: Date.now(), tabs: [], activeId: null };
      tabSessions.unshift(s);
      currentSessionId = s.id;
    }
    s.tabs = openAuthors.map(a => ({ id: a.id, name: a.name }));
    s.activeId = activeAuthorId;
    s.updatedAt = Date.now();
    saveSessions();
    renderSessionsMenu();
  }

  function restoreSession(id) {
    const s = tabSessions.find(x => x.id === id);
    if (!s || !s.tabs.length) return;
    closeSessionsMenu();
    // The author data must be loaded before a view can be rendered
    archiveDbPromise().then(() => {
      openAuthors.length = 0;
      s.tabs.forEach(t => openAuthors.push({ id: t.id, name: t.name }));
      currentSessionId = s.id;
      const target = s.tabs.find(t => t.id === s.activeId) || s.tabs[s.tabs.length - 1];
      syncAuthorTabs();
      showAuthorTab(target.id, target.name);
    }).catch(() => {});
  }

  function startNewSession() {
    openAuthors.length = 0;
    currentSessionId = null;
    if (activeAuthorId) {
      const back = resolveReturn(activeAuthorId);
      hideAuthorView();
      restoreView(back);
    }
    syncAuthorTabs();
    closeSessionsMenu();
  }

  function renameSession(id) {
    const s = tabSessions.find(x => x.id === id);
    if (!s) return;
    const name = prompt('Session name (leave empty to use the usernames)', s.name || '');
    if (name === null) return;
    s.name = name.trim();
    saveSessions();
    renderSessionsMenu();
  }

  function deleteSession(id) {
    const s = tabSessions.find(x => x.id === id);
    if (!s || !confirm(`Delete session "${sessionLabel(s)}"?`)) return;
    tabSessions = tabSessions.filter(x => x.id !== id);
    if (currentSessionId === id) currentSessionId = null;
    saveSessions();
    renderSessionsMenu();
  }

  function renderSessionsMenu() {
    if (!sessionsMenuEl) return;
    sessionsMenuEl.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'sessions-head';
    const title = document.createElement('span');
    title.textContent = 'Tab sessions';
    const newBtn = document.createElement('button');
    newBtn.className = 'sessions-new';
    newBtn.textContent = '+ New';
    newBtn.title = 'Close all username tabs and start a new session';
    newBtn.addEventListener('click', startNewSession);
    head.append(title, newBtn);
    sessionsMenuEl.appendChild(head);

    const list = document.createElement('div');
    list.className = 'sessions-list';
    const sorted = [...tabSessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'sessions-empty';
      empty.textContent = 'No sessions yet. Open a username tab and it is saved here automatically.';
      list.appendChild(empty);
    }
    sorted.forEach(s => {
      const isCurrent = s.id === currentSessionId;
      const row = document.createElement('div');
      row.className = 'sessions-row' + (isCurrent ? ' current' : '');
      row.title = s.tabs.map(t => '@' + t.name).join('\n');
      row.addEventListener('click', () => restoreSession(s.id));

      const info = document.createElement('div');
      info.className = 'sessions-info';
      const label = document.createElement('div');
      label.className = 'sessions-label';
      label.textContent = sessionLabel(s);
      const when = new Date(s.updatedAt || s.createdAt || Date.now())
        .toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      const meta = document.createElement('div');
      meta.className = 'sessions-meta';
      meta.textContent = `${s.tabs.length} tab${s.tabs.length !== 1 ? 's' : ''} · ${when}${isCurrent ? ' · open now' : ''}`;
      info.append(label, meta);

      const mk = (text, title, fn) => {
        const b = document.createElement('button');
        b.className = 'sessions-act';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', e => { e.stopPropagation(); fn(); });
        return b;
      };
      row.append(info, mk('✎', 'Rename', () => renameSession(s.id)), mk('✕', 'Delete', () => deleteSession(s.id)));
      list.appendChild(row);
    });
    sessionsMenuEl.appendChild(list);
  }

  const sessionsOutside = e => {
    if (sessionsMenuEl && !sessionsMenuEl.contains(e.target) && !e.target.closest('.session-tab')) closeSessionsMenu();
  };
  const sessionsEscape = e => { if (e.key === 'Escape') closeSessionsMenu(); };

  function closeSessionsMenu() {
    if (!sessionsMenuEl) return;
    sessionsMenuEl.remove();
    sessionsMenuEl = null;
    document.removeEventListener('mousedown', sessionsOutside, true);
    document.removeEventListener('keydown', sessionsEscape, true);
    document.querySelector('nav .session-tab')?.classList.remove('menu-open');
  }

  function toggleSessionsMenu() {
    if (sessionsMenuEl) { closeSessionsMenu(); return; }
    const btn = document.querySelector('nav .session-tab');
    if (!btn) return;
    sessionsMenuEl = document.createElement('div');
    sessionsMenuEl.id = 'sessions-menu';
    document.body.appendChild(sessionsMenuEl);
    renderSessionsMenu();
    const r = btn.getBoundingClientRect();
    sessionsMenuEl.style.top = (r.bottom + 6) + 'px';
    sessionsMenuEl.style.right = Math.max(8, window.innerWidth - r.right - 4) + 'px';
    btn.classList.add('menu-open');
    document.addEventListener('mousedown', sessionsOutside, true);
    document.addEventListener('keydown', sessionsEscape, true);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // LIVE LOG — ttpull's log, polled through the Starplayer server (/api/ttpull/logs)
  // ═══════════════════════════════════════════════════════════════════════════

  let logTabActive  = false;
  let logViewEl     = null;
  let logBodyEl     = null;
  let logStatusEl   = null;
  let logPaused     = false;
  let logFollow     = true;
  let logFilter     = '';
  let logLastRaw    = null;     // last real line seen, used to find where new lines start
  let logTimer      = null;
  let logPollGen    = 0;
  const logEntries  = [];       // { raw, time, level, msg, marker }
  const logLevels   = { info: true, warn: true, error: true };
  const LOG_KEEP    = 2000;

  function parseLogLine(raw) {
    const m = /^\[([^\]]+)\] \[(\w+)\] ([\s\S]*)$/.exec(raw);
    if (!m) return { raw, time: '', level: 'info', msg: raw };
    const d = new Date(m[1]);
    const time = isNaN(d) ? m[1] : d.toLocaleTimeString([], { hour12: false });
    return { raw, time, level: (m[2] === 'warn' || m[2] === 'error') ? m[2] : 'info', msg: m[3] };
  }

  function logEntryVisible(e) {
    if (e.marker) return true;
    if (!logLevels[e.level]) return false;
    return !logFilter || e.msg.toLowerCase().includes(logFilter);
  }

  function logLineEl(e) {
    const row = document.createElement('div');
    if (e.marker) {
      row.className = 'log-line log-marker';
      row.textContent = e.msg;
      return row;
    }
    row.className = 'log-line lvl-' + e.level;
    const ts = document.createElement('span');
    ts.className = 'log-ts';
    ts.textContent = e.time;
    const msg = document.createElement('span');
    msg.textContent = e.msg;
    row.append(ts, msg);
    return row;
  }

  function scrollLogToEnd() { if (logBodyEl) logBodyEl.scrollTop = logBodyEl.scrollHeight; }

  function renderLogAll() {
    if (!logBodyEl) return;
    logBodyEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    logEntries.forEach(e => { if (logEntryVisible(e)) frag.appendChild(logLineEl(e)); });
    logBodyEl.appendChild(frag);
    if (logFollow) scrollLogToEnd();
  }

  // Take the lines ttpull returned and append only the ones we haven't shown yet
  function ingestLog(lines) {
    let start = 0;
    const fresh = [];
    if (logLastRaw !== null) {
      const i = lines.lastIndexOf(logLastRaw);
      if (i >= 0) start = i + 1;
      else if (lines.length) fresh.push({ marker: true, msg: '… log restarted or lines were missed …' });
    }
    lines.slice(start).forEach(raw => fresh.push(parseLogLine(raw)));
    if (!fresh.length) return;
    if (lines.length) logLastRaw = lines[lines.length - 1];

    fresh.forEach(e => logEntries.push(e));
    while (logEntries.length > LOG_KEEP) logEntries.shift();
    if (!logBodyEl) return;
    fresh.forEach(e => { if (logEntryVisible(e)) logBodyEl.appendChild(logLineEl(e)); });
    while (logBodyEl.childElementCount > LOG_KEEP) logBodyEl.firstChild.remove();
    if (logFollow) scrollLogToEnd();
  }

  function setLogStatus(kind, text) {
    if (!logStatusEl) return;
    logStatusEl.className = 'log-status ' + kind;
    logStatusEl.textContent = text;
  }

  async function pollLog() {
    const gen = logPollGen;
    try {
      const r = await fetch('/api/ttpull/logs', { cache: 'no-store' });
      const d = await r.json();
      if (gen !== logPollGen) return;
      if (d.ok) {
        ingestLog(d.lines);
        const st = d.status;
        setLogStatus('ok', st ? 'ttpull · ' + (st.running ? 'running' + (st.phase ? ': ' + st.phase : '') : 'idle') : 'ttpull · connected');
      } else {
        setLogStatus('error', d.error || 'ttpull unreachable');
      }
    } catch (_) {
      if (gen !== logPollGen) return;
      setLogStatus('error', 'Starplayer server unreachable (the live log needs the server)');
    }
    if (gen === logPollGen && logTabActive && !logPaused) logTimer = setTimeout(pollLog, 2000);
  }

  function startLogPolling() {
    stopLogPolling();
    if (!logPaused) pollLog();
  }

  function stopLogPolling() {
    logPollGen++;
    clearTimeout(logTimer);
    logTimer = null;
  }

  function buildLogView() {
    logViewEl = document.createElement('div');
    logViewEl.id = 'log-view';

    const head = document.createElement('div');
    head.id = 'log-head';
    const title = document.createElement('span');
    title.className = 'stars-main-title';
    title.textContent = 'ttpull log';
    logStatusEl = document.createElement('span');
    logStatusEl.className = 'log-status';
    logStatusEl.textContent = 'connecting…';

    const controls = document.createElement('div');
    controls.className = 'log-controls';
    const filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'log-filter';
    filter.placeholder = 'Filter';
    filter.addEventListener('input', () => { logFilter = filter.value.trim().toLowerCase(); renderLogAll(); });
    controls.appendChild(filter);

    ['info', 'warn', 'error'].forEach(level => {
      const b = document.createElement('button');
      b.className = 'log-btn log-level lvl-' + level + (logLevels[level] ? ' on' : '');
      b.textContent = level;
      b.title = 'Show or hide ' + level + ' lines';
      b.addEventListener('click', () => {
        logLevels[level] = !logLevels[level];
        b.classList.toggle('on', logLevels[level]);
        renderLogAll();
      });
      controls.appendChild(b);
    });

    const follow = document.createElement('button');
    follow.className = 'log-btn log-follow' + (logFollow ? ' on' : '');
    follow.textContent = '↓ Follow';
    follow.title = 'Keep the newest line in view';
    follow.addEventListener('click', () => {
      logFollow = !logFollow;
      follow.classList.toggle('on', logFollow);
      if (logFollow) scrollLogToEnd();
    });
    controls.appendChild(follow);

    const pause = document.createElement('button');
    pause.className = 'log-btn log-pause';
    const paintPause = () => {
      pause.textContent = logPaused ? '▶ Resume' : '⏸ Pause';
      pause.classList.toggle('on', logPaused);
    };
    paintPause();
    pause.addEventListener('click', () => {
      logPaused = !logPaused;
      paintPause();
      if (logPaused) { stopLogPolling(); setLogStatus('paused', 'paused'); }
      else startLogPolling();
    });
    controls.appendChild(pause);

    const clear = document.createElement('button');
    clear.className = 'log-btn';
    clear.textContent = 'Clear';
    clear.title = 'Clear the view (the log on the server is not affected)';
    clear.addEventListener('click', () => { logEntries.length = 0; if (logBodyEl) logBodyEl.innerHTML = ''; });
    controls.appendChild(clear);

    head.append(title, logStatusEl, controls);

    logBodyEl = document.createElement('div');
    logBodyEl.id = 'log-body';
    // Scrolling up turns Follow off; scrolling back to the bottom turns it on again
    logBodyEl.addEventListener('scroll', () => {
      const atEnd = logBodyEl.scrollHeight - logBodyEl.scrollTop - logBodyEl.clientHeight < 24;
      if (atEnd !== logFollow) {
        logFollow = atEnd;
        follow.classList.toggle('on', logFollow);
      }
    });

    logViewEl.append(head, logBodyEl);
    const main = document.querySelector('main');
    if (main) main.parentNode.insertBefore(logViewEl, main);
    else document.body.appendChild(logViewEl);
    renderLogAll();
  }

  function showLogTab() {
    if (isMobilePlayer() || logTabActive) return;
    if (settingsTabActive) hideSettingsView();
    if (listTabKind) hideListView();
    if (autotagTabActive) hideAutotagView(); if (scoutTabActive) hideScoutView();
    if (activeAuthorId) hideAuthorView();
    if (starsTabActive) {
      starsTabActive = false;
      if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
      document.querySelector('nav .stars-tab')?.classList.remove('active');
    }
    closeVideoOverlay();
    logTabActive = true;
    document.querySelector('main')?.style.setProperty('display', 'none');
    document.body.classList.add('sp-log-open');
    document.querySelector('nav .log-tab')?.classList.add('active');
    if (!logViewEl) buildLogView();
    logViewEl.style.display = 'flex';
    if (logFollow) scrollLogToEnd();
    startLogPolling();
  }

  // Hide only; the caller decides what to show next
  function hideLogView() {
    if (!logTabActive) return;
    logTabActive = false;
    stopLogPolling();
    if (logViewEl) logViewEl.style.display = 'none';
    document.body.classList.remove('sp-log-open');
    document.querySelector('nav .log-tab')?.classList.remove('active');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // AUTOTAGTT — review suggestions made by the local autotagTT batch job
  // Accept: records the decision, then adds the video to the tag's group (explicit click only).
  // Reject: records the decision only; group membership is never changed.
  // ═══════════════════════════════════════════════════════════════════════════

  let autotagTabActive = false;
  let autotagViewEl    = null;
  let atTag            = 'braces';
  let atMode           = 'pending';   // 'pending' | 'accepted' | 'rejected'
  let atViewMode       = (() => { try { return localStorage.getItem('sp_at_view') === 'grid' ? 'grid' : 'cards'; } catch (_) { return 'cards'; } })();   // phones: swipe cards or the grid
  let atMuted          = (() => { try { return localStorage.getItem('sp_at_muted') !== '0'; } catch (_) { return true; } })();
  let atSwipeCleanup   = null;        // tears down the mounted card stack (keyboard + video listeners)
  let atData           = null;        // last /api/autotag response
  let atError          = '';
  let atBusy           = new Set();
  let atEnabled        = [];          // tags ticked in the picker (may not have suggestions yet)
  let atRun            = null;        // last /api/autotag/run status
  let atRunTimer       = null;

  function atGroupName(tag) {
    const g = groups.find(x => String(x.name).trim().toLowerCase() === tag);
    return g ? g.name : tag;
  }

  async function atLoad() {
    atError = '';
    try {
      const r = await fetch('/api/autotag?tag=' + encodeURIComponent(atTag), { cache: 'no-store' });
      if (!r.ok) throw new Error(r.status);
      atData = await r.json();
    } catch (_) { atData = null; atError = 'Could not load suggestions.'; }
    try { atEnabled = (await (await fetch('/api/autotag/tags', { cache: 'no-store' })).json()).enabled || []; } catch (_) {}
    renderAutotagView();
  }

  async function atSendFeedback(id, decision, change, tag = atTag) {
    const r = await fetch('/api/autotag/feedback', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag, id, decision, change: !!change }),
    });
    if (!r.ok) throw new Error(r.status);
  }

  async function atDecide(id, decision, card) {
    if (atBusy.has(id)) return;
    atBusy.add(id);
    card.querySelectorAll('.at-btn').forEach(b => { b.disabled = true; });
    try {
      await atSendFeedback(id, decision, atMode !== 'pending');
      if (decision === 'accepted') {
        // Only now, after the explicit click and a recorded decision, touch the group
        const name = atGroupName(atTag);
        if (!inQuickGroup(id, name)) toggleQuickGroup(id, name);
      }
      atApplyLocal(id, decision);
    } catch (_) {
      card.querySelectorAll('.at-btn').forEach(b => { b.disabled = false; });
      atError = 'Could not save that decision; nothing was changed.';
      renderAutotagView();
    } finally { atBusy.delete(id); }
  }

  // Move one video between the pending / not sure / accepted / rejected lists without rebuilding the grid,
  // so the scroll position and the card under the mouse stay where they are.
  function atApplyLocal(id, decision) {
    if (!atData) return;
    const names = ['pending', 'unsure', 'accepted', 'rejected'];
    const src = names.find(n => (atData[n] || []).some(x => x.id === id));
    if (!src) return;
    const item = atData[src].find(x => x.id === id);
    // New arrays on purpose: the grid is still lazily filling from the old one
    atData[src] = atData[src].filter(x => x.id !== id);
    atData[decision] = [item, ...(atData[decision] || [])];
    const grid = document.getElementById('autotag-grid');
    if (src === atMode && grid) {
      grid.querySelector('[data-id="' + id + '"]')?.remove();
      if (!grid.querySelector('.stars-grid-card') && !grid.querySelector('.grid-sentinel')) {
        const d = document.createElement('div'); d.id = 'autotag-msg';
        d.textContent = atMode === 'pending' ? 'All reviewed. Nothing pending for "' + atTag + '".' : 'Nothing here now.';
        grid.appendChild(d);
      }
    }
    const labels = { pending: 'Pending', accepted: 'Accepted', rejected: 'Rejected', unsure: 'Not sure' };
    document.querySelectorAll('#autotag-head .at-mode').forEach(b => {
      const m = names.find(n => b.textContent.startsWith(labels[n]));
      if (m) b.textContent = labels[m] + ' ' + (atData[m] || []).length;
    });
  }

  // Accepted videos that are no longer in the tag's group (for example after an out-of-date tab overwrote the group)
  function atMissingAccepted() {
    if (!atData) return [];
    const name = atGroupName(atTag);
    return (atData.accepted || []).map(x => x.id).filter(id => !inQuickGroup(id, name));
  }

  async function atRestoreAccepted(btn, msg) {
    const miss = atMissingAccepted();
    if (!miss.length) return;
    const name = atGroupName(atTag);
    const ok = window.confirm('Add the ' + miss.length.toLocaleString() + ' videos you accepted for "' + name + '" back into that group?\n\n' +
      'Close every other Starplayer tab and window first: an old one can overwrite this again.\n' +
      'Only videos you accepted are added, and nothing is removed.');
    if (!ok) return;
    btn.disabled = true; msg.textContent = 'Restoring…';
    let g = groups.find(x => String(x.name).trim().toLowerCase() === atTag);
    if (!g) { g = { id: uid(), name: atTag, videoIds: [] }; groups.push(g); }
    const have = new Set(g.videoIds);
    miss.forEach(id => { if (!have.has(id)) g.videoIds.push(id); });
    saveGroups();
    await new Promise(r => setTimeout(r, 1500));                      // the save is debounced
    try {                                                              // check that the server really has them
      const d = await (await fetch('/api/stars', { cache: 'no-store' })).json();
      const sg = (d.groups || []).find(x => String(x.name).trim().toLowerCase() === atTag);
      const got = sg ? miss.filter(id => sg.videoIds.includes(id)).length : 0;
      msg.textContent = got === miss.length
        ? 'Restored ' + got.toLocaleString() + ' videos. "' + name + '" now has ' + sg.videoIds.length.toLocaleString() + '.'
        : 'Only ' + got + ' of ' + miss.length + ' were saved. Close other Starplayer windows and try again.';
    } catch (_) { msg.textContent = 'Could not confirm the save. Reload and check.'; }
    btn.disabled = false;
    renderAutotagView();
  }

  function buildAutotagCard(item, idx, list) {
    const id = item.id;
    const coverSrc = coverSrcFor(id);
    const info = getVideoInfo(id);
    const card = document.createElement('div');
    card.className = 'stars-grid-card';
    card.dataset.id = id;

    const cover = document.createElement('div');
    cover.className = 'stars-grid-cover';
    attachPreview(cover, getVideoPath(coverSrc));
    cover.addEventListener('click', () => openVideoOverlay(list.findIndex(v => v.id === id), list));
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = coverSrc;
    img.onerror = () => { img.style.display = 'none'; };
    cover.appendChild(img);
    cover.appendChild(buildThumbTools(id, coverSrc, info.authorName, info.desc));
    const un = info.authorName || '';
    if (un) {
      const u = document.createElement('span');
      u.className = 'at-user';
      setAuthorLink(u, un);
      cover.appendChild(u);
    }
    if (item.score != null) {
      const sc = document.createElement('span');
      sc.className = 'at-score';
      sc.title = 'Model score (higher = more like the tagged examples; not a probability)';
      sc.textContent = item.score.toFixed(2);
      cover.appendChild(sc);
    }
    card.appendChild(cover);

    const row = document.createElement('div');
    row.className = 'at-actions';
    const mk = (cls, text, title, fn) => {
      const b = document.createElement('button');
      b.className = 'at-btn ' + cls; b.textContent = text; b.title = title;
      b.addEventListener('click', e => { e.stopPropagation(); fn(); });
      return b;
    };
    const accept = () => mk('accept', '✓', 'Accept: add to "' + atGroupName(atTag) + '"', () => atDecide(id, 'accepted', card));
    const reject = () => mk('reject', '✕', 'Reject: not ' + atTag, () => atDecide(id, 'rejected', card));
    if (atMode === 'pending') {
      row.append(accept(),
        mk('unsure', '?', 'Not sure: set aside, no label for training', () => atDecide(id, 'unsure', card)),
        reject());
    } else if (atMode === 'unsure') {
      row.append(accept(), reject(), mk('', '↺', 'Move back to pending', () => atDecide(id, 'pending', card)));
    } else if (atMode === 'rejected') {
      row.append(mk('', 'Restore', 'Move back to pending', () => atDecide(id, 'pending', card)));
    } else {
      const n = document.createElement('div');
      n.className = 'at-note';
      n.textContent = inQuickGroup(id, atGroupName(atTag)) ? 'in "' + atGroupName(atTag) + '"' : 'accepted (no longer in group)';
      card.appendChild(n);
    }
    if (row.childNodes.length) card.appendChild(row);
    return card;
  }

  // ── Phone review: swipeable full-screen cards (like the Home feed) ──
  // Swipe right = accept, left = reject, up = not sure. The same three buttons stay overlaid at the bottom. The current
  // card autoplays (muted until you unmute). Decisions go through atDecide, exactly like the grid buttons.
  // The button column down the right edge of a full-screen video (the "action rail"): mute, like, dislike, star, braces,
  // level, tag. getItem() returns {id, coverSrc} for the video on screen; refresh() repaints every button for it.
  function buildActionRail(host, getItem, muteEl) {
    const rail = document.createElement('div');
    rail.className = 'sp-rail';
    const mk = (cls, title, html) => {
      const b = document.createElement('button');
      b.className = 'sp-rail-btn ' + cls; b.title = title;
      if (html) b.innerHTML = html;
      return b;
    };
    const up = mk('rail-up', 'Add to Liked', THUMB_UP_SVG);
    const down = mk('rail-down', 'Add to Disliked', THUMB_DOWN_SVG);
    const star = mk('rail-star', 'Star'); star.textContent = '★';
    const lvl = mk('rail-lvl', 'Set ' + numName()); lvl.textContent = NUM_EMPTY;
    const braces = makeBracesBtn('sp-rail-btn', null, 26);
    const react = (name, other) => {
      const it = getItem(); if (!it) return;
      const now = toggleQuickGroup(it.id, name);
      if (now) {
        const og = groups.find(x => x.name === other);
        if (og && og.videoIds.includes(it.id)) { og.videoIds = og.videoIds.filter(v => v !== it.id); saveGroups(); }
      }
      refresh();
    };
    up.addEventListener('click', e => { e.stopPropagation(); react('liked', 'disliked'); });
    down.addEventListener('click', e => { e.stopPropagation(); react('disliked', 'liked'); });
    starGesture(star,
      () => { const it = getItem(); if (!it) return; toggleStar(it.id, it.coverSrc); refresh(); },
      () => { const it = getItem(); if (!it) return; const now = toggleSuperStar(it.id, it.coverSrc); refresh(); spToast(now ? 'Super star' : 'Normal star'); });
    lvl.addEventListener('click', e => {
      e.stopPropagation();
      const it = getItem(); if (!it) return;
      showLevelPicker(lvl, it.id, () => refresh());
    });
    const tagUI = buildTagControls(host, () => { const it = getItem(); return it && it.id; });
    tagUI.btn.className = 'sp-rail-btn rail-tag sp-tag-btn';
    if (muteEl) rail.appendChild(muteEl);
    rail.append(up, down, star, braces, lvl, tagUI.btn);
    function refresh() {
      const it = getItem();
      if (!it) return;
      up.classList.toggle('active', inQuickGroup(it.id, 'liked'));
      down.classList.toggle('active', inQuickGroup(it.id, 'disliked'));
      paintStarBtn(star, it.id, false);
      braces.dataset.vid = it.id;
      if (braces._refresh) braces._refresh();
      lvl.textContent = levels[it.id] != null ? String(levels[it.id]) : NUM_EMPTY;
      lvl.classList.toggle('active', levels[it.id] != null);
      tagUI.refresh();
    }
    return { rail, refresh, tagUI };
  }

  function buildSwipeStack(list) {
    const queue = list.slice();
    const root = document.createElement('div');
    root.id = 'at-swipe';
    const stack = document.createElement('div'); stack.className = 'at-sw-stack';
    const count = document.createElement('div'); count.className = 'at-sw-count';
    const muteBtn = document.createElement('button'); muteBtn.className = 'at-sw-mute'; muteBtn.title = 'Sound on/off';
    const toast = document.createElement('div'); toast.className = 'at-sw-toast';
    const btns = document.createElement('div'); btns.className = 'at-sw-btns';
    let cur = null, busy = false, undoItem = null, toastTimer = null, lastDecide = Promise.resolve();
    const railItem = () => cur ? { id: cur.dataset.id, coverSrc: coverSrcFor(cur.dataset.id) } : null;
    let railUI = null;

    const dispose = card => {
      if (!card) return;
      const v = card.querySelector('video');
      if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      card.remove();
    };
    const setMuteIcon = () => { muteBtn.innerHTML = muteIcon(atMuted); };
    setMuteIcon();
    muteBtn.addEventListener('click', e => {
      e.stopPropagation();
      atMuted = !atMuted;
      try { localStorage.setItem('sp_at_muted', atMuted ? '1' : '0'); } catch (_) {}
      const v = cur && cur.querySelector('video'); if (v) { v.muted = atMuted; v.play().catch(() => {}); }
      setMuteIcon();
    });
    const say = (text, undo) => {
      clearTimeout(toastTimer);
      toast.textContent = text;
      if (undo) { const u = document.createElement('button'); u.textContent = 'Undo'; u.addEventListener('click', undo); toast.appendChild(u); }
      toast.classList.add('on');
      toastTimer = setTimeout(() => toast.classList.remove('on'), 4500);
    };

    function makeCard(item, live) {
      const id = item.id, coverSrc = coverSrcFor(id), info = getVideoInfo(id);
      const card = document.createElement('div');
      card.className = 'at-sw-card'; card.dataset.id = id;
      const img = document.createElement('img'); img.className = 'at-sw-img'; img.src = coverSrc; img.alt = '';
      img.onerror = () => { img.style.display = 'none'; };
      card.appendChild(img);
      if (live) {
        const v = document.createElement('video');
        v.className = 'at-sw-video'; v.muted = atMuted; v.loop = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
        v.setAttribute('playsinline', ''); v.poster = coverSrc; v.src = getVideoPath(coverSrc);
        v.addEventListener('error', () => { v.style.display = 'none'; });
        card.appendChild(v);
        v.play().catch(() => {});
      }
      [['acc', 'ACCEPT'], ['rej', 'REJECT'], ['uns', 'NOT SURE']].forEach(([c, t]) => {
        const st = document.createElement('div'); st.className = 'at-sw-stamp ' + c; st.textContent = t; card.appendChild(st);
      });
      const meta = document.createElement('div'); meta.className = 'at-sw-info';
      const top = document.createElement('div');
      if (info.authorName) { const u = document.createElement('span'); u.className = 'at-sw-user'; setAuthorLink(u, info.authorName); top.appendChild(u); }
      if (item.score != null) { const sc = document.createElement('span'); sc.className = 'at-sw-score'; sc.textContent = item.score.toFixed(2); sc.title = 'Model score (higher = more like your tagged examples)'; top.appendChild(sc); }
      meta.appendChild(top);
      if (info.desc) { const cap = document.createElement('div'); cap.className = 'at-sw-cap'; cap.textContent = info.desc.length > 110 ? info.desc.slice(0, 110) + '…' : info.desc; meta.appendChild(cap); }
      card.appendChild(meta);
      return card;
    }

    function stamps(card, dx, dy, thrX, thrY) {
      const o = (x) => String(Math.max(0, Math.min(1, x)));
      card.querySelector('.acc').style.opacity = o(dx / thrX);
      card.querySelector('.rej').style.opacity = o(-dx / thrX);
      card.querySelector('.uns').style.opacity = Math.abs(dx) < thrX ? o(-dy / thrY) : '0';
    }

    function fly(decision) {
      if (busy || !cur || !queue.length) return;
      busy = true;
      const W = root.clientWidth || 360, H = root.clientHeight || 600, card = cur;
      card.style.transition = 'transform .24s ease-out, opacity .24s';
      card.style.transform = decision === 'accepted' ? `translate(${W * 1.3}px, -40px) rotate(18deg)`
        : decision === 'rejected' ? `translate(${-W * 1.3}px, -40px) rotate(-18deg)` : `translate(0, ${-H * 1.1}px)`;
      card.style.opacity = '0';
      stamps(card, decision === 'accepted' ? 1 : decision === 'rejected' ? -1 : 0, decision === 'unsure' ? -1 : 0, 1, 1);
      setTimeout(() => advance(decision), 230);
    }

    function advance(decision) {
      const item = queue.shift();
      dispose(cur); cur = null;
      undoItem = decision === 'accepted' ? null : item;
      lastDecide = atDecide(item.id, decision, root);               // same path as the grid buttons: saves, then touches the group on accept
      say(decision === 'accepted' ? 'Added to "' + atGroupName(atTag) + '"' : decision === 'rejected' ? 'Rejected' : 'Set aside (not sure)',
          decision === 'accepted' ? null : async () => {
            await lastDecide;
            if (!undoItem || busy) return;
            const it = undoItem; undoItem = null; busy = true;
            try { await atSendFeedback(it.id, 'pending', true); atApplyLocal(it.id, 'pending'); queue.unshift(it); toast.classList.remove('on'); }
            catch (_) { say('Could not undo'); }
            busy = false; mount();
          });
      busy = false;
      mount();
    }

    function attachGestures(card) {
      let sx = 0, sy = 0, st = 0, dx = 0, dy = 0, dragging = false, moved = false;
      const W = () => root.clientWidth || 360;
      card.addEventListener('pointerdown', e => {
        if (busy || e.target.closest('button, a, .at-sw-user')) return;
        dragging = true; moved = false; dx = dy = 0; sx = e.clientX; sy = e.clientY; st = Date.now();
        try { card.setPointerCapture(e.pointerId); } catch (_) {}
        card.style.transition = 'none';
      });
      card.addEventListener('pointermove', e => {
        if (!dragging) return;
        dx = e.clientX - sx; dy = e.clientY - sy;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
        card.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx / 18}deg)`;
        stamps(card, dx, dy, Math.max(90, W() * 0.28), 110);
      });
      const end = () => {
        if (!dragging) return;
        dragging = false;
        const dt = Math.max(1, Date.now() - st), vx = dx / dt, thrX = Math.max(90, W() * 0.28);
        const decision = (dx > thrX || (dx > 50 && vx > 0.6)) ? 'accepted'
          : (dx < -thrX || (dx < -50 && vx < -0.6)) ? 'rejected'
          : (dy < -110 && Math.abs(dx) < thrX) ? 'unsure' : null;
        if (decision) { fly(decision); return; }
        card.style.transition = 'transform .2s ease-out';
        card.style.transform = '';
        stamps(card, 0, 0, 1, 1);
        if (!moved && dt < 300) {                                   // a tap pauses / resumes
          const v = card.querySelector('video'); if (v) { v.paused ? v.play().catch(() => {}) : v.pause(); }
        }
      };
      card.addEventListener('pointerup', end);
      card.addEventListener('pointercancel', end);
    }

    function mount() {
      stack.textContent = '';
      cur = null;
      count.textContent = queue.length ? queue.length.toLocaleString() + ' left' : '';
      if (!queue.length) {
        const d = document.createElement('div'); d.className = 'at-sw-done';
        d.textContent = 'All reviewed for "' + groupDisplayName(atTag) + '". Nothing pending.';
        stack.appendChild(d); btns.style.display = 'none'; if (railUI) railUI.rail.style.display = 'none';
        return;
      }
      btns.style.display = ''; if (railUI) railUI.rail.style.display = '';
      if (queue[1]) stack.appendChild(makeCard(queue[1], false)).classList.add('behind');
      cur = makeCard(queue[0], true);
      stack.appendChild(cur);
      attachGestures(cur);
      if (railUI) railUI.refresh();
    }

    [['rejected', '✕', 'reject', 'Reject: not ' + atTag], ['unsure', '?', 'unsure', 'Not sure: set aside, no label'], ['accepted', '✓', 'accept', 'Accept: add to "' + atGroupName(atTag) + '"']].forEach(([d, t, c, title]) => {
      const b = document.createElement('button');
      b.className = 'at-sw-btn ' + c; b.textContent = t; b.title = title;
      b.addEventListener('click', e => { e.stopPropagation(); fly(d); });
      btns.appendChild(b);
    });
    railUI = buildActionRail(root, railItem, muteBtn);
    root.append(stack, count, railUI.rail, btns, toast);
    railUI.refresh();

    const onKey = e => {
      if (!root.isConnected || atMode !== 'pending' || e.target.closest('input, select, textarea')) return;
      if (e.key === 'ArrowRight') fly('accepted'); else if (e.key === 'ArrowLeft') fly('rejected'); else if (e.key === 'ArrowUp') fly('unsure');
      else return;
      e.preventDefault();
    };
    const onVis = () => { const v = cur && cur.querySelector('video'); if (v) { document.hidden ? v.pause() : v.play().catch(() => {}); } };
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVis);
    atSwipeCleanup = () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
      clearTimeout(toastTimer);
      railUI.tagUI.close();
      dispose(cur);
    };
    mount();
    return root;
  }

  function renderAutotagView() {
    if (!autotagViewEl) return;
    releaseGridPreviews(autotagViewEl);
    if (atSwipeCleanup) { atSwipeCleanup(); atSwipeCleanup = null; }
    const openPanels = ['at-picker', 'at-run-panel'].map(id => document.getElementById(id)).filter(Boolean);   // survive a re-render
    autotagViewEl.innerHTML = '';

    const head = document.createElement('div');
    head.id = 'autotag-head';
    const title = document.createElement('span');
    title.className = 'stars-main-title';
    title.textContent = 'autotagTT';
    const sel = document.createElement('select');
    sel.title = 'Tag';
    const tags = (atData && atData.tags && atData.tags.length) ? [...atData.tags] : [atTag];
    if (!tags.includes(atTag)) tags.push(atTag);
    tags.forEach(t => {
      const o = document.createElement('option');
      const low = atData && (atData.lowConfidenceTags || []).includes(t);
      o.value = t; o.textContent = groupDisplayName(t) + (low ? ' · low confidence' : ''); o.selected = t === atTag;
      sel.appendChild(o);
    });
    // Ticked in "Tags…" but not trained yet: listed, but nothing to review until the next run
    atEnabled.filter(t => !tags.includes(t)).forEach(t => {
      const o = document.createElement('option');
      o.value = t; o.disabled = true; o.textContent = groupDisplayName(t) + ' (waiting for next run)';
      sel.appendChild(o);
    });
    sel.addEventListener('change', () => { atTag = sel.value; atMode = 'pending'; atLoad(); });

    const modes = document.createElement('div');
    modes.className = 'at-modes';
    const counts = atData ? { pending: atData.pending.length, accepted: atData.accepted.length, rejected: atData.rejected.length, unsure: (atData.unsure || []).length } : {};
    const labels = { pending: 'Pending', accepted: 'Accepted', rejected: 'Rejected', unsure: 'Not sure' };
    ['pending', 'unsure', 'accepted', 'rejected'].forEach(m => {
      const b = document.createElement('button');
      b.className = 'at-mode' + (atMode === m ? ' on' : '');
      b.textContent = labels[m] + (counts[m] != null ? ' ' + counts[m] : '') + (m === 'accepted' && atMissingAccepted().length ? ' ⚠' : '');
      if (m === 'accepted' && atMissingAccepted().length) b.title = 'Some accepted videos are not in your group. Open this view to restore them.';
      b.addEventListener('click', () => { atMode = m; renderAutotagView(); });
      modes.appendChild(b);
    });
    const pick = document.createElement('button');
    pick.className = 'at-mode'; pick.textContent = 'Tags…'; pick.title = 'Choose which of your groups the AI tagger learns';
    pick.addEventListener('click', openTagPicker);
    const runBtn = document.createElement('button');
    runBtn.className = 'at-mode'; runBtn.textContent = 'Run…'; runBtn.title = 'Train the AI tagger now, or set it to run nightly';
    runBtn.addEventListener('click', openRunPanel);
    const chip = document.createElement('span');
    chip.id = 'at-run-chip'; chip.className = 'at-note';
    const row1 = document.createElement('div'); row1.className = 'at-row';
    const row2 = document.createElement('div'); row2.className = 'at-row';
    row1.append(title, sel, modes, pick, runBtn);
    head.append(row1, row2);
    atUpdateChip();

    const grid = document.createElement('div');
    grid.id = 'autotag-grid';
    grid.className = 'preview-grid';
    const msg = text => {
      const d = document.createElement('div'); d.id = 'autotag-msg'; d.textContent = text; grid.appendChild(d);
    };
    const list = sortVideos(atData && atData[atMode] ? atData[atMode] : [], 'autotag');  // unsure may be missing on an older server
    const cardMode = isMobilePlayer() && atMode === 'pending' && atViewMode === 'cards' && !!atData && atData.available && list.length > 0 && !atError;
    if (atError) msg(atError);
    if (!atData) { if (!atError) msg('Loading…'); }
    else if (!atData.available) msg('No suggestions yet. Run the autotagTT job first.');
    else if (!list.length) msg(atMode === 'pending' ? 'No pending suggestions for "' + atTag + '".' : 'Nothing here yet.');
    else if (!cardMode) {
      const ctx = list.map(it => {
        const cs = coverSrcFor(it.id), inf = getVideoInfo(it.id);
        return { id: it.id, coverSrc: cs, videoPath: getVideoPath(cs), authorName: inf.authorName || '', desc: inf.desc || '' };
      });
      fillGrid(grid, list, (it, i) => buildAutotagCard(it, i, ctx));
    }
    const viewBtn = document.createElement('button');
    viewBtn.className = 'at-mode'; viewBtn.textContent = atViewMode === 'cards' ? 'Grid' : 'Cards'; viewBtn.title = 'Switch between swipe cards and the grid';
    viewBtn.addEventListener('click', () => { atViewMode = atViewMode === 'cards' ? 'grid' : 'cards'; try { localStorage.setItem('sp_at_view', atViewMode); } catch (_) {} renderAutotagView(); });
    const showViewBtn = isMobilePlayer() && atMode === 'pending';
    if (cardMode) row2.append(viewBtn, chip);
    else row2.append(...(showViewBtn ? [viewBtn] : []), buildGridControls('autotag', grid, autotagViewEl), chip);
    const miss = atMissingAccepted();
    let banner = null;
    if (miss.length && atMode === 'accepted') {
      banner = document.createElement('div');
      banner.id = 'at-restore';
      const t = document.createElement('span');
      t.textContent = miss.length.toLocaleString() + ' accepted videos are not in your "' + atGroupName(atTag) + '" group.';
      const b = document.createElement('button'); b.className = 'at-mode on'; b.textContent = 'Restore to group';
      const m = document.createElement('span'); m.className = 'at-note';
      b.addEventListener('click', () => atRestoreAccepted(b, m));
      banner.append(t, b, m);
    }
    let lowBanner = null;
    if (atData && atData.lowConfidence) {
      lowBanner = document.createElement('div');
      lowBanner.id = 'at-lowconf';
      lowBanner.textContent = 'Low confidence: the AI only does a little better than chance on this tag, so treat these as guesses. Every accept and reject teaches it. No AI tags are made for it yet.';
    }
    autotagViewEl.append(head, ...(lowBanner ? [lowBanner] : []), ...(banner ? [banner] : []), cardMode ? buildSwipeStack(visibleOnly(list)) : grid, ...openPanels);
    if (!cardMode) observeGridPreviews(grid);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // FOR YOU PICKS — videos a scout on the server suggests; you open and like them yourself
  // The scout (ttpull) writes the candidates, autotagTT scores them, this page only shows them and records what you
  // decided. Nothing here likes anything. See docs/scout/README.md.
  // ═══════════════════════════════════════════════════════════════════════════
  let scoutData = null, scoutError = '', scoutBucket = 'pending', scoutShown = 60, scoutTimer = null, scoutSig = '';
  let scoutTabActive = false, scoutViewEl = null;
  let scoutViewMode = 'cards', scoutStackLive = false, scoutSwipeCleanup = null;      // phones: swipe cards or the grid
  try { if (localStorage.getItem('sp_scout_view') === 'grid') scoutViewMode = 'grid'; } catch (_) {}

  function scoutAgo(ms) {
    if (!ms) return '';
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    return m < 1 ? 'just now' : m < 90 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
  }

  // " Next session in 6 min." / " Tries again in 52 min." (nothing when it did not say, or the time has passed)
  function scoutNextText(st) {
    if (!st || !st.next || st.next <= Date.now()) return '';
    const m = Math.max(1, Math.round((st.next - Date.now()) / 60000));
    const when = m < 90 ? m + ' min' : Math.round(m / 60) + ' h';
    return (st.state === 'idle' ? ' Next session in about ' : ' Tries again in about ') + when + '.';
  }

  // One line for the status bar: { tone: ok | rest | warn | bad | off, label, text }
  function scoutStatusInfo(st) {
    const on = !!settings.scoutEnabled;
    if (!st) {
      if (!on) return { tone: 'off', label: 'Off', text: 'The scout is switched off. Turn it on in Settings.' };
      return { tone: 'rest', label: 'Waiting', text: 'The scout is on but has not reported yet. It starts at its next check.' };
    }
    const stale = st.updated && Date.now() - st.updated > 20 * 60000;
    switch (st.state) {
      case 'running':
        if (stale) return { tone: 'warn', label: 'Not responding', text: 'It said it was looking through the feed, but has not reported for ' + scoutAgo(st.updated).replace(' ago', '') + '. It may be down.' };
        return { tone: 'ok', label: 'Running', text: 'Looking through the feed now.' };
      case 'idle': return { tone: 'rest', label: 'Resting', text: (st.message || 'Between sessions.') + scoutNextText(st) };
      case 'paused': return { tone: 'warn', label: 'Paused', text: (st.message || 'Outside your hours, or today’s limit is reached.') + scoutNextText(st) };
      case 'off': return { tone: 'off', label: 'Off', text: on ? 'Switching on… it starts at its next check.' : 'The scout is switched off. Turn it on in Settings.' };
      case 'challenge': return { tone: 'bad', label: 'Stopped', text: 'The site asked it to verify. Finish the check in your own browser; it carries on by itself.' };
      case 'login': return { tone: 'bad', label: 'Needs login', text: 'The site logged the scout out. Push your session again from the ttpull extension.' };
      case 'error': return { tone: 'bad', label: 'Stopped', text: (st.message || 'Stopped by an error.') + scoutNextText(st) };
    }
    return { tone: 'rest', label: st.state || 'Unknown', text: st.message || '' };
  }

  // The same status as one sentence (Settings page)
  function scoutStatusText(st) {
    const i = scoutStatusInfo(st);
    const today = st && st.today && st.today.date ? ' Today: looked at ' + st.today.viewed + ', picked ' + st.today.collected + '.' : '';
    return i.label + ': ' + i.text + (st && st.updated ? ' (' + scoutAgo(st.updated) + ')' : '') + today;
  }

  // The status bar above the grid: a coloured dot, what the scout is doing, today's numbers, and when it last reported
  function buildScoutStatus(st) {
    const info = scoutStatusInfo(st);
    const bar = document.createElement('div');
    bar.className = 'scout-status ' + info.tone;
    const dot = document.createElement('span'); dot.className = 'scout-dot';
    const label = document.createElement('b'); label.textContent = info.label;
    const text = document.createElement('span'); text.className = 'scout-status-text'; text.textContent = info.text;
    bar.append(dot, label, text);
    const t = st && st.today && st.today.date ? st.today : null;
    if (t) {
      const cap = Number(settings.scoutDaily) || 0;
      const nums = document.createElement('span'); nums.className = 'scout-status-nums';
      nums.textContent = 'Today: looked at ' + t.viewed + (cap ? ' of ' + cap : '') + ' · picked ' + t.collected;
      bar.appendChild(nums);
    }
    if (st && st.updated) {
      const age = document.createElement('span'); age.className = 'scout-age'; age.dataset.t = st.updated; age.textContent = 'updated ' + scoutAgo(st.updated);
      bar.appendChild(age);
    }
    return bar;
  }

  // The likes list of the archive as a Set (so a pick you liked is noticed without you pressing anything)
  let _scoutLikes = null;
  function scoutInLikes(id) {
    const d = _dbCache;
    if (!d || !d.likes) return false;
    if (!_scoutLikes || _scoutLikes.src !== d) _scoutLikes = { src: d, set: new Set([...(d.likes.officialList || []), ...(d.likes.downloaded || [])].map(String)) };
    return _scoutLikes.set.has(String(id));
  }

  function scoutBuckets() {
    const out = { pending: [], liked: [], skipped: [] };
    if (!scoutData) return out;
    const dec = scoutData.decisions || {};
    for (const c of scoutData.candidates || []) {
      const d = dec[c.id] && dec[c.id].d;
      const auto = scoutInLikes(c.id);
      if (d === 'liked' || auto) out.liked.push(c);
      else if (d === 'skipped') out.skipped.push(c);
      else out.pending.push(c);      // 'opened' stays pending: it only marks the card, you still choose Liked or Skip
    }
    return out;
  }

  // The number of picks waiting, on the tab (desktop bar and phone bar)
  function scoutBadge() {
    let n = 0;
    try { n = scoutData ? scoutBuckets().pending.length : 0; } catch (_) { /* called before the data exists */ }
    document.querySelectorAll('nav .scout-tab, #sp-mobile-nav .sp-nav-btn[data-tab="scout"]').forEach(t => {
      let b = t.querySelector('.sp-badge');
      if (!n) { if (b) b.remove(); return; }
      if (!b) { b = document.createElement('span'); b.className = 'sp-badge'; t.appendChild(b); }
      b.textContent = n > 99 ? '99+' : String(n);
    });
  }

  // The page of the video on the site: the profile link from Settings + /video/<id> (needs a link that ends in {username})
  function scoutVideoUrl(c) {
    const t = String(settings.profileUrl || '').trim();
    if (!c.author || !profileUrlTemplateOk(t) || !t.endsWith('{username}')) return '';
    return profileUrlFor(c.author) + '/video/' + c.id;
  }

  async function scoutLoad() {
    try {
      const r = await fetch('/api/scout', { cache: 'no-store' });
      if (!r.ok) throw new Error('status ' + r.status);
      const d = await r.json();
      const sig = JSON.stringify([(d.candidates || []).map(c => c.id + ':' + c.score), Object.keys(d.decisions || {}).length, d.status && d.status.updated, d.available]);
      scoutError = '';
      const same = sig === scoutSig && scoutData;
      scoutSig = sig; scoutData = d;
      if (same) return;   // nothing new: leave the screen (and its scroll position) alone
    } catch (e) { scoutError = 'Could not read the picks (' + (e.message || e) + ').'; }
    scoutBadge();
    if (scoutTabActive && scoutStackLive && scoutData) {          // a card is being swiped: only refresh the bar and the counts
      const bar = scoutViewEl.querySelector('.scout-status');
      if (bar) bar.replaceWith(buildScoutStatus(scoutData.status));
      scoutCounts();
    } else if (scoutTabActive) renderScoutView();
  }

  // keep the number on the tab fresh even while the tab is closed
  setTimeout(() => { scoutLoad(); setInterval(() => { if (!document.hidden && !scoutTabActive) scoutLoad(); }, 5 * 60000); }, 2000);

  function scoutPoll() {
    clearInterval(scoutTimer);
    scoutTimer = setInterval(() => {
      if (!scoutTabActive) { clearInterval(scoutTimer); scoutTimer = null; return; }
      scoutLoad();
      const bar = document.querySelector('#scout-view .scout-status');      // keep the ages and countdown fresh between reloads
      if (bar && scoutData) bar.replaceWith(buildScoutStatus(scoutData.status));
    }, 60000);
  }

  // decision: liked | skipped | opened | pending (undo). Shown at once, then saved; a failed save brings the old state back.
  // quiet: the swipe cards are on screen, so do not rebuild the view under the finger (only the counts change)
  async function scoutDecide(id, decision, quiet) {
    if (!scoutData) return;
    const dec = scoutData.decisions || (scoutData.decisions = {});
    if (decision === 'pending') delete dec[id]; else dec[id] = { d: decision, t: Date.now() };
    if (quiet) { scoutBadge(); scoutCounts(); } else renderScoutView();
    try {
      const r = await fetch('/api/scout/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, decision }) });
      if (!r.ok) throw new Error('status ' + r.status);
    } catch (e) { spToast('Could not save that (' + (e.message || e) + ')'); scoutSig = ''; scoutLoad(); }
  }

  // Was a tag right (1) or wrong (-1)? Pressing the same answer again forgets it.
  async function scoutTagVote(id, tag, value, quiet) {
    if (!scoutData) return;
    const all = scoutData.tagFeedback || (scoutData.tagFeedback = {});
    const mine = all[id] || (all[id] = {});
    const v = mine[tag] === value ? 0 : value;
    if (v === 0) delete mine[tag]; else mine[tag] = v;
    if (!quiet) renderScoutView();
    try {
      const r = await fetch('/api/scout/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, tag, value: v }) });
      if (!r.ok) throw new Error('status ' + r.status);
    } catch (e) { spToast('Could not save that (' + (e.message || e) + ')'); scoutSig = ''; scoutLoad(); }
    return v;
  }

  // the numbers on the Pending / Liked / Skipped buttons, updated in place
  function scoutCounts() {
    if (!scoutViewEl || !scoutData) return;
    const b = scoutBuckets(), labels = { pending: 'Pending', liked: 'Liked', skipped: 'Skipped' };
    scoutViewEl.querySelectorAll('#scout-head .at-mode[data-bucket]').forEach(el => { el.textContent = labels[el.dataset.bucket] + ' ' + b[el.dataset.bucket].length.toLocaleString(); });
  }

  function buildScoutCard(c, bucket) {
    const card = document.createElement('div');
    const wasOpened = bucket === 'pending' && scoutData.decisions[c.id] && scoutData.decisions[c.id].d === 'opened';
    card.className = 'scout-card' + (wasOpened ? ' opened' : '');
    const url = scoutVideoUrl(c);
    const open = () => {
      if (!url) { spToast('Set the profile link in Settings to open videos from here'); return; }
      window.open(url, '_blank', 'noopener');
      if (bucket === 'pending' && !wasOpened) scoutDecide(c.id, 'opened');
    };
    const cov = document.createElement('div');
    cov.className = 'scout-cover';
    const img = document.createElement('img');
    img.loading = 'lazy'; img.alt = ''; img.src = 'data/.appdata/' + c.cover;
    img.addEventListener('error', () => cov.classList.add('nocover'));
    const badge = document.createElement('span');
    badge.className = 'scout-score'; badge.textContent = Math.round(c.score * 100) + '%'; badge.title = 'How well this fits the tags you taught the AI tagger';
    cov.append(img, badge);
    if (wasOpened) { const o = document.createElement('span'); o.className = 'scout-opened'; o.textContent = 'Opened'; cov.appendChild(o); }
    cov.addEventListener('click', open);
    const body = document.createElement('div');
    body.className = 'scout-body';
    const who = document.createElement('div'); who.className = 'scout-author'; who.textContent = c.author ? '@' + c.author : '(unknown)';
    const desc = document.createElement('div'); desc.className = 'scout-desc'; desc.textContent = c.desc || '';
    body.append(who);
    if (c.desc) body.appendChild(desc);
    if (c.tags && c.tags.length) {
      const tg = document.createElement('div'); tg.className = 'scout-tags';
      const votes = (scoutData.tagFeedback && scoutData.tagFeedback[c.id]) || {};
      c.tags.forEach(([name, sc]) => {
        const t = document.createElement('span');
        t.className = 'scout-tag' + (votes[name] === 1 ? ' right' : votes[name] === -1 ? ' wrong' : '');
        const lab = document.createElement('span'); lab.textContent = groupDisplayName(name) + ' ' + Math.round(sc * 100) + '%';
        t.appendChild(lab);
        [[1, '✓', 'Yes, this video fits this tag'], [-1, '✗', 'No, this tag is wrong for this video']].forEach(([val, ch, tip]) => {
          const b = document.createElement('button'); b.className = 'scout-vote' + (votes[name] === val ? ' on' : ''); b.textContent = ch; b.title = tip;
          b.addEventListener('click', e => { e.stopPropagation(); scoutTagVote(c.id, name, val); });
          t.appendChild(b);
        });
        tg.appendChild(t);
      });
      body.appendChild(tg);
    }
    const act = document.createElement('div');
    act.className = 'scout-actions';
    const btn = (text, cls, fn, title) => { const b = document.createElement('button'); b.className = 'scout-btn ' + cls; b.textContent = text; if (title) b.title = title; b.addEventListener('click', e => { e.stopPropagation(); fn(); }); act.appendChild(b); };
    if (bucket === 'pending') {
      btn('Open', 'primary', open, url ? 'Open this video on the site' : 'Set the profile link in Settings first');
      btn('I liked it', '', () => scoutDecide(c.id, 'liked'), 'Teaches the scorer that this was a good pick');
      btn('Skip', '', () => scoutDecide(c.id, 'skipped'), 'Not for me: teaches the scorer this was a bad pick');
    } else {
      const auto = bucket === 'liked' && !(scoutData.decisions[c.id] && scoutData.decisions[c.id].d === 'liked');
      if (auto) { const n = document.createElement('span'); n.className = 'at-note'; n.textContent = 'In your likes'; act.appendChild(n); }
      else btn('Undo', '', () => scoutDecide(c.id, 'pending'));
    }
    card.append(cov, body, act);
    return card;
  }

  // Phones: the pending picks as swipe cards, like the tag review. Right = I liked it, left = skip, tap or the arrow = open on the site.
  // Opening only marks the pick; it stays pending until you swipe. Nothing here likes anything on the site.
  function buildScoutStack(list) {
    const queue = list.slice();
    const root = document.createElement('div');
    root.id = 'scout-swipe';
    const stack = document.createElement('div'); stack.className = 'at-sw-stack';
    const count = document.createElement('div'); count.className = 'at-sw-count';
    const toast = document.createElement('div'); toast.className = 'at-sw-toast';
    const btns = document.createElement('div'); btns.className = 'at-sw-btns';
    let cur = null, busy = false, undoItem = null, toastTimer = null;

    const say = (text, undo) => {
      clearTimeout(toastTimer);
      toast.textContent = text;
      if (undo) { const u = document.createElement('button'); u.textContent = 'Undo'; u.addEventListener('click', undo); toast.appendChild(u); }
      toast.classList.add('on');
      toastTimer = setTimeout(() => toast.classList.remove('on'), 4500);
    };
    const wasOpened = id => { const d = scoutData.decisions[id]; return !!d && d.d === 'opened'; };

    function markOpened(card) {
      if (card.querySelector('.scout-opened')) return;
      const o = document.createElement('span'); o.className = 'scout-opened'; o.style.top = '40px'; o.textContent = 'Opened'; card.appendChild(o);
    }

    function openIt() {
      if (!cur || !queue.length) return;
      const item = queue[0], url = scoutVideoUrl(item);
      if (!url) { say('Set the profile link in Settings to open videos from here'); return; }
      window.open(url, '_blank', 'noopener');
      if (!wasOpened(item.id)) scoutDecide(item.id, 'opened', true);
      markOpened(cur);
    }

    function makeCard(item) {
      const card = document.createElement('div');
      card.className = 'at-sw-card'; card.dataset.id = item.id;
      const img = document.createElement('img'); img.className = 'at-sw-img'; img.src = 'data/.appdata/' + item.cover; img.alt = '';
      img.onerror = () => { img.style.display = 'none'; };
      card.appendChild(img);
      [['acc', 'LIKED'], ['rej', 'SKIP']].forEach(([c, t]) => {
        const st = document.createElement('div'); st.className = 'at-sw-stamp ' + c; st.textContent = t; card.appendChild(st);
      });
      const meta = document.createElement('div'); meta.className = 'at-sw-info scout-sw-info';
      const top = document.createElement('div');
      const who = document.createElement('span'); who.className = 'at-sw-user'; who.style.pointerEvents = 'none'; who.textContent = item.author ? '@' + item.author : '(unknown)'; top.appendChild(who);
      const sc = document.createElement('span'); sc.className = 'at-sw-score'; sc.textContent = Math.round(item.score * 100) + '%'; sc.title = 'How well this fits the tags you taught the AI tagger'; top.appendChild(sc);
      meta.appendChild(top);
      if (item.desc) { const cap = document.createElement('div'); cap.className = 'at-sw-cap'; cap.textContent = item.desc.length > 110 ? item.desc.slice(0, 110) + '…' : item.desc; meta.appendChild(cap); }
      if (item.tags && item.tags.length) {
        const tg = document.createElement('div'); tg.className = 'scout-tags scout-sw-tags';
        const votes = (scoutData.tagFeedback && scoutData.tagFeedback[item.id]) || {};
        item.tags.forEach(([name, sco]) => {
          const t = document.createElement('span');
          t.className = 'scout-tag' + (votes[name] === 1 ? ' right' : votes[name] === -1 ? ' wrong' : '');
          const lab = document.createElement('span'); lab.textContent = groupDisplayName(name) + ' ' + Math.round(sco * 100) + '%'; t.appendChild(lab);
          [[1, '✓', 'Yes, this video fits this tag'], [-1, '✗', 'No, this tag is wrong for this video']].forEach(([val, ch, tip]) => {
            const b = document.createElement('button'); b.className = 'scout-vote'; b.textContent = ch; b.title = tip;
            b.addEventListener('click', async e => {
              e.stopPropagation();
              const v = await scoutTagVote(item.id, name, val, true);
              t.className = 'scout-tag' + (v === 1 ? ' right' : v === -1 ? ' wrong' : '');
              t.querySelectorAll('.scout-vote').forEach((x, i) => x.classList.toggle('on', v === (i ? -1 : 1)));
            });
            t.appendChild(b);
          });
          tg.appendChild(t);
        });
        meta.appendChild(tg);
      }
      card.appendChild(meta);
      if (wasOpened(item.id)) markOpened(card);
      return card;
    }

    function stamps(card, dx, thr) {
      const o = x => String(Math.max(0, Math.min(1, x)));
      card.querySelector('.acc').style.opacity = o(dx / thr);
      card.querySelector('.rej').style.opacity = o(-dx / thr);
    }

    function fly(decision) {
      if (busy || !cur || !queue.length) return;
      busy = true;
      const W = root.clientWidth || 360, card = cur;
      card.style.transition = 'transform .24s ease-out, opacity .24s';
      card.style.transform = decision === 'liked' ? `translate(${W * 1.3}px, -40px) rotate(18deg)` : `translate(${-W * 1.3}px, -40px) rotate(-18deg)`;
      card.style.opacity = '0';
      stamps(card, decision === 'liked' ? 1 : -1, 1);
      setTimeout(() => advance(decision), 230);
    }

    function advance(decision) {
      const item = queue.shift();
      cur = null;
      undoItem = item;
      scoutDecide(item.id, decision, true);
      say(decision === 'liked' ? 'Marked as liked' : 'Skipped', () => {
        if (!undoItem || busy) return;
        const it = undoItem; undoItem = null;
        scoutDecide(it.id, 'pending', true);
        queue.unshift(it); toast.classList.remove('on'); mount();
      });
      busy = false;
      mount();
    }

    function attachGestures(card) {
      let sx = 0, sy = 0, st = 0, dx = 0, dy = 0, dragging = false, moved = false;
      const W = () => root.clientWidth || 360;
      card.addEventListener('pointerdown', e => {
        if (busy || e.target.closest('button, a')) return;
        dragging = true; moved = false; dx = dy = 0; sx = e.clientX; sy = e.clientY; st = Date.now();
        try { card.setPointerCapture(e.pointerId); } catch (_) {}
        card.style.transition = 'none';
      });
      card.addEventListener('pointermove', e => {
        if (!dragging) return;
        dx = e.clientX - sx; dy = e.clientY - sy;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
        card.style.transform = `translate(${dx}px, ${dy * 0.3}px) rotate(${dx / 18}deg)`;
        stamps(card, dx, Math.max(90, W() * 0.28));
      });
      const end = () => {
        if (!dragging) return;
        dragging = false;
        const dt = Math.max(1, Date.now() - st), vx = dx / dt, thrX = Math.max(90, W() * 0.28);
        const decision = (dx > thrX || (dx > 50 && vx > 0.6)) ? 'liked' : (dx < -thrX || (dx < -50 && vx < -0.6)) ? 'skipped' : null;
        if (decision) { fly(decision); return; }
        card.style.transition = 'transform .2s ease-out';
        card.style.transform = '';
        stamps(card, 0, 1);
        if (!moved && dt < 300) openIt();                          // a tap opens the video on the site
      };
      card.addEventListener('pointerup', end);
      card.addEventListener('pointercancel', end);
    }

    function mount() {
      stack.textContent = '';
      cur = null;
      count.textContent = queue.length ? queue.length.toLocaleString() + ' left' : '';
      if (!queue.length) {
        const d = document.createElement('div'); d.className = 'at-sw-done';
        d.textContent = 'All picks reviewed. New ones show up here as the scout finds them.';
        stack.appendChild(d); btns.style.display = 'none';
        return;
      }
      btns.style.display = '';
      if (queue[1]) stack.appendChild(makeCard(queue[1])).classList.add('behind');
      cur = makeCard(queue[0]);
      stack.appendChild(cur);
      attachGestures(cur);
    }

    [['skipped', '✕', 'reject', 'Skip: not for me'], ['open', '↗', 'open', 'Open this video on the site (it stays pending)'], ['liked', '✓', 'accept', 'I liked it']].forEach(([d, t, c, title]) => {
      const b = document.createElement('button');
      b.className = 'at-sw-btn ' + c; b.textContent = t; b.title = title;
      b.addEventListener('click', e => { e.stopPropagation(); if (d === 'open') openIt(); else fly(d); });
      btns.appendChild(b);
    });
    root.append(stack, count, btns, toast);
    mount();

    const onKey = e => {
      if (!root.isConnected || !scoutTabActive || e.target.closest('input, select, textarea')) return;
      if (e.key === 'ArrowRight') fly('liked'); else if (e.key === 'ArrowLeft') fly('skipped'); else if (e.key === 'ArrowUp') openIt();
      else return;
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    scoutSwipeCleanup = () => document.removeEventListener('keydown', onKey);
    return root;
  }

  function renderScoutView() {
    if (!scoutViewEl) return;
    const prev = scoutViewEl.querySelector('#scout-grid');
    const keepScroll = prev ? prev.scrollTop : 0;
    if (scoutSwipeCleanup) { scoutSwipeCleanup(); scoutSwipeCleanup = null; }
    scoutStackLive = false;
    scoutViewEl.innerHTML = '';
    const head = document.createElement('div');
    head.id = 'scout-head';
    const row1 = document.createElement('div'); row1.className = 'at-row';
    const title = document.createElement('span'); title.className = 'stars-main-title'; title.textContent = 'For You picks';
    const modes = document.createElement('div'); modes.className = 'at-modes';
    const b = scoutBuckets();
    const labels = { pending: 'Pending', liked: 'Liked', skipped: 'Skipped' };
    ['pending', 'liked', 'skipped'].forEach(m => {
      const el = document.createElement('button');
      el.className = 'at-mode' + (scoutBucket === m ? ' on' : '');
      el.dataset.bucket = m;
      el.textContent = labels[m] + (scoutData ? ' ' + b[m].length.toLocaleString() : '');
      el.addEventListener('click', () => { scoutBucket = m; scoutShown = 60; renderScoutView(); });
      modes.appendChild(el);
    });
    const refresh = document.createElement('button');
    refresh.className = 'at-mode'; refresh.textContent = 'Refresh'; refresh.addEventListener('click', () => { scoutSig = ''; scoutLoad(); });
    const viewBtn = document.createElement('button');
    viewBtn.className = 'at-mode'; viewBtn.textContent = scoutViewMode === 'cards' ? 'Grid' : 'Cards'; viewBtn.title = 'Switch between swipe cards and the grid';
    viewBtn.addEventListener('click', () => { scoutViewMode = scoutViewMode === 'cards' ? 'grid' : 'cards'; try { localStorage.setItem('sp_scout_view', scoutViewMode); } catch (_) {} renderScoutView(); });
    row1.append(title, modes, ...(isMobilePlayer() && scoutBucket === 'pending' ? [viewBtn] : []), refresh);
    head.appendChild(row1);

    const grid = document.createElement('div');
    grid.id = 'scout-grid';
    const msg = text => { const d = document.createElement('div'); d.className = 'scout-msg'; d.textContent = text; grid.appendChild(d); };
    const st = scoutData && scoutData.status;
    const banner = scoutData ? buildScoutStatus(st) : null;
    if (scoutError) msg(scoutError);
    else if (!scoutData) msg('Loading…');
    else if (!scoutData.available) msg(settings.scoutEnabled ? 'The scout is on but has not suggested anything yet. It starts at its next check.' : 'No picks yet. Turn on the For You scout in Settings.');
    else if (!b[scoutBucket].length) msg(scoutBucket === 'pending' ? 'Nothing waiting. New picks show up here as the scout finds them.' : 'Nothing here yet.');
    else if (isMobilePlayer() && scoutBucket === 'pending' && scoutViewMode === 'cards') {
      scoutStackLive = true;
      scoutViewEl.append(head, ...(banner ? [banner] : []), buildScoutStack(b.pending));
      return;
    } else {
      b[scoutBucket].slice(0, scoutShown).forEach(c => grid.appendChild(buildScoutCard(c, scoutBucket)));
      if (b[scoutBucket].length > scoutShown) {
        const more = document.createElement('button');
        more.className = 'at-mode'; more.style.gridColumn = '1 / -1'; more.style.justifySelf = 'center';
        more.textContent = 'Show more (' + (b[scoutBucket].length - scoutShown).toLocaleString() + ' left)';
        more.addEventListener('click', () => { scoutShown += 60; renderScoutView(); });
        grid.appendChild(more);
      }
    }
    scoutViewEl.append(head, ...(banner ? [banner] : []), grid);
    grid.scrollTop = keepScroll;
  }

  function showScoutTab() {
    if (scoutTabActive) return;
    if (settingsTabActive && !isMobilePlayer()) hideSettingsView();
    if (listTabKind && !isMobilePlayer()) hideListView();
    if (activeAuthorId) hideAuthorView();
    if (logTabActive) hideLogView();
    if (autotagTabActive) hideAutotagView();
    if (starsTabActive) {
      starsTabActive = false;
      if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
      document.querySelector('nav .stars-tab')?.classList.remove('active');
    }
    closeVideoOverlay();
    scoutTabActive = true;
    document.querySelector('main')?.style.setProperty('display', 'none');
    document.body.classList.add('sp-scout-open');
    if (isMobilePlayer()) { activeMobileTab = 'scout'; updateMobileNavActive(); }
    else document.querySelector('nav .scout-tab')?.classList.add('active');
    if (!scoutViewEl) {
      scoutViewEl = document.createElement('div');
      scoutViewEl.id = 'scout-view';
      const main = document.querySelector('main');
      if (main) main.parentNode.insertBefore(scoutViewEl, main); else document.body.appendChild(scoutViewEl);
    }
    scoutViewEl.style.display = 'flex';
    ensureArchiveDb();
    renderScoutView();
    scoutLoad();
    scoutPoll();
    if (!_dbCache) archiveDbPromise().catch(() => {}).then(() => { if (scoutTabActive) renderScoutView(); });
  }

  function hideScoutView() {
    if (!scoutTabActive) return;
    scoutTabActive = false;
    clearInterval(scoutTimer); scoutTimer = null;
    if (scoutViewEl) scoutViewEl.style.display = 'none';
    document.body.classList.remove('sp-scout-open');
    document.querySelector('nav .scout-tab')?.classList.remove('active');
  }

  function showAutotagTab() {
    if (autotagTabActive) return;
    if (settingsTabActive && !isMobilePlayer()) hideSettingsView();
    if (listTabKind && !isMobilePlayer()) hideListView();
    if (activeAuthorId) hideAuthorView();
    if (logTabActive) hideLogView();
    if (scoutTabActive) hideScoutView();
    if (starsTabActive) {
      starsTabActive = false;
      if (starsViewEl) { releaseGridPreviews(starsViewEl); starsViewEl.style.display = 'none'; }
      document.querySelector('nav .stars-tab')?.classList.remove('active');
    }
    closeVideoOverlay();
    autotagTabActive = true;
    document.querySelector('main')?.style.setProperty('display', 'none');
    document.body.classList.add('sp-autotag-open');
    if (isMobilePlayer()) { activeMobileTab = 'review'; updateMobileNavActive(); }
    else document.querySelector('nav .autotag-tab')?.classList.add('active');
    if (!autotagViewEl) {
      autotagViewEl = document.createElement('div');
      autotagViewEl.id = 'autotag-view';
      const main = document.querySelector('main');
      if (main) main.parentNode.insertBefore(autotagViewEl, main); else document.body.appendChild(autotagViewEl);
    }
    autotagViewEl.style.display = 'flex';
    atStartPolling();
    ensureArchiveDb();
    if (_dbCache) { renderAutotagView(); atLoad(); }
    else { renderAutotagView(); archiveDbPromise().catch(() => {}).then(() => { if (autotagTabActive) atLoad(); }); }
  }

  function hideAutotagView() {
    if (!autotagTabActive) return;
    if (atSwipeCleanup) { atSwipeCleanup(); atSwipeCleanup = null; }
    autotagTabActive = false;
    releaseGridPreviews(autotagViewEl);
    if (autotagViewEl) autotagViewEl.style.display = 'none';
    document.body.classList.remove('sp-autotag-open');
    document.querySelector('nav .autotag-tab')?.classList.remove('active');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // LABEL BUBBLES — human group labels or AI tags under each Stars thumbnail
  // AI tags are the model's guesses, kept apart from human groups. ✓ promotes one into the human
  // group (explicit click only); ✕ records a rejection and never touches groups.
  // ═══════════════════════════════════════════════════════════════════════════

  let labelMode   = (() => { try { return localStorage.getItem('sp_label_mode') === 'ai' ? 'ai' : 'human'; } catch (_) { return 'human'; } })();
  let aiVideos    = null;          // { videoId: [[tag, score], ...] } from /api/autotag/ai
  let aiLoading   = false;
  let activeAiTag = '__all__';     // AI view selection: a tag key, or '__all__'
  const aiDone    = new Set();     // "tag|id" decided in this session (hidden at once)

  function loadAiVideos(force) {
    if (aiLoading || (aiVideos && !force)) return;
    aiLoading = true;
    fetch('/api/autotag/ai', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(d => {
      aiVideos = (d && d.videos) || {};
    }).catch(() => { aiVideos = {}; }).finally(() => {
      aiLoading = false;
      if (starsTabActive && labelMode === 'ai') renderStarsView();
    });
  }

  function buildLabelToggle() {
    const wrap = document.createElement('div');
    wrap.className = 'grid-sort sp-label-toggle';
    wrap.setAttribute('role', 'group');
    wrap.title = 'Labels shown under each thumbnail: your groups, or the AI tagger\'s guesses';
    [['human', 'Human'], ['ai', 'AI']].forEach(([mode, text]) => {
      const b = document.createElement('button');
      b.className = 'grid-sort-btn' + (labelMode === mode ? ' on' : '');
      b.textContent = text;
      b.setAttribute('aria-pressed', labelMode === mode ? 'true' : 'false');
      b.addEventListener('click', e => {
        e.stopPropagation();
        if (labelMode === mode) return;
        labelMode = mode;
        try { localStorage.setItem('sp_label_mode', mode); } catch (_) {}
        if (mode === 'ai') loadAiVideos(true);
        renderStarsView();
      });
      wrap.appendChild(b);
    });
    return wrap;
  }

  // ── AI view of the Stars page: browse every video the AI tagger labelled ──
  function aiBrowseData() {
    const byTag = new Map();
    const items = [];
    Object.entries(aiVideos || {}).forEach(([id, list]) => {
      const tags = list.filter(([tag]) => !aiDone.has(tag + '|' + id) && !inQuickGroup(id, groupDisplayName(tag)));
      if (!tags.length) return;
      tags.forEach(([tag]) => byTag.set(tag, (byTag.get(tag) || 0) + 1));
      items.push({ id, tags });
    });
    return { byTag, items };
  }

  function aiSelectedList(data) {
    const sel = activeAiTag;
    const rows = [];
    data.items.forEach(it => {
      const hit = sel === '__all__' ? it.tags : it.tags.filter(([t]) => t === sel);
      if (!hit.length) return;
      const best = Math.max(...hit.map(t => t[1]));
      const star = stars[it.id] ? { ...stars[it.id], id: it.id }
        : { id: it.id, coverSrc: coverSrcFor(it.id), authorName: '', desc: '', lvlOnly: true };
      rows.push({ star, best });
    });
    rows.sort((a, b) => b.best - a.best);
    return sortVideos(rows.map(r => r.star), 'stars');
  }

  function aiViewAfterDecision(id, tag) {
    const grid = document.getElementById('stars-grid');
    const card = grid && [...grid.querySelectorAll('.stars-grid-card')].find(c => c.dataset.vid === id);
    if (card && (activeAiTag === tag || !card.querySelector('.sp-bubble.ai'))) card.remove();
    const data = aiBrowseData();
    document.querySelectorAll('[data-ai-count]').forEach(el => {
      const k = el.dataset.aiCount;
      el.textContent = k === '__all__' ? data.items.length : (data.byTag.get(k) || 0);
    });
    const n = aiSelectedList(data).length;
    document.querySelectorAll('#stars-view .stars-main-count').forEach(el => { el.textContent = n + ' video' + (n !== 1 ? 's' : ''); });
  }

  function renderAiStarsView(keep) {
    if (!aiVideos) loadAiVideos();
    const data = aiBrowseData();
    if (activeAiTag !== '__all__' && !data.byTag.has(activeAiTag)) activeAiTag = '__all__';
    const tagKeys = [...data.byTag.keys()].sort((a, b) => data.byTag.get(b) - data.byTag.get(a));

    const sidebar = document.createElement('div');
    sidebar.id = 'stars-sidebar';
    sidebar.appendChild(buildLabelToggle());
    const mk = (key, label, count) => {
      const item = document.createElement('div');
      item.className = 'stars-group-item' + (activeAiTag === key ? ' active' : '');
      const nm = document.createElement('span'); nm.className = 'stars-group-name'; nm.textContent = label;
      const ct = document.createElement('span'); ct.className = 'stars-group-count'; ct.textContent = count; ct.dataset.aiCount = key;
      item.append(nm, ct);
      item.addEventListener('click', () => { activeAiTag = key; renderStarsView(); });
      return item;
    };
    sidebar.appendChild(mk('__all__', 'All AI-tagged', data.items.length));
    const hr = document.createElement('hr'); hr.className = 'stars-sidebar-divider'; sidebar.appendChild(hr);
    tagKeys.forEach(t => sidebar.appendChild(mk(t, groupDisplayName(t), data.byTag.get(t))));
    const note = document.createElement('div');
    note.className = 'sp-ai-note';
    note.textContent = 'AI guesses, not your tags. ✓ on a bubble adds the video to your group; ✕ says it is wrong.';
    sidebar.appendChild(note);
    starsViewEl.appendChild(sidebar);

    const list = aiSelectedList(data);
    const label = activeAiTag === '__all__' ? 'All AI-tagged' : groupDisplayName(activeAiTag);
    const countText = list.length + ' video' + (list.length !== 1 ? 's' : '');
    const titleHtml = `<span class="stars-main-title">AI · ${label.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}</span><span class="stars-main-count">${countText}</span>`;

    const mainArea = document.createElement('div');
    mainArea.id = 'stars-main';
    const mainHeader = document.createElement('div');
    mainHeader.id = 'stars-main-header';
    mainHeader.innerHTML = titleHtml;
    mainArea.appendChild(mainHeader);

    // Phone header: title, a tag picker in place of the sidebar, then the usual controls
    const mobileHdr = document.createElement('div');
    mobileHdr.id = 'stars-mobile-header';
    const mobileTopRow = document.createElement('div');
    mobileHdr.appendChild(mobileTopRow);
    const mobileTitle = document.createElement('div');
    mobileTitle.id = 'stars-mobile-title';
    mobileTitle.innerHTML = titleHtml;
    mobileTopRow.appendChild(mobileTitle);
    const pick = document.createElement('select');
    pick.className = 'sp-ai-pick';
    [['__all__', 'All AI-tagged', data.items.length], ...tagKeys.map(t => [t, groupDisplayName(t), data.byTag.get(t)])].forEach(([k, l, c]) => {
      const o = document.createElement('option'); o.value = k; o.textContent = l + ' (' + c + ')'; o.selected = k === activeAiTag; pick.appendChild(o);
    });
    pick.addEventListener('change', () => { activeAiTag = pick.value; renderStarsView(); });
    mobileTopRow.appendChild(pick);
    mainArea.insertBefore(mobileHdr, mainHeader);

    const grid = document.createElement('div');
    grid.id = 'stars-grid';
    grid.classList.add('preview-grid');
    setStarsContext(list);
    if (!aiVideos) {
      const e = document.createElement('div'); e.id = 'stars-empty'; e.textContent = 'Loading AI tags…'; grid.appendChild(e);
    } else if (!list.length) {
      const e = document.createElement('div'); e.id = 'stars-empty';
      e.innerHTML = tagKeys.length ? 'Nothing left to review for this tag.' : 'No AI tags yet.<br>Run the AI tagger from the autotagTT page (Run…).';
      grid.appendChild(e);
    } else {
      fillGrid(grid, list, star => {
        const info = getVideoInfo(star.id);
        const card = buildStarsGridCard(star, info.authorName || star.authorName || '', info.desc || star.desc || '', null, true);
        card.dataset.vid = star.id;
        return card;
      });
    }
    mainHeader.appendChild(buildGridControls('stars', grid, starsViewEl));
    mobileTopRow.appendChild(buildGridControls('stars', grid, starsViewEl));
    mobileTopRow.appendChild(buildLabelToggle());
    mainArea.appendChild(grid);
    starsViewEl.appendChild(mainArea);
    if (keep && grid._fillTo) { grid._fillTo(keep.loaded); grid.scrollTop = keep.scroll; }
    observeGridPreviews(grid);
  }

  function groupDisplayName(tag) {
    const g = groups.find(x => String(x.name).trim().toLowerCase() === tag);
    return g ? g.name : tag;
  }

  function makeBubble(text, cls) {
    const b = document.createElement('span');
    b.className = 'sp-bubble ' + cls;
    const t = document.createElement('span');
    t.className = 'sp-bubble-name';
    t.textContent = text;
    b.appendChild(t);
    return b;
  }

  async function aiBubbleDecide(bubble, id, tag, decision) {
    if (bubble._busy) return;
    bubble._busy = true;
    bubble.classList.add('busy');
    try {
      await atSendFeedback(id, decision, false, tag);
      aiDone.add(tag + '|' + id);
      if (decision === 'accepted') {
        const name = atGroupName(tag);
        if (!inQuickGroup(id, name)) toggleQuickGroup(id, name);   // re-renders the stars view
      }
      if (bubble.isConnected) bubble.remove();
      if (labelMode === 'ai' && starsTabActive) aiViewAfterDecision(id, tag);
    } catch (_) {
      bubble._busy = false;
      bubble.classList.remove('busy');
      bubble.classList.add('err');
      bubble.title = 'Could not save; nothing was changed';
    }
  }

  function appendLabelBubbles(cover, videoId) {
    const items = [];
    if (labelMode === 'ai') {
      if (!aiVideos) { loadAiVideos(); return; }
      (aiVideos[videoId] || []).slice().sort((a, b) => b[1] - a[1]).forEach(([tag, score]) => {
        if (aiDone.has(tag + '|' + videoId) || inQuickGroup(videoId, groupDisplayName(tag))) return;
        items.push({ tag, score });
      });
    } else {
      groups.forEach(g => { if (g.videoIds.includes(videoId)) items.push({ name: g.name }); });
    }
    if (!items.length) return;
    const box = document.createElement('div');
    box.className = 'sp-bubbles';
    box.addEventListener('click', e => e.stopPropagation());
    items.slice(0, 5).forEach(it => {
      if (it.name != null) { box.appendChild(makeBubble(it.name, 'human')); return; }
      const b = makeBubble(groupDisplayName(it.tag), 'ai');
      b.title = 'AI tag "' + groupDisplayName(it.tag) + '" (score ' + it.score.toFixed(2) + '). ✓ add to your group, ✕ not this tag';
      const ok = document.createElement('button');
      ok.className = 'sp-bubble-act ok'; ok.textContent = '✓'; ok.title = 'Accept: add to "' + groupDisplayName(it.tag) + '"';
      ok.addEventListener('click', e => { e.stopPropagation(); aiBubbleDecide(b, videoId, it.tag, 'accepted'); });
      const no = document.createElement('button');
      no.className = 'sp-bubble-act no'; no.textContent = '✕'; no.title = 'Reject: not ' + groupDisplayName(it.tag);
      no.addEventListener('click', e => { e.stopPropagation(); aiBubbleDecide(b, videoId, it.tag, 'rejected'); });
      b.append(ok, no);
      box.appendChild(b);
    });
    cover.appendChild(box);
  }

  // ── Run panel: start the AI tagger and schedule it nightly. Starplayer only leaves a request; the
  // autotagTT worker container runs its own fixed job and reports back through a status file. ──
  function fmtAgo(t) {
    if (!t) return 'never';
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 90) return 'just now';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 129600) return Math.round(s / 3600) + ' h ago';
    return new Date(t * 1000).toLocaleDateString();
  }

  function atStateText(r) {
    if (!r) return '';
    if (!r.workerOnline) return 'AI tagger worker is offline';
    if (r.state === 'queued') return 'Queued, starting shortly…';
    if (r.state === 'running') return 'Running: ' + (r.phase === 'frames' ? 'reading video frames' : (r.phase || 'starting')) + (r.detail ? ' (' + r.detail + ')' : '');
    if (r.phase === 'failed') return 'Last run failed' + (r.error ? ': ' + r.error : '');
    return 'Idle. Last run ' + fmtAgo(r.lastOk);
  }

  function fmtEta(min) {
    if (min == null || !isFinite(min)) return '';
    if (min < 1) return 'under a minute';
    if (min < 90) return Math.round(min) + ' min';
    const h = Math.floor(min / 60);
    return h + ' h ' + Math.round(min - h * 60) + ' min';
  }

  // What to show for the video-frame scan, from the server's live progress (so it is the same on every device and survives reloads)
  function atFramesModel() {
    const f = atRun && atRun.frames;
    const p = f && f.progress;
    if (!p) return null;
    if (p.mode === 'trial') {
      if (!p.running || !p.sessionTarget) return null;
      const pct = Math.min(100, 100 * p.sessionDone / p.sessionTarget);
      return { kind: 'trial', pct, threshold: null, running: true,
               short: 'Frame trial ' + Math.round(pct) + '% (' + p.sessionDone.toLocaleString() + ' of ' + p.sessionTarget.toLocaleString() + ' videos)',
               long: 'Reading a sample of videos to measure whether frames help. Your tags and suggestions are not affected.' };
    }
    const wantsFull = f.config && f.config.mode === 'full';
    if ((!wantsFull && !p.running) || !p.total || p.covered >= p.total) return null;
    const pct = 100 * p.covered / p.total;
    const rate = p.running && p.rate > 0 ? p.rate : ((f.stats && f.stats.rate) || 0);
    const eta = rate > 0 ? fmtEta((p.total - p.covered) / rate / 60) : '';
    const inUse = p.covered / p.total >= p.threshold;
    return { kind: 'full', pct, threshold: p.threshold, running: p.running, covered: p.covered, total: p.total,
             short: 'Frames ' + (pct < 10 ? pct.toFixed(1) : Math.round(pct)) + '% · ' + p.covered.toLocaleString() + ' of ' + p.total.toLocaleString() +
                    (p.running ? (eta ? ' · about ' + eta + ' left' : '') : ' · paused until the next run'),
             long: p.covered.toLocaleString() + ' of ' + p.total.toLocaleString() + ' videos read. ' +
                   (p.running ? (eta ? 'About ' + eta + ' left at this speed. ' : '') : 'Waiting for the next run (Run now, or the nightly run). ') +
                   (inUse ? 'The AI is using frames.' : 'The AI starts using frames at ' + Math.round(p.threshold * 100) + '% (the yellow mark).') };
  }

  function makeProgressBar(m, big) {
    const bar = document.createElement('span');
    bar.className = 'at-bar' + (big ? ' big' : '') + (m.running ? ' run' : '');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100'); bar.setAttribute('aria-valuenow', String(Math.round(m.pct)));
    const fill = document.createElement('i'); fill.style.width = m.pct + '%';
    bar.appendChild(fill);
    if (m.threshold) { const mark = document.createElement('b'); mark.style.left = (m.threshold * 100) + '%'; mark.title = 'The AI uses frames from here'; bar.appendChild(mark); }
    return bar;
  }

  function atUpdateChip() {
    const c = document.getElementById('at-run-chip');
    if (!c) return;
    const m = atFramesModel();
    c.textContent = '';
    if (m) {
      c.appendChild(makeProgressBar(m, false));
      c.appendChild(document.createTextNode(m.short));
      c.title = m.long;
    } else {
      c.textContent = atRun && (atRun.state !== 'idle' || !atRun.workerOnline) ? atStateText(atRun) : '';
      c.title = '';
    }
  }

  // A thin strip on the autotagTT nav tab (and the phone's Review button) so the scan is visible from any page
  function atUpdateStrips() {
    const m = atFramesModel();
    const targets = [document.querySelector('nav .autotag-tab'), document.querySelector('#sp-mobile-nav .sp-nav-btn[data-tab="review"]')];
    targets.forEach(el => {
      if (!el) return;
      let i = el.querySelector(':scope > .sp-prog');
      if (!m) { if (i) i.remove(); if ('baseTitle' in el.dataset) el.title = el.dataset.baseTitle; return; }
      if (!i) { i = document.createElement('i'); i.className = 'sp-prog'; el.appendChild(i); }
      i.style.width = m.pct + '%';
      if (!('baseTitle' in el.dataset)) el.dataset.baseTitle = el.title || '';
      el.title = (el.dataset.baseTitle ? el.dataset.baseTitle + ' · ' : '') + m.short;
    });
  }

  async function atPollRun(done) {
    let was = atRun && atRun.state;
    try { atRun = await (await fetch('/api/autotag/run', { cache: 'no-store' })).json(); } catch (_) { return; }
    atUpdateChip();
    atUpdateStrips();
    const panel = document.getElementById('at-run-panel');
    if (panel && panel._render) panel._render();
    if (was && was !== 'idle' && atRun.state === 'idle') { aiVideos = null; if (autotagTabActive) await atLoad(); }   // a run just finished: refresh
    if (done) done();
  }

  // Light background check on every page, so the progress strip is right on any device without opening the review page
  function atGlobalLoop() {
    const busy = atRun && (atRun.state !== 'idle' || (atRun.frames && atRun.frames.progress && atRun.frames.progress.running));
    const delay = document.hidden ? 60000 : busy ? 5000 : 30000;
    setTimeout(async () => { if (!document.hidden) await atPollRun(); atGlobalLoop(); }, delay);
  }

  function atStartPolling() {
    clearInterval(atRunTimer);
    atPollRun();
    atRunTimer = setInterval(() => {
      if (!autotagTabActive) { clearInterval(atRunTimer); atRunTimer = null; return; }
      atPollRun();
    }, 3000);
  }

  function openRunPanel() {
    const old = document.getElementById('at-run-panel');
    if (old) { old.remove(); return; }
    const panel = document.createElement('div');
    panel.id = 'at-run-panel';
    panel.className = 'at-popup';
    const h = document.createElement('div');
    h.className = 'at-picker-head'; h.textContent = 'AI tagger';
    const status = document.createElement('div');
    status.className = 'at-run-status';
    const run = document.createElement('button');
    run.className = 'at-mode on'; run.textContent = 'Run now';
    run.addEventListener('click', async () => {
      run.disabled = true;
      try {
        const r = await fetch('/api/autotag/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!r.ok && r.status !== 409 && r.status !== 429) throw new Error(r.status);
      } catch (_) { status.textContent = 'Could not request a run.'; }
      atPollRun();
    });
    const results = document.createElement('div');
    results.className = 'at-run-results';
    const sched = document.createElement('div');
    sched.className = 'at-run-sched';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.id = 'at-sched-on';
    const lab = document.createElement('label'); lab.htmlFor = 'at-sched-on'; lab.textContent = 'Run every night at';
    const hour = document.createElement('select');
    for (let i = 0; i < 24; i++) { const o = document.createElement('option'); o.value = i; o.textContent = String(i).padStart(2, '0') + ':00'; hour.appendChild(o); }
    const msg = document.createElement('span'); msg.className = 'at-note';
    const saveSched = async () => {
      try {
        const r = await fetch('/api/autotag/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: cb.checked, hour: parseInt(hour.value, 10) }) });
        msg.textContent = r.ok ? 'Saved' : 'Could not save';
      } catch (_) { msg.textContent = 'Could not save'; }
    };
    cb.addEventListener('change', saveSched); hour.addEventListener('change', saveSched);
    sched.append(cb, lab, hour, msg);
    const notif = document.createElement('div');
    notif.className = 'at-run-sched';
    const notifText = document.createElement('span');
    const notifBtn = document.createElement('button');
    notifBtn.className = 'at-mode'; notifBtn.textContent = 'Send test';
    const notifMsg = document.createElement('span'); notifMsg.className = 'at-note';
    notifBtn.addEventListener('click', async () => {
      notifBtn.disabled = true; notifMsg.textContent = 'Sending…';
      const before = atRun && atRun.notifyTest ? atRun.notifyTest.id : null;
      try {
        const r = await fetch('/api/autotag/notify-test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!r.ok) throw new Error(r.status);
        for (let i = 0; i < 12; i++) {                         // the worker answers within a few seconds
          await new Promise(res => setTimeout(res, 1500));
          await atPollRun();
          if (atRun && atRun.notifyTest && atRun.notifyTest.id !== before) { notifMsg.textContent = atRun.notifyTest.ok ? 'Sent. Check your phone.' : 'The server rejected it.'; break; }
          if (i === 11) notifMsg.textContent = 'No answer from the worker.';
        }
      } catch (_) { notifMsg.textContent = 'Could not request a test.'; }
      notifBtn.disabled = false;
    });
    notif.append(notifText, notifBtn, notifMsg);
    // ── Video frames (looks inside the videos). Off by default; a trial measures the benefit first. ──
    const fr = document.createElement('div');
    fr.className = 'at-frames';
    const frHead = document.createElement('div');
    frHead.className = 'at-picker-head'; frHead.textContent = 'Video frames';
    const frNote = document.createElement('div');
    frNote.className = 'at-note';
    frNote.textContent = 'Reads about 5 frames from each video so tags that are not visible on the cover can work. Nothing is kept except the numbers; frames are deleted as each batch finishes.';
    const frMode = document.createElement('select');
    [['off', 'Off'], ['trial', 'Trial (a few thousand videos)'], ['full', 'Full scan (every video)']].forEach(([v, t]) => {
      const o = document.createElement('option'); o.value = v; o.textContent = t; frMode.appendChild(o);
    });
    const frBudget = document.createElement('select');
    [30, 60, 120, 240].forEach(m => { const o = document.createElement('option'); o.value = m; o.textContent = 'up to ' + m + ' min per run'; frBudget.appendChild(o); });
    const frMouthLab = document.createElement('label');
    const frMouth = document.createElement('input'); frMouth.type = 'checkbox';
    frMouthLab.append(frMouth, document.createTextNode(' Also look at the lower face (finds small details such as braces)'));
    const frBar = document.createElement('div');
    frBar.className = 'at-frbar';
    const frTextLab = document.createElement('label');
    const frText = document.createElement('input'); frText.type = 'checkbox'; frText.checked = true;
    frTextLab.append(frText, document.createTextNode(' Also use each video\'s caption as a clue (read and embedded on your server only)'));
    const frInfo = document.createElement('div');
    frInfo.className = 'at-note';
    const frTrial = document.createElement('div');
    frTrial.className = 'at-run-results';
    const frMsg = document.createElement('span'); frMsg.className = 'at-note';
    let frLoaded = false;
    const frEstimate = () => {
      const f = atRun && atRun.frames; const st = f && f.stats;
      if (!st || !st.total) return 'No frames read yet. Run the trial first to measure the speed on your server.';
      const left = Math.max(0, st.total - st.done);
      const pct = Math.round(100 * st.done / st.total);
      let t = st.done.toLocaleString() + ' of ' + st.total.toLocaleString() + ' videos done (' + pct + '%).';
      if (st.rate > 0 && left) t += ' About ' + Math.max(1, Math.round(left / st.rate / 60)).toLocaleString() + ' min of reading left at ' + (st.rate * 60).toFixed(0) + ' videos/min.';
      else if (!st.rate && left) t += ' Speed not measured yet.';
      if (!left) t += ' All videos covered; the AI uses frames wherever they improve a tag.';
      else t += ' The AI starts using frames once 95% are done.';
      return t;
    };
    const frSave = async (confirmed) => {
      const body = { mode: frMode.value, mouth: frMouth.checked, text: frText.checked, budget_min: parseInt(frBudget.value, 10) };
      if (body.mode === 'full' && !confirmed) {
        const ok = window.confirm('Full scan: reads frames from every video in the archive on your server.\n\n' + frEstimate() + '\n\nIt runs inside the normal runs (up to ' + body.budget_min + ' min each) and can be stopped by switching to Off. Start?');
        if (!ok) { frMode.value = (atRun && atRun.frames ? atRun.frames.config.mode : 'off'); return; }
      }
      try {
        const r = await fetch('/api/autotag/frames', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        frMsg.textContent = r.ok ? 'Saved. Takes effect on the next run.' : 'Could not save.';
      } catch (_) { frMsg.textContent = 'Could not save.'; }
    };
    frMode.addEventListener('change', () => frSave(false));
    frBudget.addEventListener('change', () => frSave(true));
    frMouth.addEventListener('change', () => frSave(true));
    frText.addEventListener('change', () => frSave(true));
    fr.append(frHead, frNote, frMode, frBudget, frMouthLab, frTextLab, frBar, frInfo, frTrial, frMsg);
    panel._renderFrames = () => {
      const f = atRun && atRun.frames;
      if (f && !frLoaded) { frMode.value = f.config.mode; frBudget.value = String(f.config.budget_min); frMouth.checked = f.config.mouth; frText.checked = f.config.text !== false; frLoaded = true; }
      const fm = atFramesModel();
      frBar.textContent = '';
      if (fm) frBar.appendChild(makeProgressBar(fm, true));
      frInfo.textContent = fm ? fm.long : frEstimate();
      frTrial.innerHTML = '';
      const tr = f && f.trial;
      if (tr && Object.keys(tr).length) {
        const h = document.createElement('div'); h.className = 'at-note'; h.textContent = 'Trial: accuracy (average precision) with and without frames';
        frTrial.appendChild(h);
        Object.entries(tr).forEach(([tag, m]) => {
          const row = document.createElement('div'); row.className = 'at-run-row';
          const nm = document.createElement('span'); nm.textContent = groupDisplayName(tag);
          const v = document.createElement('span'); v.className = 'at-note';
          const gain = m.ap_frames - m.ap_cover;
          v.textContent = m.ap_cover.toFixed(2) + ' → ' + m.ap_frames.toFixed(2) + (m.ap_mouth != null ? ' (+face ' + m.ap_mouth.toFixed(2) + ')' : '') + (gain > 0.05 ? '  ↑ helps' : gain < -0.02 ? '  no help' : '  similar');
          row.append(nm, v); frTrial.appendChild(row);
        });
      }
    };
    const close = document.createElement('button');
    close.className = 'at-mode'; close.textContent = 'Close';
    close.addEventListener('click', () => panel.remove());
    let schedLoaded = false;
    panel._render = () => {
      status.textContent = atStateText(atRun);
      const nOn = !!(atRun && atRun.notifications);
      notifText.textContent = nOn ? 'Phone notifications: on' : 'Phone notifications: off (set NTFY_URL on the worker)';
      notifBtn.style.display = nOn ? '' : 'none';
      run.disabled = !atRun || !atRun.workerOnline || atRun.state !== 'idle';
      if (atRun && !schedLoaded) { cb.checked = atRun.schedule.enabled; hour.value = String(atRun.schedule.hour); schedLoaded = true; }
      panel._renderFrames();
      results.innerHTML = '';
      const res = atRun && atRun.result;
      if (res) Object.entries(res).forEach(([tag, m]) => {
        const row = document.createElement('div');
        row.className = 'at-run-row';
        const nm = document.createElement('span'); nm.textContent = groupDisplayName(tag);
        const info = document.createElement('span'); info.className = 'at-note';
        const using = m.features && m.features !== 'cover' ? ' · uses ' + m.features.replace('+', ' + ') : '';
        info.textContent = (m.verdict === 'hopeless' ? 'hopeless: consider removing'
          : m.gate === 'weak' ? 'low confidence: ' + m.pending + ' to review'
          : m.pending + ' to review, ' + m.ai_count + ' AI-tagged') + using;
        row.append(nm, info);
        results.appendChild(row);
      });
    };
    const foot = document.createElement('div');
    foot.className = 'at-picker-foot';
    foot.append(run, close);
    panel.append(h, status, foot, results, sched, notif, fr);
    autotagViewEl.appendChild(panel);
    panel._render();
    atPollRun();
  }

  // ── Tag picker: which of your groups the autotagTT job should train and tag ──
  async function openTagPicker() {
    const old = document.getElementById('at-picker');
    if (old) { old.remove(); return; }
    let enabled = [];
    try { enabled = (await (await fetch('/api/autotag/tags', { cache: 'no-store' })).json()).enabled || []; } catch (_) {}
    const sel = new Set(enabled);
    if (!atRun) { try { await atPollRun(); } catch (_) {} }
    const health = (atRun && atRun.result) || {};          // last run's per-tag verdicts: usable / review_only / hopeless
    const boxes = {};
    const panel = document.createElement('div');
    panel.id = 'at-picker';
    const h = document.createElement('div');
    h.className = 'at-picker-head';
    h.textContent = 'Tags for the AI tagger';
    const note = document.createElement('div');
    note.className = 'at-note';
    note.textContent = 'This only saves your choice. Ticked groups are trained the next time the AI tagger runs (use Run… or wait for the nightly run); then they appear in the tag dropdown with suggestions. Choose visual, non-sensitive tags; a group needs about 30 videos.';
    const list = document.createElement('div');
    list.className = 'at-picker-list';
    [...groups].sort((a, b) => a.name.localeCompare(b.name)).forEach(g => {
      const key = String(g.name).trim().toLowerCase();
      const row = document.createElement('label');
      row.className = 'at-picker-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = sel.has(key);
      cb.addEventListener('change', () => { cb.checked ? sel.add(key) : sel.delete(key); });
      boxes[key] = cb;
      const nm = document.createElement('span');
      nm.textContent = g.name;
      const ct = document.createElement('span');
      ct.className = 'at-note';
      ct.textContent = g.videoIds.length + (g.videoIds.length < 30 ? ' (too few)' : '');
      row.append(cb, nm, ct);
      const hv = health[key];
      if (hv && hv.verdict) {
        const chip = document.createElement('span');
        chip.className = 'at-chip-v ' + hv.verdict;
        chip.textContent = (hv.verdict === 'usable' ? 'usable' : hv.verdict === 'review_only' ? 'review only' : 'hopeless') + ' · AUC ' + Number(hv.auc).toFixed(2);
        chip.title = hv.verdict === 'usable' ? 'The AI can label this tag.'
          : hv.verdict === 'review_only' ? 'Weak, but promising: review its short list to teach it.'
          : 'Almost no signal or too few examples. Consider removing it to keep runs short.';
        row.appendChild(chip);
      }
      list.appendChild(row);
    });
    const msg = document.createElement('span');
    msg.className = 'at-note';
    const save = document.createElement('button');
    save.className = 'at-mode on'; save.textContent = 'Save';
    save.addEventListener('click', async () => {
      try {
        const r = await fetch('/api/autotag/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: [...sel] }) });
        if (!r.ok) throw new Error(r.status);
        msg.textContent = 'Saved. Not trained yet: use Run… or wait for the nightly run.'; atEnabled = [...sel]; renderAutotagView();
      } catch (_) { msg.textContent = 'Could not save.'; }
    });
    const close = document.createElement('button');
    close.className = 'at-mode'; close.textContent = 'Close';
    close.addEventListener('click', () => panel.remove());
    const drop = document.createElement('button');
    drop.className = 'at-mode'; drop.textContent = 'Untick hopeless';
    drop.title = 'Untick the tags the last run found to have almost no signal, then press Save';
    const hopelessTicked = () => Object.keys(health).filter(k => health[k].verdict === 'hopeless' && sel.has(k));
    const refreshDrop = () => { drop.disabled = !hopelessTicked().length; };
    refreshDrop();
    Object.values(boxes).forEach(cb => cb.addEventListener('change', refreshDrop));
    drop.addEventListener('click', () => {
      const hs = hopelessTicked();
      hs.forEach(k => { sel.delete(k); if (boxes[k]) boxes[k].checked = false; });
      msg.textContent = 'Unticked ' + hs.length + '. Press Save to keep that.';
      refreshDrop();
    });
    const foot = document.createElement('div');
    foot.className = 'at-picker-foot';
    foot.append(save, drop, close, msg);
    panel.append(h, note, list, foot);
    autotagViewEl.appendChild(panel);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SEARCH — usernames and video ids / file names (the search box in the top nav)
  // ═══════════════════════════════════════════════════════════════════════════

  // Usernames match on the current and past usernames and on display names; a video matches on any part of its id, so a
  // pasted file name ("7612880405837942030.mp4") or path works too. Hidden videos never show up.
  const authorIdForNameInDb = n => { const id = authorIdForName(n); return id && !String(id).startsWith('u:') ? id : null; };
  function searchArchive(raw) {
    const d = _dbCache;
    const out = { users: [], videos: [] };
    if (!d) return out;
    let q = String(raw || '').trim().toLowerCase().replace(/^@+/, '');
    if (!q) return out;
    const counts = followCounts();
    for (const [id, a] of Object.entries(d.authors)) {
      const names = (a.uniqueIds || []).map(n => String(n).toLowerCase());
      const nicks = (a.nicknames || []).map(n => String(n).toLowerCase());
      let score = 99;
      for (const n of names) score = Math.min(score, n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : 99);
      for (const n of nicks) score = Math.min(score, n === q ? 3 : n.startsWith(q) ? 4 : n.includes(q) ? 5 : 99);
      if (score === 99 || !names[0]) continue;
      const n = counts.get(id) || 0;
      out.users.push({ id, name: a.uniqueIds[0], nick: (a.nicknames && a.nicknames[0]) || '', videos: n, rank: score + (n ? 0 : 10) });
    }
    const known = new Set(out.users.map(u => u.name.toLowerCase()));
    libUsers().forEach((u, k) => { if (k.includes(q) && !known.has(k) && !authorIdForNameInDb(k)) out.users.push({ id: 'u:' + k, name: u.name, nick: 'Library', videos: u.count, rank: k === q ? 0 : k.startsWith(q) ? 1 : 2 }); });
    out.users.sort((x, y) => x.rank - y.rank || y.videos - x.videos);
    out.users.length = Math.min(out.users.length, 8);
    const idq = q.split(/[\\/]/).pop().replace(/\.(mp4|jpe?g)$/, '');
    if (/^\d{3,}$/.test(idq)) {
      const have = downloadedSet(), found = [];
      for (const id in d.videos) {
        if (isHidden(id)) continue;
        const at = id.indexOf(idq);
        if (at < 0) continue;
        found.push({ id, rank: (id === idq ? 0 : at === 0 ? 1 : id.endsWith(idq) ? 2 : 3) + (have.has(id) ? 0 : 10), have: have.has(id) });
        if (found.length > 400) break;
      }
      found.sort((x, y) => x.rank - y.rank);
      out.videos = found.slice(0, 8).map(f => {
        const v = d.videos[f.id], a = d.authors[v.authorId];
        return { id: f.id, have: f.have, author: (a && a.uniqueIds && a.uniqueIds[0]) || '' };
      });
    }
    return out;
  }

  // Play a searched video, with the rest of its creator's videos around it so the arrow keys keep going
  function openSearchedVideo(id) {
    const d = _dbCache, v = d && d.videos[id];
    if (!v) return;
    if (!downloadedSet().has(id)) { spToast('That video is not downloaded'); return; }
    const list = authorVideos(v.authorId);
    let idx = list.findIndex(x => x.id === id);
    if (idx < 0) {   // not among the creator's listed videos: open it alone
      const dir = videoDirFor(id), a = d.authors[v.authorId];
      list.length = 0;
      list.push({ id, authorName: (a && a.uniqueIds && a.uniqueIds[0]) || '', desc: d.videoDescriptions[id] || '', createTime: v.createTime || 0,
        coverSrc: `data/${dir}/covers/${id}.jpg`, videoPath: `data/${dir}/videos/${id}.mp4` });
      idx = 0;
    }
    openVideoOverlay(idx, list);
  }

  function buildNavSearch(nav) {
    if (nav.querySelector('.sp-nav-search')) return;
    const wrap = document.createElement('div');
    wrap.className = 'sp-nav-search';
    wrap.innerHTML = '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'Users or video ids';
    input.title = 'Search usernames, video ids and file names (press / to jump here)';
    input.autocomplete = 'off'; input.autocapitalize = 'off'; input.spellcheck = false;
    input.setAttribute('aria-label', 'Search usernames, video ids and file names');
    wrap.appendChild(input);
    const log = nav.querySelector('.log-tab');
    if (log) nav.insertBefore(wrap, log); else nav.appendChild(wrap);

    const box = document.createElement('div');
    box.className = 'sp-search-results';
    box.style.display = 'none';
    document.body.appendChild(box);

    let rows = [], sel = 0, timer = null;
    const close = () => { box.style.display = 'none'; rows = []; };
    const place = () => {
      const r = wrap.getBoundingClientRect();
      box.style.top = Math.round(r.bottom + 6) + 'px';
      box.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + 'px';
    };
    const choose = i => {
      const row = rows[i];
      if (!row) return;
      close(); input.value = ''; input.blur();
      row.go();
    };
    const mark = () => rows.forEach((r, i) => r.el.classList.toggle('sel', i === sel));
    const note = text => { const n = document.createElement('div'); n.className = 'sp-search-note'; n.textContent = text; return n; };
    const head = text => { const h = document.createElement('div'); h.className = 'sp-search-head'; h.textContent = text; return h; };

    function render() {
      const q = input.value.trim();
      if (!q) { close(); return; }
      box.textContent = '';
      rows = []; sel = 0;
      place();
      box.style.display = 'block';
      if (!_dbCache) {
        box.appendChild(note(_dbFailed ? 'The archive could not be read.' : 'Loading the archive…'));
        ensureArchiveDb();
        archiveDbPromise().then(() => { if (input.value.trim() === q) render(); }).catch(() => {});
        return;
      }
      const res = searchArchive(q);
      if (res.users.length) {
        box.appendChild(head('Users'));
        res.users.forEach(u => {
          const el = document.createElement('div');
          el.className = 'sp-search-row';
          el.innerHTML = '<span class="sp-sr-main"></span><span class="sp-sr-sub"></span><span class="sp-sr-count"></span>';
          el.querySelector('.sp-sr-main').textContent = '@' + u.name;
          el.querySelector('.sp-sr-sub').textContent = u.nick && u.nick !== u.name ? u.nick : '';
          el.querySelector('.sp-sr-count').textContent = u.videos ? u.videos.toLocaleString() + (u.videos === 1 ? ' video' : ' videos') : 'no videos';
          rows.push({ el, go: () => showAuthorTab(u.id, u.name) });
          box.appendChild(el);
        });
      }
      if (res.videos.length) {
        box.appendChild(head('Videos'));
        res.videos.forEach(v => {
          const el = document.createElement('div');
          el.className = 'sp-search-row' + (v.have ? '' : ' dim');
          if (v.have) { const im = document.createElement('img'); im.loading = 'lazy'; im.src = coverSrcFor(v.id); im.alt = ''; el.appendChild(im); }
          const main = document.createElement('span'); main.className = 'sp-sr-main sp-sr-id'; main.textContent = v.id;
          const sub = document.createElement('span'); sub.className = 'sp-sr-sub'; sub.textContent = v.author ? '@' + v.author : '';
          const cnt = document.createElement('span'); cnt.className = 'sp-sr-count'; cnt.textContent = v.have ? '' : 'not downloaded';
          el.append(main, sub, cnt);
          rows.push({ el, go: () => openSearchedVideo(v.id) });
          box.appendChild(el);
        });
      }
      if (!rows.length) box.appendChild(note('No users or videos match.'));
      else box.appendChild(note('↑ ↓ to move · Enter to open · Esc to close'));
      rows.forEach((r, i) => {
        r.el.addEventListener('mousemove', () => { if (sel !== i) { sel = i; mark(); } });
        r.el.addEventListener('mousedown', e => { e.preventDefault(); choose(i); });   // before the input loses focus
      });
      mark();
    }

    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(render, 60); });
    input.addEventListener('focus', () => { if (input.value.trim()) render(); });
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!rows.length) return;
        e.preventDefault();
        sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        mark();
        rows[sel].el.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(timer);
        if (!rows.length) render();
        choose(sel);
      } else if (e.key === 'Escape') {
        if (input.value) input.value = ''; else input.blur();
        close();
      }
    });
    document.addEventListener('mousedown', e => { if (box.style.display !== 'none' && !wrap.contains(e.target) && !box.contains(e.target)) close(); });
    window.addEventListener('resize', () => { if (box.style.display !== 'none') place(); });
    // "/" jumps to the search box from anywhere that is not a text field
    document.addEventListener('keydown', e => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || isMobilePlayer()) return;
      const t = e.target, tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      if (!wrap.offsetParent) return;
      e.preventDefault();
      input.focus(); input.select();
    });
  }

  function makeNavTab(className, svgPath, label, onClick) {
    const tab = document.createElement('div');
    tab.className = className + ' pressable';
    tab.title = label;
    tab.innerHTML =
      `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" style="flex-shrink:0">${svgPath}</svg>${label}`;
    tab.addEventListener('click', onClick);
    return tab;
  }

  function injectNavTabs() {
    const nav = document.querySelector('nav');
    if (!nav) return;

    // Labels are hidden by CSS, so keep them available as tooltips
    nav.querySelectorAll('.pressable').forEach(t => {
      if (!t.title) t.title = t.textContent.trim();
    });

    // Likes, Favorites and Following are kashibox's own pages
    [['.likes', 'likes'], ['.bookmarked', 'bookmarked'], ['.following', 'following']].forEach(([sel, kind]) => {
      const el = nav.querySelector(sel);
      if (el && !el._spWired) { el._spWired = true; el.addEventListener('click', () => showListTab(kind)); }
    });

    // Stars tab — after .following
    if (!nav.querySelector('.stars-tab')) {
      const following = nav.querySelector('.following');
      if (following) {
        const tab = makeNavTab('stars-tab',
          '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>',
          'Stars',
          () => { if (!starsTabActive) showStarsTab(); }
        );
        if (starsTabActive) tab.classList.add('active');
        following.insertAdjacentElement('afterend', tab);
      }
    }

    // Player tab — after .stars-tab
    if (!nav.querySelector('.player-tab')) {
      const starsTab = nav.querySelector('.stars-tab');
      if (starsTab) {
        const tab = makeNavTab('player-tab',
          '<path d="M8 5v14l11-7z"/>',
          'Open player in a new window',
          () => {
            if (isMobilePlayer()) {
              if (!playerOpen) openPlayer(); else closePlayer();
            } else {
              launchPlayerWindow();
            }
          }
        );
        // A button, not a page tab: without .pressable the nav click handler leaves the current view alone
        tab.classList.remove('pressable');
        starsTab.insertAdjacentElement('afterend', tab);
      }
    }

    // Sessions button — next to Player
    if (!nav.querySelector('.session-tab')) {
      const playerTab = nav.querySelector('.player-tab');
      if (playerTab) {
        const tab = makeNavTab('session-tab',
          '<path d="M21 3H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h10v4h8v10z"/>',
          'Tab sessions',
          toggleSessionsMenu
        );
        tab.classList.remove('pressable');
        playerTab.insertAdjacentElement('afterend', tab);
      }
    }

    // Settings — the gear, right of the player button
    if (!nav.querySelector('.settings-tab')) {
      const tab = makeNavTab('settings-tab',
        GEAR_PATH,
        'Settings',
        () => showSettingsTab()
      );
      if (settingsTabActive) tab.classList.add('active');
      nav.appendChild(tab);
    }

    // Live log tab — last in the nav, right-aligned so it sits against the search field
    if (!nav.querySelector('.log-tab')) {
      const tab = makeNavTab('log-tab',
        '<path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.58-2.59L7.5 9l4 4-4 4z"/>',
        'ttpull live log',
        () => showLogTab()
      );
      if (logTabActive) tab.classList.add('active');
      nav.appendChild(tab);
    }

    // Search box — just left of the log tab
    buildNavSearch(nav);

    // autotagTT review tab — just right of Following
    if (!nav.querySelector('.autotag-tab')) {
      const tab = makeNavTab('autotag-tab',
        '<path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/><path d="M3 3h18v2H3z"/>',
        'autotagTT suggestions',
        () => showAutotagTab()
      );
      if (autotagTabActive) tab.classList.add('active');
      const fol = nav.querySelector('.following');
      if (fol) fol.insertAdjacentElement('afterend', tab); else nav.appendChild(tab);
    }

    // Library tab — right of Following
    if (!nav.querySelector('.library-tab')) {
      const tab = makeNavTab('library-tab',
        '<path d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z"/>',
        'Library',
        () => { if (listTabKind !== 'library') showListTab('library'); }
      );
      if (listTabKind === 'library') tab.classList.add('active');
      const fol = nav.querySelector('.following');
      if (fol) fol.insertAdjacentElement('afterend', tab); else nav.appendChild(tab);
    }

    // For You picks tab: just left of Review
    if (!nav.querySelector('.scout-tab')) {
      const tab = makeNavTab('scout-tab',
        '<path d="M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z"/>',
        'For You picks',
        () => showScoutTab()
      );
      if (scoutTabActive) tab.classList.add('active');
      const rev = nav.querySelector('.autotag-tab');
      if (rev) rev.insertAdjacentElement('beforebegin', tab); else nav.appendChild(tab);
      scoutBadge();
    }

    syncAuthorTabs();
    atUpdateStrips();
  }

  function startObserving() {
    const root = document.getElementById('archive');
    if (!root) { setTimeout(startObserving, 300); return; }

    if (!window._atLoopStarted) { window._atLoopStarted = true; setTimeout(atPollRun, 1500); atGlobalLoop(); }

    if (isMobilePlayer()) {
      setupPhoneChrome();
      createMobileNav();
      injectCastNavBtn();
      setupMobileSwipe();
      showDefaultView();
    } else {
      const nav = document.querySelector('nav');
      if (nav) new MutationObserver(injectNavTabs).observe(nav, { childList: true });
      new MutationObserver(() => {
        if (castActive()) document.querySelectorAll('div.cover:not([data-cast-wired])').forEach(wireCastOverlay);
      }).observe(root, { childList: true, subtree: true });
      startTvPoll();
      injectNavTabs();
      ensureArchiveDb();
      showDefaultView();
    }
  }

  // kashibox opens on the Library. Wait for the app's <main> so the view can be inserted next to it.
  let defaultViewShown = false;
  function showDefaultView(tries = 0) {
    if (defaultViewShown) return;
    if (!document.querySelector('main') || (!isMobilePlayer() && !document.querySelector('nav .stars-tab'))) {
      if (tries < 50) setTimeout(() => showDefaultView(tries + 1), 100);
      return;
    }
    defaultViewShown = true;
    if (isMobilePlayer()) { setMobileTab('favs'); return; }
    if (!listTabKind && !settingsTabActive && !starsTabActive && !logTabActive && !autotagTabActive && !scoutTabActive && !activeAuthorId) showListTab('library');
  }

  // ── Expose live API for pop-out windows ──────────────────────────────────
  window._kashiboxWin = {
    applyStars:  s  => { stars  = s;  saveStarsLocal();   if (starsTabActive) renderStarsView(); },
    applyGroups: g  => { groups = g;  saveGroupsLocal(); if (starsTabActive) renderStarsView(); },
    applyLevels: lv => { levels = lv; saveLevelsLocal(); if (starsTabActive) renderStarsView(); },
    merge3,   // exposed for the test harness
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // GOOGLE CAST — SENDER
  // ═══════════════════════════════════════════════════════════════════════════

  // ← Replace with your App ID from cast.google.com/publish after registering
  // Receiver URL to submit: https://kashibox.fexel.net/cast
  const CAST_APP_ID  = '5B3E2EFF';
  const CAST_NS      = 'urn:x-cast:net.fexel.kashibox';
  const CAST_SDK_URL = 'https://www.gstatic.com/cast/sdk/libs/caf_sender/v3/cast_framework.js';

  let castReady   = false;
  let castSession = null;
  let castAvailable = false;
  let castConnected = false;

  // The kashibox TV app (Apple TV): it listens on the server and the phone posts what to show
  let tvOnline = false;
  let tvPollTimer = null;
  const castActive = () => !!castSession || tvOnline;

  function tvPost(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(r => r.json()).catch(() => null);
  }
  function tvSend(body) { return tvPost('/api/tv/cast', body); }

  // The Home feed order, handed to the server so the TV's click-up/down can follow it (sent once a TV is online)
  let tvFeedList = null;
  function publishTvFeed(list) {
    tvFeedList = list;
    if (tvOnline) tvPost('/api/tv/feed', { videos: list.slice(0, 300).map(v => '/' + v.videoPath) });
  }
  function updateCastButton() {
    const btn = document.getElementById('sp-cast-nav-btn');
    if (!btn) return;
    btn.style.display = castAvailable ? '' : 'none';   // only for a real Chromecast; the TV app has its own button in the rail
    btn.classList.toggle('sp-cast-on', castConnected);
  }
  function pollTv() {
    fetch('/api/tv/status', { cache: 'no-store' }).then(r => r.json()).then(st => {
      const on = !!(st && st.tvs > 0);
      if (on === tvOnline) return;
      tvOnline = on;
      if (on && tvFeedList) publishTvFeed(tvFeedList);
      updateCastButton();
      refreshCastOverlays();
    }).catch(() => {});
  }
  function startTvPoll() {
    if (tvPollTimer) return;
    pollTv();
    tvPollTimer = setInterval(() => { if (!document.hidden) pollTv(); }, 8000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pollTv(); });
  }

  // True when running inside the Kashibox iOS app (Capacitor native bridge)
  const capCast = (function() {
    const C = window.Capacitor;
    if (!C) return null;
    const listed = (C.PluginHeaders || []).some(h => h.name === 'KashiboxCast');
    if (listed && C.registerPlugin) return C.registerPlugin('KashiboxCast');
    return (C.Plugins && C.Plugins.KashiboxCast) || null;
  })();
  const isCap = !!capCast;

  // Status banner (Capacitor / Cast diagnostics): off unless Settings turns it on; stays up for 20 seconds
  let debugBannerEl = null;
  function syncDebugBanner(forceShow) {
    if (!settings.debugBanner) { if (debugBannerEl) { debugBannerEl.remove(); debugBannerEl = null; } return; }
    if (debugBannerEl && !forceShow) return;
    if (debugBannerEl) debugBannerEl.remove();
    const d = debugBannerEl = document.createElement('div');
    d.id = 'sp-debug-banner';
    d.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top, 0px) + 60px);left:0;right:0;z-index:99999;background:rgba(0,0,0,.85);color:#fff;font-size:13px;padding:6px 10px;text-align:center';
    const plugins = window.Capacitor ? (window.Capacitor.PluginHeaders || []).map(h => h.name).join(',') || '(none)' : 'n/a';
    d.textContent = 'Cap:' + !!(window.Capacitor) + ' Plugin:' + isCap + ' Keys:' + plugins;
    const add = () => { if (debugBannerEl === d) document.body.appendChild(d); };
    document.body ? add() : document.addEventListener('DOMContentLoaded', add);
    setTimeout(() => { if (debugBannerEl === d) { d.remove(); debugBannerEl = null; } }, 20000);
  }
  syncDebugBanner();

  function initCapCast() {
    if (!isCap) return;
    const Plugin = capCast;
    const applyState = ({state}) => {
      const connected = state === 'connected';
      const available = state !== 'noDevicesAvailable';
      castReady   = true;
      castSession = connected ? Plugin : null;
      castAvailable = available; castConnected = connected;
      updateCastButton();
      refreshCastOverlays();
    };
    Plugin.addListener('castStateChanged', applyState);
    Plugin.getState().then(applyState).catch(() => {});
  }

  // Must be set before the SDK script loads
  window['__onGCastApiAvailable'] = function(isAvailable) {
    if (!isAvailable) return;
    castReady = true;
    cast.framework.CastContext.getInstance().setOptions({
      receiverApplicationId: CAST_APP_ID,
      autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
    });
    const ctx = cast.framework.CastContext.getInstance();
    ctx.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED,    onCastStateChange);
    ctx.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, onCastStateChange);
    onCastStateChange();
  };

  function onCastStateChange() {
    const ctx     = cast.framework.CastContext.getInstance();
    const state   = ctx.getCastState();
    const session = ctx.getCurrentSession();
    castSession = session || null;

    const available = state !== cast.framework.CastState.NO_DEVICES_AVAILABLE;
    const connected = state === cast.framework.CastState.CONNECTED;

    castAvailable = available; castConnected = connected;
    updateCastButton();
    refreshCastOverlays();
  }

  function initCastSDK() {
    if (document.querySelector('script[src="' + CAST_SDK_URL + '"]')) return;
    const s = document.createElement('script');
    s.src = CAST_SDK_URL;
    document.head.appendChild(s);
  }

  function castItem(videoPath, coverSrc) {
    if (!castSession) {
      if (tvOnline) tvSend({ action: 'add', videoUrl: '/' + videoPath, coverUrl: '/' + coverSrc });
      return;
    }
    castVideo(coverSrc);
  }

  function castVideo(coverSrc) {
    if (!castSession) {
      if (tvOnline) tvSend({ action: 'add', videoUrl: '/' + getVideoPath(coverSrc), coverUrl: '/' + coverSrc });
      return;
    }
    const videoUrl = window.location.origin + '/' + getVideoPath(coverSrc);
    const coverUrl = window.location.origin + '/' + coverSrc;
    if (isCap) {
      capCast.sendMessage({ data: { action: 'add', videoUrl, coverUrl } }).catch(() => {});
    } else {
      castSession.sendMessage(CAST_NS, { action: 'add', videoUrl, coverUrl }).catch(() => {});
    }
  }

  const CAST_SVG = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 3H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-1 8H10c-.55 0-1 .45-1 1v7c0 .55.45 1 1 1h10c.55 0 1-.45 1-1v-7c0-.55-.45-1-1-1zm-1 7h-8v-5h8v5zM1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2C12 14.92 7.08 10 1 10z"/></svg>';

  function injectCastNavBtn() {
    const nav = document.getElementById('sp-mobile-nav');
    if (!nav || document.getElementById('sp-cast-nav-btn')) return;

    const btn = document.createElement('button');
    btn.id        = 'sp-cast-nav-btn';
    btn.className = 'sp-nav-btn';
    btn.title     = 'Cast to TV';
    btn.innerHTML = CAST_SVG + '<span>Cast</span>';
    btn.style.display = 'none'; // hidden until SDK reports devices nearby
    btn.addEventListener('click', () => {
      if (!castReady) return;
      if (isCap) {
        if (castSession) capCast.endSession().catch(() => {});
        else             capCast.requestSession().catch(() => {});
      } else {
        if (castSession) cast.framework.CastContext.getInstance().endCurrentSession(true);
        else             cast.framework.CastContext.getInstance().requestSession().catch(() => {});
      }
    });

    nav.appendChild(btn);
    startTvPoll();
    if (isCap) initCapCast();
    else       initCastSDK();
  }

  function refreshCastOverlays() {
    // Wire any unwired covers; update visibility of existing overlays
    document.querySelectorAll('div.cover').forEach(coverDiv => {
      if (!coverDiv.dataset.castWired) wireCastOverlay(coverDiv);
      const ov = coverDiv.querySelector('.sp-cast-ov');
      if (ov) ov.style.display = castActive() ? '' : 'none';
    });
    document.querySelectorAll('.sp-tv-send').forEach(b => { b.style.display = castActive() ? '' : 'none'; });
  }

  function wireCastOverlay(coverDiv) {
    const img = coverDiv.querySelector('img.thumbnail');
    const src = img && img.getAttribute('src');
    if (!getVideoIdFromSrc(src)) return;
    coverDiv.dataset.castWired = '1';

    const btn = document.createElement('button');
    btn.className    = 'sp-cast-ov';
    btn.title        = 'Cast to TV';
    btn.innerHTML    = CAST_SVG;
    btn.style.display = castActive() ? '' : 'none';
    btn.addEventListener('click', e => {
      e.stopPropagation();
      castVideo(img.getAttribute('src'));
      btn.classList.add('sp-cast-ov-sent');
      setTimeout(() => btn.classList.remove('sp-cast-ov-sent'), 500);
    });
    coverDiv.appendChild(btn);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STYLES
  // ═══════════════════════════════════════════════════════════════════════════

  function injectStyles() {
    const s = document.createElement('style');
    s.textContent = `


      /* ── Cast button in mobile nav ── */
      .sp-tv-send.sp-sent { color: #4dd0e1 !important; }
      .player-tv-btn svg { width: 26px; height: 26px; }
      #sp-cast-nav-btn svg { width: 22px; height: 22px; display: block; }
      #sp-cast-nav-btn.sp-cast-on { color: #4dd0e1; }

      /* ── Cast overlay on video cards ── */
      .sp-cast-ov {
        position: absolute; bottom: 6px; left: 6px;
        width: 30px; height: 30px;
        background: rgba(0,0,0,.55); border: none; border-radius: 5px;
        color: #fff; cursor: pointer; padding: 4px;
        display: flex; align-items: center; justify-content: center;
        z-index: 5; transition: background .15s, transform .1s;
      }
      .sp-cast-ov svg { width: 100%; height: 100%; display: block; }
      .sp-cast-ov:active, .sp-cast-ov.sp-cast-ov-sent {
        background: rgba(77,208,225,.7); transform: scale(0.88);
      }

      /* ── Braces tag buttons ── */
      .braces-btn svg { display: block; pointer-events: none; }
      .overlay-braces-btn.braces-on, .player-braces-btn.braces-on { color: #4fc3f7; }
      .grid-braces-btn { right: 28px !important; }
      .grid-braces-btn:hover { background: rgba(30,110,160,.85) !important; color: #fff !important; }
      .grid-braces-btn.braces-on { color: #4fc3f7 !important; opacity: 1 !important; }



      /* ── Stars & Player nav tabs ── */
      nav .library-tab, nav .stars-tab, nav .player-tab, nav .session-tab, nav .settings-tab, nav .log-tab, nav .autotag-tab, nav .scout-tab {
        display: flex; align-items: center;
        cursor: pointer; border-bottom: 3px solid transparent; color: inherit;
        white-space: nowrap;
      }

      /* ── Icon-only top nav (labels hidden; title tooltips added in JS) ── */
      nav { margin-left: 20px !important; }
      nav .likes, nav .bookmarked, nav .following, nav .library-tab, nav .stars-tab, nav .player-tab, nav .session-tab, nav .settings-tab, nav .log-tab, nav .autotag-tab, nav .scout-tab {
        font-size: 0 !important; gap: 0 !important;
        margin: 3.3px 2px 0 !important; padding: 0 14px !important;
        justify-content: center; border-radius: 6px 6px 0 0;
        transition: color .15s, background .15s;
      }
      nav .likes svg, nav .bookmarked svg, nav .following svg, nav .library-tab svg, nav .stars-tab svg, nav .player-tab svg, nav .session-tab svg, nav .settings-tab svg, nav .log-tab svg, nav .autotag-tab svg, nav .scout-tab svg {
        width: 20px !important; height: 20px !important; margin: 0 !important;
      }
      nav .likes:not(.active):hover, nav .bookmarked:not(.active):hover,
      nav .following:not(.active):hover, nav .library-tab:not(.active):hover, nav .stars-tab:not(.active):hover, nav .player-tab:not(.active):hover, nav .session-tab:not(.menu-open):hover, nav .settings-tab:not(.active):hover, nav .log-tab:not(.active):hover, nav .autotag-tab:not(.active):hover, nav .scout-tab:not(.active):hover {
        color: var(--active, #d7d7d7); background: rgba(255,255,255,.05);
      }
      nav .likes.active, nav .bookmarked.active, nav .following.active, nav .library-tab.active, nav .stars-tab.active, nav .player-tab.active, nav .session-tab.menu-open, nav .settings-tab.active, nav .log-tab.active, nav .autotag-tab.active, nav .scout-tab.active {
        color: var(--active, #d7d7d7); background: rgba(255,255,255,.09);
        border-bottom: 3px solid var(--active, #d7d7d7); cursor: default;
      }

      /* ── Author tabs + view ── */
      nav .author-tab {
        display: flex; align-items: center; gap: 6px;
        margin: 3.3px 2px 0; padding: 0 8px 0 12px; max-width: 160px;
        font-size: 13px; cursor: pointer; color: inherit;
        border-bottom: 3px solid transparent; border-radius: 6px 6px 0 0;
        transition: color .15s, background .15s;
      }
      nav .author-tab.author-gone .author-tab-label { color: #ff5252; }
      nav .author-tab-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      nav .author-tab-close { font-size: 10px; line-height: 1; padding: 3px 5px; border-radius: 50%; opacity: .55; flex-shrink: 0; }
      nav .author-tab-close:hover { opacity: 1; background: rgba(255,255,255,.15); }
      nav .author-tab:not(.active):hover { color: var(--active, #d7d7d7); background: rgba(255,255,255,.05); }
      nav .author-tab.active {
        color: var(--active, #d7d7d7); background: rgba(255,255,255,.09);
        border-bottom: 3px solid var(--active, #d7d7d7); cursor: default;
      }
      nav .log-tab { margin-left: 4px !important; }
      /* search box: right-aligned, just left of the log tab */
      nav .sp-nav-search { position: relative; display: flex; align-items: center; align-self: center; margin-left: auto; margin-right: 6px; }
      nav .sp-nav-search svg { position: absolute; left: 9px; width: 14px; height: 14px; fill: #8a8a8a; pointer-events: none; }
      nav .sp-nav-search input { width: 190px; height: 30px; box-sizing: border-box; padding: 0 10px 0 29px; border-radius: 15px;
        border: 1px solid #3a3a3a; background: #1a1a1a; color: #e0e0e0; font: 13px/1 inherit; outline: none; transition: width .15s, border-color .15s; }
      nav .sp-nav-search input::placeholder { color: #7a7a7a; }
      nav .sp-nav-search input:focus { width: 280px; border-color: #5a8dcf; }
      @media (max-width: 1100px) { nav .sp-nav-search input { width: 150px; } nav .sp-nav-search input:focus { width: 220px; } }
      .sp-search-results { position: fixed; z-index: 9999; width: 380px; max-width: calc(100vw - 16px); max-height: min(70vh, 520px); overflow-y: auto;
        background: #1f1f1f; border: 1px solid #444; border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.7); padding: 4px 0; font-size: 13px; color: #ddd; }
      .sp-search-head { padding: 8px 12px 3px; font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #8a8a8a; }
      .sp-search-note { padding: 8px 12px; color: #8a8a8a; font-size: 12px; }
      .sp-search-row { display: flex; align-items: center; gap: 8px; padding: 6px 12px; cursor: pointer; }
      .sp-search-row.sel { background: rgba(90,141,207,.22); }
      .sp-search-row.dim { opacity: .55; }
      .sp-search-row img { width: 28px; height: 50px; object-fit: cover; border-radius: 4px; background: #111; flex-shrink: 0; }
      .sp-sr-main { font-weight: 600; color: #f0f0f0; white-space: nowrap; }
      .sp-sr-id { font-family: ui-monospace, Menlo, monospace; font-weight: 500; font-size: 12px; }
      .sp-sr-sub { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #9a9a9a; }
      .sp-sr-count { margin-left: auto; color: #8a8a8a; font-size: 12px; white-space: nowrap; }
      nav .library-tab { order: -2; }
      nav .stars-tab { order: -1; }
      /* the app keeps its own tab marked active underneath; hide that highlight while Stars is showing */
      nav:has(.stars-tab.active) .pressable.active:not(.stars-tab) {
        color: var(--inactive, rgb(160,160,160)) !important;
        background: none !important; border-bottom-color: transparent !important;
      }
      body.sp-log-open nav .pressable.active:not(.log-tab),
      body.sp-autotag-open nav .pressable.active:not(.autotag-tab),
      body.sp-scout-open nav .pressable.active:not(.scout-tab),
      body.sp-author-open nav .pressable.active:not(.author-tab) {
        color: var(--inactive, rgb(160,160,160)) !important;
        background: none !important; border-bottom-color: transparent !important;
      }
      /* ── Settings, Player and Sessions buttons sit at the right end of the header ──
         They stay in the nav DOM (other code looks up "nav .player-tab")
         and are positioned out of the flow instead. */
      @media (min-width: 769px) {
        header:has(> nav) {
          position: relative;
          padding-right: calc(var(--left-padding, 20px) + 168px) !important;
        }
        header:has(> nav) nav .settings-tab,
        header:has(> nav) nav .player-tab,
        header:has(> nav) nav .session-tab {
          position: absolute !important; z-index: 2; top: 3.3px !important; bottom: 0; margin: 0 !important;
          box-sizing: border-box; width: 52px; padding: 0 !important;
        }
        header:has(> nav) nav .settings-tab { right: var(--left-padding, 20px); }
        header:has(> nav) nav .player-tab   { right: calc(var(--left-padding, 20px) + 56px); }
        header:has(> nav) nav .session-tab  { right: calc(var(--left-padding, 20px) + 112px); }
      }

      #autotag-view, #scout-view { display: none; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; position: relative; }
      /* two fixed rows that never wrap, so the cards below never move when the window or the status text changes */
      #scout-head, #autotag-head { display: flex; flex-direction: column; gap: 6px; padding: 10px 18px 8px; flex-shrink: 0; border-bottom: 1px solid #333; }
      .at-row { display: flex; align-items: center; flex-wrap: nowrap; gap: 10px; height: 26px; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
      .at-row::-webkit-scrollbar { display: none; }
      .at-row > * { flex-shrink: 0; white-space: nowrap; }
      .at-row > #at-run-chip { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      #autotag-head select { background: #1e1e1e; border: 1px solid #444; border-radius: 12px; color: #ddd; font-size: 12px; padding: 2px 8px; height: 24px; }
      .at-modes { display: flex; gap: 6px; }
      .at-mode { background: rgba(255,255,255,.06); border: 1px solid #444; color: #999; border-radius: 12px; padding: 2px 10px; font-size: 12px; line-height: 18px; cursor: pointer; }
      .at-mode.on { color: #fff; background: rgba(255,255,255,.14); }
      /* ── For You picks ── */
      .sp-badge { position: absolute; top: 4px; right: 2px; min-width: 16px; height: 16px; padding: 0 4px; box-sizing: border-box; border-radius: 8px; background: #2c7be5; color: #fff; font-size: 10px !important; font-weight: 700; line-height: 16px; text-align: center; pointer-events: none; }
      nav .scout-tab .sp-badge { top: 6px; right: 4px; }
      #sp-mobile-nav .sp-nav-btn .sp-badge { top: 4px; right: calc(50% - 20px); }
      #scout-grid { flex: 1; overflow-y: auto; padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 14px; align-content: start; grid-auto-rows: max-content; }
      .scout-card { background: #181818; border: 1px solid #2c2c2c; border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
      .scout-cover { position: relative; aspect-ratio: 9 / 14; background: #111; cursor: pointer; }
      .scout-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .scout-cover.nocover img { visibility: hidden; }
      .scout-cover.nocover::after { content: 'no cover'; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #555; font-size: 12px; }
      .scout-score { position: absolute; top: 6px; left: 6px; background: rgba(0,0,0,.68); color: #fff; font-size: 12px; font-weight: 700; padding: 2px 8px; border-radius: 10px; }
      .scout-body { padding: 8px 10px 2px; display: flex; flex-direction: column; gap: 4px; min-height: 0; }
      .scout-author { font-weight: 600; font-size: 13px; color: #eee; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .scout-desc { font-size: 12px; color: #9a9a9a; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .scout-tags { display: flex; flex-wrap: wrap; gap: 4px; }
      .scout-tag { font-size: 11px; padding: 1px 4px 1px 7px; border-radius: 9px; background: rgba(79,195,247,.14); color: #9ed8f0; white-space: nowrap; display: inline-flex; align-items: center; gap: 2px; }
      .scout-tag.right { background: rgba(76,175,80,.22); color: #a5d6a7; }
      .scout-tag.wrong { background: rgba(244,67,54,.2); color: #ef9a9a; text-decoration: line-through; }
      .scout-vote { border: 0; background: transparent; color: inherit; opacity: .45; cursor: pointer; font-size: 12px; padding: 0 3px; line-height: 1.4; }
      .scout-vote:hover, .scout-vote.on { opacity: 1; }
      .scout-card.opened { border-color: #2c7be5; }
      .scout-opened { position: absolute; left: 6px; top: 6px; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 8px; background: #2c7be5; color: #fff; pointer-events: none; }
      .scout-actions { display: flex; align-items: center; gap: 6px; padding: 8px 10px 10px; margin-top: auto; }
      .scout-btn { flex: 1; background: rgba(255,255,255,.07); border: 1px solid #444; color: #ddd; border-radius: 14px; padding: 5px 4px; font-size: 12px; cursor: pointer; white-space: nowrap; }
      .scout-btn.primary { background: #2c5d8f; border-color: #3d79b5; color: #fff; }
      .scout-status { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; padding: 8px 18px; font-size: 12px; color: #9a9a9a; border-bottom: 1px solid #2a2a2a; flex-shrink: 0; line-height: 1.45; }
      .scout-status b { color: #ddd; font-weight: 600; }
      .scout-status-text { flex: 1 1 200px; min-width: 0; }
      .scout-status-nums, .scout-age { white-space: nowrap; color: #8a8a8a; }
      .scout-dot { width: 9px; height: 9px; border-radius: 50%; background: #666; flex-shrink: 0; }
      .scout-status.ok .scout-dot { background: #4caf50; box-shadow: 0 0 0 0 rgba(76,175,80,.6); animation: scoutPulse 2s infinite; }
      .scout-status.rest .scout-dot { background: #4fc3f7; }
      .scout-status.warn { background: rgba(255,193,7,.10); border-bottom-color: #5c4a10; color: #f1d27a; }
      .scout-status.warn .scout-dot { background: #ffc107; }
      .scout-status.warn b { color: #f1d27a; }
      .scout-status.bad { background: rgba(244,67,54,.10); border-bottom-color: #6b2a25; color: #f0a39b; }
      .scout-status.bad .scout-dot { background: #f44336; }
      .scout-status.bad b { color: #f0a39b; }
      @keyframes scoutPulse { 70% { box-shadow: 0 0 0 7px rgba(76,175,80,0); } 100% { box-shadow: 0 0 0 0 rgba(76,175,80,0); } }
      #autotag-grid { flex: 1; overflow-y: auto; padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fill,minmax(150px,1fr)); gap: 14px; align-content: start; }
      /* phone swipe review */
      #at-swipe, #scout-swipe { position: relative; flex: 1; min-height: 0; overflow: hidden; background: #000; touch-action: none; user-select: none; -webkit-user-select: none; }
      .at-sw-stack { position: absolute; inset: 0; }
      .at-sw-card { position: absolute; inset: 0; background: #111; will-change: transform; touch-action: none; }
      .at-sw-card.behind { transform: scale(.96); opacity: .7; pointer-events: none; }
      .at-sw-img, .at-sw-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
      .at-sw-stamp { position: absolute; top: 56px; padding: 4px 12px; border: 3px solid; border-radius: 8px; font-size: 26px; font-weight: 800; letter-spacing: 1px; opacity: 0; pointer-events: none; background: rgba(0,0,0,.25); }
      .at-sw-stamp.acc { left: 18px; color: #4caf50; transform: rotate(-12deg); }
      .at-sw-stamp.rej { right: 18px; color: #f44336; transform: rotate(12deg); }
      .at-sw-stamp.uns { left: 50%; top: 90px; color: #ffc107; transform: translateX(-50%); }
      .at-sw-info { position: absolute; left: 0; right: 0; bottom: 0; padding: 70px 72px 108px 16px; background: linear-gradient(transparent, rgba(0,0,0,.78)); color: #fff; pointer-events: none; }
      .at-sw-user { font-weight: 700; font-size: 15px; margin-right: 8px; pointer-events: auto; text-shadow: 0 1px 4px #000; }
      .at-sw-score { font-size: 12px; background: rgba(0,0,0,.6); border-radius: 8px; padding: 1px 7px; }
      .at-sw-cap { margin-top: 4px; font-size: 13px; line-height: 1.35; text-shadow: 0 1px 4px #000; }
      .at-sw-count { position: absolute; top: 10px; left: 12px; font-size: 12px; color: #fff; background: rgba(0,0,0,.55); border-radius: 10px; padding: 2px 9px; z-index: 5; pointer-events: none; }
      .at-sw-mute { width: 48px; height: 48px; border: none; background: none; color: #fff; display: flex; align-items: center; justify-content: center; padding: 0; }
      .at-sw-mute svg { width: 28px; height: 28px; }
      #at-swipe .sp-rail { position: absolute; right: 6px; bottom: 100px; z-index: 6; display: flex; flex-direction: column; align-items: center; gap: 4px; }
      .sp-rail-btn { width: 48px; height: 48px; padding: 0; border: none; background: none; color: #fff; display: flex; align-items: center; justify-content: center; font-size: 28px; line-height: 1; filter: drop-shadow(0 1px 3px rgba(0,0,0,.7)); }
      .sp-rail-btn svg { width: 30px; height: 30px; }
      .sp-rail-btn.rail-lvl { font-size: 15px; font-weight: 700; }
      .sp-rail-btn.rail-star.active { color: #ffc107; }
      .sp-rail-btn.rail-star.super { color: #4fc3f7; }
      .sp-rail-btn.rail-up.active { color: #4caf50; }
      .sp-rail-btn.rail-down.active { color: #f44336; }
      .sp-rail-btn.rail-lvl.active { color: #f44336; }
      .sp-rail-btn.braces-on, .sp-rail-btn.rail-tag.active { color: #4fc3f7; }
      .at-sw-btns { position: absolute; left: 0; right: 0; bottom: 18px; z-index: 6; display: flex; justify-content: center; align-items: center; gap: 22px; pointer-events: none; }
      .at-sw-btn { pointer-events: auto; width: 62px; height: 62px; border-radius: 50%; border: 2px solid; background: rgba(0,0,0,.55); font-size: 28px; line-height: 1; display: flex; align-items: center; justify-content: center; backdrop-filter: blur(4px); }
      .at-sw-btn.open { width: 48px; height: 48px; font-size: 22px; color: #4fc3f7; border-color: #4fc3f7; }
      .scout-sw-info { padding-right: 16px; }
      .scout-sw-tags { margin-top: 8px; pointer-events: auto; }
      .at-sw-btn.reject { color: #f44336; border-color: #f44336; } .at-sw-btn.accept { color: #4caf50; border-color: #4caf50; }
      .at-sw-btn.unsure { width: 48px; height: 48px; font-size: 22px; color: #ffc107; border-color: #ffc107; }
      .at-sw-toast { position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%); z-index: 7; background: rgba(30,30,30,.92); color: #eee; border-radius: 16px; padding: 6px 14px; font-size: 13px; display: none; white-space: nowrap; align-items: center; gap: 10px; }
      .at-sw-toast.on { display: flex; }
      .at-sw-toast button { background: none; border: none; color: #4fc3f7; font-weight: 700; font-size: 13px; padding: 0 2px; }
      .at-sw-done { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; padding: 30px; color: #999; font-size: 14px; line-height: 1.5; }
      #at-lowconf { padding: 8px 18px; background: rgba(79,195,247,.10); border-bottom: 1px solid #1d4e63; font-size: 12px; color: #9ed8f0; line-height: 1.45; flex-shrink: 0; }
      #at-restore { display: flex; align-items: center; gap: 10px; padding: 8px 18px; background: rgba(255,193,7,.12); border-bottom: 1px solid #5a4a10; font-size: 13px; flex-wrap: wrap; flex-shrink: 0; }
      .scout-msg, #autotag-msg { grid-column: 1 / -1; color: #888; text-align: center; padding: 40px 10px; font-size: 13px; line-height: 1.6; }
      .at-score { position: absolute; bottom: 4px; left: 4px; background: rgba(0,0,0,.7); color: #ddd; border-radius: 8px; padding: 1px 7px; font-size: 11px; pointer-events: none; z-index: 2; }
      .sp-bubbles { position: absolute; left: 4px; right: 4px; bottom: 4px; z-index: 3; display: flex; flex-wrap: wrap; gap: 3px; align-items: flex-end; pointer-events: none; max-height: 70%; overflow: hidden; }
      .sp-bubble { pointer-events: auto; display: inline-flex; align-items: center; max-width: 100%; background: rgba(0,0,0,.72); color: #ddd; border-radius: 10px; padding: 1px 7px; font-size: 11px; line-height: 16px; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
      .sp-bubble.ai { background: rgba(60,40,120,.82); }
      .sp-bubble-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sp-bubble-act { display: none; border: none; background: none; color: #ddd; font-size: 12px; line-height: 16px; padding: 0 0 0 5px; cursor: pointer; }
      .sp-bubble-act.ok:hover { color: #4caf50; } .sp-bubble-act.no:hover { color: #f44336; }
      .sp-bubble:hover .sp-bubble-act { display: inline; }
      .sp-bubble.busy { opacity: .5; } .sp-bubble.err { outline: 1px solid #f44336; }
      @media (hover: none) { .sp-bubble-act { display: inline; } }
      .stars-grid-cover .sp-bubble:nth-child(n+6) { display: none; }
      [data-cap="1"] .sp-bubble:nth-child(n+2), [data-cap="2"] .sp-bubble:nth-child(n+3),
      [data-cap="3"] .sp-bubble:nth-child(n+4), [data-cap="4"] .sp-bubble:nth-child(n+5) { display: none; }
      .sp-label-toggle { margin: 8px 10px 4px; align-self: flex-start; }
      .sp-ai-note { margin: 12px 10px; font-size: 11px; line-height: 1.5; color: #777; }
      .sp-ai-pick { background: #1e1e1e; border: 1px solid #444; border-radius: 12px; color: #ddd; font-size: 12px; padding: 2px 8px; height: 24px; max-width: 160px; }
      .at-popup { position: absolute; top: 52px; right: 12px; z-index: 20; width: min(340px, calc(100% - 24px)); max-height: 70%; overflow: auto; background: #1e1e1e; border: 1px solid #555; border-radius: 8px; padding: 10px; box-shadow: 0 4px 20px rgba(0,0,0,.7); }
      .at-run-status { font-size: 12px; color: #bbb; margin: 6px 0 10px; min-height: 16px; }
      .at-run-results { margin: 10px 0; font-size: 13px; }
      .at-run-row { display: flex; justify-content: space-between; gap: 10px; padding: 3px 0; }
      .at-bar { display: inline-block; position: relative; width: 120px; height: 6px; margin-right: 8px; background: #333; border-radius: 3px; overflow: hidden; vertical-align: middle; }
      .at-bar.big { display: block; width: 100%; height: 10px; margin: 2px 0 6px; }
      .at-bar i { position: absolute; top: 0; bottom: 0; left: 0; background: #4fc3f7; border-radius: 3px; transition: width .6s; }
      .at-bar.run i { background-image: linear-gradient(90deg, rgba(255,255,255,.0), rgba(255,255,255,.25), rgba(255,255,255,.0)); background-size: 40px 100%; animation: at-shine 1.4s linear infinite; background-color: #4fc3f7; }
      .at-bar b { position: absolute; top: 0; bottom: 0; width: 2px; background: #ffc107; }
      @keyframes at-shine { from { background-position: -40px 0; } to { background-position: 160px 0; } }
      nav .autotag-tab, nav .scout-tab, #sp-mobile-nav .sp-nav-btn { position: relative; }
      .sp-prog { position: absolute; left: 0; bottom: 0; height: 3px; background: #4fc3f7; border-radius: 2px; pointer-events: none; transition: width .6s; max-width: 100%; }
      #sp-sync-note { position: fixed; left: 12px; bottom: 12px; z-index: 99999; max-width: min(420px, calc(100vw - 24px)); background: #1e1e1e; border: 1px solid #555; color: #ddd; border-radius: 8px; padding: 8px 12px; font-size: 12px; line-height: 1.4; box-shadow: 0 4px 20px rgba(0,0,0,.7); cursor: pointer; display: none; }
      #sp-sync-note.warn { border-color: #f44336; background: #3a1a1a; color: #ffb4a8; }
      .at-chip-v { font-size: 11px; padding: 0 7px; border-radius: 9px; border: 1px solid #444; white-space: nowrap; }
      .at-chip-v.usable { color: #81c784; border-color: #2e5b31; } .at-chip-v.review_only { color: #9ed8f0; border-color: #1d4e63; } .at-chip-v.hopeless { color: #ef9a9a; border-color: #6b2b2b; }
      .at-frames { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid #333; margin-top: 10px; padding-top: 10px; font-size: 13px; }
      .at-frames select { background: #1e1e1e; border: 1px solid #444; border-radius: 6px; color: #ddd; padding: 3px 6px; }
      .at-run-sched { display: flex; align-items: center; gap: 8px; font-size: 13px; border-top: 1px solid #333; padding-top: 10px; }
      .at-run-sched select { background: #1e1e1e; border: 1px solid #444; border-radius: 6px; color: #ddd; padding: 2px 4px; }
      #at-picker { position: absolute; top: 52px; right: 12px; z-index: 20; width: min(340px, calc(100% - 24px)); max-height: 70%; overflow: auto; background: #1e1e1e; border: 1px solid #555; border-radius: 8px; padding: 10px; box-shadow: 0 4px 20px rgba(0,0,0,.7); }
      .at-picker-head { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
      .at-picker-list { max-height: 300px; overflow: auto; margin: 8px 0; }
      .at-picker-row { display: flex; align-items: center; gap: 8px; padding: 4px 2px; font-size: 13px; cursor: pointer; }
      .at-picker-row .at-note { margin-left: auto; }
      .at-picker-foot { display: flex; align-items: center; gap: 8px; }
      .at-user { position: absolute; top: 6px; right: 6px; z-index: 5; max-width: 85%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: rgba(0,0,0,.7); color: #ddd; border-radius: 8px; padding: 1px 7px; font-size: 11px; }
      #autotag-view .thumb-tools { top: 30px; }
      .at-btn.unsure:hover { color: #ffc107; border-color: #ffc107; }
      .at-actions { display: flex; gap: 6px; }
      .at-btn { flex: 1; border: 1px solid #444; background: #1e1e1e; color: #ccc; border-radius: 6px; padding: 7px 0; font-size: 16px; line-height: 1; cursor: pointer; min-height: 34px; }
      .at-btn.accept:hover { color: #4caf50; border-color: #4caf50; }
      .at-btn.reject:hover { color: #f44336; border-color: #f44336; }
      .at-btn:disabled { opacity: .4; cursor: default; }
      .at-note { font-size: 11px; color: #777; text-align: center; }
      #log-view { display: none; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      #log-head { display: flex; align-items: center; gap: 12px; padding: 12px 18px 10px; flex-shrink: 0; border-bottom: 1px solid #333; }
      .log-status { font-size: 12px; color: #888; display: flex; align-items: center; gap: 6px; min-width: 0; }
      .log-status::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: #666; flex-shrink: 0; }
      .log-status.ok::before { background: #4caf50; }
      .log-status.error { color: #ff8a80; }
      .log-status.error::before { background: #f44336; }
      .log-status.paused::before { background: #e5c07b; }
      .log-controls { margin-left: auto; display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .log-filter { width: 150px; height: 24px; padding: 0 8px; background: #1e1e1e; border: 1px solid #444; border-radius: 12px; color: #ddd; font-size: 12px; outline: none; }
      .log-btn { background: rgba(255,255,255,.06); border: 1px solid #444; color: #999; border-radius: 12px; padding: 2px 10px; font-size: 12px; line-height: 18px; cursor: pointer; }
      .log-btn:hover { background: rgba(255,255,255,.14); color: #fff; }
      .log-btn.on { background: rgba(255,255,255,.18); border-color: #888; color: #fff; }
      .log-level.lvl-warn.on { color: #e5c07b; border-color: #e5c07b; }
      .log-level.lvl-error.on { color: #ff6b6b; border-color: #ff6b6b; }
      #log-body { flex: 1; overflow-y: auto; padding: 8px 18px 14px; background: #121212; font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      .log-line { white-space: pre-wrap; overflow-wrap: anywhere; color: #c8c8c8; }
      .log-line.lvl-warn { color: #e5c07b; }
      .log-line.lvl-error { color: #ff6b6b; }
      .log-line.log-marker { color: #777; font-style: italic; }
      .log-ts { color: #6d6d6d; margin-right: 10px; }
      #sessions-menu {
        position: fixed; z-index: 10000; width: 300px; max-height: 70vh;
        display: flex; flex-direction: column; overflow: hidden;
        background: #1e1e1e; border: 1px solid #444; border-radius: 8px;
        box-shadow: 0 8px 28px rgba(0,0,0,.6); color: #ddd; font-size: 13px;
      }
      .sessions-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-bottom: 1px solid #333; font-weight: 600; }
      .sessions-new { background: rgba(255,255,255,.08); border: 1px solid #444; color: #ccc; border-radius: 12px; padding: 2px 10px; font-size: 12px; cursor: pointer; }
      .sessions-new:hover { background: rgba(255,255,255,.16); color: #fff; }
      .sessions-list { overflow-y: auto; padding: 4px 0; }
      .sessions-empty { padding: 14px 12px; color: #888; line-height: 1.4; }
      .sessions-row { display: flex; align-items: center; gap: 6px; padding: 7px 12px; cursor: pointer; }
      .sessions-row:hover { background: #2a2a2a; }
      .sessions-row.current { background: #262626; box-shadow: inset 3px 0 0 var(--active, #d7d7d7); }
      .sessions-info { flex: 1; min-width: 0; }
      .sessions-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sessions-meta { font-size: 11px; color: #888; margin-top: 2px; }
      .sessions-act { background: none; border: none; color: #888; cursor: pointer; font-size: 13px; padding: 2px 5px; border-radius: 4px; }
      .sessions-act:hover { color: #fff; background: rgba(255,255,255,.12); }
      .sp-author-link { cursor: pointer; pointer-events: auto !important; }
      .sp-author-link:hover { color: #fff; text-decoration: underline; }
      #author-view { display: none; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      #author-view-header { display: flex; align-items: baseline; gap: 10px; padding: 14px 18px 10px; flex-shrink: 0; border-bottom: 1px solid #333; }
      .grid-controls { display: flex; align-items: center; gap: 8px; align-self: center; }
      .grid-playall { background: rgba(255,255,255,.08); border: 1px solid #444; color: #ccc; border-radius: 12px; padding: 1px 10px; font-size: 12px; line-height: 18px; cursor: pointer; }
      .grid-playall:hover { background: rgba(255,255,255,.16); color: #fff; }
      .grid-playall.on { background: rgba(255,255,255,.2); border-color: #888; color: #fff; }
      .grid-sort { display: inline-flex; flex-shrink: 0; border: 1px solid #444; border-radius: 12px; overflow: hidden; }
      .grid-sort-btn { background: transparent; border: none; border-left: 1px solid #444; color: #999; font-size: 12px; line-height: 22px; padding: 0 9px; cursor: pointer; white-space: nowrap; }
      .grid-sort-btn:first-child { border-left: none; }
      .grid-sort-btn:hover { background: rgba(255,255,255,.1); color: #fff; }
      .grid-sort-btn.on { background: rgba(255,255,255,.2); color: #fff; }
      .grid-size { width: 110px; height: 16px; margin: 0; accent-color: #aaa; cursor: pointer; }
      .preview-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
      .stars-grid-cover.is-playing::after { display: none; }
      .preview-cover.sel { outline: 3px solid #4fc3f7; outline-offset: -3px; }
      .preview-cover.sel::before { content: '✓'; position: absolute; top: 6px; left: 6px; z-index: 5; width: 22px; height: 22px; line-height: 22px; text-align: center; border-radius: 50%; background: #4fc3f7; color: #000; font-weight: 800; font-size: 14px; pointer-events: none; }
      #sel-bar { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 3000; display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: rgba(28,28,28,.96); border: 1px solid #444; border-radius: 22px; box-shadow: 0 6px 24px rgba(0,0,0,.5); color: #ddd; font-size: 13px; }
      #sel-bar button { background: #2c2c2c; border: 1px solid #444; color: #eee; border-radius: 14px; padding: 4px 12px; font-size: 13px; cursor: pointer; }
      #sel-bar button:hover { background: #3a3a3a; }
      .player-slide.needs-tap::after {
        content: '▶'; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
        width: 64px; height: 64px; border-radius: 50%; background: rgba(0,0,0,.55); color: #fff;
        font-size: 28px; line-height: 64px; text-align: center; pointer-events: none;
      }
      .author-view-close { display: none; margin-left: auto; background: none; border: none; color: #ccc; font-size: 18px; cursor: pointer; padding: 0 4px; }
      #author-grid { flex: 1; overflow-y: auto; padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; align-content: start; }
      .author-empty { color: #777; font-size: 14px; grid-column: 1 / -1; }
      #author-view .stars-grid-remove, #author-view .stars-grid-add-group { opacity: 1; }
      .thumb-tools {
        position: absolute; right: 6px; top: 6px; z-index: 4;
        display: flex; flex-direction: column; align-items: center;
        gap: calc(var(--tool, 28px) * 0.25);
      }
      .thumb-tool {
        width: var(--tool, 28px); height: var(--tool, 28px); padding: 0;
        border: none; border-radius: 50%; background: rgba(0,0,0,.62); color: #ddd;
        font-size: calc(var(--tool, 28px) * 0.52); line-height: 1; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 1px 5px rgba(0,0,0,.5); opacity: 0;
        transition: opacity .1s, background .1s, color .1s;
      }
      .thumb-tool svg { width: 62%; height: 62%; }
      .stars-grid-remove.stars-grid-x { right: auto; left: 4px; }
      .stars-grid-cover:hover .thumb-tool, .thumb-tool.on, .thumb-tool.braces-on { opacity: 1; }
      .thumb-tool:hover { background: rgba(0,0,0,.9); color: #fff; }
      .thumb-star.on { color: gold; }
      .thumb-hide svg { width: 58%; height: 58%; }
      .overlay-hide-btn, .player-hide-btn, .overlay-gen-btn { color: #fff; }
      #sp-hidden-mgr { position: fixed; inset: 0; z-index: 100000; background: rgba(0,0,0,.94); display: flex; flex-direction: column; color: #ddd; }
      #sp-hidden-mgr .hm-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid #444; flex-wrap: wrap; }
      #sp-hidden-mgr .hm-title { font-size: 18px; font-weight: 600; flex: 1; min-width: 140px; }
      #sp-hidden-mgr .hm-grid { flex: 1; overflow: auto; padding: 14px; display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 12px; align-content: start; }
      #sp-hidden-mgr .hm-card { background: #222; border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
      #sp-hidden-mgr .hm-card img { width: 100%; aspect-ratio: 9 / 16; object-fit: cover; background: #111; display: block; }
      #sp-hidden-mgr .hm-card .set-btn { margin: 6px; }
      #sp-hidden-mgr .hm-note { grid-column: 1 / -1; color: #aaa; font-size: 13px; padding: 4px 2px; }
      .thumb-star.super, .overlay-star-btn.super, .player-star-btn.super { color: #4fc3f7; }
      .thumb-star.origin svg, .overlay-star-btn.origin svg, .player-star-btn.origin svg { filter: drop-shadow(0 0 4px rgba(255,255,255,.55)); }
      .thumb-star.super svg, .overlay-star-btn.super svg, .player-star-btn.super svg { filter: drop-shadow(0 0 4px rgba(79,195,247,.7)); }
      .overlay-star-btn.super svg { width: 24px; height: 24px; }
      .thumb-star, .overlay-star-btn, .player-star-btn { -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
      .stars-super-item .stars-group-name { color: #8fd8ff; }
      .follow-card { position: relative; }
      .follow-card.is-super { background: #2e3a43; box-shadow: 0 0 0 2px #4fc3f7, 0 0 16px rgba(79,195,247,.35); }
      .follow-card.is-super:hover { background: #34444f; }
      .follow-super { position: absolute; top: 8px; right: 8px; line-height: 0; filter: drop-shadow(0 0 4px rgba(79,195,247,.7)); }
      .follow-card.is-super .follow-name { color: #bfe9ff; }
      .stars-filter-super svg { width: 18px; height: 18px; }
      .thumb-lvl { font-size: calc(var(--tool, 28px) * 0.36); font-weight: 700; letter-spacing: -.5px; }
      .thumb-lvl.on { color: #fe2c55; }
      .thumb-tool.braces-on { color: #4fc3f7; }
      @media (hover: none) { .thumb-tool { opacity: .9; } }
      @media (max-width: 768px) {
        #autotag-view, #scout-view { position: fixed; inset: 0; bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px)); z-index: 500; background: #0d0d0d; }
        #autotag-grid, #scout-grid { grid-template-columns: repeat(2, 1fr); gap: 8px; padding: 8px; }
        .scout-status { padding: 8px 10px; }
        #autotag-head, #scout-head { padding: 8px 10px; }
        #scout-head .stars-main-title { display: none; }      /* the tab bar already says it; leaves room for Grid and Refresh */
        #author-view { position: fixed; inset: 0; bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px)); z-index: 3500; background: #0d0d0d; }
        .author-view-close { display: none; }   /* swipe right (or the browser's back) closes the page */
        /* the controls (play, size, sort buttons) get their own row under the title */
        #author-view-header { flex-wrap: wrap; align-items: center; row-gap: 6px; }
        #author-view-header .author-view-close { order: 1; margin-left: auto; }
        #author-view-header .grid-controls { order: 2; flex: 0 0 100%; }
        #author-view-header .stars-main-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #author-view-header .stars-main-count, #author-view-header .grid-controls { flex-shrink: 0; }
        #author-grid { grid-template-columns: repeat(2, 1fr); gap: 8px; padding: 8px; }
      }



      /* ── Settings page ── */
      #settings-view { display: none; flex-direction: column; flex: 1; min-height: 0; overflow-y: auto; }
      .set-wrap { width: 100%; max-width: 640px; box-sizing: border-box; padding: 18px 22px 40px; }
      .set-head { display: flex; align-items: baseline; gap: 12px; }
      .set-head h2 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
      .set-back { display: none; background: none; border: none; color: #8ab4f8; font-size: 16px; padding: 0; cursor: pointer; }
      .set-section { margin-top: 22px; padding-top: 16px; border-top: 1px solid #444; }
      .set-section h3 { margin: 0 0 6px; font-size: 14px; font-weight: 700; color: #eee; text-transform: uppercase; letter-spacing: .5px; }
      .set-note { margin: 0 0 10px; font-size: 13px; line-height: 1.5; color: #aaa; }
      .set-input { width: 100%; box-sizing: border-box; background: #444; border: 1px solid #303030; border-radius: 6px; color: #eee; font-size: 15px; padding: 9px 10px; outline: none; }
      .set-input:focus { border-color: #888; }
      .set-input.bad { border-color: #c55; }
      .set-try { display: flex; gap: 8px; margin-top: 12px; }
      .set-try-input { flex: 1; }
      .set-status { margin-top: 6px; font-size: 12px; color: #aaa; min-height: 16px; }
      .set-input.bad + .set-status { color: #e88; }
      .set-preview { margin-top: 2px; font-size: 12px; color: #888; word-break: break-all; }
      .set-facts > div { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; font-size: 14px; border-bottom: 1px solid #3c3c3c; color: #bbb; }
      .set-facts b { color: #eee; font-weight: 600; }
      .set-check { display: flex; align-items: flex-start; gap: 10px; margin: 0 0 12px; font-size: 14px; color: #ccc; line-height: 1.4; cursor: pointer; }
      .set-check input { margin-top: 3px; width: 18px; height: 18px; flex-shrink: 0; }
      .author-super { display: inline-block; margin-left: 6px; vertical-align: -3px; line-height: 0; }
      .set-btn { background: rgba(255,255,255,.1); border: 1px solid #555; border-radius: 8px; color: #ddd; padding: 8px 14px; font-size: 14px; cursor: pointer; }
      .set-btn:hover { background: rgba(255,255,255,.18); }
      .list-gear { display: none; background: none; border: none; color: #ddd; padding: 2px; cursor: pointer; }

      /* ── Library ── */
      .lib-ico { flex-shrink: 0; opacity: .75; }
      .lib-path { display: flex; align-items: center; gap: 4px; margin: 10px 18px 0; padding: 4px 6px; background: rgba(0,0,0,.22); border: 1px solid #3c3c3c; border-radius: 9px; flex-shrink: 0; min-width: 0; }
      .lib-path-btn { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 30px; background: none; border: none; color: #ccc; border-radius: 6px; cursor: pointer; flex-shrink: 0; }
      .lib-path-btn:hover:not(:disabled) { background: rgba(255,255,255,.14); color: #fff; }
      .lib-path-btn:disabled { opacity: .3; cursor: default; }
      .lib-path-crumbs { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; font-size: 14px; padding: 0 8px; margin-left: 4px; border-left: 1px solid #444; scrollbar-width: none; }
      .jf-place + .jf-place { border-top: 1px solid #383838; padding-top: 10px; }
      .jf-more { display: block; margin: 0 0 12px; }
      .lib-crumb-btn { background: none; border: none; color: #8ab4f8; font: inherit; padding: 0 2px; cursor: pointer; }
      .lib-crumb-btn:hover { text-decoration: underline; }
      .lib-crumb-sep { color: #777; margin: 0 5px; }
      .lib-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
      .lib-actions { display: flex; flex-wrap: nowrap; gap: 8px; }
      #list-view-header.lib-header { padding-top: 10px; }
      .lib-filter-btn { display: inline-flex; align-items: center; gap: 6px; }
      .lib-filter-btn[aria-expanded="true"] { background: rgba(255,255,255,.24); }
      .lib-pin { width: auto; padding: 0 10px; font-size: 12px; }
      .lib-pin.on { color: #8ab4f8; }
      .lib-filter { flex-shrink: 0; max-height: 42vh; overflow-y: auto; margin: 10px 18px 0; padding: 4px 12px 12px; background: rgba(0,0,0,.22); border: 1px solid #3c3c3c; border-radius: 9px; }
      .lib-filter .lib-side-find { display: block; margin: 8px 0 0; width: 220px; max-width: 100%; box-sizing: border-box; }
      .lib-filter-head { font-size: 12px; color: #999; margin: 9px 0 5px; }
      .lib-filter-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .lib-opt { background: rgba(255,255,255,.08); border: 1px solid #444; color: #ddd; border-radius: 12px; font-size: 12px; padding: 3px 10px; cursor: pointer; }
      .lib-opt:hover { background: rgba(255,255,255,.18); }
      .lib-opt.on { background: #24506a; border-color: #4fc3f7; color: #fff; }
      .lib-opt.dim { opacity: .5; }
      .lib-opt-n { margin-left: 6px; color: #aaa; font-size: 11px; }
      .lib-goto { display: flex; align-items: center; justify-content: space-between; margin: 4px 12px 2px; padding: 6px 10px; background: #2a2a2a; border: 1px solid #444; border-radius: 6px; color: #aaa; font-size: 13px; cursor: pointer; flex-shrink: 0; }
      .lib-goto:hover { border-color: #777; color: #ddd; }
      .lib-goto-key { font-size: 11px; color: #888; }
      .lib-side-fold { background: none; border: none; color: inherit; font: inherit; letter-spacing: inherit; text-transform: inherit; padding: 0; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
      .lib-side-fold:hover { color: #ccc; }
      .lib-row.at { background: rgba(255,255,255,.2); }
      .lib-row .lib-tag-n { max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-menu-head { color: #999; font-size: 11px; padding: 8px 10px 2px; border-top: 1px solid #3f3f3f; margin-top: 4px; }
      .lib-add-btn { padding: 4px 11px; font-size: 12px; border-radius: 12px; }
      .lib-add-btn.on { background: #4fc3f7; border-color: #4fc3f7; color: #000; }
      .lib-chips { display: contents; }
      .lib-folder-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 8px 18px 0; flex-shrink: 0; }
      .lib-folder-note { font-size: 12px; color: #999; }
      .lib-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #ccc; cursor: pointer; }
      .lib-warn { margin: 8px 18px 0; padding: 7px 12px; background: #4a3512; color: #f3d9a4; border-radius: 6px; font-size: 13px; }
      .lib-chip { background: rgba(255,255,255,.12); border: 1px solid #555; color: #eee; border-radius: 12px; font-size: 12px; padding: 3px 10px; cursor: pointer; }
      .lib-chip:hover, .lib-chip.on { background: rgba(255,255,255,.24); }
      .lib-link { background: none; border: none; color: #8ab4f8; font: inherit; font-size: 13px; padding: 0; cursor: pointer; }
      .lib-link:hover { text-decoration: underline; }
      .lib-link.pad { text-align: left; padding: 6px 14px; font-size: 12px; }
      .lib-node { display: contents; }
      .lib-node-row { grid-column: 1 / -1; margin-block: -4px; display: flex; align-items: center; gap: 10px; min-width: 0; margin-left: calc(var(--depth, 0) * 22px); background: rgba(255,255,255,.06); border-radius: 8px; padding-right: 10px; }
      .lib-node-row:hover { background: rgba(255,255,255,.11); }
      .lib-node-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 9px; background: none; border: none; color: #ddd; font-size: 14px; text-align: left; padding: 9px 10px; cursor: pointer; }
      .lib-node-arrow { width: 12px; color: #999; font-size: 12px; flex-shrink: 0; }
      .lib-node-icon { display: inline-flex; color: #aaa; flex-shrink: 0; }
      .lib-node-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-node-count { color: #999; font-size: 12px; flex-shrink: 0; }
      .lib-node-more { grid-column: 1 / -1; padding: 2px 0 8px; }
      .lib-subs { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
      .lib-sub { display: flex; align-items: center; gap: 10px; min-width: 0; text-align: left; background: rgba(255,255,255,.07); border: 1px solid transparent; border-radius: 8px; color: #ddd; padding: 9px 12px; cursor: pointer; }
      .lib-sub:hover { background: rgba(255,255,255,.14); }
      .lib-sub.more { justify-content: center; color: #8ab4f8; font-size: 13px; }
      .lib-sub-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
      .lib-sub-name { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-sub-count { font-size: 11px; color: #999; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-synced { color: #6fcf97; line-height: 0; flex-shrink: 0; }
      .lib-out .stars-grid-cover img, .lib-out .preview-video { opacity: .55; }
      .lib-card-row { display: flex; align-items: center; gap: 6px; min-height: 20px; }
      .lib-card-row .stars-grid-author { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-add-user { background: none; border: none; color: #888; font-size: 12px; padding: 0; cursor: pointer; }
      .lib-add-user:hover { color: #ccc; }
      .lib-more, .lib-add-one { background: none; border: none; color: #aaa; font-size: 15px; line-height: 1; padding: 2px 6px; cursor: pointer; border-radius: 6px; }
      .lib-more { margin-left: auto; }
      .lib-more:hover { background: rgba(255,255,255,.14); color: #fff; }
      .lib-add-one { font-size: 12px; background: #2e7d4f; color: #fff; padding: 4px 8px; margin-left: auto; }
      .lib-add-one + .lib-more { margin-left: 0; }
      .lib-side-head { display: flex; justify-content: space-between; align-items: center; padding: 14px 14px 5px; font-size: 11px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase; color: #8c8c8c; }
      .lib-side-head:first-child { padding-top: 6px; }
      .lib-tag-more { background: none; border: none; color: #888; font-size: 14px; line-height: 1; padding: 2px 4px; cursor: pointer; flex-shrink: 0; }
      .lib-tag-more:hover { color: #fff; }
      .lib-found { outline: 3px solid #8ab4f8; outline-offset: 3px; border-radius: 8px; }
      .overlay-more-btn { font-size: 22px; line-height: 1; }
      .jf-row { flex-wrap: wrap; margin-bottom: 8px; }
      .jf-label { flex: 0 0 210px; color: #ccc; font-size: 14px; }
      .jf-row .set-input { flex: 1 1 220px; min-width: 0; }
      .jf-item { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid #383838; font-size: 14px; }
      .jf-item-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .jf-item-note { color: #999; font-size: 12px; margin-top: 2px; }
      .lib-side-add { background: none; border: none; color: #8ab4f8; font-size: 12px; padding: 0; cursor: pointer; }
      .lib-side-row { justify-content: flex-start; gap: 8px; padding: 6px 14px; }
      .lib-side-row:focus-visible { outline: 2px solid #8ab4f8; outline-offset: -2px; }
      .lib-side-row.drop { background: #1d4d63; color: #fff; }
      #lib-sidebar .stars-group-count { color: #999; }
      .lib-twist { background: none; border: none; color: #999; width: 18px; font-size: 11px; padding: 2px 0; cursor: pointer; flex-shrink: 0; }
      .lib-side-find { margin: 2px 12px 6px; background: #2a2a2a; border: 1px solid #444; border-radius: 5px; color: #ddd; font-size: 13px; padding: 5px 8px; outline: none; }
      .lib-side-find:focus { border-color: #888; }
      .lib-dirs { margin-bottom: 10px; }
      .lib-dir-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; font-size: 13px; color: #ccc; word-break: break-all; }
      .lib-dir-row span { flex: 1; min-width: 0; }
      .lib-scan { align-items: center; margin-top: 12px; flex-wrap: wrap; }
      .set-check .lib-scan-min { width: 74px; height: auto; margin: 0; }
      #sp-lib-modal { position: fixed; inset: 0; z-index: 100000; background: rgba(0,0,0,.6); display: flex; align-items: center; justify-content: center; }
      .lib-modal { width: min(440px, calc(100vw - 24px)); max-height: min(760px, calc(100vh - 40px)); display: flex; flex-direction: column; background: #262626; border: 1px solid #4a4a4a; border-radius: 12px; color: #ddd; box-shadow: 0 16px 60px rgba(0,0,0,.6); }
      .lib-modal.wide { width: min(640px, calc(100vw - 24px)); }
      .lib-modal-head { display: flex; align-items: center; padding: 14px 16px 6px; }
      .lib-modal-title { flex: 1; font-size: 17px; font-weight: 600; }
      .lib-x { background: none; border: none; color: #aaa; font-size: 16px; padding: 6px; cursor: pointer; }
      .lib-modal-body { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 10px; padding: 6px 16px 16px; }
      .lib-modal-body .set-input { flex-shrink: 0; }
      .lib-modal-body .set-note { margin: 0; }
      .lib-modal-foot { display: flex; justify-content: flex-end; align-items: center; gap: 10px; }
      .lib-modal-foot .set-status { flex: 1; margin: 0; }
      .lib-go:not(:disabled) { background: #2e7d4f; border-color: #3a9b63; color: #fff; }
      .lib-go:disabled { opacity: .5; cursor: default; }
      .lib-quick, .lib-crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 14px; word-break: break-all; }
      .lib-crumbs { gap: 0; }
      .lib-crumbs > .lib-link { margin-left: auto; padding-left: 12px; }
      .lib-list { flex: 1 1 240px; min-height: 120px; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
      .lib-row { display: flex; align-items: center; gap: 10px; text-align: left; background: rgba(255,255,255,.05); border: none; border-radius: 6px; color: #ddd; padding: 9px 12px; font-size: 14px; cursor: pointer; flex-shrink: 0; }
      .lib-row > span:first-of-type { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .lib-row:hover { background: rgba(255,255,255,.14); }
      .lib-how { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .lib-how-opt { display: flex; gap: 8px; align-items: flex-start; padding: 10px; border: 1px solid #4a4a4a; border-radius: 8px; cursor: pointer; font-size: 12px; color: #aaa; line-height: 1.4; }
      .lib-how-opt:has(input:checked) { border-color: #3a9b63; background: rgba(46,125,79,.18); }
      .lib-how-opt b { display: block; color: #eee; font-size: 14px; }
      .lib-tag-list, .lib-sug { overflow: auto; display: flex; flex-direction: column; gap: 2px; min-height: 0; }
      .lib-tag-list { flex: 1 1 280px; }
      .lib-tag, .lib-sug-row { display: flex; align-items: center; gap: 10px; background: none; border: none; color: #ddd; text-align: left; font-size: 14px; padding: 8px; border-radius: 6px; cursor: pointer; flex-shrink: 0; }
      .lib-tag:hover, .lib-sug-row:hover { background: rgba(255,255,255,.1); }
      .lib-sug-row { justify-content: space-between; }
      .lib-tag-box { width: 18px; height: 18px; line-height: 17px; text-align: center; border: 1px solid #777; border-radius: 4px; font-size: 12px; font-weight: 800; box-sizing: border-box; flex-shrink: 0; }
      .lib-tag.on .lib-tag-box, .lib-tag.some .lib-tag-box { background: #4fc3f7; border-color: #4fc3f7; color: #000; }
      .lib-tag-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lib-tag-n { font-size: 12px; color: #999; flex-shrink: 0; }
      .lib-tag.new { color: #8ab4f8; }
      .lib-tag-nums { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
      .lib-tag-nums .stars-lvl-btn { min-width: 32px; }
      #sp-lib-menu { position: fixed; z-index: 100001; min-width: 180px; background: #2b2b2b; border: 1px solid #4a4a4a; border-radius: 8px; padding: 5px; box-shadow: 0 10px 34px rgba(0,0,0,.6); display: flex; flex-direction: column; }
      .lib-menu-item { background: none; border: none; color: #ddd; text-align: left; font-size: 13px; padding: 8px 10px; border-radius: 5px; cursor: pointer; }
      .lib-menu-item:hover { background: rgba(255,255,255,.12); }
      #sel-bar [hidden] { display: none; }

      /* ── Library pages (Likes, Favorites, Following) ── */
      #list-view { display: none; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      #list-view-header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 14px 18px 10px; flex-shrink: 0; border-bottom: 1px solid #333; }
      #list-view-header .stars-main-title { margin-right: 2px; }
      .list-seg { display: none; }
      .list-seg-btn, .list-scope-btn { background: rgba(255,255,255,.08); border: none; color: #bbb; padding: 4px 11px; font-size: 12px; cursor: pointer; }
      .list-seg-btn.on, .list-scope-btn.on { background: rgba(255,255,255,.22); color: #fff; }
      .list-scope { display: inline-flex; border-radius: 12px; overflow: hidden; border: 1px solid #444; }
      .list-seg { border-radius: 14px; overflow: hidden; border: 1px solid #444; }
      .list-search { flex: 1 1 160px; max-width: 280px; min-width: 120px; background: #444; border: 1px solid #303030; border-radius: 5px; color: #ddd; font-size: 14px; padding: 4px 8px; outline: none; }
      #list-grid { flex: 1; overflow-y: auto; padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; align-content: start; }
      #list-grid.follow-grid { grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); }
      .follow-card { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 3px; padding: 16px 10px 14px; background: #3a3a3a; border-radius: 10px; cursor: pointer; transition: background .12s; min-width: 0; }
      .follow-card:hover { background: #444; }
      .follow-card.no-videos { opacity: .6; }
      .follow-avatar { position: relative; width: 84px; height: 84px; border-radius: 50%; overflow: hidden; background: #555; color: #ddd; font-size: 32px; font-weight: 700; display: flex; align-items: center; justify-content: center; margin-bottom: 6px; }
      .follow-avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
      .follow-name { font-size: 14px; font-weight: 600; color: #eee; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .follow-sub { font-size: 12px; color: #999; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .follow-stats { font-size: 11px; color: #777; }

      /* ── Stars view ── */
      #stars-view { display:none; flex-direction:row; flex:1; min-height:0; overflow:hidden; }
      #lib-sidebar { width:240px !important; }
      #stars-sidebar, #lib-sidebar { width:200px; flex-shrink:0; background:#1a1a1a; border-right:1px solid #3a3a3a; display:flex; flex-direction:column; overflow-y:auto; padding:8px 0; }
      .grid-sentinel { grid-column: 1 / -1; height: 1px; }
      .stars-sidebar-divider { border:none; border-top:1px solid #3a3a3a; margin:6px 0; }
      .stars-group-item { display:flex; align-items:center; justify-content:space-between; padding:7px 14px; cursor:pointer; font-size:13px; transition:background .1s; gap:6px; }
      .stars-group-item:hover { background:#262626; }
      .stars-group-item.dim { opacity:.45; }
      #lib-layout { display:flex; flex:1; min-height:0; position:relative; }
      #lib-main { flex:1; min-width:0; display:flex; flex-direction:column; min-height:0; }
      .lib-side-note { padding:8px 14px; font-size:12px; color:#777; line-height:1.4; }
      .stars-group-item.active { background:#2e2e2e; color:var(--active,#d7d7d7); }
      .stars-group-name { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .stars-group-count { font-size:11px; color:#666; flex-shrink:0; }
      .stars-group-item.active .stars-group-count { color:#999; }
      .stars-group-row { display:flex; align-items:center; gap:2px; padding-right:6px; }
      .stars-group-row .stars-group-item { flex:1; min-width:0; }
      .stars-group-action { background:none; border:none; color:#555; cursor:pointer; font-size:13px; padding:4px 3px; transition:color .1s; flex-shrink:0; }
      .stars-group-action:hover { color:#aaa; }
      .stars-group-delete:hover { color:#e55; }
      #stars-new-group-btn { margin:8px 10px 4px; padding:6px 10px; background:none; border:1px dashed #444; border-radius:5px; color:#666; cursor:pointer; font-size:12px; transition:border-color .15s,color .15s; text-align:left; }
      #stars-new-group-btn:hover { border-color:#777; color:#aaa; }
      #stars-group-sort { margin:4px 10px 8px; padding:4px 6px; background:#1e1e1e; border:1px solid #3a3a3a; border-radius:4px; color:#888; font-size:11px; cursor:pointer; width:calc(100% - 20px); }
      #stars-group-sort:hover { border-color:#666; color:#ccc; }
      .stars-inline-form { display:flex; align-items:center; gap:4px; padding:6px 8px; margin:4px 8px; }
      .stars-inline-input { flex:1; min-width:0; background:#2a2a2a; border:1px solid #555; border-radius:4px; color:#ddd; font-size:12px; padding:4px 6px; outline:none; }
      .stars-inline-input:focus { border-color:#888; }
      .stars-inline-confirm { background:none; border:none; cursor:pointer; font-size:13px; padding:2px 4px; color:#6c6; }
      .stars-inline-cancel  { background:none; border:none; cursor:pointer; font-size:13px; padding:2px 4px; color:#c66; }
      #stars-main { flex:1; display:flex; flex-direction:column; overflow:hidden; }
      #stars-main-header { display:flex; align-items:baseline; gap:10px; padding:14px 18px 10px; flex-shrink:0; border-bottom:1px solid #333; }
      #stars-mobile-header { display: none; }
      .stars-main-title { font-size:16px; font-weight:600; }
      .stars-main-count { font-size:12px; color:#666; }
      #stars-grid { flex:1; overflow-y:auto; padding:14px 18px; display:grid; grid-template-columns:repeat(auto-fill,minmax(110px,1fr)); gap:14px; align-content:start; }
      #stars-empty { grid-column:1/-1; text-align:center; color:#555; padding:48px 20px; font-size:14px; line-height:1.8; }
      .stars-grid-card { display:flex; flex-direction:column; gap:4px; }
      .stars-grid-cover { position:relative; aspect-ratio:9/16; overflow:hidden; border-radius:5px; background:#2a2a2a; cursor:pointer; }
      .stars-grid-cover img { width:100%; height:100%; object-fit:cover; display:block; transition:filter .15s; }
      .stars-grid-cover:hover img { filter:brightness(.7); }
      .stars-grid-cover::after { content:'▶'; position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); color:#fff; font-size:26px; opacity:0; pointer-events:none; transition:opacity .15s; text-shadow:0 1px 6px rgba(0,0,0,.9); }
      .stars-grid-cover:hover::after { opacity:1; }
      .stars-grid-remove { position:absolute; top:4px; right:4px; background:rgba(0,0,0,.65); border:none; border-radius:50%; color:#bbb; width:20px; height:20px; font-size:10px; cursor:pointer; display:flex; align-items:center; justify-content:center; opacity:0; transition:opacity .1s,background .1s; padding:0; }
      .stars-grid-cover:hover .stars-grid-remove { opacity:1; }
      .stars-grid-remove:hover { background:rgba(180,0,0,.8); color:#fff; }
      .stars-grid-add-group { position:absolute; top:4px; left:4px; background:rgba(0,0,0,.65); border:none; border-radius:50%; color:#bbb; width:20px; height:20px; font-size:14px; cursor:pointer; display:flex; align-items:center; justify-content:center; opacity:0; transition:opacity .1s,background .1s; padding:0; line-height:1; }
      .stars-grid-cover:hover .stars-grid-add-group { opacity:1; }
      .stars-grid-add-group:hover { background:rgba(0,100,200,.7); color:#fff; }
      .stars-grid-author { font-size:11px; color:#999; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .stars-grid-desc   { font-size:11px; color:#666; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

      /* ── Group picker popup ── */
      #stars-group-picker {
        position:fixed; z-index:9999; background:#252525; border:1px solid #555;
        border-radius:8px; box-shadow:0 4px 20px rgba(0,0,0,.7);
        display:flex; flex-direction:column; min-width:180px; max-height:320px; overflow:hidden;
      }
      .grp-picker-list { overflow-y:auto; max-height:220px; display:flex; flex-direction:column; gap:1px; padding:4px 0; }
      .grp-picker-empty { padding:8px 14px; font-size:12px; color:#555; }
      .grp-picker-row { display:flex; align-items:center; gap:8px; padding:6px 12px; font-size:13px; cursor:pointer; color:#ccc; border-radius:0; }
      .grp-picker-row:hover { background:#333; }
      .grp-picker-name { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .grp-picker-count { font-size:11px; color:#666; flex-shrink:0; }
      .grp-picker-new-row { border-top:1px solid #333; padding:6px 8px; flex-shrink:0; }
      .grp-picker-add-btn { background:none; border:none; color:#888; font-size:12px; cursor:pointer; padding:2px 4px; width:100%; text-align:left; }
      .grp-picker-add-btn:hover { color:#ccc; }
      .grp-picker-inp { display:flex; gap:4px; align-items:center; }
      .grp-picker-inp input { flex:1; background:#1a1a1a; border:1px solid #444; border-radius:4px; color:#ccc; font-size:12px; padding:4px 6px; outline:none; }
      .grp-picker-ok { background:#333; border:none; border-radius:4px; color:#aaa; cursor:pointer; font-size:13px; padding:3px 7px; }
      .grp-picker-ok:hover { background:#444; color:#fff; }

      /* ── Level picker popup ── */
      #level-picker {
        position:fixed; z-index:9999; background:#252525; border:1px solid #555;
        border-radius:8px; padding:6px; box-shadow:0 4px 20px rgba(0,0,0,.7);
        display:grid; grid-template-columns:repeat(2,1fr); gap:4px;
      }
      .lvl-picker-btn {
        background:#1e1e1e; border:1px solid #3a3a3a; border-radius:4px;
        color:#bbb; font-size:12px; font-weight:700; padding:5px 10px;
        cursor:pointer; transition:background .1s, color .1s;
      }
      .lvl-picker-btn:hover { background:#2a2a2a; color:#fff; }
      .lvl-picker-btn.cur   { background:#fe2c55; border-color:#fe2c55; color:#fff; }

      /* ── Overlay lvl button ── */
      .overlay-lvl-btn { font-size:11px; font-weight:700; letter-spacing:.5px; }

      /* ── Stars sidebar lvl numbered filter ── */
      #stars-lvl-grid {
        display:grid; grid-template-columns:repeat(4,1fr); gap:4px;
        padding:2px 6px 8px;
      }
      .stars-lvl-btn {
        background:#1e1e1e; border:1px solid #3a3a3a; border-radius:4px;
        color:#bbb; font-size:12px; font-weight:600; padding:4px 0;
        cursor:pointer; transition:background .1s, color .1s, border-color .1s;
      }
      .stars-lvl-btn:hover  { background:#2a2a2a; color:#fff; }
      .stars-lvl-btn.active { background:#fe2c55; border-color:#fe2c55; color:#fff; }

      /* ── Lvl groups main-area cards ── */
      #stars-grid:has(.stars-lvl-group-card) { grid-template-columns: repeat(auto-fill, minmax(130px,1fr)); }
      .stars-lvl-group-card {
        position:relative; aspect-ratio:9/16; border-radius:8px; overflow:hidden;
        cursor:pointer; background:#1a1a1a; transition:transform .15s;
      }
      .stars-lvl-group-card:hover { transform:scale(1.03); }
      .stars-lvl-group-img { width:100%; height:100%; object-fit:cover; display:block; }
      .stars-lvl-group-badge {
        position:absolute; bottom:28px; left:0; right:0; text-align:center;
        font-size:32px; font-weight:900; color:#fff;
        text-shadow:0 2px 8px rgba(0,0,0,1);
      }
      .stars-lvl-group-count {
        position:absolute; bottom:8px; left:0; right:0; text-align:center;
        font-size:11px; font-weight:600; color:rgba(255,255,255,.8);
        text-shadow:0 1px 4px rgba(0,0,0,.9);
      }

      /* ── Video overlay (unified player) ── */
      #video-overlay {
        position: fixed; inset: 0; z-index: 4000;
        background: rgba(6,6,8,.82);
        -webkit-backdrop-filter: blur(22px) saturate(1.2); backdrop-filter: blur(22px) saturate(1.2);
        display: flex; align-items: center; justify-content: center;
        cursor: default; outline: none;
      }
      #video-overlay.idle { cursor: none; }
      #video-overlay.idle .ov-fade { opacity: 0; pointer-events: none; }
      .ov-fade { transition: opacity .25s; }
      /* the stage is sized in JS to the video's own shape; this is only the first guess */
      #video-overlay-content {
        position: relative; width: 38vh; height: 68vh; max-width: 100%; max-height: 100%;
        display: flex; align-items: center; justify-content: center;
        background: #000; border-radius: 14px; overflow: hidden;
        box-shadow: 0 24px 80px rgba(0,0,0,.65), 0 0 0 1px rgba(255,255,255,.08);
      }
      .overlay-video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }
      .overlay-topbar {
        position: absolute; top: 0; left: 0; right: 0; z-index: 10; height: 56px; padding: 0 16px;
        display: flex; align-items: center; justify-content: space-between; pointer-events: none;
      }
      .overlay-topbar .overlay-counter { font-size: 13px; font-weight: 500; letter-spacing: .3px; color: rgba(255,255,255,.65); font-variant-numeric: tabular-nums; }
      .overlay-tools { display: flex; gap: 8px; pointer-events: auto; }
      .overlay-tool, .overlay-arrow, .overlay-ctrl-btn {
        background: rgba(30,30,34,.55); border: 1px solid rgba(255,255,255,.12); color: #e8e8ec;
        -webkit-backdrop-filter: blur(14px) saturate(1.4); backdrop-filter: blur(14px) saturate(1.4);
        cursor: pointer; display: flex; align-items: center; justify-content: center;
        transition: background .15s, transform .12s, opacity .25s; pointer-events: auto;
      }
      .overlay-tool { width: 38px; height: 38px; border-radius: 12px; }
      .overlay-tool:hover, .overlay-arrow:hover:not(:disabled), .overlay-ctrl-btn:hover { background: rgba(70,70,78,.7); }
      .overlay-close:hover { background: rgba(200,60,60,.75); }
      .overlay-arrow {
        position: absolute; z-index: 10; top: 50%; width: 48px; height: 48px; margin-top: -24px; border-radius: 50%;
      }
      .overlay-arrow-prev { left: 18px; }
      .overlay-arrow-next { right: 18px; }
      .overlay-arrow:disabled { opacity: .2; cursor: default; }
      .overlay-controls-layer { position: absolute; inset: 0; pointer-events: none; }
      .overlay-controls-layer::after {
        content: ''; position: absolute; bottom: 0; left: 0; right: 0;
        height: 130px; background: linear-gradient(transparent, rgba(0,0,0,.65));
        pointer-events: none; z-index: 0;
      }
      .overlay-right-center {
        position: absolute; right: 12px; top: 50%; transform: translateY(-50%); z-index: 2;
        display: flex; flex-direction: column; gap: 8px; align-items: center; pointer-events: auto;
      }
      .overlay-ctrl-btn { width: 42px; height: 42px; border-radius: 14px; font-size: 18px; box-shadow: 0 4px 14px rgba(0,0,0,.35); }
      .overlay-ctrl-btn:hover { transform: scale(1.06); }
      .overlay-star-btn.active { color: gold; }
      .overlay-meta { position: absolute; bottom: 30px; left: 18px; z-index: 2; max-width: calc(100% - 100px); pointer-events: none; }
      .overlay-author { font-size: 14px; font-weight: 600; color: #fff; text-shadow: 0 1px 4px rgba(0,0,0,.9); margin-bottom: 4px; pointer-events: auto; }
      .overlay-caption {
        font-size: 12.5px; color: rgba(255,255,255,.88); text-shadow: 0 1px 3px rgba(0,0,0,.8);
        line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
      }
      .overlay-seek { position: absolute; left: 0; right: 0; bottom: 0; height: 22px; z-index: 3; cursor: pointer; pointer-events: auto; touch-action: none; }
      .overlay-seek-track { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: rgba(255,255,255,.25); transition: height .12s; }
      .overlay-seek:hover .overlay-seek-track, .overlay-seek.scrubbing .overlay-seek-track { height: 7px; }
      .overlay-seek-fill { height: 100%; width: 0; background: #fff; }
      .overlay-seek-time {
        position: absolute; right: 12px; bottom: 12px; font-size: 11px; font-variant-numeric: tabular-nums; color: rgba(255,255,255,.85);
        text-shadow: 0 1px 3px rgba(0,0,0,.9); opacity: 0; transition: opacity .15s; pointer-events: none;
      }
      .overlay-seek:hover .overlay-seek-time, .overlay-seek.scrubbing .overlay-seek-time { opacity: 1; }

      @media (max-width: 768px) {
        #video-overlay { bottom: var(--sp-nav-base, 56px); } /* above bottom nav */
        #video-overlay-content { border-radius: 0; }
        .overlay-arrow { display: none; }
      }

      #player-title-group { flex: 1; display: flex; align-items: baseline; gap: 10px; justify-content: center; }
      #player-title { font-size: 15px; font-weight: 600; }
      #player-counter { font-size: 12px; color: #666; }
      .player-video { width: 100%; height: 100%; object-fit: contain; display: block; }
      .player-controls { position: absolute; inset: 0; pointer-events: none; }
      .player-right-center {
        position: absolute; right: 14px; top: 50%; transform: translateY(-50%);
        display: flex; flex-direction: column; gap: 12px;
        pointer-events: auto; align-items: center;
      }
      .player-ctrl-btn {
        background: rgba(0,0,0,.6); border: none; border-radius: 50%;
        color: #ddd; width: 46px; height: 46px; font-size: 20px;
        cursor: pointer; display: flex; align-items: center; justify-content: center;
        transition: background .15s, transform .1s; pointer-events: auto;
        box-shadow: 0 2px 8px rgba(0,0,0,.5);
      }
      .player-ctrl-btn:hover { background: rgba(0,0,0,.85); transform: scale(1.08); }
      .player-star-btn.active { color: gold; }
      .player-lvl-btn { font-size: 11px; font-weight: 700; letter-spacing: .5px; }
      .player-lvl-btn.active { color: #fe2c55; }
      .player-author {
        position: absolute; bottom: 32px; left: 14px;
        font-size: 14px; font-weight: 600; pointer-events: none;
        text-shadow: 0 1px 4px rgba(0,0,0,.9); color: #fff;
        max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .player-caption {
        position: absolute; bottom: 14px; left: 14px;
        font-size: 12px; color: rgba(255,255,255,.85); pointer-events: none;
        text-shadow: 0 1px 3px rgba(0,0,0,.8);
        max-width: 55%; line-height: 1.4;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
      }
      .player-mute-btn { position: absolute; bottom: 10px; right: 10px; pointer-events: auto; }



      /* ── Mobile scroll-snap feed ── */
      #player-feed {
        flex: 1; overflow-y: scroll; overflow-x: hidden;
        scroll-snap-type: y mandatory;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior-y: contain;
      }
      .player-slide {
        /* height set via JS after layout; scroll-snap handles full-view snapping */
        scroll-snap-align: start; scroll-snap-stop: always;
        position: relative; background: #000; overflow: hidden;
        flex-shrink: 0;
      }

      /* ── Responsive / mobile ── */

      /* Tablets and small desktops: tighten the star panel */
      @media (max-width: 768px) {
        /* Slightly bigger touch targets */
        .player-ctrl-btn { width: 52px; height: 52px; font-size: 22px; }
        /* Stars: hide sidebar, show compact mobile header instead */
        #stars-view { flex-direction: column; }
        #stars-sidebar { display: none !important; }
        #lib-sidebar { display: none; position: absolute; left: 0; top: 0; bottom: 0; width: 82% !important; max-width: 320px; z-index: 6; box-shadow: 6px 0 24px rgba(0,0,0,.6); }
        #lib-sidebar.open { display: flex; }
        #stars-main-header { display: none !important; }
        #stars-grid { padding: 10px 12px; gap: 10px; }
        /* ── Mobile stars: title-only header ── */
        #stars-main { position: relative; overflow: hidden; }
        #stars-mobile-header {
          display: flex; flex-direction: column; gap: 0;
          flex-shrink: 0; z-index: 10;
          padding: 12px 14px 10px;
          background: rgba(13,13,13,0.97);
          box-shadow: 0 2px 16px rgba(0,0,0,0.5);
          pointer-events: none; user-select: none;
        }
        #stars-mobile-header > :first-child { display: flex; align-items: center; }
        #stars-mobile-title {
          display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;
          pointer-events: none;
        }
        #stars-mobile-title .stars-main-title {
          font-size: 18px; font-weight: 700; color: #fff;
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        #stars-mobile-title .stars-main-count { font-size: 12px; color: #666; flex-shrink: 0; }
        #stars-mobile-header .grid-controls { pointer-events: auto; flex-shrink: 0; }
        #stars-mobile-header > :first-child { flex-wrap: wrap; row-gap: 6px; }
        #stars-mobile-title { flex: 1 1 100%; }
        .grid-size { width: 56px; }
        .grid-controls { gap: 5px; }
        .grid-sort-btn { font-size: 11px; padding: 0 6px; }

        /* ── Filter buttons: fixed bottom-right stack (like player controls) ── */
        #stars-mobile-filters {
          position: fixed;
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px) + 16px);
          right: 14px;
          display: flex; flex-direction: column; gap: 10px;
          z-index: 210; pointer-events: auto;
          align-items: center;
        }
        .stars-filter-btn {
          width: 42px; height: 42px;
          background: rgba(20,20,20,0.82); border: 1px solid rgba(80,80,80,0.5);
          border-radius: 50%; color: #aaa; cursor: pointer;
          font-size: 18px; font-weight: 700; line-height: 1;
          display: flex; align-items: center; justify-content: center;
          backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
          transition: color .15s, border-color .15s, background .15s;
          flex-shrink: 0; padding: 0;
        }
        .stars-filter-btn.active { color: #fff; border-color: rgba(255,255,255,0.6); background: rgba(60,60,60,0.92); }
        .stars-filter-btn.stars-filter-thumb-up.active  { color: #4caf50; border-color: #4caf50; }
        .stars-filter-btn.stars-filter-thumb-down.active { color: #f44336; border-color: #f44336; }

        /* ── Group picker: bottom sheet ── */
        #stars-mobile-groups-wrap {
          position: fixed;
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px));
          left: 0; right: 0;
          max-height: 52vh;
          overflow-y: auto; -webkit-overflow-scrolling: touch;
          background: rgba(13,13,13,0.97);
          padding: 14px 14px 18px;
          z-index: 209; border-top: 1px solid #2a2a2a;
          pointer-events: auto; scrollbar-width: none;
        }
        #stars-mobile-groups-wrap::-webkit-scrollbar { display: none; }
        #stars-mobile-groups { display: flex; flex-wrap: wrap; gap: 8px; }
        .stars-mobile-group-pill {
          background: rgba(35,35,35,0.9); border: 1px solid rgba(70,70,70,0.6);
          border-radius: 20px; color: #888; cursor: pointer; padding: 5px 13px;
          font-size: 12px; white-space: nowrap;
          transition: color .15s, border-color .15s, background .15s;
        }
        .stars-mobile-group-pill.active { color: #fff; border-color: rgba(255,255,255,0.5); background: rgba(55,55,55,0.95); }
        /* ── Lvl number strip ── */
        #stars-mobile-lvl-strip {
          display: flex; gap: 6px; overflow-x: auto; padding: 8px 0 6px;
          scrollbar-width: none; pointer-events: auto; flex-shrink: 0;
        }
        #stars-mobile-lvl-strip::-webkit-scrollbar { display: none; }
        .stars-filter-lvl-num {
          min-width: 34px; padding: 5px 8px; font-size: 13px; border-radius: 8px;
        }

        /* ── Recents grid (mobile) ── */
        #recents-grid-view {
          position: fixed; inset: 0;
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px));
          z-index: 500; background: #0d0d0d;
          flex-direction: column; overflow-y: auto;
          -webkit-overflow-scrolling: touch;
        }
        #recents-grid {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 2px; padding: 2px;
        }
        .recents-card { position: relative; }
        /* reuse stars-grid-cover for the cover wrapper */
        .recents-cover-wrap { border-radius: 0; }
        /* always show star + group buttons on mobile (no hover) */
        .recents-cover-wrap .stars-grid-remove,
        .recents-cover-wrap .stars-grid-add-group { opacity: 0.8 !important; }
        .recents-star-btn { font-size: 13px !important; }
        .recents-star-active { color: #ffe234 !important; }
        #recents-grid-loading {
          flex: 1; display: flex; align-items: center; justify-content: center;
          color: #555; font-size: 15px;
        }
        /* ── Recents: stats button (bottom-right, like stars filters) ── */
        #recents-stats-btn {
          position: fixed;
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px) + 16px);
          right: 14px; z-index: 210;
          width: 42px; height: 42px; border-radius: 50%;
          background: rgba(20,20,20,0.82); border: 1px solid rgba(80,80,80,0.5);
          color: #fff; font-size: 18px; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
        }
        /* ── Recents: stats bottom sheet ── */
        #recents-stats-overlay {
          position: fixed;
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px));
          left: 0; right: 0;
          background: rgba(13,13,13,0.97);
          padding: 14px 16px 18px; z-index: 209;
          border-top: 1px solid #2a2a2a;
          font-size: 14px; display: none;
          pointer-events: auto;
        }
        #recents-stats-overlay.recents-stats-open { display: block; }


        /* ── Mobile player: fixed full-screen view (display toggled via JS) ── */
        #player-view {
          position: fixed; inset: 0; bottom: 72px; z-index: 3000;
          background: #0d0d0d; flex-direction: column;
          /* display controlled entirely by JS (style.display = 'flex' / 'none') */
        }
        #player-view-loading {
          flex: 1; display: flex; align-items: center; justify-content: center;
          color: #666; font-size: 15px;
        }
        #player-view-header {
          display: flex; align-items: center; gap: 10px;
          padding: 8px 12px; background: #1a1a1a;
          border-bottom: 1px solid #2a2a2a; flex-shrink: 0;
        }
        #player-view-back {
          background: none; border: 1px solid #444; border-radius: 4px;
          color: #ccc; cursor: pointer; padding: 5px 10px; font-size: 13px;
        }
        #player-view #player-counter { font-size: 12px; color: #666; flex: 1; text-align: center; }
        #player-view #player-feed { flex: 1; min-height: 0; }

        /* ── Collapse header on mobile; nav is position:fixed so escapes overflow:hidden ── */
        header {
          height: 0 !important; min-height: 0 !important;
          padding: 0 !important; margin: 0 !important;
          border: none !important; background: transparent !important;
          overflow: hidden !important;
        }

        /* ── Prevent text selection during swipes ── */
        #sp-mobile-nav, #player-view, #stars-view,
        .sp-nav-btn, #stars-mobile-header {
          user-select: none; -webkit-user-select: none;
        }

        /* ── The top nav is replaced by the bottom bar on phones ── */
        nav { display: none !important; }

        /* ── Custom bottom nav bar ── */
        #sp-mobile-nav {
          position: fixed; bottom: 0; left: 0; right: 0; z-index: 600;
          background: #1a1a1a; border-top: 1px solid #2a2a2a;
          display: flex; height: 72px; align-items: stretch;
          padding-bottom: 10px; box-sizing: border-box;
        }
        .sp-nav-btn {
          flex: 1; display: flex; flex-direction: column; align-items: center;
          justify-content: center; gap: 3px; background: none; border: none;
          color: #555; font-size: 10px; cursor: pointer;
          border-top: 3px solid transparent; transition: color .15s;
          padding: 5px 4px 3px;
        }
        .sp-nav-btn.sp-active { color: #fff; border-top-color: #fff; }
        .sp-nav-btn svg { flex-shrink: 0; }

        /* Push all page content above the fixed bottom nav */
        body { padding-bottom: var(--sp-nav-base, 56px) !important; }
        /* Stars view: fixed full-screen overlay (avoids dead space from header parent) */
        #stars-view {
          position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important;
          bottom: 72px !important; max-height: none !important; z-index: 500;
        }







      }

      /* Phones: star panel and toggle sit above the bottom nav */
      @media (max-width: 480px) {
        /* Smaller grid min so more columns fit */
        #stars-grid { grid-template-columns: repeat(auto-fill, minmax(85px, 1fr)); }

        .player-controls { display: none; }    /* hide per-slide controls */
        #player-overlay-controls {              /* single fixed controls layer */
          position: absolute; inset: 0; pointer-events: none; z-index: 10;
        }
        #player-overlay-controls .player-right-center {
          position: absolute; right: 10px; bottom: 120px;
          top: auto; transform: none;
          display: flex; flex-direction: column; gap: 10px;
          pointer-events: auto; align-items: center;
        }
        #player-overlay-controls .player-ctrl-btn {
          width: 41px; height: 41px; font-size: 18px;
        }
        #player-overlay-controls .player-author {
          position: absolute; bottom: 32px; left: 12px;
          font-size: 13px; font-weight: 600; pointer-events: none;
          text-shadow: 0 1px 4px rgba(0,0,0,.9); color: #fff;
          max-width: 58%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        #player-overlay-controls .player-caption {
          position: absolute; bottom: 14px; left: 12px;
          font-size: 11px; color: rgba(255,255,255,.85); pointer-events: none;
          text-shadow: 0 1px 3px rgba(0,0,0,.8);
          max-width: 58%; line-height: 1.4;
          display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
        }
        #player-overlay-controls .player-mute-btn {
          position: absolute; bottom: 14px; right: 10px;
          pointer-events: auto; width: 41px; height: 41px; font-size: 18px;
        }
        #player-overlay-controls .player-overlay-close {
          position: absolute; top: 10px; right: 10px;
          pointer-events: auto; width: 36px; height: 36px; font-size: 18px;
          background: rgba(0,0,0,0.45); border: none; color: #fff;
          border-radius: 50%; display: flex; align-items: center; justify-content: center;
        }
        #player-overlay-controls .player-thumb-up.active  { color: #4caf50; }
        #player-overlay-controls .player-thumb-down.active { color: #f44336; }

        /* Safe area inset for iPhone home indicator */
        #sp-mobile-nav {
          padding-bottom: calc(15px + var(--sp-safe-b, 0px)) !important;
          height: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px)) !important;
        }
        body { padding-bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px)) !important; }
        #stars-view {
          bottom: calc(var(--sp-nav-base, 56px) + var(--sp-safe-b, 0px)) !important;
        }
      }

      /* Very small phones: 2-col star panel grid */
      @media (max-width: 360px) {
      }

      #sp-devinfo { position: fixed; left: 8px; right: 8px; top: calc(env(safe-area-inset-top, 0px) + 40px); z-index: 99999;
        background: rgba(20,20,20,.97); color: #fff; border: 1px solid #555; border-radius: 10px; padding: 10px 12px; font-size: 12px; }
      #sp-devinfo pre { margin: 6px 0; font: 10px/1.45 monospace; white-space: pre-wrap; word-break: break-all; color: #cfe; }
      #sp-devinfo button { background: #fff; color: #000; border: none; border-radius: 8px; padding: 6px 14px; font-weight: 700; }
      #sp-crash { position: fixed; left: 8px; right: 8px; top: calc(env(safe-area-inset-top, 0px) + 8px); z-index: 99999;
        background: #3a1010; color: #fff; border: 1px solid #a33; border-radius: 10px; padding: 10px 12px; font-size: 12px; }
      #sp-crash pre { margin: 6px 0; max-height: 40vh; overflow: auto; font: 10px/1.35 monospace; white-space: pre-wrap; color: #fcc; }
      #sp-crash button { background: #fff; color: #000; border: none; border-radius: 8px; padding: 6px 14px; font-weight: 700; }
        /* ── tagging: button, sheet, radial, toast ── */
        #player-view #player-overlay-controls .player-tag-btn { -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; touch-action: none; }
        #player-view #player-overlay-controls .player-tag-btn.active { color: #4fc3f7; }
        .sp-sheet-back { position: absolute; inset: 0; z-index: 40; background: rgba(0,0,0,.25); }
        .sp-sheet {
          position: absolute; left: 0; right: 0; bottom: 0; z-index: 41; height: min(52%, 430px);
          display: flex; flex-direction: column; background: rgba(24,24,24,.96);
          -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
          border-radius: 16px 16px 0 0; box-shadow: 0 -6px 24px rgba(0,0,0,.5);
          animation: sp-sheet-up .18s ease-out;
        }
        @keyframes sp-sheet-up { from { transform: translateY(100%); } to { transform: translateY(0); } }
        .sp-sheet-grab { padding: 10px 0 6px; display: flex; justify-content: center; touch-action: none; }
        .sp-sheet-grab span { width: 38px; height: 5px; border-radius: 3px; background: rgba(255,255,255,.3); }
        .sp-sheet-search {
          margin: 2px 14px 10px; padding: 9px 12px; border-radius: 10px; border: none; outline: none;
          background: rgba(255,255,255,.1); color: #fff; font-size: 16px;
        }
        .sp-sheet-chips { flex: 1; overflow-y: auto; padding: 0 14px 14px; display: flex; flex-wrap: wrap; gap: 8px; align-content: flex-start; -webkit-overflow-scrolling: touch; }
        .sp-chip { background: rgba(255,255,255,.12); color: #fff; border: none; border-radius: 18px; padding: 8px 14px; font-size: 14px; }
        .sp-chip.on { background: #fff; color: #000; font-weight: 700; }
        .sp-chip.new { background: none; border: 1px dashed rgba(255,255,255,.5); }
        .sp-sheet-empty { color: rgba(255,255,255,.6); font-size: 14px; padding: 8px 2px; }
        .sp-radial { position: absolute; inset: 0; z-index: 45; background: rgba(0,0,0,.45); pointer-events: none; }
        .sp-radial-item {
          position: absolute; transform: translate(-100%, -50%); max-width: 62%;
          padding: 8px 14px; border-radius: 18px; background: rgba(40,40,40,.95); color: #fff;
          font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
          border: 1px solid rgba(255,255,255,.18); transition: transform .08s, background .08s;
        }
        .sp-radial-item.on { border-color: #fff; }
        .sp-radial-item.more { color: rgba(255,255,255,.75); }
        .sp-radial-item.hot { background: #fff; color: #000; transform: translate(-100%, -50%) scale(1.12); }
        #sp-toast {
          position: fixed; left: 50%; transform: translateX(-50%); z-index: 99998;
          bottom: calc(var(--sp-nav-h, 77px) + 18px); display: flex; align-items: center; gap: 12px;
          background: rgba(30,30,30,.96); color: #fff; padding: 9px 14px; border-radius: 20px; font-size: 14px;
          max-width: 86vw;
        }
        #sp-toast span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #sp-toast button { background: none; border: none; color: #4fc3f7; font-weight: 700; font-size: 14px; }

      /* ═══ PHONE UI v2: edge-to-edge feed, white icon buttons, seek bar above the tab bar ═══ */
      .sp-seek { display: none; }
      @media (max-width: 768px) {
        :root {
          --sp-nav-base: 56px;
          --sp-safe-b: max(0px, calc(env(safe-area-inset-bottom, 0px) - 18px));   /* icons sit down into the home-bar zone */
          --sp-nav-h: calc(var(--sp-nav-base) + var(--sp-safe-b, 0px));
          --sp-top: env(safe-area-inset-top, 0px);
        }
        html, body { background: #000; }

        /* tab bar: black, white icons, the active tab full white */
        #sp-mobile-nav {
          background: #000 !important; border-top: 1px solid rgba(255,255,255,.14) !important;
          height: var(--sp-nav-h) !important;
          padding-bottom: var(--sp-safe-b, 0px) !important;   /* icons sit low, right above the home bar */
        }
        .sp-nav-btn { color: rgba(255,255,255,.55); border-top: none !important; font-weight: 600; }
        .sp-nav-btn.sp-active { color: #fff; }
        .sp-nav-btn svg { width: 25px; height: 25px; }

        /* every full-screen view stops at the tab bar and keeps clear of the notch */
        #player-view { bottom: var(--sp-nav-h) !important; background: #000; }
        #author-view, #autotag-view, #scout-view, #recents-grid-view { bottom: var(--sp-nav-h) !important; padding-top: var(--sp-top); box-sizing: border-box; }
        #stars-view { bottom: var(--sp-nav-h) !important; padding-top: var(--sp-top) !important; box-sizing: border-box; }
        #author-view { border-left: 1px solid rgba(255,255,255,.08); }

        /* video fills the screen; only landscape clips letterbox */
        #player-feed { background: #000; }
        /* never crop or stretch: the video keeps its own aspect ratio, pinned to the very top of the screen */
        #player-view .player-video, #player-view .player-cover { object-fit: contain; object-position: center top; }
        #player-view .player-slide.sp-mid .player-video, #player-view .player-slide.sp-mid .player-cover { object-position: center center; }
        .player-cover { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 1; transition: opacity .12s; }
        .player-cover.gone { opacity: 0; }
        .player-slide.sp-paused::before {
          content: ''; position: absolute; top: 50%; left: 50%; z-index: 3;
          transform: translate(-30%, -50%); pointer-events: none;
          border-style: solid; border-width: 28px 0 28px 48px;
          border-color: transparent transparent transparent rgba(255,255,255,.8);
          filter: drop-shadow(0 2px 6px rgba(0,0,0,.5));
        }

        /* soft shade behind the white text and icons */
        #player-view #player-overlay-controls::before {
          content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 280px;
          background: linear-gradient(to top, rgba(0,0,0,.6), rgba(0,0,0,0)); pointer-events: none;
        }
        #player-view #player-overlay-controls::after {
          content: ''; position: absolute; left: 0; right: 0; top: 0; height: calc(var(--sp-top) + 90px);
          background: linear-gradient(to bottom, rgba(0,0,0,.4), rgba(0,0,0,0)); pointer-events: none;
        }

        /* action buttons: plain white icons, no circles */
        #player-view #player-overlay-controls .player-ctrl-btn {
          background: none !important; box-shadow: none !important; border-radius: 0;
          width: 48px; height: 48px; font-size: 32px; line-height: 1; color: #fff; padding: 0;
          filter: drop-shadow(0 1px 3px rgba(0,0,0,.65)); transform: none !important;
        }
        #player-view #player-overlay-controls .player-ctrl-btn svg { width: 32px; height: 32px; }
        #player-view #player-overlay-controls .player-lvl-btn { font-size: 17px; font-weight: 800; }
        #player-view #player-overlay-controls .player-star-btn.active { color: gold; }
        #player-view #player-overlay-controls .player-thumb-up.active { color: #4caf50; }
        #player-view #player-overlay-controls .player-thumb-down.active { color: #f44336; }
        #player-view #player-overlay-controls .player-lvl-btn.active { color: #fe2c55; }
        #player-view #player-overlay-controls .player-ctrl-btn.braces-on { color: #4fc3f7; }
        #player-view #player-overlay-controls .player-right-center {
          right: 6px; bottom: 30px; gap: 4px; z-index: 1;
        }
        /* mute is the first button of the right-hand column, above like */
        #player-view #player-overlay-controls .player-right-center .player-mute-btn {
          position: static; width: 48px; height: 48px;
        }
        #player-view #player-overlay-controls .player-right-center .player-mute-btn svg { width: 28px; height: 28px; }
        #player-view #player-overlay-controls .player-overlay-close {
          top: calc(var(--sp-top) + 8px); left: 6px; right: auto; width: 44px; height: 44px; font-size: 24px;
        }

        /* who and what, bottom-left like the reference */
        #player-view #player-overlay-controls .player-author {
          bottom: 70px; left: 14px; font-size: 17px; font-weight: 700; max-width: calc(100% - 90px);
        }
        #player-view #player-overlay-controls .player-caption {
          bottom: 22px; left: 14px; font-size: 14px; color: #fff; max-width: calc(100% - 90px);
        }

        /* seek bar: a hairline along the bottom that grows under the finger */
        .sp-seek {
          display: block; position: absolute; left: 0; right: 0; bottom: 0; height: 26px;
          z-index: 12; pointer-events: auto; touch-action: none; cursor: pointer;
        }
        .sp-seek-track { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: rgba(255,255,255,.28); transition: height .12s; }
        .sp-seek-fill { height: 100%; width: 0; background: #fff; }
        .sp-seek.scrubbing .sp-seek-track { height: 8px; }
        .sp-seek-time {
          position: absolute; left: 50%; bottom: 44px; transform: translateX(-50%);
          font-size: 13px; font-weight: 700; color: #fff; text-shadow: 0 1px 4px rgba(0,0,0,.8);
          opacity: 0; transition: opacity .12s; pointer-events: none;
        }
        .sp-seek.scrubbing .sp-seek-time { opacity: 1; }
        .sp-fan { position: fixed; inset: 0; z-index: 9000; background: rgba(0,0,0,.45); pointer-events: none; }
        .sp-fan-item {
          position: absolute; transform: translateY(-50%); padding: 10px 18px; border-radius: 20px;
          background: rgba(40,40,40,.96); color: #fff; font-size: 15px; white-space: nowrap;
          border: 1px solid rgba(255,255,255,.18); transition: transform .08s, background .08s;
        }
        .sp-fan-item.on { border-color: #fff; }
        .sp-fan.sticky, .sp-fan.sticky .sp-fan-item { pointer-events: auto; }
        .sp-fan-item:active { background: #fff; color: #000; }
        .sp-fan-item.hot { background: #fff; color: #000; transform: translateY(-50%) scale(1.1); }


        /* Settings on phones: a full-screen page above the tab bar, reached from the gear in the Library header */
        #settings-view { position: fixed; inset: 0; bottom: var(--sp-nav-h) !important; padding-top: var(--sp-top); box-sizing: border-box; z-index: 650; background: #0d0d0d; }
        .set-back { display: inline-block; }
        .set-wrap { max-width: none; padding: 14px 16px 40px; }
        .list-gear { display: block; margin-left: auto; order: 1; }
        .set-input { font-size: 16px; }

        /* Library pages on phones: a full-screen page above the tab bar */
        #list-view { position: fixed; inset: 0; bottom: var(--sp-nav-h) !important; padding-top: var(--sp-top); box-sizing: border-box; z-index: 500; background: #0d0d0d; }
        .list-seg { display: inline-flex; flex: 0 0 100%; order: 2; }
        .list-seg-btn { flex: 1; padding: 6px 4px; font-size: 13px; }
        #list-view-header .list-scope { order: 3; flex-wrap: nowrap; }
        #list-view-header .list-search { order: 4; flex: 1 1 100%; max-width: none; }
        #list-view-header .grid-controls { order: 5; flex: 0 0 100%; }
        #list-grid { grid-template-columns: repeat(2, 1fr); gap: 8px; padding: 8px; }
        #list-grid.follow-grid { grid-template-columns: repeat(2, 1fr); }
        .lib-header .lib-path { order: 0; flex: 1 1 0; margin: 0; }
        #list-view-header .lib-left { order: 3; flex: 1 1 0; }
        #list-view-header .lib-actions { order: 3; }
        .lib-folder-bar { padding: 8px 10px 0; }
        .lib-filter { margin: 8px 10px 0; }
        .lib-opt { padding: 7px 12px; font-size: 13px; }
        .lib-goto { padding: 11px 12px; }
        .lib-warn { margin: 8px 10px 0; }
        .lib-side-row { padding-top: 10px; padding-bottom: 10px; }
        .lib-twist { width: 30px; font-size: 14px; }
        .lib-side-find, .lib-modal .set-input { font-size: 16px; }
        .lib-subs { grid-template-columns: 1fr 1fr; }
        .lib-path-btn { width: 38px; height: 38px; }
        .lib-node-row { margin-left: calc(var(--depth, 0) * 12px); }
        .lib-node-main { padding: 12px 8px; }
        .lib-more { padding: 6px 10px; }
        #sp-lib-modal { align-items: flex-end; }
        .lib-modal, .lib-modal.wide { width: 100%; max-height: 86vh; border-radius: 14px 14px 0 0; padding-bottom: env(safe-area-inset-bottom, 0px); }
        .lib-how { grid-template-columns: 1fr; }
        #sel-bar { bottom: calc(var(--sp-nav-h, 56px) + 10px); width: calc(100vw - 20px); box-sizing: border-box; flex-wrap: wrap; justify-content: center; }
        #player-view .player-slide { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
        .sp-speed {
          position: absolute; top: calc(var(--sp-top, 0px) + 16px); left: 50%; transform: translateX(-50%); z-index: 7;
          background: rgba(0,0,0,.55); color: #fff; padding: 5px 14px; border-radius: 16px;
          font-size: 14px; font-weight: 700; pointer-events: none;
        }

        /* zoom a little so the video fills the screen, notch included */
        #player-view .player-slide.sp-fill .player-video, #player-view .player-slide.sp-fill .player-cover { object-fit: cover; object-position: center; }

        /* username over caption in one bottom-anchored box (no caption: the username sits at the bottom) */
        #player-view #player-overlay-controls .player-meta {
          position: absolute; left: 14px; bottom: 32px; max-width: calc(100% - 90px);
          display: flex; flex-direction: column; gap: 4px; pointer-events: none;
        }
        #player-view #player-overlay-controls .player-meta .player-author,
        #player-view #player-overlay-controls .player-meta .player-caption { position: static; max-width: 100%; }
        #player-view #player-overlay-controls .player-meta .player-caption:empty { display: none; }
        .sp-heart { position: absolute; z-index: 6; pointer-events: none; transform: translate(-50%, -50%); animation: sp-heart-pop .7s ease-out forwards; filter: drop-shadow(0 2px 8px rgba(0,0,0,.45)); }
        @keyframes sp-heart-pop {
          0% { transform: translate(-50%, -50%) scale(.3); opacity: 0; }
          25% { transform: translate(-50%, -50%) scale(1.15); opacity: 1; }
          70% { transform: translate(-50%, -62%) scale(1); opacity: 1; }
          100% { transform: translate(-50%, -85%) scale(1); opacity: 0; }
        }
      }
    `;
    document.head.appendChild(s);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // INIT
  // ═══════════════════════════════════════════════════════════════════════════

  function init() {
    injectStyles();

    function tryInject() {
      if (document.querySelector('nav .following')) {
        injectNavTabs();
        startObserving();
      } else {
        setTimeout(tryInject, 200);
      }
    }
    tryInject();
    window.addEventListener('hashchange', showLinked);
    setTimeout(showLinked, 600);
  }
  // http://kashibox/#v=<id> (the IINA plugin's "Show in kashibox"): goes to where that video is
  function showLinked() {
    const m = /^#v=(\d{6,25}|l[0-9a-f]{12})$/.exec(location.hash);
    if (!m) return;
    history.replaceState(history.state, '', location.pathname + location.search);
    if (isHidden(m[1])) { spToast('That video is hidden. See Settings, Hidden videos.'); return; }
    (LIB_ID.test(m[1]) ? loadLibrary(true) : archiveDbPromise()).then(() => showVideoFolder(m[1])).catch(() => spToast('That video could not be found.'));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

})();
