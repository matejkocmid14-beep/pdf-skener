/* Skener PDF — kamera, automatická detekce stránky, blesk, auto-focení, ořez, filtry, export do PDF. */
'use strict';
{
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ nastavení */
const DETECT_W = 480;          // šířka (delší strana) snímku pro detekci
const DETECT_MS = 90;          // perioda detekce
const STABLE_FRAMES = 5;       // kolik klidných snímků před odpočtem
const MOVE_TOL = 0.014;        // max. posun rohu mezi snímky (podíl rozměru)
const COUNT_MS = 1300;         // délka odpočtu 2 → 1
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
function findQuad(rgba) {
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
      const sc = scoreQuad(o, ed, gd, W, H);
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
  return edgeFrac ** 2 * (0.5 + minSide) * (1 + 2.5 * Math.max(-0.15, contrast)) *
         Math.sqrt(area) * (1 - 0.7 * oobFrac) * (0.6 + 0.4 * par);
}
/* Detekce na libovolném plátně / obrázku → normalizované rohy (0..1) */
function detectOn(source, sw, sh) {
  const sc = Math.min(1, 800 / Math.max(sw, sh));
  const c = document.createElement('canvas'); c.width = Math.round(sw * sc); c.height = Math.round(sh * sc);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  const m = cv.imread(c);
  try { const q = findQuad(m); return q && q.map(([x, y]) => [x / c.width, y / c.height]); }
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

function runLoop() {
  clearTimeout(S.loop);
  const tick = () => {
    S.loop = setTimeout(tick, DETECT_MS);
    if (!$('cam').classList.contains('active')) return;
    try { detectTick(); } catch (e) { console.error(e); }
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
  const m = cv.matFromImageData(id);
  let q; try { q = findQuad(m); } finally { m.delete(); }
  const th = thumbOf(id.data, id.width, id.height);
  const raw = q && q.map(([x, y]) => [x / detCanvas.width, y / detCanvas.height]);
  handleDetection(raw, th);
}

function handleDetection(raw, th) {
  // re-arm po vyfocení: stránka se změnila / zmizela / pohnula
  S.lost = raw ? 0 : S.lost + 1;
  if (!S.armed) {
    const changed = (S.refThumb && thumbDiff(th, S.refThumb) > 14) ||
                    (raw && S.refQuad && quadMove(raw, S.refQuad) > 0.08);
    if (changed || S.lost > 6) { S.armed = true; S.stable = 0; }
  }

  if (!raw) {
    S.stable = 0; S.prevRaw = null; cancelCount();
    if (S.lost > 3) { S.smooth = null; drawQuad(null); }
    status(S.auto ? (S.lost > 15 ? 'Ať je vidět celá stránka i s okraji' : 'Hledám dokument…') : 'Ruční režim — stiskni spoušť');
    return;
  }
  const move = S.prevRaw ? quadMove(raw, S.prevRaw) : 1;
  S.prevRaw = raw;
  S.smooth = S.smooth && move < 0.08 ? S.smooth.map((p, i) => [p[0] * .45 + raw[i][0] * .55, p[1] * .45 + raw[i][1] * .55]) : raw;
  S.quad = S.smooth;
  drawQuad(S.smooth);

  if (!S.auto) { status('Ruční režim — stiskni spoušť'); return; }
  if (!S.armed) { status('Otoč stránku nebo vlož další dokument'); return; }
  const area = polyArea(raw);
  if (area < 0.22) { S.stable = 0; cancelCount(); status('Přibliž telefon k dokumentu'); return; }

  if (move < (S.counting ? MOVE_TOL * 1.6 : MOVE_TOL)) S.stable++;
  else { S.stable = 0; cancelCount(); }

  if (S.counting) {
    const el = performance.now() - S.countT0;
    $('count').textContent = el < COUNT_MS / 2 ? '2' : '1';
    status('Drž telefon v klidu…');
    if (el >= COUNT_MS) { capture(false); cancelCount(); }
  } else if (S.stable >= STABLE_FRAMES) {
    startCount();
  } else status(S.stable > 1 ? 'Drž telefon v klidu' : 'Rozpoznávám okraje…');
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
  if (!q || !v.videoWidth) { poly.setAttribute('points', ''); cg.innerHTML = ''; return; }
  const cw = svg.clientWidth, ch = svg.clientHeight, vw = v.videoWidth, vh = v.videoHeight;
  const s = Math.max(cw / vw, ch / vh), ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2;
  svg.setAttribute('viewBox', `0 0 ${cw} ${ch}`);
  const pts = q.map(([x, y]) => [(ox + x * vw * s).toFixed(1), (oy + y * vh * s).toFixed(1)]);
  poly.setAttribute('points', pts.map(p => p.join(',')).join(' '));
  cg.innerHTML = pts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="7"/>`).join('');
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
    let q = S.cvReady ? detectOn(c, c.width, c.height) : null;
    if (!q && S.quad) q = S.quad;
    if (!q) q = [[.04, .04], [.96, .04], [.96, .96], [.04, .96]];

    S.refThumb = (() => { const id = detCtx.getImageData(0, 0, detCanvas.width, detCanvas.height); return thumbOf(id.data, id.width, id.height); })();
    S.refQuad = S.quad; S.armed = false; S.stable = 0; S.lost = 0;

    const blob = await canvasBlob(c, .9);
    await addPage(blob, c.width, c.height, q);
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
async function addPage(blob, w, h, quad) {
  const page = { id: Date.now() + Math.random().toString(36).slice(2, 6), orig: blob, w, h, quad, filter: 'auto', rot: 0 };
  await renderPage(page);
  if (!S.doc.name) S.doc.name = defaultName();
  if (S.retakeIdx >= 0 && S.doc.pages[S.retakeIdx]) S.doc.pages.splice(S.retakeIdx, 1, page);
  else S.doc.pages.push(page);
  save(); updateCamThumb();
  toast(`Stránka ${S.doc.pages.length} uložena`, 1200);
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
      await addPage(await canvasBlob(c, .9), c.width, c.height, q);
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
$('editDone').onclick = async () => {
  const p = S.doc.pages[S.editIdx];
  setCropMode(false);
  busy('Ukládám…');
  Object.assign(p, { quad: S.edit.quad, filter: S.edit.filter, rot: S.edit.rot });
  await renderPage(p); save(); updateCamThumb();
  busy(null); show('pages'); renderPages();
};

/* ruční úprava rohů: nad originálním snímkem */
async function setCropMode(on) {
  const layer = $('cropLayer'), btn = document.querySelector('[data-tool=crop]');
  btn.classList.toggle('on', !!on);
  if (!on) { S.crop = null; layer.hidden = true; layer.querySelectorAll('.handle').forEach(h => h.remove()); return; }
  S.crop = { handles: [] };
  const p = S.doc.pages[S.editIdx];
  const img = await loadImg(p.orig), ec = $('editCanvas');
  ec.width = img.naturalWidth; ec.height = img.naturalHeight; ec.getContext('2d').drawImage(img, 0, 0);
  layer.hidden = false;
  for (let k = 0; k < 4; k++) {
    const h = document.createElement('div'); h.className = 'handle'; h.dataset.k = k; layer.appendChild(h); S.crop.handles.push(h);
  }
  requestAnimationFrame(placeHandles);
}
function canvasRect() {
  const c = $('editCanvas').getBoundingClientRect(), l = $('cropLayer').getBoundingClientRect();
  return { x: c.left - l.left, y: c.top - l.top, w: c.width, h: c.height };
}
function placeHandles() {
  if (!S.crop) return;
  const r = canvasRect(), q = S.edit.quad;
  S.crop.handles.forEach((h, k) => { h.style.left = r.x + q[k][0] * r.w + 'px'; h.style.top = r.y + q[k][1] * r.h + 'px'; });
  $('cropPoly').setAttribute('points', q.map(([x, y]) => `${r.x + x * r.w},${r.y + y * r.h}`).join(' '));
}
$('cropLayer').addEventListener('pointerdown', e => {
  const h = e.target.closest('.handle'); if (!h) return;
  e.preventDefault(); h.setPointerCapture(e.pointerId);
  const k = +h.dataset.k;
  const move = ev => {
    const r = canvasRect(), l = $('cropLayer').getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (ev.clientX - l.left - r.x) / r.w));
    const y = Math.max(0, Math.min(1, (ev.clientY - l.top - r.y) / r.h));
    S.edit.quad[k] = [x, y]; placeHandles();
  };
  const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); };
  h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
});
addEventListener('resize', () => { placeHandles(); drawQuad(S.smooth); });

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
      if (!doc) doc = new jsPDF({ orientation: orient, unit: 'mm', format: 'a4', compress: true });
      else doc.addPage('a4', orient);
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
  try { const d = await DB.get('doc'); if (d?.pages) S.doc = d; } catch {}
  updateCamThumb();
  startCamera();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  // test hook pro vývoj
  window.__scanner = { S, findQuad, detectOn, importFiles, renderPages, show };
})();
}
