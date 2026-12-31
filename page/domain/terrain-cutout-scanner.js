// One-Shot 3D Environment Terrain Cutout Scanner.
// Pure ES module usable both in Browser (live camera + projector dark/checker flash) and Node unit tests.
//
// Compares a rectified empty-table reference frame against a one-shot scan frame of the table
// with physical 3D objects placed on it (ruins, walls, hills, trees, multi-story buildings, hollow
// courtyards, scatter terrain), optionally fused with an active projector checker-pattern frame
// to detect even unpainted white/gray 3D objects on light tables.
//
// Outputs smooth outer silhouette polygons + preserved interior courtyard holes, converted into
// standard `kind: "cutout"` stamps so TT-Beamer treats them identically to manually brushed cutouts.

function toInches(value, unit = "in") {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (unit === "cm") return n / 2.54;
  if (unit === "mm") return n / 25.4;
  return n;
}

export const SCAN_SENSITIVITY_PRESETS = Object.freeze({
  low: Object.freeze({ id: "low", label: "Low", noiseMult: 3.6, minCut: 22, chromaWeight: 1.3 }),
  balanced: Object.freeze({ id: "balanced", label: "Balanced", noiseMult: 2.5, minCut: 14, chromaWeight: 1.65 }),
  high: Object.freeze({ id: "high", label: "High", noiseMult: 1.85, minCut: 10, chromaWeight: 1.9 }),
});

export const SCAN_PADDING_OPTIONS_MM = Object.freeze([0, 2, 4, 6]);

function pointInPolygonXY(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const hit = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function perpDistSq(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  const ex = p.x - px;
  const ey = p.y - py;
  return ex * ex + ey * ey;
}

function rdpOpen(pts, epsSq) {
  if (pts.length <= 2) return pts;
  const stack = [[0, pts.length - 1]];
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  while (stack.length) {
    const [lo, hi] = stack.pop();
    let maxD = 0;
    let maxIdx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = perpDistSq(pts[i], pts[lo], pts[hi]);
      if (d > maxD) {
        maxD = d;
        maxIdx = i;
      }
    }
    if (maxD > epsSq && maxIdx > lo) {
      keep[maxIdx] = 1;
      stack.push([lo, maxIdx], [maxIdx, hi]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

function simplifyClosedPolygon(pts, epsilon = 0.0025, maxVertices = 360) {
  if (!Array.isArray(pts) || pts.length <= 3) return pts || [];
  let eps = Math.max(0.0005, epsilon);
  let best = pts;
  for (let attempt = 0; attempt < 8; attempt++) {
    // Split closed loop at the two farthest vertices so RDP preserves corners cleanly
    let idxA = 0;
    let maxDist = -1;
    const p0 = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const d = (pts[i].x - p0.x) ** 2 + (pts[i].y - p0.y) ** 2;
      if (d > maxDist) { maxDist = d; idxA = i; }
    }
    let idxB = 0;
    maxDist = -1;
    const pA = pts[idxA];
    for (let i = 0; i < pts.length; i++) {
      const d = (pts[i].x - pA.x) ** 2 + (pts[i].y - pA.y) ** 2;
      if (d > maxDist) { maxDist = d; idxB = i; }
    }
    const i1 = Math.min(idxA, idxB);
    const i2 = Math.max(idxA, idxB);
    if (i2 - i1 < 2 || pts.length - (i2 - i1) < 2) {
      best = rdpOpen([...pts, pts[0]], eps * eps).slice(0, -1);
    } else {
      const arc1 = pts.slice(i1, i2 + 1);
      const arc2 = [...pts.slice(i2), ...pts.slice(0, i1 + 1)];
      const s1 = rdpOpen(arc1, eps * eps);
      const s2 = rdpOpen(arc2, eps * eps);
      best = [...s1.slice(0, -1), ...s2.slice(0, -1)];
    }
    if (best.length <= maxVertices) break;
    eps *= 1.45;
  }
  return best.length >= 3 ? best : pts.slice(0, Math.min(pts.length, maxVertices));
}

function downsampleRgba(frame, maxDim = 560, targetWidth = null, targetHeight = null) {
  const srcW = Math.max(1, Number(frame.width) || 1);
  const srcH = Math.max(1, Number(frame.height) || 1);
  const scale = (targetWidth && targetHeight)
    ? targetWidth / srcW
    : Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = targetWidth ? Math.max(16, Math.round(targetWidth)) : Math.max(16, Math.round(srcW * scale));
  const h = targetHeight ? Math.max(16, Math.round(targetHeight)) : Math.max(16, Math.round(srcH * scale));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const src = frame.rgba;
  const sxStep = srcW / w;
  const syStep = srcH / h;
  // Area-averaged 2x2 box sampling when downscaling >1.5x reduces camera sensor noise cleanly
  const areaSample = sxStep >= 1.5 && syStep >= 1.5;
  for (let y = 0; y < h; y++) {
    const sy0 = Math.min(srcH - 1, Math.floor(y * syStep));
    const sy1 = Math.min(srcH - 1, Math.floor((y + 0.5) * syStep));
    for (let x = 0; x < w; x++) {
      const di = (y * w + x) * 4;
      if (!areaSample) {
        const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * sxStep));
        const si = (sy1 * srcW + sx) * 4;
        rgba[di] = src[si];
        rgba[di + 1] = src[si + 1];
        rgba[di + 2] = src[si + 2];
        rgba[di + 3] = 255;
      } else {
        const sx0 = Math.min(srcW - 1, Math.floor(x * sxStep));
        const sx1 = Math.min(srcW - 1, Math.floor((x + 0.5) * sxStep));
        const i00 = (sy0 * srcW + sx0) * 4;
        const i10 = (sy0 * srcW + sx1) * 4;
        const i01 = (sy1 * srcW + sx0) * 4;
        const i11 = (sy1 * srcW + sx1) * 4;
        rgba[di] = (src[i00] + src[i10] + src[i01] + src[i11]) >> 2;
        rgba[di + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1]) >> 2;
        rgba[di + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2]) >> 2;
        rgba[di + 3] = 255;
      }
    }
  }
  return { width: w, height: h, rgba };
}

