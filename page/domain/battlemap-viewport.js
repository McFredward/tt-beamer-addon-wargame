// Pure Battlemap Viewport (Zoom & Pan) geometry & normalization module.
// Shared across Dashboard controls, Overview/PiP Minimap, /output/ & /ssr renderer,
// and server route persistence. Zero DOM dependencies.

export const MIN_BATTLEMAP_ZOOM = 1;
export const MAX_BATTLEMAP_ZOOM = 10;
export const DEFAULT_BATTLEMAP_ZOOM_PRESETS = Object.freeze([1, 1.5, 2, 3, 5]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeRotationDeg(raw) {
  const n = Number(raw);
  return [0, 90, 180, 270].includes(n) ? n : 0;
}

export function normalizeBattlemapViewport(raw, fallbackSrc = null) {
  const o = raw && typeof raw === "object" ? raw : {};
  const src = typeof o.src === "string" && o.src.trim()
    ? o.src.trim()
    : (typeof fallbackSrc === "string" && fallbackSrc.trim() ? fallbackSrc.trim() : null);
  const zoom = Number(clamp(o.zoom, MIN_BATTLEMAP_ZOOM, MAX_BATTLEMAP_ZOOM, 1).toFixed(3));
  const panX = Number(clamp(o.panX, 0, 1, 0.5).toFixed(5));
  const panY = Number(clamp(o.panY, 0, 1, 0.5).toFixed(5));
  const liveOutput = o.liveOutput !== false;
  const updatedAt = Number.isFinite(Number(o.updatedAt)) ? Number(o.updatedAt) : 0;
  return { src, zoom, panX, panY, liveOutput, updatedAt };
}

export function resolveBattlemapViewportForMap(rawViewport, activeBattlemap) {
  const src = activeBattlemap?.src || null;
  if (!src) return normalizeBattlemapViewport(null, null);
  const norm = normalizeBattlemapViewport(rawViewport, src);
  if (rawViewport?.src && rawViewport.src !== src) {
    // Viewport belongs to a previously active map: reset zoom/pan cleanly while keeping liveOutput preference.
    return {
      src,
      zoom: 1,
      panX: 0.5,
      panY: 0.5,
      liveOutput: norm.liveOutput,
      updatedAt: norm.updatedAt,
    };
  }
  return { ...norm, src };
}

/**
 * Compute exact draw parameters and normalized minimap viewfinder box for a battlemap
 * rendered onto a target canvas with optional fit, 90-deg rotation, zoom, and pan.
 *
 * Coordinate convention:
 *   - panX, panY live in [0..1] x [0..1] of the POST-ROTATION full battlemap.
 *   - box = { x, y, w, h } is the exact visible window in [0..1] x [0..1] of the POST-ROTATION full battlemap.
 */
export function computeBattlemapViewportTransform({
  srcW,
  srcH,
  canvasW,
  canvasH,
  fit = "stretch",
  rotationDeg = 0,
  zoom = 1,
  panX = 0.5,
  panY = 0.5,
} = {}) {
  const sW = Math.max(1, Number(srcW) || 1);
  const sH = Math.max(1, Number(srcH) || 1);
  const cW = Math.max(1, Number(canvasW) || 1);
  const cH = Math.max(1, Number(canvasH) || 1);
  const rotDeg = normalizeRotationDeg(rotationDeg);
  const swapped = rotDeg === 90 || rotDeg === 270;
  const rotSrcW = swapped ? sH : sW;
  const rotSrcH = swapped ? sW : sH;

  const cleanFit = fit === "cover" || fit === "contain" ? fit : "stretch";
  let baseW = cW;
  let baseH = cH;
  if (cleanFit === "cover") {
    const scale = Math.max(cW / rotSrcW, cH / rotSrcH);
    baseW = rotSrcW * scale;
    baseH = rotSrcH * scale;
  } else if (cleanFit === "contain") {
    const scale = Math.min(cW / rotSrcW, cH / rotSrcH);
    baseW = rotSrcW * scale;
    baseH = rotSrcH * scale;
  }

  const z = clamp(zoom, MIN_BATTLEMAP_ZOOM, MAX_BATTLEMAP_ZOOM, 1);
  const drawW = baseW * z;
  const drawH = baseH * z;

  const visW = Math.min(1, cW / Math.max(1e-6, drawW));
  const visH = Math.min(1, cH / Math.max(1e-6, drawH));

  const clampedPanX = visW >= 0.9999 ? 0.5 : clamp(panX, visW * 0.5, 1 - visW * 0.5, 0.5);
  const clampedPanY = visH >= 0.9999 ? 0.5 : clamp(panY, visH * 0.5, 1 - visH * 0.5, 0.5);

  const box = {
    x: Number(Math.max(0, Math.min(1 - visW, clampedPanX - visW * 0.5)).toFixed(6)),
    y: Number(Math.max(0, Math.min(1 - visH, clampedPanY - visH * 0.5)).toFixed(6)),
    w: Number(visW.toFixed(6)),
    h: Number(visH.toFixed(6)),
  };

  const offsetX = (0.5 - clampedPanX) * drawW;
  const offsetY = (0.5 - clampedPanY) * drawH;

  // Unrotated image draw dimensions (for translate + rotate + drawImage(-uDrawW/2, -uDrawH/2, uDrawW, uDrawH))
  const uDrawW = swapped ? drawH : drawW;
  const uDrawH = swapped ? drawW : drawH;

  // Exact destination rect clipped to canvas (for fast source-crop path when rotDeg === 0)
  const rawLeft = cW * 0.5 + offsetX - drawW * 0.5;
  const rawTop = cH * 0.5 + offsetY - drawH * 0.5;
  const dx = Math.max(0, rawLeft);
  const dy = Math.max(0, rawTop);
  const dx2 = Math.min(cW, rawLeft + drawW);
  const dy2 = Math.min(cH, rawTop + drawH);
  const dw = Math.max(0, dx2 - dx);
  const dh = Math.max(0, dy2 - dy);

  const sourceCrop = rotDeg === 0
    ? {
      sx: box.x * sW,
      sy: box.y * sH,
      sw: Math.max(1, box.w * sW),
      sh: Math.max(1, box.h * sH),
      dx,
      dy,
      dw,
      dh,
    }
    : null;

  const canPanX = visW < 0.999;
  const canPanY = visH < 0.999;
  const canPan = canPanX || canPanY;
  const isZoomed = z > 1.005;
  const isPanned = canPan && (Math.abs(clampedPanX - 0.5) > 0.002 || Math.abs(clampedPanY - 0.5) > 0.002);

  return {
    rotDeg,
    swapped,
    rotSrcW,
    rotSrcH,
    baseW,
    baseH,
    zoom: Number(z.toFixed(3)),
    drawW,
    drawH,
    uDrawW,
    uDrawH,
    visW,
    visH,
    panX: Number(clampedPanX.toFixed(5)),
    panY: Number(clampedPanY.toFixed(5)),
    offsetX,
    offsetY,
    box,
    sourceCrop,
    canPan,
    canPanX,
    canPanY,
    isZoomed,
    isPanned,
  };
}

export function clampViewportToGeometry(vp, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  const t = computeBattlemapViewportTransform({
    ...geomArgs,
    zoom: norm.zoom,
    panX: norm.panX,
    panY: norm.panY,
  });
  return {
    ...norm,
    zoom: t.zoom,
    panX: t.panX,
    panY: t.panY,
  };
}

/**
 * Pan viewport when user drags the battlemap directly on the main stage.
 * Positive dxStageNorm / dyStageNorm means dragging right / down (map follows finger/cursor).
 */
export function panViewportByStageDelta(vp, dxStageNorm, dyStageNorm, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  const cur = computeBattlemapViewportTransform({
    ...geomArgs,
    zoom: norm.zoom,
    panX: norm.panX,
    panY: norm.panY,
  });
  const nextPanX = cur.canPanX ? cur.panX - dxStageNorm * (geomArgs.canvasW / Math.max(1e-6, cur.drawW)) : 0.5;
  const nextPanY = cur.canPanY ? cur.panY - dyStageNorm * (geomArgs.canvasH / Math.max(1e-6, cur.drawH)) : 0.5;
  return clampViewportToGeometry({ ...norm, panX: nextPanX, panY: nextPanY }, geomArgs);
}

/**
 * Pan viewport when user drags the viewfinder box directly inside the overview minimap.
 * Positive dxMapNorm / dyMapNorm moves the viewfinder box right / down on the full map.
 */
export function panViewportByMinimapDelta(vp, dxMapNorm, dyMapNorm, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  return clampViewportToGeometry(
    { ...norm, panX: norm.panX + dxMapNorm, panY: norm.panY + dyMapNorm },
    geomArgs,
  );
}

/**
 * Zoom around a specific normalized point (stageU, stageV) in [0..1]x[0..1] on the main stage,
 * keeping the map feature under the cursor stationary.
 */
export function zoomViewportAroundStagePoint(vp, nextZoom, stageU, stageV, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  const cur = computeBattlemapViewportTransform({
    ...geomArgs,
    zoom: norm.zoom,
    panX: norm.panX,
    panY: norm.panY,
  });
  const targetZ = clamp(nextZoom, MIN_BATTLEMAP_ZOOM, MAX_BATTLEMAP_ZOOM, 1);
  const cW = Math.max(1, Number(geomArgs.canvasW) || 1);
  const cH = Math.max(1, Number(geomArgs.canvasH) || 1);
  const u = clamp(stageU, 0, 1, 0.5);
  const v = clamp(stageV, 0, 1, 0.5);

  const mapU = cur.panX + (u - 0.5) * (cW / Math.max(1e-6, cur.drawW));
  const mapV = cur.panY + (v - 0.5) * (cH / Math.max(1e-6, cur.drawH));

  const nextDrawW = cur.baseW * targetZ;
  const nextDrawH = cur.baseH * targetZ;
  const nextPanX = mapU - (u - 0.5) * (cW / Math.max(1e-6, nextDrawW));
  const nextPanY = mapV - (v - 0.5) * (cH / Math.max(1e-6, nextDrawH));

  return clampViewportToGeometry({ ...norm, zoom: targetZ, panX: nextPanX, panY: nextPanY }, geomArgs);
}

/**
 * Zoom around a specific normalized point (mapU, mapV) in [0..1]x[0..1] on the overview minimap.
 */
export function zoomViewportAroundMinimapPoint(vp, nextZoom, mapU, mapV, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  const cur = computeBattlemapViewportTransform({
    ...geomArgs,
    zoom: norm.zoom,
    panX: norm.panX,
    panY: norm.panY,
  });
  const targetZ = clamp(nextZoom, MIN_BATTLEMAP_ZOOM, MAX_BATTLEMAP_ZOOM, 1);
  const u = clamp(mapU, 0, 1, 0.5);
  const v = clamp(mapV, 0, 1, 0.5);
  const ratio = cur.zoom / Math.max(1e-6, targetZ);
  const nextPanX = u + (cur.panX - u) * ratio;
  const nextPanY = v + (cur.panY - v) * ratio;
  return clampViewportToGeometry({ ...norm, zoom: targetZ, panX: nextPanX, panY: nextPanY }, geomArgs);
}

/**
 * Resize the viewfinder box by dragging one of its 4 corners ('nw'|'ne'|'sw'|'se') on the overview minimap,
 * keeping the opposite corner anchored and preserving the exact table aspect ratio.
 */
export function resizeViewportFromMinimapCorner(vp, corner, pointerU, pointerV, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  const cur = computeBattlemapViewportTransform({
    ...geomArgs,
    zoom: norm.zoom,
    panX: norm.panX,
    panY: norm.panY,
  });
  const { box, baseW, baseH } = cur;
  const cW = Math.max(1, Number(geomArgs.canvasW) || 1);
  const cH = Math.max(1, Number(geomArgs.canvasH) || 1);
  const pu = clamp(pointerU, 0, 1, 0.5);
  const pv = clamp(pointerV, 0, 1, 0.5);

  const isEast = corner === "ne" || corner === "se";
  const isSouth = corner === "sw" || corner === "se";
  const anchorX = isEast ? box.x : (box.x + box.w);
  const anchorY = isSouth ? box.y : (box.y + box.h);

  const minVisW = Math.min(1, cW / (baseW * MAX_BATTLEMAP_ZOOM));
  const minVisH = Math.min(1, cH / (baseH * MAX_BATTLEMAP_ZOOM));

  const reqW = Math.max(minVisW, isEast ? (pu - anchorX) : (anchorX - pu));
  const reqH = Math.max(minVisH, isSouth ? (pv - anchorY) : (anchorY - pv));

  const zFromW = cW / Math.max(1e-6, baseW * reqW);
  const zFromH = cH / Math.max(1e-6, baseH * reqH);
  // Geometric blend keeps diagonal drag feeling natural and responsive even for wide tables
  const rawZ = Math.sqrt(Math.max(1e-6, zFromW) * Math.max(1e-6, zFromH));
  const targetZ = clamp(rawZ, MIN_BATTLEMAP_ZOOM, MAX_BATTLEMAP_ZOOM, 1);

  const nextVisW = Math.min(1, cW / (baseW * targetZ));
  const nextVisH = Math.min(1, cH / (baseH * targetZ));

  const nextPanX = isEast ? (anchorX + nextVisW * 0.5) : (anchorX - nextVisW * 0.5);
  const nextPanY = isSouth ? (anchorY + nextVisH * 0.5) : (anchorY - nextVisH * 0.5);

  return clampViewportToGeometry({ ...norm, zoom: targetZ, panX: nextPanX, panY: nextPanY }, geomArgs);
}

export function viewportsDiffer(a, b, eps = 0.0025) {
  const na = normalizeBattlemapViewport(a);
  const nb = normalizeBattlemapViewport(b);
  if (na.src !== nb.src) return true;
  if (Math.abs(na.zoom - nb.zoom) > eps * 4) return true;
  if (Math.abs(na.panX - nb.panX) > eps) return true;
  if (Math.abs(na.panY - nb.panY) > eps) return true;
  return false;
}
