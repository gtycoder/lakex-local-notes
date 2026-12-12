// Desktop Vitest setup: jsdom lacks Path2D, but @univerjs/sheets-filter-ui
// constructs Path2D at module scope when imported.
if (typeof (globalThis as { Path2D?: unknown }).Path2D === "undefined") {
  class Path2DStub {
    constructor(_path?: unknown) {
      /* no-op */
    }
  }
  (globalThis as { Path2D?: unknown }).Path2D = Path2DStub;
}