function morphRect(src, w, h, radius, isDilate) {
  if (radius <= 0) return src;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let val = isDilate ? 0 : 1;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let xx = x0; xx <= x1; xx++) {
        const v = src[row + xx];
        if (isDilate ? v : !v) { val = isDilate ? 1 : 0; break; }
      }
      tmp[row + x] = val;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let val = isDilate ? 0 : 1;
      for (let yy = y0; yy <= y1; yy++) {
        const v = tmp[yy * w + x];
        if (isDilate ? v : !v) { val = isDilate ? 1 : 0; break; }
      }
      out[y * w + x] = val;
    }
  }
  return out;
}

// Smooth circular dilation for physical mm padding around 3D terrain silhouettes
function dilateDisk(src, w, h, rx, ry) {
  const radX = Math.max(0, Math.round(rx));
  const radY = Math.max(0, Math.round(ry));
  if (radX === 0 && radY === 0) return src;
  if (radX <= 1 && radY <= 1) return morphRect(src, w, h, 1, true);
  const offsets = [];
  for (let dy = -radY; dy <= radY; dy++) {
    for (let dx = -radX; dx <= radX; dx++) {
      const nx = radX > 0 ? dx / radX : 0;
      const ny = radY > 0 ? dy / radY : 0;
      if (nx * nx + ny * ny <= 1.05) offsets.push([dx, dy]);
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!src[row + x]) continue;
      for (let k = 0; k < offsets.length; k++) {
        const nx = x + offsets[k][0];
        const ny = y + offsets[k][1];
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) out[ny * w + nx] = 1;
      }
    }
  }
  return out;
}

