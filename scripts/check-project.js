'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');
const os = require('os');

const root = path.resolve(__dirname, '..');
// Git on Windows may check files out with CRLF line endings; the checks below expect LF.
const readSource = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const preload = readSource('preload.js');
const main = readSource('main.js');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const { WaveTheme } = require(path.join(root, 'src/themes/wave-theme.js'));

const htmlMatch = preload.match(/const UI_HTML = `([\s\S]*?)`;\n/);
assert(htmlMatch, 'Не найден шаблон UI_HTML');
const html = htmlMatch[1].replace(/\$\{[^}]+\}/g, '');
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
assert.deepStrictEqual([...new Set(duplicates)], [], `Повторяющиеся ID: ${duplicates.join(', ')}`);

const references = new Set([
  ...[...preload.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]),
  ...[...preload.matchAll(/shadow\.getElementById\(['"]([^'"]+)['"]\)/g)].map((match) => match[1])
]);
const missing = [...references].filter((id) => !ids.includes(id));
assert.deepStrictEqual(missing, [], `В коде есть ссылки на отсутствующие элементы: ${missing.join(', ')}`);

for (const channel of ['theme:export', 'theme:import', 'wallpaper:pick', 'element-image:pick', 'settings:get', 'settings:save', 'settings:set', 'settings:set-sync']) {
  assert(main.includes(channel), `В main.js не найден IPC-канал ${channel}`);
}
assert.strictEqual(pkg.version, '4.9.2', 'Версия package.json должна быть 4.9.2');
assert.strictEqual(fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), pkg.version, 'VERSION и package.json расходятся');

const originalLocation = global.location;
global.location = { href: 'https://music.yandex.ru/wave', pathname: '/wave' };
assert.strictEqual(new WaveTheme().isWaveRoute(), true, 'Маршрут /wave не распознан');
global.location = { href: 'https://music.yandex.ru/users/me/wave', pathname: '/users/me/wave' };
assert.strictEqual(new WaveTheme().isWaveRoute(), true, 'Маршрут /users/me/wave не распознан');
global.location = { href: 'https://music.yandex.ru/home', pathname: '/home' };
assert.strictEqual(new WaveTheme().isWaveRoute(), false, 'Маршрут /home ошибочно распознан как /wave');
if (originalLocation === undefined) delete global.location; else global.location = originalLocation;

