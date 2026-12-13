'use strict';

// UI is injected from the isolated preload world. The Yandex page does not get Node.js access.
const { ipcRenderer, webFrame } = require('electron');
const fs = require('fs');
const path = require('path');
const { WaveTheme } = require('./src/themes/wave-theme');

const RGB_RE = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/;
const SKIP_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'SVG', 'PATH', 'SCRIPT', 'STYLE', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);
const outlineLayers = new WeakMap();
const outlineElements = new Set();
let outlineResizeObserver = null;
let outlineSyncFrame = 0;

const BASE_CSS = `
html, body { background: transparent !important; }
html { --ymskin-accent: #b38cff; --ymskin-radius: 18px; }
#ymskin-bg { position: fixed; inset: 0; z-index: -1; overflow: hidden; pointer-events: none; background: radial-gradient(ellipse at 18% 8%, rgba(123, 92, 190, .22), transparent 42%), #090a0f; }
#ymskin-bg > img, #ymskin-bg > video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: var(--ymskin-fit, cover); opacity: var(--ymskin-wall-opacity, 1); filter: blur(var(--ymskin-wall-blur, 0px)); transform: scale(1.025); }
#ymskin-bg > img { image-rendering: auto; }
#ymskin-bg::after { content: ''; position: absolute; inset: 0; background: rgba(0, 0, 0, var(--ymskin-dim, .22)); pointer-events: none; }
.ymskin-glass { background-color: color-mix(in srgb, rgba(var(--ymskin-tint-rgb), var(--ymskin-node-alpha, var(--ymskin-alpha, .42))) 78%, rgba(var(--ymskin-rgb), .22)) !important; border-radius: var(--ymskin-node-radius, var(--ymskin-radius)) !important; box-shadow: 0 8px 28px rgba(0,0,0,.085); }
.ymskin-blur { backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 18px))) saturate(var(--ymskin-saturation, 1.35)); -webkit-backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 18px))) saturate(var(--ymskin-saturation, 1.35)); }
.ymskin-player-glass { background-color: rgba(var(--ymskin-tint-rgb), var(--ymskin-node-alpha, var(--ymskin-alpha, .42))) !important; backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 20px))) saturate(var(--ymskin-saturation, 1.35)); -webkit-backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 20px))) saturate(var(--ymskin-saturation, 1.35)); border: 1px solid rgba(255,255,255,.08) !important; border-radius: var(--ymskin-node-radius, calc(var(--ymskin-radius) + 3px)) !important; box-shadow: 0 8px 30px rgba(0,0,0,.16); }
.ymskin-sidebar-glass { background-color: rgba(var(--ymskin-tint-rgb), var(--ymskin-node-alpha, var(--ymskin-alpha, .42))) !important; backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 18px))) saturate(var(--ymskin-saturation, 1.35)); -webkit-backdrop-filter: blur(var(--ymskin-node-blur, var(--ymskin-blur, 18px))) saturate(var(--ymskin-saturation, 1.35)); }
.ymskin-element-override:not([data-ymskin-noglass="true"]) { background-color: rgba(var(--ymskin-element-tint), var(--ymskin-element-alpha, .42)) !important; backdrop-filter: blur(var(--ymskin-element-blur, 18px)) saturate(var(--ymskin-saturation, 1.35)) !important; -webkit-backdrop-filter: blur(var(--ymskin-element-blur, 18px)) saturate(var(--ymskin-saturation, 1.35)) !important; border-radius: var(--ymskin-element-radius, 18px) !important; }
.ymskin-element-override { outline: none !important; }
/* Individual transform properties compose with the page own transform instead of replacing it.
   Order of application: translate (screen axes) -> rotate -> scale. */
.ymskin-element-xform { translate: var(--ymskin-element-tx, 0px) var(--ymskin-element-ty, 0px) !important; rotate: var(--ymskin-element-rot, 0deg) !important; scale: var(--ymskin-element-sx, 1) var(--ymskin-element-sy, 1) !important; opacity: var(--ymskin-element-opacity, 1) !important; }
.ymskin-element-override[data-ymskin-raise="true"] { z-index: 1000000 !important; }
/* Free mode: the element is promoted to the browser top layer (Popover API), so no ancestor overflow/clip can cut it.
   UA popover defaults (centering, border, padding, Canvas background) are neutralised; the page own values are restored inline. */
[data-ymskin-free="true"]:popover-open { position: fixed !important; inset: auto !important; left: var(--ymskin-free-x, 0px) !important; top: var(--ymskin-free-y, 0px) !important; width: var(--ymskin-free-w, auto) !important; height: var(--ymskin-free-h, auto) !important; margin: 0 !important; box-sizing: border-box !important; max-width: none !important; max-height: none !important; }
[data-ymskin-free-hidden="true"] { visibility: hidden !important; pointer-events: none !important; }
#ymskin-ui[popover] { position: fixed !important; inset: auto !important; left: 0 !important; top: 0 !important; width: 0 !important; height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; overflow: visible !important; color: inherit !important; }
.ymskin-outline-layer[popover] { inset: auto; overflow: visible; color: inherit; }
/* Wallpaper relocated into a full-window layout root that paints its own background image: the root becomes a stacking
   context, the wallpaper sits above that image and below the content, and screen-blending keeps the page's own glow. */
#ymskin-bg[data-ymskin-in-host="true"] { mix-blend-mode: screen; }
html.ymskin-moving, html.ymskin-moving * { cursor: move !important; user-select: none !important; }
.ymskin-outline-layer { position: fixed !important; display: block !important; box-sizing: border-box !important; margin: 0 !important; padding: 0 !important; background: transparent !important; pointer-events: none !important; z-index: 2147483000 !important; }
.ymskin-element-override[data-ymskin-content-color="true"], .ymskin-element-override[data-ymskin-content-color="true"] * { color: var(--ymskin-element-content-color) !important; }
.ymskin-element-override[data-ymskin-content-color="true"] svg, .ymskin-element-override[data-ymskin-content-color="true"] svg * { color: var(--ymskin-element-content-color) !important; }
.ymskin-element-override[data-ymskin-content-color="true"] svg [fill="currentColor"] { fill: var(--ymskin-element-content-color) !important; }
.ymskin-element-override[data-ymskin-content-color="true"] svg [stroke="currentColor"] { stroke: var(--ymskin-element-content-color) !important; }
.ymskin-element-override[data-ymskin-has-image="true"] { isolation: isolate; }
/* Media layer (image or video) inside an element: clipped box + media with pan / zoom / rotate. */
html.ymskin-eco-strong :is(.ymskin-blur, .ymskin-glass, .ymskin-player-glass, .ymskin-sidebar-glass, .ymskin-element-override) { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
html.ymskin-viz-on [data-ymskin-surface="player"] { isolation: isolate; }
[data-ymskin-media-layer] { position: absolute; inset: 0; z-index: -1; display: block; border-radius: inherit; overflow: hidden; pointer-events: none; opacity: var(--ymskin-element-image-opacity, 1); }
[data-ymskin-media-layer] > * { position: absolute; left: 0; top: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; pointer-events: none; user-select: none; object-fit: var(--ymskin-element-image-fit, cover); object-position: center; transform-origin: center; transform: translate(var(--ymskin-element-image-x, 0%), var(--ymskin-element-image-y, 0%)) rotate(var(--ymskin-element-image-rot, 0deg)) scale(var(--ymskin-element-image-zoom, 1)); }
/* Layering. Glass (backdrop-filter) and hover transforms turn elements into stacking contexts, so later siblings could paint over
   pop-ups and over a hovered, enlarged card. :where() has zero specificity: the page's own z-index always wins, these only fill
   in where it left z-index: auto. */
:where([data-ymskin-surface="player"]) { z-index: 30; }
:where([data-ymskin-surface="sidebar"]) { z-index: 20; }
.ymskin-cut { display: none !important; visibility: hidden !important; pointer-events: none !important; }
.ymskin-picker-highlight { outline: 2px solid var(--ymskin-accent) !important; outline-offset: 2px !important; cursor: crosshair !important; }
.ymskin-glass[data-ymskin-surface="card"] { --ymskin-node-alpha: var(--ymskin-card-alpha, .38); --ymskin-node-blur: var(--ymskin-card-blur, 16px); --ymskin-node-radius: var(--ymskin-card-radius, 18px); }
.ymskin-glass[data-ymskin-surface="main"] { --ymskin-node-alpha: var(--ymskin-main-alpha, .24); --ymskin-node-blur: var(--ymskin-main-blur, 12px); --ymskin-node-radius: var(--ymskin-main-radius, 22px); }
.ymskin-glass[data-ymskin-surface="player"] { --ymskin-node-alpha: var(--ymskin-player-alpha, .48); --ymskin-node-blur: var(--ymskin-player-blur, 20px); --ymskin-node-radius: var(--ymskin-player-radius, 22px); }
.ymskin-glass[data-ymskin-surface="sidebar"] { --ymskin-node-alpha: var(--ymskin-sidebar-alpha, .38); --ymskin-node-blur: var(--ymskin-sidebar-blur, 18px); --ymskin-node-radius: var(--ymskin-sidebar-radius, 18px); }
.ymskin-player-glass[data-ymskin-surface="player"] { --ymskin-node-alpha: var(--ymskin-player-alpha, .48); --ymskin-node-blur: var(--ymskin-player-blur, 20px); --ymskin-node-radius: var(--ymskin-player-radius, 22px); }
.ymskin-sidebar-glass[data-ymskin-surface="sidebar"] { --ymskin-node-alpha: var(--ymskin-sidebar-alpha, .38); --ymskin-node-blur: var(--ymskin-sidebar-blur, 18px); --ymskin-node-radius: var(--ymskin-sidebar-radius, 18px); }
html.ymskin-wave-active body, html.ymskin-wave-active #app, html.ymskin-wave-active main, html.ymskin-wave-active [role="main"] { background-color: transparent !important; background-image: none !important; }
html.ymskin-wave-active .ymskin-glass[data-ymskin-surface="card"] { border: 1px solid rgba(255,255,255,.055); transition: border-color 180ms ease, box-shadow 180ms ease; }
html.ymskin-noblur .ymskin-blur, html.ymskin-noblur .ymskin-player-glass, html.ymskin-noblur .ymskin-sidebar-glass, html.ymskin-noblur .ymskin-element-override { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
html.ymskin-picking, html.ymskin-picking * { cursor: crosshair !important; }
::selection { background: color-mix(in srgb, var(--ymskin-accent) 38%, transparent); }
:focus-visible { outline-color: var(--ymskin-accent) !important; }
`;

// Ready-made styles. Each entry: [id, title, subtitle, gradient(3), accent, tint, panelAlpha, blur, saturation, radius, dim, sidebarGlass]
const PRESET_DEFS = [
  ['midnight', 'Midnight Glass', 'Фиолетовое стекло', ['#171321', '#4d3678', '#a57ce3'], '#b38cff', '#171321', .40, 25, 1.5, 19, .22, false],
  ['ocean', 'Deep Ocean', 'Холодный акцент', ['#071c2a', '#12536e', '#6ccde5'], '#70d8f2', '#0b202d', .37, 29, 1.65, 17, .17, true],
  ['rose', 'Soft Rose', 'Тёплая атмосфера', ['#291321', '#78365e', '#ff9aba'], '#ff91bd', '#281521', .42, 23, 1.45, 21, .25, false],
  ['mono', 'Monochrome', 'Минимализм', ['#111111', '#34343b', '#8d8d96'], '#d1d1d8', '#161619', .62, 15, .8, 12, .3, false],
  ['sunset', 'Sunset', 'Закат, оранжевый', ['#2a1020', '#a8432f', '#ffb15e'], '#ff9a5c', '#2b140f', .40, 22, 1.55, 20, .22, false],
  ['forest', 'Forest', 'Тёмный лес', ['#0a1a12', '#1f5a3a', '#7bd69a'], '#6fd89a', '#0c1d14', .42, 20, 1.3, 16, .26, false],
  ['neon', 'Neon City', 'Киберпанк', ['#0d0620', '#6b1fb8', '#19e6ff'], '#19e6ff', '#0f0824', .34, 28, 1.9, 14, .2, true],
  ['aurora', 'Aurora', 'Северное сияние', ['#07142a', '#1d7a7a', '#a7f0c6'], '#7df0c4', '#08192b', .36, 30, 1.7, 22, .18, true],
  ['gold', 'Gold Noir', 'Чёрный и золото', ['#100d07', '#5a4318', '#f0c75e'], '#f0c75e', '#14100a', .55, 18, 1.2, 14, .3, false],
  ['lavender', 'Lavender', 'Светлая лаванда', ['#2a2140', '#7b6bb8', '#d9ccff'], '#cdbcff', '#221b36', .38, 26, 1.4, 24, .2, false],
  ['crimson', 'Crimson', 'Тёмно-красный', ['#1a0709', '#7a1424', '#ff4d62'], '#ff5468', '#1c090c', .46, 20, 1.5, 15, .28, false],
  ['amoled', 'AMOLED Black', 'Чистый чёрный', ['#000000', '#101014', '#3a3a44'], '#b8b8c4', '#000000', .75, 10, 1, 10, .45, false],
  ['ice', 'Ice', 'Ледяной голубой', ['#0b1c2e', '#3b79a8', '#d6f1ff'], '#bfe6ff', '#0c2033', .34, 32, 1.6, 20, .16, true],
  ['mint', 'Mint', 'Свежая мята', ['#0b1f1d', '#2a8a78', '#b8ffe6'], '#8ff5d4', '#0b2220', .38, 24, 1.5, 22, .2, false],
  ['coffee', 'Coffee', 'Кофе и карамель', ['#1a100b', '#5e3b28', '#d9a877'], '#e0b080', '#1c120d', .50, 16, 1.2, 16, .28, false],
  ['sakura', 'Sakura', 'Нежная сакура', ['#2a1624', '#b0587f', '#ffd1e3'], '#ffb7d3', '#2a1626', .36, 27, 1.5, 26, .2, false]
];
const PRESETS = Object.fromEntries(PRESET_DEFS.map(([id, , , , accent, tint, panelAlpha, blur, saturation, radius, dim, sidebarGlass]) => [id, { accent, tint, panelAlpha, blur, saturation, radius, dim, glass: true, playerGlass: true, sidebarGlass }]));
const PRESET_CARDS = PRESET_DEFS.map(([id, title, sub, g]) => `<button class="preset-card" data-preset="${id}"><div class="swatch" style="background:linear-gradient(130deg,${g[0]},${g[1]} 62%,${g[2]})"></div><div class="preset-info"><div><strong>${title}</strong><br><small>${sub}</small></div></div></button>`).join('');

// ---- Fonts (bundled, Latin + Cyrillic subsets; license texts in assets/fonts/LICENSES.txt) ----
const FONT_DEFS = {
  inter: { name: 'Inter', faces: [['inter-400.woff', 400], ['inter-500.woff', 500], ['inter-700.woff', 700]], fallback: 'system-ui, sans-serif' },
  roboto: { name: 'Roboto', faces: [['roboto-var.woff', '100 900']], fallback: 'system-ui, sans-serif' },
  opensans: { name: 'Open Sans', faces: [['opensans-var.woff', '300 800']], fallback: 'system-ui, sans-serif' },
  montserrat: { name: 'Montserrat', faces: [['montserrat-var.woff', '100 900']], fallback: 'system-ui, sans-serif' },
  fira: { name: 'Fira Sans', faces: [['fira-400.woff', 400], ['fira-500.woff', 500], ['fira-700.woff', 700]], fallback: 'system-ui, sans-serif' },
  sourcesans: { name: 'Source Sans 3', faces: [['sourcesans-var.woff', '200 900']], fallback: 'system-ui, sans-serif' },
  lora: { name: 'Lora (с засечками)', faces: [['lora-var.woff', '400 700']], fallback: 'Georgia, serif' },
  mono: { name: 'DejaVu Sans Mono (моноширинный)', faces: [['dejavumono-400.woff', 400], ['dejavumono-700.woff', 700]], fallback: 'monospace' }
};
const FONT_SAMPLE = 'Съешь ещё этих мягких французских булок, да выпей чаю. 0123456789';

// ---- Developer mode: cheap instrumentation, active only while the HUD is on ----------------
const perf = { on: false, ms: Object.create(null), calls: Object.create(null), frames: 0 };
function perfAdd(name, ms, calls = 1) {
  perf.ms[name] = (perf.ms[name] || 0) + ms;
  perf.calls[name] = (perf.calls[name] || 0) + calls;
}
// Wraps a callback and records how long it ran on the main thread.
function perfWrap(name, fn) {
  return function (...args) {
    if (!perf.on) return fn.apply(this, args);
    const t0 = performance.now();
    try { return fn.apply(this, args); } finally { perfAdd(name, performance.now() - t0); }
  };
}
class TimedObserver extends MutationObserver {
  constructor(name, callback) {
    super((records, observer) => {
      if (!perf.on) return callback(records, observer);
      const t0 = performance.now();
      try { return callback(records, observer); } finally { perfAdd(name, performance.now() - t0, records.length); }
    });
  }
}

const UI_CSS = `
:host { all: initial; color-scheme: dark; --accent: #b38cff; --accent-soft: rgba(179,140,255,.16); --text: #f4f2fa; --muted: #9995a8; --line: rgba(255,255,255,.085); --surface: rgba(21,20,30,.96); --surface-2: rgba(255,255,255,.045); --surface-3: rgba(255,255,255,.075); --shadow: 0 30px 90px rgba(0,0,0,.48); }
* { box-sizing: border-box; font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
button, input, select, textarea { font: inherit; }
button { color: inherit; border: 0; cursor: pointer; }
.launcher { position: fixed; z-index: 2147483646; right: 0; top: 50%; transform: translateY(-50%); width: 34px; height: 76px; border-radius: 15px 0 0 15px; display: grid; place-items: center; background: rgba(24,22,34,.72); border: 1px solid rgba(255,255,255,.1); border-right: 0; color: #d8c5ff; backdrop-filter: blur(16px); box-shadow: 0 10px 30px rgba(0,0,0,.2); opacity: .7; transition: .2s ease; }
.launcher:hover { opacity: 1; width: 40px; }
.launcher svg { width: 18px; height: 18px; }
.scrim { position: fixed; z-index: 2147483644; inset: 0; background: rgba(3,3,7,.28); backdrop-filter: blur(2px); opacity: 1; transition: opacity .22s ease; }
.scrim[hidden] { display: none; }
.window { position: fixed; z-index: 2147483645; top: 18px; right: 18px; bottom: 18px; width: min(900px, calc(100vw - 36px)); min-width: 580px; display: grid; grid-template-columns: 220px minmax(0,1fr); overflow: hidden; border: 1px solid rgba(255,255,255,.12); border-radius: 23px; background: rgba(14,13,21,.965); color: var(--text); box-shadow: var(--shadow); backdrop-filter: blur(32px) saturate(1.35); animation: window-in .28s cubic-bezier(.2,.8,.2,1);  }
.window[hidden] { display: none; }
@keyframes window-in { from { opacity: 0; transform: translateX(18px) scale(.985); } to { opacity: 1; transform: translateX(0) scale(1); } }
.sidebar { display: flex; flex-direction: column; min-height: 0; padding: 23px 14px 14px; background: linear-gradient(160deg, rgba(255,255,255,.045), rgba(255,255,255,.012)); border-right: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 11px; padding: 0 8px 24px; }
.brand-mark { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 12px; color: #17111f; background: linear-gradient(135deg, #d5baff, #9163e8); box-shadow: 0 8px 24px rgba(156,112,255,.28); }
.brand-mark svg { width: 21px; height: 21px; }
.brand-name { font-weight: 760; font-size: 15px; letter-spacing: -.45px; }
.brand-version { margin-top: 2px; color: var(--muted); font-size: 10px; letter-spacing: .12em; text-transform: uppercase; }
.nav-label { padding: 5px 10px 9px; color: #777287; font-size: 10px; font-weight: 700; letter-spacing: .13em; text-transform: uppercase; }
.nav { display: grid; gap: 4px; }
.nav button { width: 100%; display: flex; align-items: center; gap: 11px; padding: 10px 11px; border-radius: 11px; background: transparent; color: #aaa6b7; text-align: left; font-size: 12px; transition: .16s ease; }
.nav button:hover { background: rgba(255,255,255,.055); color: #fff; }
.nav button.active { color: #f4eaff; background: linear-gradient(100deg, rgba(168,126,255,.22), rgba(168,126,255,.075)); box-shadow: inset 2px 0 #b995ff; }
.nav svg { width: 16px; height: 16px; opacity: .9; flex: none; }
.sidebar-bottom { margin-top: auto; padding: 13px 9px 2px; border-top: 1px solid var(--line); }
.status { display: flex; align-items: center; gap: 8px; color: #a8a3b6; font-size: 11px; }
.status-dot { width: 7px; height: 7px; border-radius: 50%; background: #66d6a3; box-shadow: 0 0 12px rgba(102,214,163,.6); }
.shortcut { margin-top: 9px; color: #696576; font-size: 10px; }
kbd { display: inline-block; padding: 2px 5px; border: 1px solid rgba(255,255,255,.13); border-radius: 5px; color: #b7b2c4; background: rgba(255,255,255,.04); font: inherit; }
.content { min-width: 0; overflow: auto; padding: 25px 28px 28px; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.18) transparent; }
.topbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 22px; }
.eyebrow { color: #a88be1; font-size: 9px; font-weight: 800; letter-spacing: .17em; text-transform: uppercase; }
h1 { margin: 5px 0 5px; font-size: 24px; line-height: 1.1; letter-spacing: -.8px; font-weight: 750; }
.subtitle { max-width: 560px; color: var(--muted); font-size: 12px; line-height: 1.55; }
.icon-btn { width: 33px; height: 33px; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 10px; background: rgba(255,255,255,.045); color: #aaa5b8; transition: .15s ease; }
.icon-btn:hover { color: white; background: rgba(255,255,255,.1); }
.icon-btn svg { width: 15px; height: 15px; }
.page { display: none; animation: page-in .18s ease; }
.page.active { display: block; }
@keyframes page-in { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
.hero { position: relative; overflow: hidden; min-height: 158px; padding: 21px; border: 1px solid rgba(198,165,255,.19); border-radius: 17px; background: radial-gradient(ellipse at 78% 25%, rgba(184,141,255,.32), transparent 40%), linear-gradient(115deg, rgba(76,53,112,.55), rgba(28,24,43,.9)); }
.hero::after { content: ''; position: absolute; width: 190px; height: 190px; right: 18px; top: -85px; border: 1px solid rgba(224,203,255,.18); border-radius: 50%; box-shadow: 0 0 0 22px rgba(224,203,255,.025), 0 0 0 48px rgba(224,203,255,.025); }
.hero-kicker { color: #d6c4f3; font-size: 9px; letter-spacing: .15em; text-transform: uppercase; font-weight: 750; }
.hero h2 { position: relative; z-index: 1; max-width: 390px; margin: 8px 0 7px; font-size: 23px; line-height: 1.1; letter-spacing: -.7px; }
.hero p { position: relative; z-index: 1; max-width: 390px; margin: 0; color: #c2b6d4; font-size: 11px; line-height: 1.5; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin: 23px 0 11px; }
.section-head h3 { margin: 0; font-size: 13px; letter-spacing: -.2px; }
.section-head span { color: var(--muted); font-size: 10px; }
.cards { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 10px; }
.preset-card { min-width: 0; padding: 0; overflow: hidden; text-align: left; border: 1px solid var(--line); border-radius: 14px; background: rgba(255,255,255,.035); transition: transform .18s ease, border-color .18s ease, background .18s ease; }
.preset-card:hover { transform: translateY(-2px); border-color: rgba(194,159,255,.45); background: rgba(255,255,255,.06); }
.color-pair { display: flex; gap: 8px; }
.color-pair input[type=color] { flex: 1; height: 36px; }
.swatch { height: 56px; position: relative; overflow: hidden; }
.swatch::before, .swatch::after { content: ''; position: absolute; border: 1px solid rgba(255,255,255,.25); border-radius: 14px; transform: rotate(-12deg); }
.swatch::before { width: 82px; height: 50px; right: 20px; top: 20px; background: rgba(255,255,255,.14); backdrop-filter: blur(7px); }
.swatch::after { width: 54px; height: 54px; right: 65px; top: -20px; background: rgba(255,255,255,.09); }
.preset-info { display: flex; align-items: center; justify-content: space-between; padding: 10px 11px; }
.preset-info strong { font-size: 11px; font-weight: 650; }
.preset-info small { color: var(--muted); font-size: 9px; }
.preset-info svg { width: 14px; height: 14px; color: #aaa2b9; }
.stats { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 9px; }
.stat { padding: 12px; border: 1px solid var(--line); border-radius: 12px; background: rgba(255,255,255,.027); }
.stat b { display: block; font-size: 16px; letter-spacing: -.4px; }
.stat span { display: block; margin-top: 3px; color: var(--muted); font-size: 9px; }
.card { padding: 15px; border: 1px solid var(--line); border-radius: 14px; background: rgba(255,255,255,.028); }
.card + .card { margin-top: 10px; }
.card-title { margin-bottom: 4px; font-size: 12px; font-weight: 700; }
.card-desc { margin-bottom: 12px; color: var(--muted); font-size: 10px; line-height: 1.5; }
.control { margin-top: 14px; }
.control:first-child { margin-top: 0; }
.control-head { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 8px; color: #dedbe7; font-size: 11px; }
.value { color: #bba0f0; font-variant-numeric: tabular-nums; }
input[type=range] { width: 100%; height: 4px; margin: 0; accent-color: var(--accent); cursor: pointer; }
input[type=color] { width: 42px; height: 29px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: rgba(255,255,255,.05); cursor: pointer; }
.field { width: 100%; min-width: 0; padding: 10px 11px; border: 1px solid rgba(255,255,255,.11); border-radius: 9px; outline: none; color: #f3effa; background: rgba(255,255,255,.045); font-size: 11px; transition: border-color .15s ease; }
.field:focus { border-color: rgba(190,155,255,.65); }
select.field { color-scheme: dark; }
select.field option, select.field optgroup { color: #f3effa; background-color: #1d1a29; }
select.field option:checked { color: #fff; background-color: #5a4296; }
textarea.field { min-height: 220px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; line-height: 1.55; }
.field-row { display: flex; gap: 8px; align-items: center; }
.field-row .field { flex: 1; }
.btn { min-height: 34px; display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 0 12px; border-radius: 9px; background: rgba(255,255,255,.075); color: #e8e3f0; font-size: 10px; font-weight: 650; transition: .15s ease; }
.btn:hover { background: rgba(255,255,255,.13); }
.btn.primary { color: #170f20; background: linear-gradient(135deg,#d6c0ff,#a881f1); box-shadow: 0 5px 18px rgba(163,124,238,.18); }
.btn.primary:hover { filter: brightness(1.08); }
.btn.danger { color: #ffb4bd; background: rgba(255,91,112,.09); }
.btn svg { width: 13px; height: 13px; }
.dropzone { padding: 22px 16px; border: 1px dashed rgba(196,165,255,.34); border-radius: 13px; text-align: center; background: radial-gradient(ellipse at 50% 0%,rgba(173,132,255,.1),transparent 70%),rgba(255,255,255,.02); }
.dropzone svg { width: 24px; height: 24px; margin-bottom: 7px; color: #c5a8ff; }
.dropzone strong { display: block; font-size: 11px; }
.dropzone p { margin: 5px 0 12px; color: var(--muted); font-size: 9px; }
.toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 11px 0; border-bottom: 1px solid rgba(255,255,255,.055); }
.toggle-row:last-child { border-bottom: 0; }
.toggle-copy strong { display: block; font-size: 11px; font-weight: 630; }
.toggle-copy span { display: block; margin-top: 3px; color: var(--muted); font-size: 9px; line-height: 1.4; }
.switch { position: relative; width: 34px; height: 19px; flex: none; padding: 0; border-radius: 20px; background: #45414f; transition: background .18s ease; }
.switch::after { content: ''; position: absolute; left: 3px; top: 3px; width: 13px; height: 13px; border-radius: 50%; background: #fff; transition: transform .18s ease; }
.switch[aria-checked=true] { background: #a982ed; }
.switch[aria-checked=true]::after { transform: translateX(15px); }
.hint { margin-top: 9px; color: #777286; font-size: 9px; line-height: 1.5; }
.profile-list { display: grid; gap: 7px; margin-top: 12px; }
.profile-row { display: flex; align-items: center; gap: 8px; padding: 9px; border: 1px solid var(--line); border-radius: 10px; background: rgba(255,255,255,.025); }
.profile-row strong { flex: 1; min-width: 0; overflow: hidden; color: #ddd8e8; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.profile-row .btn { min-height: 27px; padding: 0 8px; font-size: 9px; }
.toast { position: fixed; z-index: 2147483647; left: 50%; bottom: 28px; transform: translate(-50%,12px); padding: 9px 13px; border: 1px solid rgba(255,255,255,.13); border-radius: 10px; color: #f4efff; background: rgba(29,25,39,.96); box-shadow: 0 10px 30px rgba(0,0,0,.3); font-size: 10px; opacity: 0; pointer-events: none; transition: .2s ease; }
.toast.show { opacity: 1; transform: translate(-50%,0); }
.footer-actions { display: flex; justify-content: space-between; gap: 10px; margin-top: 19px; padding-top: 14px; border-top: 1px solid var(--line); }
.surface-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 9px; margin-top: 12px; }
.surface-card { min-width: 0; padding: 12px; border: 1px solid var(--line); border-radius: 12px; background: rgba(255,255,255,.025); }
.surface-card > strong { display: block; margin-bottom: 10px; font-size: 11px; }
.surface-card .control { margin-top: 10px; }
.surface-card .control-head { margin-bottom: 6px; font-size: 9px; }
.preview-box { min-height: 84px; display: grid; place-items: center; margin-top: 11px; padding: 12px; overflow: hidden; border: 1px solid var(--line); border-radius: 12px; background: linear-gradient(135deg,rgba(164,124,236,.18),rgba(255,255,255,.035)); color: var(--muted); font-size: 10px; text-align: center; }
.element-selected { padding: 11px; border: 1px solid rgba(174,140,238,.25); border-radius: 10px; color: #ded5ef; background: rgba(174,140,238,.07); font-size: 10px; overflow-wrap: anywhere; }
.theme-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.element-list { display: grid; gap: 7px; margin-top: 12px; }
.element-row { display: flex; align-items: center; gap: 8px; padding: 9px; border: 1px solid var(--line); border-radius: 10px; background: rgba(255,255,255,.025); }
.element-row strong { flex: 1; min-width: 0; overflow: hidden; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.element-row .btn { min-height: 27px; padding: 0 8px; font-size: 9px; }
.grid2 { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 0 18px; }
.grid2 > .control { margin-top: 14px; }
.card > .grid2:first-child > .control { margin-top: 0; }
.selbar { position: sticky; top: -25px; z-index: 5; display: flex; align-items: center; gap: 12px; margin: -25px -28px 12px; padding: 14px 28px; background: rgba(21,20,30,.94); backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }
.selbar .btn { flex: none; }
.selbar .element-selected { flex: 1; min-width: 0; padding: 8px 10px; }
.subtabs { display: flex; gap: 4px; margin-bottom: 12px; padding: 3px; border: 1px solid var(--line); border-radius: 11px; background: rgba(255,255,255,.03); }
.subtab { flex: 1; min-height: 30px; padding: 0 8px; border-radius: 8px; background: transparent; color: #aaa6b7; font-size: 11px; transition: .15s ease; }
.subtab:hover { color: #fff; background: rgba(255,255,255,.05); }
.subtab.active { color: #f4eaff; background: rgba(168,126,255,.2); }
.subpage { display: none; }
.subpage.active { display: block; }
.subpage .control + .theme-actions { margin-top: 16px; }
.subpage .card + .card { margin-top: 10px; }
.subpage .card > .card-desc:first-child { margin-bottom: 4px; }
.actionbar { position: sticky; bottom: -28px; z-index: 5; margin: 14px -28px -28px; padding: 11px 28px; background: rgba(21,20,30,.94); backdrop-filter: blur(10px); border-top: 1px solid var(--line); }
.editor-actions-inner { display: flex; gap: 8px; }
.editor-actions-inner .btn.primary { flex: 1; }
details.fold { margin-top: 0; padding: 12px 15px; border: 1px solid var(--line); border-radius: 14px; background: rgba(255,255,255,.028); }
details.fold + .hint { margin-top: 10px; }
details.fold > summary { cursor: pointer; font-size: 12px; font-weight: 700; list-style: none; }
details.fold > summary::before { content: '▸ '; color: var(--accent); }
details.fold[open] > summary::before { content: '▾ '; }
.hero { min-height: 0; padding: 18px 21px; }
.window .toggle-row { padding: 9px 0; }
.font-sample { margin-top: 10px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; font-size: 15px; line-height: 1.5; background: rgba(255,255,255,.03); }
.eco-line { margin-top: 8px; font-size: 11px; color: var(--muted); }
.devhud { position: fixed; z-index: 2147483643; left: 14px; bottom: 14px; width: 330px; padding: 11px 13px 10px; border: 1px solid rgba(255,255,255,.14); border-radius: 13px; color: #e8e3f0; background: rgba(15,14,22,.9); box-shadow: 0 14px 40px rgba(0,0,0,.45); backdrop-filter: blur(10px); font-size: 10px; pointer-events: none; }
.devhud[hidden] { display: none; }
.dev-head { display: flex; justify-content: space-between; margin-bottom: 6px; } .dev-head strong { font-size: 11px; } .dev-head span { color: var(--muted); }
.dev-row { display: flex; justify-content: space-between; align-items: baseline; margin: 7px 0 3px; color: #a8a3b6; } .dev-row b { color: #f4efff; font-variant-numeric: tabular-nums; }
.k { display: inline-block; width: 7px; height: 7px; margin: 0 3px 0 7px; border-radius: 2px; } .k.a { background: #b38cff; } .k.b { background: #5ee6b0; }
.devhud canvas { display: block; width: 100%; border-radius: 6px; background: rgba(255,255,255,.04); }
.dev-table { display: grid; gap: 2px; margin-top: 8px; } .dev-table div { display: flex; justify-content: space-between; gap: 8px; color: #bdb8cb; font-variant-numeric: tabular-nums; } .dev-table b { color: #fff; font-weight: 600; }
.dev-foot { margin-top: 7px; color: #777286; line-height: 1.5; }
.pick-active { outline: 1px solid rgba(187,160,240,.55); }
@media (max-width: 760px) { .window { left: 10px; right: 10px; top: 10px; bottom: 10px; width: auto; min-width: 0; grid-template-columns: 64px minmax(0,1fr); } .sidebar { padding: 15px 7px; } .brand { justify-content: center; padding: 0 0 20px; } .brand-copy,.nav-label,.nav span,.sidebar-bottom { display: none; } .nav button { justify-content: center; padding: 12px 0; } .content { padding: 19px 15px; } h1 { font-size: 20px; } }
`;

