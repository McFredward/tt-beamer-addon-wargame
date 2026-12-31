// One-Shot 3D Environment Terrain Scan Controller (Browser).
// Orchestrates:
//   1. Managing the rectified empty-table reference photo (/api/platform/wargame/terrain-scan/reference,
//      with automatic fallback to Auto-Calibrate Table's snapshotSrc).
//   2. One-shot projector blank (dark) + optional structured-light (checker) flash via
//      POST /api/platform/scan/pattern, guaranteed to restore /output/ in finally {}.
//   3. Exact tabletop rectification using Core's buildBoardToCameraMapper / buildRectificationLut /
//      warpRgbaWithLut and complex silhouette + courtyard hole extraction.

import {
  buildBoardToCameraMapper,
  buildRectificationLut,
  warpRgbaWithLut,
} from "../../../src/app/runtime/vision/live-table-camera.js";
import {
  scan3dTerrainCutoutsFromFrames,
  scannedRegionsToCutoutStamps,
} from "./domain/terrain-cutout-scanner.js";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function loadImageUrlToRgba(url, { maxWidth = 960 } = {}) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error(`Could not load reference image (${url}).`));
    img.src = url;
  });
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!(natW > 0 && natH > 0)) throw new Error("Reference image has invalid dimensions.");
  const scale = Math.min(1, maxWidth / Math.max(natW, natH));
  const w = Math.max(32, Math.round(natW * scale));
  const h = Math.max(32, Math.round(natH * scale));
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const id = ctx.getImageData(0, 0, w, h);
  return { width: w, height: h, rgba: id.data };
}

async function fetchLiveCameraBlobToRgba({ afterSeq = 0, timeoutMs = 2400 } = {}) {
  const qs = new URLSearchParams();
  if (afterSeq > 0) qs.set("after", String(afterSeq));
  if (timeoutMs > 0) qs.set("timeout", String(timeoutMs));
  const res = await fetch(`/api/platform/camera/latest-frame?${qs.toString()}`, { cache: "no-store" });
  if (!res.ok) throw new Error("No live camera frame available. Check that the camera is streaming.");
  const seq = Number(res.headers.get("X-Camera-Sequence")) || 0;
  const blob = await res.blob();
  let bitmap = null;
  let width = 0;
  let height = 0;
  const cv = document.createElement("canvas");
  let ctx = null;
  if (typeof createImageBitmap === "function") {
    bitmap = await createImageBitmap(blob);
    width = bitmap.width;
    height = bitmap.height;
    cv.width = width;
    cv.height = height;
    ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    try { bitmap.close(); } catch {}
  } else {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = objUrl;
      });
      width = img.naturalWidth;
      height = img.naturalHeight;
      cv.width = width;
      cv.height = height;
      ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }
  const id = ctx.getImageData(0, 0, width, height);
  return { width, height, rgba: id.data, sequence: seq };
}

function rgbaFrameToJpegDataUrl(frame, quality = 0.88) {
  const cv = document.createElement("canvas");
  cv.width = frame.width;
  cv.height = frame.height;
  const ctx = cv.getContext("2d");
  const imgData = ctx.createImageData(frame.width, frame.height);
  imgData.data.set(frame.rgba);
  ctx.putImageData(imgData, 0, 0);
  return cv.toDataURL("image/jpeg", quality);
}

