'use strict';

const { app, BrowserWindow, ipcMain, dialog, protocol, session, Menu, Tray, Notification, nativeImage, powerMonitor, shell } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');

// Keep the v2 profile/session folder when upgrading. Without an explicit path,
// Electron would derive a new userData folder from productName and the user could
// appear logged out after the 2.0 -> 3.0 update.
const appDataPath = app.getPath('appData');
const legacyUserDataPath = path.join(appDataPath, 'YM Skin 2.0');
const stableUserDataPath = path.join(appDataPath, 'ym-skin');
const userDataPath = fs.existsSync(legacyUserDataPath) ? legacyUserDataPath : stableUserDataPath;
app.setPath('userData', userDataPath);
app.setPath('sessionData', userDataPath);

const START_URL = 'https://music.yandex.ru/';
const PARTITION = 'persist:ym';
const HOST_RE = /^music\.yandex\.[a-z]{2,3}$/;
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.ogv']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.apng', '.gif', '.webp', '.avif', '.bmp']);
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.apng': 'image/apng',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp'
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'ymskin', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true } }
]);

if (typeof app.userAgentFallback === 'string') {
  app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|ym-skin)\/\S+/g, '');
}

const DEFAULTS = {
  wallpaper: { type: 'none', src: '', fit: 'cover', opacity: 1, blur: 0, speed: 1 },
  dim: 0.22,
  glass: true,
  playerGlass: true,
  sidebarGlass: false,
  panelAlpha: 0.42,
  blur: 20,
  saturation: 1.35,
  radius: 18,
  tint: '#11131b',
  accent: '#b38cff',
  surfaces: {
    card: { alpha: 0.38, blur: 16, radius: 18 },
    player: { alpha: 0.48, blur: 20, radius: 22 },
    sidebar: { alpha: 0.38, blur: 18, radius: 18 },
    main: { alpha: 0.24, blur: 12, radius: 22 }
  },
  elementOverrides: [],
  cutElements: [],
  animations: true,
  animationSettings: { buttons: true, cards: true, duration: 200, hoverScale: 1.05, hover: 'grow' },
  pauseWhenHidden: true,
  devMode: false,
  tray: { enabled: true, closeToTray: true },
  eco: { enabled: true, onBlur: true, blurDelay: 20, onGame: true, onBattery: false, level: 'strong', games: '' },
  visualizer: { enabled: false, style: 'bars', color: 'accent', color1: '#b38cff', color2: '#4cc9f0', source: 'real', sensitivity: 1, opacity: 0.7, height: 0.8, density: 1, thickness: 0.7, rounding: 0.6, smoothing: 0.35, glow: 0.35, beat: 0.6, peaks: true, symmetric: false, fps: 60 },
  font: { family: 'system', custom: '' },
  customCss: '',
  profiles: []
};