const ICONS = {
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m12 2 1.7 7.1L21 12l-7.3 2.9L12 22l-1.7-7.1L3 12l7.3-2.9L12 2Z"/><path d="m19 2 .7 2.3L22 5l-2.3.7L19 8l-.7-2.3L16 5l2.3-.7L19 2Z"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="5" rx="2"/><rect x="13" y="10" width="8" height="11" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
  glass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.6 8-4.6M12 12v9"/></svg>',
  palette: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3a9 9 0 1 0 0 18h1.2a2 2 0 0 0 1.6-3.2 1.8 1.8 0 0 1 1.5-2.8H18a3 3 0 0 0 3-3c0-5-4-9-9-9Z"/><path d="M7.5 12h.01M9 7.5h.01M14 7.5h.01M17 11h.01" stroke-width="2.5"/></svg>',
  sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m8 8-4 4 4 4m8-8 4 4-4 4m-2-11-4 14"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m5 12 4 4L19 6"/></svg>',
  upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 16V4m-4 4 4-4 4 4M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>'
};

const UI_HTML = `
<style>${UI_CSS}</style>
<button class="launcher" id="launcher" title="Открыть YM Skin 4.9.2 (F2)">${ICONS.spark}</button>
<div class="scrim" id="scrim" hidden></div>
<div class="window" id="window" hidden>
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">${ICONS.spark}</div><div class="brand-copy"><div class="brand-name">YM Skin</div><div class="brand-version">VERSION 4.9.2</div></div></div>
    <nav class="nav">
      <button class="active" data-page="home">${ICONS.home}<span>Обзор</span></button>
      <button data-page="wallpaper">${ICONS.image}<span>Фон</span></button>
      <button data-page="glass">${ICONS.glass}<span>Стекло</span></button>
      <button data-page="editor">${ICONS.sliders}<span>Редактор элементов</span></button>
      <button data-page="themes">${ICONS.palette}<span>Темы и цвета</span></button>
      <button data-page="motion">${ICONS.sliders}<span>Анимации и текст</span></button>
      <button data-page="player">${ICONS.spark}<span>Плеер</span></button>
      <button data-page="advanced">${ICONS.code}<span>Дополнительно</span></button>
    </nav>
    <div class="sidebar-bottom"><div class="status"><span class="status-dot"></span>Скин активен</div><div class="shortcut">Открыть панель: <kbd>F2</kbd><br>Отменить: <kbd>Ctrl</kbd>+<kbd>Z</kbd></div></div>
  </aside>
  <main class="content">
    <div class="topbar"><div><h1 id="page-title">Твой интерфейс. Твои правила.</h1><div class="subtitle" id="page-subtitle">Создай собственный внешний вид Яндекс Музыки — от прозрачного стекла до живых обоев.</div></div><button class="icon-btn" id="close" title="Закрыть">${ICONS.close}</button></div>

    <section class="page active" data-content="home">
      <div class="hero"><div class="hero-kicker">YM SKIN 4.9.2 / INTERFACE CREATIVE STUDIO</div><h2>Сделай музыку частью своего рабочего стола.</h2><p>Меняй атмосферу, материалы, цвета и эффекты. Все изменения применяются сразу и сохраняются автоматически.</p></div>
      <div class="section-head"><h3>Быстрый старт</h3><span>Готовые стили</span></div>
      <div class="cards">${PRESET_CARDS}</div>
      <div class="section-head"><h3>Текущая конфигурация</h3><span>Обновляется в реальном времени</span></div>
      <div class="stats"><div class="stat"><b id="stat-blur">24 px</b><span>Размытие</span></div><div class="stat"><b id="stat-alpha">42%</b><span>Прозрачность</span></div><div class="stat"><b id="stat-wall">Нет</b><span>Обои</span></div></div>
      <div class="footer-actions"><span class="hint">Настройки сохраняются автоматически</span><button class="btn" data-goto="wallpaper">Настроить фон ${ICONS.arrow}</button></div>
    </section>

    <section class="page" data-content="wallpaper">
      <div class="card"><div class="card-title">Обои</div><div class="card-desc">Картинка, GIF или видео. Файл копируется в папку данных YM Skin.</div>
        <div class="dropzone">${ICONS.upload}<strong>Выбери свои обои</strong><p>JPG, PNG, WebP, GIF, MP4, WebM и другие поддерживаемые форматы</p><button class="btn primary" id="pick">Выбрать файл</button></div>
        <div class="control"><div class="control-head"><span>Или укажи прямую ссылку</span></div><div class="field-row"><input class="field" id="wall-url" type="url" placeholder="https://example.com/wallpaper.mp4"><button class="btn" id="use-url">Применить</button></div></div>
        <div class="preview-box" id="wall-preview">Предпросмотр выбранных обоев появится здесь</div>
        <div class="control"><button class="btn danger" id="clear-wall">Убрать обои</button></div>
      </div>
      <div class="card"><div class="card-title">Отображение</div>
        <div class="control"><div class="control-head"><span>Масштабирование</span></div><select class="field" id="fit"><option value="cover">Заполнить экран (обрезать края)</option><option value="contain">Показать целиком</option><option value="fill">Растянуть на весь экран</option></select></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Затемнение обоев</span><span class="value" id="dim-value">22%</span></div><input type="range" id="dim" min="0" max="0.9" step="0.01"></div><div class="control"><div class="control-head"><span>Непрозрачность фона</span><span class="value" id="wall-opacity-value">100%</span></div><input type="range" id="wall-opacity" min="0.1" max="1" step="0.01"></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Размытие обоев</span><span class="value" id="wall-blur-value">0 px</span></div><input type="range" id="wall-blur" min="0" max="20" step="1"></div><div class="control"><div class="control-head"><span>Скорость видео</span><span class="value" id="wall-speed-value">1.0×</span></div><input type="range" id="wall-speed" min="0.5" max="1.5" step="0.05"></div></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Пауза видео в фоне</strong><span>Приостанавливать видео, когда окно свёрнуто или скрыто</span></div><button class="switch" id="pause" role="switch" aria-checked="true"></button></div>
      </div>
    </section>

    <section class="page" data-content="glass">
      <div class="card"><div class="card-title">Материал интерфейса</div><div class="card-desc">Настрой прозрачность крупных поверхностей Яндекс Музыки. Изменения применяются прямо поверх страницы.</div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Включить Liquid Glass</strong><span>Полупрозрачные панели с эффектом матового стекла</span></div><button class="switch" id="glass" role="switch" aria-checked="true"></button></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Общая прозрачность всех панелей</span><span class="value" id="alpha-value">42%</span></div><input type="range" id="alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Общее размытие всех панелей</span><span class="value" id="blur-value">24 px</span></div><input type="range" id="blur" min="0" max="48" step="1"></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Насыщенность стекла</span><span class="value" id="saturation-value">145%</span></div><input type="range" id="saturation" min="0.5" max="2.5" step="0.05"></div><div class="control"><div class="control-head"><span>Общее скругление всех панелей</span><span class="value" id="radius-value">18 px</span></div><input type="range" id="radius" min="0" max="36" step="1"></div></div>
      </div>
      <div class="card"><div class="card-title">Отдельные элементы</div><div class="toggle-row"><div class="toggle-copy"><strong>Нижний музыкальный плеер</strong><span>Отдельный стеклянный материал для фиксированной панели плеера</span></div><button class="switch" id="player-glass" role="switch" aria-checked="true"></button></div><div class="toggle-row"><div class="toggle-copy"><strong>Боковая навигация</strong><span>Попытаться выделить боковую панель отдельным слоем</span></div><button class="switch" id="sidebar-glass" role="switch" aria-checked="false"></button></div></div>
      <details class="fold"><summary>Тонкая настройка по категориям</summary><div class="card-desc" style="margin-top:10px">Настраивай каждую категорию поверхности отдельно. Эти параметры применяются поверх автоматического распознавания интерфейса.</div>
        <div class="surface-grid">
          <div class="surface-card"><strong>Карточки</strong><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="surface-card-alpha-value"></span></div><input type="range" id="surface-card-alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Размытие</span><span class="value" id="surface-card-blur-value"></span></div><input type="range" id="surface-card-blur" min="0" max="48" step="1"></div><div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="surface-card-radius-value"></span></div><input type="range" id="surface-card-radius" min="0" max="36" step="1"></div></div>
          <div class="surface-card"><strong>Плеер</strong><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="surface-player-alpha-value"></span></div><input type="range" id="surface-player-alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Размытие</span><span class="value" id="surface-player-blur-value"></span></div><input type="range" id="surface-player-blur" min="0" max="48" step="1"></div><div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="surface-player-radius-value"></span></div><input type="range" id="surface-player-radius" min="0" max="36" step="1"></div></div>
          <div class="surface-card"><strong>Боковая панель</strong><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="surface-sidebar-alpha-value"></span></div><input type="range" id="surface-sidebar-alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Размытие</span><span class="value" id="surface-sidebar-blur-value"></span></div><input type="range" id="surface-sidebar-blur" min="0" max="48" step="1"></div><div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="surface-sidebar-radius-value"></span></div><input type="range" id="surface-sidebar-radius" min="0" max="36" step="1"></div></div>
          <div class="surface-card"><strong>Большие панели</strong><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="surface-main-alpha-value"></span></div><input type="range" id="surface-main-alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Размытие</span><span class="value" id="surface-main-blur-value"></span></div><input type="range" id="surface-main-blur" min="0" max="48" step="1"></div><div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="surface-main-radius-value"></span></div><input type="range" id="surface-main-radius" min="0" max="36" step="1"></div></div>
        </div>
      </details>
      <div class="hint">Фоновое размытие создаёт нагрузку на GPU. Если панель слишком тяжёлая, уменьши blur у конкретных категорий — остальные эффекты останутся включёнными.</div>
    </section>

    <section class="page" data-content="editor">
      <div class="selbar">        <button class="btn primary" id="pick-element">Выбрать элемент на странице</button>        <div class="element-selected" id="selected-element">Элемент не выбран. Нажми кнопку, затем щёлкни по нужной панели Яндекс Музыки.</div></div>
      <div class="subtabs" role="tablist">
        <button class="subtab active" data-sub="look">Вид</button><button class="subtab" data-sub="pos">Положение</button><button class="subtab" data-sub="outline">Обводка</button><button class="subtab" data-sub="media">Картинка</button><button class="subtab" data-sub="saved">Сохранённое</button>
      </div>
      <div class="subpage active" data-subpage="look"><div class="card"><div class="card-desc">Выбери элемент прямо на странице Яндекс Музыки, затем задай для него индивидуальное стекло. Редактор сохраняет селектор, чтобы повторно находить элемент после переходов.</div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="element-alpha-value">42%</span></div><input type="range" id="element-alpha" min="0.05" max="1" step="0.01"></div><div class="control"><div class="control-head"><span>Размытие</span><span class="value" id="element-blur-value">18 px</span></div><input type="range" id="element-blur" min="0" max="48" step="1"></div></div>
        <div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="element-radius-value">18 px</span></div><input type="range" id="element-radius" min="0" max="36" step="1"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Цвет стекла элемента</strong><span>Индивидуальная тонировка выбранной панели</span></div><input type="color" id="element-tint" value="#171321"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Цвет текста и значков</strong><span>Отдельный цвет надписей и иконок, в том числе кнопок боковой панели</span></div><input type="color" id="element-content-color" value="#ffffff"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Стеклянный фон элемента</strong><span>Выключи, чтобы только двигать или поворачивать, не меняя вид</span></div><label style="display:flex;align-items:center;gap:7px;font-size:10px"><input type="checkbox" id="element-glass" checked> Включить</label></div>
      </div></div>
      <div class="subpage" data-subpage="pos"><div class="card">        <div class="card-desc">Двигай, поворачивай и масштабируй любой элемент. Работает поверх родных стилей Яндекса и не ломает его вёрстку. Можно перетащить элемент мышью прямо на странице.</div>
        <div class="theme-actions" style="margin-top:8px"><button class="btn primary" id="element-move-start">Перетащить мышью на странице</button><button class="btn" id="element-move-reset">Сбросить положение</button></div>
        <div class="field-row" style="margin-top:12px"><label style="flex:1;font-size:11px;color:#dedbe7">Сдвиг по X, px<input class="field" type="number" id="element-move-x" min="-5000" max="5000" step="1" value="0"></label><label style="flex:1;font-size:11px;color:#dedbe7">Сдвиг по Y, px<input class="field" type="number" id="element-move-y" min="-5000" max="5000" step="1" value="0"></label></div>
<div class="grid2"><div class="control"><div class="control-head"><span>Поворот</span><span class="value" id="element-rotate-value">0°</span></div><input type="range" id="element-rotate" min="-180" max="180" step="1"></div><div class="control"><div class="control-head"><span>Масштаб</span><span class="value" id="element-scale-value">100%</span></div><input type="range" id="element-scale" min="0.1" max="3" step="0.01"></div></div>
        <div class="control"><div class="control-head"><span>Прозрачность элемента целиком</span><span class="value" id="element-elopacity-value">100%</span></div><input type="range" id="element-elopacity" min="0.05" max="1" step="0.01"></div>
        <div class="control"><div class="control-head"><span>Отражение</span></div><select class="field" id="element-flip"><option value="none">Нет</option><option value="h">По горизонтали</option><option value="v">По вертикали</option><option value="hv">В обе стороны</option></select></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Поверх соседей</strong><span>Поднять элемент над остальными, если он перекрывается</span></div><label style="display:flex;align-items:center;gap:7px;font-size:10px"><input type="checkbox" id="element-raise"> Включить</label></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Без обрезки контейнером</strong><span>Элемент можно унести куда угодно, его не скроет область прокрутки или границы блока</span></div><label style="display:flex;align-items:center;gap:7px;font-size:10px"><input type="checkbox" id="element-free" checked> Включить</label></div>
      </div></div>
      <div class="subpage" data-subpage="outline"><div class="card">
<div class="grid2"><div class="control"><div class="control-head"><span>Толщина обводки</span><span class="value" id="element-outline-width-value">0 px</span></div><input type="range" id="element-outline-width" min="0" max="12" step="1"></div><div class="control"><div class="control-head"><span>Прозрачность обводки</span><span class="value" id="element-outline-opacity-value">100%</span></div><input type="range" id="element-outline-opacity" min="0.05" max="1" step="0.01"></div></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Цвет обводки</strong></div><input type="color" id="element-outline-color" value="#ffffff"></div>
        <div class="control"><div class="control-head"><span>Стиль обводки</span></div><select class="field" id="element-outline-style"><option value="solid">Сплошная</option><option value="dashed">Пунктирная</option><option value="dotted">Точечная</option><option value="double">Двойная</option></select></div>
        <div class="control"><div class="control-head"><span>Вынос обводки наружу</span><span class="value" id="element-outline-offset-value">0 px</span></div><input type="range" id="element-outline-offset" min="0" max="24" step="1"></div>
      </div></div>
      <div class="subpage" data-subpage="media"><div class="card">
        <div class="card-desc">Добавь собственную картинку или видео поверх фона кнопки или панели: PNG, JPG, WEBP, GIF, MP4, WEBM. Положение, масштаб и поворот можно настроить ниже или двигать мышью прямо на странице.</div>
        <div class="theme-actions"><button class="btn" id="element-image-pick">Выбрать файл</button><button class="btn" id="element-image-clear">Убрать</button></div>
        <div class="element-selected" id="element-image-status" style="margin-top:8px">Изображение не выбрано</div>
        <div class="control"><div class="control-head"><span>Вписывание изображения</span></div><select class="field" id="element-image-fit"><option value="cover">Заполнить элемент</option><option value="contain">Вписать целиком</option></select></div>
        <div class="control"><div class="control-head"><span>Непрозрачность изображения</span><span class="value" id="element-image-opacity-value">100%</span></div><input type="range" id="element-image-opacity" min="0.1" max="1" step="0.05"></div>
        <div class="theme-actions" style="margin-top:8px"><button class="btn primary" id="element-image-move">Двигать картинку мышью</button><button class="btn" id="element-image-reset">Сбросить положение</button></div>
<div class="grid2"><div class="control"><div class="control-head"><span>Сдвиг по горизонтали</span><span class="value" id="element-image-x-value">0%</span></div><input type="range" id="element-image-x" min="-150" max="150" step="0.5"></div><div class="control"><div class="control-head"><span>Сдвиг по вертикали</span><span class="value" id="element-image-y-value">0%</span></div><input type="range" id="element-image-y" min="-150" max="150" step="0.5"></div></div>
<div class="grid2"><div class="control"><div class="control-head"><span>Масштаб картинки</span><span class="value" id="element-image-zoom-value">100%</span></div><input type="range" id="element-image-zoom" min="0.2" max="5" step="0.01"></div><div class="control"><div class="control-head"><span>Поворот картинки</span><span class="value" id="element-image-rot-value">0°</span></div><input type="range" id="element-image-rot" min="-180" max="180" step="1"></div></div>
      </div></div>
      <div class="subpage" data-subpage="saved">
            <div class="card"><div class="card-title">Сохранённые элементы</div><div class="card-desc">Настройки привязаны к CSS-селекторам. Если Яндекс изменит структуру страницы, конкретный селектор может потребовать выбора заново.</div><div class="element-list" id="element-list"></div><div class="theme-actions" style="margin-top:12px"><button class="btn danger" id="clear-all-outlines">Сбросить обводку у всех элементов</button></div></div>
      <div class="card"><div class="card-title">Вырезание</div><div class="card-desc">Скрывает выбранный блок. Действие обратимо: элемент можно вернуть из списка ниже.</div><div class="theme-actions" style="margin-top:0"><button class="btn danger" id="cut-element">Вырезать выбранный элемент</button><button class="btn danger" id="cut-page-content">Вырезать основную область страницы</button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Область действия вырезания</strong><span>По умолчанию элемент скрывается на всех страницах</span></div><label style="display:flex;align-items:center;gap:7px;font-size:10px"><input type="checkbox" id="cut-all-routes" checked> Все страницы</label></div>
      </div>
            <div class="card"><div class="card-title">Вырезанные элементы и блоки</div><div class="card-desc">Вырезание скрывает выбранный блок и сохраняется после перезапуска. Это обратимое действие: в любой момент можно восстановить элемент. Можно выбрать крупный контейнер, чтобы убрать целый блок или содержимое страницы.</div><div class="element-list" id="cut-element-list"></div></div>
      </div>
      <div class="actionbar">        <div class="editor-actions-inner"><button class="btn primary" id="save-element">Сохранить оформление</button><button class="btn danger" id="remove-element">Удалить оформление</button></div></div>
    </section>

    <section class="page" data-content="themes">
      <div class="card"><div class="card-title">Цветовая система</div><div class="card-desc">Акцент влияет на выделение и интерактивные элементы. Оттенок стекла задаёт общий цвет панелей.</div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Акцентный цвет</strong><span>Основной цвет темы</span></div><input type="color" id="accent"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Оттенок стекла</strong><span>Цвет тонировки прозрачных панелей</span></div><input type="color" id="tint"></div>
      </div>
      <div class="card"><div class="card-title">Theme Studio</div><div class="card-desc">Экспортируй текущую тему в JSON или импортируй тему с другого компьютера. Локальные файлы обоев в JSON не встраиваются.</div><div class="theme-actions"><button class="btn primary" id="export-theme">Экспортировать тему</button><button class="btn" id="import-theme">Импортировать тему</button></div></div>
      <div class="section-head"><h3>Собственные профили</h3><span>До 12 профилей</span></div>
      <div class="card"><div class="card-desc">Сохрани текущие цвета, прозрачность, эффекты и обои как отдельный профиль.</div><div class="field-row"><input class="field" id="profile-name" maxlength="32" placeholder="Название профиля"><button class="btn primary" id="save-profile">Сохранить</button></div><div class="profile-list" id="profile-list"></div></div>
    </section>

    <section class="page" data-content="motion">
      <div class="card">
        <div class="card-title">Реакция на наведение</div>
        <div class="card-desc">Кнопки, вкладки и карточки откликаются на курсор. </div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Анимации включены</strong><span>Главный выключатель. Когда выключен, скин ничего не добавляет на страницу.</span></div><button class="switch" id="anim-master" role="switch" aria-checked="true"></button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Увеличивать кнопки и вкладки</strong><span>Кнопки плеера, вкладки, пункты меню.</span></div><button class="switch" id="anim-buttons" role="switch" aria-checked="true"></button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Карточки и ссылки тоже</strong><span>Альбомы, плейлисты и ссылки увеличиваются вдвое слабее кнопок.</span></div><button class="switch" id="anim-cards" role="switch" aria-checked="true"></button></div>
        <div class="control"><div class="control-head"><span>Эффект при наведении</span></div><select class="field" id="anim-hover"><option value="grow">Увеличение</option><option value="lift">Подъём</option><option value="glow">Свечение</option></select></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Размер при наведении</span><span class="value" id="anim-hover-scale-value"></span></div><input type="range" id="anim-hover-scale" min="1" max="1.2" step="0.01"></div><div class="control"><div class="control-head"><span>Скорость анимации</span><span class="value" id="anim-duration-value"></span></div><input type="range" id="anim-duration" min="60" max="600" step="10"></div></div>
      </div>
      <div class="card"><div class="card-title">Шрифт</div><div class="card-desc">Меняет шрифт всей Яндекс Музыки. Встроенные шрифты работают без интернета и поддерживают русский.</div>
        <div class="control"><div class="control-head"><span>Шрифт интерфейса</span></div><select class="field" id="font-family"><option value="system">Как в Яндекс Музыке (по умолчанию)</option><option value="inter">Inter</option><option value="roboto">Roboto</option><option value="opensans">Open Sans</option><option value="montserrat">Montserrat</option><option value="fira">Fira Sans</option><option value="sourcesans">Source Sans 3</option><option value="lora">Lora (с засечками)</option><option value="mono">DejaVu Sans Mono (моноширинный)</option><option value="custom">Свой (установленный в системе)</option></select></div>
        <div class="control" id="font-custom-row"><div class="control-head"><span>Название установленного шрифта</span></div><input class="field" id="font-custom" type="text" maxlength="60" placeholder="Например: Ubuntu, Segoe UI, Comfortaa"></div>
        <div class="font-sample" id="font-sample">${FONT_SAMPLE}</div>
      </div>
    </section>
    <section class="page" data-content="player">
      <div class="card"><div class="card-title">Визуализатор</div><div class="card-desc">Анимированные полосы или волна поверх панели плеера. Реагирует на звук трека, если Яндекс отдаёт его без ограничений; если нет — включается имитация ритма (она знает только «играет / пауза»).</div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Визуализатор включён</strong><span>Рисуется внутри панели плеера.</span></div><button class="switch" id="viz-enabled" role="switch" aria-checked="true"></button></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Готовый стиль</span></div><select class="field" id="viz-preset"><option value="">Выбрать и применить…</option><option value="classic">Классика</option><option value="neon">Неон</option><option value="soft">Мягкий</option><option value="rhythm">Ритм (резкий отклик)</option><option value="retro">Ретро LED</option><option value="aurora">Аврора</option><option value="club">Клуб</option></select></div><div class="control"><div class="control-head"><span>Вид</span></div><select class="field" id="viz-style"><option value="bars">Полосы</option><option value="mirror">Зеркальные полосы</option><option value="wave">Волна (слоями)</option><option value="area">Плавный спектр</option><option value="dots">Точки</option><option value="led">LED-сегменты</option><option value="pulse">Пульс + полосы</option></select></div></div>
        <div class="control"><div class="control-head"><span>Источник сигнала</span></div><select class="field" id="viz-source"><option value="real">Реальный звук (с запасной имитацией)</option><option value="fake">Только имитация ритма</option></select></div>
        <div class="eco-line" id="viz-status">Статус: выключен</div>
      </div>
      <div class="card"><div class="card-title">Отклик на музыку</div><div class="card-desc">Громкость выравнивается автоматически, поэтому тихие треки и низкая громкость плеера тоже двигают полосы. Басы определяют «удар».</div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Чувствительность</span><span class="value" id="viz-sens-value"></span></div><input type="range" id="viz-sens" min="0.3" max="3" step="0.05"></div><div class="control"><div class="control-head"><span>Плавность</span><span class="value" id="viz-smooth-value"></span></div><input type="range" id="viz-smooth" min="0" max="1" step="0.05"></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Реакция на удар баса</span><span class="value" id="viz-beat-value"></span></div><input type="range" id="viz-beat" min="0" max="1" step="0.05"></div><div class="control"><div class="control-head"><span>Частота кадров</span></div><select class="field" id="viz-fps"><option value="60">60 — максимально живо</option><option value="30">30 — экономнее</option></select></div></div>
      </div>
      <div class="card"><div class="card-title">Оформление</div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Цвет</span></div><select class="field" id="viz-color"><option value="accent">Акцентный цвет темы</option><option value="custom">Свой цвет</option><option value="gradient">Градиент из двух цветов</option><option value="reactive">Меняется с силой баса</option><option value="rainbow">Радуга</option><option value="white">Белый</option></select></div><div class="control"><div class="control-head"><span>Цвета (1 и 2)</span></div><div class="color-pair"><input type="color" id="viz-color1" value="#b38cff"><input type="color" id="viz-color2" value="#4cc9f0"></div></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Толщина полос</span><span class="value" id="viz-thick-value"></span></div><input type="range" id="viz-thick" min="0.25" max="0.95" step="0.05"></div><div class="control"><div class="control-head"><span>Скругление</span><span class="value" id="viz-round-value"></span></div><input type="range" id="viz-round" min="0" max="1" step="0.05"></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Количество полос</span><span class="value" id="viz-density-value"></span></div><input type="range" id="viz-density" min="0.4" max="1.8" step="0.05"></div><div class="control"><div class="control-head"><span>Свечение</span><span class="value" id="viz-glow-value"></span></div><input type="range" id="viz-glow" min="0" max="1" step="0.05"></div></div>
        <div class="grid2"><div class="control"><div class="control-head"><span>Высота относительно панели</span><span class="value" id="viz-height-value"></span></div><input type="range" id="viz-height" min="0.25" max="1" step="0.05"></div><div class="control"><div class="control-head"><span>Прозрачность</span><span class="value" id="viz-opacity-value"></span></div><input type="range" id="viz-opacity" min="0.1" max="1" step="0.05"></div></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Падающие «шапочки»</strong><span>Белые пики над полосами</span></div><button class="switch" id="viz-peaks" role="switch" aria-checked="true"></button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Симметрично от центра</strong><span>Басы посередине, высокие — по краям</span></div><button class="switch" id="viz-symmetric" role="switch" aria-checked="false"></button></div>
      </div>
    </section>
    <section class="page" data-content="advanced">
      <div class="card"><div class="card-title">Собственный CSS</div><div class="card-desc">Добавляй свои правила для оформления отдельных элементов. Код применяется к странице Яндекс Музыки и сохраняется автоматически.</div>
        <textarea class="field" id="css" spellcheck="false" placeholder="/* Например: нижний плеер */\n/* Селекторы Яндекса могут меняться после обновлений */\n"></textarea>
        <div class="control"><button class="btn" id="insert-example">Вставить пример стиля</button></div>
        <div class="hint">Можно использовать переменные: --ymskin-alpha, --ymskin-blur, --ymskin-dim, --ymskin-accent, --ymskin-radius. Для поиска селекторов открой DevTools клавишей F12.</div>
      </div>
      <div class="card"><div class="card-title">Диагностика слоёв</div><div class="card-desc">Если обои или стекло не видны на какой-то странице (например, «Моя волна»), нажми кнопку на этой странице и пришли текст ниже: он показывает, какие слои лежат над обоями.</div><div class="theme-actions"><button class="btn" id="diagnose-layers">Показать слои страницы</button><button class="btn" id="rescan-layers">Снять перекрывающие слои сейчас</button></div><textarea class="field" id="diagnose-output" readonly rows="10" style="margin-top:10px;font-size:10px"></textarea></div>
      <div class="card"><div class="card-title">Авто-экономия</div><div class="card-desc">Когда ресурсы нужнее другим программам, скин ставит видео-обои на паузу, убирает размытие стекла и останавливает визуализатор. Музыка при этом играет как обычно.</div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Авто-экономия включена</strong><span>Главный выключатель.</span></div><button class="switch" id="eco-enabled" role="switch" aria-checked="true"></button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Когда окно в фоне</strong><span>Окно потеряло фокус и вы заняты другим приложением.</span></div><button class="switch" id="eco-blur" role="switch" aria-checked="true"></button></div>
        <div class="control"><div class="control-head"><span>Через сколько секунд после потери фокуса</span><span class="value" id="eco-delay-value"></span></div><input type="range" id="eco-delay" min="3" max="300" step="1"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Когда запущена игра</strong><span>Скин замечает популярные игры по списку процессов (раз в 15 секунд).</span></div><button class="switch" id="eco-game" role="switch" aria-checked="true"></button></div>
        <div class="control"><div class="control-head"><span>Свои игры и программы</span></div><input class="field" id="eco-games" type="text" maxlength="400" placeholder="Имена процессов через запятую, например: mygame, launcher"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Когда ноутбук работает от батареи</strong><span>Продлевает время работы.</span></div><button class="switch" id="eco-battery" role="switch" aria-checked="true"></button></div>
        <div class="control"><div class="control-head"><span>Насколько экономить</span></div><select class="field" id="eco-level"><option value="strong">Максимально: пауза видео, без размытия, без визуализатора</option><option value="light">Мягко: только пауза видео и визуализатора</option></select></div>
        <div class="theme-actions"><button class="btn" id="eco-manual">Включить экономию сейчас</button></div>
        <div class="eco-line" id="eco-status"></div>
      </div>
      <div class="card"><div class="card-title">Системный трей</div><div class="card-desc">Значок рядом с часами: Windows и Linux Mint. Правый клик — меню, левый — показать или скрыть окно.</div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Показывать значок в трее</strong><span>Если значок не появился (например, в GNOME без расширения), окно закрывается как обычно.</span></div><button class="switch" id="tray-enabled" role="switch" aria-checked="true"></button></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Закрытие окна сворачивает в трей</strong><span>Приложение продолжает играть музыку. Выход — в меню значка.</span></div><button class="switch" id="tray-close" role="switch" aria-checked="true"></button></div>
      </div>
      <div class="card"><div class="card-title">Режим разработчика</div><div class="toggle-row"><div class="toggle-copy"><strong>График потребления ресурсов</strong><span>Поверх страницы появляется окошко: нагрузка на процессор, память приложения и JS-куча, кадры в секунду и сколько времени уходит на каждую часть скина. Замеры идут только пока режим включён.</span></div><button class="switch" id="dev-mode" role="switch" aria-checked="false"></button></div></div>
      <div class="footer-actions"><span class="hint">Будь осторожен с глобальными CSS-правилами.</span><button class="btn danger" id="clear-css">Очистить CSS</button></div>
    </section>

    <div class="footer-actions"><span class="hint">YM Skin 4.9.2 · настройки хранятся локально</span><button class="btn" id="reset">Сбросить настройки</button></div>
  </main>
</div>
<div class="devhud" id="devhud" hidden>
  <div class="dev-head"><strong>Режим разработчика</strong><span id="dev-sub">сбор данных…</span></div>
  <div class="dev-row"><span>CPU, % <i class="k a"></i>всё <i class="k b"></i>скин</span><b id="dev-cpu-v"></b></div>
  <canvas id="dev-cpu" width="300" height="46"></canvas>
  <div class="dev-row"><span>Память, МБ <i class="k a"></i>всё <i class="k b"></i>JS-куча</span><b id="dev-mem-v"></b></div>
  <canvas id="dev-mem" width="300" height="46"></canvas>
  <div class="dev-row"><span>Кадры в секунду</span><b id="dev-fps-v"></b></div>
  <canvas id="dev-fps" width="300" height="34"></canvas>
  <div class="dev-table" id="dev-table"></div>
  <div class="dev-foot" id="dev-foot"></div>
</div>
<div class="toast" id="toast"></div>
`;

