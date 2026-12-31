// One-Shot 3D Environment Terrain Cutout Scanner.
// Pure ES module usable both in Browser (live camera + projector dark/checker flash) and Node unit tests.
//
// Compares a rectified empty-table reference frame against a one-shot scan frame of the table
// with physical 3D objects placed on it (ruins, walls, hills, trees, multi-story buildings, hollow
// courtyards, scatter terrain), using:
//   1. Smooth 2D IRLS polynomial illumination normalization (immune to shifting window daylight,
//      overhead lamp hotspots, camera AWB/exposure drift, and heavy terrain coverage up to ~45%).
//   2. Seam-aware micro-registration tolerance (±1..2 px around pre-existing table joints/lines)
//      with seam-bridging for objects straddling a table seam.
//   3. Dual-light cast-shadow suppression + enclosed flat-top restoration (rejects soft ambient
//      shadows without eating flat plastic/stone roofs or empty hollow courtyards!).
//   4. Hysteresis core-to-boundary segmentation with tight morphology (zero oversized halos).
//   5. Optional locally-normalized structured-light cue for unpainted white-on-white 3D pieces.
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
  low: Object.freeze({
    id: "low", label: "Low",
    noiseMult: 5.0, minCut: 32, supportRatio: 0.78, chromaWeight: 1.05,
    shadowRatioMin: 0.40, minBoundaryEdgeP70: 11.0, minEdgeFrac: 0.35,
  }),
  balanced: Object.freeze({
    id: "balanced", label: "Balanced",
    noiseMult: 4.1, minCut: 24, supportRatio: 0.76, chromaWeight: 1.15,
    shadowRatioMin: 0.41, minBoundaryEdgeP70: 9.0, minEdgeFrac: 0.30,
  }),
  high: Object.freeze({
    id: "high", label: "High",
    noiseMult: 3.2, minCut: 18, supportRatio: 0.74, chromaWeight: 1.30,
    shadowRatioMin: 0.39, minBoundaryEdgeP70: 7.5, minEdgeFrac: 0.28,
  }),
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