// Structured-light 3D cue extractor from (darkFrame, checkerFrame) pair.
// Detects elevated 3D objects (including unpainted white/gray objects on white tables!)
// via projected cell phase shifts & projector shadow occlusion, immune to DLP row banding.
function computeActivePattern3dCue(darkSmall, patternSmall, patternSpec = {}, insideMask = null) {
  const w = darkSmall.width;
  const h = darkSmall.height;
  const mode = patternSpec?.mode || "checker";
  const cols = Math.max(4, Math.min(32, Number(patternSpec?.cols) || 16));
  const rows = Math.max(4, Math.min(24, Number(patternSpec?.rows) || 10));
  const total = w * h;
  const deltaLum = new Float32Array(total);
  const expectedState = new Int8Array(total); // 1 = bright cell interior, -1 = dark cell interior

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    const fy = v * rows;
    const ry = fy - Math.floor(fy);
    const cellR = Math.floor(fy);
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (insideMask && !insideMask[idx]) continue;
      const off = idx * 4;
      const yDark = 0.299 * darkSmall.rgba[off] + 0.587 * darkSmall.rgba[off + 1] + 0.114 * darkSmall.rgba[off + 2];
      const yPat = 0.299 * patternSmall.rgba[off] + 0.587 * patternSmall.rgba[off + 1] + 0.114 * patternSmall.rgba[off + 2];
      deltaLum[idx] = yPat - yDark;

      if (mode === "bright") {
        expectedState[idx] = 1;
        continue;
      }
      const u = (x + 0.5) / w;
      const fx = u * cols;
      const rx = fx - Math.floor(fx);
      const cellC = Math.floor(fx);
      const margin = mode === "stripes"
        ? Math.min(rx, 1 - rx)
        : Math.min(rx, 1 - rx, ry, 1 - ry);
      if (margin < 0.15) continue;
      const isBright = mode === "stripes" ? (cellC % 2 === 0) : ((cellR + cellC) % 2 === 0);
      expectedState[idx] = isBright ? 1 : -1;
    }
  }

  const rowBright = new Float32Array(h);
  const rowDark = new Float32Array(h);
  const rowContrast = new Float32Array(h);
  const allBright = [];
  const allDark = [];
  for (let y = 0; y < h; y++) {
    const rb = [];
    const rd = [];
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (st === 1) {
        rb.push(deltaLum[idx]);
        if ((x & 1) === 0 && (y & 1) === 0) allBright.push(deltaLum[idx]);
      } else if (st === -1) {
        rd.push(deltaLum[idx]);
        if ((x & 1) === 0 && (y & 1) === 0) allDark.push(deltaLum[idx]);
      }
    }
    rb.sort((a, b) => a - b);
    rd.sort((a, b) => a - b);
    rowBright[y] = rb.length ? rb[Math.floor(rb.length * 0.5)] : 0;
    rowDark[y] = rd.length ? rd[Math.floor(rd.length * 0.5)] : 0;
    rowContrast[y] = rowBright[y] - rowDark[y];
  }

  allBright.sort((a, b) => a - b);
  allDark.sort((a, b) => a - b);
  const medBright = allBright[Math.floor(allBright.length * 0.5)] ?? 0;
  const medDark = allDark.length ? (allDark[Math.floor(allDark.length * 0.5)] ?? 0) : 0;
  const contrast = medBright - medDark;
  if (contrast < 16) {
    return { valid: false, contrast, phaseShiftMask: null, occludedBrightMask: null };
  }

  const phaseShiftMask = new Uint8Array(total);
  const occludedBrightMask = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    const rc = rowContrast[y] >= 12 ? rowContrast[y] : contrast;
    const rb = rowContrast[y] >= 12 ? rowBright[y] : medBright;
    const rd = rowContrast[y] >= 12 ? rowDark[y] : medDark;
    const darkLiftCut = rd + Math.max(12, rc * 0.44);
    const brightDropCut = rd + rc * 0.28;
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (st === -1 && deltaLum[idx] >= darkLiftCut) {
        phaseShiftMask[idx] = 1;
      } else if (st === 1 && deltaLum[idx] <= brightDropCut && rb - deltaLum[idx] >= 14) {
        occludedBrightMask[idx] = 1;
      }
    }
  }
  return { valid: true, contrast, phaseShiftMask, occludedBrightMask };
}

