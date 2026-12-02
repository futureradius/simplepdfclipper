// The export buttons (ADR 0009, 0013): SVG and PDF, of the whole Clip or as Tiles. Every
// export first asks where to save (the dialog needs the click, which a long export
// outlasts), then runs in the engine behind the busy window and reports its result
// (size, time, warnings) under the buttons. Nothing runs twice at once.

import { normaliseLayout, type Region } from "../clip/regions";
import { tiles, type TileGrid } from "../clip/tilegrid";
import type { Engine } from "../engine/client";
import type { SvgExportRequest } from "../engine/protocol";
import type { BusyWindow } from "./busy";
import { de } from "./dom";
import { exportBase, sourceLabel, type PageSize } from "./pagepicker";
import { chooseFolder, chooseSaveTarget, download, writeToFolder, type DirectoryHandle } from "./save";
import { zip, type ZipEntry } from "./zip";

const MB = 1_000_000;
/** Typical whiteboard tools: above this, boards get sluggish (ADR 0009). */
const WHITEBOARD_RECOMMENDED = 2 * MB;
/** Typical whiteboard tools reject files above this. */
const WHITEBOARD_LIMIT = 45 * MB;

/** A content stream the path cut could not read (ADR 0005, #35). */
const UNCUT_HINT =
  "Hinweis: Ein Teil des Plans ließ sich nicht vollständig lesen. Linien, die dort über den Rand des Ausschnitts reichen, " +
  "wurden nicht an der Kante abgeschnitten (sie sind nur verdeckt).";

/**
 * Tiles per engine call of the SVG Tiled Export. They share one pass over the page, and
 * a pass costs about the same however many Tiles it serves (Test Plan: ~2.5 s for a
 * 2 m Clip, ~4.5 s for the whole 14 m Plan, plus ~0.03 s per Tile). 294 A4 Tiles of the
 * whole Plan: 18.8 s in one call, 20.6 s in calls of 100 (progress and "Abbrechen" about
 * every 7 s), 34.5 s in calls of 50.
 */
const SVG_TILE_BATCH = 100;

/** What an export takes from the app when its button is clicked. */
export interface ExportJob {
  plan: { name: string; fileName: string; page: number; pages: PageSize[] };
  regions: Region[];
  svg: Pick<SvgExportRequest, "mergeMode" | "textAsPaths">;
  /** While tiling (ADR 0013): the Tile grid, and whether the Tiles go into one file. */
  tiling?: { grid: TileGrid; oneFile: boolean };
}

export interface ExportElements {
  svg: HTMLButtonElement;
  pdf: HTMLButtonElement;
  /** Where the results and warnings are listed. */
  status: HTMLElement;
  /** A preview of the last exported SVG. */
  result: HTMLImageElement;
}

export class Exports {
  /** True while an export runs. */
  busy = false;

  /**
   * `job` gives what to export, or undefined if there is nothing (no Plan, or tiling
   * without a valid grid). `busyChanged` is called when `busy` changes.
   */
  constructor(
    private readonly el: ExportElements,
    private readonly engine: Engine,
    private readonly busyWindow: BusyWindow,
    job: () => ExportJob | undefined,
    private readonly busyChanged: () => void,
  ) {
    el.svg.addEventListener("click", () => {
      const j = job();
      if (j) return j.tiling ? this.svgTiles(j, j.tiling) : this.svg(j);
    });
    el.pdf.addEventListener("click", () => {
      const j = job();
      if (j) return j.tiling ? this.pdfTiles(j, j.tiling) : this.pdf(j);
    });
  }

  /** Removes the results of earlier exports (another Document was opened). */
  clear(): void {
    this.el.status.replaceChildren();
    this.el.result.hidden = true;
  }

  /** The whole Clip as one SVG, for the whiteboard tool. */
  private async svg(job: ExportJob): Promise<void> {
    const { plan } = job;
    const save = await chooseSaveTarget(`${exportBase(plan.name, plan.page, plan.pages.length)}.svg`, "SVG-Grafik", "image/svg+xml", ".svg");
    if (!save) return; // cancelled
    await this.run({ text: "SVG wird berechnet…", button: this.el.svg, failed: "SVG-Export fehlgeschlagen" }, async () => {
      const r = await this.engine.exportSvg({ clip: normaliseLayout(job.regions), page: plan.page, ...job.svg, reuseShapes: false });
      const blob = new Blob([r.svg as BlobPart], { type: "image/svg+xml" });
      void this.busyWindow.end();

      this.note(
        `SVG: ${de(blob.size / MB, 2)} MB · ${r.elements.toLocaleString("de-DE")} Elemente ` +
          `(aus ${r.sourceItems.toLocaleString("de-DE")} PDF-Objekten) · ${de(r.seconds)} s`,
      );
      this.sizeWarning(blob.size);
      this.unsupportedNote(r.unsupported);

      URL.revokeObjectURL(this.el.result.src);
      this.el.result.src = URL.createObjectURL(blob);
      this.el.result.hidden = false;

      await save(blob);
    });
  }