const DEFAULTS = {
  wallpaper: { type: 'none', src: '', fit: 'cover', opacity: 1, blur: 0, speed: 1 }, dim: 0.22, glass: true,
  playerGlass: true, sidebarGlass: false, panelAlpha: 0.42, blur: 20, saturation: 1.35,
  radius: 18, tint: '#11131b', accent: '#b38cff',
  surfaces: { card: { alpha: 0.38, blur: 16, radius: 18 }, player: { alpha: 0.48, blur: 20, radius: 22 }, sidebar: { alpha: 0.38, blur: 18, radius: 18 }, main: { alpha: 0.24, blur: 12, radius: 22 } },
  elementOverrides: [], cutElements: [], animations: true,
  animationSettings: { buttons: true, cards: true, duration: 200, hoverScale: 1.05, hover: 'grow' },
  pauseWhenHidden: true, devMode: false,
  tray: { enabled: true, closeToTray: true },
  eco: { enabled: true, onBlur: true, blurDelay: 20, onGame: true, onBattery: false, level: 'strong', games: '' },
  visualizer: { enabled: false, style: 'bars', color: 'accent', color1: '#b38cff', color2: '#4cc9f0', source: 'real', sensitivity: 1, opacity: 0.7, height: 0.8, density: 1, thickness: 0.7, rounding: 0.6, smoothing: 0.35, glow: 0.35, beat: 0.6, peaks: true, symmetric: false, fps: 60 },
  font: { family: 'system', custom: '' },
  customCss: '', profiles: []
};

const PAGE_META = {
  home: ['Твой интерфейс. Твои правила.', 'Создай собственный внешний вид Яндекс Музыки — от прозрачного стекла до живых обоев.'],
  wallpaper: ['Фон', 'Поставь свой фон и настрой его так, чтобы он сочетался с интерфейсом.'],
  glass: ['Стекло', 'Управляй материалами, прозрачностью и размытием отдельных поверхностей.'],
  editor: ['Редактор элементов', 'Выбирай конкретные элементы Яндекс Музыки и сохраняй для них собственные материалы.'],
  themes: ['Темы и цвета', 'Акцентный цвет, оттенок стекла, экспорт тем и свои профили.'],
  motion: ['Анимации и текст', 'Реакция на наведение и шрифт интерфейса.'],
  player: ['Плеер', 'Визуализатор звука на панели плеера.'],
  advanced: ['Дополнительно', 'Свой CSS и диагностика слоёв.']
};


let S = null;
let waveTheme = null;
let processed = new WeakMap();
let pendingElements = new Set();
let scanIdleHandle = null;
let scanScheduled = false;
let lastRoute = location.href;
let mutationTimer = null;
let pickerActive = false;
let selectedElement = null;
let selectedSelector = '';
let selectedContentColorEnabled = false;
let selectedPreviewOverride = null;
const appliedOverrides = new Map();
// Cache selector matching per DOM node. React can mutate thousands of nodes;
// repeatedly testing every saved selector on every mutation was needlessly expensive.
let overrideRevision = 0;
// selector -> override, rebuilt only when the override list changes (the outline loop asked for this every frame).
let overrideIndex = new Map();
let overrideIndexSource = null;
let overrideIndexLength = -1;
function overrideBySelector(selector) {
  const list = S?.elementOverrides;
  if (!list || !selector) return undefined;
  if (overrideIndexSource !== list || overrideIndexLength !== list.length || overrideIndexRevision !== overrideRevision) {
    overrideIndex = new Map();
    for (const item of list) if (!overrideIndex.has(item.selector)) overrideIndex.set(item.selector, item);
    overrideIndexSource = list; overrideIndexLength = list.length; overrideIndexRevision = overrideRevision;
  }
  return overrideIndex.get(selector);
}
let overrideIndexRevision = -1;
const overrideMatchCache = new WeakMap();
let previewFrame = 0;
let highlightTimer = 0;
let wpKey = null;
let videoEl = null;
let styleEl;
let customEl;
let bgEl;
let hostEl;
let shadow;
let toastTimer;

function mk(tag, attributes) {
  const node = document.createElement(tag);
  for (const key in attributes || {}) node.setAttribute(key, attributes[key]);
  return node;
}

