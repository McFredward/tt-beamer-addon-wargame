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

// DLP-rainbow-immune & sensor-clip-safe structured-light 3D cue extractor from (darkFrame, patternFrame).
// Uses peak channel lift `max(0, patRGB - darkRGB)` + smoothed per-row bright/dark baselines so
// single-chip DLP rolling-shutter color bands and bright overhead lamp hotspots NEVER trigger false
// occlusions, while 3D height parallax, dark matte surfaces, and mirror/chrome cylinder warps light up cleanly.
function computeActivePattern3dCue(darkSmall, patternSmall, patternSpec = {}, insideMask = null) {
  const w = darkSmall.width;
  const h = darkSmall.height;
  const mode = patternSpec?.mode || "checker";
  const cols = Math.max(4, Math.min(32, Number(patternSpec?.cols) || 24));
  const rows = Math.max(4, Math.min(24, Number(patternSpec?.rows) || 14));
  const total = w * h;
  const peakDelta = new Float32Array(total);
  const darkMaxArr = new Uint8Array(total);
  const patMaxArr = new Uint8Array(total);
  const expectedState = new Int8Array(total); // 1 = bright cell interior, -1 = dark cell interior
  const cellIdArr = new Int32Array(total);
  cellIdArr.fill(-1);

  const rowBright = Array.from({ length: h }, () => []);
  const rowDark = Array.from({ length: h }, () => []);
  const allBright = [];
  const allDark = [];

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    const fy = v * rows;
    const ry = fy - Math.floor(fy);
    const cellR = Math.floor(fy);
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (insideMask && !insideMask[idx]) continue;
      const off = idx * 4;
      const dR = darkSmall.rgba[off];
      const dG = darkSmall.rgba[off + 1];
      const dB = darkSmall.rgba[off + 2];
      const pR = patternSmall.rgba[off];
      const pG = patternSmall.rgba[off + 1];
      const pB = patternSmall.rgba[off + 2];
      const pd = Math.max(0, pR - dR, pG - dG, pB - dB);
      peakDelta[idx] = pd;
      darkMaxArr[idx] = Math.max(dR, dG, dB);
      patMaxArr[idx] = Math.max(pR, pG, pB);

      if (mode === "bright") {
        expectedState[idx] = 1;
        cellIdArr[idx] = 0;
        if ((x & 1) === 0) { rowBright[y].push(pd); allBright.push(pd); }
        continue;
      }
      if (x < 3 || x >= w - 3 || y < 3 || y >= h - 3) continue;
      const u = (x + 0.5) / w;
      const fx = u * cols;
      const rx = fx - Math.floor(fx);
      const cellC = Math.floor(fx);
      const margin = mode === "stripes"
        ? Math.min(rx, 1 - rx)
        : Math.min(rx, 1 - rx, ry, 1 - ry);
      if (margin < 0.16) continue;
      const isBright = mode === "stripes" ? (cellC % 2 === 0) : ((cellR + cellC) % 2 === 0);
      expectedState[idx] = isBright ? 1 : -1;
      cellIdArr[idx] = cellR * cols + cellC;
      if ((x & 1) === 0) {
        if (isBright) {
          rowBright[y].push(pd);
          if ((y & 1) === 0) allBright.push(pd);
        } else {
          rowDark[y].push(pd);
          if ((y & 1) === 0) allDark.push(pd);
        }
      }
    }
  }

  const pct = (arr, p, fb = 0) => {
    if (!arr.length) return fb;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))];
  };
  const medBright = pct(allBright, 0.5, 0);
  const medDark = pct(allDark, 0.5, 0);
  const contrast = medBright - medDark;
  if (contrast < 18) {
    return { valid: false, contrast, phaseShiftMask: null, occludedBrightMask: null, nearViolationMask: null };
  }

  // Per-row robust baseline (smoothed ±4 rows) removes DLP horizontal color-wheel bands cleanly
  const rawRB = new Float32Array(h);
  const rawRD = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    rawRB[y] = rowBright[y].length >= 16 ? pct(rowBright[y], 0.55, medBright) : medBright;
    rawRD[y] = rowDark[y].length >= 16 ? pct(rowDark[y], 0.45, medDark) : medDark;
  }
  const rB = new Float32Array(h);
  const rD = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let sb = 0, sd = 0, cnt = 0;
    for (let dy = -4; dy <= 4; dy++) {
      const yy = y + dy;
      if (yy >= 0 && yy < h) { sb += rawRB[yy]; sd += rawRD[yy]; cnt++; }
    }
    rB[y] = sb / Math.max(1, cnt);
    rD[y] = sd / Math.max(1, cnt);
  }

  const phaseShiftMask = new Uint8Array(total);
  const occludedBrightMask = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    const lb = rB[y];
    const ld = rD[y];
    const lc = Math.max(18, lb - ld);
    const darkLiftCut = ld + Math.max(18, lc * 0.38);
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (!st) continue;
      const pd = peakDelta[idx];
      if (st === -1) {
        if (pd >= darkLiftCut) phaseShiftMask[idx] = 1;
      } else if (st === 1) {
        // Sensor-clipping guard: if the bright checker cell saturated the camera near 255,
        // the flat table definitely received full projector light (never mark as occluded!).
        if (patMaxArr[idx] >= 238) continue;
        const availHeadroom = Math.max(18, Math.min(lb, 248 - darkMaxArr[idx]));
        const dropCut = ld + Math.max(10, (availHeadroom - ld) * 0.38);
        if (pd <= dropCut && (availHeadroom - pd) >= 20) {
          occludedBrightMask[idx] = 1;
        }
      }
    }
  }

  const cleanPhase = morphRect(morphRect(phaseShiftMask, w, h, 1, false), w, h, 1, true);
  const cleanOcc = morphRect(morphRect(occludedBrightMask, w, h, 1, false), w, h, 1, true);
  const anyViol = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (cleanPhase[i] || cleanOcc[i]) anyViol[i] = 1;
  }
  const cellPx = Math.max(8, Math.min(w / cols, h / rows));
  // Keep tight 2px dilation for shadow-veto so 3D object edges stay razor-sharp (never leaking blocky checker squares into cast shadows!)
  const nearViolationMask = morphRect(anyViol, w, h, 2, true);

  return {
    valid: true,
    contrast,
    cellPx,
    cellIdArr,
    phaseShiftMask: cleanPhase,
    occludedBrightMask: cleanOcc,
    nearViolationMask,
  };
}

