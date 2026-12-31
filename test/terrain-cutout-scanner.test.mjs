// Unit tests for One-Shot 3D Environment Terrain Cutout Scanner.
// Verifies complex concave shapes, preserved interior courtyards (holes), ambient lighting
// drift & cast-shadow suppression, structured-light 3D white-on-white detection, padding,
// and 100% compatibility with TableTop Beamer Core's `normalizeStamp`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  scan3dTerrainCutoutsFromFrames,
  scannedRegionsToCutoutStamps,
} from "../page/domain/terrain-cutout-scanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeFrame(w, h, fillRgb = [225, 224, 220]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const off = i * 4;
    rgba[off] = fillRgb[0];
    rgba[off + 1] = fillRgb[1];
    rgba[off + 2] = fillRgb[2];
    rgba[off + 3] = 255;
  }
  return { width: w, height: h, rgba };
}

function fillRect(frame, x0, y0, x1, y1, rgb) {
  const { width: w, height: h, rgba } = frame;
  const xa = Math.max(0, Math.round(x0));
  const xb = Math.min(w, Math.round(x1));
  const ya = Math.max(0, Math.round(y0));
  const yb = Math.min(h, Math.round(y1));
  for (let y = ya; y < yb; y++) {
    for (let x = xa; x < xb; x++) {
      const off = (y * w + x) * 4;
      rgba[off] = rgb[0];
      rgba[off + 1] = rgb[1];
      rgba[off + 2] = rgb[2];
    }
  }
}

