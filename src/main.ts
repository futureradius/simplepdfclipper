// The app: its state (the Plan, the Clip's Regions, step 2's mode) and the wiring that
// keeps the parts of the screen (src/ui/) and the engine (src/engine/) in step with it.

import { startEngine } from "./engine/client";
import type { PlanInfo } from "./engine/protocol";
import type { ClipMm } from "./clip/regions";
import { rowName, type TileGrid } from "./clip/tilegrid";
import { TilesPanel } from "./ui/tilespanel";
import { loadClipPresets, loadExportSettings, loadStoredRegions, storeClipPresets, storeRegions } from "./ui/storage";
import {
  CLIP_PRESET_NAMES,
  clipPresetsFromJson,
  clipPresetsToJson,
  fitClip,
  sameClip,
  stretchNote,
  type ClipPreset,
  type PlanSize,
  type SavedClip,
  type Stretch,
} from "./ui/clippresets";
import { PresetMenu } from "./ui/presetmenu";
import { PresetsPanel } from "./ui/presetspanel";
import { dragClip, onPlan, type Handle, type Point } from "./ui/clipdrag";
import {
  clipBounds,
  clipSize,
  layoutOffset,
  moveInLayout,
  normaliseLayout,
  placeNew,
  reorderRegion,
  removeRegion,
  setRect,
  single,
  suggestLayout,
  type Region,
} from "./clip/regions";
import { Minimap } from "./ui/minimap";
import { BUSY_TIMING, BusyWindow } from "./ui/busy";
import { PagePicker, type PageSize } from "./ui/pagepicker";
import { setUpPanelResize, setUpStepFolding } from "./ui/sidebar";
import { snapClip, type SnapIndex } from "./ui/snap";
import { Viewer, type GuideLine, type ViewMode, type ViewRect } from "./ui/viewer";
import { $, de } from "./ui/dom";
import { RegionList } from "./ui/regionlist";
import { setUpKeyboard } from "./ui/keyboard";
import { setUpFileOpening } from "./ui/openfile";
import { Exports } from "./ui/exports";

const PT_TO_MM = 25.4 / 72;
const fmt = (v: number) => v.toFixed(1);

$("version").textContent = `Version ${__APP_VERSION__} vom ${__BUILD_DATE__.split("-").reverse().join(".")}`;

// ---- About -----------------------------------------------------------------
const about = $<HTMLDialogElement>("about");
$("about-open").addEventListener("click", () => {
  about.showModal();
  about.querySelector(".body")!.scrollTop = 0;
});
$("about-close").addEventListener("click", () => about.close());
// "Wie geht's?" under the empty Region list opens About at that chapter (#50).
$("howto-link").addEventListener("click", (e) => {
  e.preventDefault();
  about.showModal();
  const howto = $("about-howto");
  howto.scrollIntoView({ block: "start" });
  howto.focus({ preventScroll: true });
});

// ---- Sidebar: width and folded steps (#50) -----------------------------------
setUpPanelResize($("workspace"), $("panel-resize"));
setUpStepFolding($("panel"));

// ---- Busy window (ADR 0012) --------------------------------------------------
// Tests set `__busyDelayMs` to see the window even for fast jobs.
const busyDelay = (window as unknown as { __busyDelayMs?: number }).__busyDelayMs;
const busyWindow = new BusyWindow(
  {
    dialog: $<HTMLDialogElement>("busy"),
    text: $("busy-text"),
    time: $("busy-time"),
    bar: $<HTMLProgressElement>("busy-bar"),
    cancel: $<HTMLButtonElement>("busy-cancel"),
  },
  busyDelay === undefined ? BUSY_TIMING : { ...BUSY_TIMING, delayMs: busyDelay },
);

// ---- Engine ----------------------------------------------------------------
await busyWindow.start("PDF-Engine wird geladen…");
const engine = await startEngine().catch(async (e: unknown) => {
  await busyWindow.end();
  $("start-error").textContent = `Die PDF-Engine konnte nicht geladen werden: ${String(e)}`;
  throw e;
});
void busyWindow.end();
busyWindow.immediate = engine.mode === "main-thread";
document.body.dataset.engine = engine.mode;