function grayToBinary(g) {
  let b = g;
  for (let shift = 1; shift < 16; shift <<= 1) b ^= (b >> shift);
  return b;
}

// Multi-pattern Complementary Binary Gray-Code 3D Cue Extractor.
// Uses direct signed complementary pair differences `pos - neg` (NO `dark` subtraction ->
// 100% immune to camera auto-exposure swings, single-chip DLP rolling-shutter color bands,
// bright ceiling-lamp hotspots, and mirror caustic halos on the flat table!).
// Detects:
//   - `disparityMask`: pixels whose decoded projector coordinate differs by >= 2 bins from the
//     flat z=0 table (catches 100% of chrome/mirror cylinder barrels, raised matte/white 3D objects!)
//   - `lowModMask`: pixels with <22% direct projector modulation (dark absorbing openings + exact
//     projector-shadow crescents hugging tall 3D towers!)
//   - `dropModMask`: pixels with attenuated modulation (<58%), preventing cast-shadow over-suppression
//   - `flatTableConfirmed`: pixels with crisp >=62% undistorted modulation at exact z=0 table coords
//     (proves flat empty table, cast room shadows, and open hollow courtyards with physical certainty!)
function computeGrayCode3dCue(grayCodeData, darkSmall, insideMask = null) {
  if (!grayCodeData || typeof grayCodeData !== "object") return null;
  const xPairsRaw = Array.isArray(grayCodeData.xPairs) ? grayCodeData.xPairs : [];
  const yPairsRaw = Array.isArray(grayCodeData.yPairs) ? grayCodeData.yPairs : [];
  if (!xPairsRaw.length || !yPairsRaw.length) return null;

  const w = darkSmall.width;
  const h = darkSmall.height;
  const total = w * h;
  const xBits = Math.max(xPairsRaw.length, Math.min(10, Number(grayCodeData.xBits) || xPairsRaw.length));
  const yBits = Math.max(yPairsRaw.length, Math.min(10, Number(grayCodeData.yBits) || yPairsRaw.length));
  const xStartBit = Math.max(0, xBits - xPairsRaw.length);
  const yStartBit = Math.max(0, yBits - yPairsRaw.length);

  const pairSignedDiffAndHiLum = (pFrame, nFrame) => {
    const pSmall = (pFrame.width === w && pFrame.height === h) ? pFrame : downsampleRgba(pFrame, Math.max(w, h), w, h);
    const nSmall = (nFrame.width === w && nFrame.height === h) ? nFrame : downsampleRgba(nFrame, Math.max(w, h), w, h);
    const diff = new Float32Array(total);
    const hiLum = new Float32Array(total);
    const pr = pSmall.rgba;
    const nr = nSmall.rgba;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const pR = pr[o], pG = pr[o + 1], pB = pr[o + 2];
      const nR = nr[o], nG = nr[o + 1], nB = nr[o + 2];
      const dR = pR - nR;
      const dG = pG - nG;
      const dB = pB - nB;
      const pMax = Math.max(0, dR, dG, dB);
      const nMax = Math.max(0, -dR, -dG, -dB);
      let sDiff = pMax >= nMax ? pMax : -nMax;
      // DLP color-wheel + camera auto-exposure conflict guard:
      // On bright lamp hotspots, an AE exposure drop on the ON frame can pull the unlit DLP channel
      // below the OFF frame while the lit channel(s) climb higher. When opposing channel deltas conflict,
      // `max(pRGB) - max(nRGB)` compares the projector-lit peak channels directly and recovers the true sign!
      if (pMax > 10 && nMax > 10 && Math.max(pMax, nMax) < Math.min(pMax, nMax) * 3.5) {
        const dMax = Math.max(pR, pG, pB) - Math.max(nR, nG, nB);
        if (Math.abs(dMax) >= 8 && ((dMax >= 0) !== (sDiff >= 0))) {
          sDiff = dMax >= 0 ? pMax : -nMax;
        }
      }
      diff[i] = sDiff;
      hiLum[i] = 0.299 * Math.max(pR, nR) + 0.587 * Math.max(pG, nG) + 0.114 * Math.max(pB, nB);
    }
    return { diff, hiLum };
  };

  const xRes = xPairsRaw.map(([p, n]) => pairSignedDiffAndHiLum(p, n));
  const yRes = yPairsRaw.map(([p, n]) => pairSignedDiffAndHiLum(p, n));
  const xDiffs = xRes.map(r => r.diff);
  const yDiffs = yRes.map(r => r.diff);
  const xHiLums = xRes.map(r => r.hiLum);
  const yHiLums = yRes.map(r => r.hiLum);

  // Per-row bit-plane tear detector: if a single camera frame caught a projector mid-flip rolling-shutter
  // tear on some rows, that bit-plane's row median |diff| collapses near 0 while sibling planes stay ~150+.
  // Detect & exclude any torn row-bit automatically so rolling-shutter jitter can NEVER create stripe artifacts!
  const buildValidBitRows = (diffs) => {
    const nb = diffs.length;
    const rowMed = Array.from({ length: nb }, () => new Float32Array(h));
    const step = Math.max(2, Math.round(w / 64));
    const vals = [];
    for (let k = 0; k < nb; k++) {
      const dk = diffs[k];
      for (let y = 0; y < h; y++) {
        vals.length = 0;
        const row = y * w;
        for (let x = 4; x < w - 4; x += step) {
          if (insideMask && !insideMask[row + x]) continue;
          vals.push(Math.abs(dk[row + x]));
        }
        vals.sort((a, b) => a - b);
        rowMed[k][y] = vals.length ? vals[Math.floor(vals.length * 0.65)] : 0;
      }
    }
    const valid = Array.from({ length: nb }, () => new Uint8Array(h));
    const peer = new Float32Array(nb);
    for (let y = 0; y < h; y++) {
      for (let k = 0; k < nb; k++) peer[k] = rowMed[k][y];
      peer.sort();
      const refMed = peer[Math.floor(nb * 0.65)] || 0;
      const minRowMod = Math.max(12, refMed * 0.28);
      for (let k = 0; k < nb; k++) {
        valid[k][y] = (refMed >= 18 && rowMed[k][y] >= minRowMod) ? 1 : 0;
      }
    }
    return valid;
  };

  const xRowValid = buildValidBitRows(xDiffs);
  const yRowValid = buildValidBitRows(yDiffs);

  const decodeAxis = (diffs, rowValid, totalBits, startBit) => {
    const used = diffs.length;
    const rawCode = new Int32Array(total);
    const validMaskBits = new Int32Array(total);
    const medMod = new Float32Array(total);
    const tmp = new Float32Array(used);
    for (let y = 0; y < h; y++) {
      let rowBitMask = 0;
      for (let k = 0; k < used; k++) {
        if (rowValid[k][y]) rowBitMask |= (1 << (used - 1 - k));
      }
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        let g = 0;
        let cnt = 0;
        for (let k = 0; k < used; k++) {
          const d = diffs[k][i];
          g = (g << 1) | (d >= 0 ? 1 : 0);
          if (rowValid[k][y]) tmp[cnt++] = Math.abs(d);
        }
        if (cnt > 0) {
          const sl = tmp.subarray(0, cnt);
          sl.sort();
          medMod[i] = sl[Math.floor(cnt / 2)];
        }
        rawCode[i] = g;
        validMaskBits[i] = rowBitMask;
      }
    }
    return { rawCode, validMaskBits, medMod, totalBits, startBit, used };
  };

  const dx = decodeAxis(xDiffs, xRowValid, xBits, xStartBit);
  const dy = decodeAxis(yDiffs, yRowValid, yBits, yStartBit);
  const cols = 1 << xBits;
  const rows = 1 << yBits;

  // Per-pixel 75th-percentile active projector-lit luminance (`hiLum`) across all untorn Gray-Code pairs.
  // Physical invariant: ambient room shadows on bare table still reflect full projector white light (`hiLum`
  // matches bare table), whereas low-albedo physical objects (dark card boxes, black VR visors, dark cylinder
  // openings/rims) absorb projector light and drop sharply in `hiLum`!
  const allHiLums = [...xHiLums, ...yHiLums];
  const allRowValid = [...xRowValid, ...yRowValid];
  const hiLum = new Float32Array(total);
  const hiTmp = new Float32Array(allHiLums.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      let cnt = 0;
      for (let k = 0; k < allHiLums.length; k++) {
        if (allRowValid[k][y]) hiTmp[cnt++] = allHiLums[k][i];
      }
      if (cnt > 0) {
        const sl = hiTmp.subarray(0, cnt);
        sl.sort();
        hiLum[i] = sl[Math.min(cnt - 1, Math.floor(cnt * 0.75))];
      }
    }
  }

  // Verify overall projector modulation contrast is genuinely valid (rejects closed/blank projector!)
  const sampleMods = [];
  for (let y = 4; y < h - 4; y += 3) {
    for (let x = 4; x < w - 4; x += 3) {
      const i = y * w + x;
      if (insideMask && !insideMask[i]) continue;
      sampleMods.push(0.5 * (dx.medMod[i] + dy.medMod[i]));
    }
  }
  sampleMods.sort((a, b) => a - b);
  const medGlobalMod = sampleMods[Math.floor(sampleMods.length * 0.5)] || 0;
  if (medGlobalMod < 18) return { valid: false, medGlobalMod };

  const disparityRaw = new Uint8Array(total);
  const lowModRaw = new Uint8Array(total);
  const dropModMask = new Uint8Array(total);
  const flatTableConfirmed = new Uint8Array(total);

  // Compare decoded Gray-code bits against expected bin (tolerant to startBit prefix AND any torn row-bit!)
  const unwrappedDist = (raw, validMask, totalBits, startBit, expIdx) => {
    const lowBits = totalBits - startBit;
    const fullLowMask = (1 << lowBits) - 1;
    if (validMask === fullLowMask) {
      if (startBit === 0) return Math.abs(grayToBinary(raw) - expIdx);
      const combos = 1 << startBit;
      let best = 1e9;
      for (let prefix = 0; prefix < combos; prefix++) {
        const cand = grayToBinary((prefix << lowBits) | raw);
        const d = Math.abs(cand - expIdx);
        if (d < best) best = d;
      }
      return best;
    }
    // If a bit was dropped on this row due to a rolling-shutter tear, check whether any neighboring
    // bin within ±1 of expIdx matches all surviving valid bits!
    if (validMask === 0) return 0;
    const count = 1 << totalBits;
    for (let delta = -1; delta <= 1; delta++) {
      const cIdx = Math.max(0, Math.min(count - 1, expIdx + delta));
      const cGray = (cIdx ^ (cIdx >> 1)) & fullLowMask;
      if ((cGray & validMask) === (raw & validMask)) return Math.abs(delta);
    }
    return 3; // genuinely disparate across surviving valid bits!
  };

  for (let y = 3; y < h - 3; y++) {
    const expRow = Math.min(rows - 1, Math.floor(((y + 0.5) / h) * rows));
    for (let x = 3; x < w - 3; x++) {
      const i = y * w + x;
      if (insideMask && !insideMask[i]) continue;
      const o = i * 4;
      const expCol = Math.min(cols - 1, Math.floor(((x + 0.5) / w) * cols));
      const dCol = unwrappedDist(dx.rawCode[i], dx.validMaskBits[i], xBits, xStartBit, expCol);
      const dRow = unwrappedDist(dy.rawCode[i], dy.validMaskBits[i], yBits, yStartBit, expRow);
      const mod = 0.5 * (dx.medMod[i] + dy.medMod[i]);
      const darkMax = Math.max(darkSmall.rgba[o], darkSmall.rgba[o + 1], darkSmall.rgba[o + 2]);
      const avail = Math.max(24, 245 - darkMax);
      const relMod = mod / avail;

      // Guard bright overexposed lamp hotspots (darkMax >= 210): saturated white table can compress
      // raw modulation slightly without being a dark shadow!
      const isBrightTableHotspot = darkMax >= 210 && mod >= 22;
      if (!isBrightTableHotspot && (relMod < 0.22 || mod < 16)) {
        lowModRaw[i] = 1;
        dropModMask[i] = 1;
      } else if (dCol >= 2 || dRow >= 2) {
        disparityRaw[i] = 1;
        dropModMask[i] = 1;
      } else if (!isBrightTableHotspot && relMod < 0.55) {
        dropModMask[i] = 1;
      } else if ((relMod >= 0.58 && mod >= 24) || (isBrightTableHotspot && mod >= 35)) {
        flatTableConfirmed[i] = 1;
      }
    }
  }

  // Open(1) removes isolated 1px stripe-border transition noise while keeping crisp 3D silhouettes intact
  const disparityMask = morphRect(morphRect(disparityRaw, w, h, 1, false), w, h, 1, true);
  const lowModMask = morphRect(morphRect(lowModRaw, w, h, 1, false), w, h, 1, true);
  return {
    valid: true,
    medGlobalMod,
    disparityMask,
    lowModMask,
    dropModMask,
    flatTableConfirmed,
    hiLum,
  };
}

