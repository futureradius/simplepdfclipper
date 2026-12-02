// Keyboard shortcuts of the workspace (listed in "Über"). They work while no dialog is
// open and no field has the focus.

/** What a key does. Returning false: the key is not used now (its default stays). */
type Action = () => void | false;

export interface KeyActions {
  /** False while there is nothing to work on (no Plan yet). */
  enabled(): boolean;
  /** Space held down (true) or let go: Space + left drag pans (touchpads, ADR 0012). */
  space(down: boolean): void;
  /** Moves the selected Region by (dx, dy) mm. */
  move(dx: number, dy: number): void;
  remove: Action;
  planMode: Action;
  arrangeMode: Action;
  zoomIn: Action;
  zoomOut: Action;
  fitPlan: Action;
  fitWidth: Action;
  zoom100: Action;
  fitClip: Action;
}

const inField = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest("input, textarea, select");

export function setUpKeyboard(a: KeyActions): void {
  window.addEventListener("keydown", (e) => {
    if (!a.enabled() || document.querySelector("dialog[open]") || e.ctrlKey || e.metaKey) return;
    if (inField(e.target)) return; // typing in a field
    // Arrows move by 0.1 mm, with Shift by 1 mm.
    const step = e.shiftKey ? 1 : 0.1;
    const keys: Record<string, Action> = {
      " ": () => a.space(true),
      Delete: a.remove,
      b: a.planMode,
      a: a.arrangeMode,
      "+": a.zoomIn,
      "=": a.zoomIn,
      "-": a.zoomOut,
      "1": a.fitPlan,
      "2": a.fitWidth,
      "3": a.zoom100,
      f: a.fitClip,
      ArrowLeft: () => a.move(-step, 0),
      ArrowRight: () => a.move(step, 0),
      ArrowUp: () => a.move(0, -step),
      ArrowDown: () => a.move(0, step),
    };
    const action = keys[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (action && action() !== false) e.preventDefault();
  });

  window.addEventListener("keyup", (e) => {
    if (e.key !== " ") return;
    a.space(false);
    // A focused button would otherwise be pressed by the Space used for panning.
    if (!inField(e.target)) e.preventDefault();
  });
  window.addEventListener("blur", () => a.space(false));
}