function buildForegroundDiffMask(refSmall, curSmall, {
  tableContour = null,
  sensitivity = "balanced",
  threshold = null,
  patternSmall = null,
  patternSpec = null,
  suppressShadows = true,
} = {}) {
  const w = refSmall.width;
  const h = refSmall.height;
  const total = w * h;
  const preset = SCAN_SENSITIVITY_PRESETS[sensitivity] || SCAN_SENSITIVITY_PRESETS.balanced;

  const insideMask = new Uint8Array(total);
  const hasContour = Array.isArray(tableContour) && tableContour.length >= 3;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      insideMask[y * w + x] = (!hasContour || pointInPolygonXY(u, v, tableContour)) ? 1 : 0;
    }
  }

  // 1. Estimate global per-channel ambient lighting gain using robust ratios across table pixels
  const ratiosR = [];
  const ratiosG = [];
  const ratiosB = [];
  for (let y = 2; y < h - 2; y += 2) {
    for (let x = 2; x < w - 2; x += 2) {
      const idx = y * w + x;
      if (!insideMask[idx]) continue;
      const off = idx * 4;
      const rr = refSmall.rgba[off];
      const rg = refSmall.rgba[off + 1];
      const rb = refSmall.rgba[off + 2];
      if (rr > 18 && rr < 245) ratiosR.push(curSmall.rgba[off] / rr);
      if (rg > 18 && rg < 245) ratiosG.push(curSmall.rgba[off + 1] / rg);
      if (rb > 18 && rb < 245) ratiosB.push(curSmall.rgba[off + 2] / rb);
    }
  }
  const robustMedian = (arr) => {
    if (arr.length < 32) return 1;
    arr.sort((a, b) => a - b);
    const m = arr[Math.floor(arr.length * 0.5)];
    return Math.min(1.85, Math.max(0.55, m));
  };
  const gainR = robustMedian(ratiosR);
  const gainG = robustMedian(ratiosG);
  const gainB = robustMedian(ratiosB);

  const lumAt = (rgba, x, y) => {
    const o = (y * w + x) * 4;
    return 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
  };

  // 2. Per-pixel perceptual luminance + opponent-chroma + texture difference
  const diffs = new Float32Array(total);
  const sampleDiffs = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!insideMask[idx]) continue;
      const off = idx * 4;
      const rr = Math.min(255, refSmall.rgba[off] * gainR);
      const rg = Math.min(255, refSmall.rgba[off + 1] * gainG);
      const rb = Math.min(255, refSmall.rgba[off + 2] * gainB);
      const cr = curSmall.rgba[off];
      const cg = curSmall.rgba[off + 1];
      const cb = curSmall.rgba[off + 2];

      const dr = cr - rr;
      const dg = cg - rg;
      const db = cb - rb;
      const lRef = 0.299 * rr + 0.587 * rg + 0.114 * rb;
      const lCur = 0.299 * cr + 0.587 * cg + 0.114 * cb;
      const dl = lCur - lRef;

      // Opponent color shift (strongly separates colored/painted terrain from table shadows!)
      const c1Ref = rr - rg;
      const c1Cur = cr - cg;
      const c2Ref = rb - 0.5 * (rr + rg);
      const c2Cur = cb - 0.5 * (cr + cg);
      const chromaDiff = Math.hypot(c1Cur - c1Ref, c2Cur - c2Ref) * 0.65;
      const rgbDist = Math.sqrt((dr * dr + dg * dg + db * db) / 3);
      let d = Math.max(rgbDist, Math.abs(dl) * 0.85 + chromaDiff * preset.chromaWeight);

      // Local edge/texture gain helps capture textured gray/white 3D models on matching tables
      let addedTexture = 0;
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1) {
        const gCur = Math.abs(lumAt(curSmall.rgba, x + 1, y) - lumAt(curSmall.rgba, x - 1, y))
          + Math.abs(lumAt(curSmall.rgba, x, y + 1) - lumAt(curSmall.rgba, x, y - 1));
        const gRef = Math.abs(lumAt(refSmall.rgba, x + 1, y) - lumAt(refSmall.rgba, x - 1, y))
          + Math.abs(lumAt(refSmall.rgba, x, y + 1) - lumAt(refSmall.rgba, x, y - 1));
        addedTexture = Math.max(0, gCur - gRef);
        if (addedTexture > 14) {
          d = Math.max(d, addedTexture * 0.62);
        }
      }

      // Soft cast-shadow suppression:
      // Smooth darkened regions on the empty table keep identical hue and no added texture.
      if (suppressShadows && dl < -6 && lRef > 36) {
        const ratio = lCur / Math.max(1, lRef);
        if (ratio >= 0.48 && ratio <= 0.96 && chromaDiff < 10.5 && addedTexture < 14) {
          d *= 0.16;
        }
      }

      diffs[idx] = d;
      if ((x & 1) === 0 && (y & 1) === 0) sampleDiffs.push(d);
    }
  }

  let cut = threshold;
  if (!Number.isFinite(cut)) {
    sampleDiffs.sort((a, b) => a - b);
    // Use lower percentiles (p35, p60) so heavy 3D terrain coverage (up to ~40% of table!) never inflates cut!
    const p35 = sampleDiffs[Math.floor(sampleDiffs.length * 0.35)] ?? 3;
    const p60 = sampleDiffs[Math.floor(sampleDiffs.length * 0.60)] ?? 7;
    const noiseFloor = Math.max(3.2, p60 - p35);
    cut = Math.min(46, Math.max(preset.minCut, p35 + noiseFloor * preset.noiseMult));
  }

  const raw = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    raw[i] = insideMask[i] && diffs[i] >= cut ? 1 : 0;
  }

  // Fuse structured-light 3D cue if a checker/stripe pattern frame was captured
  let activePatternUsed = false;
  if (patternSmall && patternSmall.width === w && patternSmall.height === h) {
    const cue = computeActivePattern3dCue(curSmall, patternSmall, patternSpec, insideMask);
    if (cue.valid) {
      activePatternUsed = true;
      const softCut = Math.max(7.5, cut * 0.48);
      const cleanPhase = cue.phaseShiftMask ? morphRect(morphRect(cue.phaseShiftMask, w, h, 1, false), w, h, 1, true) : null;
      const cleanOcc = cue.occludedBrightMask ? morphRect(morphRect(cue.occludedBrightMask, w, h, 1, false), w, h, 1, true) : null;
      const cols = Math.max(4, Math.min(32, Number(patternSpec?.cols) || 16));
      const rows = Math.max(4, Math.min(24, Number(patternSpec?.rows) || 10));
      const cellPx = Math.max(8, Math.min(w / cols, h / rows));
      const bridgeR = Math.max(3, Math.min(10, Math.round(cellPx * 0.35)));
      const nearPhase = cleanPhase ? morphRect(cleanPhase, w, h, Math.min(14, Math.round(cellPx * 0.65)), true) : null;
      const cueMask = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        if (!insideMask[i]) continue;
        if (cleanPhase?.[i]) {
          cueMask[i] = 1;
        } else if (cleanOcc?.[i] && (nearPhase?.[i] || diffs[i] >= softCut)) {
          cueMask[i] = 1;
        }
      }
      // Bridge narrow cell-border exclusion strips (margin < 0.15) between shifted bright & dark cells
      const bridgedCue = morphRect(morphRect(cueMask, w, h, bridgeR, true), w, h, bridgeR, false);
      for (let i = 0; i < total; i++) {
        if (insideMask[i] && bridgedCue[i]) raw[i] = 1;
      }
    }
  }

  // Open(1) drops single-pixel noise; Close(2) bridges tiny micro-gaps on textured terrain roofs
  let clean = morphRect(morphRect(raw, w, h, 1, false), w, h, 1, true);
  clean = morphRect(morphRect(clean, w, h, 2, true), w, h, 2, false);
  return { mask: clean, threshold: cut, activePatternUsed, gainR, gainG, gainB };
}

