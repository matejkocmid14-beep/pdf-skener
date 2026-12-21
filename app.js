/* Skener PDF — kamera, automatická detekce stránky, blesk, auto-focení, ořez, filtry, export do PDF. */
'use strict';
{
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ nastavení */
const DETECT_W = 480;          // šířka (delší strana) snímku pro detekci
const DETECT_MS = 45;          // min. perioda detekce (další snímek hned po dokončení)
const STABLE_FRAMES = 3;       // kolik klidných snímků před odpočtem
const MOVE_TOL = 0.035;        // max. odchylka rohu od vyhlazeného rámečku (podíl rozměru) – tolerantní k třesu ruky
const SHAKE_MAX = 3;           // kolik neklidných snímků za sebou se toleruje, než se odpočet zruší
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
      if (cv.contourArea(c) > A * 0.03) { const q = contourToQuad(c); if (q) cands.push(orderPts(q)); }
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
    // světlý podklad: tenký stín pod listem „mazání“ textu smaže → dlouhé hrany z původního obrazu
    const le = longEdges(gray, Math.max(W, H)); mats.push(le);
    cv.bitwise_or(edgeMap, le, edgeMap);
    cv.dilate(e1, e1, k3, new cv.Point(-1, -1), 2); collect(e1, cv.RETR_LIST);
    cv.dilate(e2, e2, k3, new cv.Point(-1, -1), 2); collect(e2, cv.RETR_LIST);
    const le2 = M(); cv.dilate(le, le2, k3, new cv.Point(-1, -1), 2); collect(le2, cv.RETR_LIST);
    // 2) jas (Otsu na očištěném obrazu)
    cv.threshold(blur, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
    collect(bin, cv.RETR_EXTERNAL);
    // 3) bělost papíru: světlé a nebarevné (V − S)
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const ch = new cv.MatVector(); cv.split(hsv, ch);
    const s = ch.get(1), v = ch.get(2);
    cv.subtract(v, s, white); const sat = M(); s.copyTo(sat); s.delete(); v.delete(); ch.delete();
    cv.morphologyEx(white, white, cv.MORPH_CLOSE, kt);
    cv.GaussianBlur(white, white, new cv.Size(5, 5), 0);
    cv.threshold(white, white, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(white, white, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
    collect(white, cv.RETR_EXTERNAL);

    // hodnocení kandidátů
    const ed = edgeMap.data, gd = blur.data, pap = { raw: gray.data, sat: sat.data };
    let best = null, bestS = 0;
    for (const c of cands) {
      // přicvaknout kandidáta na skutečné hrany: hrubě, pak jemně
      const o = refineQuad(refineQuad(c, ed, W, H, 0.035), ed, W, H, 0.012);
      let sc = scoreQuad(o, ed, gd, W, H, pap);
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
function scoreQuad(o, ed, gd, W, H, pap = null) {
  const area = polyArea(o) / (W * H);
  if (area < 0.03 || area > 0.97 || !goodAngles(o)) return 0;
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
  if (pap && !isPaper(o, gd, pap, W, H, area)) return 0;
  // naučeno: tvar stránek, které obvykle skenuješ
  const arL = 1 + 0.35 * arLikeness(Math.min(s1, s2) / Math.max(s1, s2));
  // papír se liší od okolí – světlejší (tmavý stůl) i tmavší (bílý stůl)
  return (1 - darkFrac) ** 3 * edgeFrac ** 2 * (0.5 + minSide) * (1 + 2.5 * Math.min(0.4, Math.abs(contrast))) *
         Math.sqrt(area) * (1 - 0.7 * oobFrac) * (0.6 + 0.4 * par) * arL;
}
/* Je uvnitř rámečku papír? Světlý, skoro bez barvy (dřevo, modré okno, barevné krabice ne)
   a buď je na něm písmo / kresba, nebo zabírá velkou část záběru (prázdný list zblízka). */
function isPaper(o, gd, pap, W, H, area) {
  const N = 22, br = [], st = []; let ink = 0, n = 0;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const u = 0.06 + 0.88 * i / (N - 1), v = 0.06 + 0.88 * j / (N - 1);
    const tx = o[0][0] + (o[1][0] - o[0][0]) * u, ty = o[0][1] + (o[1][1] - o[0][1]) * u;
    const bx = o[3][0] + (o[2][0] - o[3][0]) * u, by = o[3][1] + (o[2][1] - o[3][1]) * u;
    const x = Math.round(tx + (bx - tx) * v), y = Math.round(ty + (by - ty) * v);
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    const k = y * W + x; n++;
    br.push(gd[k]); st.push(pap.sat[k]);
    // písmo: v původním obraze tmavší než ve „vymazaném“ (text zalitý papírem);
    // jen dál od okraje – rám monitoru / obrazu by se jinak počítal jako písmo
    if (u > 0.14 && u < 0.86 && v > 0.12 && v < 0.88)
      for (const kk of [k, k + 1, k + W]) if (kk < W * H && pap.raw[kk] < gd[kk] - 35) { ink++; break; }
  }
  if (n < N * N * 0.5) return false;
  br.sort((a, b) => a - b); st.sort((a, b) => a - b);
  const bMed = br[n >> 1], sMed = st[n >> 1], spread = br[Math.floor(n * 0.85)] - br[Math.floor(n * 0.15)];
  if (bMed < 85 || sMed > 75) return false;              // tmavé nebo barevné
  if (spread > 70) return false;                         // nesouvislá plocha (předměty, obrazovka s okny)
  return ink / n > 0.012 || area > 0.3;
}
/* Detekce na libovolném plátně / obrázku → normalizované rohy (0..1) */
function detectOn(source, sw, sh, hint) {
  const sc = Math.min(1, 800 / Math.max(sw, sh));
  const c = document.createElement('canvas'); c.width = Math.round(sw * sc); c.height = Math.round(sh * sc);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  const m = cv.imread(c);
  let q;
  try { q = findQuad(m, hint); q = q && q.map(([x, y]) => [x / c.width, y / c.height]); }
  finally { m.delete(); }
  return reconcile(q, c, c.width, c.height);
}

/* ---------- kniha: blok textu stránky, která je v záběru celá ----------
   Hledá tmavé tahy písma (black-hat), spojí je do bloků, vybere bloky, které se nedotýkají
   okraje záběru (uříznutá stránka) a k nim přímky okrajů textu (i v perspektivě).
   Vrací [{quad, area}] v normalizovaných souřadnicích, seřazené zleva. */
/* z binární masky „písma“ odstraní komponenty, které písmem být nemůžou */
function removeNonText(mask, LL) {
  const lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
  try {
    const n = cv.connectedComponentsWithStats(mask, lab, st, ce, 8, cv.CV_32S);
    const S_ = st.data32S, kill = new Uint8Array(n); let any = false;
    const maxLetter = LL / 22, bigBlob = (LL / 28) ** 2;
    for (let i = 1; i < n; i++) {
      const w = S_[i * 5 + 2], h = S_[i * 5 + 3], a = S_[i * 5 + 4], ext = Math.max(w, h);
      if ((ext > maxLetter && a < 0.35 * w * h) || a > bigBlob || ext > LL / 8) { kill[i] = 1; any = true; }
    }
    if (any) { const L_ = lab.data32S, md = mask.data; for (let i = 0; i < md.length; i++) if (kill[L_[i]]) md[i] = 0; }
  } finally { lab.delete(); st.delete(); ce.delete(); }
}

/* ---------- stránka podle textu: když okraj papíru nejde najít (bílý / stejný podklad, vzor) ----------
   Vezme blok textu a od každé jeho strany hledá směrem ven nejbližší dlouhou rovnoběžnou čáru
   (okraj listu nebo jeho stín). Kde žádná není, přidá obvyklý okraj stránky. */
function longEdges(gray, LL) {
  const cl = new cv.Mat(), bl = new cv.Mat(), e = new cv.Mat(), lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
  const clahe = new cv.CLAHE(3, new cv.Size(8, 8));
  try {
    clahe.apply(gray, cl);
    cv.GaussianBlur(cl, bl, new cv.Size(5, 5), 0);
    cv.Canny(bl, e, 12, 36);
    // krátké kousky (písmena, šum, textura) pryč – zůstanou dlouhé čáry
    const n = cv.connectedComponentsWithStats(e, lab, st, ce, 8, cv.CV_32S), S_ = st.data32S;
    const keep = new Uint8Array(n), minLen = LL * 0.1;
    // dlouhá a tenká = čára; řádek písma je sice dlouhý, ale hustý (spousta pixelů na délku)
    for (let i = 1; i < n; i++) { const w = S_[i * 5 + 2], h = S_[i * 5 + 3], px = S_[i * 5 + 4];
      if (Math.max(w, h) >= minLen && px <= 2.2 * (w + h)) keep[i] = 1; }
    const L_ = lab.data32S, ed = e.data; for (let i = 0; i < ed.length; i++) ed[i] = keep[L_[i]] ? 255 : 0;
    return e.clone();
  } finally { [cl, bl, e, lab, st, ce].forEach(m => m.delete()); clahe.delete(); }
}
function pageFromText(src, W, H, blocks = null) {
  const r = pageFromText0(src, W, H, blocks); return r && r.q;
}
const textHull = bl => bl.length === 1 ? bl[0] : orderPts([bl[0][0], bl[bl.length - 1][1], bl[bl.length - 1][2], bl[0][3]]);
function pageFromText0(src, W, H, blocks = null) {
  const bl = blocks || textBlocks(src, W, H, 640, null, true).map(b => b.quad);
  if (!bl.length) return null;
  const T = textHull(bl).map(([x, y]) => [x * W, y * H]);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const cx2 = c.getContext('2d', { willReadFrequently: true }); cx2.drawImage(src, 0, 0, W, H);
  const m = cv.imread(c), g = new cv.Mat(), gb = new cv.Mat(), raw = new cv.Mat(), cl = new cv.Mat();
  const clahe = new cv.CLAHE(3, new cv.Size(8, 8));
  cv.cvtColor(m, g, cv.COLOR_RGBA2GRAY); m.delete();
  cv.GaussianBlur(g, gb, new cv.Size(5, 5), 0);
  clahe.apply(gb, cl); cv.Canny(cl, raw, 12, 36); clahe.delete(); cl.delete();
  const LL = Math.max(W, H), E = longEdges(g, LL); g.delete();
  const ed = E.data, rd = raw.data, gd = gb.data;
  const at = (x, y) => { const xi = Math.round(x), yi = Math.round(y); return xi < 1 || yi < 1 || xi >= W - 1 || yi >= H - 1 ? -1 : yi * W + xi; };
  const near = (d_, i) => d_[i] || d_[i - 1] || d_[i + 1] || d_[i - W] || d_[i + W];
  const cx = T.reduce((a, p) => a + p[0], 0) / 4, cy = T.reduce((a, p) => a + p[1], 0) / 4;
  const lines = []; let found = 0;
  const SEG = 4, PER = 12;
  try {
    for (let k = 0; k < 4; k++) {
      const a = T[k], b = T[(k + 1) % 4], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      if ((mx + nx - cx) ** 2 + (my + ny - cy) ** 2 < (mx - cx) ** 2 + (my - cy) ** 2) { nx = -nx; ny = -ny; }
      const other = Math.hypot(T[(k + 2) % 4][0] - b[0], T[(k + 2) % 4][1] - b[1]);
      // začít kousek od textu: blok těsně obepíná písmena a konce řádků by zkreslily „vzor papíru“
      const dMax = Math.round(other * 0.3), dMin = Math.max(4, Math.round(LL * 0.018));
      // každý úsek strany zvlášť → body okraje → přímka (okraj listu nemusí být rovnoběžný s textem)
      const pts = [];
      for (let sg = 0; sg < SEG; sg++) {
        const prof = [];
        for (let d = dMin; d <= dMax; d++) {
          let n = 0, sum = 0, tex = 0, lng = 0;
          for (let i = 0; i < PER; i++) {
            const t = 0.05 + 0.9 * (sg * PER + i) / (SEG * PER - 1);
            const j = at(a[0] + (b[0] - a[0]) * t + nx * d, a[1] + (b[1] - a[1]) * t + ny * d);
            if (j < 0) continue; n++; sum += gd[j]; if (near(rd, j)) tex++; if (near(ed, j)) lng++;
          }
          if (n < PER / 2) break;                              // okraj záběru
          prof.push({ d, m: sum / n, t: tex / n, l: lng / n });
        }
        if (prof.length < 5) continue;
        const m0 = (prof[0].m + prof[1].m + prof[2].m) / 3, t0 = (prof[0].t + prof[1].t + prof[2].t) / 3;
        const out = x => Math.abs(x.m - m0) > 16 || x.t > t0 + 0.35;
        for (let i = 2; i < prof.length - 1; i++) {
          const p = prof[i];
          // zřetelná čára (okraj / stín) nebo konec papíru: jiný jas či začne struktura – a vydrží to
          if (p.l >= 0.5 || (out(p) && out(prof[i + 1]))) {
            const d = p.l >= 0.5 ? p.d : p.d - 1, t = 0.05 + 0.9 * (sg + 0.5) / SEG;
            pts.push({ x: a[0] + (b[0] - a[0]) * t + nx * d, y: a[1] + (b[1] - a[1]) * t + ny * d, d });
            break;
          }
        }
      }
      let line = null;
      if (pts.length >= 3) {
        // odlehlé body pryč (úsek, kde se chytilo něco jiného), pak přímka
        const ds = pts.map(p => p.d).sort((u, v) => u - v), med = ds[ds.length >> 1];
        const good = pts.filter(p => Math.abs(p.d - med) <= Math.max(4, other * 0.04));
        if (good.length >= 3 || (good.length === 2 && pts.length === 2)) line = fitLine(good.map(p => [p.x, p.y]));
        else if (good.length >= 2) line = [[(good[0].x + good[1].x) / 2, (good[0].y + good[1].y) / 2], [(b[0] - a[0]) / len, (b[1] - a[1]) / len]];
      } else if (pts.length === 2) {
        const dd = (pts[0].d + pts[1].d) / 2; line = [[mx + nx * dd, my + ny * dd], [(b[0] - a[0]) / len, (b[1] - a[1]) / len]];
      }
      if (line) found++;
      else { const d = Math.round(other * 0.09); line = [[mx + nx * d, my + ny * d], [(b[0] - a[0]) / len, (b[1] - a[1]) / len]]; }
      lines.push(line);
    }
  } finally { E.delete(); raw.delete(); gb.delete(); }
  const q = [];
  for (let k = 0; k < 4; k++) { const p = intersect(lines[(k + 3) % 4], lines[k]); if (!p) return null; q.push([Math.max(0, Math.min(W - 1, p[0])) / W, Math.max(0, Math.min(H - 1, p[1])) / H]); }
  return goodAngles(q.map(([x, y]) => [x * W, y * H])) ? { q, found } : null;
}
/* stránka podle textu, ale jen když uvnitř je opravdu papír */
function pageFromTextChecked(cnv, rgba) {
  const W = cnv.width, H = cnv.height, q = pageFromText(cnv, W, H);
  if (!q) return null;
  const qp = q.map(([x, y]) => [x * W, y * H]), area = polyArea(qp) / (W * H);
  if (area < 0.04) return null;
  const g = new cv.Mat(), cl = new cv.Mat(), b = new cv.Mat(), rgb = new cv.Mat(), hsv = new cv.Mat(), ch = new cv.MatVector();
  const kt = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(Math.round(Math.max(W, H) / 50)), odd(Math.round(Math.max(W, H) / 50))));
  try {
    cv.cvtColor(rgba, g, cv.COLOR_RGBA2GRAY); cv.morphologyEx(g, cl, cv.MORPH_CLOSE, kt); cv.GaussianBlur(cl, b, new cv.Size(5, 5), 0);
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV); cv.split(hsv, ch);
    const sat = ch.get(1); const ok = isPaper(qp, b.data, { raw: g.data, sat: sat.data }, W, H, area); sat.delete();
    return ok && area > 0.06 ? q : null;
  } finally { [g, cl, b, rgb, hsv, ch, kt].forEach(x => x.delete()); }
}
/* bod uvnitř konvexního čtyřúhelníku (s tolerancí tol v normalizovaných souřadnicích) */
function inQuad(p, q, tol = 0) {
  let sg = 0;
  for (let k = 0; k < 4; k++) {
    const a = q[k], b = q[(k + 1) % 4], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const cr = ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / len;
    if (!sg) sg = Math.sign(cr) || 1;
    if (cr * sg < -tol) return false;
  }
  return true;
}
/* Sladí rámeček z hran s textem na stránce: papír musí obsahovat celý text a nesmí být o moc větší.
   Když hrany nesedí (čára ubrusu, okraj stolu) nebo chybí, rozhodne stránka dohledaná od textu. */
function reconcile(q, src, W, H) {
  const bl = textBlocks(src, W, H, 640, null, true).map(b => b.quad);
  if (!bl.length) return q;                                 // bez textu (prázdný list): jen hrany
  const pt = pageFromText0(src, W, H, bl);
  if (!q) return pt ? pt.q : null;
  const T = textHull(bl);
  const ok = T.every(p => inQuad(p, q, 0.01)) && polyArea(T) / Math.max(1e-6, polyArea(q)) > 0.2;
  if (!ok) return pt ? pt.q : q;
  return q;
}

/* když se nenajde žádná celá stránka (obě se slily přes hřbet), zkusí hřbet hledat citlivěji */
function textBlocks(source, sw, sh, L = 1000, dbg = null, noTrim = false) {
  const r = textBlocks0(source, sw, sh, L, dbg, 0.12, noTrim);
  return r.length ? r : textBlocks0(source, sw, sh, L, dbg, 0.3, noTrim);
}
function textBlocks0(source, sw, sh, L = 1000, dbg = null, VF = 0.12, noTrim = false) {
  const sc = Math.min(1, L / Math.max(sw, sh));
  const W = Math.round(sw * sc), H = Math.round(sh * sc), N = W * H;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(source, 0, 0, W, H);
  const px = cx.getImageData(0, 0, W, H).data;
  const LL = Math.max(W, H);
  // max(R,G,B): barevné předměty jsou světlé, černé písmo zůstane tmavé
  const v = new cv.Mat(H, W, cv.CV_8UC1), vd = v.data;
  for (let i = 0, j = 0; i < N; i++, j += 4) vd[i] = Math.max(px[j], px[j + 1], px[j + 2]);
  const bh = new cv.Mat(), mask = new cv.Mat(), dil = new cv.Mat();
  const ks = LL / 55 | 1, k1 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(ks, ks));
  const k2 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.round(LL / 90), Math.round(LL / 30)));
  const kv = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(1, Math.round(LL / 14))), vl = new cv.Mat();
  let contours = new cv.MatVector(), hier = new cv.Mat();
  const out = [];
  try {
    cv.morphologyEx(v, bh, cv.MORPH_BLACKHAT, k1);
    // práh: silné písmo ano, prosvítající text z rubu ne
    const hist = new Uint32Array(256), bd = bh.data; for (let i = 0; i < N; i++) hist[bd[i]]++;
    let acc = 0, p995 = 255; for (let t = 255; t >= 0; t--) { acc += hist[t]; if (acc > N * 0.005) { p995 = t; break; } }
    const thr = Math.max(14, p995 * 0.42);
    cv.threshold(bh, mask, thr, 255, cv.THRESH_BINARY);
    // dlouhé svislé čáry (rýha ve hřbetu, hrany listů) by spojily obě stránky → pryč
    // (i mírně šikmé: masku nejdřív o pár px rozšířit do stran)
    const kw = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.round(LL / 180) | 1, 1));
    cv.dilate(mask, vl, kw);
    cv.morphologyEx(vl, vl, cv.MORPH_OPEN, kv);
    cv.dilate(vl, vl, cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.round(LL / 110) | 1, 1))); kw.delete();
    cv.subtract(mask, vl, mask);
    // vzorovaný podklad (ubrus, čáry, kostky): písmeno je malé – dlouhé tenké čáry v libovolném
    // směru a velké skvrny nejsou text → pryč, ať se nespojí se stránkou
    removeNonText(mask, LL);
    cv.dilate(mask, dil, k2);
    // úzké můstky mezi stránkami (stín ve hřbetu) přerušit
    const ko = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.round(LL / 22), 1));
    cv.morphologyEx(dil, dil, cv.MORPH_OPEN, ko); ko.delete();
    cv.findContours(dil, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    // slité stránky (text až u hřbetu): v širokém bloku najít svislé „údolí“ bez písma a rozříznout
    let split = false;
    for (let i = 0; i < contours.size(); i++) {
      const ct = contours.get(i), r = cv.boundingRect(ct); ct.delete();
      // široký blok = možná dvoustrana (i malá, když je kniha daleko): zkusit najít hřbet
      if (r.height < H * 0.08 || (r.width < W * 0.45 && r.width < r.height * 0.95)) continue;
      const prof = new Float32Array(r.width), md0 = mask.data;
      for (let y = r.y; y < r.y + r.height; y += 2) for (let x = 0; x < r.width; x++) if (md0[y * W + r.x + x]) prof[x]++;
      const w = Math.max(3, Math.round(LL / 150)), mn = prof.map((_, x) => { let m = Infinity; for (let j = -w; j <= w; j++) { const t = prof[x + j]; if (t !== undefined && t < m) m = t; } return m; });
      const srt = Array.from(prof).sort((p, q) => p - q), med = srt[srt.length >> 1];
      let bx = -1, bv = Infinity;
      for (let x = Math.round(r.width * 0.2); x < r.width * 0.8; x++) if (mn[x] < bv) { bv = mn[x]; bx = x; }
      if (bx >= 0 && bv < med * VF) {
        // šířka údolí
        let x0 = bx, x1 = bx; while (x0 > 0 && mn[x0 - 1] < med * Math.max(0.2, VF + 0.05)) x0--; while (x1 < r.width - 1 && mn[x1 + 1] < med * Math.max(0.2, VF + 0.05)) x1++;
        cv.rectangle(dil, new cv.Point(r.x + x0, r.y - 2), new cv.Point(r.x + x1, r.y + r.height + 2), new cv.Scalar(0), -1);
        split = true;
      }
    }
    if (split) { contours.delete(); hier.delete(); contours = new cv.MatVector(); hier = new cv.Mat(); cv.findContours(dil, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE); }
    const md = mask.data, cand = [];
    for (let i = 0; i < contours.size(); i++) {
      const ct = contours.get(i), r = cv.boundingRect(ct), a = cv.contourArea(ct);
      if (a > N * 0.02) {
        const m = LL * 0.008, cut = r.x <= m || r.y <= m || r.x + r.width >= W - m || r.y + r.height >= H - m;
        const hull = new cv.Mat(); cv.convexHull(ct, hull); const sol = a / Math.max(1, cv.contourArea(hull)); hull.delete();
        cand.push({ i, r, a, cut, sol });
      }
      ct.delete();
    }
    if (dbg) { dbg.cand = cand.map(k => ({ a: +(k.a / N).toFixed(3), r: [k.r.x, k.r.y, k.r.width, k.r.height], cut: k.cut, sol: +k.sol.toFixed(2) })); dbg.W = W; dbg.H = H; const cv2 = document.createElement('canvas'); cv.imshow(cv2, dil); dbg.dil = cv2; }
    const good = cand.filter(k => !k.cut && k.sol > 0.7).sort((p, q) => q.a - p.a);
    const pick = good.filter(k => k.a >= good[0]?.a * 0.45).slice(0, 2);
    for (const k of pick) {
      const comp = cv.Mat.zeros(H, W, cv.CV_8UC1);
      cv.drawContours(comp, contours, k.i, new cv.Scalar(255), -1);
      const cd = comp.data, { x: bx, y: by, width: bw, height: bht } = k.r;
      // krajní body písma po řádcích a sloupcích
      const rows = [], cols = [];
      for (let y = by; y < by + bht; y += 2) {
        let mn = -1, mx = -1; const o = y * W;
        for (let x = bx; x < bx + bw; x++) if (md[o + x] && cd[o + x]) { if (mn < 0) mn = x; mx = x; }
        if (mn >= 0) rows.push([y, mn, mx]);
      }
      for (let x = bx; x < bx + bw; x += 2) {
        let mn = -1, mx = -1;
        for (let y = by; y < by + bht; y++) { const o = y * W + x; if (md[o] && cd[o]) { if (mn < 0) mn = y; mx = y; } }
        if (mn >= 0) cols.push([x, mn, mx]);
      }
      comp.delete();
      if (rows.length < 10 || cols.length < 10) continue;
      const tol = LL * 0.012;
      // přímka t = a*s + b přes body, které tvoří okraj (vnitřní odlehlé body — odsazení, krátké řádky — pryč)
      const edge = (pts, outer) => {   // pts: [s, t]; outer: -1 = okraj na menších t, +1 = na větších
        const ts = pts.map(p => p[1]).sort((p, q) => p - q), med = ts[ts.length >> 1];
        let use = pts.filter(p => outer < 0 ? p[1] <= med : p[1] >= med), a = 0, b = med;
        for (let it = 0; it < 4; it++) {
          let n = use.length, Sx = 0, Sy = 0, Sxx = 0, Sxy = 0;
          for (const [s, t] of use) { Sx += s; Sy += t; Sxx += s * s; Sxy += s * t; }
          const d = n * Sxx - Sx * Sx; a = d ? (n * Sxy - Sx * Sy) / d : 0; b = (Sy - a * Sx) / n;
          const nu = pts.filter(([s, t]) => Math.abs(t - (a * s + b)) < tol);
          if (nu.length < 6) break; use = nu;
        }
        return [Math.max(-0.35, Math.min(0.35, a)), b];
      };
      const Lf = edge(rows.map(r => [r[0], r[1]]), -1), Rf = edge(rows.map(r => [r[0], r[2]]), 1);
      // horní/dolní okraj: kolmo na svislé okraje (záhlaví, razítko ani krátký řádek ho nenakloní),
      // poloha podle krajního písma (percentil)
      const aH = -(Lf[0] + Rf[0]) / 2;
      const offs = cols.map(([x, y0]) => y0 - aH * x).sort((p, q) => p - q), offb = cols.map(([x, , y1]) => y1 - aH * x).sort((p, q) => p - q);
      const Tf = [aH, offs[Math.floor(offs.length * 0.01)]], Bf = [aH, offb[Math.ceil(offb.length * 0.99) - 1]];
      // průsečík svislé x = aV*y + bV a vodorovné y = aH*x + bH
      const X = ([aV, bV], [aH, bH]) => { const y = (aH * bV + bH) / (1 - aH * aV); return [aV * y + bV, y]; };
      let q0 = [X(Lf, Tf), X(Rf, Tf), X(Rf, Bf), X(Lf, Bf)];
      // rámeček o kus zvětšit, ať se do narovnání vejde i záhlaví / krátké řádky mimo hlavní přímky
      const ccx = q0.reduce((s, p) => s + p[0], 0) / 4, ccy = q0.reduce((s, p) => s + p[1], 0) / 4;
      q0 = q0.map(([x, y]) => [ccx + (x - ccx) * 1.12, ccy + (y - ccy) * 1.12]);
      // narovnat masku písma a analyzovat řádky
      const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const RW = 500, RH = Math.round(RW * (d(q0[0], q0[3]) + d(q0[1], q0[2])) / (d(q0[0], q0[1]) + d(q0[3], q0[2])));
      if (!(RH > 50 && RH < 2000)) continue;
      const sM = cv.matFromArray(4, 1, cv.CV_32FC2, q0.flat()), tM = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, RW, 0, RW, RH, 0, RH]);
      const M = cv.getPerspectiveTransform(sM, tM), Mi = cv.getPerspectiveTransform(tM, sM), rm = new cv.Mat(), cm = new cv.Mat(), rc = new cv.Mat();
      cv.warpPerspective(mask, rm, M, new cv.Size(RW, RH), cv.INTER_LINEAR);
      // jen písmo patřící tomuto bloku (ne sousední stránka)
      const comp2 = cv.Mat.zeros(H, W, cv.CV_8UC1); cv.drawContours(comp2, contours, k.i, new cv.Scalar(255), -1);
      cv.warpPerspective(comp2, cm, M, new cv.Size(RW, RH), cv.INTER_NEAREST); comp2.delete();
      cv.bitwise_and(rm, cm, rc);
      const rd = rc.data, rowInk = new Float32Array(RH);
      for (let y = 0; y < RH; y++) { let n = 0; for (let x = 0; x < RW; x++) if (rd[y * RW + x] > 60) n++; rowInk[y] = n / RW; }
      // skupiny řádků (textové řádky, linky…)
      const groups = []; let g = null;
      const srt = Array.from(rowInk).filter(t => t > 0.01).sort((p, q) => p - q);
      const rowThr = Math.max(0.006, 0.22 * (srt[Math.floor(srt.length * 0.75)] || 0));
      for (let y = 0; y < RH; y++) {
        if (rowInk[y] > rowThr) { if (!g) g = { y0: y, y1: y }; else g.y1 = y; }
        else if (g && y - g.y1 > 0) { groups.push(g); g = null; }
      }
      if (g) groups.push(g);
      if (groups.length < 2) { [sM, tM, M, Mi, rm, cm, rc].forEach(m => m.delete()); continue; }
      for (const gg of groups) {
        let mn = RW, mx = -1;
        for (let y = gg.y0; y <= gg.y1; y++) for (let x = 0; x < RW; x++) if (rd[y * RW + x] > 60) { if (x < mn) mn = x; if (x > mx) mx = x; }
        gg.x0 = mn; gg.x1 = mx;
      }
      const gaps = groups.slice(1).map((gg, i) => gg.y0 - groups[i].y1).sort((p, q) => p - q);
      const mgap = Math.max(2, gaps[gaps.length >> 1]);
      const full = Math.max(...groups.map(gg => gg.x1)) - Math.min(...groups.map(gg => gg.x0));
      // odříznout cizí kousky na koncích (razítko, číslo z vedlejší stránky): oddělené větší mezerou a úzké
      const narrow = gg => (gg.x1 - gg.x0) < full * 0.62;
      const trim = (arr, fromEnd) => {
        for (let n = 0; n < 4 && arr.length > 3; n++) {
          // kolik koncových skupin tvoří „ostrůvek“ za velkou mezerou
          let cut = -1;
          for (let j = 1; j <= Math.min(4, arr.length - 2); j++) {
            const a1 = fromEnd ? arr[arr.length - j] : arr[j - 1], a0 = fromEnd ? arr[arr.length - j - 1] : arr[j];
            const gap = fromEnd ? a1.y0 - a0.y1 : a0.y0 - a1.y1;
            // dole (razítko, poznámka tužkou) stačí menší mezera, nahoře je záhlaví → jen velká mezera
            if (gap > mgap * (fromEnd ? 1.9 : 6)) { cut = j; break; }
          }
          if (cut < 0) break;
          const isl = fromEnd ? arr.slice(arr.length - cut) : arr.slice(0, cut);
          const ih = isl[isl.length - 1].y1 - isl[0].y0;
          if (isl.every(narrow) && ih < RH * 0.16) { if (fromEnd) arr.splice(arr.length - cut); else arr.splice(0, cut); }
          else break;
        }
      };
      const kept = groups.slice(); if (!noTrim) { trim(kept, true); trim(kept, false); }
      if (dbg) (dbg.groups = dbg.groups || []).push({ RH, mgap, full, g: groups.map(gg => [gg.y0, gg.y1, gg.x0, gg.x1]) });
      const v0 = kept[0].y0, v1 = kept[kept.length - 1].y1;
      const colN = new Uint32Array(RW);
      for (let y = v0; y <= v1; y++) for (let x = 0; x < RW; x++) if (rd[y * RW + x] > 60) colN[x]++;
      const tot = colN.reduce((s, n) => s + n, 0); let a2 = 0, u0 = 0, u1 = RW - 1;
      for (let x = 0; x < RW; x++) { a2 += colN[x]; if (a2 > tot * 0.002) { u0 = x; break; } }
      a2 = 0; for (let x = RW - 1; x >= 0; x--) { a2 += colN[x]; if (a2 > tot * 0.002) { u1 = x; break; } }
      const pitch = (kept[kept.length - 1].y0 - kept[0].y0) / Math.max(1, kept.length - 1);
      const pad = Math.max(4, Math.min(RW * 0.035, pitch * 0.7));
      const R0 = [[u0 - pad, v0 - pad], [u1 + pad, v0 - pad], [u1 + pad, v1 + pad], [u0 - pad, v1 + pad]];
      const pm = cv.matFromArray(4, 1, cv.CV_32FC2, R0.flat()), pq = new cv.Mat();
      cv.perspectiveTransform(pm, pq, Mi);
      const qd = pq.data32F, quad = [0, 1, 2, 3].map(i => [Math.max(0, Math.min(1, qd[i * 2] / W)), Math.max(0, Math.min(1, qd[i * 2 + 1] / H))]);
      [sM, tM, M, Mi, rm, cm, rc, pm, pq].forEach(m => m.delete());
      out.push({ quad, area: polyArea(quad), trimmed: groups.length - kept.length });
    }
  } finally { [v, bh, mask, dil, k1, k2, kv, vl, contours, hier].forEach(m => m.delete()); }
  return out.sort((p, q) => p.quad[0][0] - q.quad[0][0]);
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
/* ---------- podpis stránky: body písma (ORB) + geometrická kontrola ----------
   Na vyrovnané stránce najde ~500 charakteristických míst písma (rohy a oblouky znaků).
   Dvě fotky TÉŽE stránky mají stovky dvojic, které do sebe zapadnou jedním posunutím /
   pootočením / perspektivou (RANSAC homografie); jiná stránka i se stejným písmem jen
   náhodné dvojice, které geometricky nesedí. Toleruje jiný ořez, světlo, blesk, rozmazání. */