async function fetchRectifiedLiveFrame(boardId, calMap, {
  afterSeq = 0,
  outWidth = 560,
  outHeight = null,
  physicalSize = null,
  cachedLutRef = null,
} = {}) {
  const raw = await fetchLiveCameraBlobToRgba({ afterSeq, timeoutMs: 2600 });
  const aspect = (calMap?.aspectRatio > 0.25 && calMap.aspectRatio < 4.5)
    ? calMap.aspectRatio
    : ((physicalSize?.width > 0 && physicalSize?.height > 0)
      ? (Number(physicalSize.width) / Number(physicalSize.height))
      : (raw.width / Math.max(1, raw.height)));
  const outW = Math.max(120, Math.round(outWidth));
  const outH = outHeight ? Math.max(80, Math.round(outHeight)) : Math.max(80, Math.round(outW / Math.max(0.25, aspect)));

  if (calMap?.available && calMap.grid && Array.isArray(calMap.surface) && calMap.surface.length > 0) {
    let lut = (cachedLutRef && cachedLutRef.lut && cachedLutRef.camW === raw.width && cachedLutRef.camH === raw.height
      && cachedLutRef.outW === outW && cachedLutRef.outH === outH)
      ? cachedLutRef.lut
      : null;
    if (!lut) {
      const mapper = buildBoardToCameraMapper({
        grid: calMap.grid,
        surface: calMap.surface,
        cameraWidth: raw.width,
        cameraHeight: raw.height,
      });
      if (mapper) {
        lut = buildRectificationLut(mapper, outW, outH);
        if (cachedLutRef) {
          cachedLutRef.lut = lut;
          cachedLutRef.camW = raw.width;
          cachedLutRef.camH = raw.height;
          cachedLutRef.outW = outW;
          cachedLutRef.outH = outH;
        }
      }
    }
    if (lut) {
      const rect = warpRgbaWithLut(raw, lut);
      return { ...rect, sequence: raw.sequence, rectified: true };
    }
  }
  // Graceful fallback when optical calibration mesh isn't present yet: scale raw frame to board aspect
  const cv = document.createElement("canvas");
  cv.width = outW;
  cv.height = outH;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  const srcCv = document.createElement("canvas");
  srcCv.width = raw.width;
  srcCv.height = raw.height;
  const sctx = srcCv.getContext("2d");
  const sid = sctx.createImageData(raw.width, raw.height);
  sid.data.set(raw.rgba);
  sctx.putImageData(sid, 0, 0);
  ctx.drawImage(srcCv, 0, 0, outW, outH);
  return { width: outW, height: outH, rgba: ctx.getImageData(0, 0, outW, outH).data, sequence: raw.sequence, rectified: false };
}

// Compare two rectified frames using per-pixel peak channel `max(R, G, B)` so single-chip DLP
// color-wheel rainbow banding (which shifts R/G/B hues between frames while keeping peak brightness
// stable) never triggers false instability, while real pattern flips and rolling-shutter tears stand out!
function framePeakMeanAbsDiff(a, b) {
  if (!a?.rgba || !b?.rgba || a.width !== b.width || a.height !== b.height) return 999;
  const w = a.width;
  const h = a.height;
  const stepX = Math.max(4, Math.floor(w / 36));
  const stepY = Math.max(4, Math.floor(h / 20));
  let sum = 0;
  let cnt = 0;
  const ar = a.rgba;
  const br = b.rgba;
  for (let y = 4; y < h - 4; y += stepY) {
    const row = y * w;
    for (let x = 4; x < w - 4; x += stepX) {
      const o = (row + x) * 4;
      const aMax = Math.max(ar[o], ar[o + 1], ar[o + 2]);
      const bMax = Math.max(br[o], br[o + 1], br[o + 2]);
      sum += Math.abs(aMax - bMax);
      cnt++;
    }
  }
  return cnt ? sum / cnt : 0;
}

// Capture a tear-free settled rectified frame after switching projector pattern:
// waits initial settleMs, then grabs consecutive camera frames until two consecutive frames agree
// in peak brightness (zero mid-flip rolling-shutter tear!) and changed from prevFrame (zero WebRTC lag!).
async function captureSettledRectifiedFrame(boardId, calMap, {
  afterSeq = 0,
  settleMs = 220,
  outWidth = 560,
  outHeight = null,
  physicalSize = null,
  cachedLutRef = null,
  prevFrame = null,
  expectChange = false,
} = {}) {
  await sleep(settleMs);
  let curSeq = afterSeq;
  let prevSample = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const f = await fetchRectifiedLiveFrame(boardId, calMap, {
      afterSeq: curSeq,
      outWidth,
      outHeight,
      physicalSize,
      cachedLutRef,
    });
    curSeq = (Number(f.sequence) || curSeq) + 1;
    if (prevSample) {
      const stabDiff = framePeakMeanAbsDiff(prevSample, f);
      const changed = !expectChange || !prevFrame || framePeakMeanAbsDiff(prevFrame, f) >= 9;
      if (stabDiff <= 14 && changed) {
        return f;
      }
    }
    prevSample = f;
  }
  return prevSample;
}

async function setProjectorScanPattern(boardId, mode, extra = {}) {
  return fetchJson("/api/platform/scan/pattern", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId, mode, ...extra }),
  });
}

async function setWargameScanPattern(boardId, body) {
  return fetchJson("/api/platform/wargame/terrain-scan/pattern", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId, ...body }),
  });
}

