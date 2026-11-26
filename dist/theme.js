/* ViabilEasy · theme switch (system / light / dark).
   Load in <head> before the stylesheets so the right palette paints first.
   Any element with [data-theme-toggle] cycles the theme; window.ViabilTheme exposes the API. */
(function () {
  'use strict';
  var KEY = 'viabileasy:theme';
  var ORDER = ['system', 'light', 'dark'];
  var LABEL = { system: 'Tema: automático', light: 'Tema: claro', dark: 'Tema: escuro' };
  var META = { light: '#f7f6f2', dark: '#0b1220' };
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function read() {
    try { var v = window.localStorage.getItem(KEY); return ORDER.indexOf(v) >= 0 ? v : 'system'; } catch (e) { return 'system'; }
  }
  function write(v) {
    try { if (v === 'system') window.localStorage.removeItem(KEY); else window.localStorage.setItem(KEY, v); } catch (e) { /* storage blocked: keep in memory */ }
  }
  var current = read();

  function resolved() {
    if (current !== 'system') return current;
    return media && media.matches ? 'dark' : 'light';
  }
  function syncMeta() {
    var color = META[resolved()];
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    if (!metas.length && document.head) {
      var m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); metas = [m];
    }
    for (var i = 0; i < metas.length; i++) { metas[i].removeAttribute('media'); metas[i].setAttribute('content', color); }
  }
  function syncButtons() {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      b.setAttribute('data-theme-mode', current);
      b.setAttribute('aria-label', LABEL[current] + '. Alternar tema');
      b.setAttribute('title', LABEL[current]);
    }
  }
  function apply() {
    if (current === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', current);
    root.setAttribute('data-theme-resolved', resolved());
    syncMeta(); syncButtons();
    try { root.dispatchEvent(new CustomEvent('viabil:themechange', { bubbles: true, detail: { mode: current, theme: resolved() } })); } catch (e) { /* old browsers */ }
  }
  function set(mode) {
    if (ORDER.indexOf(mode) < 0) mode = 'system';
    current = mode; write(mode); apply(); return mode;
  }
  function cycle() { return set(ORDER[(ORDER.indexOf(current) + 1) % ORDER.length]); }

  if (media) {
    var onChange = function () { if (current === 'system') apply(); };
    if (media.addEventListener) media.addEventListener('change', onChange); else if (media.addListener) media.addListener(onChange);
  }
  window.addEventListener('storage', function (e) { if (e.key === KEY) { current = read(); apply(); } });
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-theme-toggle]') : null;
    if (t) { e.preventDefault(); cycle(); }
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
  apply();

  window.ViabilTheme = { cycle: cycle, set: set, get: function () { return current; }, resolved: resolved };
})();