  /** The whole Clip as one PDF, for documentation (ADR 0005). */
  private async pdf(job: ExportJob): Promise<void> {
    const { plan } = job;
    const save = await chooseSaveTarget(`${exportBase(plan.name, plan.page, plan.pages.length)}.pdf`, "PDF-Dokument", "application/pdf", ".pdf");
    if (!save) return; // cancelled
    await this.run({ text: "PDF wird erstellt…", button: this.el.pdf, failed: "PDF-Export fehlgeschlagen" }, async () => {
      const r = await this.engine.exportPdf({ clip: normaliseLayout(job.regions), page: plan.page, sourceName: sourceLabel(plan.fileName, plan.page, plan.pages.length) });
      const blob = new Blob([r.pdf as BlobPart], { type: "application/pdf" });
      void this.busyWindow.end();
      this.note(`PDF: ${de(blob.size / MB, 2)} MB · ${de(r.seconds)} s`);
      if (r.uncut > 0) this.note(UNCUT_HINT, "warn");
      if (!r.normalised)
        this.note(
          "Der Ausschnitt ist länger als 5,08 m. Das PDF behält deshalb den Maßstabsfaktor (UserUnit) des Plans; " +
            "manche Programme zeigen es dadurch verkleinert an.",
          "warn",
        );
      this.el.result.hidden = true;
      await save(blob);
    });
  }

  /** PDF Tiled Export (ADR 0013): one engine call per Tile, each on its own Sheet. */
  private async pdfTiles(job: ExportJob, { grid, oneFile }: NonNullable<ExportJob["tiling"]>): Promise<void> {
    const { plan } = job;
    const list = tiles(grid);
    const base = exportBase(plan.name, plan.page, plan.pages.length);
    const target = await chooseTileTarget(oneFile ? [`${base}_Kacheln.pdf`, "PDF-Dokument", "application/pdf", ".pdf"] : undefined);
    if (!target) return; // cancelled
    const files = new TileFiles(target.folder);

    // The engine stops between Tiles, so here (and for SVG Tiles) the window offers "Abbrechen".
    const failed = "Kachel-Export fehlgeschlagen";
    const onError = () => this.engine.tilesAbort().catch(() => undefined);
    await this.run({ text: "Ausschnitt wird vorbereitet…", button: this.el.pdf, failed, cancellable: true, onError }, async (cancelled) => {
      this.el.result.hidden = true;
      const t0 = performance.now();
      let done = 0;
      let uncut = 0;
      await this.engine.tilesBegin({
        clip: normaliseLayout(job.regions),
        page: plan.page,
        sourceName: sourceLabel(plan.fileName, plan.page, plan.pages.length),
        date: new Date(),
        multipage: oneFile,
        rows: grid.rows.length,
        columns: grid.columns.length,
        marginMm: grid.marginMm,
      });
      for (const t of list) {
        if (cancelled()) break;
        this.busyWindow.text(`Kachel ${done + 1} von ${list.length} (${t.name})…`);
        this.busyWindow.progress(done, list.length);
        const r = await this.engine.tile(t);
        uncut += r.uncut ?? 0;
        if (r.pdf) await files.add(`${base}_Kachel_${t.name}.pdf`, r.pdf, "application/pdf");
        done++;
      }
      if (cancelled()) {
        await this.engine.tilesAbort();
        void this.busyWindow.end();
        this.cancelledNote(files, `${done} von ${list.length}`);
        return;
      }
      this.saving(done, list.length);
      const fin = await this.engine.tilesFinish();
      const n = list.length.toLocaleString("de-DE");
      const secs = seconds(t0);
      if (target.write && fin.pdf) {
        const blob = new Blob([fin.pdf as BlobPart], { type: "application/pdf" });
        await target.write(blob);
        this.note(`Mehrseitige PDF mit ${n} Seiten: ${de(blob.size / MB, 2)} MB · ${secs}`);
      } else if (files.folder) {
        this.note(`${n} Kacheln im Ordner „${files.folder.name}“ gespeichert: ${de(files.bytes / MB, 2)} MB · ${secs}`);
      } else {
        download(zip(files.zipped), `${base}_Kacheln.zip`);
        this.note(`${n} Kacheln als ZIP-Datei gespeichert (kein Ordner-Dialog verfügbar): ${de(files.bytes / MB, 2)} MB · ${secs}`);
      }
      void this.busyWindow.end();
      this.note(
        grid.marginMm >= 2 ? "Zum Zusammensetzen den Rand an den Schnittmarken abschneiden." : "Die Blätter ohne Rand Kante an Kante zusammensetzen.",
        "muted",
      );
      if (uncut > 0) this.note(UNCUT_HINT, "warn");
    });
  }