function hexRgb(hex) {
  const value = String(hex || '#11131b').replace('#', '');
  const n = parseInt(value, 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

function setStyleIfChanged(element, property, value) {
  if (!element) return;
  const normalized = String(value);
  if (element.style.getPropertyValue(property) !== normalized) element.style.setProperty(property, normalized);
}

function notify(message) {
  const node = shadow.getElementById('toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2100);
}

function syncSwitch(id, value) {
  const node = shadow.getElementById(id);
  node.setAttribute('aria-checked', value ? 'true' : 'false');
}

function updateWallpaperPreview() {
  if (!shadow) return;
  const preview = shadow.getElementById('wall-preview');
  if (!preview) return;
  if (!S.wallpaper.src) {
    preview.textContent = 'Предпросмотр выбранных обоев появится здесь';
    return;
  }
  const name = S.wallpaper.src.split('/').pop().split('?')[0].slice(0, 52);
  preview.textContent = `${S.wallpaper.type === 'video' ? 'Видео' : 'Изображение'}: ${name || 'обои установлены'}`;
}

function applyWallpaper() {
  const wallpaper = S.wallpaper;
  const key = `${wallpaper.type}|${wallpaper.src}`;
  if (key === wpKey) {
    if (videoEl) {
      videoEl.playbackRate = wallpaper.speed || 1;
      if (videoWantsPause()) videoEl.pause();
    }
    updateWallpaperPreview();
    return;
  }
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
  }
  wpKey = key;
  videoEl = null;
  bgEl.replaceChildren();
  if (!wallpaper.src) {
    updateWallpaperPreview();
    return;
  }
  if (wallpaper.type === 'video') {
    const video = document.createElement('video');
    video.muted = true;
    video.loop = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.disablePictureInPicture = true;
    video.playbackRate = wallpaper.speed || 1;
    video.setAttribute('aria-hidden', 'true');
    video.addEventListener('loadedmetadata', () => {
      video.playbackRate = wallpaper.speed || 1;
      if (!videoWantsPause() && !document.hidden) video.play().catch(() => {});
    }, { once: true });
    video.addEventListener('error', () => notify('Не удалось загрузить видеообои. Проверь формат или ссылку.'), { once: true });
    video.src = wallpaper.src;
    bgEl.append(video);
    videoEl = video;
    if (!videoWantsPause() && !document.hidden) video.play().catch(() => {});
  } else {
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    image.decoding = 'async';
    image.fetchPriority = 'low';
    image.addEventListener('error', () => notify('Не удалось загрузить изображение обоев. Проверь файл или ссылку.'), { once: true });
    image.src = wallpaper.src;
    bgEl.append(image);
  }
  updateWallpaperPreview();
}

// ---- Hover zoom (the only animation): one tiny stylesheet, no JS at runtime ---------------
const ANIM_BTN = 'button, [role="button"], [role="tab"], [role="menuitem"]';
const ANIM_CARD = 'a[href], article, [data-testid*="card" i], [class*="card" i]';
const ANIM_GUARD = ':not(.ymskin-element-xform):not([data-ymskin-free])';
let animStyleEl = null;
let attributeObserverRef = null;

// "scale"/"translate" are individual CSS properties: they compose with the page's own transform instead of replacing it.
// Same hover behaviour as 4.5.0 (the most predictable one): plain scale / lift / glow, no measuring.
function animCss(a) {
  const dur = Math.round(a.duration * 0.6);
  const ease = 'cubic-bezier(.22,.8,.24,1)';
  const sc = a.hoverScale, card = 1 + (sc - 1) * 0.5;
  const glow = 'box-shadow: 0 0 0 1px color-mix(in srgb, var(--ymskin-accent) 55%, transparent), 0 0 16px color-mix(in srgb, var(--ymskin-accent) 45%, transparent);';
  const effect = (scaleValue) => a.hover === 'lift' ? 'translate: 0 -3px; box-shadow: 0 10px 24px rgba(0,0,0,.3);'
    : a.hover === 'glow' ? glow : `scale: ${scaleValue};`;
  let css = `html.ymskin-hover :is(${ANIM_BTN}, ${ANIM_CARD})${ANIM_GUARD} { transition: scale ${dur}ms ${ease}, translate ${dur}ms ${ease}, box-shadow ${dur}ms ${ease}, background-color .18s ease, color .18s ease, border-color .18s ease, opacity .18s ease !important; }\n`;
  if (a.cards) css += `html.ymskin-hover :where(${ANIM_CARD})${ANIM_GUARD}:hover { ${effect(card.toFixed(3))} }\n`;
  css += `html.ymskin-hover :is(${ANIM_BTN})${ANIM_GUARD}:hover { ${effect(sc)} }\n`;
  // A hovered, enlarged card must not be painted under its neighbours (zero specificity: page z-index wins).
  if (a.hover !== 'glow') css += `html.ymskin-hover :where(:is(${ANIM_BTN}, ${ANIM_CARD})${ANIM_GUARD}:hover) { z-index: 6; }\n`;
  return css;
}

function applyAnimations() {
  if (!S || !animStyleEl) return;
  const a = S.animationSettings;
  const on = Boolean(S.animations && a.buttons);
  document.documentElement.classList.toggle('ymskin-hover', on);
  const css = on ? animCss(a) : '';
  if (animStyleEl.textContent !== css) animStyleEl.textContent = css;
}

// ---- Eco state (decided by the main process), fonts, visualizer bridge ---------------------
let ecoState = { active: false, reasons: [], level: 'strong', game: '' };
let fontStyleEl = null;
let vizInjected = false;
let vizLastConfig = '';
let vizStatus = 'idle';
const VIZ_RANGES = [['viz-sens', 'sensitivity'], ['viz-smooth', 'smoothing'], ['viz-beat', 'beat'], ['viz-thick', 'thickness'], ['viz-round', 'rounding'], ['viz-density', 'density'], ['viz-glow', 'glow'], ['viz-height', 'height'], ['viz-opacity', 'opacity']];
const VIZ_PRESETS = {
  classic: { style: 'bars', color: 'accent', thickness: 0.7, rounding: 0.6, density: 1, glow: 0.2, smoothing: 0.35, beat: 0.4, peaks: true, symmetric: false, opacity: 0.7, height: 0.8 },
  neon: { style: 'bars', color: 'gradient', color1: '#ff2bd6', color2: '#00e5ff', thickness: 0.6, rounding: 1, density: 1, glow: 0.9, smoothing: 0.3, beat: 0.8, peaks: true, symmetric: false, opacity: 0.85, height: 0.9 },
  soft: { style: 'area', color: 'accent', thickness: 0.5, rounding: 1, density: 0.7, glow: 0.5, smoothing: 0.8, beat: 0.3, peaks: false, symmetric: false, opacity: 0.6, height: 0.8 },
  rhythm: { style: 'mirror', color: 'reactive', color1: '#7c5cff', color2: '#ff4d6d', thickness: 0.75, rounding: 0.5, density: 1.1, glow: 0.4, smoothing: 0.05, beat: 1, peaks: true, symmetric: false, opacity: 0.8, height: 1 },
  retro: { style: 'led', color: 'gradient', color1: '#39ff7a', color2: '#ffb020', thickness: 0.75, rounding: 0.3, density: 0.9, glow: 0.45, smoothing: 0.2, beat: 0.3, peaks: false, symmetric: false, opacity: 0.85, height: 0.9 },
  aurora: { style: 'wave', color: 'gradient', color1: '#6ee7ff', color2: '#a78bfa', thickness: 0.6, rounding: 1, density: 1, glow: 0.8, smoothing: 0.5, beat: 0.5, peaks: false, symmetric: false, opacity: 0.8, height: 1 },
  club: { style: 'pulse', color: 'rainbow', thickness: 0.7, rounding: 0.8, density: 1.2, glow: 0.7, smoothing: 0.15, beat: 1, peaks: false, symmetric: true, opacity: 0.85, height: 1 }
};
const ECO_REASONS = { manual: 'включена вручную', hidden: 'окно скрыто', background: 'окно в фоне', game: 'запущена игра', battery: 'работа от батареи' };

function normalizeEco(state) {
  const base = { active: false, reasons: [], level: 'strong', game: '' };
  if (!state || typeof state !== 'object') return base;
  return { active: state.active === true, reasons: Array.isArray(state.reasons) ? state.reasons : [], level: state.level === 'light' ? 'light' : 'strong', game: typeof state.game === 'string' ? state.game : '' };
}

function videoWantsPause() { return (document.hidden && S.pauseWhenHidden) || ecoState.active; }

function syncVideoPlayback() {
  if (!videoEl) return;
  if (videoWantsPause()) { videoEl.pause(); return; }
  if (document.hidden) return;
  videoEl.playbackRate = S.wallpaper.speed || 1;
  videoEl.play().catch(() => {});
}

function updateEcoStatus() {
  const status = shadow?.getElementById('eco-status');
  if (!status) return;
  status.textContent = ecoState.active
    ? `Сейчас экономия включена: ${ecoState.reasons.map((reason) => ECO_REASONS[reason] || reason).join(', ')}${ecoState.game ? ` (${ecoState.game})` : ''}.`
    : 'Сейчас всё работает в полную силу.';
  shadow.getElementById('eco-manual').textContent = ecoState.reasons.includes('manual') ? 'Выключить экономию' : 'Включить экономию сейчас';
}

function applyEco() {
  const root = document.documentElement;
  root.classList.toggle('ymskin-eco', ecoState.active);
  root.classList.toggle('ymskin-eco-strong', ecoState.active && ecoState.level === 'strong');
  syncVideoPlayback();
  applyVisualizer();
  updateEcoStatus();
}

function fontFamilyCss(font) {
  if (!font || font.family === 'system') return '';
  if (font.family === 'custom') return font.custom ? `"${font.custom}", system-ui, sans-serif` : '';
  const def = FONT_DEFS[font.family];
  return def ? `"YMS ${font.family}", ${def.fallback}` : '';
}

function fontCss(font) {
  const family = fontFamilyCss(font);
  if (!family) return '';
  const def = FONT_DEFS[font.family];
  const faces = def ? def.faces.map(([file, weight]) => `@font-face { font-family: "YMS ${font.family}"; src: url("ymskin://font/${file}") format("woff"); font-weight: ${weight}; font-style: normal; font-display: swap; }`).join('\n') : '';
  // Icons keep their own fonts; everything else follows the chosen one.
  return `${faces}\nhtml.ymskin-font :is(body, body *):not(svg):not(svg *):not(i):not([class*="icon" i]) { font-family: ${family} !important; }`;
}

function applyFont() {
  if (!fontStyleEl) return;
  const css = fontCss(S.font);
  document.documentElement.classList.toggle('ymskin-font', Boolean(css));
  if (fontStyleEl.textContent !== css) fontStyleEl.textContent = css;
  const sample = shadow?.getElementById('font-sample');
  if (sample) sample.style.fontFamily = fontFamilyCss(S.font) || '';
}

function updateVizStatus() {
  const node = shadow?.getElementById('viz-status');
  if (!node) return;
  node.textContent = !S.visualizer.enabled ? 'Статус: выключен'
    : vizStatus === 'real' ? 'Статус: реагирует на реальный звук'
    : vizStatus === 'fake' ? 'Статус: имитация ритма (реальный звук недоступен)'
    : 'Статус: ждёт воспроизведения';
}

function applyVisualizer() {
  const viz = S.visualizer;
  document.documentElement.classList.toggle('ymskin-viz-on', viz.enabled);
  if (!vizInjected && viz.enabled) {
    try {
      webFrame.executeJavaScript(fs.readFileSync(path.join(__dirname, 'src', 'visualizer-main.js'), 'utf8'));
      vizInjected = true;
    } catch (error) { console.warn('[YM Skin] Визуализатор не запущен:', error.message); }
  }
  if (!vizInjected) return;
  // Eco mode pauses the canvas; the main-world script stops its animation loop entirely.
  const config = JSON.stringify({ ...viz, paused: ecoState.active, fps: viz.fps === 30 ? 30 : 60 });
  if (config === vizLastConfig) return;
  vizLastConfig = config;
  window.postMessage({ __ymskinViz: JSON.parse(config) }, '*');
  updateVizStatus();
}

// ---- Undo / redo (Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z) of every saved setting -----------------------------
const undoStack = { past: [], future: [], last: null, timer: 0, applying: false };

function historyRecord() {
  if (undoStack.applying || !S) return;
  if (undoStack.last === null) { undoStack.last = JSON.stringify(S); return; }
  clearTimeout(undoStack.timer);
  // Slider drags produce dozens of changes per second: they merge into one step.
  undoStack.timer = setTimeout(historyFlush, 400);
}

function historyFlush() {
  clearTimeout(undoStack.timer);
  undoStack.timer = 0;
  if (undoStack.applying || !S) return;
  const now = JSON.stringify(S);
  if (now === undoStack.last) return;
  undoStack.past.push(undoStack.last);
  if (undoStack.past.length > 60) undoStack.past.shift();
  undoStack.future.length = 0;
  undoStack.last = now;
}

function historyRestore(json) {
  undoStack.applying = true;
  try {
    S = JSON.parse(json);
    undoStack.last = json;
    pickerActive = false;
    selectedElement = null;
    selectedSelector = '';
    selectedPreviewOverride = null;
    overrideIndexSource = null;
    overrideRevision++;
    document.documentElement.classList.remove('ymskin-picking');
    clearGlass();
    applyCuts();
    if (S.glass || S.playerGlass || S.sidebarGlass || S.elementOverrides.length) scan();
    wpKey = null;
    applyAll();
    syncControls();
    save(true);
  } finally { undoStack.applying = false; }
}

function historyStep(direction) {
  historyFlush();
  const from = direction < 0 ? undoStack.past : undoStack.future;
  if (!from.length) { notify(direction < 0 ? 'Нечего отменять' : 'Нечего возвращать'); return; }
  (direction < 0 ? undoStack.future : undoStack.past).push(undoStack.last);
  historyRestore(from.pop());
  notify(direction < 0 ? 'Отменено (Ctrl+Y — вернуть)' : 'Возвращено');
}

function isTextField(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  return target.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'color', 'file'].includes((target.type || '').toLowerCase());
}

function applyAll() {
  const root = document.documentElement;
  setStyleIfChanged(root, '--ymskin-dim', S.dim);
  setStyleIfChanged(root, '--ymskin-alpha', S.panelAlpha);
  setStyleIfChanged(root, '--ymskin-blur', `${S.blur}px`);
  setStyleIfChanged(root, '--ymskin-fit', S.wallpaper.fit);
  setStyleIfChanged(root, '--ymskin-wall-opacity', S.wallpaper.opacity);
  setStyleIfChanged(root, '--ymskin-wall-blur', `${S.wallpaper.blur}px`);
  setStyleIfChanged(root, '--ymskin-saturation', S.saturation);
  setStyleIfChanged(root, '--ymskin-radius', `${S.radius}px`);
  setStyleIfChanged(root, '--ymskin-tint-rgb', hexRgb(S.tint));
  setStyleIfChanged(root, '--ymskin-accent', S.accent);
  for (const [name, values] of Object.entries(S.surfaces || {})) {
    setStyleIfChanged(root, `--ymskin-${name}-alpha`, values.alpha);
    setStyleIfChanged(root, `--ymskin-${name}-blur`, `${values.blur}px`);
    setStyleIfChanged(root, `--ymskin-${name}-radius`, `${values.radius}px`);
  }
  root.classList.toggle('ymskin-noblur', Object.values(S.surfaces || {}).every((surface) => surface.blur === 0));
  if (customEl.textContent !== S.customCss) customEl.textContent = S.customCss;
  if (hostEl) setStyleIfChanged(hostEl, '--accent', S.accent);
  applyWallpaper();
  applyAnimations();
  applyFont();
  applyVisualizer();
  updateStats();
}

function updateStats() {
  if (!shadow) return;
  const blur = shadow.getElementById('stat-blur');
  const alpha = shadow.getElementById('stat-alpha');
  const wall = shadow.getElementById('stat-wall');
  if (blur) blur.textContent = `${S.blur} px`;
  if (alpha) alpha.textContent = `${Math.round(S.panelAlpha * 100)}%`;
  if (wall) wall.textContent = !S.wallpaper.src ? 'Нет' : S.wallpaper.type === 'video' ? 'Видео' : 'Изображение';
}

const SKIN_CLASSES = ['ymskin-glass', 'ymskin-blur', 'ymskin-player-glass', 'ymskin-sidebar-glass', 'ymskin-element-override', 'ymskin-picker-highlight'];
// Classes owned by the glass pass only. processElement must not strip override/picker
// classes: it used to, and then returned early for small/off-screen elements without
// re-applying them, leaving an outline frame with no styled element behind it.
const GLASS_CLASSES = SKIN_CLASSES.slice(0, 4);
const ENGINE_CLASSES = ['ymskin-cut'];
const OWN_CLASSES = new Set([...SKIN_CLASSES, ...ENGINE_CLASSES]);
const SCAN_SELECTOR = 'div,main,aside,nav,section,article,button,a,[role],[data-testid]';

function cleanClassValue(value) {
  return String(value || '').split(/\s+/).filter((name) => name && !OWN_CLASSES.has(name)).sort().join(' ');
}

function cleanClassName(element) {
  return cleanClassValue(Array.from(element.classList || []).join(' '));
}

// Properties that React/animations rewrite many times per second (progress bars,
// carousels, fades). They cannot change which glass material an element needs, so
// they are ignored; otherwise each tick re-measured the element and re-ran the scan.
const VOLATILE_STYLE_RE = /(?:^|;)\s*(?:transform|translate|rotate|scale|opacity|will-change|transition[\w-]*|animation[\w-]*|clip-path)\s*:[^;]*/gi;
function cleanInlineStyleValue(value) {
  return String(value || '').replace(/--ymskin-[\w-]+\s*:[^;]+;?/gi, '').replace(VOLATILE_STYLE_RE, '').trim();
}

function cleanInlineStyle(element) {
  return cleanInlineStyleValue(element.getAttribute('style') || '');
}

function surfaceFor(element, computed, rect) {
  const fixedLike = computed.position === 'fixed' || computed.position === 'sticky';
  if (fixedLike && rect.width > Math.min(420, innerWidth * .42) && rect.height < 190 && rect.bottom > innerHeight - 205) return 'player';
  if (fixedLike && rect.left < 22 && rect.width > 130 && rect.width < innerWidth * .38 && rect.height > innerHeight * .55) return 'sidebar';
  if (rect.width > innerWidth * .58 && rect.height > innerHeight * .42) return 'main';
  return 'card';
}

function elementSignature(element) {
  return `${cleanClassName(element)}|${cleanInlineStyle(element)}|${element.getAttribute('aria-label') || ''}|${element.getAttribute('role') || ''}|${element.getAttribute('data-testid') || ''}`;
}

function hasGlassState(element) {
  for (const name of GLASS_CLASSES) if (element.classList.contains(name)) return true;
  return element.dataset.ymskinSurface !== undefined || element.style.getPropertyValue('--ymskin-rgb') !== '';
}

// Batched in four phases so the browser lays the page out once per batch instead of once per element:
//   1. skip unchanged elements, 2. strip our previous classes (writes), 3. measure everything (reads only),
//   4. apply the new classes (writes). The old one-element-at-a-time code interleaved a write and a read for
//   every element, which forced a synchronous reflow each time.
function processBatch(elements, force = false) {
  const work = [];
  for (const element of elements) {
    if (!element || !element.isConnected || element.nodeType !== 1 || SKIP_TAGS.has(element.tagName) || element.hasAttribute('data-ymskin-placeholder') || element.hasAttribute('data-ymskin-media-layer') || element.hasAttribute('data-ymskin-visualizer') || element.closest('#ymskin-ui')) continue;
    const signature = elementSignature(element);
    const previous = processed.get(element);
    if (!force && previous && previous.signature === signature && previous.classes.every((name) => element.classList.contains(name))) {
      // A matching selector may have been added since the last pass; keep overrides
      // in sync without forcing a full-page querySelectorAll after every DOM batch.
      applyOverridesToElement(element);
      continue;
    }
    work.push({ element, signature });
  }
  if (!work.length) return;

  // Phase 2: remove only what is actually there; untouched elements cause no style invalidation at all.
  for (const { element } of work) {
    if (!hasGlassState(element)) continue;
    element.classList.remove(...GLASS_CLASSES);
    element.style.removeProperty('--ymskin-rgb');
    element.removeAttribute('data-ymskin-surface');
  }

  // Phase 3: measure (one layout for the whole batch).
  for (const item of work) {
    const { element } = item;
    const rect = element.getBoundingClientRect();
    if (rect.width < 160 || rect.height < 48 || rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth) { item.small = true; continue; }
    const computed = getComputedStyle(element);
    item.match = RGB_RE.exec(computed.backgroundColor);
    item.position = computed.position;
    item.waveSurface = waveTheme?.surfaceFor(element, computed, rect, true) || null;
    item.baseSurface = surfaceFor(element, { position: item.position }, rect);
  }

  // Phase 4: apply.
  for (const item of work) {
    const { element, signature } = item;
    if (item.small) {
      processed.set(element, { signature, classes: [] });
      // Small elements (sidebar buttons, round icons) still need their saved overrides.
      applyOverridesToElement(element, true);
      continue;
    }
    const match = item.match;
    const alpha = match && match[4] !== undefined ? Number(match[4]) : 1;
    const parentGlass = element.parentElement && element.parentElement.closest('.ymskin-glass');
    // A wave card nested in another glass layer is not a surface of its own (the check lives here because
    // the parent's classes are only final once the parent has been applied).
    const waveSurface = parentGlass ? null : item.waveSurface;
    const surface = waveSurface || item.baseSurface;
    const applied = [];
    const hasBackground = Boolean(match && alpha > 0.025);

    if (S.glass && (hasBackground || waveSurface)) {
      const baseRgb = match ? `${match[1]},${match[2]},${match[3]}` : hexRgb(S.tint);
      element.style.setProperty('--ymskin-rgb', baseRgb);
      element.dataset.ymskinSurface = surface;
      element.classList.add('ymskin-glass');
      applied.push('ymskin-glass');
      const surfaceSettings = S.surfaces?.[surface];
      if (!parentGlass && surfaceSettings && surfaceSettings.blur > 0) {
        element.classList.add('ymskin-blur');
        applied.push('ymskin-blur');
      }
    }
    if (surface === 'player' && S.playerGlass) {
      element.dataset.ymskinSurface = 'player';
      element.classList.add('ymskin-player-glass');
      applied.push('ymskin-player-glass');
    }
    if (surface === 'sidebar' && S.sidebarGlass) {
      element.dataset.ymskinSurface = 'sidebar';
      element.classList.add('ymskin-sidebar-glass');
      applied.push('ymskin-sidebar-glass');
    }
    processed.set(element, { signature, classes: applied });
    applyOverridesToElement(element, true);
  }
  // Everything queued right now was caused by our own writes just above (JS is single-threaded and the page
  // cannot have changed anything in between), so drop it instead of routing it through the observer again.
  attributeObserverRef?.takeRecords();
}

function processElement(element, force = false) { processBatch([element], force); }

function scheduleIdleScan() {
  if (scanScheduled || pendingElements.size === 0) return;
  scanScheduled = true;
  const flush = perfWrap('Сканирование элементов', (deadline) => {
    scanScheduled = false;
    // Batches of 30 keep each synchronous chunk short while still amortising the single layout pass.
    let count = 0;
    // Time-bounded: with the cheap batched pass 90 elements finish in a few ms and would leave the idle period unused.
    const cap = deadline.didTimeout ? 90 : 900;
    while (pendingElements.size && count < cap && (deadline.didTimeout || deadline.timeRemaining() > 3)) {
      const batch = [];
      for (const element of pendingElements) {
        pendingElements.delete(element);
        batch.push(element);
        if (batch.length >= 30) break;
      }
      processBatch(batch, false);
      count += batch.length;
    }
    if (pendingElements.size) scheduleIdleScan();
  });
  if (typeof requestIdleCallback === 'function') scanIdleHandle = requestIdleCallback(flush, { timeout: 450 });
  else scanIdleHandle = setTimeout(() => flush({ didTimeout: true, timeRemaining: () => 8 }), 16);
}

function enqueueSubtree(root, force = false) {
  if (!root || root.nodeType !== 1 || root.closest?.('#ymskin-ui')) return;
  if (root.matches?.(SCAN_SELECTOR)) pendingElements.add(root);
  root.querySelectorAll?.(SCAN_SELECTOR).forEach((element) => pendingElements.add(element));
  if (force) {
    // Force re-evaluation only on a route change, not for every React mutation.
    pendingElements.forEach((element) => processed.delete(element));
  }
  scheduleIdleScan();
}

function scan(force = false) {
  if ((!S.glass && !S.playerGlass && !S.sidebarGlass && !(S.elementOverrides || []).length) || !document.body) return;
  enqueueSubtree(document.body, force);
}

function scheduleScan(force = false, delay = 180) {
  clearTimeout(mutationTimer);
  mutationTimer = setTimeout(() => scan(force), delay);
}

function clearGlass() {
  document.querySelectorAll('[data-ymskin-outline-layer]').forEach((layer) => layer.remove());
  for (const element of outlineElements) outlineResizeObserver?.unobserve(element);
  outlineElements.clear();
  document.querySelectorAll('.ymskin-glass, .ymskin-player-glass, .ymskin-sidebar-glass, .ymskin-element-override, .ymskin-element-xform, .ymskin-picker-highlight').forEach((node) => {
    node.classList.remove(...SKIN_CLASSES);
    node.style.removeProperty('--ymskin-rgb');
    node.removeAttribute('data-ymskin-surface');
    clearOverrideStyles(node);
  });
  restoreWaveCleared();
  restoreWallpaperHome();
  processed = new WeakMap();
  pendingElements.clear();
  appliedOverrides.clear();
}

const OVERRIDE_VARS = ['alpha', 'blur', 'radius', 'tint', 'content-color', 'outline-width', 'outline-color', 'outline-style', 'outline-offset', 'image', 'image-fit', 'image-opacity', 'tx', 'ty', 'rot', 'sx', 'sy', 'opacity', 'image-x', 'image-y', 'image-zoom', 'image-rot'];
// One place that fully undoes setOverrideStyles(); it used to be copy-pasted three times
// and each copy had to be kept in sync by hand.
function clearOverrideStyles(element) {
  exitFree(element);
  delete element.dataset.ymskinHasImage;
  removeMediaLayer(element);
  element.classList.remove('ymskin-element-override', 'ymskin-element-xform');
  for (const key of OVERRIDE_VARS) element.style.removeProperty(`--ymskin-element-${key}`);
  delete element.dataset.ymskinHasImage;
  delete element.dataset.ymskinContentColor;
  delete element.dataset.ymskinNoglass;
  delete element.dataset.ymskinRaise;
  removeOutlineLayer(element);
  restoreImagePosition(element);
}

function restoreImagePosition(element) {
  if (element?.dataset?.ymskinPositionAdjusted === 'true') {
    element.style.removeProperty('position');
    delete element.dataset.ymskinPositionAdjusted;
  }
}

function expandRadius(radius, spread, factor = 1) {
  const parts = String(radius || '0px').trim().split(/\s+/).filter(Boolean);
  const scaled = (value) => (factor === 1 ? value : `${(parseFloat(value) || 0) * factor}${/%$/.test(value) ? '%' : 'px'}`);
  const x = scaled(parts[0] || '0px');
  const y = scaled(parts[1] || parts[0] || '0px');
  return `calc(${x} + ${spread}px) calc(${y} + ${spread}px)`;
}

// Layer geometry is cached: scroll/resize fire many times per second, and rewriting
// identical inline styles + calling getComputedStyle() every time forced needless style
// recalculation. Radii/visibility are re-read at most every 400 ms (or immediately
// when the editor changes something).
const outlineMeta = new WeakMap();
let outlineDirty = false;
let outlineBurstUntil = 0;
function outlineTouches(target) {
  if (!outlineElements.size) return false;
  if (!(target instanceof Element)) return true;
  for (const element of outlineElements) if (element === target || element.contains(target) || target.contains(element)) return true;
  return false;
}

function kickOutlineSync(ms = 700) {
  if (!outlineElements.size && !freeEntries.size) return;
  outlineBurstUntil = Math.max(outlineBurstUntil, performance.now() + ms);
  scheduleOutlineSync();
}

function setLayerDisplay(layer, value) {
  // The stylesheet rule is "display:block !important", so a plain inline
  // display:none never won and hidden elements left a stray frame on screen.
  if (layer.style.getPropertyValue('display') !== value || layer.style.getPropertyPriority('display') !== 'important') {
    layer.style.setProperty('display', value, 'important');
  }
}

// Ancestors that clip their content (overflow other than visible). The list is rebuilt
// with the radii refresh; rects are read live so scrolling stays correct.
function clipBoxFor(element, meta, now) {
  if (!meta.clipers || now - (meta.clipersTime || 0) > 400 || meta.clipersFor !== element) {
    const list = [];
    let absolute = getComputedStyle(element).position === 'absolute';
    const fixed = getComputedStyle(element).position === 'fixed';
    for (let node = element.parentElement; node && !fixed && node !== document.documentElement; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if (absolute) {
        // An absolutely positioned box ignores clipping of ancestors below its containing block.
        if (cs.position === 'static') continue;
        absolute = false;
      }
      if (node === document.body) break;
      if (/(hidden|clip|auto|scroll)/.test(cs.overflowX + cs.overflowY)) list.push(node);
      if (cs.position === 'fixed') break;
    }
    meta.clipers = list; meta.clipersTime = now; meta.clipersFor = element;
  }
  const box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (const node of meta.clipers) {
    if (!node.isConnected) continue;
    const r = node.getBoundingClientRect();
    box.left = Math.max(box.left, r.left); box.top = Math.max(box.top, r.top);
    box.right = Math.min(box.right, r.right); box.bottom = Math.min(box.bottom, r.bottom);
  }
  return box;
}

function positionOutlineLayer(element, layer, override, fresh = false) {
  // Returns true when the frame moved/resized (the sync loop keeps running while it does).
  if (!element?.isConnected || !layer?.isConnected) return false;
  const width = Math.max(0, Number(override.outlineWidth) || 0);
  const offset = Math.max(0, Number(override.outlineOffset) || 0);
  const spread = width + offset;
  if (width <= 0) { setLayerDisplay(layer, 'none'); return false; }
  const rect = element.getBoundingClientRect();
  const xf = xformValues(override);
  const offscreen = rect.bottom + spread < 0 || rect.top - spread > innerHeight || rect.right + spread < 0 || rect.left - spread > innerWidth;
  if (!rect.width || !rect.height || offscreen) { setLayerDisplay(layer, 'none'); return false; }

  const now = performance.now();
  let meta = outlineMeta.get(layer);
  if (!meta || fresh || now - meta.time > 400) {
    const computed = getComputedStyle(element);
    const visible = computed.display !== 'none' && computed.visibility !== 'hidden'
      && (typeof element.checkVisibility !== 'function' || element.checkVisibility());
    meta = {
      time: now, visible, key: '', clipers: meta?.clipers, clipersTime: meta?.clipersTime, clipersFor: meta?.clipersFor,
      radii: [computed.borderTopLeftRadius, computed.borderTopRightRadius, computed.borderBottomRightRadius, computed.borderBottomLeftRadius]
    };
    outlineMeta.set(layer, meta);
  }
  if (!meta.visible) { setLayerDisplay(layer, 'none'); return false; }

  const color = /^#[0-9a-f]{6}$/i.test(override.outlineColor || '') ? override.outlineColor : '#ffffff';
  const style = ['solid', 'dashed', 'dotted', 'double'].includes(override.outlineStyle) ? override.outlineStyle : 'solid';
  const opacity = Math.min(1, Math.max(0.05, Number(override.outlineOpacity ?? 1) || 1));
  // Clip the frame by the same overflow boundaries that clip the element itself
  // (carousels, scroll areas, the window edge); otherwise it was drawn over neighbours.
  const rotated = xf.rot !== 0;
  // A rotated element's getBoundingClientRect() is the axis-aligned bounding box of the
  // rotated shape. Rebuild the frame from the layout size around the same centre and rotate it.
  const baseW = rotated ? element.offsetWidth * xf.scale : rect.width;
  const baseH = rotated ? element.offsetHeight * xf.scale : rect.height;
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const left = (rotated ? cx - baseW / 2 : rect.left) - spread, top = (rotated ? cy - baseH / 2 : rect.top) - spread;
  const boxW = baseW + spread * 2, boxH = baseH + spread * 2;
  const clip = (rotated || element.dataset.ymskinFree === 'true') ? { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 } : clipBoxFor(element, meta, now);
  if (clip.right <= clip.left || clip.bottom <= clip.top || clip.right <= left || clip.left >= left + boxW || clip.bottom <= top || clip.top >= top + boxH) {
    setLayerDisplay(layer, 'none');
    return false;
  }
  const inset = [Math.max(0, clip.top - top), Math.max(0, left + boxW - clip.right), Math.max(0, top + boxH - clip.bottom), Math.max(0, clip.left - left)].map((v) => Math.round(v * 10) / 10);
  const key = `${left}|${top}|${boxW}|${boxH}|${xf.rot}|${xf.scale}|${spread}|${width}|${style}|${color}|${opacity}|${inset.join(',')}|${meta.radii.join('|')}`;
  if (meta.key === key) { setLayerDisplay(layer, 'block'); return false; }
  meta.key = key;
  const box = layer.style;
  setLayerDisplay(layer, 'block');
  box.left = `${left}px`;
  box.top = `${top}px`;
  box.width = `${boxW}px`;
  box.height = `${boxH}px`;
  box.transform = rotated ? `rotate(${xf.rot}deg)` : 'none';
  box.border = `${width}px ${style} ${color}`;
  box.opacity = String(opacity);
  box.clipPath = inset.some((v) => v > 0) ? `inset(${inset.map((v) => `${v}px`).join(' ')})` : 'none';
  box.borderTopLeftRadius = expandRadius(meta.radii[0], spread, xf.scale);
  box.borderTopRightRadius = expandRadius(meta.radii[1], spread, xf.scale);
  box.borderBottomRightRadius = expandRadius(meta.radii[2], spread, xf.scale);
  box.borderBottomLeftRadius = expandRadius(meta.radii[3], spread, xf.scale);
  return true;
}

// Remove any outline frame that no tracked element owns (e.g. after a React re-render
// replaced the element, or a state mismatch). Guarantees no stray frames stay on screen.
function sweepOrphanOutlineLayers() {
  if (!document.body) return;
  const owned = new Set();
  for (const element of outlineElements) {
    const layer = outlineLayers.get(element);
    if (layer) owned.add(layer);
  }
  for (const node of Array.from(document.body.children)) {
    if (node.hasAttribute?.('data-ymskin-outline-layer') && !owned.has(node)) node.remove();
  }
}

function scheduleOutlineSync() {
  scheduleFreeSync();
  if (outlineSyncFrame || (!outlineElements.size && !outlineDirty)) return;
  outlineSyncFrame = requestAnimationFrame(perfWrap('Обводки', () => {
    outlineSyncFrame = 0;
    const dirty = outlineDirty;
    outlineDirty = false;
    const stale = [];
    let moving = false;
    for (const element of outlineElements) {
      const layer = outlineLayers.get(element);
      const override = element === selectedElement && selectedPreviewOverride
        ? selectedPreviewOverride
        : overrideBySelector(appliedOverrides.get(element));
      if (!element.isConnected || !layer?.isConnected || !override) { stale.push(element); continue; }
      if (positionOutlineLayer(element, layer, override)) moving = true;
    }
    for (const element of stale) removeOutlineLayer(element);
    // Hover/press transitions and CSS animations move elements without any DOM event we
    // could observe; keep following the element until it stops moving.
    if (moving || performance.now() < outlineBurstUntil) scheduleOutlineSync();
    if (dirty || stale.length) sweepOrphanOutlineLayers();
  }));
}

function updateOutlineLayer(element, override) {
  const width = Math.max(0, Number(override.outlineWidth) || 0);
  let layer = outlineLayers.get(element);
  if (width <= 0 || !document.body) {
    if (layer) { layer.remove(); outlineMeta.delete(layer); outlineDirty = true; }
    outlineLayers.delete(element);
    outlineElements.delete(element);
    outlineResizeObserver?.unobserve(element);
    delete element.dataset.ymskinOutline;
    if (outlineDirty) scheduleOutlineSync();
    return;
  }
  if (!layer || !layer.isConnected) {
    layer = document.createElement('span');
    layer.className = 'ymskin-outline-layer';
    layer.dataset.ymskinOutlineLayer = 'true';
    layer.setAttribute('aria-hidden', 'true');
    layer.setAttribute('role', 'presentation');
    document.body.appendChild(layer);
    outlineLayers.set(element, layer);
    outlineDirty = true;
    if (element.dataset.ymskinFree === 'true') { promoteToTopLayer(layer); liftUiAboveTopLayer(); }
  }
  element.dataset.ymskinOutline = 'overlay';
  outlineElements.add(element);
  outlineResizeObserver?.observe(element);
  positionOutlineLayer(element, layer, override, true);
}

function removeOutlineLayer(element) {
  const layer = outlineLayers.get(element);
  if (layer) { layer.remove(); outlineMeta.delete(layer); outlineDirty = true; }
  outlineLayers.delete(element);
  outlineElements.delete(element);
  outlineResizeObserver?.unobserve(element);
  if (element?.dataset) delete element.dataset.ymskinOutline;
}

// ---- Free mode (escape ancestor clipping) -------------------------------------------
// A moved element used to be cut off by the nearest overflow:hidden/auto ancestor (e.g. the page
// scroll area). Re-parenting the node would break React (removeChild on the old parent), so
// instead the node stays where it is in the DOM and is promoted to the top layer with the
// Popover API. A hidden placeholder keeps its slot in the layout and acts as the anchor: the
// element follows the placeholder while scrolling and is hidden when the anchor scrolls out of
// its original container, exactly like the unmoved element would.
const FREE_SUPPORTED = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
const freeEntries = new Map();
let freeFrame = 0;
const FREE_KEEP = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle', 'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor', 'backgroundColor', 'color', 'overflowX', 'overflowY'];
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function promoteToTopLayer(node) {
  if (!node?.isConnected || !FREE_SUPPORTED) return;
  try { if (node.matches(':popover-open')) node.hidePopover(); } catch { /* not open */ }
  if (!node.hasAttribute('popover')) node.setAttribute('popover', 'manual');
  try { node.showPopover(); } catch { /* detached or unsupported */ }
}

function liftUiAboveTopLayer() {
  // Later top-layer entries paint above earlier ones: re-show our panel and outline frames last.
  if (!hostEl) return;
  promoteToTopLayer(hostEl);
}

function enterFree(element) {
  if (!FREE_SUPPORTED || freeEntries.has(element) || !element.isConnected || element.closest('svg')) return;
  const cs = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  if (cs.position === 'fixed' || cs.display === 'none' || !rect.width || !rect.height) return;
  // Layout size (offsetWidth/Height) ignores scale/rotate: the bounding box would be scaled twice by the popover.
  const layoutW = element.offsetWidth || rect.width, layoutH = element.offsetHeight || rect.height;
  const keep = {};
  const previousInline = {};
  for (const prop of FREE_KEEP) {
    keep[prop] = cs[prop];
    // Remember the page's own inline value so leaving free mode restores it instead of deleting it.
    previousInline[prop] = [element.style.getPropertyValue(kebab(prop)), element.style.getPropertyPriority(kebab(prop))];
  }
  const placeholder = document.createElement('ymskin-ph');
  placeholder.setAttribute('data-ymskin-placeholder', 'true');
  placeholder.setAttribute('aria-hidden', 'true');
  const offsets = cs.position === 'absolute' ? `position:absolute;top:${cs.top};left:${cs.left};right:${cs.right};bottom:${cs.bottom};` : `position:${cs.position === 'sticky' ? 'relative' : cs.position};`;
  placeholder.style.cssText = `${offsets}display:${cs.display === 'inline' ? 'inline-block' : cs.display};box-sizing:border-box;width:${layoutW}px;height:${layoutH}px;margin:${cs.margin};flex:${cs.flex};align-self:${cs.alignSelf};justify-self:${cs.justifySelf};grid-column:${cs.gridColumnStart} / ${cs.gridColumnEnd};grid-row:${cs.gridRowStart} / ${cs.gridRowEnd};order:${cs.order};visibility:hidden;pointer-events:none;`;
  element.parentNode.insertBefore(placeholder, element);
  const entry = { placeholder, keep: Object.keys(keep), previousInline, meta: {}, last: '' };
  freeEntries.set(element, entry);
  element.dataset.ymskinFree = 'true';
  promoteToTopLayer(element);
  for (const prop of FREE_KEEP) element.style.setProperty(kebab(prop), keep[prop]);
  const layer = outlineLayers.get(element);
  if (layer) promoteToTopLayer(layer);
  liftUiAboveTopLayer();
  syncFree(true);
}

function exitFree(element) {
  const entry = freeEntries.get(element);
  if (!entry) return;
  freeEntries.delete(element);
  try { if (element.matches(':popover-open')) element.hidePopover(); } catch { /* ignore */ }
  element.removeAttribute('popover');
  delete element.dataset.ymskinFree;
  delete element.dataset.ymskinFreeHidden;
  for (const prop of entry.keep) {
    const [value, priority] = entry.previousInline[prop];
    if (value) element.style.setProperty(kebab(prop), value, priority); else element.style.removeProperty(kebab(prop));
  }
  for (const name of ['x', 'y', 'w', 'h']) element.style.removeProperty(`--ymskin-free-${name}`);
  const outline = outlineLayers.get(element);
  if (outline) { try { if (outline.matches(':popover-open')) outline.hidePopover(); } catch { /* ignore */ } outline.removeAttribute('popover'); }
  entry.placeholder.remove();
}

function syncFree() {
  let changed = false;
  const now = performance.now();
  for (const [element, entry] of freeEntries) {
    if (!element.isConnected || !entry.placeholder.isConnected) { exitFree(element); continue; }
    const r = entry.placeholder.getBoundingClientRect();
    const key = `${r.left}|${r.top}|${r.width}|${r.height}`;
    const box = clipBoxFor(entry.placeholder, entry.meta, now);
    const hidden = r.width === 0 || r.bottom <= box.top || r.top >= box.bottom || r.right <= box.left || r.left >= box.right;
    if ((element.dataset.ymskinFreeHidden === 'true') !== hidden) {
      if (hidden) element.dataset.ymskinFreeHidden = 'true'; else delete element.dataset.ymskinFreeHidden;
      changed = true;
    }
    if (key === entry.last) continue;
    entry.last = key;
    setStyleIfChanged(element, '--ymskin-free-x', `${r.left}px`);
    setStyleIfChanged(element, '--ymskin-free-y', `${r.top}px`);
    setStyleIfChanged(element, '--ymskin-free-w', `${r.width}px`);
    setStyleIfChanged(element, '--ymskin-free-h', `${r.height}px`);
    changed = true;
  }
  return changed;
}

function scheduleFreeSync() {
  if (freeFrame || !freeEntries.size) return;
  freeFrame = requestAnimationFrame(() => {
    freeFrame = 0;
    const moving = syncFree();
    if (moving || performance.now() < outlineBurstUntil) scheduleFreeSync();
  });
}

// After the window is resized the placeholders are stale; re-measure from natural layout.
let freeResizeTimer = 0;
function reflowFree() {
  clearTimeout(freeResizeTimer);
  freeResizeTimer = setTimeout(() => {
    const elements = [...freeEntries.keys()];
    for (const element of elements) exitFree(element);
    for (const element of elements) {
      const override = overrideBySelector(appliedOverrides.get(element)) || (element === selectedElement ? selectedPreviewOverride : null);
      if (override) setOverrideStyles(element, override);
    }
  }, 250);
}

// ---- Media layer: image or video inside an element -----------------------------------
const MEDIA_VIDEO_RE = /\.(mp4|m4v|webm|ogv)(\?|#|$)/i;
const MEDIA_NO_CHILD_TAGS = new Set(['IMG', 'INPUT', 'TEXTAREA', 'SELECT', 'BR', 'HR', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'SVG', 'PATH', 'USE']);

function mediaLayerOf(element) {
  for (let node = element.lastElementChild; node; node = node.previousElementSibling) {
    if (node.hasAttribute('data-ymskin-media-layer')) return node;
  }
  return null;
}

// Appended as the LAST child on purpose: page CSS and our own saved selectors count children from the start
// (:nth-of-type / :first-child), so a new first child would shift them.
function ensureMediaLayer(element, src) {
  if (MEDIA_NO_CHILD_TAGS.has(element.tagName.toUpperCase())) return;
  const isVideo = MEDIA_VIDEO_RE.test(src);
  let layer = mediaLayerOf(element);
  const media = layer?.firstElementChild;
  if (layer && media && media.getAttribute('data-ymskin-src') === src && (media.tagName === 'VIDEO') === isVideo) {
    if (layer !== element.lastElementChild) { element.append(layer); if (media.tagName === 'VIDEO') media.play?.().catch?.(() => {}); }
    return;
  }
  layer?.remove();
  layer = document.createElement('span');
  layer.setAttribute('data-ymskin-media-layer', 'true');
  layer.setAttribute('aria-hidden', 'true');
  const node = document.createElement(isVideo ? 'video' : 'img');
  node.setAttribute('data-ymskin-src', src);
  node.src = src;
  node.draggable = false;
  if (isVideo) {
    node.muted = true; node.loop = true; node.autoplay = true; node.playsInline = true;
    node.disablePictureInPicture = true;
    node.setAttribute('muted', '');
  } else {
    node.alt = '';
  }
  layer.append(node);
  element.append(layer);
  if (isVideo) node.play?.().catch?.(() => {});
}

function removeMediaLayer(element) {
  const layer = mediaLayerOf(element);
  if (layer) layer.remove();
}

function xformValues(override) {
  const num = (value, min, max, fallback) => { const n = Number(value); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
  const flip = ['h', 'v', 'hv'].includes(override.flip) ? override.flip : 'none';
  return {
    tx: num(override.moveX, -5000, 5000, 0), ty: num(override.moveY, -5000, 5000, 0),
    rot: num(override.rotate, -360, 360, 0), scale: num(override.scale, 0.1, 4, 1),
    flip, opacity: num(override.elOpacity, 0.05, 1, 1)
  };
}

function setOverrideStyles(element, override) {
  const xf = xformValues(override);
  const hasXform = xf.tx !== 0 || xf.ty !== 0 || xf.rot !== 0 || xf.scale !== 1 || xf.flip !== 'none' || xf.opacity < 1;
  element.classList.toggle('ymskin-element-xform', hasXform);
  if (hasXform) {
    const vars = {
      '--ymskin-element-tx': `${xf.tx}px`, '--ymskin-element-ty': `${xf.ty}px`, '--ymskin-element-rot': `${xf.rot}deg`,
      '--ymskin-element-sx': String(xf.scale * (xf.flip.includes('h') ? -1 : 1)),
      '--ymskin-element-sy': String(xf.scale * (xf.flip.includes('v') ? -1 : 1)),
      '--ymskin-element-opacity': String(xf.opacity)
    };
    for (const [name, value] of Object.entries(vars)) setStyleIfChanged(element, name, value);
  } else {
    for (const key of ['tx', 'ty', 'rot', 'sx', 'sy', 'opacity']) element.style.removeProperty(`--ymskin-element-${key}`);
  }
  const wantsFree = (xf.tx !== 0 || xf.ty !== 0 || xf.rot !== 0 || xf.scale !== 1) && override.free !== false;
  if (wantsFree) enterFree(element); else exitFree(element);
  if (override.glass === false) element.dataset.ymskinNoglass = 'true'; else delete element.dataset.ymskinNoglass;
  if (override.raise === true) element.dataset.ymskinRaise = 'true'; else delete element.dataset.ymskinRaise;
  if (!element.classList.contains('ymskin-element-override')) element.classList.add('ymskin-element-override');
  const values = {
    '--ymskin-element-alpha': String(override.alpha),
    '--ymskin-element-blur': `${override.blur}px`,
    '--ymskin-element-radius': `${override.radius}px`,
    '--ymskin-element-tint': hexRgb(override.tint),
    '--ymskin-element-outline-width': `${Number(override.outlineWidth) || 0}px`,
    '--ymskin-element-outline-color': override.outlineColor || '#ffffff',
    '--ymskin-element-outline-style': override.outlineStyle || 'solid',
    '--ymskin-element-outline-offset': `${Number(override.outlineOffset) || 0}px`
  };
  for (const [name, value] of Object.entries(values)) {
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
  }
  if (override.contentColor) {
    element.style.setProperty('--ymskin-element-content-color', override.contentColor);
    element.dataset.ymskinContentColor = 'true';
  } else {
    element.style.removeProperty('--ymskin-element-content-color');
    element.dataset.ymskinContentColor = 'false';
  }
  element.dataset.ymskinHasImage = override.imageSrc ? 'true' : 'false'; // set before the layer is touched: the childList repair keys on it
  const needsPositioning = Boolean(override.imageSrc) || override.raise === true;
  if (needsPositioning) {
    if (getComputedStyle(element).position === 'static' && !element.style.getPropertyValue('position')) {
      element.style.setProperty('position', 'relative');
      element.dataset.ymskinPositionAdjusted = 'true';
    }
  } else {
    restoreImagePosition(element);
  }
  updateOutlineLayer(element, override);
  if (override.imageSrc) {
    ensureMediaLayer(element, String(override.imageSrc).replace(/["\\]/g, ''));
    const num = (value, min, max, fallback) => { const n = Number(value); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
    setStyleIfChanged(element, '--ymskin-element-image-fit', override.imageFit === 'contain' ? 'contain' : 'cover');
    setStyleIfChanged(element, '--ymskin-element-image-opacity', String(num(override.imageOpacity, 0.1, 1, 1)));
    setStyleIfChanged(element, '--ymskin-element-image-x', `${num(override.imageX, -300, 300, 0)}%`);
    setStyleIfChanged(element, '--ymskin-element-image-y', `${num(override.imageY, -300, 300, 0)}%`);
    setStyleIfChanged(element, '--ymskin-element-image-zoom', String(num(override.imageZoom, 0.1, 8, 1)));
    setStyleIfChanged(element, '--ymskin-element-image-rot', `${num(override.imageRotate, -360, 360, 0)}deg`);
  } else {
    removeMediaLayer(element);
    for (const key of ['image', 'image-fit', 'image-opacity', 'image-x', 'image-y', 'image-zoom', 'image-rot']) element.style.removeProperty(`--ymskin-element-${key}`);
  }
  appliedOverrides.set(element, override.selector);
}

function applyOverridesToElement(element, force = false) {
  if (!element || element.nodeType !== 1 || element.closest('#ymskin-ui') || element.hasAttribute('data-ymskin-outline-layer')) return;
  if (element === selectedElement && selectedPreviewOverride) {
    setOverrideStyles(element, selectedPreviewOverride);
    overrideMatchCache.set(element, { revision: overrideRevision, override: selectedPreviewOverride });
    return;
  }
  const overrides = S.elementOverrides || [];
  const cached = overrideMatchCache.get(element);
  if (!force && cached && cached.revision === overrideRevision) {
    if (cached.override) setOverrideStyles(element, cached.override);
    return;
  }
  let matched = null;
  for (const override of overrides) {
    try {
      if (element.matches(override.selector)) { matched = override; break; }
    } catch { /* Устаревший селектор не блокирует обработку страницы. */ }
  }
  overrideMatchCache.set(element, { revision: overrideRevision, override: matched });
  if (matched) setOverrideStyles(element, matched);
  else if (appliedOverrides.has(element)) {
    clearOverrideStyles(element);
    appliedOverrides.delete(element);
  }
}

// Apply saved overrides to a freshly inserted subtree right away (inside the MutationObserver
// microtask, i.e. before the next paint). Waiting for the idle scan left the element at its
// original position for up to ~450 ms after React re-created it.
function applyOverridesInSubtree(root) {
  const overrides = S?.elementOverrides;
  if (!overrides?.length || !root || root.nodeType !== 1) return;
  const seen = new Set();
  for (const override of overrides) {
    try {
      if (root.matches(override.selector)) seen.add(root);
      root.querySelectorAll(override.selector).forEach((element) => seen.add(element));
    } catch { /* stale selector */ }
  }
  for (const element of seen) applyOverridesToElement(element, true);
}

function commitOverrideToSelected(override) {
  if (!selectedElement || !selectedSelector || !override) return;
  selectedPreviewOverride = override;
  overrideRevision++;
  setOverrideStyles(selectedElement, override);
  overrideMatchCache.set(selectedElement, { revision: overrideRevision, override });
}

function applyOverrides() {
  if (!S?.elementOverrides) return;
  overrideRevision++;
  const desired = new Map();
  for (const override of S.elementOverrides) {
    try {
      document.querySelectorAll(override.selector).forEach((element) => {
        if (!desired.has(element) && !element.closest('#ymskin-ui') && !element.hasAttribute('data-ymskin-placeholder') && !element.hasAttribute('data-ymskin-outline-layer')) desired.set(element, override);
      });
    } catch (error) {
      console.warn('[YM Skin] Не удалось применить селектор темы:', override.selector, error);
    }
  }
  if (selectedElement?.isConnected && selectedPreviewOverride && !desired.has(selectedElement)) desired.set(selectedElement, selectedPreviewOverride);
  for (const [element] of appliedOverrides) {
    if (!desired.has(element)) {
      clearOverrideStyles(element);
      appliedOverrides.delete(element);
      overrideMatchCache.set(element, { revision: overrideRevision, override: null });
    }
  }
  for (const [element, override] of desired) {
    const effective = element === selectedElement && selectedPreviewOverride ? selectedPreviewOverride : override;
    setOverrideStyles(element, effective);
    overrideMatchCache.set(element, { revision: overrideRevision, override: effective });
  }
}

let saveTimer;
let saveDirty = false;
let saveRevision = 0;
let savePromise = Promise.resolve(true);
function save(immediate = false) {
  historyRecord();
  clearTimeout(saveTimer);
  const revision = ++saveRevision;
  saveDirty = true;
  const persist = () => {
    saveDirty = true;
    const snapshot = JSON.parse(JSON.stringify(S));
    savePromise = ipcRenderer.invoke('settings:save', snapshot).then((ok) => {
      if (ok && revision === saveRevision) saveDirty = false;
      return Boolean(ok);
    }).catch((error) => {
      console.warn('[YM Skin] Не удалось сохранить настройки:', error);
      return false;
    });
    return savePromise;
  };
  if (immediate) {
    saveTimer = null;
    return persist();
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persist();
  }, 220);
  return Promise.resolve(true);
}

function flushPendingSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!saveDirty) return;
  try {
    const saved = ipcRenderer.sendSync('settings:set-sync', S);
    if (saved === true) saveDirty = false;
    else console.warn('[YM Skin] Основной процесс не подтвердил сохранение настроек перед закрытием');
  } catch (error) {
    console.warn('[YM Skin] Не удалось завершить сохранение перед закрытием:', error);
  }
}

function syncSurfaceValues(key) {
  for (const [name, surface] of Object.entries(S.surfaces)) {
    const value = shadow.getElementById(`surface-${name}-${key}-value`);
    const input = shadow.getElementById(`surface-${name}-${key}`);
    if (!input || !value) continue;
    input.value = surface[key];
    value.textContent = key === 'alpha' ? `${Math.round(surface[key] * 100)}%` : `${surface[key]} px`;
  }
}

function syncAnimControls() {
  const a = S.animationSettings;
  const $ = (id) => shadow.getElementById(id);
  syncSwitch('anim-master', S.animations);
  syncSwitch('anim-buttons', a.buttons);
  syncSwitch('anim-cards', a.cards);
  $('anim-hover').value = a.hover;
  $('anim-duration').value = a.duration; $('anim-duration-value').textContent = `${a.duration} мс`;
  $('anim-hover-scale').value = a.hoverScale; $('anim-hover-scale-value').textContent = `${Math.round(a.hoverScale * 100)}%`;
}

function syncExtras() {
  const $ = (id) => shadow.getElementById(id);
  const put = (id, value) => { const node = $(id); if (node.value !== String(value)) node.value = value; };
  syncSwitch('tray-enabled', S.tray.enabled); syncSwitch('tray-close', S.tray.closeToTray);
  syncSwitch('eco-enabled', S.eco.enabled); syncSwitch('eco-blur', S.eco.onBlur); syncSwitch('eco-game', S.eco.onGame); syncSwitch('eco-battery', S.eco.onBattery);
  put('eco-delay', S.eco.blurDelay); $('eco-delay-value').textContent = `${S.eco.blurDelay} с`;
  put('eco-games', S.eco.games); put('eco-level', S.eco.level);
  syncSwitch('viz-enabled', S.visualizer.enabled);
  put('viz-style', S.visualizer.style); put('viz-color', S.visualizer.color); put('viz-source', S.visualizer.source);
  for (const [id, key] of VIZ_RANGES) { put(id, S.visualizer[key]); $(`${id}-value`).textContent = `${Math.round(S.visualizer[key] * 100)}%`; }
  put('viz-color1', S.visualizer.color1); put('viz-color2', S.visualizer.color2); put('viz-fps', String(S.visualizer.fps));
  syncSwitch('viz-peaks', S.visualizer.peaks); syncSwitch('viz-symmetric', S.visualizer.symmetric);
  put('font-family', S.font.family); put('font-custom', S.font.custom);
  $('font-custom-row').style.display = S.font.family === 'custom' ? '' : 'none';
  updateEcoStatus(); updateVizStatus();
}

function syncControls() {
  const $ = (id) => shadow.getElementById(id);
  $('fit').value = S.wallpaper.fit;
  $('dim').value = S.dim;
  $('dim-value').textContent = `${Math.round(S.dim * 100)}%`;
  $('wall-opacity').value = S.wallpaper.opacity;
  $('wall-opacity-value').textContent = `${Math.round(S.wallpaper.opacity * 100)}%`;
  $('wall-blur').value = S.wallpaper.blur;
  $('wall-blur-value').textContent = `${S.wallpaper.blur} px`;
  $('wall-speed').value = S.wallpaper.speed;
  $('wall-speed-value').textContent = `${Number(S.wallpaper.speed).toFixed(2)}×`;
  $('alpha').value = S.panelAlpha;
  $('alpha-value').textContent = `${Math.round(S.panelAlpha * 100)}%`;
  $('blur').value = S.blur;
  $('blur-value').textContent = `${S.blur} px`;
  $('saturation').value = S.saturation;
  $('saturation-value').textContent = `${Math.round(S.saturation * 100)}%`;
  $('radius').value = S.radius;
  $('radius-value').textContent = `${S.radius} px`;
  $('accent').value = S.accent;
  $('tint').value = S.tint;
  $('css').value = S.customCss;
  $('wall-url').value = /^https?:/i.test(S.wallpaper.src) ? S.wallpaper.src : '';
  syncSwitch('pause', S.pauseWhenHidden);
  syncSwitch('dev-mode', S.devMode);
  syncAnimControls();
  syncExtras();
  applyDevMode();
  syncSwitch('glass', S.glass);
  syncSwitch('player-glass', S.playerGlass);
  syncSwitch('sidebar-glass', S.sidebarGlass);
  for (const [name, surface] of Object.entries(S.surfaces)) {
    for (const key of ['alpha', 'blur', 'radius']) {
      const input = $(`surface-${name}-${key}`);
      const value = $(`surface-${name}-${key}-value`);
      input.value = surface[key];
      value.textContent = key === 'alpha' ? `${Math.round(surface[key] * 100)}%` : `${surface[key]} px`;
    }
  }
  setElementEditorValues(null);
  updateStats();
  updateWallpaperPreview();
  renderProfiles();
  renderElementOverrides();
  renderCutElements();
}

applyOverrides = perfWrap('Применение оформления', applyOverrides);
clearBlockingLayers = perfWrap('Снятие слоёв (волна)', clearBlockingLayers);

// ---- Developer HUD --------------------------------------------------------------------
const devHistory = { cpuApp: [], cpuSkin: [], memApp: [], memHeap: [], fps: [] };
let devTimer = 0;
let devLast = 0;
let devFrameHandle = 0;
const DEV_POINTS = 60;

function devPush(list, value) { list.push(value); if (list.length > DEV_POINTS) list.shift(); }

function devDraw(canvasId, series, colors) {
  const canvas = shadow.getElementById(canvasId);
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(1, ...series.flat()) * 1.15;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  series.forEach((values, index) => {
    if (values.length < 2) return;
    ctx.strokeStyle = colors[index];
    ctx.beginPath();
    values.forEach((value, i) => {
      const x = (i / (DEV_POINTS - 1)) * w + w - (values.length / (DEV_POINTS - 1)) * w;
      const y = h - 3 - (value / max) * (h - 6);
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.stroke();
  });
}

function devFrameLoop() {
  perf.frames++;
  devFrameHandle = requestAnimationFrame(devFrameLoop);
}

async function devSample() {
  const now = performance.now();
  const dt = Math.max(0.25, (now - devLast) / 1000);
  devLast = now;
  const ms = perf.ms; const calls = perf.calls; const frames = perf.frames;
  perf.ms = Object.create(null); perf.calls = Object.create(null); perf.frames = 0;
  const skinMs = Object.values(ms).reduce((a, b) => a + b, 0);
  let metrics = null;
  try { metrics = await ipcRenderer.invoke('dev:metrics'); } catch { /* main process gone */ }
  const heap = performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0;
  const skinCpu = skinMs / (dt * 10); // ms per second -> % of one core
  const fps = frames / dt;
  devPush(devHistory.cpuSkin, skinCpu);
  devPush(devHistory.cpuApp, metrics?.cpu || 0);
  devPush(devHistory.memApp, metrics ? metrics.mem / 1024 : 0);
  devPush(devHistory.memHeap, heap);
  devPush(devHistory.fps, fps);
  devDraw('dev-cpu', [devHistory.cpuApp, devHistory.cpuSkin], ['#b38cff', '#5ee6b0']);
  devDraw('dev-mem', [devHistory.memApp, devHistory.memHeap], ['#b38cff', '#5ee6b0']);
  devDraw('dev-fps', [devHistory.fps], ['#ffd166']);
  const $ = (id) => shadow.getElementById(id);
  $('dev-cpu-v').textContent = `${(metrics?.cpu || 0).toFixed(1)} / ${skinCpu.toFixed(2)}`;
  $('dev-mem-v').textContent = `${metrics ? Math.round(metrics.mem / 1024) : '—'} / куча ${heap.toFixed(0)}`;
  $('dev-fps-v').textContent = fps.toFixed(0);
  $('dev-sub').textContent = metrics?.renderer ? `страница: ${metrics.renderer.cpu.toFixed(1)}% · ${Math.round(metrics.renderer.mem / 1024)} МБ` : '';
  const rows = Object.entries(ms).sort((a, b) => b[1] - a[1]).slice(0, 6);
  $('dev-table').innerHTML = rows.length
    ? rows.map(([name, value]) => `<div><span>${name}</span><b>${(value / dt).toFixed(1)} мс/с · ${Math.round((calls[name] || 0) / dt)}/с</b></div>`).join('')
    : '<div><span>Скин сейчас простаивает</span><b>0 мс/с</b></div>';
  const glassCount = document.querySelectorAll('.ymskin-glass, .ymskin-player-glass, .ymskin-sidebar-glass, .ymskin-element-override').length;
  $('dev-foot').textContent = `Узлов DOM: ${document.getElementsByTagName('*').length} · стеклянных: ${glassCount} · слоёв обводки: ${outlineElements.size} · в очереди: ${pendingElements.size}${metrics ? ` · GPU ${Math.round(metrics.gpuMem / 1024)} МБ · ядер ${metrics.cores}` : ''}`;
}

function applyDevMode() {
  const on = Boolean(S?.devMode);
  perf.on = on;
  const hud = shadow.getElementById('devhud');
  if (hud) hud.hidden = !on;
  if (on === Boolean(devTimer)) return; // syncControls() calls this often: do not restart the sampler
  clearInterval(devTimer);
  cancelAnimationFrame(devFrameHandle);
  devTimer = 0;
  if (!on) return;
  for (const list of Object.values(devHistory)) list.length = 0;
  perf.ms = Object.create(null); perf.calls = Object.create(null); perf.frames = 0;
  devLast = performance.now();
  devFrameLoop();
  devTimer = setInterval(devSample, 1000);
}

function change() {
  applyAll();
  save();
}

// ---- Blocking full-screen layers (e.g. "Моя волна") ----------------------------------
// Some pages paint an opaque full-window layer (a solid-black wrapper, or a <canvas> animation drawn on
// black) between the wallpaper and the UI, so wallpaper and glass could not show through. Such layers are
// found by geometry/paint instead of by class names (Yandex hashes those): large + opaque (or a canvas)
// -> made see-through. Canvases get an SVG luminance-to-alpha filter: black becomes transparent while the
// coloured animation stays visible on top of the wallpaper.
const waveCleared = new Map();
let waveClearTimer = 0;
let waveClearLast = 0;
const LUMA_FILTER_ID = 'ymskin-luma';

function ensureLumaFilter() {
  if (document.getElementById('ymskin-luma-svg')) return;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('id', 'ymskin-luma-svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
  const filter = document.createElementNS(ns, 'filter');
  filter.setAttribute('id', LUMA_FILTER_ID);
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  filter.setAttribute('x', '0'); filter.setAttribute('y', '0'); filter.setAttribute('width', '100%'); filter.setAttribute('height', '100%');
  const matrix = document.createElementNS(ns, 'feColorMatrix');
  matrix.setAttribute('type', 'matrix');
  // RGB unchanged; alpha = 2.4 * (R+G+B) - 0.04, so pure black becomes fully transparent.
  matrix.setAttribute('values', '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  2.4 2.4 2.4 0 -0.04');
  filter.append(matrix);
  svg.append(filter);
  document.documentElement.append(svg);
}

function applyWaveClear(element, type) {
  let entry = waveCleared.get(element);
  if (!entry) {
    entry = { type, previous: {} };
    for (const prop of ['background-color', 'filter']) {
      entry.previous[prop] = [element.style.getPropertyValue(prop), element.style.getPropertyPriority(prop)];
    }
    waveCleared.set(element, entry);
  }
  if (type === 'luma') {
    ensureLumaFilter();
    const value = `url(#${LUMA_FILTER_ID})`;
    if (element.style.getPropertyValue('filter') !== value) element.style.setProperty('filter', value, 'important');
  } else {
    const value = (element === document.documentElement || element === document.body)
      ? 'transparent'
      : 'rgba(var(--ymskin-tint-rgb, 17, 19, 27), var(--ymskin-main-alpha, .24))';
    if (element.style.getPropertyValue('background-color') !== value) element.style.setProperty('background-color', value, 'important');
  }
}

function restoreWaveCleared() {
  for (const [element, entry] of waveCleared) {
    for (const [prop, [value, priority]] of Object.entries(entry.previous)) {
      if (value) element.style.setProperty(prop, value, priority); else element.style.removeProperty(prop);
    }
  }
  waveCleared.clear();
}

function isOwnNode(element) {
  return !element || element === hostEl || element.id === 'ymskin-bg' || element.id === 'ymskin-luma-svg'
    || element.hasAttribute?.('data-ymskin-outline-layer') || element.hasAttribute?.('data-ymskin-placeholder') || element.closest?.('#ymskin-ui');
}

// Returns 'luma' | 'bg' | '' for one element.
function blockingKind(element, area, isWave) {
  if (isOwnNode(element) || element.nodeType !== 1) return '';
  if (element.classList.contains('ymskin-element-override') || element.hasAttribute('data-ymskin-free')) return '';
  const tag = element.tagName;
  const rect = element.getBoundingClientRect();
  const isRoot = element === document.documentElement || element === document.body;
  if (!isRoot && rect.width * rect.height < area * 0.4) return '';
  if (tag === 'CANVAS' || (tag === 'VIDEO' && isWave)) return 'luma';
  if (SKIP_TAGS.has(tag)) return '';
  const color = RGB_RE.exec(getComputedStyle(element).backgroundColor);
  const alpha = color ? (color[4] === undefined ? 1 : Number(color[4])) : 0;
  return alpha > 0.6 ? 'bg' : '';
}

function collectBlockingCandidates() {
  const set = new Set([document.documentElement, document.body]);
  const points = [.12, .32, .5, .68, .88];
  for (const fx of points) for (const fy of points) {
    for (const element of document.elementsFromPoint(innerWidth * fx, innerHeight * fy)) {
      if (element.id === 'ymskin-bg') break;
      set.add(element);
    }
  }
  // elementsFromPoint skips pointer-events:none decorations, which is exactly what animations are.
  document.querySelectorAll('canvas, body > *, body > * > *, body > * > * > *').forEach((element) => set.add(element));
  return set;
}

// ---- Wallpaper inside a full-window layout root that has its own background-image ------
// "Моя волна": the layout root (full window) has a background-image (dark gradient + the wave glow). It is painted
// above the wallpaper, which lives at z-index:-1 of the page root. Fix: make that root an isolated stacking context and
// move the wallpaper into it. Painting order inside it: root background -> wallpaper (z-index:-1) -> content.
let wallpaperHost = null;

function findBackgroundImageHost(area) {
  const set = new Set();
  for (const [fx, fy] of [[.5, .5], [.15, .5], [.85, .2], [.5, .9]]) {
    for (const element of document.elementsFromPoint(innerWidth * fx, innerHeight * fy)) {
      if (element.id === 'ymskin-bg') break;
      set.add(element);
    }
  }
  document.body.querySelectorAll(':scope > *, :scope > * > *, :scope > * > * > *, :scope > * > * > * > *').forEach((element) => set.add(element));
  let best = null;
  let bestArea = 0;
  for (const element of set) {
    if (isOwnNode(element) || element === document.body || element === document.documentElement || SKIP_TAGS.has(element.tagName)) continue;
    const rect = element.getBoundingClientRect();
    const size = rect.width * rect.height;
    if (size < area * 0.85) continue;
    if (getComputedStyle(element).backgroundImage === 'none') continue;
    // Prefer the outermost layer: the largest, and on ties the one containing the others.
    if (!best || size > bestArea || (size === bestArea && element.contains(best))) { best = element; bestArea = size; }
  }
  return best;
}

function restoreWallpaperHome() {
  if (!wallpaperHost && bgEl?.parentElement === document.documentElement) return;
  if (wallpaperHost) {
    wallpaperHost.style.removeProperty('isolation');
    delete wallpaperHost.dataset.ymskinBgHost;
  }
  wallpaperHost = null;
  if (bgEl) {
    delete bgEl.dataset.ymskinInHost;
    if (bgEl.parentElement !== document.documentElement) {
      document.documentElement.insertBefore(bgEl, styleEl?.nextSibling || null);
      videoEl?.play?.().catch?.(() => {});
    }
  }
}

function placeWallpaper(area) {
  if (!bgEl || !document.body) return;
  const host = findBackgroundImageHost(area);
  if (!host) { if (wallpaperHost) restoreWallpaperHome(); return; }
  if (wallpaperHost && wallpaperHost !== host) restoreWallpaperHome();
  wallpaperHost = host;
  host.dataset.ymskinBgHost = 'true';
  if (host.style.getPropertyValue('isolation') !== 'isolate') host.style.setProperty('isolation', 'isolate', 'important');
  if (bgEl.parentElement !== host) {
    host.insertBefore(bgEl, host.firstChild);
    // Moving a <video> pauses it.
    const resume = videoEl?.play?.();
    if (resume?.catch) resume.catch(() => {});
    console.info('[YM Skin] Обои перенесены внутрь слоя страницы с собственным фоном:', host.className || host.tagName);
  }
  bgEl.dataset.ymskinInHost = 'true';
}

function clearBlockingLayers() {
  if (!document.body || !S) return;
  waveClearLast = performance.now();
  for (const element of [...waveCleared.keys()]) if (!element.isConnected) waveCleared.delete(element);
  const area = innerWidth * innerHeight;
  const isWave = Boolean(waveTheme?.active);
  try { placeWallpaper(area); } catch (error) { console.warn('[YM Skin] Не удалось разместить обои:', error); }
  for (const element of collectBlockingCandidates()) {
    if (waveCleared.has(element)) { applyWaveClear(element, waveCleared.get(element).type); continue; }
    const kind = blockingKind(element, area, isWave);
    if (kind) {
      applyWaveClear(element, kind);
      console.info('[YM Skin] Снят перекрывающий слой:', kind, element.tagName.toLowerCase(), element.className || element.id || '');
    }
  }
}

const waveTimers = new Set();
function scheduleClearBlockingLayersAt(delay) {
  const id = setTimeout(() => { waveTimers.delete(id); if (!document.hidden) clearBlockingLayers(); }, delay);
  waveTimers.add(id);
}

function scheduleClearBlockingLayers(delay = 350) {
  // Leading timer: a steady stream of mutations must not postpone the pass forever.
  if (waveClearTimer) return;
  waveClearTimer = setTimeout(() => {
    waveClearTimer = 0;
    if (document.hidden) return;
    clearBlockingLayers();
  }, Math.max(delay, 300 - (performance.now() - waveClearLast)));
}

// Plain-text report of what is stacked above the wallpaper, so a miss can be diagnosed from the UI.
function diagnoseLayers() {
  const lines = [`URL: ${location.href}`, `Окно: ${innerWidth}x${innerHeight}`, `Снято слоёв: ${waveCleared.size}`];
  const describe = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').trim().split(/\s+/).slice(0, 3).join('.');
    return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''} ${Math.round(r.width)}x${Math.round(r.height)} bg=${cs.backgroundColor}${cs.backgroundImage !== 'none' ? ' img' : ''} pos=${cs.position} z=${cs.zIndex}${waveCleared.has(el) ? ' [СНЯТ]' : ''}`;
  };
  for (const [fx, fy] of [[.5, .5], [.15, .5], [.85, .2], [.5, .9]]) {
    lines.push(`--- точка ${Math.round(fx * 100)}%,${Math.round(fy * 100)}% (сверху вниз)`);
    for (const el of document.elementsFromPoint(innerWidth * fx, innerHeight * fy).slice(0, 12)) {
      lines.push(`  ${describe(el)}`);
      if (el.id === 'ymskin-bg') break;
    }
  }
  return lines.join('\n');
}

// ---- Drag-to-move mode -------------------------------------------------------------
let moveMode = false;
let moveTarget = 'element'; // 'element' = move the element itself, 'image' = pan/zoom the media inside it
let moveDrag = null;

function setMoveMode(on, target = 'element') {
  if (on && (!selectedElement || !selectedSelector)) return notify('Сначала выбери элемент');
  if (on && target === 'image' && !selectedElement.querySelector(':scope > [data-ymskin-media-layer]')) return notify('Сначала добавь изображение или видео в этот элемент');
  if (moveMode === on && (!on || moveTarget === target)) return;
  moveMode = on;
  moveTarget = on ? target : 'element';
  document.documentElement.classList.toggle('ymskin-moving', on);
  if (on) {
    togglePanel(false);
    notify(target === 'image'
      ? 'Тяни картинку мышью, колесо мыши — масштаб. Shift — шаг крупнее, стрелки — точная подстройка. Esc или F2 — вернуться к настройкам.'
      : 'Тяни элемент мышью. Shift — шаг 10 px, стрелки — точная подстройка. Esc или F2 — вернуться к настройкам.');
  } else {
    moveDrag = null;
  }
}

function endMoveMode() {
  if (!moveMode) return;
  setMoveMode(false);
  commitSelectedElementEditor();
  togglePanel(true);
}

function nudgeSelected(dx, dy) {
  const $ = (id) => shadow.getElementById(id);
  if (moveTarget === 'image') {
    const clamp150 = (v) => Math.max(-150, Math.min(150, v));
    $('element-image-x').value = clamp150((Number($('element-image-x').value) || 0) + dx);
    $('element-image-y').value = clamp150((Number($('element-image-y').value) || 0) + dy);
    for (const id of ['element-image-x', 'element-image-y']) $(`${id}-value`).textContent = `${$(id).value}%`;
    previewSelectedElement();
    return;
  }
  $('element-move-x').value = (Number($('element-move-x').value) || 0) + dx;
  $('element-move-y').value = (Number($('element-move-y').value) || 0) + dy;
  previewSelectedElement();
}

function bindMoveMode() {
  const inHost = (event) => (typeof event.composedPath === 'function' ? event.composedPath() : []).includes(hostEl);
  document.addEventListener('pointerdown', (event) => {
    if (!moveMode || inHost(event) || event.button !== 0) return;
    const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
    if (!selectedElement?.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    const $ = (id) => shadow.getElementById(id);
    moveDrag = moveTarget === 'image'
      ? { x: event.clientX, y: event.clientY, mx: Number($('element-image-x').value) || 0, my: Number($('element-image-y').value) || 0, w: selectedElement.offsetWidth || 1, h: selectedElement.offsetHeight || 1 }
      : { x: event.clientX, y: event.clientY, mx: Number($('element-move-x').value) || 0, my: Number($('element-move-y').value) || 0 };
  }, true);
  document.addEventListener('pointermove', (event) => {
    if (!moveMode || !moveDrag) return;
    event.preventDefault();
    const $ = (id) => shadow.getElementById(id);
    if (moveTarget === 'image') {
      // Percent of the element size, so the picture follows the pointer 1:1 at zoom 100%.
      const clamp150 = (v) => Math.max(-150, Math.min(150, v));
      let ix = moveDrag.mx + ((event.clientX - moveDrag.x) / moveDrag.w) * 100;
      let iy = moveDrag.my + ((event.clientY - moveDrag.y) / moveDrag.h) * 100;
      if (event.shiftKey) { ix = Math.round(ix / 5) * 5; iy = Math.round(iy / 5) * 5; }
      $('element-image-x').value = clamp150(Math.round(ix * 10) / 10);
      $('element-image-y').value = clamp150(Math.round(iy * 10) / 10);
      for (const id of ['element-image-x', 'element-image-y']) $(`${id}-value`).textContent = `${$(id).value}%`;
      previewSelectedElement();
      return;
    }
    let x = moveDrag.mx + (event.clientX - moveDrag.x);
    let y = moveDrag.my + (event.clientY - moveDrag.y);
    if (event.shiftKey) { x = Math.round(x / 10) * 10; y = Math.round(y / 10) * 10; }
    $('element-move-x').value = Math.round(x);
    $('element-move-y').value = Math.round(y);
    previewSelectedElement();
  }, true);
  const finish = (event) => {
    if (!moveMode || !moveDrag) return;
    event.preventDefault();
    moveDrag = null;
    // Wait for the preview frame so the committed values are the final ones.
    requestAnimationFrame(() => requestAnimationFrame(commitSelectedElementEditor));
  };
  document.addEventListener('pointerup', finish, true);
  document.addEventListener('pointercancel', finish, true);
  // Wheel = zoom of the picture while panning it.
  document.addEventListener('wheel', (event) => {
    if (!moveMode || moveTarget !== 'image' || inHost(event)) return;
    event.preventDefault();
    const $ = (id) => shadow.getElementById(id);
    const zoom = Math.max(0.2, Math.min(5, (Number($('element-image-zoom').value) || 1) * Math.exp(-event.deltaY * 0.0015)));
    $('element-image-zoom').value = Math.round(zoom * 100) / 100;
    $('element-image-zoom-value').textContent = `${Math.round(zoom * 100)}%`;
    previewSelectedElement();
    requestAnimationFrame(() => requestAnimationFrame(commitSelectedElementEditor));
  }, { capture: true, passive: false });
  // While moving, clicks must not trigger the page's own buttons/links.
  document.addEventListener('click', (event) => {
    if (!moveMode || inHost(event)) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
}

function togglePanel(force) {
  const panel = shadow.getElementById('window');
  const scrim = shadow.getElementById('scrim');
  const open = typeof force === 'boolean' ? force : panel.hidden;
  if (open && freeEntries.size) liftUiAboveTopLayer();
  if (open && moveMode) { moveMode = false; moveDrag = null; document.documentElement.classList.remove('ymskin-moving'); }
  panel.hidden = !open;
  scrim.hidden = !open;
}

function setPage(page) {
  const meta = PAGE_META[page] || PAGE_META.home;
  shadow.querySelectorAll('[data-page]').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
  shadow.querySelectorAll('[data-content]').forEach((section) => section.classList.toggle('active', section.dataset.content === page));
  shadow.getElementById('page-title').textContent = meta[0];
  shadow.getElementById('page-subtitle').textContent = meta[1];
}

function applyPreset(name) {
  const preset = PRESETS[name];
  if (!preset) return;
  Object.assign(S, preset);
  for (const surface of Object.values(S.surfaces)) {
    surface.alpha = preset.panelAlpha;
    surface.blur = preset.blur;
    surface.radius = preset.radius;
  }
  clearGlass();
  if (S.glass || S.playerGlass || S.sidebarGlass || S.elementOverrides.length) scan();
  change();
  syncControls();
  notify(`Стиль ${PRESET_DEFS.find((item) => item[0] === name)?.[1] || name} применён`);
}

function profileSettings() {
  return {
    wallpaper: { ...S.wallpaper }, dim: S.dim, glass: S.glass, playerGlass: S.playerGlass,
    sidebarGlass: S.sidebarGlass, surfaces: JSON.parse(JSON.stringify(S.surfaces)), elementOverrides: JSON.parse(JSON.stringify(S.elementOverrides)), cutElements: JSON.parse(JSON.stringify(S.cutElements)), panelAlpha: S.panelAlpha, blur: S.blur,
    saturation: S.saturation, radius: S.radius, tint: S.tint, accent: S.accent,
    animations: S.animations, animationSettings: { ...S.animationSettings }, pauseWhenHidden: S.pauseWhenHidden, customCss: S.customCss
  };
}

function renderProfiles() {
  const list = shadow.getElementById('profile-list');
  if (!list) return;
  list.textContent = '';
  if (!S.profiles.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Пока нет сохранённых профилей.';
    list.append(empty);
    return;
  }
  S.profiles.forEach((profile, index) => {
    const row = document.createElement('div');
    row.className = 'profile-row';
    const name = document.createElement('strong');
    name.textContent = profile.name;
    const load = document.createElement('button');
    load.className = 'btn';
    load.textContent = 'Применить';
    load.dataset.profileLoad = String(index);
    const remove = document.createElement('button');
    remove.className = 'btn danger';
    remove.textContent = 'Удалить';
    remove.dataset.profileDelete = String(index);
    row.append(name, load, remove);
    list.append(row);
  });
}

function escapeCssString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

// Auto-generated ids (React useId ":r1:", hashes, long numbers) change between
// launches, so a saved selector built on them would match nothing after restart.
function isStableId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 48
    && !/^[\d:]/.test(id) && !/\d{4,}/.test(id) && !/[0-9a-f]{8,}/i.test(id)
    && !/^(react|radix|headlessui|mui|downshift|rc[-_]|:r)/i.test(id);
}

function buildSelector(element) {
  if (!element || element === document.body || element === document.documentElement) return '';
  const unique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1 ? selector : ''; }
    catch { return ''; }
  };
  if (isStableId(element.id)) {
    const byId = unique(`#${CSS.escape(element.id)}`);
    if (byId) return byId;
  }
  for (const attr of ['data-testid', 'aria-label']) {
    const value = element.getAttribute(attr);
    if (!value) continue;
    const escaped = escapeCssString(value);
    const candidate = `${element.tagName.toLowerCase()}[${attr}="${escaped}"]`;
    const result = unique(candidate);
    if (result) return result;
  }

  // Build a compact path to the nearest stable anchor and perform only one
  // uniqueness query instead of querying the entire document at every ancestor.
  const suffix = [];
  let current = element;
  let anchor = null;
  while (current && current !== document.body && suffix.length < 8) {
    if (isStableId(current.id)) {
      anchor = `#${CSS.escape(current.id)}`;
      break;
    }
    const testId = current.getAttribute('data-testid');
    if (testId) {
      anchor = `${current.tagName.toLowerCase()}[data-testid="${escapeCssString(testId)}"]`;
      break;
    }
    let part = current.tagName.toLowerCase();
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
    }
    suffix.unshift(part);
    current = parent;
  }
  const candidate = [anchor, ...suffix].filter(Boolean).join(' > ');
  const result = candidate ? unique(candidate) : '';
  if (result) return result;

  // Last-resort bounded path, still only one query against the whole document.
  const fallbackParts = [];
  current = element;
  while (current && current !== document.body && fallbackParts.length < 6) {
    let part = current.tagName.toLowerCase();
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
    }
    fallbackParts.unshift(part);
    current = parent;
  }
  return unique(fallbackParts.join(' > '));
}

function describeElement(element) {
  if (!element) return 'Элемент не выбран';
  const name = element.getAttribute('aria-label') || element.getAttribute('data-testid') || element.id || element.classList?.[0] || element.tagName.toLowerCase();
  return `${element.tagName.toLowerCase()} · ${String(name).slice(0, 90)}`;
}

function setElementEditorValues(override) {
  selectedContentColorEnabled = Boolean(override?.contentColor);
  const values = {
    alpha: 0.42, blur: 18, radius: 18, tint: '#171321', contentColor: override?.contentColor || '#ffffff',
    outlineWidth: 0, outlineColor: '#ffffff', outlineOpacity: 1, outlineStyle: 'solid', outlineOffset: 0,
    moveX: 0, moveY: 0, rotate: 0, scale: 1, elOpacity: 1, flip: 'none', raise: false, glass: true, free: true,
    imageSrc: '', imageFit: 'cover', imageOpacity: 1, imageX: 0, imageY: 0, imageZoom: 1, imageRotate: 0,
    ...(override || {})
  };
  const $ = (id) => shadow.getElementById(id);
  $('element-alpha').value = values.alpha;
  $('element-alpha-value').textContent = `${Math.round(values.alpha * 100)}%`;
  $('element-blur').value = values.blur;
  $('element-blur-value').textContent = `${values.blur} px`;
  $('element-radius').value = values.radius;
  $('element-radius-value').textContent = `${values.radius} px`;
  $('element-tint').value = values.tint;
  $('element-content-color').value = values.contentColor;
  $('element-outline-width').value = values.outlineWidth;
  $('element-outline-width-value').textContent = `${values.outlineWidth} px`;
  $('element-outline-color').value = values.outlineColor;
  $('element-outline-opacity').value = values.outlineOpacity;
  $('element-outline-opacity-value').textContent = `${Math.round(values.outlineOpacity * 100)}%`;
  $('element-outline-style').value = values.outlineStyle;
  $('element-move-x').value = values.moveX;
  $('element-move-y').value = values.moveY;
  $('element-rotate').value = values.rotate;
  $('element-rotate-value').textContent = `${values.rotate}°`;
  $('element-scale').value = values.scale;
  $('element-scale-value').textContent = `${Math.round(values.scale * 100)}%`;
  $('element-elopacity').value = values.elOpacity;
  $('element-elopacity-value').textContent = `${Math.round(values.elOpacity * 100)}%`;
  $('element-flip').value = values.flip;
  $('element-raise').checked = values.raise === true;
  $('element-glass').checked = values.glass !== false;
  $('element-free').checked = values.free !== false;
  $('element-outline-offset').value = values.outlineOffset;
  $('element-outline-offset-value').textContent = `${values.outlineOffset} px`;
  $('element-image-fit').value = values.imageFit;
  $('element-image-opacity').value = values.imageOpacity;
  $('element-image-opacity-value').textContent = `${Math.round(values.imageOpacity * 100)}%`;
  $('element-image-x').value = values.imageX; $('element-image-x-value').textContent = `${values.imageX}%`;
  $('element-image-y').value = values.imageY; $('element-image-y-value').textContent = `${values.imageY}%`;
  $('element-image-zoom').value = values.imageZoom; $('element-image-zoom-value').textContent = `${Math.round(values.imageZoom * 100)}%`;
  $('element-image-rot').value = values.imageRotate; $('element-image-rot-value').textContent = `${values.imageRotate}°`;
  $('element-image-status').textContent = values.imageSrc ? `Изображение установлено: ${values.imageSrc.split('/').pop()}` : 'Изображение не выбрано';
}

function renderElementOverrides() {
  const list = shadow.getElementById('element-list');
  if (!list) return;
  list.textContent = '';
  if (!S.elementOverrides.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Пока нет индивидуально оформленных элементов.';
    list.append(empty);
    return;
  }
  S.elementOverrides.forEach((override, index) => {
    const row = document.createElement('div');
    row.className = 'element-row';
    const title = document.createElement('strong');
    title.textContent = (override.label || override.selector) + (override.outlineWidth > 0 ? ` · обводка ${override.outlineWidth} px` : '');
    title.title = override.selector;
    const remove = document.createElement('button');
    remove.className = 'btn danger';
    remove.textContent = 'Удалить';
    remove.dataset.overrideDelete = String(index);
    row.append(title, remove);
    list.append(row);
  });
}

function handlePickClick(event) {
  if (!pickerActive) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.includes(hostEl)) return;
  let target = event.target;
  if (target && target.nodeType !== 1) target = target.parentElement;
  if (!target || target === document.body || target === document.documentElement || target.closest('#ymskin-bg, [data-ymskin-outline-layer], [data-ymskin-media-layer], [data-ymskin-visualizer]')) return;
  let chosen = target;
  let best = -1;
  let current = target;
  for (let depth = 0; current && current !== document.body && depth < 10; depth++, current = current.parentElement) {
    if (!current.matches('div,main,aside,nav,section,article,button,a,[role],[data-testid]')) continue;
    const rect = current.getBoundingClientRect();
    if (rect.width < 48 || rect.height < 28 || current.closest('.ymskin-cut')) continue;
    const computed = getComputedStyle(current);
    const color = RGB_RE.exec(computed.backgroundColor);
    const hasPaint = Boolean(color && (color[4] === undefined || Number(color[4]) > 0.025));
    const semantic = current.matches('main,aside,nav,section,article,button,a,[role],[data-testid]');
    const score = (hasPaint ? 3 : 0) + (semantic ? 2 : 0) + Math.min(2, depth * 0.25) + (rect.width >= 160 && rect.height >= 48 ? 1 : 0);
    if (score > best) { best = score; chosen = current; }
    if (depth >= 5 && current.matches('main,aside,nav,section,article,[role="main"]')) break;
  }
  if (chosen.closest('#ymskin-ui')) return;

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (selectedElement) {
    const previous = selectedElement;
    previous.classList.remove('ymskin-picker-highlight');
    selectedPreviewOverride = null;
    applyOverridesToElement(previous, true);
  }
  selectedPreviewOverride = null;
  const selector = buildSelector(chosen);
  if (!selector) {
    pickerActive = false;
    document.documentElement.classList.remove('ymskin-picking');
    togglePanel(true);
    return notify('Не удалось однозначно определить элемент. Выбери более крупную панель.');
  }
  selectedElement = chosen;
  selectedSelector = selector;
  pickerActive = false;
  document.documentElement.classList.remove('ymskin-picking');
  chosen.classList.add('ymskin-picker-highlight');
  // The selection frame is only a hint. Leaving it on made it look like a stuck outline.
  clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => chosen.classList.remove('ymskin-picker-highlight'), 1200);
  shadow.getElementById('pick-element').textContent = 'Выбрать другой элемент';
  shadow.getElementById('selected-element').textContent = `${describeElement(chosen)}\n${selectedSelector}`;
  const saved = S.elementOverrides.find((item) => item.selector === selectedSelector);
  setElementEditorValues(saved);
  previewSelectedElement();
  togglePanel(true);
  notify('Элемент выбран. Настрой материал и сохрани его.');
}

function readElementEditorValues() {
  const $ = (id) => shadow.getElementById(id);
  const saved = S.elementOverrides.find((item) => item.selector === selectedSelector) || {};
  return {
    selector: selectedSelector,
    label: describeElement(selectedElement),
    alpha: Number($('element-alpha').value),
    blur: Number($('element-blur').value),
    radius: Number($('element-radius').value),
    tint: $('element-tint').value,
    contentColor: selectedContentColorEnabled ? $('element-content-color').value : '',
    outlineWidth: Number($('element-outline-width').value),
    outlineColor: $('element-outline-color').value,
    outlineOpacity: Number($('element-outline-opacity').value),
    outlineStyle: $('element-outline-style').value,
    moveX: Number($('element-move-x').value) || 0,
    moveY: Number($('element-move-y').value) || 0,
    rotate: Number($('element-rotate').value) || 0,
    scale: Number($('element-scale').value) || 1,
    elOpacity: Number($('element-elopacity').value) || 1,
    flip: $('element-flip').value,
    raise: $('element-raise').checked,
    glass: $('element-glass').checked,
    free: $('element-free').checked,
    outlineOffset: Number($('element-outline-offset').value),
    imageSrc: saved.imageSrc || '',
    imageFit: $('element-image-fit').value,
    imageOpacity: Number($('element-image-opacity').value),
    imageX: Number($('element-image-x').value) || 0,
    imageY: Number($('element-image-y').value) || 0,
    imageZoom: Number($('element-image-zoom').value) || 1,
    imageRotate: Number($('element-image-rot').value) || 0
  };
}

function previewSelectedElement() {
  if (!selectedElement || !selectedSelector || previewFrame) return;
  const target = selectedElement;
  const selector = selectedSelector;
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    if (target !== selectedElement || selector !== selectedSelector || !target.isConnected) return;
    const values = readElementEditorValues();
    selectedPreviewOverride = values;
    setOverrideStyles(target, values);
  });
}