let settingsFile;
let wallDir;
let mainWindow = null;
let isQuitting = false;
const store = { settings: { ...DEFAULTS }, window: { width: 1280, height: 820 } };

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function validColor(value, fallback) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function sanitizeWallpaper(value) {
  const w = value && typeof value === 'object' ? value : {};
  let src = typeof w.src === 'string' ? w.src.slice(0, 4096) : '';
  if (!/^(ymskin|https?):\/\//i.test(src)) src = '';
  return {
    type: src ? (w.type === 'video' ? 'video' : 'image') : 'none',
    src,
    fit: ['cover', 'contain', 'fill'].includes(w.fit) ? w.fit : 'cover',
    opacity: clamp(w.opacity, 0.1, 1, 1),
    blur: clamp(w.blur, 0, 20, 0),
    speed: clamp(w.speed, 0.5, 1.5, 1)
  };
}

function sanitizeSurfaces(value, legacy = {}) {
  const input = value && typeof value === 'object' ? value : {};
  const base = DEFAULTS.surfaces;
  const result = {};
  for (const key of Object.keys(base)) {
    const item = input[key] && typeof input[key] === 'object' ? input[key] : {};
    result[key] = {
      alpha: clamp(item.alpha, 0.05, 1, clamp(legacy.panelAlpha, 0.05, 1, base[key].alpha)),
      blur: clamp(item.blur, 0, 48, clamp(legacy.blur, 0, 48, base[key].blur)),
      radius: clamp(item.radius, 0, 36, clamp(legacy.radius, 0, 36, base[key].radius))
    };
  }
  return result;
}

// Selectors are only passed to querySelectorAll()/matches() in the page, never
// concatenated into CSS text, so the child combinator ">" (which the element
// picker generates: "#root > div:nth-of-type(2)") must be allowed. A selector that
// is too long is dropped instead of truncated: a truncated selector is invalid
// or matches something else.
function cleanSelector(value) {
  if (typeof value !== 'string') return '';
  const selector = value.trim();
  if (!selector || selector.length > 1500 || /[\u0000-\u001f{}]/.test(selector)) return '';
  return selector;
}

function sanitizeOverrides(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 80).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const selector = cleanSelector(item.selector);
    if (!selector) return null;
    const imageSrc = typeof item.imageSrc === 'string' && /^ymskin:\/\/wallpaper\/[a-z0-9_.-]+$/i.test(item.imageSrc)
      ? item.imageSrc.slice(0, 260) : '';
    const outlineStyle = ['solid', 'dashed', 'dotted', 'double'].includes(item.outlineStyle) ? item.outlineStyle : 'solid';
    return {
      selector,
      label: typeof item.label === 'string' ? item.label.slice(0, 100) : 'Элемент',
      alpha: clamp(item.alpha, 0.05, 1, 0.42),
      blur: clamp(item.blur, 0, 48, 18),
      radius: clamp(item.radius, 0, 36, 18),
      tint: validColor(item.tint, '#171321'),
      contentColor: validColor(item.contentColor, ''),
      outlineWidth: clamp(item.outlineWidth, 0, 12, 0),
      outlineColor: validColor(item.outlineColor, '#ffffff'),
      outlineOpacity: clamp(item.outlineOpacity, 0.05, 1, 1),
      moveX: clamp(item.moveX, -5000, 5000, 0),
      moveY: clamp(item.moveY, -5000, 5000, 0),
      rotate: clamp(item.rotate, -360, 360, 0),
      scale: clamp(item.scale, 0.1, 4, 1),
      elOpacity: clamp(item.elOpacity, 0.05, 1, 1),
      flip: ['h', 'v', 'hv'].includes(item.flip) ? item.flip : 'none',
      raise: item.raise === true,
      glass: item.glass !== false,
      free: item.free !== false,
      outlineStyle,
      outlineOffset: clamp(item.outlineOffset, 0, 24, 0),
      imageSrc,
      imageFit: item.imageFit === 'contain' ? 'contain' : 'cover',
      imageOpacity: clamp(item.imageOpacity, 0.1, 1, 1),
      imageX: clamp(item.imageX, -300, 300, 0),
      imageY: clamp(item.imageY, -300, 300, 0),
      imageZoom: clamp(item.imageZoom, 0.1, 8, 1),
      imageRotate: clamp(item.imageRotate, -360, 360, 0)
    };
  }).filter(Boolean);
}

function sanitizeCutTarget(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.path)) return null;
  const path = value.path.slice(0, 6).map((node) => {
    if (!node || typeof node !== 'object') return null;
    const tag = typeof node.tag === 'string' && /^[a-z][a-z0-9-]{0,30}$/i.test(node.tag) ? node.tag.toLowerCase() : '';
    if (!tag) return null;
    const classes = Array.isArray(node.classes)
      ? [...new Set(node.classes.filter((name) => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,90}$/.test(name) && !name.startsWith('ymskin-')))].slice(0, 5)
      : [];
    return {
      tag,
      id: typeof node.id === 'string' ? node.id.slice(0, 160) : '',
      testId: typeof node.testId === 'string' ? node.testId.slice(0, 160) : '',
      ariaLabel: typeof node.ariaLabel === 'string' ? node.ariaLabel.slice(0, 160) : '',
      role: typeof node.role === 'string' ? node.role.slice(0, 80) : '',
      classes,
      sameTagIndex: clamp(node.sameTagIndex, 0, 10000, 0),
      // Added in the maintenance build. Legacy rules keep null and continue
      // using their original sameTagIndex fallback.
      classIndex: Number.isInteger(node.classIndex) ? clamp(node.classIndex, 0, 10000, 0) : null
    };
  }).filter(Boolean);
  return path.length ? { path } : null;
}

function sanitizeCutElements(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const selector = cleanSelector(item.selector);
    const route = typeof item.route === 'string' && item.route.startsWith('/') && !item.route.startsWith('//')
      ? item.route.slice(0, 500) : '/';
    if (!selector) return null;
    return {
      selector,
      label: typeof item.label === 'string' ? item.label.slice(0, 100) : 'Скрытый элемент',
      route,
      allRoutes: item.allRoutes === true,
      target: sanitizeCutTarget(item.target)
    };
  }).filter(Boolean);
}

