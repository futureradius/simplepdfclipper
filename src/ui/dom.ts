// Small helpers shared by the UI modules.

/** The element with this id (the page is static: every id the UI uses exists). */
export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** A number the German way ("1.234,5"), with at most `digits` decimals. */
export const de = (v: number, digits = 1) => v.toLocaleString("de-DE", { maximumFractionDigits: digits });