function simplifyClosedPolygon(pts, epsilon = 0.0022, maxVertices = 360) {
  if (!Array.isArray(pts) || pts.length <= 3) return pts || [];
  let eps = Math.max(0.0005, epsilon);
  let best = pts;
  for (let attempt = 0; attempt < 8; attempt++) {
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

// Smooth circular dilation for optional physical mm padding around 3D terrain silhouettes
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

function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    if (piv !== col) {
      const tmp = M[col];
      M[col] = M[piv];
      M[piv] = tmp;
    }
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map(row => row[n]);
}

function evalQuadBasis(u, v) {
  return [1, u, v, u * u, u * v, v * v];
}

// Robust IRLS smooth 2D quadratic illumination ratio field per RGB channel (6 terms).
// Eliminates spatial daylight/window shifts, overhead lamp hotspots, and camera AWB drift
// while remaining globally stiff so even heavily occluded table quadrants never extrapolate/overshoot.
function fitSpatialIlluminationField(refSmall, curSmall, insideMask) {
  const w = refSmall.width;
  const h = refSmall.height;
  const k = 6;
  const samples = [];
  const step = Math.max(2, Math.round(Math.min(w, h) / 68));
  for (let y = 3; y < h - 3; y += step) {
    const v = (y + 0.5) / h - 0.5;
    for (let x = 3; x < w - 3; x += step) {
      const idx = y * w + x;
      if (insideMask && !insideMask[idx]) continue;
      const off = idx * 4;
      const rr = refSmall.rgba[off];
      const rg = refSmall.rgba[off + 1];
      const rb = refSmall.rgba[off + 2];
      if (rr < 22 || rg < 22 || rb < 22 || rr > 250 || rg > 250 || rb > 250) continue;
      const u = (x + 0.5) / w - 0.5;
      samples.push({
        b: evalQuadBasis(u, v),
        r: curSmall.rgba[off] / rr,
        g: curSmall.rgba[off + 1] / rg,
        bl: curSmall.rgba[off + 2] / rb,
        w: 1.0,
        res: 0,
      });
    }
  }
  if (samples.length < 40) return null;

  let cR = [1, 0, 0, 0, 0, 0];
  let cG = [1, 0, 0, 0, 0, 0];
  let cB = [1, 0, 0, 0, 0, 0];

  for (let iter = 0; iter < 5; iter++) {
    const fitChannel = (key) => {
      const A = Array.from({ length: k }, () => new Array(k).fill(0));
      const rhs = new Array(k).fill(0);
      for (let sIdx = 0; sIdx < samples.length; sIdx++) {
        const s = samples[sIdx];
        const wt = s.w;
        const y = s[key];
        const bv = s.b;
        for (let i = 0; i < k; i++) {
          rhs[i] += wt * bv[i] * y;
          for (let j = i; j < k; j++) A[i][j] += wt * bv[i] * bv[j];
        }
      }
      for (let i = 0; i < k; i++) {
        // Gentle ridge regularization on quadratic terms prevents edge overshoot under heavy occlusion
        A[i][i] += i >= 3 ? 2e-3 : 1e-4;
        for (let j = 0; j < i; j++) A[i][j] = A[j][i];
      }
      return solveLinearSystem(A, rhs);
    };
    const nextR = fitChannel("r");
    const nextG = fitChannel("g");
    const nextB = fitChannel("bl");
    if (!nextR || !nextG || !nextB) break;
    cR = nextR;
    cG = nextG;
    cB = nextB;

    const resList = [];
    for (let sIdx = 0; sIdx < samples.length; sIdx++) {
      const s = samples[sIdx];
      const bv = s.b;
      let pr = 0, pg = 0, pb = 0;
      for (let i = 0; i < k; i++) {
        pr += cR[i] * bv[i];
        pg += cG[i] * bv[i];
        pb += cB[i] * bv[i];
      }
      s.res = Math.hypot(s.r - pr, s.g - pg, s.bl - pb);
      resList.push(s.res);
    }
    resList.sort((a, b) => a - b);
    const mad = Math.max(0.014, resList[Math.floor(resList.length * 0.45)] || 0.03);
    const cutoff = mad * 2.8;
    for (let sIdx = 0; sIdx < samples.length; sIdx++) {
      const s = samples[sIdx];
      const q = s.res / cutoff;
      s.w = q >= 1.8 ? 0.001 : 1 / (1 + q * q * q * q);
    }
  }
  return { cR, cG, cB };
}

// Structured-light 3D cue extractor from (darkFrame, checkerFrame) pair (optional opt-in mode).
// Uses local tile brightness/contrast normalization so projector corner vignetting never causes
// checkerboard false positives on empty table areas.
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

  // Fit smooth bilinear left/right & top/bottom bright/dark projector response so corner vignetting
  // never triggers false occlusions, while large central 3D objects never collapse local contrast.
  const qBright = [[], [], [], []]; // [TL, TR, BL, BR]
  const qDark = [[], [], [], []];
  const allBright = [];
  const allDark = [];
  const halfW = w * 0.5;
  const halfH = h * 0.5;

  for (let y = 0; y < h; y++) {
    const qy = y < halfH ? 0 : 2;
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (!st) continue;
      const qi = qy + (x < halfW ? 0 : 1);
      if (st === 1) {
        if ((x & 1) === 0 && (y & 1) === 0) {
          qBright[qi].push(deltaLum[idx]);
          allBright.push(deltaLum[idx]);
        }
      } else if (st === -1) {
        if ((x & 1) === 0 && (y & 1) === 0) {
          qDark[qi].push(deltaLum[idx]);
          allDark.push(deltaLum[idx]);
        }
      }
    }
  }

  const pct = (arr, p, fb = 0) => {
    if (!arr.length) return fb;
    arr.sort((a, b) => a - b);
    return arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];
  };
  const medBright = pct(allBright, 0.5, 0);
  const medDark = pct(allDark, 0.5, 0);
  const contrast = medBright - medDark;
  if (contrast < 18) {
    return { valid: false, contrast, phaseShiftMask: null, occludedBrightMask: null };
  }
  const qb = qBright.map(a => pct(a, 0.55, medBright));
  const qd = qDark.map(a => pct(a, 0.45, medDark));

  const phaseShiftMask = new Uint8Array(total);
  const occludedBrightMask = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    const ty = Math.max(0, Math.min(1, ((y + 0.5) / h - 0.25) / 0.5));
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (!st) continue;
      const tx = Math.max(0, Math.min(1, ((x + 0.5) / w - 0.25) / 0.5));
      const lb = (qb[0] * (1 - tx) + qb[1] * tx) * (1 - ty) + (qb[2] * (1 - tx) + qb[3] * tx) * ty;
      const ld = (qd[0] * (1 - tx) + qd[1] * tx) * (1 - ty) + (qd[2] * (1 - tx) + qd[3] * tx) * ty;
      const lc = Math.max(14, lb - ld);
      const darkLiftCut = ld + Math.max(14, lc * 0.48);
      const brightDropCut = ld + lc * 0.24;
      if (st === -1 && deltaLum[idx] >= darkLiftCut) {
        phaseShiftMask[idx] = 1;
      } else if (st === 1 && deltaLum[idx] <= brightDropCut && lb - deltaLum[idx] >= 16) {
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
      if (hasContour) {
        insideMask[y * w + x] = pointInPolygonXY(u, v, tableContour) ? 1 : 0;
      } else {
        // Ignore outermost 2px camera-warp edge border to prevent edge-clipping slivers
        insideMask[y * w + x] = (x >= 2 && x < w - 2 && y >= 2 && y < h - 2) ? 1 : 0;
      }
    }
  }

  // 1. Fit smooth 2D polynomial illumination field (with global median fallback for dark/tiny frames)
  const field = fitSpatialIlluminationField(refSmall, curSmall, insideMask);
  let fallbackGainR = 1;
  let fallbackGainG = 1;
  let fallbackGainB = 1;
  if (!field) {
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
    const robustMed = (arr) => {
      if (arr.length < 24) return 1;
      arr.sort((a, b) => a - b);
      return Math.min(2.0, Math.max(0.45, arr[Math.floor(arr.length * 0.5)]));
    };
    fallbackGainR = robustMed(ratiosR);
    fallbackGainG = robustMed(ratiosG);
    fallbackGainB = robustMed(ratiosB);
  }

  const gainR = field ? Math.min(2.2, Math.max(0.42, field.cR[0])) : fallbackGainR;
  const gainG = field ? Math.min(2.2, Math.max(0.42, field.cG[0])) : fallbackGainG;
  const gainB = field ? Math.min(2.2, Math.max(0.42, field.cB[0])) : fallbackGainB;

  // Precompute illumination-normalized reference RGB + luminance + gradients
  const refNorm = new Float32Array(total * 3);
  const refLum = new Float32Array(total);
  const curLum = new Float32Array(total);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h - 0.5;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w - 0.5;
      let gr = fallbackGainR;
      let gg = fallbackGainG;
      let gb = fallbackGainB;
      if (field) {
        const bv = evalQuadBasis(u, v);
        const { cR, cG, cB } = field;
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < 6; i++) {
          r += cR[i] * bv[i];
          g += cG[i] * bv[i];
          b += cB[i] * bv[i];
        }
        gr = Math.min(2.2, Math.max(0.42, r));
        gg = Math.min(2.2, Math.max(0.42, g));
        gb = Math.min(2.2, Math.max(0.42, b));
      }
      const idx = y * w + x;
      const off = idx * 4;
      const rr = Math.min(255, refSmall.rgba[off] * gr);
      const rg = Math.min(255, refSmall.rgba[off + 1] * gg);
      const rb = Math.min(255, refSmall.rgba[off + 2] * gb);
      refNorm[idx * 3] = rr;
      refNorm[idx * 3 + 1] = rg;
      refNorm[idx * 3 + 2] = rb;
      refLum[idx] = 0.299 * rr + 0.587 * rg + 0.114 * rb;
      curLum[idx] = 0.299 * curSmall.rgba[off] + 0.587 * curSmall.rgba[off + 1] + 0.114 * curSmall.rgba[off + 2];
    }
  }

  const refGrad = new Float32Array(total);
  const curGrad = new Float32Array(total);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      // Central-difference vector RGB + luminance gradient magnitude (catches isoluminant color edges too)
      refGrad[idx] = 0.5 * Math.hypot(refLum[idx + 1] - refLum[idx - 1], refLum[idx + w] - refLum[idx - w]);
      const oL = (idx - 1) * 4;
      const oR = (idx + 1) * 4;
      const oU = (idx - w) * 4;
      const oD = (idx + w) * 4;
      const gxR = curSmall.rgba[oR] - curSmall.rgba[oL];
      const gxG = curSmall.rgba[oR + 1] - curSmall.rgba[oL + 1];
      const gxB = curSmall.rgba[oR + 2] - curSmall.rgba[oL + 2];
      const gyR = curSmall.rgba[oD] - curSmall.rgba[oU];
      const gyG = curSmall.rgba[oD + 1] - curSmall.rgba[oU + 1];
      const gyB = curSmall.rgba[oD + 2] - curSmall.rgba[oU + 2];
      const lGrad = 0.5 * Math.hypot(curLum[idx + 1] - curLum[idx - 1], curLum[idx + w] - curLum[idx - w]);
      const cGrad = 0.5 * Math.sqrt((gxR * gxR + gxG * gxG + gxB * gxB + gyR * gyR + gyG * gyG + gyB * gyB) / 3);
      curGrad[idx] = Math.max(lGrad, cGrad);
    }
  }

  // Locate pre-existing high-contrast reference seams/lines (table panel joints, table borders)
  const nearRefSeam = new Uint8Array(total);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      if (refGrad[y * w + x] >= 12) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            nearRefSeam[(y + dy) * w + (x + dx)] = 1;
          }
        }
      }
    }
  }

  // 2. Shift-tolerant perceptual color + texture diff + dual-light cast-shadow suppression
  const shifts = [
    [0, 0], [-1, 0], [1, 0], [0, -1], [0, 1],
    [-1, -1], [1, -1], [-1, 1], [1, 1],
    [-2, 0], [2, 0], [0, -2], [0, 2],
  ];

  const diffs = new Float32Array(total);
  const rawDiffsNoShadow = new Float32Array(total);
  const addedEdgeArr = new Float32Array(total);
  const sampleDiffs = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!insideMask[idx]) continue;
      const off = idx * 4;
      const cr = curSmall.rgba[off];
      const cg = curSmall.rgba[off + 1];
      const cb = curSmall.rgba[off + 2];
      const lCur = curLum[idx];

      // Allow ±2px shift matching near pre-existing seams, ±1px elsewhere inside interior
      const canShift2 = x >= 2 && x < w - 2 && y >= 2 && y < h - 2;
      const canShift1 = x >= 1 && x < w - 1 && y >= 1 && y < h - 1;
      const tapCount = (nearRefSeam[idx] && canShift2) ? shifts.length : (canShift1 ? 5 : 1);

      let bestD2 = Infinity;
      let bestIdx = idx;
      let maxRefG = refGrad[idx];
      for (let s = 0; s < tapCount; s++) {
        const sIdx = (y + shifts[s][1]) * w + (x + shifts[s][0]);
        const s3 = sIdx * 3;
        const dr = cr - refNorm[s3];
        const dg = cg - refNorm[s3 + 1];
        const db = cb - refNorm[s3 + 2];
        const d2 = dr * dr + dg * dg + db * db;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIdx = sIdx;
        }
        if (refGrad[sIdx] > maxRefG) maxRefG = refGrad[sIdx];
      }

      const b3 = bestIdx * 3;
      const rr = refNorm[b3];
      const rg = refNorm[b3 + 1];
      const rb = refNorm[b3 + 2];
      const lRef = refLum[bestIdx];
      const dl = lCur - lRef;
      const rgbDist = Math.sqrt(bestD2 / 3);
      const c1Ref = rr - rg;
      const c1Cur = cr - cg;
      const c2Ref = rb - 0.5 * (rr + rg);
      const c2Cur = cb - 0.5 * (cr + cg);
      const chromaDiff = Math.hypot(c1Cur - c1Ref, c2Cur - c2Ref) * 0.65;

      let d = Math.max(rgbDist, Math.abs(dl) * 0.85 + chromaDiff * preset.chromaWeight);
      const addedTexture = Math.max(0, curGrad[idx] - maxRefG * 1.15);
      addedEdgeArr[idx] = addedTexture;
      if (addedTexture > 10) {
        d = Math.max(d, addedTexture * 1.25);
      }
      rawDiffsNoShadow[idx] = d;

      // Suppress smooth subtle lamp specular brightening lobes on bare table (lRatio <= 1.18, zero texture)
      if (suppressShadows && dl > 4 && lRef > 50) {
        const lRatio = lCur / Math.max(1, lRef);
        if (lRatio <= 1.18 && addedTexture < 8 && chromaDiff < 12) {
          d *= 0.22;
        }
      }

      // Physics-based smooth cast-shadow suppression:
      // Rejects neutral shadows AND deep dual-light shadows (warm ceiling lamp blocked -> lit by cool skylight,
      // including slight blue ambient scatter kB <= 1.26) while keeping real neutral/warm 3D walls & crisp edges!
      if (suppressShadows && dl < -4 && lRef > 34) {
        const lRatio = lCur / Math.max(1, lRef);
        const kR = cr / Math.max(12, rr);
        const kG = cg / Math.max(12, rg);
        const kB = cb / Math.max(12, rb);
        const ratioSpread = Math.max(kR, kG, kB) - Math.min(kR, kG, kB);
        const allDimmed = kR < 0.99 && kG < 0.99 && kB < 0.99;
        const isCoolSkylightShadow = kR <= kG + 0.04 && kG <= kB + 0.06 && kR < 0.95 && kG < 0.97 && kB <= 1.26 && ratioSpread < 0.52;
        const isWarmLampShadow = kB <= kG + 0.04 && kG <= kR + 0.05 && allDimmed && ratioSpread < 0.13;
        const isNeutralShadow = allDimmed && ratioSpread < 0.16;
        if (lRatio >= preset.shadowRatioMin && lRatio <= 0.98 && addedTexture < 9 && curGrad[idx] < 11
          && (isNeutralShadow || isCoolSkylightShadow || isWarmLampShadow)) {
          d *= 0.12;
        }
      }

      diffs[idx] = d;
      if ((x & 1) === 0 && (y & 1) === 0) sampleDiffs.push(d);
    }
  }

  let coreCut = threshold;
  if (!Number.isFinite(coreCut)) {
    sampleDiffs.sort((a, b) => a - b);
    // Use lower percentiles (p35, p65) so heavy 3D terrain coverage (up to ~40% of table) never inflates threshold
    const p35 = sampleDiffs[Math.floor(sampleDiffs.length * 0.35)] ?? 2;
    const p65 = sampleDiffs[Math.floor(sampleDiffs.length * 0.65)] ?? 5;
    const noiseFloor = Math.max(2.4, p65 - p35);
    coreCut = Math.min(48, Math.max(preset.minCut, p35 + noiseFloor * preset.noiseMult));
  }
  const supportCut = Math.max(13, coreCut * (preset.supportRatio || 0.78));

  // 3. Hysteresis core-to-boundary segmentation (high-confidence seeds grow strictly to crisp object support)
  const coreRaw = new Uint8Array(total);
  const suppRaw = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (!insideMask[i]) continue;
    if (diffs[i] >= coreCut) coreRaw[i] = 1;
    if (diffs[i] >= supportCut) suppRaw[i] = 1;
  }
  const coreClean = morphRect(morphRect(coreRaw, w, h, 1, false), w, h, 1, true);
  const hyst = new Uint8Array(total);
  const q = new Int32Array(total);
  let qh = 0;
  let qt = 0;
  for (let i = 0; i < total; i++) {
    if (coreClean[i]) {
      hyst[i] = 1;
      q[qt++] = i;
    }
  }
  while (qh < qt) {
    const i = q[qh++];
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0 && suppRaw[i - 1] && !hyst[i - 1]) { hyst[i - 1] = 1; q[qt++] = i - 1; }
    if (x + 1 < w && suppRaw[i + 1] && !hyst[i + 1]) { hyst[i + 1] = 1; q[qt++] = i + 1; }
    if (y > 0 && suppRaw[i - w] && !hyst[i - w]) { hyst[i - w] = 1; q[qt++] = i - w; }
    if (y + 1 < h && suppRaw[i + w] && !hyst[i + w]) { hyst[i + w] = 1; q[qt++] = i + w; }
  }

  // 4. Optional structured-light fusion (only when caller explicitly passes patternFrame)
  let activePatternUsed = false;
  if (patternSmall && patternSmall.width === w && patternSmall.height === h) {
    const cue = computeActivePattern3dCue(curSmall, patternSmall, patternSpec, insideMask);
    if (cue.valid) {
      activePatternUsed = true;
      const cleanPhase = cue.phaseShiftMask ? morphRect(morphRect(cue.phaseShiftMask, w, h, 1, false), w, h, 1, true) : null;
      const cleanOcc = cue.occludedBrightMask ? morphRect(morphRect(cue.occludedBrightMask, w, h, 1, false), w, h, 1, true) : null;
      const cols = Math.max(4, Math.min(32, Number(patternSpec?.cols) || 16));
      const rows = Math.max(4, Math.min(24, Number(patternSpec?.rows) || 10));
      const cellPx = Math.max(8, Math.min(w / cols, h / rows));
      const bridgeR = Math.max(3, Math.min(10, Math.round(cellPx * 0.38)));
      const nearPhase = cleanPhase ? morphRect(cleanPhase, w, h, Math.min(14, Math.round(cellPx * 0.68)), true) : null;
      const cueMask = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        if (!insideMask[i]) continue;
        if (cleanPhase?.[i]) {
          cueMask[i] = 1;
        } else if (cleanOcc?.[i] && nearPhase?.[i]) {
          cueMask[i] = 1;
        }
      }
      const bridgedCue = morphRect(morphRect(cueMask, w, h, bridgeR, true), w, h, bridgeR, false);
      for (let i = 0; i < total; i++) {
        if (insideMask[i] && bridgedCue[i]) hyst[i] = 1;
      }
    }
  }

  // 5. Seam-bridging for real objects straddling a pre-existing dark table seam (bridges strictly
  //    continuous nearRefSeam gaps up to 6px wide when flanked on opposite sides by foreground)
  const bridged = new Uint8Array(hyst);
  for (let y = 6; y < h - 6; y++) {
    for (let x = 6; x < w - 6; x++) {
      const idx = y * w + x;
      if (hyst[idx] || !nearRefSeam[idx] || !insideMask[idx]) continue;
      let hitL = false, hitR = false, hitU = false, hitD = false;
      for (let k = 1; k <= 6; k++) {
        if (hyst[idx - k]) { hitL = true; break; }
        if (!nearRefSeam[idx - k]) break;
      }
      if (hitL) {
        for (let k = 1; k <= 6; k++) {
          if (hyst[idx + k]) { hitR = true; break; }
          if (!nearRefSeam[idx + k]) break;
        }
      }
      if (hitL && hitR) { bridged[idx] = 1; continue; }
      for (let k = 1; k <= 6; k++) {
        if (hyst[idx - k * w]) { hitU = true; break; }
        if (!nearRefSeam[idx - k * w]) break;
      }
      if (hitU) {
        for (let k = 1; k <= 6; k++) {
          if (hyst[idx + k * w]) { hitD = true; break; }
          if (!nearRefSeam[idx + k * w]) break;
        }
      }
      if (hitU && hitD) bridged[idx] = 1;
    }
  }

  // 6. Enclosed flat-top / smooth-wall restoration:
  // Use crisp perimeter edges alongside `bridged` to close loops around smooth reflective/flat
  // 3D surfaces (brushed metal cylinders, flat plastic roofs), then fill ONLY enclosed pixels that
  // genuinely differ from the empty table (rawDiffsNoShadow >= supportCut). Open courtyards stay OPEN!
  const wallEdgeMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (bridged[i] || (insideMask[i] && addedEdgeArr[i] >= 10.5 && rawDiffsNoShadow[i] >= supportCut * 0.85)) {
      wallEdgeMask[i] = 1;
    }
  }
  const edgeClosed = morphRect(morphRect(wallEdgeMask, w, h, 1, true), w, h, 1, false);
  const ext = new Uint8Array(total);
  qh = 0;
  qt = 0;
  for (let x = 0; x < w; x++) {
    if (!edgeClosed[x]) { ext[x] = 1; q[qt++] = x; }
    const b = (h - 1) * w + x;
    if (!edgeClosed[b]) { ext[b] = 1; q[qt++] = b; }
  }
  for (let y = 1; y < h - 1; y++) {
    const l = y * w;
    const r = y * w + w - 1;
    if (!edgeClosed[l]) { ext[l] = 1; q[qt++] = l; }
    if (!edgeClosed[r]) { ext[r] = 1; q[qt++] = r; }
  }
  while (qh < qt) {
    const i = q[qh++];
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0 && !edgeClosed[i - 1] && !ext[i - 1]) { ext[i - 1] = 1; q[qt++] = i - 1; }
    if (x + 1 < w && !edgeClosed[i + 1] && !ext[i + 1]) { ext[i + 1] = 1; q[qt++] = i + 1; }
    if (y > 0 && !edgeClosed[i - w] && !ext[i - w]) { ext[i - w] = 1; q[qt++] = i - w; }
    if (y + 1 < h && !edgeClosed[i + w] && !ext[i + w]) { ext[i + w] = 1; q[qt++] = i + w; }
  }
  // Fill ONLY enclosed interior pockets that both genuinely differ from the empty table AND touch
  // an already-seeded `bridged` object (so smooth cylinder barrels & flat roofs fill cleanly, while
  // standalone shadow rectangles with zero core pixels can never spawn false cutouts!).
  const enclosedCand = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (insideMask[i] && !edgeClosed[i] && !ext[i] && rawDiffsNoShadow[i] >= supportCut) {
      enclosedCand[i] = 1;
    }
  }
  const fillVis = new Uint8Array(total);
  qh = 0;
  qt = 0;
  for (let i = 0; i < total; i++) {
    if (!enclosedCand[i]) continue;
    const x = i % w;
    const y = (i - x) / w;
    const touchesCore = (x > 0 && bridged[i - 1]) || (x + 1 < w && bridged[i + 1])
      || (y > 0 && bridged[i - w]) || (y + 1 < h && bridged[i + w])
      || (x > 1 && bridged[i - 2]) || (x + 2 < w && bridged[i + 2])
      || (y > 1 && bridged[i - 2 * w]) || (y + 2 < h && bridged[i + 2 * w]);
    if (touchesCore) {
      fillVis[i] = 1;
      bridged[i] = 1;
      q[qt++] = i;
    }
  }
  while (qh < qt) {
    const i = q[qh++];
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0 && enclosedCand[i - 1] && !fillVis[i - 1]) { fillVis[i - 1] = 1; bridged[i - 1] = 1; q[qt++] = i - 1; }
    if (x + 1 < w && enclosedCand[i + 1] && !fillVis[i + 1]) { fillVis[i + 1] = 1; bridged[i + 1] = 1; q[qt++] = i + 1; }
    if (y > 0 && enclosedCand[i - w] && !fillVis[i - w]) { fillVis[i - w] = 1; bridged[i - w] = 1; q[qt++] = i - w; }
    if (y + 1 < h && enclosedCand[i + w] && !fillVis[i + w]) { fillVis[i + w] = 1; bridged[i + w] = 1; q[qt++] = i + w; }
  }

  // Tight morphology: Open(1) removes stray spikes, Close(1) fills 1px pinholes without bloating masks
  let clean = morphRect(morphRect(bridged, w, h, 1, false), w, h, 1, true);
  clean = morphRect(morphRect(clean, w, h, 1, true), w, h, 1, false);
  return { mask: clean, nearRefSeam, addedEdgeArr, preset, threshold: coreCut, activePatternUsed, gainR, gainG, gainB };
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

  for (const hc of holeComps) {
    if (hc.area < minHolePixels) continue;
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
    const hSimp = simplifyClosedPolygon(hWorld, 0.0025, 220);
    if (hSimp.length >= 3) {
      holes.push(hSimp.map(p => [
        Number(Math.min(1, Math.max(0, p.x)).toFixed(5)),
        Number(Math.min(1, Math.max(0, p.y)).toFixed(5)),
      ]));
    }
  }

  const solidOuter = new Uint8Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) solidOuter[i] = ext[i] ? 0 : 1;
  const outerBound = traceBinaryBoundary(solidOuter, bw, bh);
  if (outerBound.length < 3) return null;
  const outerWorld = outerBound.map(p => ({
    x: (p.x - 1 + comp.minX + 0.5) / w,
    y: (p.y - 1 + comp.minY + 0.5) / h,
  }));
  const outerSimp = simplifyClosedPolygon(outerWorld, 0.0022, 360);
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
 * and extracts tight complex 3D object silhouettes with preserved interior courtyards.
 */
