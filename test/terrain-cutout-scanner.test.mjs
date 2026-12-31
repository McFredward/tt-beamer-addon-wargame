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

test("rejects strong spatial daylight shift, shifted table seams, and dual-light shadows while keeping object crossing seam intact", () => {
  const w = 360;
  const h = 200;
  const empty = makeFrame(w, h, [180, 180, 180]);
  const cur = makeFrame(w, h, [180, 180, 180]);

  // Simulate strong warm-left to cool-blue-right lighting shift between reference & scan
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const off = (y * w + x) * 4;
      // Reference: warm bright left, cool blue right
      empty.rgba[off] = Math.round(210 - 105 * u);
      empty.rgba[off + 1] = Math.round(205 - 80 * u);
      empty.rgba[off + 2] = Math.round(188 - 25 * u + 12 * v);
      // Scan: slightly shifted daylight (warmer right side by +28 R / -24 B!)
      cur.rgba[off] = Math.round(Math.min(250, empty.rgba[off] * (0.98 + 0.24 * u)));
      cur.rgba[off + 1] = Math.round(Math.min(250, empty.rgba[off + 1] * (1.0 + 0.06 * u)));
      cur.rgba[off + 2] = Math.round(Math.min(250, empty.rgba[off + 2] * (1.02 - 0.16 * u)));
    }
  }

  // Dark vertical table panel seam at x=210 in empty, shifted by +1px to x=211 in scan!
  for (let y = 0; y < h; y++) {
    for (let dx = 0; dx < 2; dx++) {
      const eo = (y * w + 210 + dx) * 4;
      empty.rgba[eo] = 32; empty.rgba[eo + 1] = 32; empty.rgba[eo + 2] = 34;
      const co = (y * w + 211 + dx) * 4;
      cur.rgba[co] = 32; cur.rgba[co + 1] = 32; cur.rgba[co + 2] = 34;
    }
  }

  // Soft-edged dual-light cool cast shadow on empty table (warm lamp blocked -> cooler & darker, smooth penumbra)
  for (let y = 105; y < 170; y++) {
    for (let x = 35; x < 110; x++) {
      const distX = Math.max(0, 44 - x, x - 100);
      const distY = Math.max(0, 114 - y, y - 160);
      const penumbra = Math.max(0, 1 - Math.hypot(distX, distY) / 9);
      if (penumbra <= 0) continue;
      const off = (y * w + x) * 4;
      cur.rgba[off] = Math.round(cur.rgba[off] * (1 - 0.40 * penumbra));
      cur.rgba[off + 1] = Math.round(cur.rgba[off + 1] * (1 - 0.34 * penumbra));
      cur.rgba[off + 2] = Math.round(cur.rgba[off + 2] * (1 - 0.21 * penumbra));
    }
  }

  // One real dark object straddling the shifted vertical seam at x=180..240, y=55..100
  fillRect(cur, 180, 55, 240, 100, [26, 30, 28]);

  const res = scan3dTerrainCutoutsFromFrames(empty, cur, {
    physicalSize: { width: 59.2, height: 31.9, unit: "in" },
    paddingMm: 0,
    sensitivity: "balanced",
  });

  assert.equal(res.regions.length, 1, `Expected 1 unified object across seam (zero lighting/seam/shadow false positives), got ${res.regions.length}`);
  assert.equal(pointInPoly([210 / w, 78 / h], res.regions[0].outer), true, "Object straddling table seam must stay unified without splitting");
});