for (const id of [
  'element-outline-width', 'element-outline-color', 'element-outline-style', 'element-outline-offset',
  'element-content-color', 'element-image-pick', 'element-image-clear', 'element-image-fit',
  'element-image-opacity', 'cut-element', 'cut-page-content', 'cut-all-routes', 'cut-element-list'
]) assert(ids.includes(id), `Не найден UI ID новой функции: ${id}`);
for (const field of ['contentColor', 'outlineWidth', 'outlineColor', 'outlineStyle', 'outlineOffset', 'imageSrc', 'imageFit', 'imageOpacity']) {
  assert(main.includes(field), `Схема сохранения не содержит поле ${field}`);
}
assert(main.includes('sanitizeCutElements'), 'Не найден фильтр правил вырезания');
assert(main.includes('function sanitizeCutTarget(value)'), 'Не найден фильтр отпечатков вырезанных элементов');
assert(main.includes('function saveStore()'), 'Нет сохранения настроек');
assert(main.includes('fs.renameSync(temporaryFile, settingsFile)'), 'Сохранение настроек должно атомарно заменять settings.json');
assert(main.includes('event.returnValue = replaceSettingsAndSave(data)'), 'Синхронное сохранение должно подтверждать запись после успешного сохранения');
assert(main.includes('function replaceSettingsAndSave(data)'), 'Не найден откат настроек при ошибке записи');
assert(!main.includes('function saveStoreAtomic()'), 'Старая конкурирующая асинхронная запись должна быть удалена');
assert(preload.includes('function applyCuts()'), 'Не найдена система применения вырезанных блоков');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert(start >= 0, `Не найдена функция ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === '{') depth++;
    if (source[index] === '}') depth--;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Функция ${name} не закрыта`);
}
const sanitizerContext = {
  clamp(value, min, max, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
  },
  validColor(value, fallback) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
  }
};
vm.createContext(sanitizerContext);
vm.runInContext(`${extractFunction(main, 'cleanSelector')}\n${extractFunction(main, 'sanitizeOverrides')}\n${extractFunction(main, 'sanitizeCutTarget')}\n${extractFunction(main, 'sanitizeCutElements')}`, sanitizerContext);
const sanitizedOverride = sanitizerContext.sanitizeOverrides([{
  selector: 'button[data-testid="nav-item"]', contentColor: '#78aaff', outlineWidth: 99,
  outlineColor: '#ff00aa', outlineStyle: 'dotted', outlineOffset: 4,
  imageSrc: 'ymskin://wallpaper/element-123-a1b2.png', imageFit: 'contain', imageOpacity: 0.6
}])[0];
assert.strictEqual(sanitizedOverride.contentColor, '#78aaff', 'Цвет текста/иконок не сохраняется');
assert.strictEqual(sanitizedOverride.outlineWidth, 12, 'Толщина обводки не ограничивается безопасным диапазоном');
assert.strictEqual(sanitizedOverride.outlineStyle, 'dotted', 'Стиль обводки не сохраняется');
assert.strictEqual(sanitizedOverride.imageSrc, 'ymskin://wallpaper/element-123-a1b2.png', 'Локальная картинка элемента не сохраняется');
// Регрессия: «Редактор элементов» ничего не сохранял, т.к. селекторы с комбинатором ">"
// (их генерирует выбор элемента) отбрасывались при сохранении.
const childSelector = '#root > div:nth-of-type(2) > aside';
const keptOverrides = sanitizerContext.sanitizeOverrides([{ selector: childSelector }, { selector: 'x'.repeat(2000) }, { selector: 'a{b}' }]);
assert.strictEqual(keptOverrides.length, 1, 'Селектор с ">" должен сохраняться, мусорные — отбрасываться');
assert.strictEqual(keptOverrides[0].selector, childSelector, 'Селектор искажён при сохранении');
assert.strictEqual(sanitizerContext.sanitizeCutElements([{ selector: childSelector, route: '/' }]).length, 1, 'Вырезанный элемент с ">" не сохраняется');
const sanitizedCut = sanitizerContext.sanitizeCutElements([{ selector: 'main', label: 'Основная область', route: '/wave', allRoutes: false, target: { path: [{ tag: 'main', id: 'page-main', testId: '', ariaLabel: '', role: 'main', classes: ['main-root'], sameTagIndex: 0, classIndex: 0 }] } }])[0];
assert.strictEqual(sanitizedCut.route, '/wave', 'Маршрут скрытого элемента не сохраняется');
assert.strictEqual(sanitizedCut.allRoutes, false, 'Область действия вырезания не сохраняется');
assert.strictEqual(sanitizedCut.target.path[0].id, 'page-main', 'Устойчивый идентификатор вырезаемого элемента не сохраняется');
assert.strictEqual(sanitizedCut.target.path[0].classIndex, 0, 'Индекс среди элементов с одинаковым классом не сохраняется');

