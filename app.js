/* Skener PDF — kamera, automatická detekce stránky, blesk, auto-focení, ořez, filtry, export do PDF. */
'use strict';
{
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ nastavení */
const DETECT_W = 480;          // šířka (delší strana) snímku pro detekci
const DETECT_MS = 45;          // min. perioda detekce (další snímek hned po dokončení)
const STABLE_FRAMES = 3;       // kolik klidných snímků před odpočtem
const MOVE_TOL = 0.022;        // max. odchylka rohu od vyhlazeného rámečku (podíl rozměru)
const COUNT_MS = 900;          // délka odpočtu 2 → 1
const GRACE = 3;               // kolik snímků bez detekce se toleruje (výpadek ≠ ztráta)
const ORIG_MAX = 3000;         // max. rozměr uloženého originálu
const OUT_MAX = 2400;          // max. rozměr ořezané stránky
const FILTERS = [
  ['auto', 'Vylepšit'], ['orig', 'Originál'], ['bw', 'Č/B'], ['gray', 'Šedá'], ['bright', 'Jasný']
];

/* ------------------------------------------------------------------ stav */
const S = {
  cvReady: false, stream: null, track: null, torch: false,
  flash: localStorage.getItem('flash2') || 'auto',  // auto (při každém focení) | on | off
  torchOn: false,
  auto: localStorage.getItem('auto') !== '0',
  book: localStorage.getItem('book') === '1',      // režim kniha: dvoustrana → 2 stránky
  fmt: localStorage.getItem('fmt') || '',          // pevný rámeček: '' | 'a4' | 'a5'
  forceRot: null, prevTh: null, shotSize: null,
  loop: null, quad: null, smooth: null, prevRaw: null, stable: 0, lost: 0,
  counting: false, countT0: 0, armed: true, refThumb: null, refQuad: null, capturing: false,
  doc: { name: '', pages: [] }, urls: new Map(), editIdx: -1, editFilter: null, crop: null, retakeIdx: -1,
};

/* ------------------------------------------------------------------ UI pomocníci */
let toastT;
function toast(msg, ms = 2200) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
function status(msg) { const s = $('status'); if (s.textContent !== msg) s.textContent = msg; s.hidden = !msg; }
function busy(msg) { $('busy').hidden = !msg; if (msg) $('busyText').textContent = msg; }
function ask(text, yes = 'OK', no = 'Zrušit') {
  return new Promise(res => {
    $('dlgText').textContent = text; $('dlgYes').textContent = yes; $('dlgNo').textContent = no;
    $('dlgNo').hidden = !no; $('dialog').hidden = false;
    const done = v => { $('dialog').hidden = true; $('dlgYes').onclick = $('dlgNo').onclick = null; res(v); };
    $('dlgYes').onclick = () => done(true); $('dlgNo').onclick = () => done(false);
  });
}
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
  if (id === 'cam') startCamera(); else stopCamera();
}
/* ---------- zámek na výšku ---------- */
let ROT = 0;   // 0 | 90 | 270: o kolik je UI otočené zpět, když prohlížeč přešel na šířku
function applyOrientation() {
  const land = innerWidth > innerHeight, coarse = matchMedia('(pointer: coarse)').matches;
  let a = typeof window.orientation === 'number' ? window.orientation : (screen.orientation?.angle ?? 0);
  a = ((a % 360) + 360) % 360;
  const r = S.forceRot ?? (coarse && land ? (a === 270 ? 270 : 90) : 0);
  const b = document.body, st = b.style;
  b.classList.toggle('r90', r === 90); b.classList.toggle('r270', r === 270);
  st.setProperty('--bw', innerHeight + 'px'); st.setProperty('--bh', innerWidth + 'px');
  st.setProperty('--sw', innerWidth + 'px'); st.setProperty('--sh', innerHeight + 'px');
  if (r !== ROT) { ROT = r; S.smooth = null; S.stable = 0; S.prevTh = null; cancelCount(); }
  if (S.crop) applyView();
  drawQuad(S.fmt ? fixedQuad() : S.smooth);
}
/* bod / obdélník z obrazovky do souřadnic (neotočeného) UI */
const pt = e => ROT === 90 ? [innerHeight - e.clientY, e.clientX] : ROT === 270 ? [e.clientY, innerWidth - e.clientX] : [e.clientX, e.clientY];
function rectOf(el) {
  const r = el.getBoundingClientRect(), a = pt({ clientX: r.left, clientY: r.top }), b = pt({ clientX: r.right, clientY: r.bottom });
  return { left: Math.min(a[0], b[0]), top: Math.min(a[1], b[1]), width: Math.abs(a[0] - b[0]), height: Math.abs(a[1] - b[1]) };
}
/* rámeček ze souřadnic snímku do orientace telefonu (horní roh stránky = horní roh telefonu) */
const devQ = q => !q ? q : ROT === 90 ? [q[3], q[0], q[1], q[2]] : ROT === 270 ? [q[1], q[2], q[3], q[0]] : q;

const urlOf = blob => { if (!S.urls.has(blob)) S.urls.set(blob, URL.createObjectURL(blob)); return S.urls.get(blob); };