// Store the override for the selected element and drop any other saved rule that targets
// the same DOM node under a different selector. Such duplicates are what made an outline
// "come back" after being set to 0: the stale twin kept being re-applied.
function upsertOverride(override) {
  const element = selectedElement;
  if (element) {
    S.elementOverrides = S.elementOverrides.filter((item) => {
      if (item.selector === override.selector) return true;
      try { return !element.matches(item.selector); } catch { return true; }
    });
  }
  const index = S.elementOverrides.findIndex((item) => item.selector === override.selector);
  overrideIndexSource = null;
  if (index >= 0) S.elementOverrides[index] = override;
  else if (S.elementOverrides.length < 30) S.elementOverrides.push(override);
  else { notify('Достигнут лимит: 30 элементов'); return false; }
  return true;
}

function commitSelectedElementEditor() {
  if (!selectedElement || !selectedSelector) return;
  const override = readElementEditorValues();
  if (!upsertOverride(override)) return;
  commitOverrideToSelected(override);
  renderElementOverrides();
  save(true);
}

function routeMatchesCut(rule) {
  return rule.allRoutes === true || rule.route === location.pathname;
}

function stableCutClasses(element) {
  return Array.from(element.classList || [])
    .filter((name) => name && !name.startsWith('ymskin-') && !/^(active|selected|hover|focus|disabled|loading)$/i.test(name))
    .filter((name) => !/^(css-|sc-|emotion-)[a-z0-9_-]+$/i.test(name))
    .slice(0, 5);
}