// ---- State ---------------------------------------------------------------
/** The Plan: one page of the opened Document (ADR 0014). */
let plan:
  | {
      name: string;
      fileName: string;
      /** Every page of the Document. */
      pages: PageSize[];
      /** The chosen page, 0-based. */
      page: number;
      widthMm: number;
      heightMm: number;
    }
  | undefined;
/** The Clip: its Regions with their Layout (ADR 0016), and the Region being edited. */
let regions: Region[] = [];
let selected: number | undefined;
/** While a drag draws a new Region: its index, once it exists. */
let drawing: number | undefined;
/** Step 2's mode (ADR 0016): "Bereiche wählen" (the Plan) or "Anordnen" (the Clip as exported). */
let mode: ViewMode = "plan";
let snapIndex: SnapIndex | undefined;
const snapToggle = $<HTMLInputElement>("snap");

// ---- Minimap (ADR 0012) ----------------------------------------------------
const minimap = new Minimap(
  {
    root: $("minimap"),
    canvas: $<HTMLCanvasElement>("overview-canvas"),
    regions: $("region-boxes"),
    viewBox: $("view-box"),
    tileGrid: document.getElementById("tile-grid") as unknown as SVGSVGElement,
    collapse: $<HTMLButtonElement>("minimap-collapse"),
    expand: $<HTMLButtonElement>("minimap-expand"),
  },
  $("viewer"),
  (p) => viewer.centerOn(p),
);

/** x, y, width, height of the selected Region. */
const fields = {
  x: $<HTMLInputElement>("clip-x"),
  y: $<HTMLInputElement>("clip-y"),
  width: $<HTMLInputElement>("clip-w"),
  height: $<HTMLInputElement>("clip-h"),
};

/** A Region's rectangle kept on the Plan, at least 1 mm in each direction. */
function clampRect(c: ClipMm): ClipMm {
  if (!plan) return c;
  const x = Math.min(Math.max(0, c.x), plan.widthMm - 1);
  const y = Math.min(Math.max(0, c.y), plan.heightMm - 1);
  return {
    x,
    y,
    width: Math.min(Math.max(1, c.width), plan.widthMm - x),
    height: Math.min(Math.max(1, c.height), plan.heightMm - y),
  };
}

const rectOf = (r: Region): ClipMm => ({ x: r.x, y: r.y, width: r.width, height: r.height });
const planSize = (): PlanSize | undefined => plan && { widthMm: plan.widthMm, heightMm: plan.heightMm };

/** The Regions as a set, for telling an edit from a mere selection or renumbering. */
const geometry = (rs: readonly Region[]) => rs.map((r) => JSON.stringify([r.x, r.y, r.width, r.height, r.at.x, r.at.y])).sort().join();

// ---- Stretch note (ADR 0007) -------------------------------------------------------
/** Shows how a restored or loaded Clip was stretched to this Plan, or hides the note. */
function showStretch(s: Stretch | undefined): void {
  $("stretch-note").hidden = !s;
  $("stretch-text").textContent = s ? stretchNote(s) : "";
}
$("stretch-close").addEventListener("click", () => showStretch(undefined));

/** Regions restored or loaded onto this Plan: selected first Region, stretch note if stretched. */
function loadRegions(next: { regions: Region[]; stretch?: Stretch }): void {
  drawing = undefined;
  setRegions(next.regions, 0);
  showStretch(next.stretch);
}

// ---- Clip presets (ADR 0015) ------------------------------------------------------
const clipPresets = new PresetMenu<ClipPreset, SavedClip>({
  prefix: "clip-",
  rules: CLIP_PRESET_NAMES,
  plural: "Ausschnitt-Vorlagen",
  fileName: "simplepdfclipper-Ausschnitt-Vorlagen.json",
  overwriteLabel: (name) => `„${name}“ mit dem aktuellen Ausschnitt überschreiben`,
  changedTitle: "Bereiche geändert. Vorlage erneut wählen, um sie wiederherzustellen.",
  sameTitle: "Der aktuelle Ausschnitt entspricht schon dieser Vorlage.",
  current() {
    const size = planSize();
    return size && regions.length > 0
      ? { value: { plan: size, regions: normaliseLayout(regions) } }
      : { problem: "Es gibt keinen Bereich zum Speichern. Ziehe auf dem Plan einen Bereich auf." };
  },
  valueOf: (p) => p.clip,
  make: (name, clip) => ({ name, clip }),
  apply(clip) {
    const size = planSize();
    if (clip && size) loadRegions(fitClip(clip, size));
  },
  same: (current, saved) => !!saved && sameClip(current, saved),
  load: loadClipPresets,
  store: storeClipPresets,
  toJson: clipPresetsToJson,
  fromJson: clipPresetsFromJson,
});

