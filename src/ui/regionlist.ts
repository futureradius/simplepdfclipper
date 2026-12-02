// The list "Bereich 1, 2, …" in step 2 (ADR 0016): click selects a Region, drag gives it
// another number, × removes it.

export interface RegionListActions {
  select(index: number): void;
  remove(index: number): void;
  /** Region `from` dragged to place `to` (the same place: dropped where it was, or cancelled). */
  reorder(from: number, to: number): void;
}

export class RegionList {
  /** True right after a drag in the list, so the click that ends it does not select. */
  private dragged = false;

  constructor(
    private readonly list: HTMLElement,
    private readonly actions: RegionListActions,
  ) {}

  /** Shows `count` Regions, `selected` highlighted. */
  show(count: number, selected: number | undefined): void {
    // Same number of Regions: only the selection changes. Rebuilding would swallow a click
    // whose mousedown made a field fire "change" (which shows the Regions again).
    if (this.list.children.length === count) {
      [...this.list.children].forEach((li, i) => li.classList.toggle("selected", i === selected));
    } else {
      this.list.replaceChildren(...Array.from({ length: count }, (_, i) => this.item(i, i === selected)));
    }
    this.list.hidden = count === 0;
  }

  private item(i: number, selected: boolean): HTMLLIElement {
    const li = document.createElement("li");
    li.classList.toggle("selected", selected);
    const pick = document.createElement("button");
    pick.className = "pick";
    pick.textContent = `Bereich ${i + 1}`;
    pick.title = "Klicken: wählen · Ziehen: Reihenfolge ändern";
    pick.addEventListener("click", () => {
      if (!this.dragged) this.actions.select(i);
    });
    pick.addEventListener("pointerdown", (e) => this.drag(e, i, li));
    const remove = document.createElement("button");
    remove.className = "remove";
    remove.textContent = "×";
    remove.title = `Bereich ${i + 1} entfernen`;
    remove.setAttribute("aria-label", `Bereich ${i + 1} entfernen`);
    remove.addEventListener("click", () => this.actions.remove(i));
    li.append(pick, remove);
    return li;
  }

  /**
   * Drags "Bereich n" with the left button to give it another number: the item moves
   * among the others as the pointer passes their middles, and on release the Regions are
   * renumbered. Plan and Layout stay. A click still selects.
   */
  private drag(e: PointerEvent, from: number, li: HTMLLIElement): void {
    if (e.button !== 0) return;
    const list = this.list;
    const start = { x: e.clientX, y: e.clientY };
    let dragging = false;
    const move = (ev: PointerEvent) => {
      if (!dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return;
      if (!dragging) {
        dragging = true;
        li.classList.add("dragging");
        list.classList.add("reordering");
      }
      // Before the first item the pointer is above (an earlier row) or left of the middle of (same row).
      const others = [...list.children].filter((c) => c !== li) as HTMLElement[];
      const next = others.find((c) => {
        const b = c.getBoundingClientRect();
        return ev.clientY < b.top || (ev.clientY <= b.bottom && ev.clientX < b.left + b.width / 2);
      });
      if (next) {
        if (li.nextElementSibling !== next) list.insertBefore(li, next);
      } else if (list.lastElementChild !== li) list.append(li);
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (!dragging) return;
      this.dragged = true;
      setTimeout(() => (this.dragged = false), 0);
      const to = [...list.children].indexOf(li);
      list.replaceChildren(); // the items were moved: build them anew
      this.actions.reorder(from, ev.type === "pointercancel" ? from : to);
    };
    // On the window: the item is moved in the DOM while dragged, which would end a pointer capture.
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }
}