function describeCutNode(element) {
  if (!element || element.nodeType !== 1) return null;
  const parent = element.parentElement;
  const classes = stableCutClasses(element);
  const sameTagSiblings = parent
    ? Array.from(parent.children).filter((node) => node.tagName === element.tagName)
    : [element];
  const sameTagIndex = sameTagSiblings.indexOf(element);
  // Position among siblings sharing a stable class is different from the
  // position among every same-tag sibling. Mixing those indexes made valid
  // cut rules stop matching after React rebuilt a list.
  const classSiblings = classes.length
    ? sameTagSiblings.filter((node) => {
        const siblingClasses = new Set(stableCutClasses(node));
        return classes.every((name) => siblingClasses.has(name));
      })
    : [];
  const classIndex = classes.length ? Math.max(0, classSiblings.indexOf(element)) : null;
  return {
    tag: element.tagName.toLowerCase(),
    id: element.id && !/^\d/.test(element.id) ? element.id.slice(0, 160) : '',
    testId: (element.getAttribute('data-testid') || '').slice(0, 160),
    ariaLabel: (element.getAttribute('aria-label') || '').slice(0, 160),
    role: (element.getAttribute('role') || '').slice(0, 80),
    classes,
    sameTagIndex: Math.max(0, sameTagIndex),
    classIndex
  };
}