/**
 * Shows the Regions everywhere (view, minimap, list, fields, Tile grid) and remembers
 * them (ADR 0007). With `from: "fields"` the fields keep what is being typed.
 */
function setRegions(next: Region[], sel: number | undefined, from: "fields" | "other" = "other", guides: GuideLine[] = []): void {
  // An edited Region ends the stretch note (ADR 0007).
  if (geometry(next) !== geometry(regions)) showStretch(undefined);
  regions = next;
  selected = sel !== undefined && sel < next.length ? sel : undefined;
  // "Anordnen" needs at least two Regions (ADR 0016).
  if (mode === "arrange" && regions.length < 2) return setMode("plan");
  const cur = selected === undefined ? undefined : regions[selected];
  // On the Plan: the Region's rectangle; in "Anordnen": its place in the Clip (size read-only).
  const shown = cur && (mode === "plan" ? rectOf(cur) : { x: cur.at.x - clipBounds(regions).x0, y: cur.at.y - clipBounds(regions).y0, width: cur.width, height: cur.height });
  for (const [k, input] of Object.entries(fields) as [keyof ClipMm, HTMLInputElement][]) {
    input.disabled = !shown;
    input.readOnly = mode === "arrange" && (k === "width" || k === "height");
    if (!shown) input.value = "";
    else if (from !== "fields") input.value = fmt(shown[k]);
  }
  viewer.setRegions(regions, selected, guides);
  minimap.setRegions(regions, selected);
  const size = planSize();
  if (size) storeRegions(regions, size);
  clipPresets.render();
  tilesPanel.update({ x: 0, y: 0, ...clipSize(regions) });
  showRegionList();
  showTileGrid();
  updateButtons();
}

const regionList = new RegionList($("regions"), {
  select: (i) => setRegions(regions, i),
  remove: (i) => removeAt(i),
  reorder: (from, to) => (to === from ? setRegions(regions, selected) : setRegions(reorderRegion(regions, from, to), to)),
});

/** The list "Bereich 1, 2, …" and the Clip's size. */
function showRegionList(): void {
  regionList.show(regions.length, selected);
  $("no-region").hidden = regions.length > 0;
  const size = clipSize(regions);
  $("clip-size").textContent =
    regions.length === 0 ? "" : `Ausschnitt: ${de(size.width)} × ${de(size.height)} mm${regions.length > 1 ? ` aus ${regions.length} Bereichen` : ""}`;
  $("relayout").hidden = regions.length < 2;
  $("modes").hidden = regions.length < 2;
}

/** Switches step 2 between "Bereiche wählen" and "Anordnen" (ADR 0016). */
function setMode(next: ViewMode): void {
  if (next === "arrange" && regions.length < 2) next = "plan";
  if (next !== mode) {
    mode = next;
    drawing = undefined;
    viewer.setMode(mode);
    minimap.setMode(mode === "arrange");
  }
  const arranging = mode === "arrange";
  $("mode-plan").setAttribute("aria-pressed", String(!arranging));
  $("mode-arrange").setAttribute("aria-pressed", String(arranging));
  document.body.dataset.mode = mode;
  // "Ausschnitt" (F) already shows the whole Clip there; key 1 still does too (#50).
  $("zoom-plan").hidden = arranging;
  $("zoom-width").textContent = arranging ? "Ausschnittbreite" : "Planbreite";
  setRegions(regions, selected);
}

$("mode-plan").addEventListener("click", () => setMode("plan"));
$("mode-arrange").addEventListener("click", () => setMode("arrange"));

/**
 * Shifts the Layout so the Clip starts at (0, 0) again after a Region went past its
 * start or left it; the view follows, so nothing jumps on screen.
 */
function normaliseNow(): void {
  const off = layoutOffset(regions);
  if (Math.abs(off.x) < 1e-9 && Math.abs(off.y) < 1e-9) return;
  setRegions(normaliseLayout(regions), selected);
  if (mode === "arrange") viewer.shiftView(-off.x, -off.y);
}