/* ------------------------------------------------------------------ úložiště (IndexedDB) */
const DB = {
  db: null,
  open() {
    return this.db ??= new Promise((res, rej) => {
      const r = indexedDB.open('pdf-skener', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    const db = await this.open();
    return new Promise((res, rej) => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  },
  async set(k, v) {
    const db = await this.open();
    return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }
};
let saveT;
function save() { clearTimeout(saveT); saveT = setTimeout(() => DB.set('doc', S.doc).catch(() => {}), 300); }
function defaultName() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `Sken ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

/* ------------------------------------------------------------------ OpenCV */
const cvReady = new Promise(res => {
  const t = setInterval(() => {
    if (window.cv && window.cv.Mat && window.cv.imread) { clearInterval(t); S.cvReady = true; res(); }
  }, 100);
});

/* ------------------------------------------------------------------ kamera a blesk */
async function startCamera() {
  if (S.stream) { runLoop(); return; }
  status('Spouštím kameru…');
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
    });
  } catch (e) {
    S.stream = null;
    status(location.protocol === 'https:' || location.hostname === 'localhost'
      ? 'Kamera není povolená — povol ji v nastavení prohlížeče.'
      : 'Kamera potřebuje HTTPS adresu.');
    return;
  }
  S.track = S.stream.getVideoTracks()[0];
  const v = $('video'); v.srcObject = S.stream;
  try { await v.play(); } catch {}
  try { await S.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch {}
  await sleep(300);
  const caps = S.track.getCapabilities?.() || {};
  // některé prohlížeče svítilnu neohlásí v capabilities — zkusíme ji krátce zapnout a vypnout
  S.torch = !!caps.torch;
  if (!S.torch && navigator.mediaDevices.getSupportedConstraints?.().torch) {
    try { await S.track.applyConstraints({ advanced: [{ torch: true }] }); S.torch = S.track.getSettings?.().torch === true;
          await S.track.applyConstraints({ advanced: [{ torch: false }] }); } catch {}
  }
  S.torchOn = false;
  updateFlashBtn();
  if (S.flash === 'on') setTorch(true);
  runLoop();
}
function stopCamera() {
  clearTimeout(S.loop); S.loop = null; cancelCount();
  if (S.stream) { S.stream.getTracks().forEach(t => t.stop()); S.stream = null; S.track = null; }
}
async function setTorch(on) {
  if (!S.torch || !S.track || S.torchOn === on) return S.torchOn === on;
  S.torchOn = on; $('btnFlash').classList.toggle('lit', on);
  try { await S.track.applyConstraints({ advanced: [{ torch: on }] }); return true; }
  catch { S.torchOn = false; $('btnFlash').classList.remove('lit'); return false; }
}
const FLASH_SVG = {
  auto: '<svg viewBox="0 0 24 24"><path d="M13 2 5 13h6l-1 9 8-11h-6z"/></svg>',
  on: '<svg viewBox="0 0 24 24"><path d="M13 2 5 13h6l-1 9 8-11h-6z" fill="#ffd84d" stroke="#ffd84d"/></svg>',
  off: '<svg viewBox="0 0 24 24"><path d="M13 2 5 13h6l-1 9 8-11h-6zM3 3l18 18"/></svg>'
};
function updateFlashBtn() {
  const b = $('btnFlash');
  $('flashIcon').innerHTML = FLASH_SVG[S.flash];
  $('flashLbl').textContent = { auto: 'Auto', on: 'Zap', off: 'Vyp' }[S.flash];
  b.classList.toggle('off', S.flash === 'off');
}

/* ------------------------------------------------------------------ detekce dokumentu */
const detCanvas = document.createElement('canvas');
const detCtx = detCanvas.getContext('2d', { willReadFrequently: true });

function orderPts(p) {
  const s = p.map(q => q[0] + q[1]), d = p.map(q => q[0] - q[1]);
  const i = a => a.indexOf(Math.min(...a)), j = a => a.indexOf(Math.max(...a));
  return [p[i(s)], p[j(d)], p[j(s)], p[i(d)]];   // TL, TR, BR, BL
}
function polyArea(p) {
  let a = 0; for (let k = 0; k < 4; k++) { const [x1, y1] = p[k], [x2, y2] = p[(k + 1) % 4]; a += x1 * y2 - x2 * y1; }
  return Math.abs(a) / 2;
}
function goodAngles(p) {
  for (let k = 0; k < 4; k++) {
    const a = p[(k + 3) % 4], b = p[k], c = p[(k + 1) % 4];
    const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
    const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
    if (ang < 50 || ang > 130) return false;
  }
  return true;
}
/* Z kontury zkusí udělat čtyřúhelník. */
function contourToQuad(c) {
  const peri = cv.arcLength(c, true);
  const tryApprox = (src) => {
    for (const eps of [0.02, 0.03, 0.045, 0.06, 0.08]) {
      const ap = new cv.Mat();
      cv.approxPolyDP(src, ap, eps * peri, true);
      if (ap.rows === 4 && cv.isContourConvex(ap)) {
        const d = ap.data32S, pts = [[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]];
        ap.delete(); return pts;
      }
      const n = ap.rows; ap.delete();
      if (n < 4) break;
    }
    return null;
  };
  let q = tryApprox(c);
  if (!q) { const h = new cv.Mat(); cv.convexHull(c, h, false, true); q = tryApprox(h); h.delete(); }
  return q;
}
/* Hlavní detekce: vrací 4 rohy v pixelech vstupní matice, nebo null.
   Kandidáty hledá několika způsoby (hrany bez textu, jas, „bělost“ papíru) a každého
   ohodnotí: jak dobře jeho 4 strany leží na skutečných hranách, kontrast papír/okolí,
   pravoúhlost a velikost. Vyhrává nejlépe sedící stránka, ne největší plocha. */
function findQuad(rgba, hint) {
  const W = rgba.cols, H = rgba.rows, A = W * H;
  const mats = [];
  const M = () => { const m = new cv.Mat(); mats.push(m); return m; };
  const gray = M(), clean = M(), blur = M(), e1 = M(), e2 = M(), edgeMap = M(), bin = M(), rgb = M(), hsv = M(), white = M();
  const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)); mats.push(k3);
  const kt = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(Math.round(Math.max(W, H) / 50)), odd(Math.round(Math.max(W, H) / 50)))); mats.push(kt);
  const cands = [];
  const collect = (src, mode) => {
    const cs = new cv.MatVector(), hi = new cv.Mat();
    cv.findContours(src, cs, hi, mode, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      if (cv.contourArea(c) > A * 0.08) { const q = contourToQuad(c); if (q) cands.push(orderPts(q)); }
      c.delete();
    }
    cs.delete(); hi.delete();
  };
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    // „vymazání“ textu: morfologické uzavření zalije tmavá písmena bílou, okraj papíru zůstane
    cv.morphologyEx(gray, clean, cv.MORPH_CLOSE, kt);
    cv.GaussianBlur(clean, blur, new cv.Size(5, 5), 0);
    // 1) hrany — citlivější a přísnější průchod
    cv.Canny(blur, e1, 20, 60);
    cv.Canny(blur, e2, 50, 140);
    cv.bitwise_or(e1, e2, edgeMap);
    cv.dilate(e1, e1, k3, new cv.Point(-1, -1), 2); collect(e1, cv.RETR_LIST);
    cv.dilate(e2, e2, k3, new cv.Point(-1, -1), 2); collect(e2, cv.RETR_LIST);
    // 2) jas (Otsu na očištěném obrazu)
    cv.threshold(blur, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
    collect(bin, cv.RETR_EXTERNAL);
    // 3) bělost papíru: světlé a nebarevné (V − S)
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const ch = new cv.MatVector(); cv.split(hsv, ch);
    const s = ch.get(1), v = ch.get(2);
    cv.subtract(v, s, white); s.delete(); v.delete(); ch.delete();
    cv.morphologyEx(white, white, cv.MORPH_CLOSE, kt);
    cv.GaussianBlur(white, white, new cv.Size(5, 5), 0);
    cv.threshold(white, white, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(white, white, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
    collect(white, cv.RETR_EXTERNAL);

    // hodnocení kandidátů
    const ed = edgeMap.data, gd = blur.data;
    let best = null, bestS = 0;
    for (const c of cands) {
      // přicvaknout kandidáta na skutečné hrany: hrubě, pak jemně
      const o = refineQuad(refineQuad(c, ed, W, H, 0.035), ed, W, H, 0.012);
      let sc = scoreQuad(o, ed, gd, W, H);
      // hystereze: kandidát blízko předchozího rámečku má přednost → rámeček „neskáče“
      if (sc && hint && quadMove(o.map(([x, y]) => [x / W, y / H]), hint) < 0.04) sc *= 1.35;
      if (sc > bestS) { bestS = sc; best = o; }
    }
    return bestS > 0 ? best.map(([x, y]) => [Math.max(0, Math.min(W - 1, x)), Math.max(0, Math.min(H - 1, y))]) : null;
  } finally { mats.forEach(m => m.delete()); }
}
/* Pro každou stranu hledá kolmo (±tol px) nejbližší hranu. Vrací skóre a body hran pro doladění. */
function sideHits(o, ed, W, H, tol) {
  const cx = (o[0][0] + o[1][0] + o[2][0] + o[3][0]) / 4, cy = (o[0][1] + o[1][1] + o[2][1] + o[3][1]) / 4;
  const N = 40, sides = [];
  for (let k = 0; k < 4; k++) {
    const a = o[k], b = o[(k + 1) % 4], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((mx + nx - cx) ** 2 + (my + ny - cy) ** 2 < (mx - cx) ** 2 + (my - cy) ** 2) { nx = -nx; ny = -ny; }
    const pts = []; let n = 0;
    for (let i = 3; i < N - 3; i++) {
      const t = i / (N - 1), x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      n++;
      for (let dd = 0; dd <= tol; dd++) {
        let hit = null;
        for (const sg of dd ? [1, -1] : [1]) {
          const xi = Math.round(x + nx * dd * sg), yi = Math.round(y + ny * dd * sg);
          if (xi >= 0 && yi >= 0 && xi < W && yi < H && ed[yi * W + xi]) { hit = [xi, yi]; break; }
        }
        if (hit) { pts.push(hit); break; }
      }
    }
    sides.push({ f: n ? pts.length / n : 0, pts, nx, ny, n });
  }
  return sides;
}
/* proloží přímku body (PCA) a vrátí [bod, směr] */
function fitLine(pts) {
  let mx = 0, my = 0; for (const [x, y] of pts) { mx += x; my += y; } mx /= pts.length; my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0; for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); syy += (y - my) ** 2; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return [[mx, my], [Math.cos(th), Math.sin(th)]];
}
function intersect([p, d], [q, e]) {
  const den = d[0] * e[1] - d[1] * e[0]; if (Math.abs(den) < 1e-6) return null;
  const t = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / den;
  return [p[0] + d[0] * t, p[1] + d[1] * t];
}
/* doladění rohů: každou stranu nahradí přímkou proloženou skutečnými body hrany */
function refineQuad(o, ed, W, H, tolF = 0.015) {
  const tol = Math.max(3, Math.round(Math.max(W, H) * tolF));
  const sides = sideHits(o, ed, W, H, tol);
  if (sides.some(s => s.pts.length < 6)) return o;
  const L = sides.map(s => fitLine(s.pts));
  const r = [];
  for (let k = 0; k < 4; k++) {          // roh k leží mezi stranou k-1 a k
    const p = intersect(L[(k + 3) % 4], L[k]);
    if (!p || Math.hypot(p[0] - o[k][0], p[1] - o[k][1]) > Math.max(W, H) * 0.08) return o;
    r.push([Math.max(-W * 0.02, Math.min(W * 1.02, p[0])), Math.max(-H * 0.02, Math.min(H * 1.02, p[1]))]);
  }
  return goodAngles(r) ? r : o;
}
function scoreQuad(o, ed, gd, W, H) {
  const area = polyArea(o) / (W * H);
  if (area < 0.08 || area > 0.97 || !goodAngles(o)) return 0;
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const s1 = (d(o[0], o[1]) + d(o[3], o[2])) / 2, s2 = (d(o[0], o[3]) + d(o[1], o[2])) / 2;
  if (Math.max(s1, s2) / Math.max(1, Math.min(s1, s2)) > 3.2) return 0;
  // opačné strany by měly mít podobnou délku (papír, ne libovolný lichoběžník)
  const par = Math.min(d(o[0], o[1]), d(o[3], o[2])) / Math.max(d(o[0], o[1]), d(o[3], o[2])) *
              Math.min(d(o[0], o[3]), d(o[1], o[2])) / Math.max(d(o[0], o[3]), d(o[1], o[2]));
  if (par < 0.35) return 0;
  const tol = Math.max(3, Math.round(Math.max(W, H) * 0.012));
  const sides = sideHits(o, ed, W, H, tol);
  const edgeFrac = sides.reduce((s, x) => s + x.f, 0) / 4, minSide = Math.min(...sides.map(x => x.f));
  // kontrast papír / okolí a podíl strany mimo záběr
  const off = Math.max(3, Math.round(Math.max(W, H) * 0.015));
  let inS = 0, inN = 0, outS = 0, outN = 0, oob = 0, tot = 0;
  for (let k = 0; k < 4; k++) {
    const a = o[k], b = o[(k + 1) % 4], { nx, ny } = sides[k];
    for (let i = 2; i < 18; i++) {
      const t = i / 19, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t; tot++;
      const ix = Math.round(x - nx * off), iy = Math.round(y - ny * off), ox = Math.round(x + nx * off), oy = Math.round(y + ny * off);
      if (ix >= 0 && iy >= 0 && ix < W && iy < H) { inS += gd[iy * W + ix]; inN++; }
      if (ox >= 0 && oy >= 0 && ox < W && oy < H) { outS += gd[oy * W + ox]; outN++; } else oob++;
    }
  }
  const contrast = inN && outN ? (inS / inN - outS / outN) / 255 : 0;
  const oobFrac = oob / tot;
  if (edgeFrac < 0.5 || minSide < 0.25) return 0;            // strany musí opravdu ležet na hranách
  // uvnitř má být jen papír: na obraze bez textu je stránka souvisle světlá,
  // tmavé místo uvnitř rámečku = zabraný kus okolí (stůl, černá podložka)
  const vals = [];
  for (let j = 0; j < 12; j++) for (let i = 0; i < 12; i++) {
    const u = 0.05 + 0.9 * i / 11, v = 0.05 + 0.9 * j / 11;
    const tx = o[0][0] + (o[1][0] - o[0][0]) * u, ty = o[0][1] + (o[1][1] - o[0][1]) * u;
    const bx = o[3][0] + (o[2][0] - o[3][0]) * u, by = o[3][1] + (o[2][1] - o[3][1]) * u;
    const x = Math.round(tx + (bx - tx) * v), y = Math.round(ty + (by - ty) * v);
    if (x >= 0 && y >= 0 && x < W && y < H) vals.push(gd[y * W + x]);
  }
  vals.sort((a, b) => a - b);
  const ref = vals[Math.floor(vals.length * 0.8)] || 1;
  const darkFrac = vals.filter(v => v < ref * 0.6).length / (vals.length || 1);
  if (darkFrac > 0.3) return 0;
  const bookBoost = S.book && s1 > s2 * 1.1 ? 1.5 : 1;
  return bookBoost * (1 - darkFrac) ** 3 * edgeFrac ** 2 * (0.5 + minSide) * (1 + 2.5 * Math.max(-0.15, contrast)) *
         Math.sqrt(area) * (1 - 0.7 * oobFrac) * (0.6 + 0.4 * par);
}
/* Detekce na libovolném plátně / obrázku → normalizované rohy (0..1) */
function detectOn(source, sw, sh, hint) {
  const sc = Math.min(1, 800 / Math.max(sw, sh));
  const c = document.createElement('canvas'); c.width = Math.round(sw * sc); c.height = Math.round(sh * sc);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  const m = cv.imread(c);
  try { const q = findQuad(m, hint); return q && q.map(([x, y]) => [x / c.width, y / c.height]); }
  finally { m.delete(); }
}

/* malá „otisková“ miniatura snímku, pro poznání otočené stránky */
function thumbOf(img, w, h) {
  const out = new Float32Array(16 * 16);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const i = ((Math.floor((y + .5) * h / 16) * w) + Math.floor((x + .5) * w / 16)) * 4;
    out[y * 16 + x] = img[i] * .3 + img[i + 1] * .59 + img[i + 2] * .11;
  }
  return out;
}
const thumbDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const quadMove = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
/* ---------- otisk stránky: pozná už naskenovanou stránku ----------
   Stránku vyrovná do malého obrázku 60×80, odstraní osvětlení (stín, blesk)
   a nechá jen rozložení textu. Dvě fotky téže stránky mají vysokou korelaci,
   jiná stránka (i se stejným řádkováním) nízkou. */
const FPW = 60, FPH = 80, DUP_T = 0.45;
function fingerprint(rgba, quad) {
  const W = rgba.cols, H = rgba.rows, k = 3;
  const s = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flatMap(([x, y]) => [x * W, y * H]));
  const t = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, FPW * k, 0, FPW * k, FPH * k, 0, FPH * k]);
  const M = cv.getPerspectiveTransform(s, t), w = new cv.Mat(), g = new cv.Mat(), sm = new cv.Mat(), bg = new cv.Mat();
  try {
    cv.warpPerspective(rgba, w, M, new cv.Size(FPW * k, FPH * k), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    cv.cvtColor(w, g, cv.COLOR_RGBA2GRAY);
    cv.resize(g, sm, new cv.Size(FPW, FPH), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(sm, bg, new cv.Size(0, 0), 6);          // osvětlení = velmi rozmazaný obraz
    const a = sm.data, b = bg.data, out = new Float32Array(FPW * FPH);
    for (let i = 0; i < out.length; i++) out[i] = a[i] - b[i];
    // pryč s tím, co mají všechny stránky společné: řádková mřížka (průměr řádku)
    // a svislé pruhy — okraje, stín hřbetu (průměr sloupce). Zůstane rozmístění slov.
    for (let y = 0; y < FPH; y++) { let m = 0; for (let x = 0; x < FPW; x++) m += out[y * FPW + x]; m /= FPW; for (let x = 0; x < FPW; x++) out[y * FPW + x] -= m; }
    for (let x = 0; x < FPW; x++) { let m = 0; for (let y = 0; y < FPH; y++) m += out[y * FPW + x]; m /= FPH; for (let y = 0; y < FPH; y++) out[y * FPW + x] -= m; }
    let n = 0; for (let i = 0; i < out.length; i++) n += out[i] * out[i];
    if (Math.sqrt(n / out.length) < 2.5) return null;   // prázdná stránka: nic k porovnání
    n = Math.sqrt(n) || 1; for (let i = 0; i < out.length; i++) out[i] /= n;
    return out;
  } finally { [s, t, M, w, g, sm, bg].forEach(m => m.delete()); }
}
/* normalizovaná korelace s tolerancí posunu ±2 px */
function fpSim(a, b) {
  let best = -1;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    let sab = 0, saa = 0, sbb = 0;
    for (let y = Math.max(0, -dy); y < Math.min(FPH, FPH - dy); y++) {
      const ro = y * FPW, rb = (y + dy) * FPW;
      for (let x = Math.max(0, -dx); x < Math.min(FPW, FPW - dx); x++) {
        const va = a[ro + x], vb = b[rb + x + dx];
        sab += va * vb; saa += va * va; sbb += vb * vb;
      }
    }
    const c = sab / (Math.sqrt(saa * sbb) || 1);
    if (c > best) best = c;
  }
  return best;
}
/* je tahle stránka už v dokumentu? (porovná s posledními 30 stránkami) */
function fpFromCanvas(c, quad) {
  const sc = Math.min(1, 640 / Math.max(c.width, c.height));
  const t = document.createElement('canvas'); t.width = Math.round(c.width * sc); t.height = Math.round(c.height * sc);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  const m = cv.imread(t); try { return fingerprint(m, quad); } finally { m.delete(); }
}
/* ---------- režim kniha ---------- */
const isSpread = q => {   // dvoustrana = rámeček výrazně širší než vyšší
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return (d(q[0], q[1]) + d(q[3], q[2])) > 1.1 * (d(q[0], q[3]) + d(q[1], q[2]));
};
/* najde hřbet knihy: nejtmavší svislý pruh mezi 35 a 65 % šířky (stín v ohybu) */
function gutterPos(c, q) {
  const sc = Math.min(1, 900 / Math.max(c.width, c.height));
  const t = document.createElement('canvas'); t.width = Math.round(c.width * sc); t.height = Math.round(c.height * sc);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  const src = cv.imread(t), dst = new cv.Mat(), g = new cv.Mat();
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const W = 400, H = Math.max(80, Math.round(W * (d(q[0], q[3]) + d(q[1], q[2])) * t.height / ((d(q[0], q[1]) + d(q[3], q[2])) * t.width)));
  const sM = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap(([x, y]) => [x * t.width, y * t.height]));
  const tM = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W, 0, W, H, 0, H]);
  const M = cv.getPerspectiveTransform(sM, tM), k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
  try {
    cv.warpPerspective(src, dst, M, new cv.Size(W, H));
    cv.cvtColor(dst, g, cv.COLOR_RGBA2GRAY);
    cv.morphologyEx(g, g, cv.MORPH_CLOSE, k);          // smazat text, zůstane papír a stín hřbetu
    const col = new Float32Array(W), y0 = Math.round(H * .12), y1 = Math.round(H * .88), px = g.data;
    for (let x = 0; x < W; x++) { let sum = 0; for (let y = y0; y < y1; y++) sum += px[y * W + x]; col[x] = sum / (y1 - y0); }
    const sm = col.map((_, x) => { let a = 0, n = 0; for (let i = -3; i <= 3; i++) if (col[x + i] !== undefined) { a += col[x + i]; n++; } return a / n; });
    let bx = W / 2, bv = Infinity;
    for (let x = Math.round(W * .35); x <= Math.round(W * .65); x++) if (sm[x] < bv) { bv = sm[x]; bx = x; }
    const ref = [...sm.slice(Math.round(W * .2), Math.round(W * .8))].sort((a, b) => a - b)[Math.round(W * .3)];
    return ref - bv > 6 ? bx / W : 0.5;               // žádný zřetelný stín → střed
  } finally { [src, dst, g, sM, tM, M, k].forEach(m => m.delete()); }
}
function splitSpread(c, q) {
  const g = gutterPos(c, q), L = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const top = L(q[0], q[1], g), bot = L(q[3], q[2], g);
  return [[q[0], top, bot, q[3]], [top, q[1], q[2], bot]];
}
/* uloží snímek: v režimu kniha jako dvě stránky (levá, pravá), jinak jednu */
async function storeShot(c, blob, q) {
  const fp = S.cvReady ? fpFromCanvas(c, q) : null;
  if (S.book && S.retakeIdx < 0 && S.cvReady && isSpread(q)) {
    const [qL, qR] = splitSpread(c, q), [hL, hR] = halves(q);
    await addPage(blob, c.width, c.height, qL, fpFromCanvas(c, qL), fpFromCanvas(c, hL), true);
    await addPage(blob, c.width, c.height, qR, fpFromCanvas(c, qR), fpFromCanvas(c, hR));
  } else await addPage(blob, c.width, c.height, q, fp, S.book ? fp : null);
}

const halves = q => { const L = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const t = L(q[0], q[1], .5), b = L(q[3], q[2], .5); return [[q[0], t, b, q[3]], [t, q[1], q[2], b]]; };
function isDuplicate(fp, book = S.book) {
  // kniha: fp = [levá, pravá] → stejná dvoustrana, jen když sedí obě poloviny
  if (Array.isArray(fp)) return fp.every(f => f && isDuplicate(f, true)) && fp.some(Boolean);
  if (!fp) return false;
  const pages = S.doc.pages;
  for (let i = pages.length - 1, n = 0; i >= 0 && n < 30; i--, n++) {
    if (i === S.retakeIdx) continue;
    const pf = book ? pages[i].fpBook : pages[i].fp;
    if (pf && pf.length === fp.length && fpSim(fp, pf) > DUP_T) return true;
  }
  return false;
}


/* ---------- pevný rámeček A4 / A5 ---------- */
function fixedQuad() {
  const v = $('video'), svg = $('overlay'), cw = svg.clientWidth, ch = svg.clientHeight, vw = v.videoWidth, vh = v.videoHeight;
  if (!cw || !ch || !vw || !vh) return null;
  const dw = ROT ? ch : cw, dh = ROT ? cw : ch;           // rozměry v orientaci telefonu
  const top = 126, bot = 168, availH = dh - top - bot, availW = dw - 30;
  let fw = Math.min(availW, availH / Math.SQRT2);
  if (S.fmt === 'a5') fw *= Math.SQRT1_2;                   // A5 = poloviční plocha A4
  const fh = fw * Math.SQRT2, cx = dw / 2, cy = top + availH / 2;
  const D = [[cx - fw / 2, cy - fh / 2], [cx + fw / 2, cy - fh / 2], [cx + fw / 2, cy + fh / 2], [cx - fw / 2, cy + fh / 2]];
  const toScr = ([x, y]) => ROT === 90 ? [y, ch - x] : ROT === 270 ? [cw - y, x] : [x, y];
  const s = Math.max(cw / vw, ch / vh), ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2;
  return orderPts(D.map(toScr).map(([x, y]) => [(x - ox) / (vw * s), (y - oy) / (vh * s)]));
}
/* leží v rámečku papír? (světlejší než okolí / dost světlý) */
function paperIn(id, q) {
  const W = id.width, H = id.height, d = id.data;
  const g = (x, y) => { if (x < 0 || y < 0 || x >= 1 || y >= 1) return null; const i = (Math.floor(y * H) * W + Math.floor(x * W)) * 4; return d[i] * .3 + d[i + 1] * .59 + d[i + 2] * .11; };
  const bil = (Q, u, v) => { const t = [Q[0][0] + (Q[1][0] - Q[0][0]) * u, Q[0][1] + (Q[1][1] - Q[0][1]) * u], b = [Q[3][0] + (Q[2][0] - Q[3][0]) * u, Q[3][1] + (Q[2][1] - Q[3][1]) * u]; return [t[0] + (b[0] - t[0]) * v, t[1] + (b[1] - t[1]) * v]; };
  const inn = [], out = [];
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) { const v = g(...bil(q, .1 + .8 * i / 7, .1 + .8 * j / 7)); if (v != null) inn.push(v); }
  const cx = q.reduce((a, p) => a + p[0], 0) / 4, cy = q.reduce((a, p) => a + p[1], 0) / 4;
  const E = q.map(([x, y]) => [cx + (x - cx) * 1.2, cy + (y - cy) * 1.2]);
  for (let i = 0; i < 16; i++) { const t = i / 16; for (const [u, v] of [[t, 0], [1, t], [1 - t, 1], [0, 1 - t]]) { const val = g(...bil(E, u, v)); if (val != null) out.push(val); } }
  const med = a => a.length ? a.sort((x, y) => x - y)[a.length >> 1] : null;
  const mi = med(inn), mo = med(out);
  return mi > 95 && (mo == null || mi > mo * 1.3 || mi > 165);
}
/* pohyb v záběru: 1 − korelace malých náhledů (nezávisí na jasu → nevadí rozsvícení blesku) */
function motionOf(a, b) {
  if (!b) return 1;
  let ma = 0, mb = 0; for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; } ma /= a.length; mb /= a.length;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
  return aa < 1e-6 || bb < 1e-6 ? 0 : 1 - ab / Math.sqrt(aa * bb);
}

function runLoop() {
  clearTimeout(S.loop);
  const tick = () => {
    const t0 = performance.now();
    if ($('cam').classList.contains('active')) { try { detectTick(); } catch (e) { console.error(e); } }
    S.loop = setTimeout(tick, Math.max(10, DETECT_MS - (performance.now() - t0)));
  };
  tick();
}
function detectTick() {
  const v = $('video');
  if (!S.stream || v.readyState < 2 || !v.videoWidth) return;
  if (!S.cvReady) { status('Načítám rozpoznávání stránek…'); return; }
  if (S.capturing) return;
  const vw = v.videoWidth, vh = v.videoHeight, sc = DETECT_W / Math.max(vw, vh);
  detCanvas.width = Math.round(vw * sc); detCanvas.height = Math.round(vh * sc);
  detCtx.drawImage(v, 0, 0, detCanvas.width, detCanvas.height);
  const id = detCtx.getImageData(0, 0, detCanvas.width, detCanvas.height);
  if (S.fmt) {
    const fq = fixedQuad(); if (!fq) return;
    const paper = paperIn(id, fq), th = thumbOf(id.data, id.width, id.height);
    let fpx = null;
    if (paper && S.doc.pages.length && (S.stable >= STABLE_FRAMES - 2 || !S.armed)) {
      const mm = cv.matFromImageData(id); try { fpx = fingerprint(mm, devQ(fq)); } finally { mm.delete(); }
    }
    const motion = motionOf(th, S.prevTh); S.prevTh = th;
    handleDetection(paper ? fq : null, th, fpx, motion);
    drawQuad(fq); $('quad').classList.toggle('empty', !paper);
    return;
  }
  const m = cv.matFromImageData(id);
  let q, fp = null;
  try {
    q = findQuad(m, S.smooth);
    // otisk jen když je co porovnávat a blíží se focení
    if (q && S.doc.pages.length && (S.stable >= STABLE_FRAMES - 2 || !S.armed))
    { const qn = devQ(q.map(([x, y]) => [x / detCanvas.width, y / detCanvas.height]));
      fp = S.book && isSpread(qn) ? halves(qn).map(h => fingerprint(m, h)) : fingerprint(m, qn); }
  } finally { m.delete(); }
  const th = thumbOf(id.data, id.width, id.height);
  const raw = q && q.map(([x, y]) => [x / detCanvas.width, y / detCanvas.height]);
  handleDetection(raw, th, fp);
}

function handleDetection(raw, th, fp, motion = null) {
  // re-arm po vyfocení: stránka se změnila / zmizela / pohnula
  S.lost = raw ? 0 : S.lost + 1;
  if (!S.armed) {
    const changed = (S.refThumb && thumbDiff(th, S.refThumb) > 14) ||
                    (raw && S.refQuad && quadMove(raw, S.refQuad) > 0.08);
    // nový obsah (otisk se neshoduje s žádnou vyfocenou stránkou) = otočený list
    const hasFp = Array.isArray(fp) ? fp.some(Boolean) : !!fp;
    const fresh = hasFp && !isDuplicate(fp);
    if (fresh || changed || S.lost > 6) { S.armed = true; S.stable = 0; }
  }

  if (!raw && S.smooth && S.lost <= GRACE) return;   // krátký výpadek detekce: nic neresetovat
  if (!raw) {
    S.stable = 0; S.prevRaw = null; cancelCount();
    if (S.lost > 3) { S.smooth = null; drawQuad(null); }
    status(S.fmt ? `Polož stránku do rámečku ${S.fmt.toUpperCase()}` : S.auto ? (S.lost > 15 ? 'Ať je vidět celá stránka i s okraji' : 'Hledám dokument…') : 'Ruční režim — stiskni spoušť');
    return;
  }
  const move = S.smooth ? quadMove(raw, S.smooth) : 1;
  S.prevRaw = raw;
  S.smooth = S.smooth && move < 0.08 ? S.smooth.map((p, i) => [p[0] * .5 + raw[i][0] * .5, p[1] * .5 + raw[i][1] * .5]) : raw;
  S.quad = S.smooth;
  drawQuad(S.smooth);

  if (!S.auto) { status('Ruční režim — stiskni spoušť'); return; }
  if (!S.armed) { status('Otoč stránku nebo vlož další dokument'); return; }
  const area = polyArea(raw);
  if (!S.fmt && area < 0.22) { S.stable = 0; cancelCount(); status('Přibliž telefon k dokumentu'); return; }

  const still = motion != null ? motion < (S.counting ? 0.08 : 0.02) : move < (S.counting ? MOVE_TOL * 1.6 : MOVE_TOL);
  if (still) S.stable++;
  else { S.stable = 0; cancelCount(); }

  // stejná stránka jako už vyfocená → čekat na otočení listu
  const dup = fp ? isDuplicate(fp) : (S.doc.pages.length > 0 && S.stable >= STABLE_FRAMES - 1 && S.dup);
  if (fp) S.dup = dup;
  $('quad').classList.toggle('dup', !!dup);
  if (dup) { cancelCount(); status('Tahle stránka už je naskenovaná — otoč list'); return; }

  if (S.counting) {
    const el = performance.now() - S.countT0;
    $('count').textContent = el < COUNT_MS / 2 ? '2' : '1';
    status('Drž telefon v klidu…');
    if (el >= COUNT_MS) { capture(false); cancelCount(); }
  } else if (S.stable >= STABLE_FRAMES) {
    startCount();
  } else status(S.stable > 1 || S.fmt ? 'Drž telefon v klidu' : 'Rozpoznávám okraje…');
}
function startCount() {
  S.counting = true; S.countT0 = performance.now();
  if (S.flash !== 'off') setTorch(true);   // rozsvítit už při odpočtu, ať se expozice ustálí
  $('shutter').classList.add('counting'); $('count').textContent = '2';
  const r = $('ring'), c = r.firstElementChild;
  r.classList.remove('run'); c.style.transitionDuration = '0ms'; c.style.strokeDashoffset = 226.2;
  requestAnimationFrame(() => { r.classList.add('run'); c.style.transitionDuration = COUNT_MS + 'ms'; c.style.strokeDashoffset = 0; });
  $('quad').classList.add('ready');
}
function cancelCount() {
  if (!S.counting && !$('shutter').classList.contains('counting')) return;
  S.counting = false;
  if (S.flash === 'auto' && !S.capturing) setTorch(false);
  $('shutter').classList.remove('counting'); $('count').textContent = '';
  const r = $('ring'), c = r.firstElementChild;
  r.classList.remove('run'); c.style.transitionDuration = '0ms'; c.style.strokeDashoffset = 226.2;
  $('quad').classList.remove('ready');
}
function drawQuad(q) {
  const svg = $('overlay'), v = $('video'), poly = $('quad');
  const cg = $('corners');
  if (!q || !v.videoWidth) { poly.setAttribute('points', ''); cg.innerHTML = ''; ['x1', 'y1', 'x2', 'y2'].forEach(a => $('gutter').setAttribute(a, 0)); return; }
  const cw = svg.clientWidth, ch = svg.clientHeight, vw = v.videoWidth, vh = v.videoHeight;
  const s = Math.max(cw / vw, ch / vh), ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2;
  svg.setAttribute('viewBox', `0 0 ${cw} ${ch}`);
  const pts = q.map(([x, y]) => [(ox + x * vw * s).toFixed(1), (oy + y * vh * s).toFixed(1)]);
  poly.setAttribute('points', pts.map(p => p.join(',')).join(' '));
  cg.innerHTML = pts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="7"/>`).join('');
  poly.classList.toggle('fixed', !!S.fmt);
  const dq = devQ(q), P = dq.map(([x, y]) => [ox + x * vw * s, oy + y * vh * s]);
  const gl = $('gutter'), sp = S.book && !S.fmt && isSpread(dq);
  gl.setAttribute('x1', sp ? (P[0][0] + P[1][0]) / 2 : 0); gl.setAttribute('y1', sp ? (P[0][1] + P[1][1]) / 2 : 0);
  gl.setAttribute('x2', sp ? (P[3][0] + P[2][0]) / 2 : 0); gl.setAttribute('y2', sp ? (P[3][1] + P[2][1]) / 2 : 0);
}

/* ------------------------------------------------------------------ focení */
async function capture(manual) {
  const v = $('video');
  if (S.capturing || !S.stream || !v.videoWidth) return;
  S.capturing = true;
  try {
    // blesk: zapne se při KAŽDÉM focení (pokud není vypnutý); během odpočtu už svítí
    const useFlash = S.flash !== 'off' && S.torch;
    if (useFlash) {
      const wasOn = S.torchOn;
      await setTorch(true);
      await sleep(wasOn ? 120 : 700);   // čas na doostření a expozici se světlem
    }
    const vw = v.videoWidth, vh = v.videoHeight, sc = Math.min(1, ORIG_MAX / Math.max(vw, vh));
    const c = document.createElement('canvas'); c.width = Math.round(vw * sc); c.height = Math.round(vh * sc);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    if (useFlash && S.flash === 'auto') setTorch(false);
    const fx = $('flashFx'); fx.style.opacity = .85; setTimeout(() => fx.style.opacity = 0, 120);
    navigator.vibrate?.(35);

    // přesná detekce na plném snímku, jinak poslední z náhledu, jinak celý snímek
    let q = S.fmt ? (fixedQuad() || S.quad) : S.cvReady ? detectOn(c, c.width, c.height, S.quad) : null;
    if (!S.fmt && S.quad && (!q || quadMove(q, S.quad) > 0.05)) q = S.quad;
    if (!q) q = [[.04, .04], [.96, .04], [.96, .96], [.04, .96]];

    S.refThumb = (() => { const id = detCtx.getImageData(0, 0, detCanvas.width, detCanvas.height); return thumbOf(id.data, id.width, id.height); })();
    S.refQuad = S.quad; S.armed = false; S.stable = 0; S.lost = 0;

    const blob = await canvasBlob(c, .9);
    S.shotSize = S.fmt || null;
    try { await storeShot(c, blob, devQ(q)); } finally { S.shotSize = null; }
    if (S.retakeIdx >= 0) { S.retakeIdx = -1; show('pages'); renderPages(); }
  } catch (e) {
    console.error(e); toast('Focení se nepovedlo: ' + e.message);
  } finally { S.capturing = false; }
}
const canvasBlob = (c, q = .88) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
async function loadImg(blob) {
  const img = new Image(); img.src = urlOf(blob);
  await img.decode(); return img;
}

/* ------------------------------------------------------------------ zpracování stránky */
/* Ořez + vyrovnání perspektivy → cv.Mat RGBA */
function warpMat(img, quad, maxSide = OUT_MAX) {
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  const p = quad.map(([x, y]) => [x * W, y * H]);
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let w = Math.max(d(p[0], p[1]), d(p[3], p[2])), h = Math.max(d(p[0], p[3]), d(p[1], p[2]));
  const sc = Math.min(1, maxSide / Math.max(w, h)); w = Math.max(10, Math.round(w * sc)); h = Math.max(10, Math.round(h * sc));
  const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d').drawImage(img, 0, 0);
  const src = cv.imread(c), dst = new cv.Mat();
  const s = cv.matFromArray(4, 1, cv.CV_32FC2, p.flat());
  const t = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
  const M = cv.getPerspectiveTransform(s, t);
  cv.warpPerspective(src, dst, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
  src.delete(); s.delete(); t.delete(); M.delete();
  return dst;
}
const odd = n => (n | 1);
/* odstranění stínů a sjednocení pozadí jednoho kanálu */
function flatten(ch) {
  const small = new cv.Mat(), bg = new cv.Mat(), out = new cv.Mat();
  const f = 0.25;
  cv.resize(ch, small, new cv.Size(Math.max(8, Math.round(ch.cols * f)), Math.max(8, Math.round(ch.rows * f))), 0, 0, cv.INTER_AREA);
  const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  cv.dilate(small, small, k);
  cv.medianBlur(small, small, odd(Math.min(31, Math.round(Math.min(small.cols, small.rows) / 12))));
  cv.resize(small, bg, new cv.Size(ch.cols, ch.rows), 0, 0, cv.INTER_LINEAR);
  // out = ch / bg * 255
  ch.convertTo(out, cv.CV_32F); bg.convertTo(bg, cv.CV_32F);
  cv.divide(out, bg, out, 255);
  out.convertTo(out, cv.CV_8U);
  small.delete(); bg.delete(); k.delete();
  return out;
}
function applyFilter(src, name) {
  const dst = new cv.Mat();
  if (name === 'orig') { src.copyTo(dst); return dst; }
  if (name === 'bright') { src.convertTo(dst, -1, 1.22, 22); return dst; }
  if (name === 'auto') {
    const rgb = new cv.Mat(), chs = new cv.MatVector(), outs = new cv.MatVector();
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB); cv.split(rgb, chs);
    for (let i = 0; i < 3; i++) { const c = chs.get(i), f = flatten(c); f.convertTo(f, -1, 1.12, -12); outs.push_back(f); c.delete(); f.delete(); }
    cv.merge(outs, rgb); cv.cvtColor(rgb, dst, cv.COLOR_RGB2RGBA);
    rgb.delete(); chs.delete(); outs.delete(); return dst;
  }
  const g = new cv.Mat(); cv.cvtColor(src, g, cv.COLOR_RGBA2GRAY);
  const f = flatten(g); g.delete();
  if (name === 'gray') { f.convertTo(f, -1, 1.1, -10); cv.cvtColor(f, dst, cv.COLOR_GRAY2RGBA); f.delete(); return dst; }
  // bw
  const b = new cv.Mat();
  cv.adaptiveThreshold(f, b, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, odd(Math.max(15, Math.round(Math.min(f.cols, f.rows) / 45))), 14);
  cv.cvtColor(b, dst, cv.COLOR_GRAY2RGBA); f.delete(); b.delete(); return dst;
}
function rotateMat(m, rot) {
  if (!rot) return m;
  const r = new cv.Mat();
  cv.rotate(m, r, [0, cv.ROTATE_90_CLOCKWISE, cv.ROTATE_180, cv.ROTATE_90_COUNTERCLOCKWISE][rot]);
  m.delete(); return r;
}
/* vykreslí stránku (ořez, filtr, otočení) do plátna */
async function renderTo(canvas, page, opts = {}) {
  await cvReady;
  const img = await loadImg(page.orig);
  const w = warpMat(img, opts.quad || page.quad, opts.max || OUT_MAX);
  const f = applyFilter(w, opts.filter || page.filter); w.delete();
  const r = rotateMat(f, opts.rot ?? page.rot);
  cv.imshow(canvas, r); r.delete();
  return canvas;
}
async function renderPage(page) {
  const c = await renderTo(document.createElement('canvas'), page);
  page.out = await canvasBlob(c, .88); page.ow = c.width; page.oh = c.height;
}
async function addPage(blob, w, h, quad, fp = null, fpBook = null, quiet = false) {
  const page = { id: Date.now() + Math.random().toString(36).slice(2, 6), orig: blob, w, h, quad, filter: 'auto', rot: 0, fp, fpBook, size: S.shotSize };
  await renderPage(page);
  if (!S.doc.name) S.doc.name = defaultName();
  if (S.retakeIdx >= 0 && S.doc.pages[S.retakeIdx]) S.doc.pages.splice(S.retakeIdx, 1, page);
  else S.doc.pages.push(page);
  save(); updateCamThumb();
  if (!quiet) toast(S.lastQuiet ? `Stránky ${S.doc.pages.length - 1}–${S.doc.pages.length} uloženy` : `Stránka ${S.doc.pages.length} uložena`, 1200);
  S.lastQuiet = quiet;
}
function updateCamThumb() {
  const n = S.doc.pages.length, last = S.doc.pages[n - 1];
  $('pageCount').textContent = n; $('pageCount').classList.toggle('zero', !n);
  if (last) $('lastThumb').src = urlOf(last.out); else $('lastThumb').removeAttribute('src');
}

/* ------------------------------------------------------------------ import z galerie */
async function importFiles(files) {
  if (!files.length) return;
  busy('Zpracovávám obrázky…');
  try {
    await cvReady;
    for (const f of files) {
      const bmp = await createImageBitmap(f);
      const sc = Math.min(1, ORIG_MAX / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
      const q = detectOn(c, c.width, c.height) || [[0, 0], [1, 0], [1, 1], [0, 1]];
      await storeShot(c, await canvasBlob(c, .9), q);
    }
  } catch (e) { console.error(e); toast('Obrázek se nepodařilo načíst'); }
  busy(null);
}

/* ------------------------------------------------------------------ přehled stránek */
function renderPages() {
  const list = $('pageList'), pages = S.doc.pages;
  $('docName').value = S.doc.name || defaultName();
  $('emptyMsg').hidden = pages.length > 0;
  list.innerHTML = pages.map((p, i) => `
    <div class="pg" data-i="${i}">
      <img src="${urlOf(p.out)}" alt="Stránka ${i + 1}">
      ${i > 0 ? '<button class="mv l" data-mv="-1" aria-label="Posunout doleva">‹</button>' : ''}
      ${i < pages.length - 1 ? '<button class="mv r" data-mv="1" aria-label="Posunout doprava">›</button>' : ''}
      <span>${i + 1} / ${pages.length}</span>
    </div>`).join('');
}
$('pageList').addEventListener('click', e => {
  const card = e.target.closest('.pg'); if (!card) return;
  const i = +card.dataset.i, mv = e.target.closest('[data-mv]');
  if (mv) {
    const j = i + +mv.dataset.mv, p = S.doc.pages;
    [p[i], p[j]] = [p[j], p[i]]; save(); renderPages(); updateCamThumb(); return;
  }
  openEditor(i);
});
$('docName').addEventListener('input', e => { S.doc.name = e.target.value; save(); });

/* ------------------------------------------------------------------ editor */
async function openEditor(i) {
  S.editIdx = i; const p = S.doc.pages[i];
  S.edit = { quad: p.quad.map(q => [...q]), filter: p.filter, rot: p.rot };
  $('editTitle').textContent = `Stránka ${i + 1} / ${S.doc.pages.length}`;
  show('edit'); setCropMode(false);
  await drawEdit(); buildFilterThumbs();
}
async function drawEdit() {
  const p = S.doc.pages[S.editIdx];
  await renderTo($('editCanvas'), p, { quad: S.edit.quad, filter: S.edit.filter, rot: S.edit.rot, max: 1600 });
}
async function buildFilterThumbs() {
  const box = $('filters'), p = S.doc.pages[S.editIdx];
  box.innerHTML = FILTERS.map(([k, l]) => `<button data-f="${k}" class="${k === S.edit.filter ? 'on' : ''}"><canvas></canvas>${l}</button>`).join('');
  await cvReady;
  const img = await loadImg(p.orig);
  const base = warpMat(img, S.edit.quad, 260);
  for (const b of box.querySelectorAll('button')) {
    const m = applyFilter(base, b.dataset.f); cv.imshow(b.querySelector('canvas'), m); m.delete();
  }
  base.delete();
}
$('filters').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  S.edit.filter = b.dataset.f;
  $('filters').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  busy('Upravuji…'); await drawEdit(); busy(null);
});
document.querySelector('.tools').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const tool = b.dataset.tool;
  if (tool === 'crop') { await setCropMode(!S.crop); if (!S.crop) { busy('Ořezávám…'); await drawEdit(); await buildFilterThumbs(); busy(null); } }
  if (tool === 'rotate') { if (S.crop) setCropMode(false); S.edit.rot = (S.edit.rot + 1) % 4; await drawEdit(); }
  if (tool === 'delete') {
    if (!await ask('Smazat tuto stránku?', 'Smazat')) return;
    S.doc.pages.splice(S.editIdx, 1); save(); updateCamThumb(); show('pages'); renderPages();
  }
  if (tool === 'retake') { S.retakeIdx = S.editIdx; show('cam'); toast('Naskenuj stránku znovu'); }
});
$('editBack').onclick = () => { setCropMode(false); show('pages'); renderPages(); };
/* uloží úpravy otevřené stránky (jen když se něco změnilo) */
async function commitEdit() {
  const p = S.doc.pages[S.editIdx]; if (!p || !S.edit) return;
  const qc = JSON.stringify(p.quad) !== JSON.stringify(S.edit.quad);
  if (!qc && p.filter === S.edit.filter && p.rot === S.edit.rot) return;
  busy('Ukládám…');
  try {
    if (qc) { try { const im = await loadImg(p.orig), c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight; c.getContext('2d').drawImage(im, 0, 0); p.fp = fpFromCanvas(c, S.edit.quad); } catch {} }
    Object.assign(p, { quad: S.edit.quad.map(q => [...q]), filter: S.edit.filter, rot: S.edit.rot });
    await renderPage(p); save(); updateCamThumb();
  } finally { busy(null); }
}
$('editDone').onclick = async () => {
  await setCropMode(false);
  await commitEdit();
  show('pages'); renderPages();
};
/* přejetí prstem na další / předchozí stránku (úpravy se uloží) */
let navBusy = false;
async function goPage(dir) {
  const ec = $('editCanvas'), j = S.editIdx + dir;
  if (navBusy) return;
  if (j < 0 || j >= S.doc.pages.length) {
    ec.style.transition = 'transform .25s, opacity .25s'; ec.style.transform = ''; ec.style.opacity = '';
    toast(j < 0 ? 'Tohle je první stránka' : 'Tohle je poslední stránka', 1000); return;
  }
  navBusy = true;
  try {
    const wasCrop = !!S.crop;
    if (wasCrop) await setCropMode(false);
    await commitEdit();
    ec.style.transition = 'transform .17s ease-in, opacity .17s'; ec.style.transform = `translateX(${-dir * 70}%)`; ec.style.opacity = '0';
    await sleep(170);
    await openEditor(j);
    ec.style.transition = 'none'; ec.style.transform = `translateX(${dir * 70}%)`; ec.offsetWidth;
    ec.style.transition = 'transform .22s ease-out, opacity .22s'; ec.style.transform = ''; ec.style.opacity = '';
    await sleep(230); ec.style.transition = '';
    if (wasCrop) await setCropMode(true);
  } finally { navBusy = false; }
}
let sw = null;
$('stage').addEventListener('pointerdown', e => {
  if (S.crop || navBusy || e.target.closest('#cropLayer')) return;
  sw = { id: e.pointerId, p: pt(e), dx: 0, dy: 0 }; try { $('stage').setPointerCapture(e.pointerId); } catch {}
});
$('stage').addEventListener('pointermove', e => {
  if (!sw || e.pointerId !== sw.id) return;
  const p = pt(e); sw.dx = p[0] - sw.p[0]; sw.dy = p[1] - sw.p[1];
  if (Math.abs(sw.dx) > 6 && Math.abs(sw.dx) > Math.abs(sw.dy)) {
    const ec = $('editCanvas'); ec.style.transition = 'none';
    ec.style.transform = `translateX(${sw.dx}px)`; ec.style.opacity = 1 - Math.min(.45, Math.abs(sw.dx) / 700);
  }
});
const swEnd = e => {
  if (!sw || e.pointerId !== sw.id) return;
  const { dx, dy } = sw; sw = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > 1.3 * Math.abs(dy)) goPage(dx < 0 ? 1 : -1);
  else { const ec = $('editCanvas'); ec.style.transition = 'transform .2s, opacity .2s'; ec.style.transform = ''; ec.style.opacity = ''; }
};
$('stage').addEventListener('pointerup', swEnd);
$('stage').addEventListener('pointercancel', swEnd);