test("rejects deep smooth cast shadows and ambient blue-scatter patches on empty table across Low, Balanced, AND High sensitivity", () => {
  const w = 360;
  const h = 200;
  const empty = makeFrame(w, h, [145, 152, 165]);
  const cur = makeFrame(w, h, [145, 152, 165]);

  // 1. Deep smooth cool skylight cast shadow (like tall tower shadow with blue scatter kB > 1.0, blurry 14px penumbra)
  for (let y = 30; y < 145; y++) {
    for (let x = 220; x < 345; x++) {
      const dist = Math.hypot((x - 285) / 55, (y - 90) / 42);
      const p = Math.max(0, Math.min(1, 1 - dist));
      if (p <= 0) continue;
      const s = p * p * (3 - 2 * p); // smoothstep -> blurry real-world shadow edge
      const off = (y * w + x) * 4;
      cur.rgba[off] = Math.round(empty.rgba[off] * (1 - 0.42 * s));
      cur.rgba[off + 1] = Math.round(empty.rgba[off + 1] * (1 - 0.34 * s));
      cur.rgba[off + 2] = Math.round(Math.min(255, empty.rgba[off + 2] * (1 + 0.14 * s)));
    }
  }

  // 2. Smooth dark penumbra blob on left (lRatio ~ 0.42, blurry)
  for (let y = 70; y < 170; y++) {
    for (let x = 30; x < 140; x++) {
      const dist = Math.hypot((x - 85) / 48, (y - 120) / 42);
      const p = Math.max(0, Math.min(1, 1 - dist));
      if (p <= 0) continue;
      const s = p * p * (3 - 2 * p);
      const off = (y * w + x) * 4;
      cur.rgba[off] = Math.round(empty.rgba[off] * (1 - 0.58 * s));
      cur.rgba[off + 1] = Math.round(empty.rgba[off + 1] * (1 - 0.54 * s));
      cur.rgba[off + 2] = Math.round(empty.rgba[off + 2] * (1 - 0.44 * s));
    }
  }

  for (const sens of ["low", "balanced", "high"]) {
    const res = scan3dTerrainCutoutsFromFrames(empty, cur, {
      physicalSize: { width: 59.2, height: 31.9, unit: "in" },
      paddingMm: 0,
      sensitivity: sens,
    });
    assert.equal(res.regions.length, 0, `Empty table with deep cast shadows must detect 0 cutouts on '${sens}' sensitivity, got ${res.regions.length}`);
  }
});