/** "Anordnen": moves the selected Region in the Clip to `want` (see moveInLayout). */
function arrangeTo(index: number, want: { x: number; y: number }, opts: { snapMm?: number; jump?: boolean }, from: "fields" | "other" = "other"): GuideLine[] {
  const r = moveInLayout(regions, index, want, opts);
  setRegions(r.regions, index, from, r.guides);
  return r.guides;
}

/** Removes a Region; the others are renumbered without gaps (ADR 0016). */
function removeAt(i: number): void {
  const sel = selected === undefined || selected === i ? undefined : selected > i ? selected - 1 : selected;
  setRegions(removeRegion(regions, i), sel);
}

$("relayout").addEventListener("click", () => setRegions(suggestLayout(regions), selected));

for (const input of Object.values(fields)) {
  input.addEventListener("input", () => {
    if (selected === undefined || input.readOnly) return;
    const v = { x: Number(fields.x.value), y: Number(fields.y.value), width: Number(fields.width.value), height: Number(fields.height.value) };
    if (!Object.values(v).every(Number.isFinite)) return;
    if (mode === "plan") setRegions(setRect(regions, selected, clampRect(v)), selected, "fields");
    else {
      // The Layout is normalised only when the field is left, so a typed value means the same throughout.
      arrangeTo(selected, { x: v.x, y: v.y }, { jump: true }, "fields");
    }
  });
  input.addEventListener("change", () => {
    normaliseNow();
    setRegions(regions, selected); // normalise display on blur
  });
}

/**
 * A drag in the precision view, with snapping: Region `index` by `handle`, or a new
 * Region drawn on empty Plan (`index` undefined). A new Region is placed in the Layout
 * where it lies on the Plan next to its closest Region (ADR 0016), as it grows.
 */
function applyDrag(
  index: number | undefined,
  handle: Handle,
  start: ClipMm | undefined,
  from: Point,
  to: Point,
  altKey: boolean,
  visible: ViewRect,
  tolMm: number,
): GuideLine[] {
  if (!plan) return [];
  const size = { width: plan.widthMm, height: plan.heightMm };
  let c = dragClip(start ?? { x: from.x, y: from.y, width: 0, height: 0 }, handle, from, to, size);
  let guides: GuideLine[] = [];
  if (snapIndex && snapToggle.checked && !altKey) {
    const r = snapClip(c, handle, snapIndex, tolMm, visible, { from, to });
    // A snap line outside the Plan (content can overhang the page) must not push an edge off it.
    if (onPlan(r.clip, size)) {
      c = r.clip;
      guides = r.guides;
    }
  }
  const rect = clampRect(c);
  if (index !== undefined) {
    setRegions(setRect(regions, index, rect), index, "other", guides);
  } else if (drawing === undefined) {
    drawing = regions.length;
    setRegions(normaliseLayout([...regions, placeNew(regions, rect)]), drawing, "other", guides);
  } else {
    const others = regions.filter((_, i) => i !== drawing);
    setRegions(normaliseLayout(regions.map((r, i) => (i === drawing ? placeNew(others, rect) : r))), drawing, "other", guides);
  }
  return guides;
}

// ---- Export settings, Presets (ADR 0015), Tile grid preview (ADR 0013) ------------
const exportSettings = loadExportSettings();
const tilesPanel = new TilesPanel(exportSettings.tiles, () => {
  presets.changed();
  showTileGrid();
  updateButtons();
});
const presets = new PresetsPanel(tilesPanel, exportSettings.svg);

/** The current Tile grid, if Tiled Export is on and the settings are valid. */
function currentGrid(): TileGrid | undefined {
  const g = tilesPanel.grid;
  return g && !("error" in g) ? g : undefined;
}

function showTileGrid(): void {
  const g = currentGrid();
  // On the Plan only for a one-Region Clip; a stitched Clip's grid is drawn in "Anordnen" (ADR 0016).
  const b = clipBounds(regions);
  const clip = mode === "arrange" ? { x: b.x0, y: b.y0 } : regions.length === 1 ? regions[0]! : undefined;
  if (!g || !plan || !clip) {
    viewer.setTiles(undefined);
    minimap.setTiles(undefined);
    return;
  }
  const xs = [clip.x, ...g.columns.map((c) => clip.x + c.start + c.length)];
  const ys = [clip.y, ...g.rows.map((r) => clip.y + r.start + r.length)];
  viewer.setTiles({ xs, ys, name: (r, c) => rowName(r) + String(c + 1) });
  minimap.setTiles({ xs, ys });
}