function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const hit = ((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < ((xj - xi) * (pt[1] - yi)) / ((yj - yi) || 1e-12) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

test("detects complex L-shaped ruin and hollow fortress courtyard (preserving interior hole)", () => {
  const w = 320;
  const h = 200;
  const empty = makeFrame(w, h, [224, 222, 218]);
  const cur = makeFrame(w, h, [224, 222, 218]);

  // 1. Hollow fortress ring on the left: outer [30..130, 30..130], open courtyard [58..102, 58..102]
  fillRect(cur, 30, 30, 130, 130, [74, 82, 92]);
  fillRect(cur, 58, 58, 102, 102, [224, 222, 218]); // open bare-table floor inside courtyard!

  // 2. Concave L-shaped building on the right
  fillRect(cur, 185, 40, 220, 150, [135, 86, 56]);
  fillRect(cur, 185, 115, 285, 150, [135, 86, 56]);

  const res = scan3dTerrainCutoutsFromFrames(empty, cur, {
    physicalSize: { width: 44, height: 27.5, unit: "in" },
    paddingMm: 0,
    sensitivity: "balanced",
  });

  assert.equal(res.regions.length, 2, `Expected 2 complex 3D regions, got ${res.regions.length}`);

  // Locate fortress (center ~ 80/320 = 0.25, 80/200 = 0.40)
  const fortress = res.regions.find(r => r.boundsNorm[0] < 0.18);
  assert.ok(fortress, "Hollow fortress must be detected");
  assert.ok(fortress.holes.length >= 1, "Fortress open courtyard must be preserved as an interior hole");
  // Courtyard center (80/320 = 0.25, 80/200 = 0.40) must be inside outer contour AND inside hole!
  assert.equal(pointInPoly([0.25, 0.4], fortress.outer), true);
  assert.equal(pointInPoly([0.25, 0.4], fortress.holes[0]), true);

  // Locate concave L-shaped building: upper-right pocket (255/320 = 0.797, 70/200 = 0.35) must NOT be inside!
  const lShape = res.regions.find(r => r.boundsNorm[0] > 0.5);
  assert.ok(lShape, "L-shaped building must be detected");
  assert.equal(pointInPoly([200 / 320, 90 / 200], lShape.outer), true, "Vertical arm of L-shape must be masked");
  assert.equal(pointInPoly([250 / 320, 132 / 200], lShape.outer), true, "Horizontal arm of L-shape must be masked");
  assert.equal(pointInPoly([255 / 320, 70 / 200], lShape.outer), false, "Concave open corner of L-shape must stay unmasked");
});

test("handles room lighting drift and suppresses flat cast shadows while detecting real 3D terrain", () => {
  const w = 280;
  const h = 180;
  const empty = makeFrame(w, h, [180, 178, 174]);
  // Room lamp became ~18% brighter between empty capture and scan
  const cur = makeFrame(w, h, [212, 210, 205]);

  // Flat cast shadow (smooth ~22% darkening with same hue, no texture) -> must be suppressed
  fillRect(cur, 20, 20, 80, 80, [168, 166, 162]);

  // Real colored 3D forest / ruin piece -> must be detected cleanly
  fillRect(cur, 150, 60, 220, 125, [54, 112, 62]);

  const res = scan3dTerrainCutoutsFromFrames(empty, cur, {
    physicalSize: { width: 44, height: 28, unit: "in" },
    paddingMm: 2,
    sensitivity: "balanced",
  });

  assert.equal(res.regions.length, 1, `Expected only the real 3D piece (not flat shadow), got ${res.regions.length}`);
  assert.ok(res.regions[0].boundsNorm[0] > 0.45, "Detected region must be the 3D terrain piece");
});

test("structured-light checker cue detects unpainted white 3D object on white table", () => {
  const w = 256;
  const h = 160;
  const empty = makeFrame(w, h, [210, 210, 210]);
  const dark = makeFrame(w, h, [210, 210, 210]); // identical white 3D block on white table!
  const checker = makeFrame(w, h, [210, 210, 210]);

  const cols = 16;
  const rows = 10;
  // Render ideal projected checker pattern onto flat table
  for (let y = 0; y < h; y++) {
    const cellR = Math.floor((y / h) * rows);
    for (let x = 0; x < w; x++) {
      const cellC = Math.floor((x / w) * cols);
      const isBright = (cellR + cellC) % 2 === 0;
      const off = (y * w + x) * 4;
      const lift = isBright ? 42 : 2;
      checker.rgba[off] = Math.min(255, dark.rgba[off] + lift);
      checker.rgba[off + 1] = Math.min(255, dark.rgba[off + 1] + lift);
      checker.rgba[off + 2] = Math.min(255, dark.rgba[off + 2] + lift);
    }
  }

  // Place elevated unpainted white 3D building at [96..160, 48..112]:
  // Height physically shifts projected checker laterally by half a cell (inverting bright/dark phase!)
  for (let y = 48; y < 112; y++) {
    const cellR = Math.floor((y / h) * rows);
    for (let x = 96; x < 160; x++) {
      const shiftedCellC = Math.floor(((x + 8) / w) * cols);
      const isBrightOnRoof = (cellR + shiftedCellC) % 2 === 0;
      const lift = isBrightOnRoof ? 42 : 2;
      const off = (y * w + x) * 4;
      checker.rgba[off] = Math.min(255, dark.rgba[off] + lift);
      checker.rgba[off + 1] = Math.min(255, dark.rgba[off + 1] + lift);
      checker.rgba[off + 2] = Math.min(255, dark.rgba[off + 2] + lift);
    }
  }

  const res = scan3dTerrainCutoutsFromFrames(empty, dark, {
    physicalSize: { width: 44, height: 27.5, unit: "in" },
    patternFrame: checker,
    patternSpec: { mode: "checker", cols, rows },
    paddingMm: 2,
    sensitivity: "balanced",
  });

  assert.equal(res.meta.activePatternUsed, true, "Structured-light checker cue must activate");
  assert.ok(res.regions.length >= 1, "Unpainted white 3D object on white table must be detected via structured light");
  const hit = res.regions[0];
  assert.equal(pointInPoly([0.5, 0.5], hit.outer), true, "Center of elevated white 3D object must be inside cutout");
});

test("edge padding expands detected cutout cleanly and emitted stamps pass Core normalizeStamp", async () => {
  const w = 240;
  const h = 150;
  const empty = makeFrame(w, h, [220, 220, 220]);
  const cur = makeFrame(w, h, [220, 220, 220]);
  fillRect(cur, 60, 35, 160, 115, [60, 70, 85]);
  fillRect(cur, 85, 55, 135, 95, [220, 220, 220]); // inner courtyard

  const r0 = scan3dTerrainCutoutsFromFrames(empty, cur, { physicalSize: { width: 44, height: 27.5, unit: "in" }, paddingMm: 0 });
  const r6 = scan3dTerrainCutoutsFromFrames(empty, cur, { physicalSize: { width: 44, height: 27.5, unit: "in" }, paddingMm: 6 });

  assert.equal(r0.regions.length, 1);
  assert.equal(r6.regions.length, 1);
  assert.ok(r6.regions[0].areaIn2 > r0.regions[0].areaIn2, "6 mm edge padding must expand cutout area");

  const stamps = scannedRegionsToCutoutStamps(r0.regions, { idPrefix: "cutout-scan-test" });
  assert.equal(stamps.length, 2, "Must emit 1 outer polygon stamp + 1 linked courtyard hole stamp");
  assert.equal(stamps[0].kind, "cutout");
  assert.equal(stamps[0].cutoutShape, "brush");
  assert.equal(stamps[0].sourceTag, "cutout-poly");
  assert.equal(stamps[1].sourceTag, `cutout-hole:${stamps[0].id}`);
  assert.ok(stamps[0].points.length <= 390);

  // Verify against real Core TT-Beamer `normalizeStamp` when present in parent workspace
  const coreToolsCandidates = [
    path.resolve(__dirname, "../../../src/app/lib/domain/spontaneous-tools.js"),
    path.resolve(__dirname, "../../tt-beamer/src/app/lib/domain/spontaneous-tools.js"),
  ];
  const coreToolsPath = coreToolsCandidates.find(p => existsSync(p));
  if (coreToolsPath) {
    const { normalizeStamp } = await import(coreToolsPath);
    for (const raw of stamps) {
      const norm = normalizeStamp(raw);
      assert.ok(norm, `Core normalizeStamp rejected stamp ${raw.id}`);
      assert.equal(norm.kind, "cutout");
      assert.equal(norm.cutoutShape, "brush");
      assert.equal(norm.sourceTag, raw.sourceTag);
      assert.equal(norm.points.length, raw.points.length);
    }
  }
});