/* ruční úprava rohů: nad originálním snímkem, s přiblížením a lupou */
const V = { s: 1, tx: 0, ty: 0 };            // pohled: zvětšení a posun plátna
const ZMAX = 6;
async function setCropMode(on) {
  const layer = $('cropLayer'), btn = document.querySelector('[data-tool=crop]');
  btn.classList.toggle('on', !!on);
  $('edit').classList.toggle('cropping', !!on);
  if (!on) {
    S.crop = null; layer.hidden = true; $('loupe').hidden = true;
    layer.querySelectorAll('.handle').forEach(h => h.remove());
    V.s = 1; V.tx = V.ty = 0; applyView(); return;
  }
  S.crop = { handles: [] };
  const p = S.doc.pages[S.editIdx];
  const img = await loadImg(p.orig), ec = $('editCanvas');
  ec.width = img.naturalWidth; ec.height = img.naturalHeight; ec.getContext('2d').drawImage(img, 0, 0);
  layer.hidden = false;
  for (let k = 0; k < 4; k++) {
    const h = document.createElement('div'); h.className = 'handle'; h.dataset.k = k; layer.appendChild(h); S.crop.handles.push(h);
  }
  requestAnimationFrame(() => { fitToQuad(); });
}
/* úvodní pohled: přiblížit na stránku (s okrajem), aby se rohy daly pohodlně posouvat */
function fitToQuad() {
  const ec = $('editCanvas'), q = S.edit.quad;
  const w = ec.offsetWidth, h = ec.offsetHeight, L = $('cropLayer');
  const xs = q.map(p => p[0]), ys = q.map(p => p[1]);
  const bw = (Math.max(...xs) - Math.min(...xs)) * w, bh = (Math.max(...ys) - Math.min(...ys)) * h;
  const s = Math.max(1, Math.min(3, Math.min((L.clientWidth - 40) / (bw * 1.12), (L.clientHeight - 90) / (bh * 1.12))));
  const cx = ((Math.max(...xs) + Math.min(...xs)) / 2 - .5) * w, cy = ((Math.max(...ys) + Math.min(...ys)) / 2 - .5) * h;
  V.s = s; V.tx = -cx * s; V.ty = -cy * s - 20 * (s > 1);
  applyView();
}
function clampView() {
  const ec = $('editCanvas'), w = ec.offsetWidth, h = ec.offsetHeight;
  const mx = Math.max(0, (w * V.s - w) / 2) + 60, my = Math.max(0, (h * V.s - h) / 2) + 60;
  V.tx = Math.max(-mx, Math.min(mx, V.tx)); V.ty = Math.max(-my, Math.min(my, V.ty));
}
function applyView() {
  clampView();
  $('editCanvas').style.transform = V.s === 1 && !V.tx && !V.ty ? '' : `translate(${V.tx}px,${V.ty}px) scale(${V.s})`;
  $('zFit').textContent = V.s < 1.05 ? '1×' : V.s.toFixed(1).replace('.0', '') + '×';
  placeHandles();
}
/* přiblížit kolem bodu (px, py v souřadnicích vrstvy), bod zůstane pod prstem */
function zoomAt(ns, px, py) {
  ns = Math.max(1, Math.min(ZMAX, ns));
  const ec = $('editCanvas'), cx = ec.offsetLeft + ec.offsetWidth / 2, cy = ec.offsetTop + ec.offsetHeight / 2;
  const ux = (px - cx - V.tx) / V.s, uy = (py - cy - V.ty) / V.s;
  V.tx = px - cx - ns * ux; V.ty = py - cy - ns * uy; V.s = ns;
  if (ns === 1) V.tx = V.ty = 0;
  applyView();
}
function canvasRect() {
  const c = rectOf($('editCanvas')), l = rectOf($('cropLayer'));
  return { x: c.left - l.left, y: c.top - l.top, w: c.width, h: c.height };
}
function placeHandles() {
  if (!S.crop) return;
  const r = canvasRect(), q = S.edit.quad;
  S.crop.handles.forEach((h, k) => { h.style.left = r.x + q[k][0] * r.w + 'px'; h.style.top = r.y + q[k][1] * r.h + 'px'; });
  $('cropPoly').setAttribute('points', q.map(([x, y]) => `${r.x + x * r.w},${r.y + y * r.h}`).join(' '));
}
/* lupa: výřez originálu kolem taženého rohu, 3× větší než na obrazovce */
function drawLoupe(k, lx, ly) {
  const lp = $('loupe'), ec = $('editCanvas'), r = canvasRect(), q = S.edit.quad;
  const D = 124, dpr = Math.min(3, devicePixelRatio || 1), size = Math.round(D * dpr);
  if (lp.width !== size) { lp.width = lp.height = size; }
  lp.hidden = false;
  // lupa na opačné straně než prst
  lp.classList.toggle('right', lx < 170 && ly < 190);
  const g = lp.getContext('2d');
  const ix = q[k][0] * ec.width, iy = q[k][1] * ec.height;
  const pxPerImg = r.w / ec.width;                // obrazovkové px na pixel obrázku
  const src = D / (3 * pxPerImg);                  // velikost výřezu v px obrázku
  const sx = ix - src / 2, sy = iy - src / 2, f = size / src;
  g.fillStyle = '#111'; g.fillRect(0, 0, size, size);
  // ořezat zdrojový obdélník do hranic obrázku (Safari jinak nekreslí nic)
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(ec.width, sx + src), y1 = Math.min(ec.height, sy + src);
  if (x1 > x0 && y1 > y0) g.drawImage(ec, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * f, (y0 - sy) * f, (x1 - x0) * f, (y1 - y0) * f);
  // okolní strany rámečku
  const P = q.map(([x, y]) => [(x * ec.width - sx) * f, (y * ec.height - sy) * f]);
  g.lineWidth = 2 * dpr; g.strokeStyle = 'rgba(255,255,255,.95)'; g.shadowColor = 'rgba(0,0,0,.8)'; g.shadowBlur = 3 * dpr;
  g.beginPath(); P.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](...p)); g.closePath(); g.stroke();
  // zaměřovač
  const c = size / 2, a = 14 * dpr;
  g.shadowBlur = 0; g.lineWidth = 3.5 * dpr; g.strokeStyle = '#000';
  g.beginPath(); g.moveTo(c - a, c); g.lineTo(c + a, c); g.moveTo(c, c - a); g.lineTo(c, c + a); g.stroke();
  g.lineWidth = 1.5 * dpr; g.strokeStyle = '#fff';
  g.beginPath(); g.moveTo(c - a, c); g.lineTo(c + a, c); g.moveTo(c, c - a); g.lineTo(c, c + a); g.stroke();
}