// Only the hover zoom is left. Fields of older versions (preset, route, dialogs...) are dropped on the next save.
function sanitizeAnimationSettings(value) {
  const input = value && typeof value === 'object' ? value : {};
  const clampNumber = (raw, min, max, fallback) => {
    const number = Number(raw);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
  };
  return {
    buttons: input.buttons !== false,
    cards: input.cards !== false,
    duration: clampNumber(input.duration, 60, 600, 200),
    hoverScale: clampNumber(input.hoverScale, 1, 1.2, 1.05),
    hover: ['grow', 'lift', 'glow'].includes(input.hover) ? input.hover : 'grow'
  };
}

const FONT_IDS = ['system', 'inter', 'roboto', 'opensans', 'montserrat', 'fira', 'sourcesans', 'lora', 'mono', 'custom'];
function sanitizeFont(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    family: FONT_IDS.includes(input.family) ? input.family : 'system',
    custom: typeof input.custom === 'string' ? input.custom.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) : ''
  };
}

function sanitizeTray(value) {
  const input = value && typeof value === 'object' ? value : {};
  return { enabled: input.enabled !== false, closeToTray: input.closeToTray !== false };
}

function sanitizeEco(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    enabled: input.enabled !== false,
    onBlur: input.onBlur !== false,
    blurDelay: Math.round(clamp(input.blurDelay, 3, 600, 20)),
    onGame: input.onGame !== false,
    onBattery: input.onBattery === true,
    level: input.level === 'light' ? 'light' : 'strong',
    games: typeof input.games === 'string' ? input.games.replace(/[^\p{L}\p{N}_.,\- ]/gu, '').slice(0, 400) : ''
  };
}

const VIZ_STYLES = ['bars', 'mirror', 'wave', 'area', 'dots', 'led', 'pulse'];
const VIZ_COLORS = ['accent', 'rainbow', 'white', 'custom', 'gradient', 'reactive'];
function sanitizeHex(value, fallback) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toLowerCase() : fallback;
}

function sanitizeVisualizer(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    enabled: input.enabled === true,
    style: VIZ_STYLES.includes(input.style) ? input.style : 'bars',
    color: VIZ_COLORS.includes(input.color) ? input.color : 'accent',
    color1: sanitizeHex(input.color1, '#b38cff'),
    color2: sanitizeHex(input.color2, '#4cc9f0'),
    source: input.source === 'fake' ? 'fake' : 'real',
    sensitivity: clamp(input.sensitivity, 0.3, 3, 1),
    opacity: clamp(input.opacity, 0.1, 1, 0.7),
    height: clamp(input.height, 0.25, 1, 0.8),
    density: clamp(input.density, 0.4, 1.8, 1),
    thickness: clamp(input.thickness, 0.25, 0.95, 0.7),
    rounding: clamp(input.rounding, 0, 1, 0.6),
    smoothing: clamp(input.smoothing, 0, 1, 0.35),
    glow: clamp(input.glow, 0, 1, 0.35),
    beat: clamp(input.beat, 0, 1, 0.6),
    peaks: input.peaks !== false,
    symmetric: input.symmetric === true,
    fps: input.fps === 30 ? 30 : 60
  };
}

function sanitizeProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const name = typeof profile.name === 'string' ? profile.name.trim().slice(0, 32) : '';
  if (!name) return null;
  return {
    name,
    settings: {
      wallpaper: sanitizeWallpaper(profile.settings?.wallpaper),
      surfaces: sanitizeSurfaces(profile.settings?.surfaces, profile.settings || {}),
      elementOverrides: sanitizeOverrides(profile.settings?.elementOverrides),
      cutElements: sanitizeCutElements(profile.settings?.cutElements),
      dim: clamp(profile.settings?.dim, 0, 0.9, DEFAULTS.dim),
      glass: profile.settings?.glass !== false,
      playerGlass: profile.settings?.playerGlass !== false,
      sidebarGlass: profile.settings?.sidebarGlass === true,
      panelAlpha: clamp(profile.settings?.panelAlpha, 0.05, 1, DEFAULTS.panelAlpha),
      blur: clamp(profile.settings?.blur, 0, 48, DEFAULTS.blur),
      saturation: clamp(profile.settings?.saturation, 0.5, 2.5, DEFAULTS.saturation),
      radius: clamp(profile.settings?.radius, 0, 36, DEFAULTS.radius),
      tint: validColor(profile.settings?.tint, DEFAULTS.tint),
      accent: validColor(profile.settings?.accent, DEFAULTS.accent),
      animations: profile.settings?.animations !== false,
      animationSettings: sanitizeAnimationSettings(profile.settings?.animationSettings),
      pauseWhenHidden: profile.settings?.pauseWhenHidden !== false,
      font: sanitizeFont(profile.settings?.font),
      customCss: typeof profile.settings?.customCss === 'string' ? profile.settings.customCss.slice(0, 50000) : ''
    }
  };
}