const SIG_W = 360, SIG_H = 480, SIG_T0 = 7, SIG_GX = 6, SIG_GY = 8;
const sigCanvas = document.createElement('canvas');
function pageSig(src, quad) {
  const W = src.width || src.cols, H = src.height || src.rows;
  const m = src instanceof cv.Mat ? null : cv.imread(src), base = m || src;
  const g = new cv.Mat(), w = new cv.Mat(), kp = new cv.KeyPointVector(), d = new cv.Mat(), none = new cv.Mat();
  // jen vnitřek stránky (o 3 % menší): okolí – stůl, ubrus – je u všech stránek stejné a nesmí
  // dělat z různých stránek „stejnou“; jiný ořez té samé stránky srovná geometrická kontrola
  const cx = quad.reduce((a, p) => a + p[0], 0) / 4, cy = quad.reduce((a, p) => a + p[1], 0) / 4;
  const q = quad.map(([x, y]) => [cx + (x - cx) * 0.97, cy + (y - cy) * 0.97]);
  const sm = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap(([x, y]) => [x * W, y * H]));
  const tm = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, SIG_W, 0, SIG_W, SIG_H, 0, SIG_H]);
  const M = cv.getPerspectiveTransform(sm, tm);
  const orb = new cv.ORB(500);
  try {
    orb.setNLevels(4); orb.setEdgeThreshold(15); orb.setPatchSize(15); orb.setFastThreshold(12);
    cv.cvtColor(base, g, base.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    cv.warpPerspective(g, w, M, new cv.Size(SIG_W, SIG_H), cv.INTER_AREA, cv.BORDER_REPLICATE);
    orb.detectAndCompute(w, none, kp, d);
    const n = kp.size(); if (n < 30) return null;          // prázdná stránka: nic k porovnání
    const xy = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { const p = kp.get(i).pt; xy[2 * i] = p.x; xy[2 * i + 1] = p.y; }
    return { n, xy, desc: new Uint8Array(d.data), cols: d.cols };
  } catch (e) { console.warn(e); return null; }
  finally { [g, w, kp, d, none, sm, tm, M].forEach(o => o.delete()); orb.delete(); m?.delete(); }
}
/* počet geometricky sedících dvojic bodů mezi dvěma podpisy (0 = nic společného) */
function sigMatch(a, b) {
  if (!a || !b || a.n < 12 || b.n < 12) return 0;
  const da = cv.matFromArray(a.n, a.cols, cv.CV_8U, a.desc), db = cv.matFromArray(b.n, b.cols, cv.CV_8U, b.desc);
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false), mm = new cv.DMatchVectorVector();
  let inl = 0; const cells = new Map();
  try {
    bf.knnMatch(da, db, mm, 2);
    const src = [], dst = [];
    for (let i = 0; i < mm.size(); i++) {
      const v = mm.get(i); if (v.size() < 2) continue;
      const m0 = v.get(0), m1 = v.get(1);
      if (m0.distance < 0.8 * m1.distance && m0.distance < 64) {
        src.push(a.xy[2 * m0.queryIdx], a.xy[2 * m0.queryIdx + 1]); dst.push(b.xy[2 * m0.trainIdx], b.xy[2 * m0.trainIdx + 1]);
      }
    }
    if (src.length >= 16) {
      const S1 = cv.matFromArray(src.length / 2, 1, cv.CV_32FC2, src), D1 = cv.matFromArray(dst.length / 2, 1, cv.CV_32FC2, dst), mask = new cv.Mat();
      const Hm = cv.findHomography(S1, D1, cv.RANSAC, 4, mask);
      // počítá se, KOLIK MÍST stránky sedí (mřížka 6×8), ne kolik bodů: stejné záhlaví
      // („Kapitola…“) nebo stejné písmo na jiné stránce sedí jen na jednom dvou místech
      if (!Hm.empty()) for (let i = 0; i < mask.rows; i++) if (mask.data[i]) {
        inl++;
        const c = Math.min(SIG_GX - 1, Math.floor(src[2 * i] / SIG_W * SIG_GX)) + SIG_GX * Math.min(SIG_GY - 1, Math.floor(src[2 * i + 1] / SIG_H * SIG_GY));
        cells.set(c, (cells.get(c) || 0) + 1);
      }
      [S1, D1, mask, Hm].forEach(o => o.delete());
    }
  } finally { [da, db, bf, mm].forEach(o => o.delete()); }
  let n = 0; for (const v of cells.values()) if (v >= 2) n++;
  return n;
}
/* nejpodobnější z posledních stránek: { score, id } */
function sigBest(sig, limit = 10, skipId = null) {
  let best = { score: 0, id: null };
  if (!sig) return best;
  const pages = S.doc.pages;
  for (let i = pages.length - 1, n = 0; i >= 0 && n < limit; i--) {
    const p = pages[i]; if (i === S.retakeIdx || p.id === skipId || !p.sig) continue; n++;
    const sc = sigMatch(sig, p.sig); if (sc > best.score) best = { score: sc, id: p.id };
  }
  return best;
}
/* naučená hranice: kolik sedících bodů už znamená „stejná stránka“ */
function sigThreshold() {
  const D = (typeof Lrn !== 'undefined' && Lrn.dupc) || { yes: [], no: [] };
  let t = SIG_T0;
  // stránky, které jsi smazal jako opakované, aplikace pustila – hranice musí být pod nimi
  if (D.yes.length) t = Math.min(t, Math.min(...D.yes.map(x => x.v)) - 1);
  // stránky, které sis nechal, se ničemu nepodobaly – hranice musí být bezpečně nad nimi
  if (D.no.length >= 3) { const v = D.no.map(x => x.v).sort((a, b) => a - b); t = Math.max(t, v[Math.floor(v.length * 0.9)] + 2); }
  return Math.max(5, Math.min(14, t));
}
/* kdy znovu porovnat: před odpočtem, a když stránka „už je naskenovaná“, každou sekundu (třeba se otočil list) */
const sigDue = () => S.armed && S.doc.pages.length && S.stable >= STABLE_FRAMES - 2 &&
  (S.sigDup == null || (S.sigDup === true && performance.now() - (S.sigT || 0) > 1000));