/* gesta: roh = tažení (s lupou), jinde 1 prst = posun, 2 prsty = přiblížení, dvojklep = přiblížit/oddálit */
const ptrs = new Map();
let pinch = null, pan = null, lastTap = 0;
$('cropLayer').addEventListener('pointerdown', e => {
  if (e.target.closest('#zoomBar')) return;
  const L = rectOf($('cropLayer'));
  const h = e.target.closest('.handle');
  if (h && ptrs.size === 0) {
    e.preventDefault(); try { h.setPointerCapture(e.pointerId); } catch {}
    const k = +h.dataset.k;
    // posun mezi prstem a rohem, ať roh při chycení neskočí
    const r0 = canvasRect(), q0 = S.edit.quad[k];
    const offX = (pt(e)[0] - L.left) - (r0.x + q0[0] * r0.w), offY = (pt(e)[1] - L.top) - (r0.y + q0[1] * r0.h);
    const move = ev => {
      const r = canvasRect(), l = rectOf($('cropLayer'));
      const lx = pt(ev)[0] - l.left - offX, ly = pt(ev)[1] - l.top - offY;
      const x = Math.max(0, Math.min(1, (lx - r.x) / r.w)), y = Math.max(0, Math.min(1, (ly - r.y) / r.h));
      S.edit.quad[k] = [x, y]; placeHandles(); drawLoupe(k, lx, ly);
    };
    const up = () => {
      $('loupe').hidden = true;
      h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
    };
    h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
    move(e);
    return;
  }
  e.preventDefault();
  try { $('cropLayer').setPointerCapture(e.pointerId); } catch {}
  ptrs.set(e.pointerId, [pt(e)[0] - L.left, pt(e)[1] - L.top]);
  if (ptrs.size === 2) {
    const [a, b] = [...ptrs.values()];
    pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: V.s, m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; pan = null;
  } else if (ptrs.size === 1) {
    const now = Date.now(), p = ptrs.get(e.pointerId);
    if (now - lastTap < 300) { zoomAt(V.s > 1.5 ? 1 : 2.5, p[0], p[1]); lastTap = 0; }
    else lastTap = now;
    pan = { p, tx: V.tx, ty: V.ty };
    flick = { p0: p, last: p, t: performance.now(), multi: false };
  }
  if (ptrs.size > 1 && flick) flick.multi = true;
});
let flick = null;
$('cropLayer').addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) return;
  const L = rectOf($('cropLayer'));
  ptrs.set(e.pointerId, [pt(e)[0] - L.left, pt(e)[1] - L.top]);
  if (pinch && ptrs.size >= 2) {
    const [a, b] = [...ptrs.values()];
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    zoomAt(pinch.s * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d, m[0], m[1]);
    V.tx += m[0] - pinch.m[0]; V.ty += m[1] - pinch.m[1]; pinch.m = m; pinch.s = V.s;
    pinch.d = Math.hypot(a[0] - b[0], a[1] - b[1]); applyView();
  } else if (pan) {
    const p = ptrs.get(e.pointerId); if (flick) flick.last = p;
    V.tx = pan.tx + p[0] - pan.p[0]; V.ty = pan.ty + p[1] - pan.p[1]; applyView();
  }
});
const endPtr = e => {
  ptrs.delete(e.pointerId);
  if (ptrs.size < 2) pinch = null;
  if (ptrs.size === 1) { const p = [...ptrs.values()][0]; pan = { p, tx: V.tx, ty: V.ty }; }
  if (!ptrs.size) {
    pan = null;
    if (flick && !flick.multi) {
      const dx = flick.last[0] - flick.p0[0], dy = flick.last[1] - flick.p0[1];
      if (performance.now() - flick.t < 350 && Math.abs(dx) > 80 && Math.abs(dx) > 2 * Math.abs(dy)) goPage(dx < 0 ? 1 : -1);
    }
    flick = null;
  }
};
$('cropLayer').addEventListener('pointerup', endPtr);
$('cropLayer').addEventListener('pointercancel', endPtr);
$('cropLayer').addEventListener('wheel', e => {
  e.preventDefault();
  const L = rectOf($('cropLayer'));
  zoomAt(V.s * Math.exp(-e.deltaY * 0.0025), pt(e)[0] - L.left, pt(e)[1] - L.top);
}, { passive: false });
const layerCenter = () => { const L = $('cropLayer'); return [L.clientWidth / 2, L.clientHeight / 2]; };
$('zIn').onclick = () => zoomAt(V.s * 1.6, ...layerCenter());
$('zOut').onclick = () => zoomAt(V.s / 1.6, ...layerCenter());
$('zFit').onclick = () => V.s > 1.05 ? zoomAt(1, ...layerCenter()) : fitToQuad();
addEventListener('resize', () => { if (S.crop) applyView(); drawQuad(S.smooth); });