function extractConnectedComponents(mask, w, h) {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const components = [];
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || visited[start]) continue;
    let qh = 0;
    let qt = 0;
    visited[start] = 1;
    queue[qt++] = start;
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    const pixels = [];
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      pixels.push(idx);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[qt++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[qt++] = idx + 1; }
      if (y > 0 && mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; queue[qt++] = idx - w; }
      if (y + 1 < h && mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; queue[qt++] = idx + w; }
    }
    components.push({ pixels, area: pixels.length, minX, maxX, minY, maxY });
  }
  return components;
}

// Moore-neighbor boundary trace on a binary mask (with 1-pixel zero padding guaranteed around foreground)
function traceBinaryBoundary(binary, bw, bh) {
  let sx = -1;
  let sy = -1;
  outer: for (let y = 0; y < bh; y++) {
    const row = y * bw;
    for (let x = 0; x < bw; x++) {
      if (binary[row + x]) { sx = x; sy = y; break outer; }
    }
  }
  if (sx < 0) return [];
  const dx = [-1, -1, 0, 1, 1, 1, 0, -1];
  const dy = [0, -1, -1, -1, 0, 1, 1, 1];
  const boundary = [{ x: sx, y: sy }];
  let cx = sx;
  let cy = sy;
  let backDir = 0;
  const maxSteps = Math.max(64, bw * bh * 3);
  for (let step = 0; step < maxSteps; step++) {
    let moved = false;
    for (let k = 0; k < 8; k++) {
      const dir = (backDir + k) % 8;
      const nx = cx + dx[dir];
      const ny = cy + dy[dir];
      if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && binary[ny * bw + nx]) {
        if (nx === sx && ny === sy && boundary.length > 2) {
          moved = false;
          break;
        }
        boundary.push({ x: nx, y: ny });
        cx = nx;
        cy = ny;
        backDir = (dir + 5) % 8;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  return boundary;
}

// Extract crisp outer contour AND significant interior holes (courtyards, rings, open ruin interiors!)
function traceComplexComponentWithHoles(comp, w, h, { minHolePixels = 20 } = {}) {
  const bw = comp.maxX - comp.minX + 3;
  const bh = comp.maxY - comp.minY + 3;
  const local = new Uint8Array(bw * bh);
  for (const idx of comp.pixels) {
    const lx = (idx % w) - comp.minX + 1;
    const ly = Math.floor(idx / w) - comp.minY + 1;
    local[ly * bw + lx] = 1;
  }

  // Flood-fill exterior background starting at padded border (0, 0)
  const ext = new Uint8Array(bw * bh);
  const q = new Int32Array(bw * bh);
  let qh = 0;
  let qt = 0;
  ext[0] = 1;
  q[qt++] = 0;
  while (qh < qt) {
    const i = q[qh++];
    const x = i % bw;
    const y = (i - x) / bw;
    if (x > 0 && !local[i - 1] && !ext[i - 1]) { ext[i - 1] = 1; q[qt++] = i - 1; }
    if (x + 1 < bw && !local[i + 1] && !ext[i + 1]) { ext[i + 1] = 1; q[qt++] = i + 1; }
    if (y > 0 && !local[i - bw] && !ext[i - bw]) { ext[i - bw] = 1; q[qt++] = i - bw; }
    if (y + 1 < bh && !local[i + bw] && !ext[i + bw]) { ext[i + bw] = 1; q[qt++] = i + bw; }
  }

  // Find interior background pockets (!local && !ext)
  const interiorMask = new Uint8Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) {
    if (!local[i] && !ext[i]) interiorMask[i] = 1;
  }
  const holeComps = extractConnectedComponents(interiorMask, bw, bh);
  const holes = [];

  // Fill tiny interior pinholes so outer contour & mask stay solid, keep real courtyards as holes!
  const filledLocal = new Uint8Array(local);
  for (const hc of holeComps) {
    if (hc.area < minHolePixels) {
      for (const hi of hc.pixels) filledLocal[hi] = 1;
      continue;
    }
    const hbw = hc.maxX - hc.minX + 3;
    const hbh = hc.maxY - hc.minY + 3;
    const hBin = new Uint8Array(hbw * hbh);
    for (const hi of hc.pixels) {
      const lx = (hi % bw) - hc.minX + 1;
      const ly = Math.floor(hi / bw) - hc.minY + 1;
      hBin[ly * hbw + lx] = 1;
    }
    const hBound = traceBinaryBoundary(hBin, hbw, hbh);
    if (hBound.length < 3) continue;
    const hWorld = hBound.map(p => ({
      x: (p.x - 1 + hc.minX - 1 + comp.minX + 0.5) / w,
      y: (p.y - 1 + hc.minY - 1 + comp.minY + 0.5) / h,
    }));
    const hSimp = simplifyClosedPolygon(hWorld, 0.0028, 220);
    if (hSimp.length >= 3) {
      holes.push(hSimp.map(p => [
        Number(Math.min(1, Math.max(0, p.x)).toFixed(5)),
        Number(Math.min(1, Math.max(0, p.y)).toFixed(5)),
      ]));
    }
  }

  // Trace outer boundary on solid-filled silhouette (ensures clean outer perimeter)
  const solidOuter = new Uint8Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) solidOuter[i] = ext[i] ? 0 : 1;
  const outerBound = traceBinaryBoundary(solidOuter, bw, bh);
  if (outerBound.length < 3) return null;
  const outerWorld = outerBound.map(p => ({
    x: (p.x - 1 + comp.minX + 0.5) / w,
    y: (p.y - 1 + comp.minY + 0.5) / h,
  }));
  const outerSimp = simplifyClosedPolygon(outerWorld, 0.0025, 360);
  if (outerSimp.length < 3) return null;

  return {
    outer: outerSimp.map(p => [
      Number(Math.min(1, Math.max(0, p.x)).toFixed(5)),
      Number(Math.min(1, Math.max(0, p.y)).toFixed(5)),
    ]),
    holes: holes.slice(0, 8),
  };
}

