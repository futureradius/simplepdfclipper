// The ways to open a PDF: the "PDF öffnen" buttons (a hidden file input) and dropping a
// file anywhere onto the window.

export interface FileOpening {
  /** The hidden file input. */
  input: HTMLInputElement;
  /** Buttons that open the file dialog. */
  buttons: HTMLButtonElement[];
  open(file: File): void;
  /** False while a drop must be ignored (an export or a Plan is loading). */
  canDrop(): boolean;
  /** Something dropped that is not a PDF. */
  notPdf(): void;
}

export function setUpFileOpening(o: FileOpening): void {
  o.input.disabled = false;
  for (const b of o.buttons) {
    b.disabled = false;
    b.addEventListener("click", () => o.input.click());
  }
  o.input.addEventListener("change", () => {
    const file = o.input.files?.[0];
    if (file) o.open(file);
    o.input.value = ""; // allow re-opening the same file
  });

  // While a file is dragged over the window, the body gets the class "dragging".
  let depth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    depth++;
    document.body.classList.add("dragging");
  });
  window.addEventListener("dragleave", () => {
    if (--depth <= 0) document.body.classList.remove("dragging");
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    document.body.classList.remove("dragging");
    if (!o.canDrop()) return;
    const file = [...(e.dataTransfer?.files ?? [])].find((f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf");
    if (file) o.open(file);
    else o.notPdf();
  });
}
