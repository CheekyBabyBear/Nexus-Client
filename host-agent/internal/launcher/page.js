(function () {
  var token = new URLSearchParams(location.search).get('t') || '';
  var grid = document.getElementById('grid');
  var note = document.getElementById('note');
  var toastEl = document.getElementById('toast');
  var last = '';
  var timer;

  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
  }

  function tile(app) {
    var b = document.createElement('button');
    b.className = 'tile';
    b.type = 'button';
    var i = document.createElement('div');
    i.className = 'icon';
    i.textContent = (app.name.trim()[0] || '?').toUpperCase();
    var n = document.createElement('div');
    n.className = 'name';
    n.textContent = app.name;
    b.title = app.name;
    b.append(i, n);
    b.addEventListener('click', function () {
      b.classList.add('busy');
      fetch('/launch', { method: 'POST', headers: { 'content-type': 'application/json', 'x-nexus-token': token }, body: JSON.stringify({ key: app.key }) })
        .then(function (r) { toast(r.ok ? 'Starting ' + app.name + '…' : 'Could not start ' + app.name); })
        .catch(function () { toast('Could not start ' + app.name); })
        .finally(function () { setTimeout(function () { b.classList.remove('busy'); }, 1500); });
    });
    return b;
  }

  function load() {
    fetch('/state?t=' + encodeURIComponent(token), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (s) {
        document.documentElement.dataset.theme = s.theme;
        var key = JSON.stringify(s.apps);
        if (key === last) return;
        last = key;
        grid.replaceChildren.apply(grid, s.apps.map(tile));
        note.hidden = s.apps.length > 0;
        note.textContent = 'No shortcuts yet. The PC owner picks them in NEXUS under My PCs > Launcher.';
      })
      .catch(function () { note.hidden = false; note.textContent = 'This session has ended.'; grid.replaceChildren(); last = ''; });
  }

  function tick() {
    document.getElementById('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  load(); tick();
  setInterval(load, 4000);
  setInterval(tick, 10000);
})();