/**
 * One-shot 3D terrain cutout scanner.
 * Compares emptyTableFrame vs currentFrame (plus optional structured-light patternFrame)
 * and extracts complex 3D object silhouettes with preserved interior courtyards.
 */
export function scan3dTerrainCutoutsFromFrames(emptyFrame, currentFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  patternFrame = null,
  patternSpec = null,
  sensitivity = "balanced",
  paddingMm = 2,
  minSpanIn = 0.75,
  minAreaIn2 = 0.4,
  minHoleAreaIn2 = 0.85,
  maxAreaFraction = 0.72,
  maxRegions = 36,
  maxDim = 560,
  threshold = null,
  suppressShadows = true,
} = {}) {
  if (!emptyFrame?.rgba || !currentFrame?.rgba) {
    throw new Error("Both empty table reference and current table scan frame are required.");
  }
  const refSmall = downsampleRgba(emptyFrame, maxDim);
  const curSmall = downsampleRgba(currentFrame, maxDim, refSmall.width, refSmall.height);
  const patSmall = patternFrame?.rgba ? downsampleRgba(patternFrame, maxDim, refSmall.width, refSmall.height) : null;
  const w = refSmall.width;
  const h = refSmall.height;

  const { mask: rawMask, threshold: usedThreshold, activePatternUsed, gainR, gainG, gainB } = buildForegroundDiffMask(
    refSmall,
    curSmall,
    { tableContour, sensitivity, threshold, patternSmall: patSmall, patternSpec, suppressShadows },
  );

  const boardWIn = Math.max(1, toInches(physicalSize?.width || 44, physicalSize?.unit || "in"));
  const boardHIn = Math.max(1, toInches(physicalSize?.height || 30, physicalSize?.unit || "in"));
  const boardWMm = boardWIn * 25.4;
  const boardHMm = boardHIn * 25.4;
  const padMmClean = Math.max(0, Math.min(15, Number(paddingMm) || 0));
  const padRx = padMmClean > 0 ? (padMmClean / boardWMm) * w : 0;
  const padRy = padMmClean > 0 ? (padMmClean / boardHMm) * h : 0;
  const paddedMask = (padRx >= 0.45 || padRy >= 0.45) ? dilateDisk(rawMask, w, h, padRx, padRy) : rawMask;

  const components = extractConnectedComponents(paddedMask, w, h);
  components.sort((a, b) => b.area - a.area);

  const pxAreaIn2 = (boardWIn / w) * (boardHIn / h);
  const minHolePixels = Math.max(16, Math.round(minHoleAreaIn2 / Math.max(1e-6, pxAreaIn2)));

  const regions = [];
  for (const comp of components) {
    if (regions.length >= maxRegions) break;
    const areaFrac = comp.area / (w * h);
    if (areaFrac > maxAreaFraction) continue;
    const spanWIn = ((comp.maxX - comp.minX + 1) / w) * boardWIn;
    const spanHIn = ((comp.maxY - comp.minY + 1) / h) * boardHIn;
    const areaIn2 = comp.area * pxAreaIn2;
    if (Math.max(spanWIn, spanHIn) < minSpanIn || areaIn2 < minAreaIn2) continue;

    const traced = traceComplexComponentWithHoles(comp, w, h, { minHolePixels });
    if (!traced?.outer || traced.outer.length < 3) continue;

    const idx = regions.length + 1;
    regions.push({
      id: `scan-3d-${idx}`,
      label: `3D Cutout ${idx}`,
      outer: traced.outer,
      holes: traced.holes,
      areaIn2: Number(areaIn2.toFixed(2)),
      spanIn: [Number(spanWIn.toFixed(2)), Number(spanHIn.toFixed(2))],
      boundsNorm: [
        Number((comp.minX / w).toFixed(5)),
        Number((comp.minY / h).toFixed(5)),
        Number(((comp.maxX + 1) / w).toFixed(5)),
        Number(((comp.maxY + 1) / h).toFixed(5)),
      ],
    });
  }

  return {
    regions,
    meta: {
      analysisWidth: w,
      analysisHeight: h,
      threshold: Number(usedThreshold.toFixed(2)),
      activePatternUsed,
      paddingMm: padMmClean,
      sensitivity,
      gains: [Number(gainR.toFixed(3)), Number(gainG.toFixed(3)), Number(gainB.toFixed(3))],
    },
  };
}

