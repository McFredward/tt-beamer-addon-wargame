// Unit tests for Zoomable Battlemaps viewport geometry, clamping, minimap resizing,
// live vs staged diffing, and per-map library settings persistence.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeBattlemapViewportTransform,
  computeFullMapStageLayout,
  hasCustomTableShape,
  isPointInsideTableShapeInRect,
  mapPointToTablePoint,
  normalizeBattlemapViewport,
  panViewportByMinimapDelta,
  panViewportByStageDelta,
  resizeViewportFromMinimapCorner,
  resolveBattlemapViewportForMap,
  tablePointToMapPoint,
  viewportsDiffer,
  zoomViewportAroundMinimapPoint,
  zoomViewportAroundStagePoint,
} from "../page/domain/battlemap-viewport.js";
import { normalizeBattlemapSettings } from "../page/domain/battlemap-library.js";

test("viewport transform matches legacy 1x framing and clamps pan cleanly across fit modes & rotations", () => {
  const baseGeom = { srcW: 4000, srcH: 3000, canvasW: 1600, canvasH: 900 };

  // 1x stretch -> full [0..1] box, zero offset
  const t1 = computeBattlemapViewportTransform({ ...baseGeom, fit: "stretch", rotationDeg: 0, zoom: 1, panX: 0.5, panY: 0.5 });
  assert.equal(t1.box.x, 0);
  assert.equal(t1.box.y, 0);
  assert.equal(t1.box.w, 1);
  assert.equal(t1.box.h, 1);
  assert.equal(t1.offsetX, 0);
  assert.equal(t1.offsetY, 0);
  assert.deepEqual(t1.sourceCrop, { sx: 0, sy: 0, sw: 4000, sh: 3000, dx: 0, dy: 0, dw: 1600, dh: 900 });

  // 4x stretch panned past top-left corner -> clamps cleanly at [0, 0] with 0.25x0.25 window
  const t4 = computeBattlemapViewportTransform({ ...baseGeom, fit: "stretch", rotationDeg: 0, zoom: 4, panX: 0.0, panY: 0.0 });
  assert.equal(t4.box.x, 0);
  assert.equal(t4.box.y, 0);
  assert.equal(t4.box.w, 0.25);
  assert.equal(t4.box.h, 0.25);
  assert.equal(t4.panX, 0.125);
  assert.equal(t4.panY, 0.125);
  assert.equal(t4.sourceCrop.sx, 0);
  assert.equal(t4.sourceCrop.sw, 1000);
  assert.equal(t4.sourceCrop.sh, 750);

  // Cover mode at 1x already crops vertically on 4:3 map projected to 16:9 table -> allows vertical panning!
  const tCov = computeBattlemapViewportTransform({ ...baseGeom, fit: "cover", rotationDeg: 0, zoom: 1, panX: 0.2, panY: 0.99 });
  assert.equal(tCov.canPanX, false);
  assert.equal(tCov.canPanY, true);
  assert.equal(tCov.panX, 0.5);
  assert.ok(tCov.box.y + tCov.box.h <= 1.00001 && tCov.box.y > 0.1);

  // 90-degree rotation swaps source aspect ratio & disables sourceCrop shortcut
  const tRot = computeBattlemapViewportTransform({ ...baseGeom, fit: "cover", rotationDeg: 90, zoom: 2, panX: 0.8, panY: 0.2 });
  assert.equal(tRot.swapped, true);
  assert.equal(tRot.rotSrcW, 3000);
  assert.equal(tRot.rotSrcH, 4000);
  assert.equal(tRot.sourceCrop, null);
  assert.ok(tRot.box.x >= 0 && tRot.box.x + tRot.box.w <= 1.00001);
  assert.ok(tRot.box.y >= 0 && tRot.box.y + tRot.box.h <= 1.00001);
});

test("stage pan, cursor-anchored zoom, and minimap corner resize behave accurately", () => {
  const geom = { srcW: 6000, srcH: 4000, canvasW: 1600, canvasH: 1000, fit: "stretch", rotationDeg: 0 };
  const start = normalizeBattlemapViewport({ src: "/config/battlemaps/castle.png", zoom: 2, panX: 0.5, panY: 0.5 });

  // Dragging stage right (+0.2 stage width) pans viewport left by 0.2 * visW (0.2 * 0.5 = 0.1)
  const pannedStage = panViewportByStageDelta(start, 0.2, -0.1, geom);
  assert.ok(Math.abs(pannedStage.panX - 0.4) < 0.001, `expected panX~0.4, got ${pannedStage.panX}`);
  assert.ok(Math.abs(pannedStage.panY - 0.55) < 0.001, `expected panY~0.55, got ${pannedStage.panY}`);

  // Dragging minimap box right (+0.15) pans viewport right to 0.65
  const pannedMini = panViewportByMinimapDelta(start, 0.15, 0.1, geom);
  assert.ok(Math.abs(pannedMini.panX - 0.65) < 0.001);
  assert.ok(Math.abs(pannedMini.panY - 0.6) < 0.001);

  // Zoom around stage cursor (0.75, 0.25): map point under cursor must stay fixed!
  const beforeTr = computeBattlemapViewportTransform({ ...geom, ...start });
  const stageU = 0.75, stageV = 0.25;
  const mapUBefore = beforeTr.panX + (stageU - 0.5) * beforeTr.visW;
  const mapVBefore = beforeTr.panY + (stageV - 0.5) * beforeTr.visH;

  const zoomed = zoomViewportAroundStagePoint(start, 4, stageU, stageV, geom);
  const afterTr = computeBattlemapViewportTransform({ ...geom, ...zoomed });
  const mapUAfter = afterTr.panX + (stageU - 0.5) * afterTr.visW;
  const mapVAfter = afterTr.panY + (stageV - 0.5) * afterTr.visH;
  assert.ok(Math.abs(mapUAfter - mapUBefore) < 0.001, `cursor mapU drifted: ${mapUBefore} -> ${mapUAfter}`);
  assert.ok(Math.abs(mapVAfter - mapVBefore) < 0.001, `cursor mapV drifted: ${mapVBefore} -> ${mapVAfter}`);

  // Zoom around minimap point pulls pan smoothly toward cursor
  const zMini = zoomViewportAroundMinimapPoint(start, 4, 0.2, 0.8, geom);
  assert.equal(zMini.zoom, 4);
  assert.ok(zMini.panX < start.panX && zMini.panY > start.panY);

  // Resizing SE corner inward zooms in while keeping NW corner anchored!
  const resized = resizeViewportFromMinimapCorner(start, "se", 0.5, 0.5, geom);
  const resTr = computeBattlemapViewportTransform({ ...geom, ...resized });
  assert.ok(resized.zoom > 3.5, `expected zoom ~4, got ${resized.zoom}`);
  assert.ok(Math.abs(resTr.box.x - beforeTr.box.x) < 0.005, "NW anchor X must stay pinned during SE resize");
  assert.ok(Math.abs(resTr.box.y - beforeTr.box.y) < 0.005, "NW anchor Y must stay pinned during SE resize");
});

