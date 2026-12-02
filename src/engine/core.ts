// Engine core: everything that touches MuPDF. Runs inside the worker, or on the
// main thread as a fallback when workers are unavailable from file:// (ADR 0010).
//
// A file is opened in two steps (ADR 0014): openDocument() loads it as a *candidate*
// (thumbnails of its pages can be drawn), openPage() makes one of its pages the Plan.
// Until then the previous Plan stays fully usable, so the page picker can be cancelled.

import type * as MuPDF from "mupdf";
import type {
  DocumentInfo,
  PdfExportRequest,
  PdfExportResult,
  PlanInfo,
  PageBoxName,
  Preview,
  RegionRequest,
  RegionResult,
  SvgExportRequest,
  SvgTilesRequest,
  SvgTilesResult,
  SvgExportResult,
  ThumbnailRequest,
  TileResult,
  TilesBeginRequest,
} from "./protocol";
import { TiledPdfExport } from "../export/pdf/tiled";
import type { Tile } from "../clip/tilegrid";
import { exportClipPdf as runPdfExport } from "../export/pdf/stitch";
import type { SnapIndex } from "../ui/snap";
import { extractSnapTargets } from "./snaptargets";
import type { Matrix } from "../export/geometry";
import { exportSvg as runSvgExport, exportSvgTiles as runSvgTiles } from "../export/svg/export";

interface OpenDocument {
  doc: MuPDF.Document;
  /** The file as opened; the PDF export works on a fresh copy of it. */
  bytes: Uint8Array;
}

let mupdf: typeof MuPDF | undefined;
/** The Document the Plan comes from. */
let current: OpenDocument | undefined;
/** A Document just opened, whose page has not been chosen yet. */
let candidate: OpenDocument | undefined;
/** The chosen page (0-based). */
let pageIndex = 0;
/** The page pre-processed once: much faster to draw repeatedly than the PDF content. */
let list: MuPDF.DisplayList | undefined;
/** Page bounds origin (pt); the Plan's top-left corner. */
let origin: [number, number] = [0, 0];

const PT_TO_MM = 25.4 / 72;

const BOXES: PageBoxName[] = ["MediaBox", "CropBox", "BleedBox", "TrimBox", "ArtBox"];
const PREVIEW_WIDTH_PX = 800;

export async function init(wasmBinary: ArrayBuffer): Promise<void> {
  (globalThis as Record<string, unknown>)["$libmupdf_wasm_Module"] = { wasmBinary };
  mupdf = await import("mupdf");
}

function lib(): typeof MuPDF {
  if (!mupdf) throw new Error("engine not initialised");
  return mupdf;
}

function plan(): OpenDocument {
  if (!current) throw new Error("no Plan open");
  return current;
}

/** Opens a file as the candidate Document; the current Plan is untouched. */
export function openDocument(bytes: ArrayBuffer): DocumentInfo {
  discardDocument();
  const copy = new Uint8Array(bytes.slice(0));
  const doc = lib().Document.openDocument(new Uint8Array(bytes), "application/pdf");
  candidate = { doc, bytes: copy };
  const pages: DocumentInfo["pages"] = [];
  for (let i = 0, n = doc.countPages(); i < n; i++) {
    const page = doc.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    pages.push({ widthPt: x1 - x0, heightPt: y1 - y0 });
    page.destroy();
  }
  return { pages };
}

/** Drops the candidate Document (page picker cancelled). */
export function discardDocument(): void {
  candidate?.doc.destroy();
  candidate = undefined;
}

/** Makes a page the Plan: of the candidate Document if there is one, else of the current one. */
export function openPage(index: number): PlanInfo {
  const from = candidate ?? plan();
  const pageCount = from.doc.countPages();
  if (!(index >= 0 && index < pageCount)) throw new Error(`no page ${index + 1}`);
  const page = from.doc.loadPage(index);
  try {
    const [x0, y0, x1, y1] = page.getBounds();

    // Diagnostics: which page boxes the file declares, and any scale factor.
    const boxes: PlanInfo["boxes"] = {};
    let userUnit = 1;
    let rotate = 0;
    const pdfPage = from.doc.asPDF() ? (page as MuPDF.PDFPage) : undefined;
    if (pdfPage) {
      const obj = pdfPage.getObject();
      for (const name of BOXES) {
        if (obj.getInheritable(name).isNull()) continue;
        const [bx0, by0, bx1, by1] = pdfPage.getBounds(name);
        boxes[name] = { widthPt: bx1 - bx0, heightPt: by1 - by0 };
      }
      const uu = obj.get("UserUnit");
      if (uu.isNumber()) userUnit = uu.asNumber();
      const rot = obj.getInheritable("Rotate");
      if (rot.isNumber()) rotate = rot.asNumber();
    }
    const newList = page.toDisplayList(false);

    // Only now, with the page ready, replace the previous Plan.
    list?.destroy();
    list = newList;
    if (candidate) {
      if (current !== candidate) current?.doc.destroy();
      current = candidate;
      candidate = undefined;
    }
    pageIndex = index;
    origin = [x0, y0];
    return { pageCount, pageIndex: index, widthPt: x1 - x0, heightPt: y1 - y0, boxes, userUnit, rotate };
  } finally {
    page.destroy();
  }
}

/** Kept for tests and scripts: open a file and use its first page. */
export function openPlan(bytes: ArrayBuffer): PlanInfo {
  openDocument(bytes);
  return openPage(0);
}

