/*
 * Utilitários de HTML compartilhados (fonte única):
 * - escapeHTML(value): escapa & < > " ' para interpolação em texto e atributos.
 * - safeUrl(value, fallback): aceita apenas http(s) e URLs relativas; o resto vira fallback ('#').
 * Funciona como script clássico (window.escapeHTML / window.safeUrl), como import de efeito
 * colateral em módulos ES (import '../ui-html.js' → globalThis) e via require() no Node.
 */
(function (root) {
  'use strict';
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => entities[character]);
  }
  function safeUrl(value, fallback = '#') {
    if (value === null || value === undefined) return fallback;
    const url = String(value).trim();
    // Navegadores ignoram tabs/quebras dentro do esquema ("java\tscript:"); rejeitar qualquer controle.
    if (!url || /[\u0000-\u001F\u007F]/.test(url)) return fallback;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    if (scheme) return /^https?$/i.test(scheme[1]) ? url : fallback;
    // Relativas ("./a", "/a", "?a", "#a") e protocol-relative ("//host/a", herda https).
    if (url.startsWith('\\') || url.startsWith('/\\')) return fallback;
    return url;
  }
  const api = Object.freeze({ escapeHTML, safeUrl });
  root.escapeHTML = escapeHTML;
  root.safeUrl = safeUrl;
  root.UIHtml = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