function sanitize(input) {
  const data = input && typeof input === 'object' ? input : {};
  const profiles = Array.isArray(data.profiles)
    ? data.profiles.slice(0, 12).map(sanitizeProfile).filter(Boolean)
    : [];
  return {
    wallpaper: sanitizeWallpaper(data.wallpaper),
    surfaces: sanitizeSurfaces(data.surfaces, data),
    elementOverrides: sanitizeOverrides(data.elementOverrides),
    cutElements: sanitizeCutElements(data.cutElements),
    dim: clamp(data.dim, 0, 0.9, DEFAULTS.dim),
    glass: data.glass !== false,
    playerGlass: data.playerGlass !== false,
    sidebarGlass: data.sidebarGlass === true,
    panelAlpha: clamp(data.panelAlpha, 0.05, 1, DEFAULTS.panelAlpha),
    blur: clamp(data.blur, 0, 48, DEFAULTS.blur),
    saturation: clamp(data.saturation, 0.5, 2.5, DEFAULTS.saturation),
    radius: clamp(data.radius, 0, 36, DEFAULTS.radius),
    tint: validColor(data.tint, DEFAULTS.tint),
    accent: validColor(data.accent, DEFAULTS.accent),
    animations: data.animations !== false,
    animationSettings: sanitizeAnimationSettings(data.animationSettings),
    pauseWhenHidden: data.pauseWhenHidden !== false,
    devMode: data.devMode === true,
    tray: sanitizeTray(data.tray),
    eco: sanitizeEco(data.eco),
    visualizer: sanitizeVisualizer(data.visualizer),
    font: sanitizeFont(data.font),
    customCss: typeof data.customCss === 'string' ? data.customCss.slice(0, 50000) : '',
    profiles
  };
}

function readSettingsFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error('settings file is not an object');
  return raw;
}

function loadStore() {
  let raw = null;
  for (const file of [settingsFile, `${settingsFile}.bak`]) {
    try { raw = readSettingsFile(file); break; }
    catch (error) {
      // ENOENT on the very first launch is normal; anything else is worth knowing.
      if (error.code !== 'ENOENT') console.warn(`[YM Skin] Не удалось прочитать ${file}:`, error.message);
    }
  }
  if (!raw) return; // Первый запуск: используем настройки по умолчанию.
  store.settings = sanitize(raw);
  if (raw.window) {
    store.window.width = clamp(raw.window.width, 980, 10000, 1280);
    store.window.height = clamp(raw.window.height, 640, 10000, 820);
  }
}

function saveStore() {
  // Settings are small and saves are already debounced in the renderer.
  // A synchronous temp-file + rename keeps writes ordered and prevents an
  // older async write from replacing a newer cutElements snapshot at shutdown.
  const temporaryFile = `${settingsFile}.tmp`;
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const contents = JSON.stringify({ ...store.settings, window: store.window }, null, 2);
    fs.writeFileSync(temporaryFile, contents, { encoding: 'utf8', mode: 0o600 });
    // Keep the previous good file as a backup in case the new one is ever damaged.
    try { fs.copyFileSync(settingsFile, `${settingsFile}.bak`); } catch { /* first save */ }
    fs.renameSync(temporaryFile, settingsFile);
    return true;
  } catch (error) {
    try { fs.unlinkSync(temporaryFile); } catch { /* temporary file may not exist */ }
    console.error('[YM Skin] Не удалось атомарно сохранить настройки:', error);
    return false;
  }
}

function replaceSettingsAndSave(data) {
  const previous = store.settings;
  store.settings = sanitize(data);
  for (const key of ['elementOverrides', 'cutElements']) {
    const sent = Array.isArray(data?.[key]) ? Math.min(data[key].length, key === 'cutElements' ? 100 : 80) : 0;
    if (store.settings[key].length < sent) {
      console.warn(`[YM Skin] ${key}: отброшено при сохранении ${sent - store.settings[key].length} из ${sent} (некорректные данные)`);
    }
  }
  if (saveStore()) { onSettingsApplied(); return true; }
  // Keep the in-memory state aligned with the last confirmed disk snapshot.
  store.settings = previous;
  return false;
}