test("detects full warm-chrome cylinder barrel + glossy seam-straddling grip while rejecting cast shadow & DLP-banded hotspots", () => {
  const w = 360;
  const h = 200;
  const empty = makeFrame(w, h, [104, 112, 124]);
  const cur = makeFrame(w, h, [104, 112, 124]);

  // Bright overhead lamp hotspot on left side (sensor-clips at 255 under bright checker!)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < 110; x++) {
      const f = Math.max(0, 1 - x / 110);
      const off = (y * w + x) * 4;
      empty.rgba[off] = cur.rgba[off] = Math.round(104 + 115 * f);
      empty.rgba[off + 1] = cur.rgba[off + 1] = Math.round(112 + 110 * f);
      empty.rgba[off + 2] = cur.rgba[off + 2] = Math.round(124 + 95 * f);
    }
  }

  // Vertical table seam at x = 150
  fillRect(empty, 149, 0, 151, h, [42, 46, 52]);
  fillRect(cur, 149, 0, 151, h, [42, 46, 52]);

  // 1. Tall warm-chrome cylinder at x=230..270, y=30..135:
  //    dark top lid (y=30..55), smooth warm-metallic barrel (y=55..135, kR > kB!), crisp dark base rim
  fillRect(cur, 230, 30, 270, 56, [34, 38, 40]);
  fillRect(cur, 230, 56, 270, 134, [78, 80, 72]); // warm chrome: k=(0.75, 0.71, 0.58)
  fillRect(cur, 230, 132, 270, 136, [34, 38, 42]);
  // Cool blue cast shadow extending right of the cylinder (x=271..348, y=58..126)
  for (let y = 58; y < 126; y++) {
    for (let x = 271; x < 348; x++) {
      const s = Math.max(0, 1 - Math.abs(y - 92) / 34) * Math.max(0, 1 - (x - 271) / 77);
      const off = (y * w + x) * 4;
      cur.rgba[off] = Math.round(104 * (1 - 0.30 * s));
      cur.rgba[off + 1] = Math.round(112 * (1 - 0.21 * s));
      cur.rgba[off + 2] = Math.round(124 * (1 - 0.04 * s));
    }
  }

  // 2. Two-tone glossy controller grip straddling the vertical table seam at x=130..178, y=68..122:
  //    crisp dark outer rim + black body on right + smooth cool-grey enclosed handle crossing seam
  fillRect(cur, 158, 68, 178, 122, [22, 26, 28]); // black body right of seam
  fillRect(cur, 130, 68, 158, 122, [56, 66, 78]); // smooth cool-silver handle across seam
  fillRect(cur, 130, 68, 134, 122, [30, 34, 38]); // crisp left rim
  fillRect(cur, 130, 68, 158, 72, [30, 34, 38]);  // crisp top rim
  fillRect(cur, 130, 118, 158, 122, [30, 34, 38]); // crisp bottom rim

  // 3. Synthetic DLP-rainbow-banded 24x14 checkerboard frame (yellow/cyan horizontal bands + clipped hotspot)
  const checker = { width: w, height: h, rgba: new Uint8ClampedArray(cur.rgba) };
  const cols = 24;
  const rows = 14;
  for (let y = 0; y < h; y++) {
    const cellR = Math.floor((y / h) * rows);
    // Alternate yellow (R+G high, B low) & cyan (G+B high, R low) DLP rolling-shutter bands!
    const isYellowBand = ((y >> 5) % 2) === 0;
    for (let x = 0; x < w; x++) {
      const cellC = Math.floor((x / w) * cols);
      const isBright = ((cellR + cellC) % 2) === 0;
      const off = (y * w + x) * 4;
      const onCylinder = x >= 230 && x < 270 && y >= 30 && y < 136;
      const onController = x >= 130 && x < 178 && y >= 68 && y < 122;
      const shiftedBright = onCylinder ? (((cellR + Math.floor(((x + 7) / w) * cols)) % 2) === 0) : isBright;
      const lift = (onController ? (isBright ? 18 : 0) : (shiftedBright ? 115 : 0));
      checker.rgba[off] = Math.min(255, cur.rgba[off] + Math.round(lift * (isYellowBand ? 1.0 : 0.35)));
      checker.rgba[off + 1] = Math.min(255, cur.rgba[off + 1] + lift);
      checker.rgba[off + 2] = Math.min(255, cur.rgba[off + 2] + Math.round(lift * (isYellowBand ? 0.35 : 1.0)));
    }
  }

  for (const sens of ["low", "balanced", "high"]) {
    const res = scan3dTerrainCutoutsFromFrames(empty, cur, {
      physicalSize: { width: 59.2, height: 31.9, unit: "in" },
      patternFrame: checker,
      patternSpec: { mode: "checker", cols, rows },
      paddingMm: 0,
      sensitivity: sens,
    });
    assert.equal(res.meta.activePatternUsed, true);
    assert.equal(res.regions.length, 2, `Expected exact 2 objects (cylinder + controller) on '${sens}', got ${res.regions.length}`);
    const cyl = res.regions.find(r => r.boundsNorm[0] > 0.55);
    const ctrl = res.regions.find(r => r.boundsNorm[0] < 0.5);
    assert.ok(cyl && ctrl, `Both cylinder and controller must be detected on '${sens}'`);
    assert.equal(pointInPoly([250 / w, 105 / h], cyl.outer), true, `Lower chrome barrel must be masked on '${sens}'`);
    assert.equal(pointInPoly([310 / w, 92 / h], cyl.outer), false, `Cast shadow right of cylinder must NOT be masked on '${sens}'`);
    assert.equal(pointInPoly([142 / w, 95 / h], ctrl.outer), true, `Lower-left glossy grip across seam must be masked on '${sens}'`);
  }
});

