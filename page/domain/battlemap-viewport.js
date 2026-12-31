// Pure Battlemap Viewport (Zoom) geometry, calibrated table-shape & normalization module.
// Shared across Dashboard controls, Zoom Overview Minimap, Full-Map Stage View,
// /output/ & /ssr renderer, and server route persistence. Zero DOM dependencies.

export const MIN_BATTLEMAP_ZOOM = 1;
export const MAX_BATTLEMAP_ZOOM = 10;
export const DEFAULT_BATTLEMAP_ZOOM_PRESETS = Object.freeze([1, 1.5, 2, 3, 5]);
export const VALID_OVERLAY_ANCHORS = Object.freeze(["table", "map"]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeRotationDeg(raw) {
  const n = Number(raw);
  return [0, 90, 180, 270].includes(n) ? n : 0;
}

export function normalizeOverlayAnchor(raw) {
  return raw === "map" ? "map" : "table";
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
  const overlayAnchor = normalizeOverlayAnchor(o.overlayAnchor);
  const updatedAt = Number.isFinite(Number(o.updatedAt)) ? Number(o.updatedAt) : 0;
  return { src, zoom, panX, panY, liveOutput, overlayAnchor, updatedAt };
}

export function resolveBattlemapViewportForMap(rawViewport, activeBattlemap) {
  const src = activeBattlemap?.src || null;
  if (!src) return normalizeBattlemapViewport(null, null);
  const norm = normalizeBattlemapViewport(rawViewport, src);
  if (rawViewport?.src && rawViewport.src !== src) {
    // Viewport belongs to a previously active map: reset zoom/pan cleanly while keeping liveOutput & overlayAnchor.
    return {
      src,
      zoom: 1,
      panX: 0.5,
      panY: 0.5,
      liveOutput: norm.liveOutput,
      overlayAnchor: norm.overlayAnchor,
      updatedAt: norm.updatedAt,
    };
  }
  return { ...norm, src };
}

export function hasCustomTableShape(tableShape) {
  return Boolean(
    tableShape &&
    tableShape.fitMode === "table-shape" &&
    Array.isArray(tableShape.contour) &&
    tableShape.contour.length >= 3,
  );
}

/**
 * Trace the calibrated table shape (custom polygon contour when calibrated as non-rectangular,
 * otherwise exact aspect-accurate rectangle) inside a bounding rect (x, y, w, h).
 * Caller is responsible for ctx.beginPath() (or combining with outer rect for evenodd fill!).
 */
export function traceTableShapeInRect(ctx, x, y, w, h, tableShape = null) {
  if (hasCustomTableShape(tableShape)) {
    const contour = tableShape.contour;
    ctx.moveTo(x + contour[0][0] * w, y + contour[0][1] * h);
    for (let i = 1; i < contour.length; i++) {
      ctx.lineTo(x + contour[i][0] * w, y + contour[i][1] * h);
    }
    ctx.closePath();
    return;
  }
  ctx.rect(x, y, w, h);
}

function pointInPolygonNorm(x, y, poly) {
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

export function isPointInsideTableShapeInRect(u, v, box, tableShape = null) {
  if (!box || box.w <= 1e-6 || box.h <= 1e-6) return false;
  if (u < box.x || u > box.x + box.w || v < box.y || v > box.y + box.h) return false;
  if (hasCustomTableShape(tableShape)) {
    const lu = (u - box.x) / box.w;
    const lv = (v - box.y) / box.h;
    return pointInPolygonNorm(lu, lv, tableShape.contour);
  }
  return true;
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

  // Exact full-map bounding rect on the target canvas (in px and normalized [0..1] table coords)
  const rawLeft = cW * 0.5 + offsetX - drawW * 0.5;
  const rawTop = cH * 0.5 + offsetY - drawH * 0.5;
  const mapLeftNorm = rawLeft / cW;
  const mapTopNorm = rawTop / cH;
  const mapWidthNorm = drawW / cW;
  const mapHeightNorm = drawH / cH;

  // Exact destination rect clipped to canvas (for fast source-crop path when rotDeg === 0)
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
    rawLeft,
    rawTop,
    mapLeftNorm,
    mapTopNorm,
    mapWidthNorm,
    mapHeightNorm,
    box,
    sourceCrop,
    canPan,
    canPanX,
    canPanY,
    isZoomed,
    isPanned,
  };
}

/**
 * Compute layout rects for Full-Map-on-Stage Dashboard view:
 *   - mapRectPx / mapRectNorm: where the full rotated battlemap sits on the Dashboard stage
 *   - winRectPx / winRectNorm: where the active calibrated table window sits on the Dashboard stage
 *     (exact calibrated table aspect ratio and matching /output/ 1:1!)
 */
export function computeFullMapStageLayout({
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
  const cW = Math.max(1, Number(canvasW) || 1);
  const cH = Math.max(1, Number(canvasH) || 1);
  const cleanFit = fit === "cover" || fit === "contain" ? fit : "stretch";
  const tr = computeBattlemapViewportTransform({
    srcW,
    srcH,
    canvasW: cW,
    canvasH: cH,
    fit: cleanFit,
    rotationDeg,
    zoom,
    panX,
    panY,
  });

  // In "stretch" fit, the battlemap fills the calibrated table aspect ratio -> fill stage cleanly.
  // In "cover" / "contain", preserve the battlemap's true uncropped aspect ratio inside the stage!
  let mapW = cW;
  let mapH = cH;
  if (cleanFit !== "stretch") {
    const scale = Math.min(cW / Math.max(1, tr.rotSrcW), cH / Math.max(1, tr.rotSrcH));
    mapW = tr.rotSrcW * scale;
    mapH = tr.rotSrcH * scale;
  }
  const mapX = (cW - mapW) * 0.5;
  const mapY = (cH - mapH) * 0.5;

  // Map table [0..1]x[0..1] into full-map normalized space, then into stage pixels:
  const u0 = -tr.mapLeftNorm / Math.max(1e-6, tr.mapWidthNorm);
  const u1 = (1 - tr.mapLeftNorm) / Math.max(1e-6, tr.mapWidthNorm);
  const v0 = -tr.mapTopNorm / Math.max(1e-6, tr.mapHeightNorm);
  const v1 = (1 - tr.mapTopNorm) / Math.max(1e-6, tr.mapHeightNorm);

  const winX = mapX + u0 * mapW;
  const winY = mapY + v0 * mapH;
  const winW = Math.max(8, (u1 - u0) * mapW);
  const winH = Math.max(8, (v1 - v0) * mapH);

  return {
    tr,
    box: tr.box,
    mapRectPx: { x: mapX, y: mapY, w: mapW, h: mapH },
    mapRectNorm: { x: mapX / cW, y: mapY / cH, w: mapW / cW, h: mapH / cH },
    winRectPx: { x: winX, y: winY, w: winW, h: winH },
    winRectNorm: { x: winX / cW, y: winY / cH, w: winW / cW, h: winH / cH },
  };
}

export function tablePointToMapPoint(pt, tr) {
  if (!Array.isArray(pt) || pt.length < 2 || !tr) return pt;
  return [
    (pt[0] - tr.mapLeftNorm) / Math.max(1e-6, tr.mapWidthNorm),
    (pt[1] - tr.mapTopNorm) / Math.max(1e-6, tr.mapHeightNorm),
  ];
}

export function mapPointToTablePoint(pt, tr) {
  if (!Array.isArray(pt) || pt.length < 2 || !tr) return pt;
  return [
    tr.mapLeftNorm + pt[0] * tr.mapWidthNorm,
    tr.mapTopNorm + pt[1] * tr.mapHeightNorm,
  ];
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

export function panViewportByMinimapDelta(vp, dxMapNorm, dyMapNorm, geomArgs) {
  const norm = normalizeBattlemapViewport(vp);
  return clampViewportToGeometry(
    { ...norm, panX: norm.panX + dxMapNorm, panY: norm.panY + dyMapNorm },
    geomArgs,
  );
}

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
