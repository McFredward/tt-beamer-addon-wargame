# Wargame / RPG Add-on for TableTop Beamer

Official add-on for **Tabletop RPGs, Battlemaps, and Miniature Wargames** in [TableTop Beamer](https://github.com/McFredward/TableTop-Beamer).

- **Version:** `1.0.8`
- **Format:** SDK Add-on
- **Includes:** Full-table calibration (rectangular, round, or oval tables), interactive Fog of War, WebGL2 FX brushes, physical-scale measurement &amp; template tools, 3D terrain cutouts, Battlemap Library with online discovery, Reusable Kits, and optional local GPU AI battlemap tools.

<table>
  <tr>
    <td align="center" width="50%">
      <img
        src="https://raw.githubusercontent.com/McFredward/TableTop-Beamer/master/readme-assets/rpg-fog-fx.gif"
        width="380"
        alt="Tabletop RPG battlemap projected onto a real table with physical miniatures, live Fog of War reveal, and painted Fire, Ice, Blood, and Arcane FX"
      />
      <br />
      <sub><strong>Fog of War &amp; FX Brush</strong><br />Live fog and effects around real miniatures</sub>
    </td>
    <td align="center" width="50%">
      <img
        src="https://raw.githubusercontent.com/McFredward/TableTop-Beamer/master/readme-assets/rpg-tools-scale.gif"
        width="380"
        alt="Calibrated physical-scale spell radius, cone template, black 3D terrain cutout, and live inch measurement projected onto a real table"
      />
      <br />
      <sub><strong>Physical-scale tools</strong><br />Real inch/cm templates, cutouts, and ruler</sub>
    </td>
  </tr>
</table>

---

## Installation

1. Open [TableTop Beamer](https://github.com/McFredward/TableTop-Beamer) and go to **Settings → Add-ons**.
2. Click **Install** on **Wargame / RPG** (or add `https://github.com/McFredward/tt-beamer-addon-wargame` manually under **Add Custom**).
3. Select **Wargame / RPG** under **Boards**, calibrate your table size once under **Projection → Calibrate**, and open the **Battlemap Library** to pick or discover a map.

TableTop Beamer tracks the `main` branch and notifies you automatically whenever `version` in `index.mjs` changes.

---

## Features

- **Fog of War &amp; FX Brush:** Classic or animated Arcane fog, plus live **Fire**, **Ice**, **Water**, **Blood**, **Poison**, **Smoke**, and **Arcane** WebGL2 brushes with Undo / Redo.
- **Physical-scale tools:** Calibrate your table size once for real-world **inches / cm** measurements, **Radius**, **Cone**, **Box**, **Freehand**, **Notes**, and **Pings**.
- **3D terrain cutouts &amp; Auto 3D Scan:** Mask out physical buildings and 3D terrain manually (rectangle, brush, eraser) or run a one-shot structured-light 3D scan against a saved empty-table snapshot that traces complex silhouettes while keeping open interior areas lit.

  <p align="center">
    <img
      src="https://raw.githubusercontent.com/McFredward/tt-beamer-addon-wargame/main/readme-assets/rpg-3d-terrain-scan.gif"
      width="560"
      alt="One-shot structured-light 3D terrain scan projecting Gray-Code stripes across physical 3D objects on a table and automatically creating editable black cutout masks"
    />
    <br />
    <sub><strong>Automatic 3D Terrain Scan</strong><br />One-shot structured-light scan masks out physical 3D objects automatically and creates editable cutouts</sub>
  </p>

- **Zoomable battlemaps:** Pan and zoom high-resolution battlemaps inside the calibrated table shape with live `/output/` toggle, full-map stage framing, and selectable map- or viewport-anchored overlays.
- **Live camera backdrop (optional):** Show the overhead camera feed behind the dashboard so you see physical miniatures while placing fog and effects, with adjustable live frame rate (`2 / 5 / 10 / 15 / 20 fps`).
- **Battlemap Library &amp; Online Discovery:** Static images, looping MP4/WEBM videos, `.zip` packs, `.dd2vtt` / `.uvtt` imports, map version management, built-in search for **Dyson Logos**, **Dice Grimorium**, **Lemmy Battlemaps**, and custom JSON / GitHub catalogs, plus direct browser shortcuts to `r/battlemaps` and `r/animatedbattlemaps` (drag &amp; drop or paste an image URL straight into the Library).
- **Optional local GPU AI (`Settings → AI`):** Opt-in and runs locally on your PC (10+ GB VRAM GPU recommended). Generate new top-down battlemaps, paint inpainting edits as new versions (`FLUX.2 Klein`, `Qwen-Image-Edit`), or animate static battlemaps into seamless loops (`Wan 2.2`, `LTX-Video`). Downloaded AI model weights are cleaned up automatically if you uninstall this add-on while preserving your battlemap library and alignment profiles.

<table>
  <tr>
    <td align="center" width="50%">
      <img
        src="https://raw.githubusercontent.com/McFredward/TableTop-Beamer/master/readme-assets/rpg-library-discovery.gif"
        width="380"
        alt="Looping animated battlemap projected on the table, Battlemap Library grid with hover video previews, and online battlemap discovery"
      />
      <br />
      <sub><strong>Battlemap Library &amp; Discovery</strong><br />Video maps, versions, and online catalogs</sub>
    </td>
    <td align="center" width="50%">
      <img
        src="https://raw.githubusercontent.com/McFredward/TableTop-Beamer/master/readme-assets/rpg-local-ai.gif"
        width="380"
        alt="Local GPU AI inpainting adding a graveyard to a forest battlemap with before/after switching, followed by generating a stone temple map and projecting it onto the table"
      />
      <br />
      <sub><strong>Optional Local GPU AI</strong><br />Inpainting and map generation on your PC</sub>
    </td>
  </tr>
</table>

---

## License & Third-Party Assets

The add-on source code and original assets are licensed under the
[GNU General Public License v3.0](LICENSE).

This add-on is an unofficial, non-commercial open-source project for TableTop
Beamer and is not affiliated with or endorsed by any tabletop game publisher or
battlemap provider. Any third-party battlemaps, map discovery sources, and
optional locally downloaded third-party AI models remain the property of their
respective rights holders under their own licenses and are explicitly excluded
from the GPL v3.0 license.