function fakeNode(tag, classes = [], attrs = {}) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    classList: new Set(classes),
    children: [],
    parentElement: null,
    getAttribute(name) { return attrs[name] || null; }
  };
}
function append(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}
const body = fakeNode('body');
const stableShell = append(body, fakeNode('div', ['music-player-shell']));
append(stableShell, fakeNode('button', ['skip-control'], { 'aria-label': 'Skip' }));
const selectedButton = append(stableShell, fakeNode('button', ['play-control'], { 'aria-label': 'Play' }));
const sameParentDuplicate = append(stableShell, fakeNode('button', ['play-control'], { 'aria-label': 'Play' }));
const secondShell = append(body, fakeNode('div', ['recommendations-shell']));
const similarButton = append(secondShell, fakeNode('button', ['play-control'], { 'aria-label': 'Play' }));
const wrappedShell = append(body, fakeNode('div', ['layout-wrap']));
const wrapper = append(wrappedShell, fakeNode('div', ['music-player-shell']));
const rerenderedButton = append(wrapper, fakeNode('button', ['play-control'], { 'aria-label': 'Play' }));
const targetContext = { document: { body, documentElement: fakeNode('html') } };
vm.createContext(targetContext);
vm.runInContext(`${extractFunction(preload, 'stableCutClasses')}\n${extractFunction(preload, 'describeCutNode')}\n${extractFunction(preload, 'captureCutTarget')}\n${extractFunction(preload, 'cutDescriptorMatches')}\n${extractFunction(preload, 'matchesCutTarget')}`, targetContext);
const capturedTarget = targetContext.captureCutTarget(selectedButton);
assert.strictEqual(capturedTarget.path[0].sameTagIndex, 1, 'Тест должен содержать разные индексы для тегов и классов');
assert.strictEqual(capturedTarget.path[0].classIndex, 0, 'Неправильно вычислен индекс среди одинаковых классов');
assert.strictEqual(targetContext.matchesCutTarget(selectedButton, capturedTarget), true, 'Вырезанный элемент не распознаётся после сохранения');
assert.strictEqual(targetContext.matchesCutTarget(similarButton, capturedTarget), false, 'Отпечаток ошибочно скрывает похожую кнопку из другого блока');
assert.strictEqual(targetContext.matchesCutTarget(sameParentDuplicate, capturedTarget), false, 'Отпечаток ошибочно скрывает соседнюю кнопку с таким же классом');
const unrelatedButton = append(stableShell, fakeNode('button', ['different-control'], { 'aria-label': 'Other' }));
assert.strictEqual(targetContext.matchesCutTarget(unrelatedButton, capturedTarget), false, 'Распознавание вырезанного элемента ошибочно совпадает только по тегу');
assert.strictEqual(targetContext.matchesCutTarget(rerenderedButton, capturedTarget), true, 'Отпечаток теряется после добавления React-обёртки');

const radiusContext = {};
vm.createContext(radiusContext);
vm.runInContext(extractFunction(preload, 'expandRadius'), radiusContext);
assert.strictEqual(radiusContext.expandRadius('12px 8px', 4), 'calc(12px + 4px) calc(8px + 4px)', 'Скругление обводки не расширяется вместе с отступом');
const testIdTarget = append(stableShell, fakeNode('button', ['play-control'], { 'data-testid': 'unique-control', role: 'button' }));
const capturedTestId = targetContext.captureCutTarget(testIdTarget);
const rerenderedTestId = append(stableShell, fakeNode('button', ['play-control'], { 'data-testid': 'unique-control', role: 'link' }));
assert.strictEqual(targetContext.matchesCutTarget(rerenderedTestId, capturedTestId), true, 'Изменение role не должно ломать вырезание элемента с постоянным data-testid');
assert(preload.includes('function captureCutTarget(element)'), 'Не найдено сохранение отпечатка вырезаемого элемента');
assert(preload.includes('function matchesCutTarget(element, target)'), 'Не найдено восстановление по отпечатку элемента');
assert(preload.includes('function matchesCutRule(element, rule)'), 'Нет единой проверки правил вырезания');
assert(preload.includes('function enqueueCutReapply(root)'), 'Нет повторного применения вырезания к React-поддереву');
assert(preload.includes('descriptor.classIndex'), 'Индекс класса не используется при восстановлении вырезания');
assert(preload.includes('function migrateLegacyCutRules()'), 'Нет миграции старых правил вырезания 4.1.1');
assert(preload.includes('id="cut-all-routes" checked'), 'Новые правила вырезания должны применяться на всех страницах по умолчанию');
assert(preload.includes('rule.allRoutes = true'), 'Старые вырезания не мигрируют на постоянную область действия');
assert(preload.includes('function updateOutlineLayer(element, override)'), 'Не найден слой внешней скруглённой обводки');
assert(preload.includes('position: fixed !important'), 'Слой обводки должен располагаться над страницей и не обрезаться контейнером');
assert(preload.includes('function removeOutlineLayer(element)'), 'Не найдено удаление слоя обводки');
assert(preload.includes('function expandRadius(radius, spread, factor = 1)'), 'Обводка не учитывает реальные скругления элемента');
assert(preload.includes('new ResizeObserver(scheduleOutlineSync)'), 'Позиция обводки не обновляется при изменении размеров элемента');
assert(preload.includes("if (record.attributeName !== 'style') enqueueCutReapply(target);"), 'Вырезание не повторно применяется после изменения атрибутов React-узла');
assert(preload.includes('selectedPreviewOverride'), 'Нет защиты предпросмотра обводки от перезаписи MutationObserver');
assert(preload.includes('function flushPendingSave()'), 'Не найдено финальное сохранение при закрытии');
assert(preload.includes('const overrideMatchCache = new WeakMap()'), 'Нет кеша проверки селекторов элементов');
assert(preload.includes('previewFrame = requestAnimationFrame'), 'Предпросмотр редактора не ограничен кадрами');
assert(preload.includes("ipcRenderer.invoke('settings:save', snapshot)"), 'Нет подтверждаемого сохранения настроек');
assert(preload.includes("ipcRenderer.sendSync('settings:set-sync', S)"), 'Нет финальной синхронизации при закрытии');
assert(preload.includes('function commitSelectedElementEditor()'), 'Нет автосохранения параметров выбранного элемента');
assert(preload.includes("addEventListener('change', commitSelectedElementEditor)"), 'Цвета и параметры редактора не сохраняются автоматически');
assert(preload.includes("require('./src/themes/wave-theme')"), 'Wave Theme не подключён');
assert(preload.includes('ymskin-wave-active body'), 'Не найдены правила прозрачности страницы Моей волны');
assert(!/performance.?mode/i.test(preload), 'В проекте не должен присутствовать Performance Mode');