export async function fetchEmptyTableRefInfo(boardId) {
  if (!boardId) return { hasSavedRef: false, savedAt: null, imageUrl: null, fallbackCalibrationSrc: null };
  return fetchJson(`/api/platform/wargame/terrain-scan/reference?boardId=${encodeURIComponent(boardId)}`, {
    cache: "no-store",
  });
}

export async function captureAndSaveEmptyTableReference(boardId, { snapshot = null, onProgress = () => {} } = {}) {
  if (!boardId) throw new Error("No active board selected.");
  onProgress("Checking camera & calibration…");
  const calMap = await fetchJson(`/api/platform/camera/calibration-map?boardId=${encodeURIComponent(boardId)}`, {
    cache: "no-store",
  });
  if (!calMap?.cameraStreaming) {
    throw new Error("Camera is not streaming. Start the board camera first.");
  }

  let blanked = false;
  try {
    onProgress("Blanking projector to capture clean empty table…");
    const pat = await setProjectorScanPattern(boardId, "dark");
    blanked = true;
    // Allow projector & camera auto-exposure to settle after switching to black
    await sleep(320);
    const frame = await fetchRectifiedLiveFrame(boardId, calMap, {
      afterSeq: (Number(pat?.frameSequence) || 0) + 1,
      outWidth: 720,
      physicalSize: snapshot?.config?.physicalSize ?? null,
    });
    const imageDataUrl = rgbaFrameToJpegDataUrl(frame, 0.9);
    onProgress("Saving empty-table reference…");
    const saved = await fetchJson("/api/platform/wargame/terrain-scan/reference", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId, imageDataUrl }),
    });
    return { ...saved, rectified: frame.rectified };
  } finally {
    if (blanked) {
      await setProjectorScanPattern(boardId, null).catch(() => {});
    }
  }
}