// ---- Precision view ------------------------------------------------------
const viewer = new Viewer($<HTMLCanvasElement>("viewer-canvas"), {
  async render(rect, pxPerMm) {
    const r = await engine.renderRegion({
      xMm: rect.x0,
      yMm: rect.y0,
      widthMm: rect.x1 - rect.x0,
      heightMm: rect.y1 - rect.y0,
      pxPerMm,
    });
    return createImageBitmap(new ImageData(r.pixels as Uint8ClampedArray<ArrayBuffer>, r.width, r.height));
  },
  dragRegion: applyDrag,
  arrangeRegion(index, startAt, from, to, altKey, tolMm) {
    const snap = snapToggle.checked && !altKey ? tolMm : undefined;
    return arrangeTo(index, { x: startAt.x + to.x - from.x, y: startAt.y + to.y - from.y }, { snapMm: snap });
  },
  dragEnd() {
    drawing = undefined;
    normaliseNow();
  },
  select(index) {
    drawing = undefined;
    setRegions(regions, index);
  },
  viewChanged(visible, zoomPercent) {
    $("zoom-label").textContent = `${zoomPercent < 10 ? de(zoomPercent, 1) : Math.round(zoomPercent)} %`;
    if (!plan) return;
    minimap.setView(visible);
  },
});
const showPlanWidth = () => viewer.fitWidth(viewer.visible().y0);
$("zoom-plan").addEventListener("click", () => viewer.fitPlan());
$("zoom-in").addEventListener("click", () => viewer.zoomBy(1.5));
$("zoom-out").addEventListener("click", () => viewer.zoomBy(1 / 1.5));
$("zoom-100").addEventListener("click", () => viewer.zoomTo100());
$("zoom-clip").addEventListener("click", () => viewer.fitClip());
$("zoom-width").addEventListener("click", showPlanWidth);

// ---- Keyboard ----------------------------------------------------------------
/** Moves the selected Region by (dx, dy) mm: on the Plan, or in the Clip in "Anordnen". */
function nudge(dx: number, dy: number): void {
  if (selected === undefined) return;
  const r = regions[selected]!;
  if (mode === "plan") setRegions(setRect(regions, selected, clampRect({ ...rectOf(r), x: r.x + dx, y: r.y + dy })), selected);
  else {
    arrangeTo(selected, { x: r.at.x + dx, y: r.at.y + dy }, {});
    normaliseNow();
  }
}

setUpKeyboard({
  enabled: () => !!plan,
  space: (down) => viewer.setSpace(down),
  move: nudge,
  remove() {
    // In "Anordnen" Regions are only moved (ADR 0016).
    if (selected !== undefined && mode === "plan") removeAt(selected);
  },
  planMode: () => setMode("plan"),
  arrangeMode: () => (regions.length < 2 ? false : setMode("arrange")),
  zoomIn: () => viewer.zoomBy(1.5),
  zoomOut: () => viewer.zoomBy(1 / 1.5),
  fitPlan: () => viewer.fitPlan(),
  fitWidth: showPlanWidth,
  zoom100: () => viewer.zoomTo100(),
  fitClip: () => viewer.fitClip(),
});

// ---- Open a Plan -----------------------------------------------------------
function showDetails(info: PlanInfo): void {
  const rows: [string, string][] = [["Seiten", String(info.pageCount)]];
  for (const [name, b] of Object.entries(info.boxes)) rows.push([name, `${fmt(b.widthPt * PT_TO_MM)} × ${fmt(b.heightPt * PT_TO_MM)} mm`]);
  rows.push(["UserUnit", String(info.userUnit)], ["Drehung", `${info.rotate}°`]);
  $<HTMLTableElement>("plan-details").replaceChildren(
    ...rows.map(([k, v]) => {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      const td = document.createElement("td");
      th.textContent = k;
      td.textContent = v;
      tr.append(th, td);
      return tr;
    }),
  );
}