/** A page of the candidate (or current) Document as a small picture, for the page picker. */
export function renderThumbnail(t: ThumbnailRequest): Preview {
  const m = lib();
  const page = (candidate ?? plan()).doc.loadPage(t.page);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const s = Math.min(t.maxWidthPx / (x1 - x0), t.maxHeightPx / (y1 - y0));
    const widthPx = Math.max(1, Math.round((x1 - x0) * s));
    const heightPx = Math.max(1, Math.round((y1 - y0) * s));
    const pix = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, widthPx, heightPx], true);
    pix.clear(255);
    const dev = new m.DrawDevice([s, 0, 0, s, -x0 * s, -y0 * s], pix);
    try {
      page.run(dev, m.Matrix.identity);
      dev.close();
    } finally {
      dev.destroy();
    }
    const pixels = pix.getPixels().slice();
    pix.destroy();
    return { pixels, widthPx, heightPx };
  } finally {
    page.destroy();
  }
}

function displayList(): MuPDF.DisplayList {
  if (!list) throw new Error("no Plan open");
  return list;
}

/** Draws part of the Plan (mm, from its top-left corner) at a given resolution, as RGBA pixels. */
export function renderRegion(r: RegionRequest): RegionResult {
  const m = lib();
  const width = Math.max(1, Math.round(r.widthMm * r.pxPerMm));
  const height = Math.max(1, Math.round(r.heightMm * r.pxPerMm));
  const s = r.pxPerMm * PT_TO_MM;
  const pix = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, width, height], true);
  pix.clear(255);
  const dev = new m.DrawDevice([s, 0, 0, s, -origin[0] * s - r.xMm * r.pxPerMm, -origin[1] * s - r.yMm * r.pxPerMm], pix);
  try {
    displayList().run(dev, m.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  const pixels = pix.getPixels().slice();
  pix.destroy();
  return { ...r, pixels, width, height };
}

/** Small overview image of the whole Plan, fit to a fixed width. */
export function renderPreview(): Preview {
  const [x0, , x1] = displayList().getBounds();
  const pxPerMm = PREVIEW_WIDTH_PX / ((x1 - x0) * PT_TO_MM);
  const [, y0, , y1] = displayList().getBounds();
  const r = renderRegion({ xMm: 0, yMm: 0, widthMm: (x1 - x0) * PT_TO_MM, heightMm: (y1 - y0) * PT_TO_MM, pxPerMm });
  return { pixels: r.pixels, widthPx: r.width, heightPx: r.height };
}

/** Lines and text edges the Clip can snap to (ADR 0003). */
export function snapTargets(): SnapIndex {
  const pageToMm: Matrix = [PT_TO_MM, 0, 0, PT_TO_MM, -origin[0] * PT_TO_MM, -origin[1] * PT_TO_MM];
  return extractSnapTargets(lib(), displayList(), pageToMm);
}

/** The export must come from the page shown, not one picked while the request was queued. */
function checkPage(page: number): void {
  if (page !== pageIndex) throw new Error(`page ${page + 1} is not the open Plan`);
}

export function exportSvg(options: SvgExportRequest): SvgExportResult {
  checkPage(options.page);
  const t0 = performance.now();
  const page = plan().doc.loadPage(options.page);
  try {
    const r = runSvgExport(lib(), page, options);
    return {
      svg: new TextEncoder().encode(r.svg),
      elements: r.elements,
      sourceItems: r.sourceItems,
      unsupported: r.unsupported,
      seconds: (performance.now() - t0) / 1000,
    };
  } finally {
    page.destroy();
  }
}

/** One batch of an SVG Tiled Export: one pass over the page for all its Tiles. */
export function exportSvgTiles(options: SvgTilesRequest): SvgTilesResult {
  checkPage(options.page);
  const t0 = performance.now();
  const page = plan().doc.loadPage(options.page);
  try {
    const enc = new TextEncoder();
    const tiles = runSvgTiles(lib(), page, options, options.tiles).map((r) =>
      r ? { svg: enc.encode(r.svg), elements: r.elements, unsupported: r.unsupported } : null,
    );
    return { tiles, seconds: (performance.now() - t0) / 1000 };
  } finally {
    page.destroy();
  }
}

export function exportPdf(options: PdfExportRequest): PdfExportResult {
  checkPage(options.page);
  const t0 = performance.now();
  const r = runPdfExport(lib(), plan().bytes, { clip: options.clip, page: options.page, sourceName: options.sourceName, date: new Date() });
  return { pdf: r.pdf, normalised: r.normalised, uncut: r.uncut, seconds: (performance.now() - t0) / 1000 };
}

// ---- Tiled Export (ADR 0013) -------------------------------------------------

let tiled: TiledPdfExport | undefined;

/** Exports the Clip once; the Tiles are then cut out of it one by one. */
export function tilesBegin(job: TilesBeginRequest): void {
  checkPage(job.page);
  tilesAbort();
  tiled = new TiledPdfExport(lib(), plan().bytes, job);
}

export function tile(t: Tile): TileResult {
  if (!tiled) throw new Error("no Tiled Export running");
  const pdf = tiled.tile(t);
  const uncut = tiled.takeUncut();
  return pdf ? { pdf, uncut } : { uncut };
}

/** Ends the Tiled Export; returns the multipage file in multipage mode. */
export function tilesFinish(): TileResult {
  if (!tiled) throw new Error("no Tiled Export running");
  try {
    const pdf = tiled.finish();
    return pdf ? { pdf } : {};
  } finally {
    tilesAbort();
  }
}

export function tilesAbort(): void {
  tiled?.destroy();
  tiled = undefined;
}