/**
 * Convert scanned 3D silhouette regions into standard Core v2.5.0-compatible `kind: "cutout"` stamps.
 * Every stamp passes TT-Beamer's `normalizeStamp` unmodified and behaves identically to manually
 * painted Cutout Brush strokes (editable, erasable, movable, undoable, synced live to /output/).
 */
export function scannedRegionsToCutoutStamps(regions, { idPrefix = null } = {}) {
  const prefix = idPrefix || `cutout-scan-${Date.now().toString(36)}`;
  const stamps = [];
  for (let i = 0; i < (Array.isArray(regions) ? regions.length : 0); i++) {
    const reg = regions[i];
    if (!Array.isArray(reg?.outer) || reg.outer.length < 3) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of reg.outer) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const parentId = `${prefix}-${i + 1}`;
    stamps.push({
      id: parentId,
      kind: "cutout",
      cutoutShape: "brush",
      sourceTag: "cutout-poly",
      center: [Number(((minX + maxX) * 0.5).toFixed(5)), Number(((minY + maxY) * 0.5).toFixed(5))],
      points: reg.outer.slice(0, 390),
      brushSizeIn: 0.35,
      color: "#000000",
      strokeColor: "#000000",
      label: reg.label || `3D Cutout ${i + 1}`,
    });

    const holes = Array.isArray(reg.holes) ? reg.holes : [];
    for (let hIdx = 0; hIdx < holes.length; hIdx++) {
      const hole = holes[hIdx];
      if (!Array.isArray(hole) || hole.length < 3) continue;
      let hMinX = Infinity, hMaxX = -Infinity, hMinY = Infinity, hMaxY = -Infinity;
      for (const [x, y] of hole) {
        if (x < hMinX) hMinX = x;
        if (x > hMaxX) hMaxX = x;
        if (y < hMinY) hMinY = y;
        if (y > hMaxY) hMaxY = y;
      }
      stamps.push({
        id: `${parentId}-h${hIdx + 1}`,
        kind: "cutout",
        cutoutShape: "brush",
        sourceTag: `cutout-hole:${parentId}`,
        center: [Number(((hMinX + hMaxX) * 0.5).toFixed(5)), Number(((hMinY + hMaxY) * 0.5).toFixed(5))],
        points: hole.slice(0, 390),
        brushSizeIn: 0.35,
        color: "#000000",
        strokeColor: "#000000",
        label: `${reg.label || `3D Cutout ${i + 1}`} (hole)`,
      });
    }
  }
  return stamps;
}
