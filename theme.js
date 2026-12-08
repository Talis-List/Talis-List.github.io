/*
 * Tali's List — the Tali's Notes design's own touches (clouds, mist, day/night).
 * The board itself is app.js; this file only adds looks through window.TL_HOOKS.
 */
(function () {
  'use strict';

  // ---- Mist: the Tali's Notes cloud puff, drawn on one canvas over the page ----
  const mistCanvas = document.getElementById('mist');
  const mctx = mistCanvas.getContext('2d');
  const easeOut = function (t) { // cubic-bezier(.23, 1, .32, 1)
    let x = t;
    for (let i = 0; i < 6; i++) {
      const cx = 3 * 0.23, bx = 3 * (0.32 - 0.23) - cx, ax = 1 - cx - bx;
      const fx = ((ax * x + bx) * x + cx) * x - t;
      const dx = (3 * ax * x + 2 * bx) * x + cx;
      if (Math.abs(dx) < 1e-6) break;
      x -= fx / dx;
    }
    const cy = 3, by = -cy, ay = 1 - cy - by;
    return Math.min(1, Math.max(0, ((ay * x + by) * x + cy) * x));
  };
  const easeInOutSoft = function (t) { return t * t * (3 - 2 * t); };
  const hash = function (i, salt) { const x = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453; return x - Math.floor(x); };
  const TONES = 4;

  function mist(w, h, smooth) {
    let r = Math.min(Math.max(Math.min(w, h) * 0.42, 24), 58) * (smooth ? 1.35 : 1);
    let step = r * 0.72;
    while (Math.ceil(w / step) * Math.ceil(h / step) > 56) { r *= 1.12; step = r * 0.72; }
    const cols = Math.max(1, Math.ceil(w / step));
    const rows = h < r * 1.6 ? 1 : Math.max(1, Math.ceil(h / step));
    const reach = Math.hypot(w / 2, h / 2);
    const out = [];
    let i = 0;
    for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
      i++;
      const u = (col + 0.5) / cols - 0.5, v = (row + 0.5) / rows - 0.5;
      if (cols > 2 && rows > 2 && u * u + v * v > 0.42 && hash(i, 9) < 0.7) continue;
      const x = u * w * 0.9 + (hash(i, 1) - 0.5) * step * 0.6;
      const y = v * h * 0.9 + (hash(i, 2) - 0.5) * step * 0.6;
      const len = Math.max(1, Math.hypot(x, y));
      const spread = r * (0.25 + 0.45 * hash(i, 3)) * (len / reach);
      const dx = (x / len) * spread + (hash(i, 4) - 0.5) * r * 0.3;
      const dy = (y / len) * spread * 0.5 - r * 0.35 * hash(i, 10);
      const size = r * (0.8 + 0.45 * hash(i, 5)) * (row === 0 && rows > 1 ? 1.15 : 1);
      const tone = Math.min(TONES - 1, Math.max(0, Math.round((v + 0.5) * (TONES - 1) + (hash(i, 6) - 0.5))));
      out.push({ x: x, y: y, dx: smooth ? dx * 0.5 : dx, dy: smooth ? dy * 0.5 : dy, r: size,
                 delay: hash(i, 7) * (smooth ? 0.04 : 0.12), weight: smooth ? 1 : 0.75 + 0.25 * hash(i, 8), tone: tone });
    }
    return out;
  }

  const dots = new Map();
  function dot(rgb) {
    if (dots.has(rgb)) return dots.get(rgb);
    const size = 96, c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d'), half = size / 2;
    const grad = g.createRadialGradient(half, half, 0, half, half, half);
    for (let k = 0; k <= 8; k++) {
      const st = k / 8, a = Math.exp(-(st * st) / (2 * 0.44 * 0.44)) * (1 - st * st * st);
      grad.addColorStop(st, 'rgba(' + rgb + ',' + a.toFixed(3) + ')');
    }
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    dots.set(rgb, c);
    return c;
  }
  const mix = function (a, b, t) { return a.map(function (v, i) { return Math.round(v + (b[i] - v) * t); }); };

  function tones(dark, vivid) {
    if (dark) {
      const top = mix(mix([0x3a, 0x30, 0x35], [0xc4, 0xa9, 0xb4], 0.4), [255, 255, 255], 0.45);
      return { tints: Array(TONES).fill(top.join(',')), shade: null, peak: vivid ? 0.38 : 0.26, smooth: true, hold: 0, underside: 0.4, vivid: vivid };
    }
    const white = [255, 255, 255], belly = [0xdf, 0xea, 0xec], accent = [0x78, 0x59, 0x64], blush = [0xdc, 0xc4, 0xcd];
    const top = vivid ? mix(white, blush, 0.4) : white;
    const low = vivid ? mix(white, blush, 0.8) : mix(white, belly, 0.7);
    return { tints: Array.from({ length: TONES }, function (_, i) { return mix(top, low, i / (TONES - 1)).join(','); }),
             shade: mix(belly, accent, vivid ? 0.55 : 0.22).join(','),
             peak: vivid ? 1 : 0.95, smooth: false, hold: vivid ? 0.18 : 0, underside: vivid ? 0.7 : 0.4, vivid: vivid };
  }

  const puffs = [];
  function burst(rect, dark, ms, vivid) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = tones(dark, !!vivid);
    puffs.push({ cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2, w: rect.width, h: rect.height,
                 wisps: mist(rect.width, rect.height, t.smooth), t: t, start: performance.now(), ms: ms || 640 });
    if (puffs.length === 1) requestAnimationFrame(drawMist);
  }

  function drawMist(now) {
    const dpr = window.devicePixelRatio || 1;
    const W = innerWidth, H = innerHeight;
    if (mistCanvas.width !== Math.round(W * dpr) || mistCanvas.height !== Math.round(H * dpr)) {
      mistCanvas.width = Math.round(W * dpr);
      mistCanvas.height = Math.round(H * dpr);
    }
    mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    mctx.clearRect(0, 0, W, H);
    for (let k = puffs.length - 1; k >= 0; k--) {
      const p = puffs[k], t = (now - p.start) / p.ms;
      if (t >= 1) { puffs.splice(k, 1); continue; }
      if (t <= 0) continue;
      const cx = p.cx - scrollX, cy = p.cy - scrollY;
      const lift = -Math.min(p.h, p.w) * (p.t.vivid ? 0.22 : 0.28) * easeOut(t);
      const swell = 1 + (p.t.vivid ? 0.14 : 0.22) * easeOut(t);
      for (let pass = p.t.shade ? 0 : 1; pass <= 1; pass++) for (const w of p.wisps) {
        if (pass === 0 && w.tone < TONES / 2) continue;
        const local = Math.min(1, Math.max(0, (t - w.delay) / (1 - w.delay)));
        if (local <= 0) continue;
        const go = easeOut(local);
        const a = p.t.peak * w.weight * easeOut(Math.min(1, local / 0.12)) *
          (1 - easeInOutSoft(Math.min(1, Math.max(0, (local - p.t.hold) / (1 - p.t.hold)))));
        if (a <= 0.004) continue;
        const x = cx + w.x * swell + w.dx * go;
        const y = cy + w.y * swell + w.dy * go + lift + (pass === 0 ? w.r * 0.3 : 0);
        const r = w.r * (p.t.vivid ? 0.82 + 0.36 * go : 0.9 + 0.45 * go);
        mctx.globalAlpha = Math.min(1, pass === 0 ? a * p.t.underside : a);
        mctx.drawImage(dot(pass === 0 ? p.t.shade : p.t.tints[w.tone]), x - r, y - r, 2 * r, 2 * r);
      }
    }
    mctx.globalAlpha = 1;
    if (puffs.length) requestAnimationFrame(drawMist);
    else mctx.clearRect(0, 0, W, H);
  }

  const pageRect = function (el) {
    const b = el.getBoundingClientRect();
    return { left: b.left + scrollX, top: b.top + scrollY, width: b.width, height: b.height };
  };

  // ---- Day and night: follows the phone/computer until chosen; the choice is remembered ----
  const root = document.documentElement;
  const sky = document.getElementById('skySwitch');
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const isDark = function () { return root.dataset.theme ? root.dataset.theme === 'dark' : systemDark.matches; };
  const label = function () { sky.setAttribute('aria-label', isDark() ? 'מצב יום' : 'מצב לילה'); sky.title = sky.getAttribute('aria-label'); };
  label();
  systemDark.addEventListener && systemDark.addEventListener('change', label);

  // ---- Sky clouds: tap one and it bursts, forming again 4 seconds later ----
  document.querySelectorAll('.face').forEach(function (face) {
    face.addEventListener('click', function (e) {
      const b = face.getBoundingClientRect();
      const dx = (e.clientX - (b.left + b.width / 2)) / (b.width / 2), dy = (e.clientY - (b.top + b.height / 2)) / (b.height / 2);
      if (dx * dx + dy * dy > 1 || face.classList.contains('gone')) return;
      burst(pageRect(face), isDark());
      face.classList.add('gone');
      setTimeout(function () { face.classList.remove('gone'); }, 4200);
    });
  });

  // ---- The switch: its cloud bursts while the sun and moon fade over, then forms again ----
  const switchCloud = document.getElementById('switchCloud');
  let turning, forming;
  sky.addEventListener('click', function () {
    const wasDark = isDark();
    const next = wasDark ? 'light' : 'dark';
    const r = pageRect(switchCloud);
    burst(wasDark ? { left: r.left - r.width * 0.2, top: r.top - r.height * 0.2, width: r.width * 1.4, height: r.height * 1.4 } : r, !wasDark, 560, wasDark);
    switchCloud.classList.remove('forming');
    switchCloud.classList.add('gone');
    root.classList.add('turning');
    root.dataset.theme = next;
    try { localStorage.setItem('tl_theme', next); } catch (e) {}
    label();
    clearTimeout(turning);
    clearTimeout(forming);
    turning = setTimeout(function () { root.classList.remove('turning'); }, 650);
    forming = setTimeout(function () {
      switchCloud.classList.add('forming');
      switchCloud.classList.remove('gone');
      void switchCloud.offsetWidth;
      switchCloud.classList.remove('forming');
    }, 380);
  });

  // ---- Hooks the board calls ----
  window.TL_HOOKS = {
    // Deleted cards melt into the soft mauve deletion mist.
    beforeDelete: function (cards) {
      cards.forEach(function (card, i) {
        if (!card) return;
        const r = pageRect(card);
        setTimeout(function () { burst(r, isDark(), 700, true); }, i * 40);
      });
    },
    // Our cloud pop-ups burst into mist when answered.
    popupClose: function (box) {
      const r = pageRect(box);
      burst({ left: r.left, top: r.top - 60, width: r.width, height: r.height + 60 }, isDark(), 700);
    },
    // The first time the board shows, its cards rise in one after another.
    boardShown: function () {
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      document.querySelectorAll('#board-container .col').forEach(function (col) {
        col.querySelectorAll('.task-card').forEach(function (card, i) {
          card.style.setProperty('--delay', Math.min(i, 10) * 45 + 'ms');
          card.classList.add('rise-in');
          card.addEventListener('animationend', function () { card.classList.remove('rise-in'); }, { once: true });
        });
      });
    }
  };
})();