test("resolveBattlemapViewportForMap resets on map switch while keeping liveOutput preference, and library settings preserve viewport", () => {
  const prev = { src: "/config/battlemaps/a.png", zoom: 3.5, panX: 0.2, panY: 0.8, liveOutput: false };
  const same = resolveBattlemapViewportForMap(prev, { src: "/config/battlemaps/a.png" });
  assert.equal(same.zoom, 3.5);
  assert.equal(same.liveOutput, false);

  const switched = resolveBattlemapViewportForMap(prev, { src: "/config/battlemaps/b.png" });
  assert.equal(switched.src, "/config/battlemaps/b.png");
  assert.equal(switched.zoom, 1);
  assert.equal(switched.panX, 0.5);
  assert.equal(switched.panY, 0.5);
  assert.equal(switched.liveOutput, false, "DM's liveOutput preference should carry across map switches");

  assert.equal(viewportsDiffer(same, { ...same, panX: 0.25 }), true);
  assert.equal(viewportsDiffer(same, { ...same }), false);

  const saved = normalizeBattlemapSettings({ fit: "cover", rotationDeg: 90, brightness: 0.85, zoom: 2.75, panX: 0.31, panY: 0.64, liveOutput: false, overlayAnchor: "map" });
  assert.equal(saved.zoom, 2.75);
  assert.equal(saved.panX, 0.31);
  assert.equal(saved.panY, 0.64);
  assert.equal(saved.liveOutput, false);
  assert.equal(saved.overlayAnchor, "map");
});

test("calibrated table shape hit-testing, full-map stage layout, and table <-> map overlay coordinate transforms", () => {
  // Custom diamond/octagon calibrated table contour inside [0..1]x[0..1]
  const diamondShape = {
    fitMode: "table-shape",
    contour: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]],
  };
  assert.equal(hasCustomTableShape(diamondShape), true);
  assert.equal(hasCustomTableShape({ fitMode: "rect", contour: diamondShape.contour }), false);

  const box = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
  assert.equal(isPointInsideTableShapeInRect(0.4, 0.4, box, diamondShape), true, "Center must be inside diamond");
  assert.equal(isPointInsideTableShapeInRect(0.22, 0.22, box, diamondShape), false, "Corner outside diamond must not hit");
  assert.equal(isPointInsideTableShapeInRect(0.22, 0.22, box, null), true, "Corner inside rectangle hits when rectangular");

  // Full-map stage layout preserves exact table aspect ratio for winRectPx under cover fit
  const layout = computeFullMapStageLayout({
    srcW: 3000,
    srcH: 3000,
    canvasW: 1600,
    canvasH: 900,
    fit: "cover",
    rotationDeg: 0,
    zoom: 2,
    panX: 0.35,
    panY: 0.6,
  });
  const winAspect = layout.winRectPx.w / layout.winRectPx.h;
  assert.ok(Math.abs(winAspect - (1600 / 900)) < 0.01, `expected table aspect 1.778, got ${winAspect}`);
  assert.equal(layout.mapRectPx.w, 900, "Square map contained in 1600x900 stage must be 900x900");
  assert.equal(layout.mapRectPx.h, 900);

  // Round-trip table <-> map coordinate mapping
  const tr = layout.tr;
  const mapPt = tablePointToMapPoint([0.5, 0.5], tr);
  assert.ok(Math.abs(mapPt[0] - 0.35) < 0.002, `table center should map to panX=0.35, got ${mapPt[0]}`);
  assert.ok(Math.abs(mapPt[1] - 0.6) < 0.002, `table center should map to panY=0.60, got ${mapPt[1]}`);
  const back = mapPointToTablePoint(mapPt, tr);
  assert.ok(Math.abs(back[0] - 0.5) < 1e-4 && Math.abs(back[1] - 0.5) < 1e-4);

  // overlayAnchor carries across map switches
  const prevMap = { src: "/config/battlemaps/a.png", zoom: 3, panX: 0.3, panY: 0.4, liveOutput: true, overlayAnchor: "map" };
  const sw = resolveBattlemapViewportForMap(prevMap, { src: "/config/battlemaps/b.png" });
  assert.equal(sw.overlayAnchor, "map");
});
