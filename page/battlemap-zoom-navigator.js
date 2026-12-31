// Interactive DM Battlemap Zoom Navigator (Sidebar Overview Minimap).
// Shows the full rotated battlemap with a crisp dimmed scrim outside the active calibrated
// table shape (rectangle, round, oval, or custom calibrated polygon), draggable & corner-resizable
// viewfinder, optional LIVE vs NEXT dual-outline display when Live on /output/ is OFF, and wheel/dblclick zoom.

import {
  computeBattlemapViewportTransform,
  hasCustomTableShape,
  isPointInsideTableShapeInRect,
  MAX_BATTLEMAP_ZOOM,
  MIN_BATTLEMAP_ZOOM,
  panViewportByMinimapDelta,
  resizeViewportFromMinimapCorner,
  traceTableShapeInRect,
  viewportsDiffer,
  zoomViewportAroundMinimapPoint,
} from "./domain/battlemap-viewport.js";

const HANDLE_KEYS = Object.freeze(["nw", "ne", "sw", "se"]);

function loadThumbImageCache() {
  const cache = new Map();
  return function resolveBattlemapImage(bm, onLoaded) {
    if (!bm?.src) return null;
    const overlayInfo = window.TT_BEAMER_PLATFORM_OVERLAY?.getBattlemapMediaInfo?.();
    if (overlayInfo && overlayInfo.src === bm.src && overlayInfo.ready && overlayInfo.el) {
      return { el: overlayInfo.el, width: overlayInfo.width, height: overlayInfo.height, isVideo: overlayInfo.mediaType === "video" };
    }
    if (bm.mediaType === "video") return null;
    let entry = cache.get(bm.src);
    if (!entry) {
      const img = new Image();
      img.crossOrigin = "anonymous";
      entry = { img, ready: false, failed: false };
      img.onload = () => {
        entry.ready = true;
        onLoaded?.();
      };
      img.onerror = () => { entry.failed = true; };
      img.src = bm.src;
      cache.set(bm.src, entry);
      if (cache.size > 6) {
        const firstKey = cache.keys().next().value;
        cache.delete(firstKey);
      }
    }
    if (entry.ready && entry.img.naturalWidth > 0) {
      return { el: entry.img, width: entry.img.naturalWidth, height: entry.img.naturalHeight, isVideo: false };
    }
    return null;
  };
}

const resolveThumbMedia = loadThumbImageCache();