function serveWallpaper(request) {
  let name;
  let dir = wallDir;
  try {
    const url = new URL(request.url);
    name = path.basename(decodeURIComponent(url.pathname));
    if (url.hostname === 'font') dir = path.join(__dirname, 'assets', 'fonts'); // bundled fonts, read-only
  } catch { return new Response('bad request', { status: 400 }); }
  const file = path.join(dir, name);
  let stat;
  try { stat = fs.statSync(file); } catch { return new Response('not found', { status: 404 }); }
  if (!stat.isFile() || stat.size === 0) return new Response('not found', { status: 404 });

  const size = stat.size;
  const headers = {
    'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*'
  };
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (range) {
    if (range[1] !== '') {
      start = parseInt(range[1], 10);
      if (range[2] !== '') end = Math.min(parseInt(range[2], 10), size - 1);
    } else if (range[2] !== '') {
      start = Math.max(0, size - parseInt(range[2], 10));
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status, headers });
}

function trusted(event) {
  try { return HOST_RE.test(new URL(event.senderFrame.url).hostname); }
  catch { return false; }
}

// Developer mode: resource usage of every Electron process (CPU %, memory). Cheap, called once per second only while the HUD is on.
ipcMain.handle('dev:metrics', (event) => {
  if (!trusted(event)) return null;
  const own = event.sender.getOSProcessId?.();
  let cpu = 0, mem = 0, renderer = null, gpu = 0, other = 0;
  for (const proc of app.getAppMetrics()) {
    const kb = proc.memory?.workingSetSize || 0;
    const load = proc.cpu?.percentCPUUsage || 0;
    cpu += load; mem += kb;
    if (proc.pid === own) renderer = { cpu: load, mem: kb };
    else if (proc.type === 'GPU') gpu += kb;
    else other += kb;
  }
  return { cpu, mem, renderer, gpuMem: gpu, otherMem: other, cores: require('os').cpus().length };
});
ipcMain.handle('settings:get', (event) => trusted(event) ? store.settings : null);
ipcMain.handle('settings:save', (event, data) => {
  if (!trusted(event)) return false;
  return replaceSettingsAndSave(data);
});
ipcMain.on('settings:set', (event, data) => {
  if (!trusted(event)) return;
  replaceSettingsAndSave(data);
});
ipcMain.on('settings:set-sync', (event, data) => {
  if (!trusted(event)) { event.returnValue = false; return; }
  event.returnValue = replaceSettingsAndSave(data);
});
ipcMain.handle('settings:reset', (event) => {
  if (!trusted(event)) return null;
  return replaceSettingsAndSave(DEFAULTS) ? store.settings : null;
});

