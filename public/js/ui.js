// Interacciones del rediseño: reloj de Madrid, menú móvil, buscador (Ctrl+K)
// y apertura del formulario de alta. Sin dependencias ni llamadas al servidor.
(function () {
  'use strict';

  // --- Reloj (Europe/Madrid) ---
  var timeEl = document.getElementById('clock-time');
  var dayEl = document.getElementById('clock-day');
  function tick() {
    if (!timeEl) return;
    var now = new Date();
    timeEl.textContent = new Intl.DateTimeFormat('es-ES', {
      timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit',
    }).format(now);
    if (dayEl) {
      dayEl.textContent = new Intl.DateTimeFormat('es-ES', {
        timeZone: 'Europe/Madrid', weekday: 'long', day: 'numeric', month: 'long',
      }).format(now);
    }
  }
  tick();
  setInterval(tick, 20000);

  // --- Menú lateral en móvil ---
  var side = document.getElementById('sidebar');
  var scrim = document.getElementById('scrim');
  var menuBtn = document.getElementById('menu-btn');
  function setMenu(open) {
    if (!side) return;
    side.classList.toggle('is-open', open);
    if (scrim) scrim.hidden = !open;
    if (menuBtn) menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.classList.toggle('no-scroll', open);
  }
  if (menuBtn) menuBtn.addEventListener('click', function () { setMenu(!side.classList.contains('is-open')); });
  if (scrim) scrim.addEventListener('click', function () { setMenu(false); });

  // --- Formulario «Nueva cuenta» (details#alta) ---
  function openAlta() {
    var alta = document.getElementById('alta');
    if (alta && alta.tagName === 'DETAILS') {
      alta.open = true;
      alta.scrollIntoView({ block: 'start' });
    }
  }
  if (location.hash === '#alta') openAlta();
  window.addEventListener('hashchange', function () { if (location.hash === '#alta') openAlta(); });

  // --- Buscador / paleta de comandos ---
  var layer = document.getElementById('palette');
  var input = document.getElementById('palette-q');
  var list = document.getElementById('palette-list');
  var dataEl = document.getElementById('palette-data');


  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('details.more-menu[open], details.filters-pop[open]').forEach(function (d) {
      d.removeAttribute('open');
    });
  });
  // --- Menús ⋯ / filtros y clic en la fila de cuenta ---
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.more-menu[open], details.filters-pop[open]').forEach(function (d) {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });
  document.addEventListener('click', function (e) {
    if (e.target.closest('a, button, details, form, input, select, summary, label, textarea')) return;
    var row = e.target.closest('tr.acc-row');
    if (!row) return;
    var href = row.getAttribute('data-href');
    if (href) location.href = href;
  });

  if (!layer || !input || !list || !dataEl) return;
  var data = {};
  try { data = JSON.parse(dataEl.textContent); } catch (e) { data = { links: [] }; }
  var items = [];
  var sel = 0;
  var lastFocus = null;

  function norm(s) { return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }

  function build(q) {
    var n = norm(q.trim());
    var out = [];
    (data.links || []).forEach(function (l) {
      if (!n || norm(l.label).indexOf(n) !== -1) out.push({ label: l.label, hint: 'Ir a', href: l.href });
    });
    if (data.newAccount && (!n || norm('nueva cuenta crear alta').indexOf(n) !== -1)) {
      out.unshift({ label: 'Nueva cuenta', hint: 'Acción', href: data.newAccount });
    }
    if (data.accounts && n) {
      out.push({ label: 'Buscar cuentas: «' + q.trim() + '»', hint: 'Cuentas', href: data.accounts + '?q=' + encodeURIComponent(q.trim()) });
    }
    return out;
  }

  function render() {
    items = build(input.value);
    if (sel >= items.length) sel = 0;
    list.innerHTML = '';
    if (!items.length) {
      var empty = document.createElement('li');
      empty.className = 'palette-empty';
      empty.textContent = 'Sin resultados';
      list.appendChild(empty);
      return;
    }
    items.forEach(function (it, i) {
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.href = it.href;
      a.className = 'palette-item' + (i === sel ? ' is-sel' : '');
      var b = document.createElement('b');
      b.textContent = it.label;
      var s = document.createElement('span');
      s.textContent = it.hint;
      a.appendChild(b);
      a.appendChild(s);
      a.addEventListener('mousemove', function () { sel = i; mark(); });
      li.appendChild(a);
      list.appendChild(li);
    });
  }
  function mark() {
    var nodes = list.querySelectorAll('.palette-item');
    nodes.forEach(function (n, i) { n.classList.toggle('is-sel', i === sel); });
  }
  function openPalette() {
    lastFocus = document.activeElement;
    layer.hidden = false;
    document.body.classList.add('no-scroll');
    input.value = '';
    sel = 0;
    render();
    input.focus();
  }
  function closePalette() {
    layer.hidden = true;
    document.body.classList.remove('no-scroll');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  document.querySelectorAll('[data-open-palette]').forEach(function (b) {
    b.addEventListener('click', function () { setMenu(false); openPalette(); });
  });
  layer.addEventListener('click', function (e) { if (e.target === layer) closePalette(); });
  input.addEventListener('input', function () { sel = 0; render(); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); mark(); }
    else if (e.key === 'Enter' && items[sel]) { e.preventDefault(); location.href = items[sel].href; }
  });
  document.addEventListener('keydown', function (e) {
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      layer.hidden ? openPalette() : closePalette();
    } else if (e.key === 'Escape') {
      if (!layer.hidden) closePalette();
      else setMenu(false);
    } else if (e.key === '/' && !typing && layer.hidden) {
      e.preventDefault();
      openPalette();
    }
  });
})();