test("multi-pattern Complementary Gray Code detects table-colored mirror cylinder wall & preserves hollow courtyard while rejecting cast shadows and seams", () => {
  const w = 256;
  const h = 144;
  const empty = makeFrame(w, h, [140, 144, 150]);
  const dark = makeFrame(w, h, [140, 144, 150]);

  // Pre-existing vertical dark table seam at x = 110 (absorbs projector light -> lowMod on seam!)
  fillRect(empty, 109, 0, 111, h, [30, 32, 36]);
  fillRect(dark, 109, 0, 111, h, [30, 32, 36]);

  // Object 1: Chrome cylinder at x=165..205, y=35..105 whose left half matches empty table color in dark frame!
  fillRect(dark, 165, 35, 205, 52, [36, 40, 44]); // dark top opening
  // Left wall (x=165..185, y=52..105) intentionally left identical to table [140,144,150] in dark frame!
  fillRect(dark, 185, 52, 205, 105, [76, 80, 74]); // warm right wall

  // Cast shadow to the right of the cylinder (x=206..245, y=52..105)
  fillRect(dark, 206, 52, 245, 105, [92, 102, 122]);

  // Object 2: Hollow fortress with open flat-table courtyard at x=24..88, y=32..104 (courtyard x=42..70, y=50..86)
  fillRect(dark, 24, 32, 88, 104, [42, 48, 54]);
  fillRect(dark, 42, 50, 70, 86, [140, 144, 150]);

  // Synthesize Complementary Gray Code (7 X-bits bits 1..6 + 6 Y-bits bits 1..5, with AE drop + DLP yellow/cyan bands!)
  const xBits = 7;
  const yBits = 6;
  const cols = 1 << xBits;
  const rows = 1 << yBits;
  const renderBitFrame = (axis, totalBits, bit, invert) => {
    const out = makeFrame(w, h, [0, 0, 0]);
    const count = 1 << totalBits;
    const shift = totalBits - 1 - bit;
    for (let y = 0; y < h; y++) {
      const isYellow = ((y >> 4) % 2) === 0;
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        // Simulate camera AE dropping baseline by 20% compared to dark frame!
        const baseR = Math.round(dark.rgba[off] * 0.8);
        const baseG = Math.round(dark.rgba[off + 1] * 0.8);
        const baseB = Math.round(dark.rgba[off + 2] * 0.8);

        const onSeam = x >= 109 && x < 111;
        const onCylTop = x >= 165 && x < 205 && y >= 35 && y < 52;
        const onCylBarrel = x >= 165 && x < 205 && y >= 52 && y < 105;
        const onFortWall = x >= 24 && x < 88 && y >= 32 && y < 104 && !(x >= 42 && x < 70 && y >= 50 && y < 86);

        let lift = 0;
        if (onSeam || onCylTop) {
          lift = 4; // dark crack or dark top cavity absorbs projector light
        } else {
          // Mirror chrome barrel reflects table 22px away (shifted projector coord!); fort wall shifted 12px!
          const srcX = onCylBarrel ? Math.max(0, x - 22) : (onFortWall ? Math.min(w - 1, x + 12) : x);
          const srcY = onCylBarrel ? Math.min(h - 1, y + 14) : y;
          const idx = axis === "x"
            ? Math.min(count - 1, Math.floor(((srcX + 0.5) / w) * count))
            : Math.min(count - 1, Math.floor(((srcY + 0.5) / h) * count));
          const gray = idx ^ (idx >> 1);
          const on = Boolean((gray >> shift) & 1) !== invert;
          lift = on ? 115 : 0;
        }
        out.rgba[off] = Math.min(255, baseR + Math.round(lift * (isYellow ? 1.0 : 0.35)));
        out.rgba[off + 1] = Math.min(255, baseG + lift);
        out.rgba[off + 2] = Math.min(255, baseB + Math.round(lift * (isYellow ? 0.35 : 1.0)));
      }
    }
    return out;
  };

  const xPairs = [];
  for (let bit = 1; bit < xBits; bit++) {
    xPairs.push([renderBitFrame("x", xBits, bit, false), renderBitFrame("x", xBits, bit, true)]);
  }
  const yPairs = [];
  for (let bit = 1; bit < yBits; bit++) {
    yPairs.push([renderBitFrame("y", yBits, bit, false), renderBitFrame("y", yBits, bit, true)]);
  }

  for (const sens of ["low", "balanced", "high"]) {
    const res = scan3dTerrainCutoutsFromFrames(empty, dark, {
      physicalSize: { width: 59.2, height: 31.9, unit: "in" },
      grayCodeData: { xBits, yBits, xPairs, yPairs },
      paddingMm: 0,
      sensitivity: sens,
    });
    assert.equal(res.meta.grayCodeUsed, true);
    assert.equal(res.regions.length, 2, `Expected exact 2 objects (cylinder + hollow fortress, zero seam/shadow) on '${sens}', got ${res.regions.length}`);
    const cyl = res.regions.find(r => r.boundsNorm[0] > 0.55);
    const fort = res.regions.find(r => r.boundsNorm[0] < 0.3);
    assert.ok(cyl && fort, `Both cylinder and fortress must be detected on '${sens}'`);
    assert.equal(pointInPoly([174 / w, 80 / h], cyl.outer), true, `Table-matched left chrome wall must be masked via Gray Code on '${sens}'`);
    assert.equal(pointInPoly([228 / w, 80 / h], cyl.outer), false, `Cast shadow right of cylinder must NOT be masked on '${sens}'`);
    assert.ok(fort.holes.length >= 1, `Hollow fortress flat-table courtyard must remain OPEN on '${sens}'`);
    assert.equal(pointInPoly([56 / w, 68 / h], fort.holes[0]), true, `Courtyard center must be inside interior hole on '${sens}'`);
  }
});

