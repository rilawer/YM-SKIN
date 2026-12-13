'use strict';

/**
 * Route-aware helpers for Yandex Music "My Wave". React class names are not
 * stable, so recognition combines semantic selectors with measured card shapes.
 */
const WAVE_CARD_SELECTOR = [
  'article', '[role="gridcell"]', '[role="listitem"]', '[data-testid*="card" i]',
  '[data-testid*="track" i]', '[data-testid*="album" i]', '[data-testid*="playlist" i]',
  '[data-testid*="wave" i]', '[data-testid*="carousel" i]', '[class*="card" i]',
  '[class*="wave" i]', 'a[href*="/track/"]', 'a[href*="/album/"]',
  'a[href*="/playlist/"]', 'a[href*="/artist/"]'
].join(',');

const WAVE_CONTENT_SELECTOR = 'main, [role="main"], [data-testid*="page" i], [class*="page" i], [class*="content" i]';

class WaveTheme {
  constructor() {
    this.active = false;
    this.route = '';
  }

  isWaveRoute() {
    try {
      const url = new URL(location.href);
      const segments = url.pathname.split('/').filter(Boolean).map((part) => part.toLowerCase());
      return segments.includes('wave') || url.searchParams.get('tab')?.toLowerCase() === 'wave';
    } catch {
      return false;
    }
  }

  updateRoute() {
    this.active = this.isWaveRoute();
    this.route = location.pathname;
    document.documentElement.classList.toggle('ymskin-wave-active', this.active);
    return this.active;
  }

  isInsideWaveContent(element) {
    if (!this.active || !element) return false;
    const content = element.closest(WAVE_CONTENT_SELECTOR);
    if (content) return true;
    // Some builds of the page omit semantic main landmarks. The active route is
    // still authoritative; exclude the permanent left navigation and player.
    if (element.closest('nav, [role="navigation"], [data-testid*="player" i]')) return false;
    return Boolean(element.closest('#app'));
  }

  surfaceFor(element, _computed, rect, skipParentGlass = false) {
    if (!this.active || !element) return null;
    // Cheapest checks first: most scanned nodes are small, and closest()/querySelector
    // walks are far more expensive than comparing numbers we already measured.
    if (rect.width < 150 || rect.height < 58 || rect.bottom < 0 || rect.top > innerHeight) return null;
    if (element.closest('#ymskin-ui, #ymskin-bg, nav, [role="navigation"]')) return null;
    if (!skipParentGlass && element.parentElement?.closest('.ymskin-glass')) return null;
    if (!this.isInsideWaveContent(element)) return null;
    if (element.matches('main, [role="main"], section, [class*="page" i], [class*="content" i]')) return null;

    let semantic = false;
    try { semantic = element.matches(WAVE_CARD_SELECTOR); } catch { /* ignore malformed browser selectors */ }
    const hasArtwork = Boolean(element.querySelector('img, picture, [role="img"]'));
    const isWideInteractive = element.matches('a, button, [role="button"]') && rect.width >= 175 && rect.height >= 70;
    const isArtworkCard = hasArtwork && rect.width >= 175 && rect.height >= 90;
    const isGridItem = element.parentElement?.matches('[role="grid"], [role="list"], [class*="grid" i], [class*="carousel" i]');

    if (!semantic && !isWideInteractive && !isArtworkCard && !isGridItem) return null;
    // Avoid glass layers around tiny nested action buttons and image wrappers.
    if (element.matches('button, [role="button"]') && (rect.width < 190 || rect.height < 82)) return null;
    if (element.matches('img, picture')) return null;
    return 'card';
  }
}

module.exports = { WaveTheme, WAVE_CARD_SELECTOR };