  /** SVG Tiled Export (ADR 0013, #46): one bare SVG per Tile for the whiteboard, empty Tiles skipped. */
  private async svgTiles(job: ExportJob, { grid, oneFile }: NonNullable<ExportJob["tiling"]>): Promise<void> {
    const { plan } = job;
    const list = tiles(grid);
    const base = exportBase(plan.name, plan.page, plan.pages.length);
    const target = await chooseTileTarget(oneFile ? [`${base}_Kacheln.zip`, "ZIP-Archiv", "application/zip", ".zip"] : undefined);
    if (!target) return; // cancelled
    const files = new TileFiles(target.folder);

    const failed = "Kachel-Export fehlgeschlagen";
    await this.run({ text: "SVG-Kacheln werden berechnet…", button: this.el.svg, failed, cancellable: true }, async (cancelled) => {
      this.el.result.hidden = true;
      const t0 = performance.now();
      const unsupported: Record<string, number> = {};
      let largest: { name: string; size: number; elements: number } | undefined;
      let done = 0;
      const clip = normaliseLayout(job.regions);
      for (let i = 0; i < list.length && !cancelled(); i += SVG_TILE_BATCH) {
        const batch = list.slice(i, i + SVG_TILE_BATCH);
        this.busyWindow.text(
          batch.length === list.length
            ? `${list.length.toLocaleString("de-DE")} Kacheln werden berechnet…`
            : `Kacheln ${done + 1}–${done + batch.length} von ${list.length}…`,
        );
        this.busyWindow.progress(done, list.length);
        const r = await this.engine.exportSvgTiles({
          clip,
          page: plan.page,
          ...job.svg,
          reuseShapes: false,
          tiles: batch.map((t) => ({ x: t.x, y: t.y, width: t.width, height: t.height })),
        });
        for (const [k, t] of batch.entries()) {
          const svg = r.tiles[k];
          if (!svg) continue; // empty Tile: skipped, the names keep the grid
          if (!largest || svg.svg.length > largest.size) largest = { name: t.name, size: svg.svg.length, elements: svg.elements };
          for (const [what, n] of Object.entries(svg.unsupported)) unsupported[what] = (unsupported[what] ?? 0) + n;
          await files.add(`${base}_Kachel_${t.name}.svg`, svg.svg, "image/svg+xml");
        }
        done += batch.length;
      }
      const saved = files.count;
      if (cancelled()) {
        void this.busyWindow.end();
        this.cancelledNote(files, String(saved));
        return;
      }
      if (saved === 0) {
        void this.busyWindow.end();
        this.note("Alle Kacheln sind leer. Es wurde nichts gespeichert.", "warn");
        return;
      }
      this.saving(done, list.length);
      const n = saved.toLocaleString("de-DE");
      const empty = list.length - saved;
      const skipped = empty > 0 ? `, ${empty.toLocaleString("de-DE")} leere übersprungen` : "";
      const size = `${de(files.bytes / MB, 2)} MB · ${seconds(t0)}`;
      if (target.write) {
        await target.write(zip(files.zipped));
        this.note(`${n} SVG-Kacheln als ZIP-Datei gespeichert${skipped}: ${size}`);
      } else if (files.folder) {
        this.note(`${n} SVG-Kacheln im Ordner „${files.folder.name}“ gespeichert${skipped}: ${size}`);
      } else {
        download(zip(files.zipped), `${base}_Kacheln.zip`);
        this.note(`${n} SVG-Kacheln als ZIP-Datei gespeichert (kein Ordner-Dialog verfügbar)${skipped}: ${size}`);
      }
      void this.busyWindow.end();
      if (largest && saved > 1)
        this.note(`Größte Kachel ${largest.name}: ${de(largest.size / MB, 2)} MB · ${largest.elements.toLocaleString("de-DE")} Elemente`, "muted");
      if (largest) this.sizeWarning(largest.size, { name: largest.name, only: saved === 1 });
      this.unsupportedNote(unsupported);
    });
  }

