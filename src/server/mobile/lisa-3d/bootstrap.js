/* Optional controller. The server inserts this script only with the 3D flag. */
(function (root) {
  'use strict';
  var BASE = '/__codebuddy__/mobile/lisa-3d/';
  var KEY = 'codebuddy_mobile_lisa_3d';
  var wanted = false;
  var failed = false;
  var pending = false;
  var controller = null;
  var viewer = null;
  var failureStats = null;
  var timer = 0;
  var generation = 0;
  var loadingAt = 0;
  var readyAt = 0;
  var requestedAt = 0;
  var destroyed = false;
  try { wanted = localStorage.getItem(KEY) === 'true'; } catch (_err) { /* Optional preference. */ }
  var row = document.createElement('label');
  row.className = 'setting-row';
  row.htmlFor = 'lisa-3d-toggle';
  row.innerHTML = '<input id="lisa-3d-toggle" type="checkbox"> Lisa en 3D';
  var settings = document.querySelector('#settings-modal .modal-body');
  if (!settings) return;
  settings.insertBefore(row, settings.firstChild);
  var toggle = document.getElementById('lisa-3d-toggle');
  toggle.checked = wanted;

  var panel = document.createElement('section');
  panel.id = 'lisa-3d-panel';
  panel.className = 'lisa-3d-panel hidden';
  panel.setAttribute('aria-label', 'Lisa en 3D');
  panel.innerHTML = '<div class="lisa-3d-glow" aria-hidden="true"></div>' +
    '<canvas id="lisa-3d-canvas" aria-label="Lisa, modèle 3D animé"></canvas>' +
    '<div class="lisa-3d-toolbar"><span class="lisa-3d-title">Un moment avec Lisa</span>' +
    '<button type="button" class="btn touch" id="lisa-3d-zoom" aria-label="Rapprocher Lisa" aria-pressed="false">＋</button>' +
    '<button type="button" class="btn touch" id="lisa-3d-close" aria-label="Revenir en 2D">2D</button></div>' +
    '<p id="lisa-3d-caption" class="lisa-3d-caption" role="status">Lisa arrive…</p>';
  var chat = document.getElementById('chat-section');
  chat.insertBefore(panel, chat.firstChild);
  var caption = document.getElementById('lisa-3d-caption');
  var zoom = document.getElementById('lisa-3d-zoom');

  function state() {
    var mobile = root.CodeBuddyMobile && root.CodeBuddyMobile.state;
    return {
      visible: Boolean(mobile && mobile.connected && mobile.assistant === 'companion' && !chat.classList.contains('hidden') && !document.hidden),
      streaming: Boolean(mobile && mobile.streaming),
      assistant: mobile && mobile.assistant,
      playingAudio: mobile && mobile.playingAudio,
    };
  }
  function weakDevice() {
    return (navigator.deviceMemory && navigator.deviceMemory <= 2) ||
      (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) ||
      (navigator.connection && navigator.connection.saveData);
  }
  function stop() {
    var hadView = Boolean(controller || viewer);
    generation++;
    if (controller) controller.abort();
    controller = null;
    if (viewer) viewer.dispose();
    viewer = null;
    pending = false;
    // A force-lost WebGL context cannot be reused immediately on the same
    // canvas. Each activation owns a fresh canvas and GPU context.
    if (hadView) {
      var oldCanvas = document.getElementById('lisa-3d-canvas');
      if (oldCanvas) oldCanvas.replaceWith(oldCanvas.cloneNode(false));
    }
    panel.classList.remove('lisa-3d-ready');
  }
  function fallback(message) {
    failureStats = viewer ? Object.assign({}, viewer.stats) : null;
    stop();
    failed = true;
    panel.dataset.phase = 'fallback';
    caption.textContent = message;
    panel.classList.add('lisa-3d-fallback');
    zoom.disabled = true;
  }
  async function start() {
    if (pending || viewer || failed || destroyed) return;
    if (weakDevice()) { fallback('Affichage 2D pour garder la conversation fluide.'); return; }
    pending = true;
    loadingAt = performance.now();
    requestedAt = loadingAt;
    readyAt = 0;
    caption.textContent = 'Lisa arrive…';
    panel.dataset.phase = 'loading';
    panel.classList.remove('lisa-3d-fallback');
    zoom.disabled = false;
    zoom.setAttribute('aria-pressed', 'false');
    controller = new AbortController();
    var current = ++generation;
    try {
      var module = await import(BASE + 'viewer.bundle.js');
      if (current !== generation || destroyed) return;
      var created = await module.createViewer({
        canvas: document.getElementById('lisa-3d-canvas'),
        modelUrl: new URL(BASE + 'lisa-mobile.glb', location.origin).href,
        signal: controller.signal, readState: state, onFallback: fallback,
      });
      if (current !== generation || destroyed) { created.dispose(); return; }
      viewer = created;
      pending = false;
    } catch (_err) {
      if (current === generation && !destroyed) fallback('Lisa reste avec vous en 2D. La 3D est indisponible.');
    }
  }
  function setEnabled(on) {
    wanted = Boolean(on);
    toggle.checked = wanted;
    try { localStorage.setItem(KEY, String(wanted)); } catch (_err) { /* Optional. */ }
    failed = false;
    failureStats = null;
    if (!wanted) stop();
    update();
  }
  function update() {
    if (destroyed) return;
    var currentState = state();
    panel.classList.toggle('hidden', !wanted || !currentState.visible);
    if (!wanted) return;
    if (!root.CodeBuddyMobile.state.connected) { stop(); return; }
    if (currentState.visible && !failed && !viewer && !pending) start();
    if (!currentState.visible) { loadingAt = performance.now(); return; }
    if ((pending || (viewer && !viewer.stats.ready)) && performance.now() - loadingAt > 20000) {
      fallback('Lisa reste avec vous en 2D. Le chargement prend trop de temps.'); return;
    }
    if (!viewer || !viewer.stats.ready) return;
    if (!readyAt) readyAt = performance.now();
    panel.classList.add('lisa-3d-ready');
    var phase = viewer.stats.audioRms > 0.008 ? 'talking' : currentState.streaming ? 'thinking' : viewer.stats.greeting ? 'greeting' : 'idle';
    if (panel.dataset.phase !== phase) {
      panel.dataset.phase = phase;
      caption.textContent = phase === 'talking' ? 'Lisa vous parle' : phase === 'thinking' ? 'Lisa réfléchit…' : phase === 'greeting' ? 'Coucou !' : 'Je suis là';
    }
  }
  toggle.addEventListener('change', function () { setEnabled(toggle.checked); });
  document.getElementById('lisa-3d-close').addEventListener('click', function () { setEnabled(false); });
  zoom.addEventListener('click', function () {
    if (viewer) { viewer.zoom(); zoom.setAttribute('aria-pressed', String(zoom.getAttribute('aria-pressed') !== 'true')); }
  });
  function destroy() {
    destroyed = true;
    clearInterval(timer);
    stop();
    root.removeEventListener('pagehide', destroy);
    panel.remove(); row.remove();
  }
  root.addEventListener('pagehide', destroy);
  root.CodeBuddyLisa3D = {
    setEnabled: setEnabled, destroy: destroy,
    snapshot: function () {
      return Object.assign({ enabled: wanted, failed: failed, loading: pending, visible: !panel.classList.contains('hidden'), displayMs: readyAt ? readyAt - requestedAt : 0, fallbackStats: failureStats }, viewer ? viewer.stats : {});
    },
  };
  timer = setInterval(update, 200);
  update();
})(window);