function drawRotatedFullMap(ctx, media, w, h, rotDeg) {
  ctx.save();
  ctx.fillStyle = "#060912";
  ctx.fillRect(0, 0, w, h);
  if (!media?.el) {
    ctx.restore();
    return;
  }
  const swapped = rotDeg === 90 || rotDeg === 270;
  ctx.translate(w * 0.5, h * 0.5);
  if (rotDeg) ctx.rotate((rotDeg * Math.PI) / 180);
  const drawW = swapped ? h : w;
  const drawH = swapped ? w : h;
  ctx.drawImage(media.el, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
  ctx.restore();
}

function drawLabeledPill(ctx, text, x, y, bg, fg, maxRight) {
  ctx.save();
  ctx.font = "700 10px ui-sans-serif, system-ui, -apple-system, sans-serif";
  const padX = 5;
  const h = 15;
  const tw = Math.ceil(ctx.measureText(text).width) + padX * 2;
  const px = Math.max(3, Math.min(maxRight - tw - 3, x));
  const py = Math.max(3, y);
  ctx.fillStyle = bg;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(px, py, tw, h, 4);
  else ctx.rect(px, py, tw, h);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.fillText(text, px + padX, py + h * 0.5 + 0.5);
  ctx.restore();
}

export function createInteractiveMinimapCanvas({
  getBattlemap,
  getCommittedViewport,
  getEditingViewport,
  getTableAspect,
  getTableShape,
  onViewportChange,
  onViewportCommit,
} = {}) {
  const wrap = document.createElement("div");
  wrap.className = "platform-zoom-minimap-wrap";

  const canvas = document.createElement("canvas");
  canvas.className = "platform-zoom-minimap-canvas";
  canvas.setAttribute("aria-label", "Battlemap zoom overview — drag to move, drag corners to resize");
  wrap.append(canvas);

  let dragState = null; // { mode: "pan" | "nw" | "ne" | "sw" | "se", pointerId, startU, startV, startVp, currentVp }
  let hoverMode = null;
  let rafId = 0;

  function computeGeom() {
    const bm = getBattlemap?.();
    if (!bm?.src) return null;
    const media = resolveThumbMedia(bm, () => scheduleRedraw());
    const table = getTableAspect?.() || { width: 16, height: 9 };
    const tableW = Math.max(1, Number(table.width) || 16);
    const tableH = Math.max(1, Number(table.height) || 9);
    const rotDeg = [0, 90, 180, 270].includes(Number(bm.rotationDeg)) ? Number(bm.rotationDeg) : 0;
    const swapped = rotDeg === 90 || rotDeg === 270;
    const srcW = media?.width || (swapped ? tableH * 100 : tableW * 100);
    const srcH = media?.height || (swapped ? tableW * 100 : tableH * 100);
    const rotSrcW = swapped ? srcH : srcW;
    const rotSrcH = swapped ? srcW : srcH;
    const mapAspect = bm.fit === "stretch" || !bm.fit
      ? Math.max(0.75, Math.min(2.4, tableW / Math.max(1, tableH)))
      : Math.max(0.75, Math.min(2.4, rotSrcW / Math.max(1, rotSrcH)));
    return {
      bm,
      media,
      rotDeg,
      mapAspect,
      tableShape: getTableShape?.() || null,
      geomArgs: {
        srcW,
        srcH,
        canvasW: tableW * 100,
        canvasH: tableH * 100,
        fit: bm.fit || "stretch",
        rotationDeg: rotDeg,
      },
    };
  }

  function hitTest(u, v, box, tableShape, cssW, cssH, isTouch) {
    const handleHitX = (isTouch ? 18 : 11) / Math.max(40, cssW);
    const handleHitY = (isTouch ? 18 : 11) / Math.max(40, cssH);
    const corners = {
      nw: [box.x, box.y],
      ne: [box.x + box.w, box.y],
      sw: [box.x, box.y + box.h],
      se: [box.x + box.w, box.y + box.h],
    };
    for (const key of HANDLE_KEYS) {
      const [cx, cy] = corners[key];
      if (Math.abs(u - cx) <= handleHitX && Math.abs(v - cy) <= handleHitY) {
        return key;
      }
    }
    if (isPointInsideTableShapeInRect(u, v, box, tableShape)) {
      return "pan";
    }
    return "jump";
  }

  function cursorForMode(mode) {
    if (mode === "nw" || mode === "se") return "nwse-resize";
    if (mode === "ne" || mode === "sw") return "nesw-resize";
    if (mode === "pan") return dragState ? "grabbing" : "grab";
    return "crosshair";
  }

  function redraw() {
    rafId = 0;
    const info = computeGeom();
    if (!info) return;
    const { media, rotDeg, mapAspect, tableShape, geomArgs } = info;
    const committed = getCommittedViewport?.();
    const editing = dragState?.currentVp || getEditingViewport?.() || committed;
    if (!editing) return;

    const cssW = Math.max(120, Math.round(wrap.clientWidth || 290));
    const cssH = Math.max(112, Math.min(196, Math.round(cssW / mapAspect)));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pxW = Math.round(cssW * dpr);
    const pxH = Math.round(cssH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    canvas.style.height = `${cssH}px`;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Full rotated battlemap overview
    drawRotatedFullMap(ctx, media, cssW, cssH, rotDeg);

    const editTr = computeBattlemapViewportTransform({
      ...geomArgs,
      zoom: editing.zoom,
      panX: editing.panX,
      panY: editing.panY,
    });
    const box = editTr.box;
    const bx = box.x * cssW;
    const by = box.y * cssH;
    const bw = Math.max(6, box.w * cssW);
    const bh = Math.max(6, box.h * cssH);
    const customShape = hasCustomTableShape(tableShape);

    // 2. Dim outside of the active calibrated table shape so the projected footprint pops clearly
    if (editTr.isZoomed || editTr.canPan || customShape) {
      ctx.save();
      ctx.fillStyle = "rgba(4, 8, 16, 0.62)";
      ctx.beginPath();
      ctx.rect(0, 0, cssW, cssH);
      traceTableShapeInRect(ctx, bx, by, bw, bh, tableShape);
      ctx.fill("evenodd");
      ctx.restore();
    }

    // 3. If Live on /output/ is OFF and editing differs from committed, show LIVE projector footprint in amber
    const isStagedDiff = editing.liveOutput === false && committed && viewportsDiffer(committed, editing);
    if (isStagedDiff) {
      const liveTr = computeBattlemapViewportTransform({
        ...geomArgs,
        zoom: committed.zoom,
        panX: committed.panX,
        panY: committed.panY,
      });
      const lb = liveTr.box;
      const lx = lb.x * cssW;
      const ly = lb.y * cssH;
      const lw = Math.max(6, lb.w * cssW);
      const lh = Math.max(6, lb.h * cssH);
      ctx.save();
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.8;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      traceTableShapeInRect(ctx, lx + 0.5, ly + 0.5, Math.max(2, lw - 1), Math.max(2, lh - 1), tableShape);
      ctx.stroke();
      ctx.restore();
      drawLabeledPill(ctx, `LIVE ${liveTr.zoom.toFixed(1)}×`, lx + 3, ly + 3, "rgba(245, 158, 11, 0.92)", "#0b0d10", cssW);
    }

    // 4. Active calibrated table-shape outline + subtle bounding-box guides for custom shapes
    const strokeCol = dragState ? "#22d3ee" : (isStagedDiff ? "#38bdf8" : "#2dd4bf");
    ctx.save();
    if (customShape) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.34)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(bx + 0.5, by + 0.5, Math.max(2, bw - 1), Math.max(2, bh - 1));
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 2;
    ctx.beginPath();
    traceTableShapeInRect(ctx, bx + 1, by + 1, Math.max(2, bw - 2), Math.max(2, bh - 2), tableShape);
    ctx.stroke();

    // Subtle center crosshair when zoomed in
    if (editTr.isZoomed && bw >= 32 && bh >= 24) {
      const cx = bx + bw * 0.5;
      const cy = by + bh * 0.5;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.42)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy);
      ctx.lineTo(cx + 5, cy);
      ctx.moveTo(cx, cy - 5);
      ctx.lineTo(cx, cy + 5);
      ctx.stroke();
    }

    // 4 tactile corner resize handles
    const hr = 4.8;
    const corners = [
      [bx, by],
      [bx + bw, by],
      [bx, by + bh],
      [bx + bw, by + bh],
    ];
    for (let i = 0; i < corners.length; i++) {
      const [hx, hy] = corners[i];
      const clampedX = Math.max(hr + 1, Math.min(cssW - hr - 1, hx));
      const clampedY = Math.max(hr + 1, Math.min(cssH - hr - 1, hy));
      ctx.fillStyle = hoverMode === HANDLE_KEYS[i] || dragState?.mode === HANDLE_KEYS[i] ? "#ffffff" : strokeCol;
      ctx.strokeStyle = "#060912";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.rect(clampedX - hr, clampedY - hr, hr * 2, hr * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    const badgeLabel = isStagedDiff
      ? `NEXT ${editTr.zoom.toFixed(1)}×`
      : (editTr.isZoomed ? `${editTr.zoom.toFixed(1)}×` : "1.0× FULL");
    const badgeY = (by + bh > cssH - 22) ? Math.max(4, by + 4) : Math.min(cssH - 19, by + bh - 18);
    drawLabeledPill(
      ctx,
      badgeLabel,
      bx + 4,
      badgeY,
      isStagedDiff ? "rgba(56, 189, 248, 0.94)" : "rgba(15, 23, 42, 0.86)",
      isStagedDiff ? "#06101c" : "#f8fafc",
      cssW,
    );

    ctx.restore();
  }

  function scheduleRedraw() {
    if (rafId) return;
    rafId = requestAnimationFrame(redraw);
  }

  function pointerToNorm(ev) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      u: Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
      v: Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
      rect,
    };
  }

  canvas.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    const info = computeGeom();
    const pos = pointerToNorm(ev);
    if (!info || !pos) return;
    ev.preventDefault();
    ev.stopPropagation();

    const editing = getEditingViewport?.() || getCommittedViewport?.();
    if (!editing) return;
    const curTr = computeBattlemapViewportTransform({
      ...info.geomArgs,
      zoom: editing.zoom,
      panX: editing.panX,
      panY: editing.panY,
    });
    const isTouch = ev.pointerType === "touch" || ev.pointerType === "pen";
    const hit = hitTest(pos.u, pos.v, curTr.box, info.tableShape, pos.rect.width, pos.rect.height, isTouch);

    let startVp = { ...editing, zoom: curTr.zoom, panX: curTr.panX, panY: curTr.panY };
    let mode = hit;
    if (hit === "jump") {
      const jumped = computeBattlemapViewportTransform({
        ...info.geomArgs,
        zoom: startVp.zoom,
        panX: pos.u,
        panY: pos.v,
      });
      startVp = { ...startVp, panX: jumped.panX, panY: jumped.panY };
      mode = "pan";
      onViewportChange?.(startVp);
    }

    dragState = {
      mode,
      pointerId: ev.pointerId,
      startU: pos.u,
      startV: pos.v,
      startVp,
      currentVp: startVp,
      geomArgs: info.geomArgs,
    };
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
    canvas.style.cursor = cursorForMode(mode);
    scheduleRedraw();
  });

  canvas.addEventListener("pointermove", (ev) => {
    const pos = pointerToNorm(ev);
    if (!pos) return;
    if (!dragState) {
      const info = computeGeom();
      const editing = getEditingViewport?.() || getCommittedViewport?.();
      if (info && editing) {
        const curTr = computeBattlemapViewportTransform({
          ...info.geomArgs,
          zoom: editing.zoom,
          panX: editing.panX,
          panY: editing.panY,
        });
        const nextHover = hitTest(pos.u, pos.v, curTr.box, info.tableShape, pos.rect.width, pos.rect.height, false);
        if (nextHover !== hoverMode) {
          hoverMode = nextHover;
          canvas.style.cursor = cursorForMode(hoverMode);
          scheduleRedraw();
        }
      }
      return;
    }
    if (ev.pointerId !== dragState.pointerId) return;
    ev.preventDefault();

    let nextVp;
    if (dragState.mode === "pan") {
      nextVp = panViewportByMinimapDelta(
        dragState.startVp,
        pos.u - dragState.startU,
        pos.v - dragState.startV,
        dragState.geomArgs,
      );
    } else {
      nextVp = resizeViewportFromMinimapCorner(
        dragState.startVp,
        dragState.mode,
        pos.u,
        pos.v,
        dragState.geomArgs,
      );
    }
    dragState.currentVp = nextVp;
    onViewportChange?.(nextVp);
    scheduleRedraw();
  });

  function finishDrag(ev) {
    if (!dragState || (ev && ev.pointerId !== dragState.pointerId)) return;
    const finalVp = dragState.currentVp;
    try { canvas.releasePointerCapture(dragState.pointerId); } catch {}
    dragState = null;
    canvas.style.cursor = cursorForMode(hoverMode);
    if (finalVp) onViewportCommit?.(finalVp);
    scheduleRedraw();
  }

  canvas.addEventListener("pointerup", finishDrag);
  canvas.addEventListener("pointercancel", finishDrag);

  canvas.addEventListener("wheel", (ev) => {
    const info = computeGeom();
    const pos = pointerToNorm(ev);
    const editing = getEditingViewport?.() || getCommittedViewport?.();
    if (!info || !pos || !editing) return;
    ev.preventDefault();
    ev.stopPropagation();
    const factor = ev.deltaY < 0 ? 1.18 : (1 / 1.18);
    const nextZoom = Math.max(MIN_BATTLEMAP_ZOOM, Math.min(MAX_BATTLEMAP_ZOOM, (Number(editing.zoom) || 1) * factor));
    const nextVp = zoomViewportAroundMinimapPoint(editing, nextZoom, pos.u, pos.v, info.geomArgs);
    onViewportChange?.(nextVp);
    onViewportCommit?.(nextVp);
    scheduleRedraw();
  }, { passive: false });

  canvas.addEventListener("dblclick", (ev) => {
    const info = computeGeom();
    const pos = pointerToNorm(ev);
    const editing = getEditingViewport?.() || getCommittedViewport?.();
    if (!info || !pos || !editing) return;
    ev.preventDefault();
    const isZoomed = (Number(editing.zoom) || 1) > 1.05;
    const nextVp = isZoomed
      ? { ...editing, zoom: 1, panX: 0.5, panY: 0.5 }
      : zoomViewportAroundMinimapPoint(editing, 2.5, pos.u, pos.v, info.geomArgs);
    onViewportChange?.(nextVp);
    onViewportCommit?.(nextVp);
    scheduleRedraw();
  });

  scheduleRedraw();

  return {
    element: wrap,
    canvas,
    redraw: scheduleRedraw,
    isDragging: () => Boolean(dragState),
    destroy() {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    },
  };
}