export async function runOneShot3dTerrainScan(boardId, {
  snapshot = null,
  sensitivity = "balanced",
  paddingMm = 0,
  useStructuredLight = true,
  onProgress = () => {},
} = {}) {
  if (!boardId) throw new Error("No active board selected.");
  onProgress("Loading empty-table reference…");
  const [refInfo, calMap] = await Promise.all([
    fetchEmptyTableRefInfo(boardId),
    fetchJson(`/api/platform/camera/calibration-map?boardId=${encodeURIComponent(boardId)}`, { cache: "no-store" }),
  ]);

  if (!calMap?.cameraStreaming) {
    throw new Error("Camera is not streaming. Start the board camera first.");
  }

  const refUrl = refInfo?.hasSavedRef && refInfo?.imageUrl
    ? refInfo.imageUrl
    : (refInfo?.fallbackCalibrationSrc || snapshot?.config?.surface?.snapshotSrc || null);
  const usedRefSource = refInfo?.hasSavedRef ? "saved" : (refUrl ? "calibration" : "none");
  if (!refUrl) {
    throw new Error("No empty-table reference found. Clear the table and click 'Save empty table' first (or run Auto-Calibrate Table).");
  }

  const emptyFrame = await loadImageUrlToRgba(refUrl, { maxWidth: 560 });
  const phys = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const tableContour = snapshot?.config?.surface?.tableShape?.fitMode === "table-shape"
    ? (snapshot?.config?.surface?.tableShape?.contour ?? null)
    : null;

  let darkFrame = null;
  let checkerFrame = null;
  let patternSpec = null;
  let grayCodeData = null;
  let corePatternFlashed = false;
  let wargamePatternFlashed = false;
  const cachedLutRef = {};

  try {
    // Prefer Multi-Pattern Complementary Binary Gray Code (128x64 via 11 complementary X+Y pairs)
    // directly over /ssr/ -> /output/ when /ssr/ is streaming! Immune to DLP color-wheel banding,
    // camera auto-exposure swings, cast shadows, bright lamp hotspots, and mirror-chrome reflections.
    let usedSsrGrayCode = false;
    if (useStructuredLight && calMap?.available) {
      const darkWg = await setWargameScanPattern(boardId, { mode: "dark" }).catch(() => null);
      if (darkWg?.ok && Number(darkWg.sseClients) > 0) {
        wargamePatternFlashed = true;
        usedSsrGrayCode = true;
        const xBits = 7; // 128 cols (~1.15 cm bin), bits 1..6 (6 pairs)
        const yBits = 6; // 64 rows (~1.25 cm bin), bits 1..5 (5 pairs)
        const totalSteps = 1 + (xBits - 1) * 2 + (yBits - 1) * 2; // 23 frames (~6s)
        let step = 1;
        onProgress(`Scanning 3D patterns (${step} / ${totalSteps})…`);
        darkFrame = await captureSettledRectifiedFrame(boardId, calMap, {
          afterSeq: (Number(darkWg.frameSequence) || 0) + 1,
          settleMs: 320,
          outWidth: emptyFrame.width,
          outHeight: emptyFrame.height,
          physicalSize: phys,
          cachedLutRef,
          expectChange: false,
        });

        let lastCapturedFrame = darkFrame;
        const xPairs = [];
        for (let bit = 1; bit < xBits; bit++) {
          const pair = [];
          for (const invert of [false, true]) {
            step++;
            onProgress(`Scanning 3D patterns (${step} / ${totalSteps})…`);
            const p = await setWargameScanPattern(boardId, { mode: "gray-code", axis: "x", bits: xBits, bit, invert });
            const f = await captureSettledRectifiedFrame(boardId, calMap, {
              afterSeq: (Number(p?.frameSequence) || 0) + 1,
              settleMs: 220,
              outWidth: emptyFrame.width,
              outHeight: emptyFrame.height,
              physicalSize: phys,
              cachedLutRef,
              prevFrame: lastCapturedFrame,
              expectChange: true,
            });
            lastCapturedFrame = f;
            pair.push(f);
          }
          xPairs.push(pair);
        }

        const yPairs = [];
        for (let bit = 1; bit < yBits; bit++) {
          const pair = [];
          for (const invert of [false, true]) {
            step++;
            onProgress(`Scanning 3D patterns (${step} / ${totalSteps})…`);
            const p = await setWargameScanPattern(boardId, { mode: "gray-code", axis: "y", bits: yBits, bit, invert });
            const f = await captureSettledRectifiedFrame(boardId, calMap, {
              afterSeq: (Number(p?.frameSequence) || 0) + 1,
              settleMs: 220,
              outWidth: emptyFrame.width,
              outHeight: emptyFrame.height,
              physicalSize: phys,
              cachedLutRef,
              prevFrame: lastCapturedFrame,
              expectChange: true,
            });
            lastCapturedFrame = f;
            pair.push(f);
          }
          yPairs.push(pair);
        }

        grayCodeData = { xBits, yBits, xPairs, yPairs };
      }
    }

    if (!usedSsrGrayCode) {
      onProgress("Blanking projector & scanning 3D terrain…");
      const darkRes = await setProjectorScanPattern(boardId, "dark");
      corePatternFlashed = true;
      await sleep(340);
      darkFrame = await fetchRectifiedLiveFrame(boardId, calMap, {
        afterSeq: (Number(darkRes?.frameSequence) || 0) + 1,
        outWidth: emptyFrame.width,
        outHeight: emptyFrame.height,
        physicalSize: phys,
        cachedLutRef,
      });

      if (useStructuredLight && Number(darkRes?.outputClients) > 0 && calMap?.available) {
        onProgress("Scanning 3D height cue (structured light)…");
        patternSpec = { mode: "checker", cols: 24, rows: 14 };
        const chkRes = await setProjectorScanPattern(boardId, "checker", { cols: 24, rows: 14 });
        await sleep(320);
        checkerFrame = await fetchRectifiedLiveFrame(boardId, calMap, {
          afterSeq: (Number(chkRes?.frameSequence) || 0) + 1,
          outWidth: emptyFrame.width,
          outHeight: emptyFrame.height,
          physicalSize: phys,
          cachedLutRef,
        });
      }
    }
  } finally {
    if (wargamePatternFlashed) {
      await setWargameScanPattern(boardId, { mode: null }).catch(() => {});
    }
    if (corePatternFlashed) {
      await setProjectorScanPattern(boardId, null).catch(() => {});
    }
  }

  onProgress("Extracting 3D cutout mask…");
  const result = scan3dTerrainCutoutsFromFrames(emptyFrame, darkFrame, {
    tableContour,
    physicalSize: phys,
    patternFrame: checkerFrame,
    patternSpec,
    grayCodeData,
    sensitivity,
    paddingMm,
  });
  const stamps = scannedRegionsToCutoutStamps(result.regions);
  return {
    regions: result.regions,
    stamps,
    meta: result.meta,
    usedRefSource,
    rectified: Boolean(darkFrame?.rectified),
  };
}