/* živá kontrola před odpočtem: jsou všechny stránky v záběru už naskenované? */
function sigCheckLive(video, quads) {
  const vw = video.videoWidth, vh = video.videoHeight, sc = Math.min(1, 960 / Math.max(vw, vh));
  sigCanvas.width = Math.round(vw * sc); sigCanvas.height = Math.round(vh * sc);
  sigCanvas.getContext('2d').drawImage(video, 0, 0, sigCanvas.width, sigCanvas.height);
  const m = cv.imread(sigCanvas), T = sigThreshold(); S.sigT = performance.now();
  try {
    const sigs = quads.map(q => pageSig(m, q));
    if (sigs.some(x => !x)) return false;           // prázdná stránka (bez písma)
    const sc = sigs.map(sg => sigBest(sg, 10).score);
    if (sc.every(v => v >= T)) { S.sigAmb = 0; return true; }
    // nejisté (částečná shoda – rozmazání, odlesk): ověřit ještě na dalších snímcích, než se fotí
    if (sc.some(v => v >= 3) && (S.sigAmb || 0) < 3) { S.sigAmb = (S.sigAmb || 0) + 1; return null; }
    S.sigAmb = 0; return false;
  } finally { m.delete(); }
}

/* je tahle stránka už v dokumentu? (porovná s posledními 30 stránkami) */
function fpFromCanvas(c, quad) {
  const sc = Math.min(1, 640 / Math.max(c.width, c.height));
  const t = document.createElement('canvas'); t.width = Math.round(c.width * sc); t.height = Math.round(c.height * sc);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  const m = cv.imread(t); try { return fingerprint(m, quad); } finally { m.delete(); }
}
/* uloží snímek; v režimu kniha každý nalezený blok textu jako samostatnou stránku */
async function storeShot(c, blob, q, blocks = null) {
  if (blocks?.length && S.retakeIdx >= 0) blocks = blocks.slice(0, 1);
  const sigOf = qq => { if (!S.cvReady) return null; const sc = Math.min(1, 1200 / Math.max(c.width, c.height));
    const t = document.createElement('canvas'); t.width = Math.round(c.width * sc); t.height = Math.round(c.height * sc);
    t.getContext('2d').drawImage(c, 0, 0, t.width, t.height); return pageSig(t, qq); };
  if (blocks?.length) {
    for (let i = 0; i < blocks.length; i++)
      await addPage(blob, c.width, c.height, blocks[i], S.cvReady ? fpFromCanvas(c, blocks[i]) : null, i < blocks.length - 1, 'book', sigOf(blocks[i]));
  } else await addPage(blob, c.width, c.height, q, S.cvReady ? fpFromCanvas(c, q) : null, false, S.fmt ? 'fixed' : 'normal', sigOf(q));
}
/* bloky textu (kniha) seřazené zleva doprava tak, jak je vidí telefon */
const bookBlocks = (src, w, h, L) => textBlocks(src, w, h, L).map(b => devQ(b.quad))
  .sort((p, q) => (p[0][0] + p[3][0]) - (q[0][0] + q[3][0]) || 0);