export function scan3dTerrainCutoutsFromFrames(emptyFrame, currentFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  patternFrame = null,
  patternSpec = null,
  sensitivity = "balanced",
  paddingMm = 0,
  minSpanIn = 0.75,
  minAreaIn2 = 0.6,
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

  const {
    mask: rawMask,
    nearRefSeam,
    addedEdgeArr,
    preset,
    threshold: usedThreshold,
    activePatternUsed,
    gainR,
    gainG,
    gainB,
  } = buildForegroundDiffMask(
    refSmall,
    curSmall,
    { tableContour, sensitivity, threshold, patternSmall: patSmall, patternSpec, suppressShadows },
  );

  const boardWIn = Math.max(1, toInches(physicalSize?.width || 44, physicalSize?.unit || "in"));
  const boardHIn = Math.max(1, toInches(physicalSize?.height || 30, physicalSize?.unit || "in"));
  const boardWMm = boardWIn * 25.4;
  const boardHMm = boardHIn * 25.4;
  const pxAreaIn2 = (boardWIn / w) * (boardHIn / h);

  // Filter candidate components BEFORE optional mm padding so boundary edge verification evaluates
  // the exact physical silhouette edge (not a dilated halo)!
  const rawComponents = extractConnectedComponents(rawMask, w, h);
  const verifiedMask = new Uint8Array(w * h);
  for (const comp of rawComponents) {
    const areaFrac = comp.area / (w * h);
    if (areaFrac > maxAreaFraction) continue;
    const bboxW = comp.maxX - comp.minX + 1;
    const bboxH = comp.maxY - comp.minY + 1;
    const spanWIn = (bboxW / w) * boardWIn;
    const spanHIn = (bboxH / h) * boardHIn;
    const areaIn2 = comp.area * pxAreaIn2;
    if (Math.max(spanWIn, spanHIn) < minSpanIn || areaIn2 < minAreaIn2) continue;

    // Reject narrow 1-5px table-seam / border registration slivers lying strictly along a pre-existing ref seam
    if (Math.min(bboxW, bboxH) <= 5) {
      let seamHits = 0;
      for (let k = 0; k < comp.pixels.length; k++) {
        if (nearRefSeam[comp.pixels[k]]) seamHits++;
      }
      if ((seamHits / Math.max(1, comp.area)) > 0.65) continue;
    }

    // Physical Occlusion Boundary Verification (when not using structured-light white-on-white mode):
    // Real physical 3D objects ALWAYS exhibit a crisp added step-edge around their perimeter;
    // soft cast shadows and smooth lighting residuals on empty table have near-zero boundary edge
    // and are strictly rejected at EVERY sensitivity (Low, Balanced, AND High)!
    if (!activePatternUsed && addedEdgeArr) {
      const bEdges = [];
      let strongEdges = 0;
      for (let k = 0; k < comp.pixels.length; k++) {
        const p = comp.pixels[k];
        const x = p % w;
        const y = (p - x) / w;
        if (x <= 3 || x >= w - 4 || y <= 3 || y >= h - 4) continue;
        if (rawMask[p - 1] && rawMask[p + 1] && rawMask[p - w] && rawMask[p + w]) continue;
        if (nearRefSeam[p]) continue;
        let maxLocalEdge = 0;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const e = addedEdgeArr[(y + dy) * w + (x + dx)];
            if (e > maxLocalEdge) maxLocalEdge = e;
          }
        }
        bEdges.push(maxLocalEdge);
        if (maxLocalEdge >= 9.0) strongEdges++;
      }
      if (bEdges.length >= 12) {
        bEdges.sort((a, b) => a - b);
        const p70 = bEdges[Math.floor(bEdges.length * 0.70)] ?? 0;
        const edgeFrac = strongEdges / bEdges.length;
        if (p70 < preset.minBoundaryEdgeP70 || edgeFrac < preset.minEdgeFrac) {
          continue;
        }
      }
    }

    for (let k = 0; k < comp.pixels.length; k++) verifiedMask[comp.pixels[k]] = 1;
  }

  const padMmClean = Math.max(0, Math.min(15, Number(paddingMm) || 0));
  const padRx = padMmClean > 0 ? (padMmClean / boardWMm) * w : 0;
  const padRy = padMmClean > 0 ? (padMmClean / boardHMm) * h : 0;
  const paddedMask = (padRx >= 0.45 || padRy >= 0.45) ? dilateDisk(verifiedMask, w, h, padRx, padRy) : verifiedMask;

  const components = extractConnectedComponents(paddedMask, w, h);
  components.sort((a, b) => b.area - a.area);

  const minHolePixels = Math.max(16, Math.round(minHoleAreaIn2 / Math.max(1e-6, pxAreaIn2)));

  const regions = [];
  for (const comp of components) {
    if (regions.length >= maxRegions) break;
    const areaFrac = comp.area / (w * h);
    if (areaFrac > maxAreaFraction) continue;
    const bboxW = comp.maxX - comp.minX + 1;
    const bboxH = comp.maxY - comp.minY + 1;
    const spanWIn = (bboxW / w) * boardWIn;
    const spanHIn = (bboxH / h) * boardHIn;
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