function buildForegroundDiffMask(refSmall, curSmall, {
  tableContour = null,
  sensitivity = "balanced",
  threshold = null,
  patternSmall = null,
  patternSpec = null,
  grayCodeData = null,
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
      if (refGrad[y * w + x] >= 8.5) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            nearRefSeam[(y + dy) * w + (x + dx)] = 1;
          }
        }
      }
    }
  }

  // Multi-pattern Complementary Binary Gray-Code cue (when available, supersedes single checker!)
  // OR single-frame structured-light checker cue computed UP FRONT so verified 3D distortion
  // immediately vetoes false cast-shadow suppression on shiny/dark 3D barrels & controller grips,
  // while leaving flat cast room shadows (where projected patterns stay 100% undistorted) suppressed!
  const grayCodeCue = grayCodeData ? computeGrayCode3dCue(grayCodeData, curSmall, insideMask) : null;
  const grayCodeUsed = Boolean(grayCodeCue?.valid);
  const patternCue = (!grayCodeUsed && patternSmall && patternSmall.width === w && patternSmall.height === h)
    ? computeActivePattern3dCue(curSmall, patternSmall, patternSpec, insideMask)
    : null;
  const activePatternUsed = Boolean(grayCodeUsed || patternCue?.valid);
  const nearCheckerViol = patternCue?.valid ? patternCue.nearViolationMask : null;

  // Estimate bare-table active projector-lit luminance (`tableHiLum`) from unshadowed z=0 flat-table pixels
  // so we can cleanly distinguish ambient room shadows on bare table (`hiLum >= 0.78 * tableHiLum`) from
  // low-albedo physical objects (`hiLum < 0.68 * tableHiLum`, e.g. dark card boxes, VR visors, cylinder rims).
  let tableHiLum = 0;
  if (grayCodeUsed && grayCodeCue.hiLum) {
    const tableHiSamples = [];
    const fallbackHiSamples = [];
    for (let y = 4; y < h - 4; y += 2) {
      for (let x = 4; x < w - 4; x += 2) {
        const idx = y * w + x;
        if (!insideMask[idx] || !grayCodeCue.flatTableConfirmed[idx]) continue;
        const hl = grayCodeCue.hiLum[idx];
        if (hl <= 0) continue;
        fallbackHiSamples.push(hl);
        if (Math.abs(curLum[idx] - refLum[idx]) < 22) {
          tableHiSamples.push(hl);
        }
      }
    }
    const src = tableHiSamples.length >= 40 ? tableHiSamples : fallbackHiSamples;
    if (src.length >= 20) {
      src.sort((a, b) => a - b);
      tableHiLum = src[Math.floor(src.length * 0.5)] || 0;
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
      // including slight blue ambient scatter kB <= 1.26) while NEVER suppressing:
      //   - Pixels with verified 3D Gray-Code disparity / modulation drop (`grayCodeCue.dropModMask[idx]`),
      //   - Pixels with verified 3D checkerboard distortion (`nearCheckerViol[idx]`),
      //   - Warm/metallic chromatic barrels (e.g. chrome reflecting warm room, kR > kB with ratioSpread >= 0.075),
      //   - Crisp physical edges (`addedTexture >= 9 || curGrad >= 11`).
      const hasActiveAlbedo = grayCodeUsed && tableHiLum >= 50 && grayCodeCue.hiLum;
      const activeAlbedoRatio = hasActiveAlbedo ? (grayCodeCue.hiLum[idx] / tableHiLum) : 1;
      const isLowAlbedoObject = !nearRefSeam[idx] && hasActiveAlbedo && activeAlbedoRatio < 0.68;
      const isConfirmedTableAlbedo = hasActiveAlbedo && grayCodeCue.flatTableConfirmed[idx] && activeAlbedoRatio >= 0.78;
      const protectedByStructuredLight = Boolean(
        (grayCodeUsed && grayCodeCue.dropModMask[idx])
        || isLowAlbedoObject
        || (nearCheckerViol && nearCheckerViol[idx]),
      );
      if (suppressShadows && dl < -4 && lRef > 34 && !protectedByStructuredLight) {
        const lRatio = lCur / Math.max(1, lRef);
        const kR = cr / Math.max(12, rr);
        const kG = cg / Math.max(12, rg);
        const kB = cb / Math.max(12, rb);
        const ratioSpread = Math.max(kR, kG, kB) - Math.min(kR, kG, kB);
        const allDimmed = kR < 0.99 && kG < 0.99 && kB < 0.99;
        const isCoolSkylightShadow = kR <= kG + 0.04 && kG <= kB + 0.06 && kR < 0.95 && kG < 0.97 && kB <= 1.26 && ratioSpread < 0.52;
        const isWarmLampShadow = kB <= kG + 0.03 && kG <= kR + 0.04 && allDimmed && lRatio >= 0.50 && ratioSpread < 0.075;
        const isNeutralShadow = allDimmed && ratioSpread < 0.065;
        const confirmedFlatShadow = isConfirmedTableAlbedo
          && lRatio >= 0.16 && lRatio <= 0.98 && addedTexture < 32 && curGrad[idx] < 36
          && (isNeutralShadow || isCoolSkylightShadow || isWarmLampShadow || chromaDiff < 28);
        if (confirmedFlatShadow) {
          d *= 0.04;
        } else if (lRatio >= preset.shadowRatioMin && lRatio <= 0.98
          && addedTexture < 9 && curGrad[idx] < 11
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
  const phaseConfirmedMask = activePatternUsed ? new Uint8Array(total) : null;
  const patSupportFloor = Math.max(15, supportCut * 0.92);
  const patCoreFloor = Math.max(20, coreCut * 0.90);
  for (let i = 0; i < total; i++) {
    if (!insideMask[i]) continue;
    if (diffs[i] >= coreCut) coreRaw[i] = 1;
    if (diffs[i] >= supportCut) suppRaw[i] = 1;
    if (grayCodeUsed) {
      // Multi-pattern Complementary Gray Code directly promotes every verified 3D disparity pixel
      // (chrome tower barrels, raised white/matte 3D walls) AND occluded/low-modulation pixels
      // (dark cylinder openings & projector-shadow crescents hugging tall towers), skipping pre-existing
      // dark table cracks (`nearRefSeam`) which are bridged cleanly when real objects straddle them!
      if (!nearRefSeam[i] && (grayCodeCue.disparityMask[i] || grayCodeCue.lowModMask[i])) {
        coreRaw[i] = 1;
        suppRaw[i] = 1;
        phaseConfirmedMask[i] = 1;
      } else if (!nearRefSeam[i] && grayCodeCue.dropModMask[i] && rawDiffsNoShadow[i] >= Math.max(13, supportCut * 0.78)) {
        suppRaw[i] = 1;
      }
    } else if (nearCheckerViol && nearCheckerViol[i] && rawDiffsNoShadow[i] >= patSupportFloor) {
      // Single-checker fallback co-corroboration
      suppRaw[i] = 1;
      if (rawDiffsNoShadow[i] >= patCoreFloor) {
        coreRaw[i] = 1;
      }
    }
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

  // 4. Standalone pure white-on-white 3D structured-light recovery for single-checker fallback mode
  //    (when full Complementary Gray Code ran, Step 3 ALREADY captured all 3D white-on-white surfaces at 1px precision!)
  if (!grayCodeUsed && patternCue?.valid) {
    const { phaseShiftMask: cleanPhase, occludedBrightMask: cleanOcc, cellPx, cellIdArr } = patternCue;
    const bridgeR = Math.max(3, Math.min(10, Math.round(cellPx * 0.40)));
    const nearPhase = morphRect(cleanPhase, w, h, Math.min(14, Math.round(cellPx * 0.72)), true);
    const cueMask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (!insideMask[i]) continue;
      if (cleanPhase[i]) {
        cueMask[i] = 1;
      } else if (cleanOcc[i] && nearPhase[i]) {
        cueMask[i] = 1;
      }
    }
    const bridgedCue = morphRect(morphRect(cueMask, w, h, bridgeR, true), w, h, bridgeR, false);
    const cueComps = extractConnectedComponents(bridgedCue, w, h);
    for (const cc of cueComps) {
      const cells = new Set();
      let phasePx = 0;
      for (let k = 0; k < cc.pixels.length; k++) {
        const p = cc.pixels[k];
        if (cleanPhase[p]) {
          phasePx++;
          if (cellIdArr[p] >= 0) cells.add(cellIdArr[p]);
        }
      }
      // Accept as standalone white-on-white 3D structure ONLY if phase shift spans >= 2 distinct checker cells
      // AND the cluster is predominantly white-on-white (not already covered by a crisp dark-frame object,
      // which prevents coarse checker squares from bloating razor-sharp dark-frame contours!).
      let darkOverlap = 0;
      for (let k = 0; k < cc.pixels.length; k++) {
        if (hyst[cc.pixels[k]]) darkOverlap++;
      }
      if (cells.size >= 2 && phasePx >= Math.max(12, Math.round(cellPx * 0.8)) && (darkOverlap / Math.max(1, cc.area)) < 0.20) {
        for (let k = 0; k < cc.pixels.length; k++) {
          const p = cc.pixels[k];
          if (insideMask[p]) {
            hyst[p] = 1;
            phaseConfirmedMask[p] = 1;
          }
        }
      }
    }
  }

  // Helper: bridge strictly across a pre-existing table seam (`nearRefSeam`, up to 10px wide) ONLY when
  // genuine non-seam pixels (`!nearRefSeam`) flank BOTH opposite sides of the seam (never bridging along a seam!).
  const bridgeAcrossRefSeam = (srcMask, diagPad = 0) => {
    const out = new Uint8Array(srcMask);
    for (let y = 10; y < h - 10; y++) {
      for (let x = 10; x < w - 10; x++) {
        const idx = y * w + x;
        if (srcMask[idx] || !nearRefSeam[idx] || !insideMask[idx]) continue;
        let hitL = false, hitR = false, hitU = false, hitD = false;
        for (let k = 1; k <= 10; k++) {
          const p = idx - k;
          if (!nearRefSeam[p]) {
            for (let dy = -diagPad; dy <= diagPad; dy++) {
              if (srcMask[(y + dy) * w + (x - k)] && !nearRefSeam[(y + dy) * w + (x - k)]) { hitL = true; break; }
            }
            break;
          }
        }
        if (hitL) {
          for (let k = 1; k <= 10; k++) {
            const p = idx + k;
            if (!nearRefSeam[p]) {
              for (let dy = -diagPad; dy <= diagPad; dy++) {
                if (srcMask[(y + dy) * w + (x + k)] && !nearRefSeam[(y + dy) * w + (x + k)]) { hitR = true; break; }
              }
              break;
            }
          }
        }
        if (hitL && hitR) { out[idx] = 1; continue; }
        for (let k = 1; k <= 10; k++) {
          const p = idx - k * w;
          if (!nearRefSeam[p]) {
            for (let dx = -diagPad; dx <= diagPad; dx++) {
              if (srcMask[(y - k) * w + (x + dx)] && !nearRefSeam[(y - k) * w + (x + dx)]) { hitU = true; break; }
            }
            break;
          }
        }
        if (hitU) {
          for (let k = 1; k <= 10; k++) {
            const p = idx + k * w;
            if (!nearRefSeam[p]) {
              for (let dx = -diagPad; dx <= diagPad; dx++) {
                if (srcMask[(y + k) * w + (x + dx)] && !nearRefSeam[(y + k) * w + (x + dx)]) { hitD = true; break; }
              }
              break;
            }
          }
        }
        if (hitU && hitD) out[idx] = 1;
      }
    }
    return out;
  };

  // 5. Seam-bridging for real objects straddling a pre-existing dark table seam
  let bridged = bridgeAcrossRefSeam(hyst, 0);

  // 6. Enclosed flat-top / smooth-wall & glossy-highlight restoration:
  // Use crisp perimeter edges alongside `bridged` (bridging diagonally across pre-existing table seams
  // and closing 2px micro-gaps along specular rims) to enclose smooth reflective/curved 3D surfaces
  // (chrome cylinder barrels, glossy controller grips, flat plastic roofs), then fill enclosed
  // pockets that touch a real core object! Open courtyards (>= ~0.8% area) remain 100% OPEN.
  const wallEdgeMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    // Any crisp added physical edge (>= 8.5) forms a valid enclosure barrier even when a glossy white
    // or chrome rim pixel momentarily crosses over refRGB! Standalone edges never emit cutouts by themselves.
    if (bridged[i] || (insideMask[i] && addedEdgeArr[i] >= 8.5)) {
      wallEdgeMask[i] = 1;
    }
  }
  const wallEdgeBridged = bridgeAcrossRefSeam(wallEdgeMask, 2);
  const edgeClosed = morphRect(morphRect(wallEdgeBridged, w, h, 2, true), w, h, 2, false);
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
  // Inspect each enclosed pocket (!wallEdgeBridged && !ext):
  // Using `!wallEdgeBridged` (instead of `!edgeClosed`) ensures narrow 2-4px interior pockets
  // sealed by `morphClose(2)` (glossy controller grips, touchpads, chrome cylinder walls) are
  // properly discovered and filled, while non-enclosed outer whiskers (`wallEdgeBridged === 1`) are ignored!
  const enclosedRaw = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (insideMask[i] && !wallEdgeBridged[i] && !ext[i]) enclosedRaw[i] = 1;
  }
  const enclosedComps = extractConnectedComponents(enclosedRaw, w, h);
  const maxSpecularPocketPx = Math.max(24, Math.round(total * 0.0022));
  const enclosedDiffFloor = Math.max(10, supportCut * 0.72);
  const filledFromEnclosed = new Uint8Array(total);
  for (const ec of enclosedComps) {
    let touchesCore = false;
    let diffHits = 0;
    let flatConfirmedHits = 0;
    for (let k = 0; k < ec.pixels.length; k++) {
      const p = ec.pixels[k];
      if (rawDiffsNoShadow[p] >= enclosedDiffFloor) diffHits++;
      if (grayCodeUsed && grayCodeCue.flatTableConfirmed[p]
        && (!(tableHiLum >= 50 && grayCodeCue.hiLum) || (grayCodeCue.hiLum[p] / tableHiLum) >= 0.76)) {
        flatConfirmedHits++;
      }
      if (!touchesCore) {
        const x = p % w;
        const y = (p - x) / w;
        if ((x > 0 && bridged[p - 1]) || (x + 1 < w && bridged[p + 1])
          || (y > 0 && bridged[p - w]) || (y + 1 < h && bridged[p + w])
          || (x > 2 && bridged[p - 3]) || (x + 3 < w && bridged[p + 3])
          || (y > 2 && bridged[p - 3 * w]) || (y + 3 < h && bridged[p + 3 * w])) {
          touchesCore = true;
        }
      }
    }
    if (!touchesCore) continue;
    // If Gray-Code physically proves this enclosed area is a genuinely open flat z=0 table opening
    // (at least ~1.1 in² / ~28mm miniature-base sized, e.g. hollow fortress courtyard or open VR headset
    // strap interior), NEVER fill it solid — keep it OPEN so projector light shines cleanly through!
    const minOpenTableHolePx = Math.max(24, Math.round(total * 0.00075));
    if (grayCodeUsed && ec.area >= minOpenTableHolePx && (flatConfirmedHits / Math.max(1, ec.area)) >= 0.35) {
      continue;
    }
    const isSmallSpecularPocket = ec.area <= maxSpecularPocketPx && (!grayCodeUsed || ec.area < minOpenTableHolePx);
    const isTinyPinhole = ec.area <= 18;
    const isSolidDiffSurface = (diffHits / Math.max(1, ec.area)) >= 0.40;
    const isNonFlatEnclosed3d = grayCodeUsed && ec.area <= maxSpecularPocketPx && (flatConfirmedHits / Math.max(1, ec.area)) < 0.15 && (diffHits / Math.max(1, ec.area)) >= 0.25;
    if (isTinyPinhole || isSmallSpecularPocket || isSolidDiffSurface || isNonFlatEnclosed3d) {
      for (let k = 0; k < ec.pixels.length; k++) {
        bridged[ec.pixels[k]] = 1;
        filledFromEnclosed[ec.pixels[k]] = 1;
      }
    } else if (diffHits > 0) {
      for (let k = 0; k < ec.pixels.length; k++) {
        const p = ec.pixels[k];
        if (rawDiffsNoShadow[p] >= enclosedDiffFloor) {
          bridged[p] = 1;
          filledFromEnclosed[p] = 1;
        }
      }
    }
  }
  // Include ONLY crisp rim pixels (`wallEdgeBridged`) directly bounding a filled enclosed surface
  // (never grabbing stray outer shadow-penumbra whiskers!)
  for (let i = 0; i < total; i++) {
    if (!wallEdgeBridged[i] || bridged[i]) continue;
    const x = i % w;
    const y = (i - x) / w;
    if ((x > 0 && filledFromEnclosed[i - 1]) || (x + 1 < w && filledFromEnclosed[i + 1])
      || (y > 0 && filledFromEnclosed[i - w]) || (y + 1 < h && filledFromEnclosed[i + w])) {
      bridged[i] = 1;
    }
  }

  // Final seam-bridge after Step 6 closes any remaining 1-2px table-seam slits inside filled objects!
  bridged = bridgeAcrossRefSeam(bridged, 1);

  // Tight morphology: Open(1) removes stray spikes, Close(1) fills 1px pinholes without bloating masks
  let clean = morphRect(morphRect(bridged, w, h, 1, false), w, h, 1, true);
  clean = morphRect(morphRect(clean, w, h, 1, true), w, h, 1, false);
  return { mask: clean, nearRefSeam, addedEdgeArr, phaseConfirmedMask, preset, threshold: coreCut, activePatternUsed, grayCodeUsed, gainR, gainG, gainB };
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
  grayCodeData = null,
  sensitivity = "balanced",
  paddingMm = 0,
  minSpanIn = 0.75,
  minAreaIn2 = 0.6,
  minHoleAreaIn2 = 1.15,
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
    phaseConfirmedMask,
    preset,
    threshold: usedThreshold,
    activePatternUsed,
    grayCodeUsed,
    gainR,
    gainG,
    gainB,
  } = buildForegroundDiffMask(
    refSmall,
    curSmall,
    { tableContour, sensitivity, threshold, patternSmall: patSmall, patternSpec, grayCodeData, suppressShadows },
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

    // Reject narrow 1-8px table-seam / border registration slivers lying strictly along a pre-existing ref seam
    if (Math.min(bboxW, bboxH) <= 8) {
      let seamHits = 0;
      for (let k = 0; k < comp.pixels.length; k++) {
        if (nearRefSeam[comp.pixels[k]]) seamHits++;
      }
      if ((seamHits / Math.max(1, comp.area)) > 0.65) continue;
    }

    // Physical Occlusion Boundary Verification (always runs unless the component is a confirmed
    // multi-cell structured-light white-on-white 3D object):
    // Real physical 3D objects ALWAYS exhibit a crisp added step-edge around their perimeter;
    // soft cast shadows and smooth lighting residuals on empty table have near-zero boundary edge
    // and are strictly rejected at EVERY sensitivity (Low, Balanced, AND High)!
    let hasPhaseConfirmation = false;
    if (phaseConfirmedMask) {
      let phHits = 0;
      for (let k = 0; k < comp.pixels.length; k++) {
        if (phaseConfirmedMask[comp.pixels[k]]) phHits++;
      }
      hasPhaseConfirmation = (phHits / Math.max(1, comp.area)) >= 0.25;
    }
    if (!hasPhaseConfirmation && addedEdgeArr) {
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
      grayCodeUsed: Boolean(grayCodeUsed),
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
