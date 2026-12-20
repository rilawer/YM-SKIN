/* YM Skin — audio visualizer. Runs in the page's MAIN world (injected through webFrame.executeJavaScript),
 * because the player's <audio> element and its prototype are invisible from the isolated preload world.
 * Config arrives through window.postMessage({ __ymskinViz: {...} }); status goes back as { __ymskinVizStatus }.
 *
 * Safety rules for the real-audio path:
 *  - MediaElementAudioSourceNode is irreversible and outputs SILENCE for a cross-origin media element that
 *    was not loaded with CORS. So an element is routed into Web Audio only when it is provably same-origin
 *    (blob: from MediaSource) or was reloaded in CORS mode and finished loading without an error.
 *  - A suspended AudioContext would mute the element too, so the context must be "running" first.
 *  - On any failure the visualizer falls back to a rhythm imitation and never touches playback again.
 */
(() => {
  if (window.__ymskinViz) return;

  const state = {
    cfg: null, ctx: null, analyser: null, freq: null, wave: null,
    routed: new WeakSet(), tried: new WeakSet(), current: null,
    canvas: null, host: null, raf: 0, lastDraw: 0, mode: 'idle',
    hostLookupAt: 0, hostObserver: null, hostWidth: 0, hostHeight: 0,
    smooth: [], peak: [], vel: [], hold: [], silent: 0, accent: [179, 140, 255], accentAt: 0, fakeLevel: 0, sizeKey: '',
    agc: 0.5, level: 0, bass: 0, bassAvg: 0, beat: 0, lastBeat: 0, waveTop: 0.3, hue: '#fff'
  };

  const post = (mode) => {
    if (mode === state.mode) return;
    state.mode = mode;
    window.postMessage({ __ymskinVizStatus: mode }, '*');
  };

  const isOurs = (el) => Boolean(el.closest && el.closest('#ymskin-bg, [data-ymskin-media-layer]'));

  // ---- audio hooking -------------------------------------------------------------------
  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    try { remember(this); } catch { /* never break the page's player */ }
    return nativePlay.apply(this, args);
  };
  document.addEventListener('playing', (event) => {
    if (event.target instanceof HTMLMediaElement) { try { remember(event.target); } catch { /* ignore */ } }
  }, true);

  function remember(el) {
    if (isOurs(el)) return;
    state.current = el;
    if (state.cfg && state.cfg.enabled && state.cfg.source !== 'fake') prepare(el);
  }

  function prepare(el) {
    if (state.routed.has(el)) return;
    const src = el.currentSrc || el.src || '';
    if (!src) return; // not loaded yet: the 'playing' event will call us again
    if (src.startsWith('blob:') || (el.crossOrigin === 'anonymous' && !el.error && el.readyState >= 2)) { route(el); return; }
    if (state.tried.has(el)) return;
    state.tried.add(el);

    const time = el.currentTime;
    const wasPlaying = !el.paused;
    const onError = () => {
      // The CORS reload failed: put the element back exactly as it was and use the imitation.
      el.removeAttribute('crossorigin');
      el.src = src;
      try { el.currentTime = time; } catch { /* not seekable yet */ }
      if (wasPlaying) nativePlay.call(el).catch(() => {});
      post('fake');
    };
    el.addEventListener('error', onError, { once: true });
    el.addEventListener('loadedmetadata', () => {
      try { el.currentTime = time; } catch { /* ignore */ }
      if (wasPlaying) nativePlay.call(el).catch(() => {});
    }, { once: true });
    el.addEventListener('canplay', () => {
      el.removeEventListener('error', onError);
      if (!el.error) route(el);
    }, { once: true });
    el.crossOrigin = 'anonymous';
    el.src = src;
  }

  function route(el) {
    if (state.routed.has(el)) return;
    try {
      if (!state.ctx) {
        const Context = window.AudioContext || window.webkitAudioContext;
        state.ctx = new Context();
        state.ctx.onstatechange = () => { if (state.ctx.state === 'suspended') state.ctx.resume().catch(() => {}); };
      }
      // Only route once the context is running, otherwise the element would go silent.
      state.ctx.resume().then(() => {
        if (state.ctx.state !== 'running' || state.routed.has(el)) { if (state.ctx.state !== 'running') post('fake'); return; }
        if (!state.analyser) {
          state.analyser = state.ctx.createAnalyser();
          state.analyser.fftSize = 2048;
          state.analyser.smoothingTimeConstant = 0.45;
          state.analyser.minDecibels = -88;
          state.analyser.maxDecibels = -18;
          state.analyser.connect(state.ctx.destination);
          state.freq = new Uint8Array(state.analyser.frequencyBinCount);
          state.wave = new Uint8Array(state.analyser.fftSize);
        }
        const node = state.ctx.createMediaElementSource(el);
        node.connect(state.analyser);
        state.routed.add(el);
        state.silent = 0;
        post('real');
      }).catch(() => post('fake'));
    } catch { post('fake'); }
  }

  // ---- canvas ----------------------------------------------------------------------------
  // The player DOM is stable between page transitions. Re-scan periodically rather than
  // querying every matching node and forcing layout measurements on every animation frame.
  const HOST_RESCAN_INTERVAL = 1500;
  function findHost() {
    const now = performance.now();
    const cached = state.host;
    if (state.hostLookupAt > 0 &&
        now - state.hostLookupAt < HOST_RESCAN_INTERVAL &&
        (!cached || cached.isConnected)) {
      return cached;
    }
    state.hostLookupAt = now;

    let best = null;
    let bestWidth = 0;
    for (const node of document.querySelectorAll('[data-ymskin-surface="player"]')) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 300 && rect.height > 30 && rect.width > bestWidth) {
        best = node;
        bestWidth = rect.width;
      }
    }
    if (best) return best;

    // Fallback: the player bar is not always a fixed element, so find it by what lies under the bottom centre.
    const sized = (r) => r.width > 420 && r.width < innerWidth * 0.97 && r.height >= 50 && r.height <= 200;
    if (cached && cached.isConnected && sized(cached.getBoundingClientRect())) return cached;
    let node = document.elementFromPoint(innerWidth / 2, innerHeight - 60);
    if (node && node.matches && node.matches('canvas[data-ymskin-visualizer]')) node = node.parentElement;
    let found = null;
    for (let depth = 0; node && node !== document.body && depth < 12; node = node.parentElement, depth++) {
      if (sized(node.getBoundingClientRect())) found = node;
      else if (found) break;
    }
    return found;
  }

  function prepareHost(host) {
    const cs = getComputedStyle(host);
    if (cs.position === 'static') host.style.position = 'relative';
    host.style.isolation = 'isolate';
  }

  function ensureCanvas() {
    const host = findHost();
    if (!host) { removeCanvas(); return null; }
    if (!state.canvas || state.host !== host || state.canvas.parentNode !== host) {
      removeCanvas();
      const canvas = document.createElement('canvas');
      canvas.setAttribute('data-ymskin-visualizer', 'true');
      canvas.setAttribute('aria-hidden', 'true');
      prepareHost(host);
      host.append(canvas);
      state.canvas = canvas;
      state.host = host;
      state.hostWidth = host.clientWidth;
      state.hostHeight = host.clientHeight;
      state.sizeKey = '';

      // Resize work happens only when the player changes size, not on every painted frame.
      if (typeof ResizeObserver === 'function') {
        const observedHost = host;
        state.hostObserver = new ResizeObserver(() => {
          if (state.host !== observedHost || !observedHost.isConnected) return;
          state.hostWidth = observedHost.clientWidth;
          state.hostHeight = observedHost.clientHeight;
          state.sizeKey = '';
        });
        state.hostObserver.observe(observedHost);
      }
    }
    const { cfg } = state;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const hostWidth = state.hostWidth || host.clientWidth;
    const hostHeight = state.hostHeight || host.clientHeight;
    const width = Math.max(1, Math.round(hostWidth * dpr));
    const height = Math.max(1, Math.round(hostHeight * cfg.height * dpr));
    const key = `${width}x${height}|${cfg.height}|${cfg.opacity}`;
    if (key !== state.sizeKey) {
      state.sizeKey = key;
      state.canvas.width = width;
      state.canvas.height = height;
      state.canvas.style.cssText = `position:absolute;left:0;right:0;bottom:0;width:100%;height:${Math.round(cfg.height * 100)}%;z-index:-1;pointer-events:none;border-radius:inherit;opacity:${cfg.opacity}`;
    }
    return state.canvas;
  }

  function removeCanvas() {
    if (state.hostObserver) {
      state.hostObserver.disconnect();
      state.hostObserver = null;
    }
    if (state.canvas) state.canvas.remove();
    state.canvas = null;
    state.host = null;
    state.hostWidth = 0;
    state.hostHeight = 0;
  }

  // Refresh dimensions after window/display changes without measuring on every animation frame.
  window.addEventListener('resize', () => {
    state.hostLookupAt = 0;
    if (state.host && state.host.isConnected) {
      state.hostWidth = state.host.clientWidth;
      state.hostHeight = state.host.clientHeight;
      state.sizeKey = '';
    }
  }, { passive: true });

  // ---- data ------------------------------------------------------------------------------
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const parseHex = (value) => {
    const text = String(value || '').trim();
    let m = /^#?([0-9a-f]{6})$/i.exec(text);
    if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
    m = /^#?([0-9a-f]{3})$/i.exec(text);
    return m ? [...m[1]].map((c) => parseInt(c + c, 16)) : null;
  };
  const mixRgb = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const rgba = (c, alpha = 1) => `rgba(${c[0]},${c[1]},${c[2]},${alpha})`;

  function isPlaying() { return Boolean(state.current && !state.current.paused && !state.current.ended); }

  // Raw 0..1 energy per band: log-spaced 40 Hz … 16 kHz from the analyser, or a rhythm imitation.
  function rawBands(count, now) {
    const playing = isPlaying();
    const real = state.cfg.source !== 'fake' && state.analyser && state.current && state.routed.has(state.current);
    if (real) {
      state.analyser.getByteFrequencyData(state.freq);
      let sum = 0;
      for (let i = 0; i < state.freq.length; i += 8) sum += state.freq[i];
      state.silent = playing && sum === 0 ? state.silent + 1 : 0;
      if (state.silent < 120) {
        post('real');
        const freq = state.freq, bins = freq.length, nyquist = state.ctx.sampleRate / 2;
        const fMin = 40, fMax = Math.min(16000, nyquist * 0.95), ratio = fMax / fMin;
        const out = new Array(count);
        for (let i = 0; i < count; i++) {
          const b0 = (fMin * Math.pow(ratio, i / count)) / nyquist * bins;
          const b1 = (fMin * Math.pow(ratio, (i + 1) / count)) / nyquist * bins;
          let value;
          if (b1 - b0 < 1) { // narrow low band: interpolate between two bins instead of repeating one
            const c = (b0 + b1) / 2, lo = Math.floor(c), frac = c - lo;
            value = (freq[lo] * (1 - frac) + freq[Math.min(bins - 1, lo + 1)] * frac) / 255;
          } else {
            const lo = Math.floor(b0), hi = Math.min(bins, Math.max(lo + 1, Math.ceil(b1)));
            let max = 0, total = 0;
            for (let b = lo; b < hi; b++) { total += freq[b]; if (freq[b] > max) max = freq[b]; }
            value = (0.55 * max + 0.45 * total / (hi - lo)) / 255;
          }
          out[i] = value * (0.8 + 1.1 * Math.pow(i / count, 1.1)); // highs carry less energy: lift them
        }
        return out;
      }
      post('fake'); // the stream delivers only zeros: do not pretend, switch to the imitation
    } else if (state.cfg.source === 'fake') {
      post('fake');
    }
    state.fakeLevel += ((playing ? 1 : 0) - state.fakeLevel) * 0.06;
    const beat = Math.pow(Math.max(0, Math.sin(now * 0.0092)), 6);
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      const base = 0.28 + 0.5 * Math.abs(Math.sin(now * (0.0011 + i * 0.00013) + i * 1.7));
      const tilt = 1 - (i / count) * 0.55;
      out[i] = Math.min(1, (base * tilt + beat * 0.45 * tilt) * state.fakeLevel);
    }
    return out;
  }

  // Auto gain: quiet tracks and a low player volume react as strongly as loud ones; contrast curve makes bars drop between beats.
  function normalize(raw, dt) {
    let peak = 0;
    for (let i = 0; i < raw.length; i++) if (raw[i] > peak) peak = raw[i];
    if (peak > state.agc) state.agc += (peak - state.agc) * 0.5;
    else state.agc *= Math.pow(0.9965, dt / 16.7);
    state.agc = Math.max(state.agc, 0.16);
    const gain = 1 / (state.agc * 1.04), sens = state.cfg.sensitivity;
    const out = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = clamp01(Math.pow(clamp01(raw[i] * gain), 1.6) * sens);
    return out;
  }

  // Bass energy against its own running average: a jump is a beat; the envelope decays between beats.
  function updateBeat(bands, now, dt) {
    const n = Math.max(2, Math.round(bands.length * 0.14));
    let bass = 0, all = 0;
    for (let i = 0; i < n; i++) bass += bands[i];
    bass /= n;
    for (let i = 0; i < bands.length; i++) all += bands[i];
    state.level += (all / bands.length - state.level) * 0.3;
    state.bassAvg += (bass - state.bassAvg) * Math.min(1, 0.04 * dt / 16.7);
    state.beat *= Math.pow(0.86, dt / 16.7);
    if (bass > state.bassAvg * 1.28 + 0.06 && bass > 0.25 && now - state.lastBeat > 170) { state.beat = 1; state.lastBeat = now; }
    state.bass += (bass - state.bass) * 0.4;
  }

  function smoothBands(target, now, dt) {
    const n = target.length;
    if (state.smooth.length !== n) {
      state.smooth = new Array(n).fill(0); state.peak = new Array(n).fill(0);
      state.vel = new Array(n).fill(0); state.hold = new Array(n).fill(0);
    }
    const s = state.cfg.smoothing, k = dt / 16.7;
    const attack = 1 - Math.pow(1 - (0.88 - 0.4 * s), k), release = 1 - Math.pow(1 - (0.34 - 0.28 * s), k);
    for (let i = 0; i < n; i++) {
      const t = target[i];
      state.smooth[i] += (t - state.smooth[i]) * (t > state.smooth[i] ? attack : release);
      if (state.smooth[i] >= state.peak[i]) { state.peak[i] = state.smooth[i]; state.vel[i] = 0; state.hold[i] = now + 220; }
      else if (now > state.hold[i]) { state.vel[i] += 0.0035 * k; state.peak[i] = Math.max(state.smooth[i], state.peak[i] - state.vel[i] * k); }
    }
  }

  // Bass in the middle, mirrored to both sides.
  function symmetric(values) {
    const n = values.length, out = new Array(n), mid = (n - 1) / 2;
    for (let p = 0; p < n; p++) out[p] = values[Math.round((Math.abs(p - mid) / mid) * (n - 1))];
    return out;
  }

  function waveData(now) {
    const real = state.cfg.source !== 'fake' && state.analyser && state.current && state.routed.has(state.current) && state.silent < 120;
    if (real) { state.analyser.getByteTimeDomainData(state.wave); return state.wave; }
    const out = new Uint8Array(1024);
    for (let i = 0; i < out.length; i++) {
      out[i] = 128 + 70 * (Math.sin(i * 0.05 + now * 0.006) * 0.6 + Math.sin(i * 0.018 - now * 0.0041) * 0.4);
    }
    return out;
  }

  function accentColor(now) {
    if (now - state.accentAt > 1000) {
      state.accentAt = now;
      state.accent = parseHex(getComputedStyle(document.documentElement).getPropertyValue('--ymskin-accent')) || [179, 140, 255];
    }
    return state.accent;
  }

  // ---- drawing ---------------------------------------------------------------------------
  function colors(ctx, w, now) {
    const { cfg } = state;
    const c1 = parseHex(cfg.color1) || [179, 140, 255], c2 = parseHex(cfg.color2) || [76, 201, 240];
    const accent = accentColor(now);
    let fill, solid;
    switch (cfg.color) {
      case 'custom': solid = c1; fill = rgba(c1); break;
      case 'white': solid = [255, 255, 255]; fill = '#ffffff'; break;
      case 'gradient': {
        solid = mixRgb(c1, c2, 0.5 + 0.5 * Math.sin(now * 0.0007));
        const g = ctx.createLinearGradient(0, 0, w, 0); g.addColorStop(0, rgba(c1)); g.addColorStop(1, rgba(c2)); fill = g; break;
      }
      case 'rainbow': {
        const shift = (now * 0.03) % 360;
        const g = ctx.createLinearGradient(0, 0, w, 0);
        for (let s = 0; s <= 6; s++) g.addColorStop(s / 6, `hsl(${(s * 55 + shift) % 360},85%,62%)`);
        fill = g; state.hue = `hsl(${shift},85%,62%)`;
        { const a = 0.85 * Math.min(0.62, 1 - 0.62), f = (n) => { const k = (n + shift / 30) % 12; return Math.round(255 * (0.62 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }; solid = [f(0), f(8), f(4)]; }
        break;
      }
      case 'reactive': solid = mixRgb(c1, c2, clamp01(state.bass * 1.15 + state.beat * 0.3)); fill = rgba(solid); break;
      default: solid = accent; fill = rgba(accent);
    }
    const glow = cfg.color === 'rainbow' ? state.hue : rgba(solid, 0.95);
    return { fill, glow, solid };
  }

  function path(ctx, x, y, w, h, radii) {
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, radii); else ctx.rect(x, y, w, h);
  }

  function curve(ctx, xs, ys) {
    ctx.moveTo(xs[0], ys[0]);
    for (let i = 1; i < xs.length - 1; i++) ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[i + 1]) / 2, (ys[i] + ys[i + 1]) / 2);
    ctx.lineTo(xs[xs.length - 1], ys[ys.length - 1]);
  }

  function paint(now, dt) {
    const canvas = ensureCanvas();
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const { width: w, height: h } = canvas;
    const { cfg } = state;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const count = Math.max(12, Math.min(128, Math.floor(w / (dpr * (11 / cfg.density)))));

    const bands = normalize(rawBands(count, now), dt);
    updateBeat(bands, now, dt);
    smoothBands(bands, now, dt);
    const vals = cfg.symmetric ? symmetric(state.smooth) : state.smooth;
    const peaks = cfg.symmetric ? symmetric(state.peak) : state.peak;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { fill, glow, solid } = colors(ctx, w, now);
    ctx.globalAlpha = Math.min(1, 1 - 0.4 * cfg.beat + 0.4 * cfg.beat * state.beat);
    ctx.fillStyle = fill; ctx.strokeStyle = fill;
    if (cfg.glow > 0.02) { ctx.shadowColor = glow; ctx.shadowBlur = cfg.glow * 24 * dpr; }
    const boost = 1 + state.beat * cfg.beat * 0.16;
    const slot = w / count, bw = Math.max(1, slot * cfg.thickness), radius = (cfg.rounding * bw) / 2;
    const amp = h * 0.96;
    const caps = (centered) => {
      if (!cfg.peaks) return;
      ctx.shadowBlur = 0; ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.beginPath();
      const ch = Math.max(2, 2 * dpr);
      for (let i = 0; i < count; i++) {
        const x = i * slot + (slot - bw) / 2;
        if (centered) { const o = Math.min(h / 2 - ch, peaks[i] * amp * 0.5 * boost) + ch; path(ctx, x, h / 2 - o - ch, bw, ch, ch / 2); path(ctx, x, h / 2 + o, bw, ch, ch / 2); }
        else { path(ctx, x, h - Math.min(h - ch, peaks[i] * amp * boost) - ch * 1.6, bw, ch, ch / 2); }
      }
      ctx.fill();
    };

    switch (cfg.style) {
      case 'mirror': {
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const bh = Math.min(h / 2, Math.max(1.5 * dpr, vals[i] * amp * 0.5 * boost));
          path(ctx, i * slot + (slot - bw) / 2, h / 2 - bh, bw, bh * 2, radius);
        }
        ctx.fill(); caps(true); break;
      }
      case 'led': {
        const rows = 12, segH = h / rows, gap = Math.max(1, segH * 0.2);
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const lit = Math.min(rows, Math.round(vals[i] * rows * boost));
          for (let r = 0; r < lit; r++) path(ctx, i * slot + (slot - bw) / 2, h - (r + 1) * segH + gap / 2, bw, segH - gap, Math.min(radius, (segH - gap) / 2));
        }
        ctx.fill(); break;
      }
      case 'dots': {
        const d = Math.max(2, bw), step = d * 1.4;
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const lit = Math.max(1, Math.min(Math.floor(h / step), Math.round((vals[i] * amp * boost) / step)));
          const cx = i * slot + slot / 2;
          for (let r = 0; r < lit; r++) { const cy = h - d / 2 - r * step; ctx.moveTo(cx + d / 2, cy); ctx.arc(cx, cy, d / 2, 0, 6.2832); }
        }
        ctx.fill(); break;
      }
      case 'area': {
        const xs = [], ys = [];
        for (let i = 0; i < count; i++) { xs.push((i / (count - 1)) * w); ys.push(h - Math.max(1.5 * dpr, vals[i] * amp * boost)); }
        ctx.beginPath(); curve(ctx, xs, ys); ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
        ctx.save(); ctx.globalAlpha *= 0.4; ctx.shadowBlur = 0; ctx.fill(); ctx.restore();
        ctx.lineWidth = Math.max(1.5 * dpr, cfg.thickness * 4 * dpr); ctx.lineJoin = 'round';
        ctx.beginPath(); curve(ctx, xs, ys); ctx.stroke(); break;
      }
      case 'wave': {
        const data = waveData(now), m = 128, size = Math.floor(data.length / m);
        const xs = [], dev = [];
        let top = 0.05;
        for (let i = 0; i < m; i++) {
          let sum = 0;
          for (let k = 0; k < size; k++) sum += data[i * size + k];
          const v = (sum / size - 128) / 128;
          dev.push(v); if (Math.abs(v) > top) top = Math.abs(v);
          xs.push((i / (m - 1)) * w);
        }
        state.waveTop += (top - state.waveTop) * 0.2;
        const energy = (isPlaying() || state.cfg.source === 'fake' ? clamp01(0.38 + 0.8 * state.level * 2.6) : 0.04) * (1 + state.beat * cfg.beat * 0.3);
        const layers = [[1, 1, 1], [0.62, 0.5, 0.65], [0.36, 0.3, 0.4]];
        ctx.lineJoin = 'round';
        layers.forEach(([scale, alpha, width], index) => {
          const ys = dev.map((v) => h / 2 + (v / state.waveTop) * h * 0.46 * Math.min(1, energy) * scale);
          ctx.save(); ctx.globalAlpha *= alpha;
          ctx.lineWidth = Math.max(1.2 * dpr, cfg.thickness * 5 * dpr * width);
          if (index === 0) { ctx.beginPath(); curve(ctx, xs, ys); ctx.lineTo(w, h / 2); ctx.lineTo(0, h / 2); ctx.closePath(); ctx.save(); ctx.globalAlpha *= 0.22; ctx.shadowBlur = 0; ctx.fill(); ctx.restore(); }
          ctx.beginPath(); curve(ctx, xs, ys); ctx.stroke(); ctx.restore();
        });
        break;
      }
      case 'pulse': {
        const strength = clamp01(state.bass * 0.9 + state.beat * 0.35 + state.level * 0.3);
        ctx.save(); ctx.shadowBlur = 0; ctx.translate(w / 2, h * 0.62); ctx.scale(w / h, 1);
        const r = h * (0.35 + 0.75 * strength);
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
        g.addColorStop(0, rgba(solid, 0.85)); g.addColorStop(0.5, rgba(solid, 0.28)); g.addColorStop(1, rgba(solid, 0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, r, 0, 6.2832); ctx.fill(); ctx.restore();
        ctx.fillStyle = fill; ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const bh = Math.min(h * 0.4, Math.max(1.5 * dpr, vals[i] * h * 0.4 * boost));
          path(ctx, i * slot + (slot - bw) / 2, h - bh, bw, bh, [radius, radius, 0, 0]);
        }
        ctx.fill(); break;
      }
      default: { // bars
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const bh = Math.min(h, Math.max(1.5 * dpr, vals[i] * amp * boost));
          path(ctx, i * slot + (slot - bw) / 2, h - bh, bw, bh, [radius, radius, 0, 0]);
        }
        ctx.fill(); caps(false);
      }
    }
    ctx.shadowBlur = 0; ctx.globalAlpha = 1;
  }

  // ---- loop / config ---------------------------------------------------------------------
  function loop(now) {
    state.raf = requestAnimationFrame(loop);
    const { cfg } = state;
    if (!cfg || !cfg.enabled || cfg.paused || document.hidden) return;
    const gap = now - state.lastDraw;
    if (gap < 1000 / (cfg.fps || 60) - 3) return;
    state.lastDraw = now;
    paint(now, Math.min(80, Math.max(8, gap)));
  }

  const DEFAULTS = { style: 'bars', color: 'accent', color1: '#b38cff', color2: '#4cc9f0', source: 'real', sensitivity: 1, opacity: 0.7, height: 0.8, density: 1, thickness: 0.7, rounding: 0.6, smoothing: 0.35, glow: 0.35, beat: 0.6, peaks: true, symmetric: false, fps: 60 };

  function apply(input) {
    const cfg = input ? { ...DEFAULTS, ...input } : input;
    state.cfg = cfg;
    const active = Boolean(cfg && cfg.enabled && !cfg.paused);
    if (active && !state.raf) state.raf = requestAnimationFrame(loop);
    if (!active) {
      if (state.raf) cancelAnimationFrame(state.raf);
      state.raf = 0;
      if (state.canvas && (!cfg || !cfg.enabled)) removeCanvas();
      else if (state.canvas) state.canvas.getContext('2d').clearRect(0, 0, state.canvas.width, state.canvas.height);
      if (!cfg || !cfg.enabled) post('idle');
    }
    if (active && state.current) remember(state.current);
  }

  window.addEventListener('message', (event) => {
    if (event.source === window && event.data && event.data.__ymskinViz) apply(event.data.__ymskinViz);
  });

  window.__ymskinViz = { apply, state };
})();