ipcMain.handle('theme:export', async (event, data) => {
  if (!trusted(event)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(win, {
    title: 'Экспорт темы YM Skin',
    defaultPath: 'ym-skin-theme.json',
    filters: [{ name: 'Тема YM Skin', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  const settings = { ...sanitize(data || store.settings), profiles: [] };
  // A local ymskin:// wallpaper points to this computer's private wallpaper folder,
  // so do not export a broken local path as if it were portable.
  if (settings.wallpaper?.src?.startsWith('ymskin://')) settings.wallpaper = { ...settings.wallpaper, src: '', type: 'none' };
  // Element images are stored in the local wallpaper directory; theme JSON is portable,
  // so clear these machine-local URLs instead of exporting broken references.
  settings.elementOverrides = (settings.elementOverrides || []).map((item) => ({ ...item, imageSrc: '' }));
  await fs.promises.writeFile(result.filePath, JSON.stringify({
    format: 'ym-skin-theme', version: 1, exportedAt: new Date().toISOString(), settings
  }, null, 2), 'utf8');
  return { ok: true, filePath: result.filePath };
});

ipcMain.handle('theme:import', async (event) => {
  if (!trusted(event)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Импорт темы YM Skin',
    properties: ['openFile'],
    filters: [{ name: 'Тема YM Skin', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  try {
    const fileStat = await fs.promises.stat(result.filePaths[0]);
    if (fileStat.size > 1024 * 1024) throw new Error('Файл темы больше 1 МБ');
    const raw = JSON.parse(await fs.promises.readFile(result.filePaths[0], 'utf8'));
    const settings = raw && raw.format === 'ym-skin-theme' ? raw.settings : raw;
    if (!settings || typeof settings !== 'object') throw new Error('Некорректный файл темы');
    const previous = store.settings;
    store.settings = sanitize({ ...settings, profiles: store.settings.profiles });
    if (!saveStore()) {
      store.settings = previous;
      return { ok: false, error: 'Не удалось записать настройки темы на диск' };
    }
    return { ok: true, settings: store.settings };
  } catch (error) {
    console.warn('[YM Skin] Ошибка импорта темы:', error);
    return { ok: false, error: error.message || 'Не удалось прочитать тему' };
  }
});

ipcMain.handle('element-image:pick', async (event) => {
  if (!trusted(event)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Выбери изображение или видео для элемента',
    properties: ['openFile'],
    filters: [
      { name: 'Изображения и видео', extensions: [...IMAGE_EXT, ...VIDEO_EXT].map((ext) => ext.slice(1)) },
      { name: 'Изображения', extensions: [...IMAGE_EXT].map((ext) => ext.slice(1)) },
      { name: 'Видео', extensions: [...VIDEO_EXT].map((ext) => ext.slice(1)) }
    ]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const source = result.filePaths[0];
  const ext = path.extname(source).toLowerCase();
  const isVideo = VIDEO_EXT.has(ext);
  if (!IMAGE_EXT.has(ext) && !isVideo) return null;
  const stat = await fs.promises.stat(source);
  const limit = isVideo ? 150 : 20;
  if (stat.size > limit * 1024 * 1024) return { error: `Файл больше ${limit} МБ. Выбери файл поменьше.` };
  await fs.promises.mkdir(wallDir, { recursive: true });
  const name = `element-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  await fs.promises.copyFile(source, path.join(wallDir, name));
  return { src: `ymskin://wallpaper/${name}`, type: isVideo ? 'video' : 'image' };
});

ipcMain.handle('wallpaper:pick', async (event) => {
  if (!trusted(event)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Выбери обои для YM Skin',
    properties: ['openFile'],
    filters: [{ name: 'Изображения, GIF и видео', extensions: [...IMAGE_EXT, ...VIDEO_EXT].map((ext) => ext.slice(1)) }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const source = result.filePaths[0];
  const ext = path.extname(source).toLowerCase();
  if (!MIME[ext]) return null;
  await fs.promises.mkdir(wallDir, { recursive: true });
  const name = `wallpaper-${Date.now()}${ext}`;
  await fs.promises.copyFile(source, path.join(wallDir, name));
  return { src: `ymskin://wallpaper/${name}`, type: VIDEO_EXT.has(ext) ? 'video' : 'image' };
});

// ---- Tray -------------------------------------------------------------------------------
// Works with Windows' notification area and with Linux Mint (Cinnamon / MATE / XFCE via StatusNotifier or XEmbed).
// If the tray cannot be created (e.g. GNOME without the AppIndicator extension) the window is never hidden
// on close, otherwise the user could not get it back.
let tray = null;
let trayShownNotice = false;

function trayIconImage() {
  const file = process.platform === 'win32' ? '32x32.png' : '24x24.png';
  const image = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icons', file));
  return image.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, 'assets', 'icons', '48x48.png')) : image;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { if (app.isReady()) createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
  else showMainWindow();
  updateEco();
  updateTrayMenu();
}

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: visible ? 'Скрыть окно' : 'Показать окно', click: toggleMainWindow },
    { type: 'separator' },
    { label: 'Режим экономии сейчас', type: 'checkbox', checked: ecoManual, click: () => { ecoManual = !ecoManual; updateEco(); } },
    {
      label: 'Закрытие сворачивает в трей', type: 'checkbox', checked: store.settings.tray.closeToTray,
      click: () => {
        store.settings.tray.closeToTray = !store.settings.tray.closeToTray;
        saveStore();
        broadcast('settings:patch', { tray: store.settings.tray });
        updateTrayMenu();
      }
    },
    { type: 'separator' },
    { label: 'Выход', click: () => { isQuitting = true; app.quit(); } }
  ]));
}

function ensureTray() {
  const wanted = store.settings.tray.enabled;
  if (!wanted && tray) { try { tray.destroy(); } catch { /* already gone */ } tray = null; return; }
  if (!wanted || tray) { updateTrayMenu(); return; }
  try {
    tray = new Tray(trayIconImage());
    tray.setToolTip('YM Skin — Яндекс Музыка');
    tray.on('click', toggleMainWindow);
    tray.on('double-click', showMainWindow);
    updateTrayMenu();
  } catch (error) {
    console.warn('[YM Skin] Не удалось создать значок в трее:', error.message);
    tray = null;
  }
}

function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.hide();
  updateEco();
  updateTrayMenu();
  if (!trayShownNotice && Notification.isSupported()) {
    trayShownNotice = true;
    try { new Notification({ title: 'YM Skin', body: 'Приложение продолжает работать в трее. Музыка играет, значок — в области уведомлений.' }).show(); } catch { /* notifications may be unavailable */ }
  }
}

// ---- Auto economy -------------------------------------------------------------------------
// The main process decides *when* to save resources (window in the background, a game is running, battery,
// window hidden in the tray); the page decides *how* (pause video wallpaper, drop backdrop blur, stop the
// visualizer). The page receives the state over IPC.
let ecoManual = false;
let ecoBackground = false;
let ecoOnBattery = false;
let ecoGame = '';
let ecoBlurTimer = null;
let ecoGameTimer = null;
let ecoState = { active: false, reasons: [], level: 'strong', game: '' };

const BUILTIN_GAMES = new Set([
  // Windows / cross-platform
  'cs2', 'csgo', 'dota2', 'valorant', 'valorant-win64-shipping', 'fortniteclient-win64-shipping', 'gta5', 'gtav', 'rdr2',
  'robloxplayerbeta', 'eldenring', 'witcher3', 'cyberpunk2077', 'overwatch', 'r5apex', 'leagueoflegends', 'league of legends',
  'rocketleague', 'tslgame', 'destiny2', 'warframe.x64', 'rustclient', 'escapefromtarkov', 'genshinimpact', 'yuanshen',
  'starrail', 'hl2', 'left4dead2', 'bf2042', 'bg3', 'bg3_dx11', 'terraria', 'stardewvalley', 'factorio', 'wow', 'wowclassic',
  'diablo iv', 'pathofexile', 'pathofexile_x64', 'hearthstone', 'minecraftlauncher', 'apexlegends', 'smite', 'payday3',
  'helldivers2', 'baldursgate3', 'eurotrucks2', 'ets2', 'ats', 'fifa23', 'eafc24', 'eafc25', 'nba2k24', 'forzahorizon5',
  // Linux (Steam/Proton/Lutris)
  'hl2_linux', 'gamescope', 'wine64-preloade', 'wine-preloader'
]);

function ecoConfig() { return store.settings.eco; }

function listProcesses(callback) {
  const done = (error, stdout) => {
    if (error || !stdout) return callback([]);
    const names = process.platform === 'win32'
      ? stdout.split('\n').map((line) => (line.split('","')[0] || '').replace(/^"/, '').toLowerCase().replace(/\.exe$/, ''))
      : stdout.split('\n').map((line) => line.trim().toLowerCase());
    callback(names.filter(Boolean));
  };
  const options = { windowsHide: true, timeout: 8000, maxBuffer: 6 * 1024 * 1024 };
  if (process.platform === 'win32') execFile('tasklist', ['/fo', 'csv', '/nh'], options, done);
  else execFile('ps', ['-A', '-o', 'comm='], options, done);
}

function pollGames() {
  const config = ecoConfig();
  if (!config.enabled || !config.onGame) { if (ecoGame) { ecoGame = ''; updateEco(); } return; }
  listProcesses((names) => {
    const custom = config.games.split(',').map((item) => item.trim().toLowerCase().replace(/\.exe$/, '')).filter(Boolean);
    const found = names.find((name) => BUILTIN_GAMES.has(name) || custom.some((item) => name === item || name === item.slice(0, 15)));
    const next = found || '';
    if (next !== ecoGame) { ecoGame = next; updateEco(); }
  });
}

function restartEcoWatchers() {
  clearInterval(ecoGameTimer);
  ecoGameTimer = null;
  const config = ecoConfig();
  if (config.enabled && config.onGame) {
    pollGames();
    ecoGameTimer = setInterval(pollGames, 15000);
  } else if (ecoGame) {
    ecoGame = '';
  }
  updateEco();
}

function windowIsHidden() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && (!mainWindow.isVisible() || mainWindow.isMinimized()));
}

function updateEco() {
  const config = ecoConfig();
  const reasons = [];
  if (ecoManual) reasons.push('manual');
  if (config.enabled) {
    if (windowIsHidden()) reasons.push('hidden');
    if (config.onBlur && ecoBackground) reasons.push('background');
    if (config.onGame && ecoGame) reasons.push('game');
    if (config.onBattery && ecoOnBattery) reasons.push('battery');
  }
  const next = { active: reasons.length > 0, reasons, level: config.level, game: ecoGame };
  if (JSON.stringify(next) === JSON.stringify(ecoState)) return;
  ecoState = next;
  broadcast('eco:state', ecoState);
  updateTrayMenu();
}

function onWindowFocusChange(focused) {
  clearTimeout(ecoBlurTimer);
  if (focused) {
    if (ecoBackground) { ecoBackground = false; updateEco(); }
    return;
  }
  ecoBlurTimer = setTimeout(() => { ecoBackground = true; updateEco(); }, ecoConfig().blurDelay * 1000);
}

function onSettingsApplied() {
  ensureTray();
  restartEcoWatchers();
}

ipcMain.handle('eco:get', (event) => (trusted(event) ? ecoState : null));
ipcMain.handle('eco:manual', (event, on) => {
  if (!trusted(event)) return null;
  ecoManual = Boolean(on);
  updateEco();
  return ecoState;
});

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  const win = new BrowserWindow({
    width: store.window.width,
    height: store.window.height,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#090a0f',
    title: 'YM Skin 4.9.2',
    icon: path.join(__dirname, 'assets', 'icons', '256x256.png'),
    autoHideMenuBar: true,
    // Yandex Music is remote and may load slowly. Show the native window immediately
    // instead of waiting forever for ready-to-show on a slow or temporarily offline network.
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  mainWindow = win;

  let loadAttempts = 0;
  let retryTimer = null;
  const showWindow = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
  };

  win.once('ready-to-show', showWindow);
  win.webContents.on('did-finish-load', () => {
    loadAttempts = 0;
    if (!win.isDestroyed()) win.setTitle('Яндекс Музыка — YM Skin 4.9.2');
    showWindow();
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || win.isDestroyed()) return;
    console.warn(`[YM Skin] Не удалось загрузить ${validatedURL}: ${errorDescription} (${errorCode})`);
    showWindow();
    if (loadAttempts >= 2 || isQuitting) return;
    loadAttempts += 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!win.isDestroyed() && !isQuitting) {
        win.loadURL(START_URL).catch((error) => console.warn('[YM Skin] Повторная загрузка не удалась:', error.message));
      }
    }, 1800 * loadAttempts);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (/(^|\.)(yandex\.[a-z]{2,3}|ya\.ru)$/.test(parsed.hostname)) return { action: 'allow' };
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') shell.openExternal(url);
    } catch { /* Некорректный адрес не открываем. */ }
    return { action: 'deny' };
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const key = (input.key || '').toLowerCase();
    if (key === 'f5' || (ctrl && key === 'r')) {
      win.webContents.reload();
      event.preventDefault();
    } else if (key === 'f12' || (ctrl && input.shift && key === 'i')) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    } else if (key === 'f11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });

  win.on('session-end', () => { isQuitting = true; }); // OS shutdown must not be blocked by close-to-tray
  win.on('blur', () => onWindowFocusChange(false));
  win.on('focus', () => onWindowFocusChange(true));
  for (const name of ['minimize', 'hide', 'restore', 'show']) win.on(name, () => { updateEco(); updateTrayMenu(); });

  win.on('close', (event) => {
    if (!isQuitting && tray && store.settings.tray.enabled && store.settings.tray.closeToTray) {
      event.preventDefault();
      if (!win.isFullScreen() && !win.isMaximized()) {
        const bounds = win.getBounds();
        store.window = { width: bounds.width, height: bounds.height };
      }
      saveStore();
      hideToTray();
      return;
    }
    if (!win.isFullScreen() && !win.isMaximized()) {
      const bounds = win.getBounds();
      store.window = { width: bounds.width, height: bounds.height };
    }
    saveStore();
  });

  win.on('closed', () => {
    clearTimeout(retryTimer);
    if (mainWindow === win) mainWindow = null;
  });

  win.loadURL(START_URL).catch((error) => {
    console.warn('[YM Skin] Первичная загрузка Яндекс Музыки завершилась ошибкой:', error.message);
    showWindow();
  });
  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (app.isReady()) createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    saveStore();
  });

  app.whenReady().then(() => {
    settingsFile = path.join(app.getPath('userData'), 'settings.json');
    wallDir = path.join(app.getPath('userData'), 'wallpapers');
    loadStore();
    Menu.setApplicationMenu(null);
    const mediaSession = session.fromPartition(PARTITION);
    mediaSession.protocol.handle('ymskin', serveWallpaper);
    // The visualizer needs CORS-clean audio: add the header only to media responses that lack it.
    mediaSession.webRequest.onHeadersReceived({ urls: ['*://*.yandex.net/*', '*://*.yandex.ru/*', '*://*.yandex.com/*', '*://*.yandex.by/*', '*://*.yandex.kz/*'] }, (details, callback) => {
      if (details.resourceType !== 'media') return callback({});
      const headers = details.responseHeaders || {};
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'access-control-allow-origin')) headers['Access-Control-Allow-Origin'] = ['*'];
      callback({ responseHeaders: headers });
    });
    try {
      ecoOnBattery = powerMonitor.isOnBatteryPower();
      powerMonitor.on('on-battery', () => { ecoOnBattery = true; updateEco(); });
      powerMonitor.on('on-ac', () => { ecoOnBattery = false; updateEco(); });
      powerMonitor.on('shutdown', () => { isQuitting = true; });
    } catch { /* no power information on this system */ }
    createWindow();
    onSettingsApplied();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }).catch((error) => {
    console.error('[YM Skin] Ошибка инициализации приложения:', error);
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