function captureCutTarget(element) {
  const path = [];
  let current = element;
  let depth = 0;
  while (current && current !== document.body && current !== document.documentElement && depth < 8) {
    const descriptor = describeCutNode(current);
    if (descriptor) {
      const isTarget = depth === 0;
      const hasAnchor = Boolean(descriptor.id || descriptor.testId || descriptor.ariaLabel || descriptor.classes.length);
      if (isTarget || hasAnchor) path.push(descriptor);
    }
    current = current.parentElement;
    depth++;
  }
  return path.length ? { path } : null;
}

function cutDescriptorMatches(element, descriptor) {
  if (!element || element.nodeType !== 1 || !descriptor || element.tagName.toLowerCase() !== descriptor.tag) return false;
  // Exact identifiers survive React wrappers and role changes.
  if (descriptor.id) return element.id === descriptor.id;
  if (descriptor.testId) return element.getAttribute('data-testid') === descriptor.testId;

  const ariaMatches = Boolean(descriptor.ariaLabel && element.getAttribute('aria-label') === descriptor.ariaLabel);
  const wantedClasses = Array.isArray(descriptor.classes) ? descriptor.classes : [];
  if (wantedClasses.length) {
    const current = new Set(stableCutClasses(element));
    const classMatches = wantedClasses.some((name) => current.has(name));
    if (!classMatches && !ariaMatches) return false;
    if (classMatches && Number.isInteger(descriptor.classIndex) && element.parentElement) {
      const exactClassSiblings = Array.from(element.parentElement.children).filter((node) => {
        if (node.tagName !== element.tagName) return false;
        const siblingClasses = new Set(stableCutClasses(node));
        return wantedClasses.every((name) => siblingClasses.has(name));
      });
      // Ignore the positional hint when the complete class signature no
      // longer exists or React temporarily renders only one matching sibling.
      if (exactClassSiblings.length > 1 && exactClassSiblings.indexOf(element) !== descriptor.classIndex) return false;
    }
    return true;
  }
  if (ariaMatches) return true;
  if (descriptor.ariaLabel) return false;
  if (descriptor.role && element.getAttribute('role') !== descriptor.role) return false;
  if (Number.isInteger(descriptor.sameTagIndex) && element.parentElement) {
    const siblings = Array.from(element.parentElement.children).filter((node) => node.tagName === element.tagName);
    if (siblings.length > 1 && siblings.indexOf(element) !== descriptor.sameTagIndex) return false;
  }
  return true;
}

function matchesCutTarget(element, target) {
  const path = Array.isArray(target?.path) ? target.path : [];
  if (!path.length || !cutDescriptorMatches(element, path[0])) return false;
  const base = path[0];
  // Exact identifiers are sufficient on their own.
  if (base.id || base.testId) return true;

  // Check every captured stable ancestor, not only the nearest one. React may
  // replace an intermediate wrapper while keeping a higher-level page block.
  const stableParents = path.slice(1);
  let searchFrom = element.parentElement;
  for (const parentDescriptor of stableParents) {
    let matchedParent = null;
    for (let depth = 0; depth < 8 && searchFrom; depth++, searchFrom = searchFrom.parentElement) {
      if (cutDescriptorMatches(searchFrom, parentDescriptor)) {
        matchedParent = searchFrom;
        break;
      }
    }
    if (matchedParent) return true;
  }

  // If no stable parent survived, accept only an unambiguous local identity.
  if (typeof document.querySelectorAll === 'function') {
    try {
      let selector = '';
      if (base.ariaLabel) selector = `${base.tag}[aria-label="${base.ariaLabel.replace(/["\\]/g, '\\$&')}"]`;
      else if (base.classes?.length) selector = base.classes.map((name) => `${base.tag}.${CSS.escape(name)}`).join(',');
      if (selector) {
        const matches = document.querySelectorAll(selector);
        if (matches.length === 1 && matches[0] === element) return true;
      }
    } catch { /* stale selectors must not interrupt page processing */ }
  }
  return !stableParents.length && Boolean(base.ariaLabel || base.classes?.length || base.role);
}

function matchesCutRule(element, rule) {
  if (!element || !rule || !routeMatchesCut(rule)) return false;
  let selectorMatch = false;
  try { selectorMatch = element.matches(rule.selector); } catch { /* ignore stale selectors */ }
  if (!rule.target) return selectorMatch;

  if (matchesCutTarget(element, rule.target)) return true;
  // buildSelector() creates a unique selector when an item is cut. If React
  // changes its CSS classes but keeps this unique structure, retain the rule.
  if (selectorMatch) {
    try {
      const matches = document.querySelectorAll(rule.selector);
      if (matches.length === 1 && matches[0] === element) return true;
    } catch { /* stale selectors are ignored */ }
  }
  const hasStableAnchor = (rule.target.path || []).some((node) => node.id || node.testId || node.ariaLabel || node.classes?.length);
  return !hasStableAnchor && selectorMatch;
}

function applyCutsInSubtree(root, clearExisting = true) {
  if (!root || root.nodeType !== 1 || root.closest?.('#ymskin-ui') || root.hasAttribute('data-ymskin-outline-layer')) return;
  // Query only candidates for saved rules instead of walking every descendant in a React subtree.
  // The wanted set is computed first and the class list is changed by difference: the old
  // "remove everything, then add again" left cut elements visible if matching threw half-way
  // or took a long time, which looked like deleted blocks flashing back.
  const wanted = new Set();
  for (const rule of (S.cutElements || [])) {
    if (!routeMatchesCut(rule)) continue;
    try {
      for (const element of collectCutCandidates(rule, root)) {
        if (!element.closest('#ymskin-ui') && matchesCutRule(element, rule)) wanted.add(element);
      }
    } catch (error) { console.warn('[YM Skin] Правило вырезания пропущено:', error); }
  }
  for (const element of wanted) if (!element.classList.contains('ymskin-cut')) element.classList.add('ymskin-cut');
  if (clearExisting) {
    if (root.classList.contains('ymskin-cut') && !wanted.has(root)) root.classList.remove('ymskin-cut');
    root.querySelectorAll?.('.ymskin-cut').forEach((element) => { if (!wanted.has(element)) element.classList.remove('ymskin-cut'); });
  }
}

let cutReapplyFrame = 0;
const pendingCutRoots = new Set();
function enqueueCutReapply(root) {
  if (!S?.cutElements?.length || !root || root.nodeType !== 1 || root.closest?.('#ymskin-ui')) return;
  pendingCutRoots.add(root);
  if (cutReapplyFrame) return;
  cutReapplyFrame = requestAnimationFrame(() => {
    cutReapplyFrame = 0;
    const roots = [...pendingCutRoots];
    const rootSet = new Set(roots);
    pendingCutRoots.clear();
    for (const candidate of roots) {
      if (!candidate.isConnected) continue;
      let parent = candidate.parentElement;
      let covered = false;
      while (parent && parent !== document.body) {
        if (rootSet.has(parent)) { covered = true; break; }
        parent = parent.parentElement;
      }
      if (!covered) applyCutsInSubtree(candidate);
    }
  });
}

function collectCutCandidates(rule, scope = document) {
  const result = new Set();
  const add = (selector) => {
    if (!selector) return;
    try {
      if (scope !== document && scope.matches?.(selector)) result.add(scope);
      scope.querySelectorAll(selector).forEach((element) => result.add(element));
    } catch { /* stale selector */ }
  };
  add(rule.selector);
  const descriptor = rule.target?.path?.[0];
  if (descriptor) {
    if (descriptor.id) add(`#${CSS.escape(descriptor.id)}`);
    if (descriptor.testId) add(`[data-testid="${descriptor.testId.replace(/["\\]/g, '\\$&')}"]`);
    if (descriptor.ariaLabel) add(`[aria-label="${descriptor.ariaLabel.replace(/["\\]/g, '\\$&')}"]`);
    if (descriptor.classes?.length) {
      for (const className of descriptor.classes) add(`${descriptor.tag}.${CSS.escape(className)}`);
    }
    if (result.size === 0 && descriptor.tag) add(descriptor.tag);
  }
  return result;
}

function applyCuts() {
  try { applyCutsInSubtree(document.body, true); }
  catch (error) { console.warn('[YM Skin] Не удалось применить сохранённые правила вырезания:', error); }
  renderCutElements();
}

let legacyCutMigrationTimer = null;
function migrateLegacyCutRules() {
  if (!Array.isArray(S?.cutElements)) return;
  let changed = false;
  for (const rule of S.cutElements) {
    if (rule.target || !routeMatchesCut(rule)) continue;
    try {
      const matches = document.querySelectorAll(rule.selector);
      if (matches.length !== 1 || matches[0].closest('#ymskin-ui')) continue;
      const target = captureCutTarget(matches[0]);
      const descriptors = target?.path || [];
      const hasStableAnchor = descriptors.some((node) => node.id || node.testId || node.ariaLabel || node.classes?.length);
      if (hasStableAnchor) {
        rule.target = target;
        // Old 4.1.1 cuts were page-scoped by default, which made them look
        // lost when Electron restarted at a different Yandex Music route.
        rule.allRoutes = true;
        changed = true;
      }
    } catch { /* an old selector may no longer be valid */ }
  }
  if (changed) save(true);
}

function scheduleLegacyCutMigration(delay = 900) {
  clearTimeout(legacyCutMigrationTimer);
  legacyCutMigrationTimer = setTimeout(migrateLegacyCutRules, delay);
}

function renderCutElements() {
  const list = shadow?.getElementById('cut-element-list');
  if (!list) return;
  list.textContent = '';
  if (!S.cutElements?.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Пока ничего не вырезано.';
    list.append(empty);
    return;
  }
  S.cutElements.forEach((rule, index) => {
    const row = document.createElement('div');
    row.className = 'element-row';
    const title = document.createElement('strong');
    title.textContent = `${rule.label || 'Элемент'} · ${rule.allRoutes ? 'все страницы' : rule.route}`;
    title.title = rule.selector;
    const restore = document.createElement('button');
    restore.className = 'btn';
    restore.textContent = 'Восстановить';
    restore.dataset.cutRestore = String(index);
    row.append(title, restore);
    list.append(row);
  });
}

function cutMainPageContent() {
  const selectors = ['main', '[role="main"]', '[data-testid*="page" i]', '[class*="page" i]', '[class*="content" i]'];
  const candidates = new Set();
  for (const selector of selectors) {
    try { document.querySelectorAll(selector).forEach((element) => candidates.add(element)); } catch { /* ignore unsupported selector */ }
  }
  const ranked = [...candidates].map((element) => {
    if (element.closest('#ymskin-ui, nav, [role="navigation"], #ymskin-bg')) return null;
    const rect = element.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (rect.width < innerWidth * 0.35 || rect.height < innerHeight * 0.3 || rect.bottom < 0 || rect.top > innerHeight) return null;
    return { element, area };
  }).filter(Boolean).sort((a, b) => b.area - a.area);
  if (!ranked.length) return notify('Не удалось найти основную область страницы. Выбери её вручную.');
  selectedElement = ranked[0].element;
  selectedSelector = buildSelector(selectedElement);
  if (!selectedSelector) return notify('Не удалось создать селектор основной области. Используй ручной выбор.');
  cutSelectedElement();
}

function cutSelectedElement() {
  if (!selectedSelector || !selectedElement) return notify('Сначала выбери элемент на странице');
  const route = location.pathname || '/';
  const allRoutes = shadow.getElementById('cut-all-routes').checked;
  const area = selectedElement.getBoundingClientRect();
  if (area.width > innerWidth * 0.78 && area.height > innerHeight * 0.72 && !confirm('Ты выбрал очень большой контейнер. Вырезать его содержимое? Действие можно отменить в списке ниже.')) return;
  const index = S.cutElements.findIndex((item) => item.selector === selectedSelector && item.route === route && item.allRoutes === allRoutes);
  const rule = { selector: selectedSelector, label: describeElement(selectedElement), route, allRoutes, target: captureCutTarget(selectedElement) };
  if (index >= 0) S.cutElements[index] = rule;
  else if (S.cutElements.length < 100) S.cutElements.push(rule);
  else return notify('Достигнут лимит: 100 вырезанных элементов');
  applyCuts();
  selectedElement = null;
  selectedSelector = '';
  selectedPreviewOverride = null;
  shadow.getElementById('selected-element').textContent = 'Элемент вырезан. Восстановить его можно в списке ниже.';
  togglePanel(true);
  save(true).then((ok) => notify(ok ? 'Элемент вырезан и сохранён' : 'Элемент скрыт, но сохранить настройки не удалось'));
}

function applySelectedElement() {
  if (!selectedSelector) return notify('Сначала выбери элемент на странице');
  const override = readElementEditorValues();
  if (!upsertOverride(override)) return;
  selectedPreviewOverride = null;
  selectedElement?.classList.remove('ymskin-picker-highlight');
  applyOverrides();
  renderElementOverrides();
  save(true);
  notify('Индивидуальное оформление сохранено');
}

function removeSelectedElement() {
  if (!selectedSelector) return notify('Сначала выбери элемент');
  selectedPreviewOverride = null;
  overrideIndexSource = null;
  S.elementOverrides = S.elementOverrides.filter((item) => item.selector !== selectedSelector);
  if (selectedElement) { selectedElement.classList.remove('ymskin-picker-highlight'); clearOverrideStyles(selectedElement); }
  applyOverrides();
  renderElementOverrides();
  save(true);
  notify('Индивидуальное оформление удалено');
}

function bindSwitch(id, key) {
  shadow.getElementById(id).addEventListener('click', () => {
    S[key] = !S[key];
    syncSwitch(id, S[key]);
    if (key === 'glass' || key === 'playerGlass' || key === 'sidebarGlass') {
      clearGlass();
      if (S.glass || S.playerGlass || S.sidebarGlass || S.elementOverrides.length) scan();
    }
    if (key === 'devMode') applyDevMode();
    change();
  });
}