test("Gray-Code tear immunity, DLP hotspot guard, shadowed VR-like interior hole, and flat dark card box", () => {
  const w = 280;
  const h = 160;
  const renderFrame = (fn) => {
    const out = makeFrame(w, h, [0, 0, 0]);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [r, g, b] = fn(x, y);
        const o = (y * w + x) * 4;
        out.rgba[o] = r;
        out.rgba[o + 1] = g;
        out.rgba[o + 2] = b;
      }
    }
    return out;
  };
  const empty = renderFrame((x, y) => {
    // Bright lamp hotspot on bottom-left (like ceiling lamp glare)
    const dHot = Math.hypot(x - 32, y - 126);
    const boost = dHot < 34 ? Math.round(35 * (1 - dHot / 34)) : 0;
    const base = Math.min(238, 198 + boost);
    return [base, base, Math.max(185, base - 4)];
  });

  // Object 1: Hollow VR-like dark ring on bottom-left (x=54..136, y=82..148) with thick dark strap wall
  // and an OPEN interior (x=72..118, y=98..132) that sits inside a DEEP cool cast room shadow (`dark ~ 66`),
  // plus a sharp cast shadow outside to the right (x=137..156, y=92..144).
  const inVrOuter = (x, y) => x >= 54 && x <= 136 && y >= 82 && y <= 148;
  const inVrHole = (x, y) => x >= 72 && x <= 118 && y >= 98 && y <= 132;
  const inVrSolid = (x, y) => inVrOuter(x, y) && !inVrHole(x, y);
  const inVrOuterShadow = (x, y) => x > 136 && x <= 156 && y >= 92 && y <= 144;

  // Object 2: Thin flat dark Magic-card-like box (x=178..214, y=38..84) at z=0 (no Gray-Code disparity,
  // low surface albedo under projector white light!).
  const inCardBox = (x, y) => x >= 178 && x <= 214 && y >= 38 && y <= 84;

  const dark = renderFrame((x, y) => {
    const o = (y * w + x) * 4;
    const br = empty.rgba[o], bg = empty.rgba[o + 1], bb = empty.rgba[o + 2];
    if (inVrSolid(x, y)) return [28, 32, 30];
    if (inCardBox(x, y)) return [38, 50, 66]; // dark bluish card box
    if (inVrHole(x, y)) return [Math.round(br * 0.34), Math.round(bg * 0.38), Math.round(bb * 0.44)]; // deep cast room shadow on open table!
    if (inVrOuterShadow(x, y)) return [Math.round(br * 0.32), Math.round(bg * 0.37), Math.round(bb * 0.44)];
    return [br, bg, bb];
  });

  const xBits = 7;
  const yBits = 6;
  const renderBitFrame = (axis, bits, bitIdx, invert) => {
    const count = 1 << bits;
    const shift = bits - 1 - bitIdx;
    return renderFrame((x, y) => {
      const o = (y * w + x) * 4;
      const dr = dark.rgba[o], dg = dark.rgba[o + 1], db = dark.rgba[o + 2];
      // Simulate mid-flip rolling-shutter tear on x bit 5 across top 45% of rows (both pos & neg see mid-gray!)
      if (axis === "x" && bitIdx === 5 && y < Math.floor(h * 0.45)) {
        return [Math.min(255, Math.round(dr * 0.55 + 75)), Math.min(255, Math.round(dg * 0.55 + 75)), Math.min(255, Math.round(db * 0.55 + 75))];
      }
      // 3D disparity only on solid VR walls (NOT on open VR interior hole, NOT on outer shadow, NOT on flat card box!)
      const sx = inVrSolid(x, y) ? Math.min(w - 1, x + 16) : x;
      const bin = axis === "x"
        ? Math.min(count - 1, Math.floor(((sx + 0.5) / w) * count))
        : Math.min(count - 1, Math.floor(((y + 0.5) / h) * count));
      const gray = bin ^ (bin >> 1);
      const on = Boolean((gray >> shift) & 1) !== invert;

      // Simulate DLP yellow band + camera AE drop on bright left hotspot for x bit 1 invert=true (opposing B delta!)
      if (axis === "x" && bitIdx === 1 && x < 50 && y >= 100 && y <= 145) {
        if (!on) return [228, 199, 181];
        return [250, 226, 126];
      }
      if (!on) return [Math.round(dr * 0.55), Math.round(dg * 0.55), Math.round(db * 0.55)];
      // Low-albedo dark physical objects absorb projector light (hiLum ~ 55-105),
      // while bare table (INCLUDING deep shadowed VR hole & outer shadow!) reflects full projector white (~235)!
      if (inVrSolid(x, y)) return [52, 56, 54];
      if (inCardBox(x, y)) return [78, 92, 148];
      return [Math.min(255, Math.round(dr * 0.35 + 195)), Math.min(255, Math.round(dg * 0.35 + 200)), Math.min(255, Math.round(db * 0.35 + 210))];
    });
  };

  const xPairs = [];
  for (let bit = 1; bit < xBits; bit++) {
    xPairs.push([renderBitFrame("x", xBits, bit, false), renderBitFrame("x", xBits, bit, true)]);
  }
  const yPairs = [];
  for (let bit = 1; bit < yBits; bit++) {
    yPairs.push([renderBitFrame("y", yBits, bit, false), renderBitFrame("y", yBits, bit, true)]);
  }

  for (const sens of ["low", "balanced", "high"]) {
    const res = scan3dTerrainCutoutsFromFrames(empty, dark, {
      physicalSize: { width: 59.2, height: 31.9, unit: "in" },
      grayCodeData: { xBits, yBits, xPairs, yPairs },
      paddingMm: 0,
      sensitivity: sens,
    });
    assert.equal(res.meta.grayCodeUsed, true);
    assert.equal(res.regions.length, 2, `Expected exact 2 objects (VR ring + card box, zero torn-row/hotspot/shadow artifacts) on '${sens}', got ${res.regions.length}`);
    const vr = res.regions.find(r => r.boundsNorm[0] < 0.4);
    const card = res.regions.find(r => r.boundsNorm[0] > 0.5);
    assert.ok(vr && card, `Both VR ring and card box must be detected on '${sens}'`);
    assert.ok(vr.holes.length >= 1, `Deep-shadowed open table inside VR ring must remain OPEN as a hole on '${sens}'`);
    assert.equal(pointInPoly([95 / w, 115 / h], vr.holes[0]), true, `VR interior hole center must be open on '${sens}'`);
    assert.equal(pointInPoly([146 / w, 118 / h], vr.outer), false, `Sharp cast shadow right of VR ring must NOT be masked on '${sens}'`);
    assert.equal(card.holes.length, 0, `Flat low-albedo dark card box must stay 100% solid with 0 holes on '${sens}'`);
    assert.equal(pointInPoly([196 / w, 61 / h], card.outer), true, `Card box center must be solidly masked on '${sens}'`);
  }
});