/* ------------------------------------------------------------------ PDF */
const blobToDataURL = b => new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); });
async function exportPdf() {
  if (!S.doc.pages.length) { toast('Nejdřív naskenuj nějakou stránku'); return; }
  busy('Vytvářím PDF…');
  let file;
  try {
    const { jsPDF } = window.jspdf;
    let doc;
    for (const p of S.doc.pages) {
      const land = p.ow > p.oh, orient = land ? 'l' : 'p';
      const fmt = p.size || 'a4';
      if (!doc) doc = new jsPDF({ orientation: orient, unit: 'mm', format: fmt, compress: true });
      else doc.addPage(fmt, orient);
      const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight();
      const s = Math.min(PW / p.ow, PH / p.oh), w = p.ow * s, h = p.oh * s;
      doc.addImage(await blobToDataURL(p.out), 'JPEG', (PW - w) / 2, (PH - h) / 2, w, h, undefined, 'FAST');
    }
    const name = (S.doc.name || defaultName()).replace(/[\\/:*?"<>|]+/g, '-').trim() + '.pdf';
    file = new File([doc.output('blob')], name, { type: 'application/pdf' });
  } catch (e) { console.error(e); busy(null); toast('PDF se nepodařilo vytvořit'); return; }
  busy(null);
  const canShare = navigator.canShare?.({ files: [file] });
  const go = await ask(`PDF „${file.name}“ je hotové (${S.doc.pages.length} str., ${(file.size / 1048576).toFixed(1)} MB).`,
    canShare ? 'Sdílet / Uložit' : 'Stáhnout', 'Zavřít');
  if (!go) return;
  if (canShare) {
    try { await navigator.share({ files: [file], title: file.name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ------------------------------------------------------------------ ovládání kamery */
$('shutter').onclick = () => { S.armed = true; capture(true); cancelCount(); };
$('btnFlash').onclick = async () => {
  S.flash = { auto: 'on', on: 'off', off: 'auto' }[S.flash];
  localStorage.setItem('flash2', S.flash); updateFlashBtn();
  await setTorch(S.flash === 'on');
  if (!S.torch && S.stream) toast('Tento prohlížeč neumí ovládat blesk (svítilnu).');
  else toast({ auto: 'Blesk: při každém focení', on: 'Blesk: trvale zapnutý', off: 'Blesk: vypnutý' }[S.flash], 1400);
};
$('btnAuto').onclick = () => {
  S.auto = !S.auto; localStorage.setItem('auto', S.auto ? '1' : '0');
  $('btnAuto').classList.toggle('on', S.auto); $('btnAuto').textContent = S.auto ? 'Auto' : 'Ručně';
  cancelCount(); S.stable = 0;
  toast(S.auto ? 'Automatické focení zapnuto' : 'Ruční focení', 1200);
};
const FMT_LBL = { '': 'Formát', a4: 'A4', a5: 'A5' };
function updateFmtBtn() { $('btnFmt').textContent = FMT_LBL[S.fmt] || 'Formát'; $('btnFmt').classList.toggle('on', !!S.fmt); }
$('btnFmt').onclick = () => {
  S.fmt = S.fmt === '' ? 'a4' : S.fmt === 'a4' ? 'a5' : '';
  localStorage.setItem('fmt', S.fmt);
  if (S.fmt && S.book) { S.book = false; localStorage.setItem('book', '0'); $('btnBook').classList.remove('on'); }
  updateFmtBtn(); S.smooth = null; S.stable = 0; S.dup = false; S.prevTh = null; cancelCount();
  drawQuad(S.fmt ? fixedQuad() : null);
  toast(S.fmt ? `Pevný rámeček ${S.fmt.toUpperCase()} — polož stránku do rámečku` : 'Rámeček se hledá automaticky', 2200);
};
$('btnBook').onclick = () => {
  S.book = !S.book; localStorage.setItem('book', S.book ? '1' : '0');
  if (S.book && S.fmt) { S.fmt = ''; localStorage.setItem('fmt', ''); updateFmtBtn(); }
  $('btnBook').classList.toggle('on', S.book); S.smooth = null; S.stable = 0; S.dup = false; cancelCount();
  toast(S.book ? 'Režim kniha: namiř na celou dvoustranu — uloží se jako 2 stránky' : 'Režim kniha vypnut', 2200);
};
$('btnGrid').onclick = () => $('grid').classList.toggle('on');
$('fileIn').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };
$('btnPages').onclick = () => { show('pages'); renderPages(); };
$('pagesBack').onclick = $('btnAddMore').onclick = () => show('cam');
$('btnPdf').onclick = exportPdf;
$('btnClear').onclick = async () => {
  if (!S.doc.pages.length) return;
  if (!await ask('Smazat všechny stránky a začít nový dokument?', 'Smazat vše')) return;
  S.doc = { name: '', pages: [] }; save(); updateCamThumb(); renderPages();
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera();
  else if ($('cam').classList.contains('active')) startCamera();
});

/* ------------------------------------------------------------------ start */
(async () => {
  updateFlashBtn();
  $('btnAuto').classList.toggle('on', S.auto); $('btnAuto').textContent = S.auto ? 'Auto' : 'Ručně';
  $('btnBook').classList.toggle('on', S.book); updateFmtBtn();
  applyOrientation();
  for (const ev of ['resize', 'orientationchange']) addEventListener(ev, () => setTimeout(applyOrientation, 60));
  screen.orientation?.addEventListener?.('change', () => setTimeout(applyOrientation, 60));
  try { screen.orientation?.lock?.('portrait')?.catch(() => {}); } catch {}
  try { const d = await DB.get('doc'); if (d?.pages) S.doc = d; } catch {}
  updateCamThumb();
  startCamera();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  // test hook pro vývoj
  window.__scanner = { S, runLoop, fixedQuad, paperIn, devQ, goPage, setRot: r => { S.forceRot = r; applyOrientation(); }, splitSpread, gutterPos, isSpread, findQuad, detectOn, importFiles, renderPages, show, fingerprint, fpSim, fpFromCanvas };
})();
}