// Регрессия: остатки обводки после возврата к 0.
// Положение/поворот/масштаб элемента и перетаскивание мышью.
for (const needle of ['function xformValues(override)', 'function setMoveMode(on, target', 'function clearOverrideStyles(element)', '.ymskin-element-xform {', "id=\"element-move-start\"", 'function kickOutlineSync(']) {
  assert(preload.includes(needle), `Нет возможности трансформации элемента: ${needle}`);
}
const transformed = sanitizerContext.sanitizeOverrides([{ selector: '#a', moveX: 99999, moveY: -12, rotate: 45, scale: 9, elOpacity: 0, flip: 'zzz', raise: true, glass: false }])[0];
assert.strictEqual(transformed.moveX, 5000, 'moveX не ограничивается');
assert.strictEqual(transformed.rotate, 45);
assert.strictEqual(transformed.scale, 4, 'scale не ограничивается');
assert.strictEqual(transformed.elOpacity, 0.05);
assert.strictEqual(transformed.flip, 'none');
assert.strictEqual(transformed.glass, false);
assert.strictEqual(sanitizerContext.sanitizeOverrides([{ selector: '#a' }])[0].glass, true, 'Старые правила должны сохранять стеклянный фон');
// Свободное перемещение: элемент выходит из-под overflow через верхний слой (Popover API).
for (const needle of ['function enterFree(element)', 'function exitFree(element)', 'function syncFree()', 'previousInline', 'id="element-free"', '[data-ymskin-free="true"]:popover-open']) {
  assert(preload.includes(needle), `Нет режима «Без обрезки контейнером»: ${needle}`);
}
assert(!/\.ymskin-element-override \{[^}]*color: var\(--ymskin-element-content-color, inherit\)/.test(preload), 'Базовое правило снова принудительно наследует цвет текста у всех оформленных элементов');
assert.strictEqual(sanitizerContext.sanitizeOverrides([{ selector: '#a' }])[0].free, true, 'free должен быть включён по умолчанию');
assert.strictEqual(sanitizerContext.sanitizeOverrides([{ selector: '#a', free: false }])[0].free, false);
// Регрессия: перетащенный элемент «мигал» на старом месте после перерисовки React.
assert(preload.includes('function applyOverridesInSubtree(root)'), 'Новые узлы React не оформляются синхронно');
assert(preload.includes('repairOverrides') && preload.includes('repairGlass'), 'Нет синхронного восстановления классов/стилей, стёртых React');
assert(preload.includes('if (element.isConnected) continue; // moved/re-inserted by React'), 'Перемещённые React узлы снова считаются удалёнными');
// «Моя волна»: непрозрачный слой/холст на всё окно перекрывал обои и стекло.
for (const needle of ['function clearBlockingLayers()', 'function ensureLumaFilter()', 'function restoreWaveCleared()', 'function diagnoseLayers()', 'id="diagnose-layers"', "feColorMatrix"]) {
  assert(preload.includes(needle), `Нет снятия перекрывающих слоёв: ${needle}`);
}
// «Моя волна»: корневой слой на всё окно с собственным background-image закрывал обои.
for (const needle of ['function placeWallpaper(area)', 'function restoreWallpaperHome()', 'data-ymskin-in-host="true"']) {
  assert(preload.includes(needle), `Нет переноса обоев внутрь слоя страницы: ${needle}`);
}
assert(preload.includes('function sweepOrphanOutlineLayers()'), 'Нет очистки «осиротевших» рамок обводки');
assert(preload.includes("layer.style.setProperty('display', value, 'important')"), 'Скрытие слоя обводки не перебивает display:block !important');
assert(preload.includes('const GLASS_CLASSES = SKIN_CLASSES.slice(0, 4)'), 'processElement снова снимает классы оформления элемента');
assert(preload.includes('function upsertOverride(override)'), 'Нет дедупликации правил оформления одного элемента');

const persistDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ym-skin-settings-test-'));
try {
  const settingsPath = path.join(persistDirectory, 'settings.json');
  const persistContext = {
    settingsFile: settingsPath,
    fs,
    path,
    clamp: sanitizerContext.clamp,
    sanitizeCutElements: sanitizerContext.sanitizeCutElements,
    store: {
      settings: { cutElements: sanitizedCut ? [sanitizedCut] : [] },
      window: { width: 1280, height: 820 }
    },
    console
  };
  vm.createContext(persistContext);
  vm.runInContext(`${extractFunction(main, 'saveStore')}\n${extractFunction(main, 'readSettingsFile')}\n${extractFunction(main, 'loadStore')}`, persistContext);
  persistContext.sanitize = (raw) => ({ cutElements: persistContext.sanitizeCutElements(raw.cutElements) });
  assert.strictEqual(persistContext.saveStore(), true, 'Функция сохранения вернула ошибку');
  const storedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.strictEqual(storedSettings.cutElements.length, 1, 'Вырезанные элементы не записаны в постоянное хранилище');
  assert.strictEqual(storedSettings.cutElements[0].target.path[0].id, 'page-main', 'Отпечаток вырезанного элемента потерян после записи');
  persistContext.store.settings = { cutElements: [] };
  persistContext.loadStore();
  assert.strictEqual(persistContext.store.settings.cutElements.length, 1, 'Вырезанные элементы не восстановились из settings.json после повторной загрузки');
  assert.strictEqual(persistContext.store.settings.cutElements[0].target.path[0].classIndex, 0, 'Отпечаток элемента повреждён при повторной загрузке');
} finally {
  fs.rmSync(persistDirectory, { recursive: true, force: true });
}

assert(!preload.includes('Animation Studio'), 'В интерфейсе осталась страница Animation Studio');
assert(preload.includes('data-content="motion"') && preload.includes('animCss'), 'Нет страницы анимации наведения');
assert(!preload.includes('animationEngine'), 'Движок Animation Studio всё ещё подключён');
assert(!preload.includes("require('./src/animations/animation-engine')"), 'Preload всё ещё импортирует удалённый движок');

assert(preload.includes('data-ymskin-media-layer') && preload.includes('element-image-move') && /imageZoom/.test(main), 'Нет панорамирования изображения внутри элемента');
console.log(`Проверка пройдена: ${ids.length} UI ID, редактор элементов, постоянное сохранение вырезаний, совместимость со старыми настройками и отсутствие Animation Studio. Версия ${pkg.version}.`);