  /**
   * The frame every export runs in, once its save target is chosen: buttons locked, old
   * results cleared, the busy window up (with "Abbrechen" if `cancellable`), and any
   * error shown as "<failed>: <error>" after `onError` has tidied up.
   */
  private async run(
    o: { text: string; button: HTMLButtonElement; failed: string; cancellable?: boolean; onError?: () => Promise<unknown> },
    work: (cancelled: () => boolean) => Promise<void>,
  ): Promise<void> {
    this.setBusy(true);
    this.el.status.replaceChildren();
    let cancelled = false;
    await this.busyWindow.start(o.text, o.cancellable ? { button: o.button, cancel: () => (cancelled = true) } : { button: o.button });
    try {
      await work(() => cancelled);
    } catch (e) {
      await o.onError?.();
      void this.busyWindow.end();
      this.el.status.textContent = `${o.failed}: ${String(e)}`;
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(on: boolean): void {
    this.busy = on;
    this.busyChanged();
  }

  /** The Tiles are computed: the window shows the last step, which cannot be cancelled. */
  private saving(done: number, total: number): void {
    this.busyWindow.cancellable(false);
    this.busyWindow.progress(done, total);
    this.busyWindow.text("Wird gespeichert…");
  }

  private note(text: string, cls = ""): void {
    const p = document.createElement("p");
    p.textContent = text;
    if (cls) p.className = cls;
    this.el.status.append(p);
  }

  /** A cancelled Tiled Export: what is already in the folder (`written`: how many of them). */
  private cancelledNote(files: TileFiles, written: string): void {
    this.note(
      files.folder && files.count > 0
        ? `Abgebrochen. ${written} Kacheln wurden in den Ordner „${files.folder.name}“ geschrieben.`
        : "Abgebrochen. Es wurde nichts gespeichert.",
      "warn",
    );
  }

  /**
   * The whiteboard's limits (ADR 0009), for the SVG or, in a Tiled Export, its largest
   * Tile (`tile`: its name, and whether it is the only one). Warns, never refuses.
   */
  private sizeWarning(size: number, tile?: { name: string; only: boolean }): void {
    const subject = tile ? `${tile.only ? "Die Kachel" : "Die größte Kachel"} ${tile.name} ist` : "Achtung:";
    if (size > WHITEBOARD_LIMIT) {
      this.note(
        `${subject} größer als 45 MB. Gängige Whiteboard-Programme nehmen Dateien dieser Größe nicht an. ` +
          (tile ? "Bitte kleinere Kacheln wählen." : "Bitte den Ausschnitt verkleinern oder in Kacheln aufteilen."),
        "severe",
      );
    } else if (size > WHITEBOARD_RECOMMENDED) {
      this.note(`${tile ? subject : "Hinweis:"} größer als 2 MB. In Whiteboard-Programmen kann das Board dadurch träge werden.`, "warn");
    }
  }

  private unsupportedNote(unsupported: Record<string, number>): void {
    const list = Object.entries(unsupported);
    if (list.length > 0) this.note("Nicht vollständig übernommen: " + list.map(([k, n]) => `${k} (${n}×)`).join(", "), "warn");
  }
}

/** Where the Tiles go: one file (`write`), a folder, or neither: a ZIP download. */
interface TileTarget {
  write?: (blob: Blob) => Promise<void>;
  folder?: DirectoryHandle;
}

/**
 * Asks where the Tiles go: with `oneFile` (the arguments for chooseSaveTarget) into one
 * file, else into a folder; without a folder picker they become a ZIP download.
 * undefined: cancelled.
 */
async function chooseTileTarget(oneFile: Parameters<typeof chooseSaveTarget> | undefined): Promise<TileTarget | undefined> {
  if (oneFile) {
    const write = await chooseSaveTarget(...oneFile);
    return write ? { write } : undefined;
  }
  const folder = await chooseFolder();
  if (folder === null) return undefined;
  return folder ? { folder } : {};
}

/** The Tile files written so far: straight into the folder, or kept for a ZIP. */
class TileFiles {
  readonly zipped: ZipEntry[] = [];
  bytes = 0;
  count = 0;

  constructor(readonly folder: DirectoryHandle | undefined) {}

  async add(name: string, data: Uint8Array, type: string): Promise<void> {
    this.bytes += data.length;
    this.count++;
    if (this.folder) await writeToFolder(this.folder, name, new Blob([data as BlobPart], { type }));
    else this.zipped.push({ name, data });
  }
}

const seconds = (t0: number) => `${de((performance.now() - t0) / 1000)} s`;
