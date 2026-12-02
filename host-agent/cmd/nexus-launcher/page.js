(function () {
  var token = location.hash.slice(1);
  var THEMES = [['nexus', 'NEXUS', '#9b7cff'], ['geforce', 'GeForce NOW', '#76b900'], ['steam', 'Steam', '#66c0f4']];
  var $ = function (id) { return document.getElementById(id); };
  var state = null, draft = null, editing = false, timer;

  function api(method, path, body) {
    return fetch(path, { method: method, cache: 'no-store', headers: { 'content-type': 'application/json', 'x-nexus-token': token }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.status === 204 ? null : r.json(); });
  }
  function toast(text) {
    var t = $('toast'); t.textContent = text; t.classList.add('show');
    clearTimeout(timer); timer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function tile(app) {
    var b = el('button', 'tile'); b.type = 'button'; b.title = app.name;
    b.append(el('div', 'icon', (app.name.trim()[0] || '?').toUpperCase()), el('div', 'name', app.name));
    b.addEventListener('click', function () {
      b.classList.add('busy');
      api('POST', '/launch', { key: app.key })
        .then(function () { toast('Starting ' + app.name + '…'); }, function () { toast('Could not start ' + app.name); })
        .finally(function () { setTimeout(function () { b.classList.remove('busy'); }, 1500); });
    });
    return b;
  }

  function renderHome() {
    document.documentElement.dataset.theme = state.theme;
    $('grid').replaceChildren.apply($('grid'), state.shortcuts.map(tile));
    $('note').hidden = state.shortcuts.length > 0;
    $('note').textContent = 'No shortcuts yet. Click "Edit shortcuts" to pick some apps.';
  }

  function renderEditor() {
    document.documentElement.dataset.theme = draft.theme;
    var byKey = {}; state.apps.forEach(function (a) { byKey[a.key] = a; });
    $('themes').replaceChildren.apply($('themes'), THEMES.map(function (t) {
      var b = el('button', 'theme'); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(draft.theme === t[0]));
      var sw = el('span', 'sw'); sw.style.background = t[2]; b.append(sw, el('span', null, t[1]));
      b.addEventListener('click', function () { draft.theme = t[0]; renderEditor(); });
      return b;
    }));
    $('count').textContent = draft.keys.length + ' of ' + state.max + '. They show in this order.';
    $('chosen').replaceChildren.apply($('chosen'), draft.keys.length ? draft.keys.map(function (k, i) {
      var r = el('div', 'row'); r.append(el('span', null, byKey[k] ? byKey[k].name : k));
      [['↑', i === 0, function () { draft.keys.splice(i - 1, 0, draft.keys.splice(i, 1)[0]); }],
       ['↓', i === draft.keys.length - 1, function () { draft.keys.splice(i + 1, 0, draft.keys.splice(i, 1)[0]); }],
       ['✕', false, function () { draft.keys.splice(i, 1); }]].forEach(function (x) {
        var m = el('button', 'mini', x[0]); m.type = 'button'; m.disabled = x[1];
        m.setAttribute('aria-label', x[0] === '✕' ? 'Remove' : x[0] === '↑' ? 'Move up' : 'Move down');
        m.addEventListener('click', function () { x[2](); renderEditor(); }); r.append(m);
      });
      return r;
    }) : [el('p', null, 'None yet. Add apps from the list.')]);
    var q = $('search').value.trim().toLowerCase();
    var list = state.apps.filter(function (a) { return draft.keys.indexOf(a.key) < 0 && (!q || a.name.toLowerCase().indexOf(q) >= 0); });
    $('all').replaceChildren.apply($('all'), list.length ? list.map(function (a) {
      var r = el('div', 'row'); var n = el('span', null, a.name); r.append(n);
      if (a.folder) r.append(el('small', null, a.folder));
      var add = el('button', 'mini', '+'); add.type = 'button'; add.setAttribute('aria-label', 'Add ' + a.name);
      add.disabled = draft.keys.length >= state.max;
      add.addEventListener('click', function () { draft.keys.push(a.key); renderEditor(); });
      r.append(add); return r;
    }) : [el('p', null, state.apps.length ? 'No matches.' : 'No apps found.')]);
  }

  function setMode(edit) {
    editing = edit;
    $('home').hidden = edit; $('editor').hidden = !edit;
    var bar = $('bar'); bar.replaceChildren();
    if (edit) {
      draft = { theme: state.theme, keys: state.shortcuts.map(function (s) { return s.key; }) };
      var rescan = el('button', 'btn', 'Rescan'), cancel = el('button', 'btn', 'Cancel'), save = el('button', 'btn primary', 'Save');
      [rescan, cancel, save].forEach(function (b) { b.type = 'button'; bar.append(b); });
      rescan.addEventListener('click', function () { api('POST', '/refresh').then(function (s) { state = s; renderEditor(); toast('Found ' + s.apps.length + ' apps'); }); });
      cancel.addEventListener('click', function () { setMode(false); });
      save.addEventListener('click', function () {
        api('POST', '/settings', draft).then(function (s) { state = s; setMode(false); toast('Saved'); }, function () { toast('Could not save'); });
      });
      renderEditor();
    } else {
      var e = el('button', 'btn', 'Edit shortcuts'); e.type = 'button'; e.addEventListener('click', function () { setMode(true); }); bar.append(e);
      renderHome();
    }
  }

  $('search').addEventListener('input', function () { if (editing) renderEditor(); });
  function tick() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  tick(); setInterval(tick, 10000);
  api('GET', '/state').then(function (s) { state = s; setMode(s.shortcuts.length === 0); },
    function () { $('note').hidden = false; $('note').textContent = 'The launcher has stopped. Open NEXUS Launcher again.'; });
})();