function buildUi() {
  shadow = hostEl.attachShadow({ mode: 'open' });
  shadow.innerHTML = UI_HTML;
  const $ = (id) => shadow.getElementById(id);
  const content = $('window');
  ['keydown', 'keyup', 'keypress'].forEach((type) => content.addEventListener(type, (event) => event.stopPropagation()));

  $('launcher').addEventListener('click', () => togglePanel());
  $('close').addEventListener('click', () => togglePanel(false));
  $('scrim').addEventListener('click', () => togglePanel(false));
  shadow.querySelectorAll('[data-page]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.page)));
  shadow.querySelectorAll('[data-goto]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.goto)));
  shadow.querySelectorAll('[data-sub]').forEach((tab) => tab.addEventListener('click', () => {
    shadow.querySelectorAll('[data-sub]').forEach((item) => item.classList.toggle('active', item === tab));
    shadow.querySelectorAll('[data-subpage]').forEach((page) => page.classList.toggle('active', page.dataset.subpage === tab.dataset.sub));
  }));
  shadow.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => applyPreset(button.dataset.preset)));

  $('pick').addEventListener('click', async () => {
    const result = await ipcRenderer.invoke('wallpaper:pick');
    if (!result) return;
    S.wallpaper.src = result.src;
    S.wallpaper.type = result.type;
    change();
    syncControls();
    notify('Обои установлены');
  });
  $('use-url').addEventListener('click', () => {
    const url = $('wall-url').value.trim();
    if (!/^https?:\/\//i.test(url)) return notify('Нужна прямая ссылка на изображение или видео');
    S.wallpaper.src = url;
    S.wallpaper.type = /\.(mp4|m4v|webm|ogv)(\?|#|$)/i.test(url) ? 'video' : 'image';
    change();
    notify('Фоновая ссылка применена');
  });
  $('clear-wall').addEventListener('click', () => {
    S.wallpaper = { ...S.wallpaper, type: 'none', src: '' };
    change();
    syncControls();
    notify('Обои отключены');
  });

  $('fit').addEventListener('change', (event) => { S.wallpaper.fit = event.target.value; change(); });
  $('wall-opacity').addEventListener('input', (event) => { S.wallpaper.opacity = Number(event.target.value); $('wall-opacity-value').textContent = `${Math.round(S.wallpaper.opacity * 100)}%`; change(); });
  $('wall-blur').addEventListener('input', (event) => { S.wallpaper.blur = Number(event.target.value); $('wall-blur-value').textContent = `${S.wallpaper.blur} px`; change(); });
  $('wall-speed').addEventListener('input', (event) => { S.wallpaper.speed = Number(event.target.value); $('wall-speed-value').textContent = `${S.wallpaper.speed.toFixed(2)}×`; change(); });
  $('dim').addEventListener('input', (event) => { S.dim = Number(event.target.value); $('dim-value').textContent = `${Math.round(S.dim * 100)}%`; change(); });
  $('alpha').addEventListener('input', (event) => {
    S.panelAlpha = Number(event.target.value);
    for (const surface of Object.values(S.surfaces)) surface.alpha = S.panelAlpha;
    $('alpha-value').textContent = `${Math.round(S.panelAlpha * 100)}%`;
    syncSurfaceValues('alpha');
    change();
  });
  $('blur').addEventListener('input', (event) => {
    S.blur = Number(event.target.value);
    for (const surface of Object.values(S.surfaces)) surface.blur = S.blur;
    $('blur-value').textContent = `${S.blur} px`;
    syncSurfaceValues('blur');
    change();
  });
  $('saturation').addEventListener('input', (event) => { S.saturation = Number(event.target.value); $('saturation-value').textContent = `${Math.round(S.saturation * 100)}%`; change(); });
  $('radius').addEventListener('input', (event) => {
    S.radius = Number(event.target.value);
    for (const surface of Object.values(S.surfaces)) surface.radius = S.radius;
    $('radius-value').textContent = `${S.radius} px`;
    syncSurfaceValues('radius');
    change();
  });
  $('accent').addEventListener('input', (event) => { S.accent = event.target.value; change(); });
  $('tint').addEventListener('input', (event) => { S.tint = event.target.value; change(); });
  $('css').addEventListener('input', (event) => { S.customCss = event.target.value; change(); });

  for (const surface of ['card', 'player', 'sidebar', 'main']) {
    for (const key of ['alpha', 'blur', 'radius']) {
      const id = `surface-${surface}-${key}`;
      $(id).addEventListener('input', (event) => {
        const value = Number(event.target.value);
        S.surfaces[surface][key] = value;
        $(`${id}-value`).textContent = key === 'alpha' ? `${Math.round(value * 100)}%` : `${value} px`;
        change();
      });
    }
  }


  // ---- Animation settings (hover zoom) ----
  bindSwitch('anim-master', 'animations');
  for (const [id, key] of [['anim-buttons', 'buttons'], ['anim-cards', 'cards']]) {
    shadow.getElementById(id).addEventListener('click', () => { S.animationSettings[key] = !S.animationSettings[key]; syncAnimControls(); change(); });
  }
  shadow.getElementById('anim-hover').addEventListener('change', (event) => { S.animationSettings.hover = event.target.value; syncAnimControls(); change(); });
  for (const [id, key] of [['anim-duration', 'duration'], ['anim-hover-scale', 'hoverScale']]) {
    shadow.getElementById(id).addEventListener('input', (event) => { S.animationSettings[key] = Number(event.target.value); syncAnimControls(); change(); });
  }

  // ---- Tray, auto economy, visualizer, font ----
  const bindGroup = (group, rows) => {
    for (const [id, key, kind] of rows) {
      const node = shadow.getElementById(id);
      const commit = () => { syncExtras(); change(); };
      if (kind === 'switch') node.addEventListener('click', () => { S[group][key] = !S[group][key]; commit(); });
      else if (kind === 'range') node.addEventListener('input', () => { S[group][key] = Number(node.value); commit(); });
      else node.addEventListener(kind === 'text' ? 'input' : 'change', () => { S[group][key] = node.value; commit(); });
    }
  };
  bindGroup('tray', [['tray-enabled', 'enabled', 'switch'], ['tray-close', 'closeToTray', 'switch']]);
  bindGroup('eco', [['eco-enabled', 'enabled', 'switch'], ['eco-blur', 'onBlur', 'switch'], ['eco-game', 'onGame', 'switch'], ['eco-battery', 'onBattery', 'switch'],
    ['eco-delay', 'blurDelay', 'range'], ['eco-games', 'games', 'text'], ['eco-level', 'level', 'select']]);
  bindGroup('visualizer', [['viz-enabled', 'enabled', 'switch'], ['viz-style', 'style', 'select'], ['viz-color', 'color', 'select'], ['viz-source', 'source', 'select'],
    ['viz-color1', 'color1', 'text'], ['viz-color2', 'color2', 'text'], ['viz-peaks', 'peaks', 'switch'], ['viz-symmetric', 'symmetric', 'switch'],
    ...VIZ_RANGES.map(([id, key]) => [id, key, 'range'])]);
  shadow.getElementById('viz-fps').addEventListener('change', (event) => { S.visualizer.fps = Number(event.target.value) === 30 ? 30 : 60; syncExtras(); change(); });
  shadow.getElementById('viz-preset').addEventListener('change', (event) => {
    const preset = VIZ_PRESETS[event.target.value];
    if (preset) { Object.assign(S.visualizer, preset); syncExtras(); change(); }
    event.target.value = '';
  });
  bindGroup('font', [['font-family', 'family', 'select'], ['font-custom', 'custom', 'text']]);
  shadow.getElementById('eco-manual').addEventListener('click', async () => {
    try { ecoState = (await ipcRenderer.invoke('eco:manual', !ecoState.reasons.includes('manual'))) || ecoState; } catch { /* ignore */ }
    applyEco();
  });
  bindSwitch('pause', 'pauseWhenHidden');
  bindSwitch('dev-mode', 'devMode');
  bindSwitch('glass', 'glass');
  bindSwitch('player-glass', 'playerGlass');
  bindSwitch('sidebar-glass', 'sidebarGlass');
  $('save-profile').addEventListener('click', () => {
    const name = $('profile-name').value.trim().slice(0, 32);
    if (!name) return notify('Введи название профиля');
    if (S.profiles.length >= 12) return notify('Достигнут лимит: 12 профилей');
    S.profiles.push({ name, settings: profileSettings() });
    $('profile-name').value = '';
    renderProfiles();
    save();
    notify(`Профиль «${name}» сохранён`);
  });
  $('profile-list').addEventListener('click', (event) => {
    const loadIndex = event.target.dataset.profileLoad;
    const deleteIndex = event.target.dataset.profileDelete;
    if (loadIndex !== undefined) {
      const profile = S.profiles[Number(loadIndex)];
      if (!profile) return;
      const profiles = S.profiles;
      Object.assign(S, profile.settings, { profiles });
      clearGlass();
      applyCuts();
      if (S.glass || S.playerGlass || S.sidebarGlass || S.elementOverrides.length) scan();
      change();
      syncControls();
      notify(`Профиль «${profile.name}» применён`);
    } else if (deleteIndex !== undefined) {
      const profile = S.profiles[Number(deleteIndex)];
      if (!profile) return;
      S.profiles.splice(Number(deleteIndex), 1);
      renderProfiles();
      save();
      notify(`Профиль «${profile.name}» удалён`);
    }
  });

  $('insert-example').addEventListener('click', () => {
    const example = `/* Пример: мягкая стеклянная нижняя панель */\n/* Селекторы интерфейса Яндекса могут меняться после обновлений */\n:root { --ymskin-radius: 20px; }\n`; 
    S.customCss = S.customCss ? `${S.customCss}\n\n${example}` : example;
    $('css').value = S.customCss;
    change();
    notify('Пример добавлен в редактор');
  });
  $('clear-css').addEventListener('click', () => {
    S.customCss = '';
    $('css').value = '';
    change();
    notify('Пользовательский CSS очищен');
  });
  $('export-theme').addEventListener('click', async () => {
    try {
      const result = await ipcRenderer.invoke('theme:export', S);
      if (result?.ok) notify('Тема экспортирована в JSON');
      else if (!result?.canceled) notify('Не удалось экспортировать тему');
    } catch (error) { notify(`Ошибка экспорта: ${error.message}`); }
  });
  $('import-theme').addEventListener('click', async () => {
    try {
      const result = await ipcRenderer.invoke('theme:import');
      if (result?.ok && result.settings) {
        S = result.settings;
        clearGlass();
        applyCuts();
        wpKey = null;
        applyAll();
        syncControls();
        scan(true);
        notify('Тема импортирована и применена');
      } else if (result?.error) notify(`Ошибка импорта: ${result.error}`);
    } catch (error) { notify(`Ошибка импорта: ${error.message}`); }
  });

  $('pick-element').addEventListener('click', () => {
    pickerActive = true;
    document.documentElement.classList.add('ymskin-picking');
    $('pick-element').textContent = 'Теперь щёлкни по элементу Яндекс Музыки…';
    $('selected-element').textContent = 'Режим выбора активен. Щёлкни по карточке, плееру или панели вне окна YM Skin.';
    togglePanel(false);
    notify('Режим выбора: нажми на элемент Яндекс Музыки');
  });
  $('save-element').addEventListener('click', applySelectedElement);
  $('remove-element').addEventListener('click', removeSelectedElement);
  $('cut-element').addEventListener('click', cutSelectedElement);
  $('cut-page-content').addEventListener('click', cutMainPageContent);
  $('element-image-pick').addEventListener('click', async () => {
    if (!selectedSelector) return notify('Сначала выбери элемент на странице');
    try {
      const result = await ipcRenderer.invoke('element-image:pick');
      if (result?.error) return notify(result.error);
      if (!result?.src) return;
      const old = S.elementOverrides.find((item) => item.selector === selectedSelector) || {};
      const values = { ...old, ...readElementEditorValues(), imageSrc: result.src };
      if (!upsertOverride(values)) return;
      commitOverrideToSelected(values);
      renderElementOverrides();
      shadow.getElementById('element-image-status').textContent = `Изображение: ${result.src.split('/').pop()}`;
      save(true);
      notify('Изображение добавлено. Нажми «Сохранить оформление» для фиксации остальных параметров.');
    } catch (error) { notify(`Не удалось загрузить изображение: ${error.message}`); }
  });
  $('element-image-clear').addEventListener('click', () => {
    if (!selectedSelector) return notify('Сначала выбери элемент на странице');
    const old = S.elementOverrides.find((item) => item.selector === selectedSelector) || {};
    old.imageSrc = '';
    const index = S.elementOverrides.findIndex((item) => item.selector === selectedSelector);
    overrideIndexSource = null;
    if (index >= 0) S.elementOverrides[index] = { ...old, ...readElementEditorValues(), imageSrc: '' };
    if (selectedElement) {
      selectedElement.dataset.ymskinHasImage = 'false';
      removeMediaLayer(selectedElement);
      selectedElement.style.removeProperty('--ymskin-element-image');
      selectedElement.style.removeProperty('--ymskin-element-image-fit');
      selectedElement.style.removeProperty('--ymskin-element-image-opacity');
      restoreImagePosition(selectedElement);
    }
    const current = S.elementOverrides.find((item) => item.selector === selectedSelector);
    if (current) commitOverrideToSelected(current);
    shadow.getElementById('element-image-status').textContent = 'Изображение не выбрано';
    save(true);
    notify('Картинка элемента убрана');
  });
  $('cut-element-list').addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-cut-restore]');
    if (!button) return;
    const index = Number(button.dataset.cutRestore);
    if (!Number.isInteger(index) || index < 0 || index >= S.cutElements.length) return;
    S.cutElements.splice(index, 1);
    applyCuts();
    save(true).then((ok) => notify(ok ? 'Элемент восстановлен и сохранён' : 'Элемент восстановлен, но сохранить настройки не удалось'));
  });
  $('element-alpha').addEventListener('input', (event) => {
    $('element-alpha-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`;
    previewSelectedElement();
  });
  $('element-blur').addEventListener('input', (event) => {
    $('element-blur-value').textContent = `${event.target.value} px`;
    previewSelectedElement();
  });
  $('element-radius').addEventListener('input', (event) => {
    $('element-radius-value').textContent = `${event.target.value} px`;
    previewSelectedElement();
  });
  $('element-tint').addEventListener('input', previewSelectedElement);
  $('element-content-color').addEventListener('input', () => { selectedContentColorEnabled = true; previewSelectedElement(); });
  $('element-outline-width').addEventListener('input', (event) => { $('element-outline-width-value').textContent = `${event.target.value} px`; previewSelectedElement(); });
  $('element-outline-color').addEventListener('input', previewSelectedElement);
  $('element-outline-opacity').addEventListener('input', (event) => { $('element-outline-opacity-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`; previewSelectedElement(); });
  $('element-outline-style').addEventListener('change', previewSelectedElement);
  $('element-outline-offset').addEventListener('input', (event) => { $('element-outline-offset-value').textContent = `${event.target.value} px`; previewSelectedElement(); });
  $('element-image-fit').addEventListener('change', previewSelectedElement);
  const imageSlider = (id, format) => $(id).addEventListener('input', (event) => { $(`${id}-value`).textContent = format(Number(event.target.value)); previewSelectedElement(); });
  imageSlider('element-image-x', (v) => `${v}%`);
  imageSlider('element-image-y', (v) => `${v}%`);
  imageSlider('element-image-zoom', (v) => `${Math.round(v * 100)}%`);
  imageSlider('element-image-rot', (v) => `${v}°`);
  $('element-image-move').addEventListener('click', () => setMoveMode(true, 'image'));
  $('element-image-reset').addEventListener('click', () => {
    if (!selectedElement) return notify('Сначала выбери элемент');
    for (const [id, value, text] of [['element-image-x', 0, '0%'], ['element-image-y', 0, '0%'], ['element-image-zoom', 1, '100%'], ['element-image-rot', 0, '0°']]) { $(id).value = value; $(`${id}-value`).textContent = text; }
    previewSelectedElement();
    commitSelectedElementEditor();
  });
  for (const id of ['element-move-x', 'element-move-y']) $(id).addEventListener('input', previewSelectedElement);
  $('element-rotate').addEventListener('input', (event) => { $('element-rotate-value').textContent = `${event.target.value}°`; previewSelectedElement(); });
  $('element-scale').addEventListener('input', (event) => { $('element-scale-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`; previewSelectedElement(); });
  $('element-elopacity').addEventListener('input', (event) => { $('element-elopacity-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`; previewSelectedElement(); });
  for (const id of ['element-flip', 'element-raise', 'element-glass', 'element-free']) $(id).addEventListener('change', previewSelectedElement);
  $('element-move-start').addEventListener('click', () => setMoveMode(true));
  $('element-move-reset').addEventListener('click', () => {
    if (!selectedElement) return notify('Сначала выбери элемент');
    $('element-move-x').value = 0; $('element-move-y').value = 0;
    $('element-rotate').value = 0; $('element-rotate-value').textContent = '0°';
    $('element-scale').value = 1; $('element-scale-value').textContent = '100%';
    $('element-elopacity').value = 1; $('element-elopacity-value').textContent = '100%';
    $('element-flip').value = 'none';
    previewSelectedElement();
    commitSelectedElementEditor();
  });
  $('element-image-opacity').addEventListener('input', (event) => { $('element-image-opacity-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`; previewSelectedElement(); });
  for (const id of ['accent', 'tint']) {
    $(id).addEventListener('change', () => save(true));
  }
  // Commit element-editor changes as soon as the user finishes adjusting a control.
  // This prevents sidebar button colors and outlines from being preview-only state.
  for (const id of [
    'element-alpha', 'element-blur', 'element-radius', 'element-tint', 'element-content-color',
    'element-outline-width', 'element-outline-color', 'element-outline-opacity', 'element-outline-style', 'element-outline-offset',
    'element-image-fit', 'element-image-opacity', 'element-image-x', 'element-image-y', 'element-image-zoom', 'element-image-rot',
    'element-move-x', 'element-move-y', 'element-rotate', 'element-scale', 'element-elopacity', 'element-flip', 'element-raise', 'element-glass', 'element-free'
  ]) {
    $(id).addEventListener('change', commitSelectedElementEditor);
  }
  $('diagnose-layers').addEventListener('click', () => {
    // The panel covers the page; the report is taken while it is still the same page underneath.
    $('diagnose-output').value = diagnoseLayers();
    $('diagnose-output').select();
  });
  $('rescan-layers').addEventListener('click', () => { clearBlockingLayers(); $('diagnose-output').value = diagnoseLayers(); notify(`Снято слоёв: ${waveCleared.size}`); });
  $('clear-all-outlines').addEventListener('click', () => {
    let changed = 0;
    for (const item of S.elementOverrides) if (item.outlineWidth > 0) { item.outlineWidth = 0; changed++; }
    selectedPreviewOverride = null;
    overrideRevision++;
    applyOverrides();
    if (selectedSelector) setElementEditorValues(S.elementOverrides.find((item) => item.selector === selectedSelector));
    renderElementOverrides();
    save(true);
    notify(changed ? `Обводка сброшена у элементов: ${changed}` : 'Обводок нет');
  });
  $('element-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-override-delete]');
    if (!button) return;
    const index = Number(button.dataset.overrideDelete);
    overrideIndexSource = null;
    const [removed] = S.elementOverrides.splice(index, 1);
    if (removed && selectedSelector === removed.selector) {
      selectedSelector = '';
      selectedPreviewOverride = null;
      selectedElement?.classList.remove('ymskin-picker-highlight', 'ymskin-element-override');
      selectedElement = null;
      $('selected-element').textContent = 'Элемент не выбран';
    }
    applyOverrides();
    renderElementOverrides();
    save();
    notify('Оформление элемента удалено');
  });

  $('reset').addEventListener('click', async () => {
    if (!confirm('Сбросить оформление YM Skin 4.9.2 к исходным настройкам?')) return;
    const fresh = await ipcRenderer.invoke('settings:reset');
    if (!fresh) return;
    S = fresh;
    pickerActive = false;
    selectedElement = null;
    selectedSelector = '';
    selectedPreviewOverride = null;
    document.documentElement.classList.remove('ymskin-picking');
    clearGlass();
    applyCuts();
    if (S.glass || S.playerGlass || S.sidebarGlass || S.elementOverrides.length) scan();
    wpKey = null;
    applyAll();
    syncControls();
    notify('Настройки сброшены');
  });

  window.addEventListener('beforeunload', flushPendingSave);
  window.addEventListener('pagehide', flushPendingSave);
  bindMoveMode();
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyZ' || event.code === 'KeyY')) {
      if (isTextField(event.composedPath?.()[0] || event.target)) return; // text fields keep their own undo
      event.preventDefault();
      historyStep(event.code === 'KeyY' || event.shiftKey ? 1 : -1);
      return;
    }
    if (moveMode) {
      const step = moveTarget === 'image' ? (event.shiftKey ? 5 : 1) : (event.shiftKey ? 10 : 1);
      const arrows = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (arrows[event.key]) { event.preventDefault(); event.stopPropagation(); nudgeSelected(...arrows[event.key]); return; }
      if (event.key === 'Escape' || event.key === 'F2') { event.preventDefault(); event.stopPropagation(); endMoveMode(); return; }
    }
    if (event.key === 'F2') {
      event.preventDefault();
      togglePanel();
    } else if (event.key === 'Escape' && pickerActive) {
      pickerActive = false;
      document.documentElement.classList.remove('ymskin-picking');
      $('pick-element').textContent = 'Выбрать элемент на странице';
      togglePanel(true);
      notify('Выбор элемента отменён');
    } else if (event.key === 'Escape' && !$('window').hidden) {
      togglePanel(false);
    }
  }, true);

  syncControls();
}

async function init() {
  S = await ipcRenderer.invoke('settings:get');
  if (!S) return;
  // Never trust the shape completely: a missing group must not break the whole panel.
  for (const key of ['animationSettings', 'tray', 'eco', 'visualizer', 'font']) S[key] = { ...DEFAULTS[key], ...(S[key] && typeof S[key] === 'object' ? S[key] : {}) };
  S.animationSettings = { buttons: true, cards: true, duration: 200, hoverScale: 1.05, hover: 'grow', ...S.animationSettings };
  undoStack.last = JSON.stringify(S);
  try { ecoState = normalizeEco(await ipcRenderer.invoke('eco:get')); } catch { /* eco is optional */ }
  ipcRenderer.on?.('eco:state', (_event, state) => { if (state && typeof state === 'object') { ecoState = normalizeEco(state); applyEco(); } });
  ipcRenderer.on?.('settings:patch', (_event, patch) => { if (patch && S) { Object.assign(S, patch); syncControls(); } });
  window.addEventListener('message', (event) => {
    if (event.source === window && event.data && typeof event.data.__ymskinVizStatus === 'string') { vizStatus = event.data.__ymskinVizStatus; updateVizStatus(); }
  });

  const root = document.documentElement;
  styleEl = mk('style', { id: 'ymskin-style' });
  styleEl.textContent = BASE_CSS;
  customEl = mk('style', { id: 'ymskin-custom' });
  animStyleEl = mk('style', { id: 'ymskin-anim' });
  fontStyleEl = mk('style', { id: 'ymskin-font' });
  bgEl = mk('div', { id: 'ymskin-bg' });
  hostEl = mk('div', { id: 'ymskin-ui' });
  root.append(styleEl, customEl, animStyleEl, fontStyleEl, bgEl, hostEl);

  buildUi();
  outlineResizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleOutlineSync) : null;
  window.addEventListener('scroll', scheduleOutlineSync, true);
  for (const type of ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'pointerover', 'pointerout', 'pointerdown', 'pointerup', 'focusin', 'focusout']) {
    // Pointer/focus events only matter when they touch an outlined element; transitions and animations
    // (which can move anything) always re-sync.
    const pointerLike = type.startsWith('pointer') || type.startsWith('focus');
    document.addEventListener(type, (event) => {
      if (pointerLike && !outlineTouches(event.target)) return;
      kickOutlineSync();
    }, { capture: true, passive: true });
  }
  window.addEventListener('resize', scheduleOutlineSync, { passive: true });
  window.addEventListener('resize', reflowFree, { passive: true });
  window.addEventListener('resize', () => scheduleClearBlockingLayers(400), { passive: true });
  waveTheme = new WaveTheme();
  waveTheme.updateRoute();
  applyAll();
  applyCuts();
  scheduleLegacyCutMigration(1200);
  scheduleScan(true, 240);
  for (const delay of [500, 1500, 3500]) scheduleClearBlockingLayersAt(delay);

  let onRouteChange = () => {};
  const bodyObserver = new TimedObserver('Наблюдатель DOM', (records) => {
    const addedRoots = new Set();
    const mediaRepair = new Set();
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.hasAttribute('data-ymskin-media-layer')) {
          // React replaced the element's children (e.g. text update): put the media layer back right away.
          if (record.target.isConnected && record.target.dataset?.ymskinHasImage === 'true') mediaRepair.add(record.target);
          continue;
        }
        // The map contains only elements with saved per-element overrides.
        // Forget detached subtrees so route changes do not retain old React nodes.
        for (const element of appliedOverrides.keys()) {
          if (element.isConnected) continue; // moved/re-inserted by React, not removed
          if (element === node || node.contains(element)) {
            exitFree(element);
            removeOutlineLayer(element);
            appliedOverrides.delete(element);
          }
        }
      }
      for (const node of record.addedNodes) {
        if (node.nodeType === 1 && !node.closest?.('#ymskin-ui') && !node.hasAttribute?.('data-ymskin-outline-layer') && !node.hasAttribute?.('data-ymskin-placeholder') && !node.hasAttribute?.('data-ymskin-media-layer') && !node.hasAttribute?.('data-ymskin-visualizer')) addedRoots.add(node);
      }
    }
    for (const host of mediaRepair) {
      if (mediaLayerOf(host)) continue;
      const override = (host === selectedElement && selectedPreviewOverride) || overrideBySelector(appliedOverrides.get(host));
      if (override?.imageSrc) ensureMediaLayer(host, String(override.imageSrc).replace(/["\\]/g, ''));
    }
    if (bgEl && !bgEl.isConnected) { wallpaperHost = null; delete bgEl.dataset.ymskinInHost; document.documentElement.append(bgEl); scheduleClearBlockingLayers(60); }
    // React often reports several nested additions in the same mutation batch.
    // Scan only the outermost roots to avoid querying the same descendants repeatedly.
    for (const node of addedRoots) {
      let ancestor = node.parentElement;
      let covered = false;
      while (ancestor && ancestor !== document.body) {
        if (addedRoots.has(ancestor)) { covered = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (!covered) { applyCutsInSubtree(node); applyOverridesInSubtree(node); enqueueSubtree(node); }
    }
    if (addedRoots.size) { scheduleOutlineSync(); scheduleClearBlockingLayers(450); }
    // history.pushState patched in the isolated preload world is not what the page calls,
    // so also detect SPA navigation here.
    if (location.href !== lastRoute) onRouteChange();
    if (addedRoots.size && S.cutElements?.some((rule) => !rule.target && routeMatchesCut(rule))) scheduleLegacyCutMigration(900);
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });

  // Observe only the node whose attributes changed. The old global observer performed a
  // full document scan after unrelated React class changes, causing the skin's UI lag.
  const attributeObserver = new TimedObserver('Наблюдатель атрибутов', (records) => {
    // React overwrites className/style wholesale, which erases our classes and inline variables.
    // The old code skipped those records (the "clean" class list was unchanged) and the element
    // visibly snapped back until the next idle scan. Repair synchronously, before paint.
    const repairOverrides = new Set();
    const repairGlass = new Set();
    for (const record of records) {
      const target = record.target;
      if (!target || target.nodeType !== 1 || target.closest('#ymskin-ui') || target.hasAttribute('data-ymskin-outline-layer')) continue;
      if (target.id === 'ymskin-bg' || target === hostEl) continue;
      if (waveCleared.has(target)) applyWaveClear(target, waveCleared.get(target).type);
      if (appliedOverrides.has(target)) {
        if (!target.classList.contains('ymskin-element-override') || target.style.getPropertyValue('--ymskin-element-alpha') === '') repairOverrides.add(target);
      } else if (record.attributeName === 'class') {
        const known = processed.get(target);
        if (known && known.classes.length && !known.classes.every((name) => target.classList.contains(name))) repairGlass.add(target);
      }
      // React rewrote className and dropped our hiding class: put it back synchronously (before paint),
      // otherwise a cut element is visible until the next scan.
      if (record.attributeName === 'class' && S.cutElements?.length && /(^|\s)ymskin-cut(\s|$)/.test(record.oldValue || '') && !target.classList.contains('ymskin-cut')) {
        target.classList.add('ymskin-cut');
        enqueueCutReapply(target);
      }
      if (record.attributeName === 'class' && cleanClassValue(record.oldValue) === cleanClassName(target)) continue;
      if (record.attributeName === 'style' && cleanInlineStyleValue(record.oldValue) === cleanInlineStyle(target)) continue;
      overrideMatchCache.delete(target);
      if (record.attributeName !== 'style') enqueueCutReapply(target);
      pendingElements.add(target);
    }
    for (const element of repairOverrides) {
      overrideMatchCache.delete(element);
      applyOverridesToElement(element, true);
      const entry = freeEntries.get(element);
      if (entry) entry.last = '';
    }
    let budget = 60;
    for (const element of repairGlass) {
      if (budget-- <= 0) break;
      pendingElements.delete(element);
      processElement(element, false);
    }
    if (freeEntries.size) syncFree();
    scheduleOutlineSync();
    scheduleIdleScan();
  });
  attributeObserverRef = attributeObserver;
  attributeObserver.observe(document.body, {
    attributes: true, subtree: true, attributeOldValue: true,
    attributeFilter: ['class', 'style', 'aria-label', 'role', 'data-testid']
  });

  let lastRootRepair = 0;
  new TimedObserver('Проверка корня', () => {
    const missing = [styleEl, customEl, animStyleEl, fontStyleEl, bgEl, hostEl].filter((node) => !node.isConnected);
    if (missing.length && Date.now() - lastRootRepair > 500) {
      lastRootRepair = Date.now();
      root.append(...missing);
      applyAll();
      scheduleScan(true, 160);
    }
  }).observe(root, { childList: true });

  onRouteChange = () => {
    if (location.href === lastRoute) return;
    lastRoute = location.href;
    scheduleOutlineSync();
    processed = new WeakMap();
    waveTheme?.updateRoute();
    applyCuts();
    setTimeout(applyCuts, 420);
    scheduleLegacyCutMigration(700);
    scheduleScan(true, 220);
    for (const delay of [350, 1200, 3000]) scheduleClearBlockingLayersAt(delay);
  };
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    if (!original.__ymskinPatched) {
      const wrapped = function (...args) {
        const result = original.apply(this, args);
        queueMicrotask(onRouteChange);
        return result;
      };
      wrapped.__ymskinPatched = true;
      history[method] = wrapped;
    }
  }
  window.addEventListener('popstate', onRouteChange);
  window.addEventListener('hashchange', onRouteChange);
  window.addEventListener('resize', () => scheduleScan(true, 300));
  window.addEventListener('pageshow', () => scheduleScan(true, 300));
  document.addEventListener('click', handlePickClick, true);

  document.addEventListener('visibilitychange', () => {
    syncVideoPlayback();
  });
}

if (/^music\.yandex\.[a-z]{2,3}$/.test(location.hostname)) {
  window.addEventListener('DOMContentLoaded', () => init().catch((error) => console.error('[YM Skin]', error)));
}