// ---- Page picker and page switching (ADR 0014) ---------------------------------
const picker = new PagePicker(
  { dialog: $<HTMLDialogElement>("pages"), info: $("pages-info"), grid: $("pages-grid"), cancel: $<HTMLButtonElement>("pages-cancel") },
  (page, maxWidthPx, maxHeightPx) => engine.renderThumbnail({ page, maxWidthPx, maxHeightPx }),
);
/** Bumped for every page shown, so the results of an older one are dropped. */
let loadGeneration = 0;
let loading = false;

function updatePager(): void {
  const multi = !!plan && plan.pages.length > 1;
  $("pager").hidden = !multi;
  if (!plan || !multi) return;
  $("page-no").textContent = String(plan.page + 1);
  $("page-count").textContent = String(plan.pages.length);
  const off = loading || exporter.busy;
  $<HTMLButtonElement>("page-prev").disabled = off || plan.page === 0;
  $<HTMLButtonElement>("page-next").disabled = off || plan.page === plan.pages.length - 1;
  $<HTMLButtonElement>("page-pick").disabled = off;
}

/** Makes a page of the (candidate or current) Document the Plan. */
async function showPage(doc: { name: string; fileName: string; pages: PageSize[] }, index: number, t0 = performance.now()): Promise<void> {
  const gen = ++loadGeneration;
  loading = true;
  updateButtons();
  await busyWindow.start(doc.pages.length > 1 ? `Seite ${index + 1} wird geöffnet…` : "Plan wird geöffnet…");
  snapIndex = undefined;
  delete document.body.dataset.snapReady;
  const snapStatus = $("snap-status");
  try {
    const info = await engine.openPage(index);
    const preview = await engine.renderPreview();
    const bitmap = await createImageBitmap(new ImageData(preview.pixels as Uint8ClampedArray<ArrayBuffer>, preview.widthPx, preview.heightPx));
    if (gen !== loadGeneration) return;
    const sameFile = plan?.fileName === doc.fileName && plan.pages === doc.pages;
    plan = { ...doc, page: index, widthMm: info.widthPt * PT_TO_MM, heightMm: info.heightPt * PT_TO_MM };
    showDetails(info);

    $("start").hidden = true;
    $("workspace").hidden = false;
    $("plan-name").textContent = doc.fileName;
    if (!sameFile) exporter.clear();
    viewer.setPlan(plan.widthMm, plan.heightMm, bitmap);
    minimap.setPlan(plan.widthMm, plan.heightMm, bitmap);
    if (mode !== "plan") {
      mode = "plan";
      viewer.setMode("plan");
    }

    // Restore the last Regions, stretched to this page if it has another size (ADR 0007),
    // else one sensible Region. Regions stored before their Plan size was (#38) are kept
    // only if they fit.
    const stored = loadStoredRegions();
    const { widthMm, heightMm } = plan;
    const fits = (rs: Region[]) => rs.every((r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= widthMm + 0.05 && r.y + r.height <= heightMm + 0.05);
    const restored =
      !stored || stored.regions.length === 0
        ? undefined
        : stored.plan
          ? fitClip({ plan: stored.plan, regions: stored.regions }, { widthMm, heightMm })
          : fits(stored.regions)
            ? { regions: stored.regions.map((r) => ({ ...clampRect(r), at: r.at })) }
            : undefined;
    loadRegions(restored ?? { regions: single({ x: 0, y: 0, width: widthMm, height: Math.min(600, heightMm) }) });
    setMode("plan");
    // Start with the whole Plan in view (ADR 0012): an overview first, not "in the thick of it".
    viewer.fitPlan();

    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    $("plan-info").textContent = `${de(plan.widthMm)} × ${de(plan.heightMm)} mm · geladen in ${secs.replace(".", ",")} s`;
    document.body.dataset.page = String(index + 1);
    loading = false;
    updateButtons();
    void busyWindow.end();

    // The Plan is usable meanwhile; only snapping waits, so a small inline spinner.
    snapStatus.textContent = "Einrasten wird vorbereitet…";
    snapStatus.classList.add("loading");
    const targets = await engine.snapTargets();
    if (gen !== loadGeneration) return;
    snapIndex = targets;
    // Once ready nothing is shown: how many lines were found is no use to the user (#50 feedback).
    snapStatus.classList.remove("loading");
    snapStatus.textContent = "";
    document.body.dataset.snapReady = "1";
  } catch (e) {
    if (gen !== loadGeneration) return;
    void busyWindow.end();
    snapStatus.classList.remove("loading");
    const msg = `${doc.pages.length > 1 ? `Seite ${index + 1}` : "Der Plan"} konnte nicht geöffnet werden: ${String(e)}`;
    if (plan) $("plan-info").textContent = msg;
    else $("start-error").textContent = msg;
  } finally {
    if (gen === loadGeneration) {
      loading = false;
      updateButtons();
    }
  }
}

/** Opens a file: straight away if it has one page, else after the page picker. */
async function openFile(file: File): Promise<void> {
  if (picker.isOpen || loading || busyWindow.active) return;
  const t0 = performance.now();
  await busyWindow.start("Plan wird geöffnet…");
  $("start-error").textContent = "";
  let pages: PageSize[];
  try {
    pages = (await engine.openDocument(await file.arrayBuffer())).pages;
    if (pages.length === 0) throw new Error("keine Seiten");
  } catch (e) {
    await busyWindow.end();
    const msg = `Der Plan konnte nicht geöffnet werden: ${String(e)}`;
    if (plan) $("plan-info").textContent = msg;
    else $("start-error").textContent = msg;
    return;
  }
  const doc = { name: file.name.replace(/\.pdf$/i, ""), fileName: file.name, pages };
  // One page: the same window carries on with opening it.
  if (pages.length === 1) return showPage(doc, 0, t0);

  await busyWindow.end();
  const index = await picker.pick(pages, file.name);
  if (index === undefined) {
    // Cancelled: keep the current Plan, or stay on the start screen.
    await engine.discardDocument();
    return;
  }
  return showPage(doc, index);
}

async function pickPage(): Promise<void> {
  if (!plan || picker.isOpen || loading || exporter.busy) return;
  const index = await picker.pick(plan.pages, plan.fileName, plan.page);
  if (index !== undefined && plan && index !== plan.page) await showPage(plan, index);
}

$("page-pick").addEventListener("click", () => void pickPage());
$("page-prev").addEventListener("click", () => plan && plan.page > 0 && void showPage(plan, plan.page - 1));
$("page-next").addEventListener("click", () => plan && plan.page < plan.pages.length - 1 && void showPage(plan, plan.page + 1));

setUpFileOpening({
  input: $<HTMLInputElement>("file"),
  buttons: [$<HTMLButtonElement>("choose"), $<HTMLButtonElement>("open-other")],
  open: (file) => void openFile(file),
  canDrop: () => !busyWindow.active, // blocked while busy
  notPdf() {
    if (!plan) $("start-error").textContent = "Bitte eine PDF-Datei ablegen.";
  },
});

// ---- Export (ADR 0009, 0013) ------------------------------------------------------
const exportButton = $<HTMLButtonElement>("export-svg");
const pdfButton = $<HTMLButtonElement>("export-pdf");
const exporter = new Exports(
  { svg: exportButton, pdf: pdfButton, status: $("export-status"), result: $<HTMLImageElement>("result-img") },
  engine,
  busyWindow,
  () => {
    const tiling = tilesPanel.settings.enabled;
    const grid = currentGrid();
    if (!plan || (tiling && !grid)) return undefined;
    const { mergeMode, textAsPaths } = presets.current().svg;
    return {
      plan,
      regions,
      svg: { mergeMode, textAsPaths },
      tiling: grid && tiling ? { grid, oneFile: tilesPanel.settings.output === "multipage" } : undefined,
    };
  },
  () => updateButtons(),
);

/** Both formats export Tiles while tiling (ADR 0013); nothing runs twice at once. */
function updateButtons(): void {
  const tiling = tilesPanel.settings.enabled;
  // The last Region can be removed: then there is nothing to export (ADR 0016).
  const none = regions.length === 0;
  const noGrid = tiling && !currentGrid();
  exportButton.disabled = exporter.busy || loading || noGrid || none;
  pdfButton.disabled = exporter.busy || loading || noGrid || none;
  $("export-hint").hidden = !none;
  const why = none ? "Ziehe auf dem Plan einen Bereich auf." : "";
  pdfButton.title = why;
  $("svg-wrap").title = why;
  exportButton.title = why;
  exportButton.textContent = tiling ? "SVG-Kacheln exportieren" : "SVG exportieren";
  pdfButton.textContent = tiling ? "PDF-Kacheln exportieren" : "PDF exportieren";
  updatePager();
}
updateButtons();