function isDuplicate(fp) {
  // kniha se 2 stránkami: duplicitní jen když sedí obě
  if (Array.isArray(fp)) return fp.length > 0 && fp.every(f => f && isDuplicate(f));
  if (!fp) return false;
  const pages = S.doc.pages;
  for (let i = pages.length - 1, n = 0; i >= 0 && n < 30; i--, n++) {
    if (i === S.retakeIdx) continue;
    const pf = pages[i].fp;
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
    const dt = performance.now() - t0;
    S.loop = setTimeout(tick, Math.max(10, DETECT_MS - dt, dt * 0.5));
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
    if (paper && sigDue()) S.sigDup = sigCheckLive(v, [devQ(fq)]);
    handleDetection(paper ? fq : null, th, fpx, motion);
    drawQuad(fq); $('quad').classList.toggle('empty', !paper);
    return;
  }
  if (S.book) {
    // bloky textu ve snímku (souřadnice snímku); do S.blocks pro kreslení a focení
    const bl = textBlocks(v, vw, vh, 640).map(b => b.quad);
    S.blocks = bl.length ? bl : null;
    let raw = null, fpb = null;
    if (bl.length) {
      raw = bl.length === 1 ? bl[0] : orderPts([bl[0][0], bl[1][1], bl[1][2], bl[0][3]]);
      if (S.doc.pages.length && (S.stable >= STABLE_FRAMES - 2 || !S.armed)) {
        const mm = cv.matFromImageData(id);
        try { fpb = bl.map(b => fingerprint(mm, devQ(b))); if (fpb.length === 1) fpb = fpb[0]; } finally { mm.delete(); }
      }
    }
    if (bl.length && sigDue()) S.sigDup = sigCheckLive(v, bl.map(b => devQ(b)));
    handleDetection(raw, thumbOf(id.data, id.width, id.height), fpb);
    return;
  }
  const m = cv.matFromImageData(id);
  let raw, fp = null;
  try {
    const q = findQuad(m, S.smooth);
    raw = q && q.map(([x, y]) => [x / detCanvas.width, y / detCanvas.height]);
    // sladit s textem: okraj papíru nejde najít (bílý / stejný / vzorovaný podklad) nebo nesedí
    // bez rámečku z hran zkusit stránku podle textu – jen občas (je pomalejší)
    const now = performance.now();
    if (raw) { S.txtMiss = 0; S.txtQ = null; S.lastEdge = { q: raw, t: now }; }
    // hrany na snímek dva vypadly (odlesk, rozmazání) → podržet poslední rámeček, ať neskáče
    else if (S.lastEdge && now - S.lastEdge.t < 700) raw = S.lastEdge.q;
    else {
      // dlouho žádné hrany (bílý papír na bílém stole) → stránka podle textu, jen občas
      if ((S.txtMiss = (S.txtMiss || 0) + 1) % 3 === 1) S.txtQ = pageFromTextChecked(detCanvas, m);
      if (S.txtQ && S.txtMiss < 6) raw = S.txtQ;
    }
    // otisk jen když je co porovnávat a blíží se focení
    if (raw && S.doc.pages.length && (S.stable >= STABLE_FRAMES - 2 || !S.armed)) fp = fingerprint(m, devQ(raw));
  } finally { m.delete(); }
  const th = thumbOf(id.data, id.width, id.height);
  if (raw && sigDue()) S.sigDup = sigCheckLive(v, [devQ(raw)]);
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
    if (fresh || changed || S.lost > 6) { S.armed = true; S.stable = 0; S.sigDup = null; }
  }

  if (!raw && S.smooth && S.lost <= GRACE) return;   // krátký výpadek detekce: nic neresetovat
  if (!raw) {
    S.stable = 0; S.sigDup = null; S.prevRaw = null; cancelCount();
    if (S.lost > 3) { S.smooth = null; drawQuad(null); }
    status(S.fmt ? `Polož stránku do rámečku ${S.fmt.toUpperCase()}` : S.auto ? (S.lost > 15 ? 'Ať je vidět celá stránka i s okraji' : (S.book ? 'Hledám text stránky…' : 'Hledám dokument…')) : 'Ruční režim — stiskni spoušť');
    return;
  }
  const move = S.smooth ? quadMove(raw, S.smooth) : 1;
  // jednotlivý „ulítlý“ snímek (detekce na chvíli chytla jiný tvar) ignorovat – nerušit odpočet;
  // skutečný pohyb telefonu trvá víc snímků za sebou
  if (S.smooth && move > 0.08 && (S.outl || 0) < 2) { S.outl = (S.outl || 0) + 1; return; }
  S.outl = 0;
  S.prevRaw = raw;
  // silnější vyhlazení: rámeček se s třesem ruky necuká
  S.smooth = S.smooth && move < 0.12 ? S.smooth.map((p, i) => [p[0] * .65 + raw[i][0] * .35, p[1] * .65 + raw[i][1] * .35]) : raw;
  S.quad = S.smooth;
  drawQuad(S.smooth);

  if (!S.auto) { status('Ruční režim — stiskni spoušť'); return; }
  if (!S.armed) { status('Otoč stránku nebo vlož další dokument'); return; }
  const area = polyArea(raw);
  if (!S.fmt && area < (S.book ? 0.025 : 0.045)) { S.stable = 0; cancelCount(); status('Přibliž telefon k dokumentu'); return; }

  // klid: malý třes ruky nevadí; krátké cuknutí jen ubere, až větší / delší pohyb zruší odpočet
  let still = motion != null ? motion < (S.counting ? 0.16 : 0.06) : move < (S.counting ? MOVE_TOL * 1.8 : MOVE_TOL);
  // posun za ~0,4 s: třes ruky kmitá kolem jednoho místa, přejíždění telefonem stránku opravdu posune
  const now = performance.now();
  S.qhist = (S.qhist || []).filter(h => now - h.t < 700); S.qhist.push({ t: now, q: raw });
  const old = S.qhist.find(h => now - h.t >= 350);
  const drift = old ? quadMove(raw, old.q) : 0;
  if (motion == null && drift > (S.counting ? 0.05 : 0.03)) still = false;
  const jolt = motion != null ? motion > 0.35 : move > 0.14 || drift > 0.09;
  if (still) { S.stable++; S.shake = 0; }
  else {
    S.shake = (S.shake || 0) + 1;
    if (jolt || S.shake > SHAKE_MAX) { S.stable = 0; S.shake = 0; S.sigDup = null; cancelCount(); }
    else if (!S.counting) S.stable = Math.max(0, S.stable - 1);
  }

  // stejná stránka jako už vyfocená → čekat na otočení listu
  // body písma rozložené po celé stránce: tahle stránka už je naskenovaná
  const dup = S.sigDup === true;
  $('quad').classList.toggle('dup', !!dup);
  if (dup) { cancelCount(); status('Tahle stránka už je naskenovaná — otoč list'); return; }

  if (S.counting) {
    const el = performance.now() - S.countT0;
    $('count').textContent = el < COUNT_MS / 2 ? '2' : '1';
    status('Drž telefon v klidu…');
    if (el >= COUNT_MS) { capture(false); cancelCount(); }
  } else if (S.stable >= STABLE_FRAMES && (S.sigDup === false || !S.doc.pages.length)) {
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
  const gl = $('gutter'), B = S.book && !S.fmt && S.blocks?.length === 2 ? S.blocks : null;
  const sc2 = ([x, y]) => [ox + x * vw * s, oy + y * vh * s];
  const g1 = B && sc2([(B[0][1][0] + B[1][0][0]) / 2, (B[0][1][1] + B[1][0][1]) / 2]), g2 = B && sc2([(B[0][2][0] + B[1][3][0]) / 2, (B[0][2][1] + B[1][3][1]) / 2]);
  gl.setAttribute('x1', B ? g1[0] : 0); gl.setAttribute('y1', B ? g1[1] : 0);
  gl.setAttribute('x2', B ? g2[0] : 0); gl.setAttribute('y2', B ? g2[1] : 0);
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
    haptic();

    // přesná detekce na plném snímku, jinak poslední z náhledu, jinak celý snímek
    let q = S.fmt || S.book ? (S.fmt ? fixedQuad() : null) || S.quad : S.cvReady ? detectOn(c, c.width, c.height, S.quad) : null;
    if (!S.fmt && !S.book && S.quad && (!q || quadMove(q, S.quad) > 0.05)) q = S.quad;
    // kniha: bloky textu znovu a přesněji na plném snímku, jinak ty z náhledu
    let blocks = null;
    if (S.book && S.cvReady) {
      // přesné bloky z plného rozlišení – ale jen když souhlasí s tím, co bylo vidět na obrazovce (počet stránek)
      blocks = bookBlocks(c, c.width, c.height, 1100);
      const live = S.blocks ? S.blocks.map(devQ) : null;
      if (live && blocks.length !== live.length) blocks = live;
      if (!blocks.length) blocks = live;
    }
    if (!q) q = [[.04, .04], [.96, .04], [.96, .96], [.04, .96]];

    S.refThumb = (() => { const id = detCtx.getImageData(0, 0, detCanvas.width, detCanvas.height); return thumbOf(id.data, id.width, id.height); })();
    S.refQuad = S.quad; S.armed = false; S.stable = 0; S.lost = 0;

    const blob = await canvasBlob(c, .9);
    S.shotSize = S.fmt || null;
    const n0 = S.doc.pages.length;
    try { await storeShot(c, blob, devQ(q), blocks); } finally { S.shotSize = null; }
    if (S.retakeIdx < 0) S.doc.pages.slice(n0).forEach((p, i) => setTimeout(() => flyToThumb(p), i * 160));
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
async function addPage(blob, w, h, quad, fp = null, quiet = false, mode = null, sig = null) {
  const sim = sig ? sigBest(sig, 10) : { score: 0, id: null };   // jak moc se podobá dříve naskenované stránce
  // raw = co našla detekce, quad = po naučené korekci (z rozdílu raw → finální ořez se učí)
  const adj = mode ? applyLearn(quad, mode, w, h) : quad;
  const page = { id: Date.now() + Math.random().toString(36).slice(2, 6), orig: blob, w, h, quad: adj, raw: quad.map(p => [...p]), mode,
                 filter: learnedFilter(), rot: 0, fp, sig, sim: sim.score, size: S.shotSize };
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
      const blocks = S.book ? textBlocks(c, c.width, c.height, 1100).map(b => b.quad) : null;
      await storeShot(c, await canvasBlob(c, .9), q, blocks);
    }
  } catch (e) { console.error(e); toast('Obrázek se nepodařilo načíst'); }
  busy(null);
}

