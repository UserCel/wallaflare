import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseHTML } from "linkedom";

describe("deleteAnnotationWithUndo", () => {
  let win: any;

  beforeEach(() => {
    vi.useFakeTimers();
    const { document, window } = parseHTML(
      `<!DOCTYPE html><html><body>
        <div class="toast" id="toast">
          <span id="toastMsg"></span>
          <button type="button" class="toast-action" id="toastActionBtn" style="display:none;"></button>
          <button type="button" class="toast-close" id="toastCloseBtn" style="display:none;">&times;</button>
        </div>
      </body></html>`
    );
    win = window;
    (global as any).window = win;
    (global as any).document = document;
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      configurable: true,
    });
    win.allEntries = [
      {
        id: 101,
        annotations: [
          { id: 1, quote: "Plain highlight", text: "", color: "yellow" },
          { id: 2, quote: "Annotated highlight", text: "Important note", color: "blue" },
        ],
      },
    ];
    win.activeArticleId = 101;
    win.applyAnnotationsToReader = vi.fn();
    win.syncLocalEntriesCache = vi.fn();
    win.filterArticles = vi.fn();
    win.enqueueMutation = vi.fn();
    win.authFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    win.showConfirmDialog = vi.fn().mockResolvedValue(true);
  });

  afterEach(async () => {
    const mod = await import("../client/modals/highlights");
    mod.flushPendingAnnotationDeletion();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("deletes a highlight without a note immediately and shows an Undo toast", async () => {
    const { deleteAnnotationWithUndo } = await import("../client/modals/highlights");
    const afterRemove = vi.fn();
    const afterRestore = vi.fn();

    const deleted = await deleteAnnotationWithUndo(101, 1, { afterRemove, afterRestore });
    expect(deleted).toBe(true);
    expect(win.showConfirmDialog).not.toHaveBeenCalled();
    expect(win.allEntries[0].annotations.map((a: any) => a.id)).toEqual([2]);
    expect(afterRemove).toHaveBeenCalledTimes(1);
    expect(win.authFetch).not.toHaveBeenCalled();

    const toastMsg = win.document.getElementById("toastMsg")!;
    const actionBtn = win.document.getElementById("toastActionBtn") as HTMLButtonElement;
    expect(toastMsg.textContent).toBe("Highlight deleted");
    expect(actionBtn.style.display).toBe("inline-flex");
    expect(actionBtn.textContent).toBe("Undo");

    // Click Undo before timeout
    actionBtn.click();
    expect(win.allEntries[0].annotations.map((a: any) => a.id)).toEqual([1, 2]);
    expect(afterRestore).toHaveBeenCalledTimes(1);
    expect(toastMsg.textContent).toBe("Highlight restored");

    // Advancing past timeout must not delete the restored annotation
    vi.advanceTimersByTime(6000);
    expect(win.authFetch).not.toHaveBeenCalled();
  });

  it("prompts confirmation before deleting an annotation with a note, and respects Cancel", async () => {
    const { deleteAnnotationWithUndo } = await import("../client/modals/highlights");
    win.showConfirmDialog = vi.fn().mockResolvedValue(false);

    const deleted = await deleteAnnotationWithUndo(101, 2);
    expect(deleted).toBe(false);
    expect(win.showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(win.allEntries[0].annotations.map((a: any) => a.id)).toEqual([1, 2]);
    expect(win.authFetch).not.toHaveBeenCalled();
  });

  it("shows Undo toast after confirming deletion of an annotation with a note, and commits DELETE after timeout", async () => {
    const { deleteAnnotationWithUndo } = await import("../client/modals/highlights");
    win.showConfirmDialog = vi.fn().mockResolvedValue(true);

    const deleted = await deleteAnnotationWithUndo(101, 2);
    expect(deleted).toBe(true);
    expect(win.showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(win.allEntries[0].annotations.map((a: any) => a.id)).toEqual([1]);

    const toastMsg = win.document.getElementById("toastMsg")!;
    const actionBtn = win.document.getElementById("toastActionBtn") as HTMLButtonElement;
    expect(toastMsg.textContent).toBe("Note deleted");
    expect(actionBtn.textContent).toBe("Undo");

    // Wait for undo window to expire
    vi.advanceTimersByTime(5000);
    expect(win.authFetch).toHaveBeenCalledWith("/api/annotations/2.json", { method: "DELETE" });
  });

  it("commits pending deletion synchronously to outbox when offline", async () => {
    const { deleteAnnotationWithUndo, flushPendingAnnotationDeletion } = await import("../client/modals/highlights");
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: false },
      configurable: true,
    });

    await deleteAnnotationWithUndo(101, 1);
    expect(win.enqueueMutation).not.toHaveBeenCalled();

    flushPendingAnnotationDeletion();
    expect(win.enqueueMutation).toHaveBeenCalledWith("delete_annotation", { id: 1 });
    expect(win.authFetch).not.toHaveBeenCalled();
  });
});