/* ---------- učení z úprav (vše jen v tomto telefonu, nic se neodesílá) ----------
   1) Oprava ořezu: když posuneš rohy, uloží se posun každého rohu vůči tomu, co našla detekce
      (v souřadnicích stránky: o kolik šířky / výšky). Průměr posunů se pak přičte k dalším
      detekcím – kdo vždy rozšiřuje okraje knihy, tomu je aplikace sama rozšíří.
      Stránky vyexportované bez úpravy se počítají jako „detekce byla správně“ (posun 0).
   2) Co skenuješ: tvar (poměr stran) potvrzených stránek – detekce pak dává přednost
      kandidátům podobného tvaru.
   3) Oblíbený filtr: když většinou volíš jiný filtr, nové stránky ho dostanou rovnou. */
const LEARN_MAX = 40;
const Lrn = (() => { try { return JSON.parse(localStorage.getItem('learn')) || {}; } catch { return {}; } })();
Lrn.s ||= { normal: [], book: [] }; Lrn.ar ||= []; Lrn.f ||= []; Lrn.miss ||= 0; Lrn.dupc ||= { yes: [], no: [] }; delete Lrn.dup;
const saveLearn = () => { try { localStorage.setItem('learn', JSON.stringify(Lrn)); } catch {} };
const upsert = (arr, item, max = LEARN_MAX) => { const i = arr.findIndex(x => x.id === item.id); if (i >= 0) arr[i] = item; else arr.push(item); while (arr.length > max) arr.shift(); };
/* lokální osy stránky v pixelech: ex = „šířka“, ey = „výška“ */
function quadAxes(q, w, h) {
  const P = q.map(([x, y]) => [x * w, y * h]);
  return [[(P[1][0] - P[0][0] + P[2][0] - P[3][0]) / 2, (P[1][1] - P[0][1] + P[2][1] - P[3][1]) / 2],
          [(P[3][0] - P[0][0] + P[2][0] - P[1][0]) / 2, (P[3][1] - P[0][1] + P[2][1] - P[1][1]) / 2]];
}
/* posun rohů finálního ořezu vůči detekci → [[du,dv]×4] (podíl šířky / výšky stránky) */
function quadDelta(raw, fin, w, h) {
  const [ex, ey] = quadAxes(raw, w, h), det = ex[0] * ey[1] - ex[1] * ey[0];
  if (Math.abs(det) < 1e-6) return null;
  return raw.map((p, k) => {
    const dx = (fin[k][0] - p[0]) * w, dy = (fin[k][1] - p[1]) * h;
    return [(dx * ey[1] - dy * ey[0]) / det, (ex[0] * dy - ex[1] * dx) / det];
  });
}
function learnedBias(mode) {
  const arr = Lrn.s[mode]; if (!arr || arr.filter(x => x.e).length < 2) return null;   // aspoň 2 skutečné opravy
  const b = [0, 1, 2, 3].map(k => [0, 1].map(j => arr.reduce((a, x) => a + x.d[k][j], 0) / arr.length));
  const cl = v => Math.max(-0.1, Math.min(0.1, v));
  const out = b.map(([u, v]) => [cl(u), cl(v)]);
  return out.some(([u, v]) => Math.abs(u) > 0.003 || Math.abs(v) > 0.003) ? out : null;
}
/* naučená korekce detekovaného rámečku */
function applyLearn(q, mode, w, h) {
  const b = mode && learnedBias(mode); if (!b || !q) return q;
  const [ex, ey] = quadAxes(q, w, h);
  return q.map((p, k) => [p[0] + (b[k][0] * ex[0] + b[k][1] * ey[0]) / w, p[1] + (b[k][0] * ex[1] + b[k][1] * ey[1]) / h]);
}
const pageAR = (q, w, h) => { const [ex, ey] = quadAxes(q, w, h), a = Math.hypot(...ex), b = Math.hypot(...ey); return Math.min(a, b) / Math.max(a, b, 1); };
/* jak moc se poměr stran kandidáta podobá dříve potvrzeným stránkám (0..1) */
function arLikeness(ar) {
  if (Lrn.ar.length < 3) return 0;
  return Lrn.ar.reduce((a, x) => a + Math.exp(-(((ar - x.v) / 0.05) ** 2)), 0) / Lrn.ar.length;
}
/* úprava v editoru → poučit se */
function learnFromEdit(p) {
  if (!p.raw || !p.mode || p.mode === 'fixed') return;
  const d = quadDelta(p.raw, p.quad, p.w, p.h); if (!d) return;
  const big = d.some(([u, v]) => Math.abs(u) > 0.25 || Math.abs(v) > 0.25);
  if (big) {                       // detekce chytla úplně něco jiného – to není „styl ořezu“
    if (!p.missed) { Lrn.miss++; p.missed = true; }
    Lrn.s[p.mode] = Lrn.s[p.mode].filter(x => x.id !== p.id);
  } else {
    const e = d.some(([u, v]) => Math.abs(u) > 0.004 || Math.abs(v) > 0.004);
    upsert(Lrn.s[p.mode], { id: p.id, d, e });
  }
  if (p.mode === 'normal') upsert(Lrn.ar, { id: p.id, v: pageAR(p.quad, p.w, p.h) });
  saveLearn();
}
/* export = potvrzení: neupravené stránky byly v pořádku, zapamatovat tvar a filtr */
function learnFromExport(pages) {
  for (const p of pages) {
    if (p.raw && p.mode && p.mode !== 'fixed' && !p.missed && !Lrn.s[p.mode].some(x => x.id === p.id)) {
      const d = quadDelta(p.raw, p.quad, p.w, p.h);
      if (d && !d.some(([u, v]) => Math.abs(u) > 0.25 || Math.abs(v) > 0.25))
        upsert(Lrn.s[p.mode], { id: p.id, d, e: d.some(([u, v]) => Math.abs(u) > 0.004 || Math.abs(v) > 0.004) });
    }
    if (p.mode === 'normal') upsert(Lrn.ar, { id: p.id, v: pageAR(p.quad, p.w, p.h) });
    upsert(Lrn.f, { id: p.id, v: p.filter }, 60);
    // ponechaná stránka: její podobnost s ostatními NENÍ duplicita
    if (p.sig) { const sc = sigBest(p.sig, 30, p.id).score; if (sc > 0 && !Lrn.dupc.yes.some(x => x.id === p.id)) upsert(Lrn.dupc.no, { id: p.id, v: sc }, 60); }
  }
  saveLearn();
}
/* smazaná stránka, která se podobala jiné (ale pod hranicí) = duplicita, kterou aplikace pustila */
function learnFromDelete(p) {
  if (!p || !p.sig) return;
  const now = sigBest(p.sig, 30, p.id).score;          // podobnost s tím, co v dokumentu zůstává
  if (now >= 3 && now < sigThreshold() + 5) { upsert(Lrn.dupc.yes, { id: p.id, v: now }, 20); Lrn.dupc.no = Lrn.dupc.no.filter(x => x.id !== p.id); saveLearn(); }
}
function learnedFilter() {
  if (Lrn.f.length < 4) return 'auto';
  const cnt = {}; for (const x of Lrn.f) cnt[x.v] = (cnt[x.v] || 0) + 1;
  const [best, n] = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  return n / Lrn.f.length >= 0.6 && FILTERS.some(([k]) => k === best) ? best : 'auto';
}
/* ---------- zpětná vazba po vyfocení ---------- */
/* jemné zavibrování: Android = Vibration API; iPhone (Safari 18+) = haptika přepínače */
let hapticEl = null;
function haptic() {
  if (navigator.vibrate) { try { navigator.vibrate(18); } catch {} return; }
  try {
    if (!hapticEl) {
      hapticEl = document.createElement('label'); hapticEl.ariaHidden = 'true';
      hapticEl.style.cssText = 'position:fixed;left:-99px;top:-99px;opacity:0;pointer-events:none';
      const inp = document.createElement('input'); inp.type = 'checkbox'; inp.setAttribute('switch', '');
      hapticEl.appendChild(inp); document.body.appendChild(hapticEl);
    }
    hapticEl.click();
  } catch {}
}
/* oříznutá stránka se na chvíli ukáže uprostřed a zmenšující se a průhlednějící odletí do náhledu vpravo dole */
function flyToThumb(page) {
  const cam = $('cam'); if (!cam.classList.contains('active') || !page.out) return;
  const C = rectOf(cam), T = rectOf($('btnPages').querySelector('img').src ? $('lastThumb') : $('btnPages'));
  const ar = page.ow / page.oh || 0.72;
  let w = C.width * 0.62, h = w / ar;
  if (h > C.height * 0.52) { h = C.height * 0.52; w = h * ar; }
  const x0 = (C.width - w) / 2, y0 = (C.height - h) / 2 - C.height * 0.03;
  const im = document.createElement('img'); im.className = 'fly'; im.src = urlOf(page.out);
  Object.assign(im.style, { left: x0 + 'px', top: y0 + 'px', width: w + 'px', height: h + 'px' });
  cam.appendChild(im);
  const sx = (T.left - C.left) - x0, sy = (T.top - C.top) - y0, k = Math.min(T.width / w, T.height / h);
  requestAnimationFrame(() => {
    im.style.transition = 'opacity .18s ease-out, transform .22s ease-out';
    im.style.opacity = '1'; im.style.transform = 'scale(1)';
    setTimeout(() => {
      im.style.transition = 'transform .85s cubic-bezier(.55,.05,.35,1), opacity .85s ease-in';
      im.style.transform = `translate(${sx}px,${sy}px) scale(${k})`; im.style.opacity = '0.15';
    }, 520);
    setTimeout(() => {
      im.remove(); const t = $('btnPages'); t.classList.remove('pop'); void t.offsetWidth; t.classList.add('pop');
    }, 520 + 860);
  });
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
  const card = e.target.closest('.pg'); if (!card || suppressClick) return;
  const i = +card.dataset.i, mv = e.target.closest('[data-mv]');
  if (mv) {
    const j = i + +mv.dataset.mv, p = S.doc.pages;
    [p[i], p[j]] = [p[j], p[i]]; save(); renderPages(); updateCamThumb(); return;
  }
  openEditor(i);
});
/* změna pořadí: podržet stránku (~0,35 s) a přetáhnout */
let pdrag = null, suppressClick = false;
$('pageList').addEventListener('pointerdown', e => {
  const card = e.target.closest('.pg');
  if (!card || e.target.closest('[data-mv]') || pdrag) return;
  const p = pt(e);
  pdrag = { card, id: e.pointerId, p0: p, p, active: false, timer: setTimeout(() => liftCard(), e.pointerType === 'mouse' ? 200 : 350) };
});
function liftCard() {
  if (!pdrag) return;
  const { card } = pdrag, r = rectOf(card), list = $('pageList');
  pdrag.active = true; haptic();
  const g = card.cloneNode(true); g.classList.add('ghost');
  Object.assign(g.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  document.body.appendChild(g);
  pdrag.ghost = g; pdrag.off = [pdrag.p[0] - r.left, pdrag.p[1] - r.top];
  card.classList.add('lifted'); list.classList.add('dragging');
  try { list.setPointerCapture(pdrag.id); } catch {}
  const scroll = () => {                       // u horního / dolního okraje seznam sám posouvá
    if (!pdrag?.active) return;
    const L = rectOf(list), y = pdrag.p[1], edge = 70;
    if (y < L.top + edge) list.scrollTop -= Math.ceil((L.top + edge - y) / 6);
    else if (y > L.top + L.height - edge) list.scrollTop += Math.ceil((y - (L.top + L.height - edge)) / 6);
    requestAnimationFrame(scroll);
  };
  requestAnimationFrame(scroll);
}
$('pageList').addEventListener('pointermove', e => {
  if (!pdrag || e.pointerId !== pdrag.id) return;
  const p = pt(e); pdrag.p = p;
  if (!pdrag.active) {
    if (Math.hypot(p[0] - pdrag.p0[0], p[1] - pdrag.p0[1]) > 10) { clearTimeout(pdrag.timer); pdrag = null; }   // posouvání seznamu
    return;
  }
  pdrag.ghost.style.left = p[0] - pdrag.off[0] + 'px'; pdrag.ghost.style.top = p[1] - pdrag.off[1] + 'px';
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pg');
  if (over && over !== pdrag.card && !over.classList.contains('ghost')) {
    const list = $('pageList'), cards = [...list.querySelectorAll('.pg')];
    const a = cards.indexOf(pdrag.card), b = cards.indexOf(over);
    list.insertBefore(pdrag.card, a < b ? over.nextSibling : over);
  }
});
// během přetahování nesmí stránka rolovat
$('pageList').addEventListener('touchmove', e => { if (pdrag?.active) e.preventDefault(); }, { passive: false });
const dropCard = e => {
  if (!pdrag || e.pointerId !== pdrag.id) return;
  clearTimeout(pdrag.timer);
  const d = pdrag; pdrag = null;
  if (!d.active) return;
  d.ghost.remove(); d.card.classList.remove('lifted'); $('pageList').classList.remove('dragging');
  suppressClick = true; setTimeout(() => suppressClick = false, 50);
  const order = [...$('pageList').querySelectorAll('.pg')].map(c => +c.dataset.i);
  if (order.some((v, i) => v !== i)) {
    S.doc.pages = order.map(i => S.doc.pages[i]); save(); updateCamThumb();
  }
  renderPages();
};
$('pageList').addEventListener('pointerup', dropCard);
$('pageList').addEventListener('pointercancel', dropCard);
$('pageList').addEventListener('contextmenu', e => { if (e.target.closest('.pg')) e.preventDefault(); });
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
    learnFromDelete(S.doc.pages[S.editIdx]);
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
    if (qc) learnFromEdit(p);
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
  learnFromExport(S.doc.pages);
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
  updateFmtBtn(); S.smooth = null; S.stable = 0; S.dup = false; S.sigDup = null; S.prevTh = null; cancelCount();
  drawQuad(S.fmt ? fixedQuad() : null);
  toast(S.fmt ? `Pevný rámeček ${S.fmt.toUpperCase()} — polož stránku do rámečku` : 'Rámeček se hledá automaticky', 2200);
};
$('btnBook').onclick = () => {
  S.book = !S.book; localStorage.setItem('book', S.book ? '1' : '0');
  if (S.book && S.fmt) { S.fmt = ''; localStorage.setItem('fmt', ''); updateFmtBtn(); }
  $('btnBook').classList.toggle('on', S.book); S.smooth = null; S.stable = 0; S.dup = false; S.sigDup = null; S.blocks = null; cancelCount(); drawQuad(null);
  toast(S.book ? 'Režim kniha: naskenuje se text stránky, která je celá v záběru (obě, když jsou celé obě)' : 'Režim kniha vypnut', 2600);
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
  window.__scanner = { S, reconcile, pageFromText, longEdges, pageSig, sigMatch, sigBest, sigThreshold, learnFromDelete, sigCheckLive, Lrn, learnedBias, applyLearn, quadDelta, learnFromEdit, learnFromExport, learnedFilter, commitEdit: () => commitEdit(), openEditor: i => openEditor(i), textBlocks, runLoop, fixedQuad, paperIn, devQ, goPage, setRot: r => { S.forceRot = r; applyOrientation(); }, bookBlocks, findQuad, detectOn, importFiles, renderPages, show, fingerprint, fpSim, fpFromCanvas };
})();
}
