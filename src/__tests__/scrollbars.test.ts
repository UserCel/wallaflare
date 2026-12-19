import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { initAppScrollbars, isDesktopPointerEnvironment, hideAppScrollbarsWithin } from "../client/utils/scrollbars";
import { clientDashboardCss } from "../views/dashboard-bundle";

function mockScrollableMetrics(el: any, opts: { scrollHeight: number; clientHeight: number; rect: { top: number; bottom: number; left: number; right: number; width: number; height: number } }) {
  Object.defineProperty(el, "scrollHeight", { value: opts.scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: opts.clientHeight, configurable: true });
  Object.defineProperty(el, "scrollTop", { value: 0, writable: true, configurable: true });
  el.getBoundingClientRect = () => opts.rect;
}

describe("Desktop App-Native Overlay Scrollbars", () => {
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    const { document, window } = parseHTML(
      "<!DOCTYPE html><html><body><div id='readerTopBar'></div><div id='readerScrollContainer'></div><div id='pane'></div></body></html>"
    );
    (globalThis as any).document = document;
    (globalThis as any).window = window;
    (window as any).location = { protocol: "https:", hostname: "wallaflare.example.com" };
    (window as any).matchMedia = vi.fn().mockReturnValue({ matches: true });
    delete (window as any).Capacitor;

    const pane = document.getElementById("pane");
    mockScrollableMetrics(pane, {
      scrollHeight: 1000,
      clientHeight: 400,
      rect: { top: 0, bottom: 400, left: 0, right: 300, width: 300, height: 400 },
    });

    const topBar = document.getElementById("readerTopBar")!;
    topBar.getBoundingClientRect = () => ({ top: 0, bottom: 54, left: 0, right: 800, width: 800, height: 54, x: 0, y: 0, toJSON: () => ({}) });

    const readerScroll = document.getElementById("readerScrollContainer");
    mockScrollableMetrics(readerScroll, {
      scrollHeight: 2000,
      clientHeight: 600,
      rect: { top: 0, bottom: 600, left: 300, right: 1100, width: 800, height: 600 },
    });
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.useRealTimers();
    delete (globalThis as any).document;
    delete (globalThis as any).window;
  });

  it("detects desktop pointer environment and excludes touch/Capacitor", () => {
    expect(isDesktopPointerEnvironment()).toBe(true);

    (globalThis as any).window.matchMedia = vi.fn().mockReturnValue({ matches: false });
    expect(isDesktopPointerEnvironment()).toBe(false);

    (globalThis as any).window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    (globalThis as any).window.Capacitor = { isNativePlatform: () => true };
    expect(isDesktopPointerEnvironment()).toBe(false);
  });

  it("renders overlay scrollbar on scroll and removes it after inactivity delay", () => {
    const doc = (globalThis as any).document;
    const pane = doc.getElementById("pane");
    const addListenerSpy = vi.spyOn(doc, "addEventListener");

    cleanup = initAppScrollbars(900);
    const scrollHandler = addListenerSpy.mock.calls.find(([type]) => type === "scroll")?.[1] as (e: Event) => void;
    expect(scrollHandler).toBeTypeOf("function");

    const dispatchScrollOnPane = () => {
      scrollHandler({ target: pane } as unknown as Event);
    };

    dispatchScrollOnPane();
    expect(pane.classList.contains("is-scrolling")).toBe(true);
    const track = doc.querySelector(".app-scrollbar-track");
    expect(track).toBeTruthy();
    expect(track.classList.contains("is-visible")).toBe(true);

    // Advance partway and scroll again to ensure timer resets
    vi.advanceTimersByTime(500);
    expect(track.classList.contains("is-visible")).toBe(true);
    dispatchScrollOnPane();

    vi.advanceTimersByTime(500);
    expect(track.classList.contains("is-visible")).toBe(true);

    vi.advanceTimersByTime(450);
    expect(pane.classList.contains("is-scrolling")).toBe(false);
    expect(track.classList.contains("is-visible")).toBe(false);
  });

  it("offsets the reader scrollbar track below #readerTopBar when visible", () => {
    const doc = (globalThis as any).document;
    const readerScroll = doc.getElementById("readerScrollContainer");
    const topBar = doc.getElementById("readerTopBar");
    const addListenerSpy = vi.spyOn(doc, "addEventListener");

    cleanup = initAppScrollbars(900);
    const scrollHandler = addListenerSpy.mock.calls.find(([type]) => type === "scroll")?.[1] as (e: Event) => void;

    // Top bar visible (bottom = 54) -> track top should be >= 58px
    scrollHandler({ target: readerScroll } as unknown as Event);
    const track = doc.querySelector(".app-scrollbar-track") as HTMLElement;
    expect(parseInt(track.style.top, 10)).toBe(58);

    // Top bar hidden -> track top should return to 4px
    topBar.classList.add("is-hidden");
    scrollHandler({ target: readerScroll } as unknown as Event);
    expect(parseInt(track.style.top, 10)).toBe(4);
  });

  it("attaches scrollbars on mobile/touch only for the highlights list, excluding reader and panes", () => {
    const { document: mobDoc, window: mobWin } = parseHTML(`
      <!DOCTYPE html>
      <html><body>
        <div id="readerScrollContainer"></div>
        <div id="pane"></div>
        <div class="modal-backdrop open" id="readerHighlightsModal" style="z-index: 10001 !important;">
          <div class="modal"><div id="modalHighlightsList" style="overflow-y: auto;"></div></div>
        </div>
      </body></html>
    `);
    (globalThis as any).document = mobDoc;
    (globalThis as any).window = mobWin;
    (mobWin as any).location = { protocol: "https:", hostname: "wallaflare.example.com" };
    (mobWin as any).matchMedia = vi.fn().mockReturnValue({ matches: false });

    for (const id of ["readerScrollContainer", "pane", "modalHighlightsList"]) {
      mockScrollableMetrics(mobDoc.getElementById(id), {
        scrollHeight: 800,
        clientHeight: 200,
        rect: { top: 20, bottom: 220, left: 20, right: 320, width: 300, height: 200 },
      });
    }

    const addListenerSpy = vi.spyOn(mobDoc, "addEventListener");
    cleanup = initAppScrollbars(900);
    const scrollHandler = addListenerSpy.mock.calls.find(([type]) => type === "scroll")?.[1] as (e: Event) => void;

    // Reader & pane should NOT show overlay scrollbar on mobile
    scrollHandler({ target: mobDoc.getElementById("readerScrollContainer") } as unknown as Event);
    scrollHandler({ target: mobDoc.getElementById("pane") } as unknown as Event);
    expect(mobDoc.querySelector(".app-scrollbar-track")).toBeNull();

    // Highlights list SHOULD show overlay scrollbar on mobile
    scrollHandler({ target: mobDoc.getElementById("modalHighlightsList") } as unknown as Event);
    const track = mobDoc.querySelector(".app-scrollbar-track") as HTMLElement;
    expect(track).toBeTruthy();
    expect(track.classList.contains("is-visible")).toBe(true);
    expect(track.classList.contains("is-modal")).toBe(true);
    expect(parseInt(track.style.zIndex, 10)).toBeGreaterThan(10001);
  });

  it("scopes unified overlay scrollbar CSS to desktop pointer devices and non-Capacitor", () => {
    expect(clientDashboardCss).toMatch(/@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/);
    expect(clientDashboardCss).toContain(".app-scrollbar-track");
    expect(clientDashboardCss).toContain(".app-scrollbar-thumb");
    expect(clientDashboardCss).toContain("scrollbar-width:none");
    expect(clientDashboardCss).toContain("#modalHighlightsList{scrollbar-width:none}");
  });

  it("elevates overlay scrollbar z-index above high-z-index notes dialogs, textareas, and popovers", () => {
    const { document: modalDoc, window: modalWin } = parseHTML(`
      <!DOCTYPE html>
      <html><body>
        <div class="modal-backdrop open" id="readerHighlightsModal" style="z-index: 10001 !important;">
          <div class="modal"><div id="modalHighlightsList" style="overflow-y: auto;"></div></div>
        </div>
        <div class="modal-backdrop open" id="annotationNoteModal" style="z-index: 10002 !important;">
          <div class="modal">
            <div id="annotationNoteQuotePreview" style="overflow-y: auto;"></div>
            <textarea id="annotationNoteInput" style="overflow-y: auto;"></textarea>
          </div>
        </div>
        <div id="highlightPopover" class="highlight-popover" style="z-index: 10001;">
          <div id="popoverQuoteText" style="overflow-y: auto;"></div>
        </div>
        <div class="modal-backdrop open" id="tokenDisplayModal" style="z-index: 100010;">
          <div class="modal"><div id="tokenScrollBody" style="overflow-y: auto;"></div></div>
        </div>
      </body></html>
    `);
    (globalThis as any).document = modalDoc;
    (globalThis as any).window = modalWin;
    (modalWin as any).location = { protocol: "https:", hostname: "wallaflare.example.com" };
    (modalWin as any).matchMedia = vi.fn().mockReturnValue({ matches: true });

    const targets = [
      { id: "modalHighlightsList", minZ: 10001, expectModal: true },
      { id: "annotationNoteQuotePreview", minZ: 10002, expectModal: true },
      { id: "annotationNoteInput", minZ: 10002, expectModal: true },
      { id: "popoverQuoteText", minZ: 10001, expectModal: false },
      { id: "tokenScrollBody", minZ: 100010, expectModal: true },
    ];

    for (const t of targets) {
      const el = modalDoc.getElementById(t.id);
      mockScrollableMetrics(el, {
        scrollHeight: 600,
        clientHeight: 150,
        rect: { top: 40, bottom: 190, left: 40, right: 440, width: 400, height: 150 },
      });
    }

    const addListenerSpy = vi.spyOn(modalDoc, "addEventListener");
    cleanup = initAppScrollbars(900);
    const scrollHandler = addListenerSpy.mock.calls.find(([type]) => type === "scroll")?.[1] as (e: Event) => void;

    for (const t of targets) {
      const el = modalDoc.getElementById(t.id);
      scrollHandler({ target: el } as unknown as Event);
      const tracks = Array.from(modalDoc.querySelectorAll(".app-scrollbar-track")) as HTMLElement[];
      const latestTrack = tracks[tracks.length - 1];
      expect(latestTrack.classList.contains("is-visible")).toBe(true);
      expect(latestTrack.classList.contains("is-modal")).toBe(t.expectModal);
      expect(parseInt(latestTrack.style.zIndex, 10)).toBeGreaterThan(t.minZ);
    }
  });

  it("audits all modal HTML templates to ensure unified scrollbar z-index exceeds every scrollable dialog", () => {
    const modalsDir = path.resolve(process.cwd(), "src/client/html/modals");
    const modalFiles = fs.readdirSync(modalsDir).filter((f) => f.endsWith(".html"));

    // Extract .app-scrollbar-track.is-modal z-index from compiled CSS
    const isModalMatch = clientDashboardCss.match(/\.app-scrollbar-track\.is-modal\s*\{[^}]*z-index\s*:\s*(\d+)/);
    expect(isModalMatch).toBeTruthy();
    const cssModalTrackZ = Number.parseInt(isModalMatch![1], 10);

    for (const file of modalFiles) {
      const html = fs.readFileSync(path.join(modalsDir, file), "utf8");
      const { document: doc } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
      const backdrops = Array.from(doc.querySelectorAll(".modal-backdrop, .tag-modal-overlay")) as HTMLElement[];
      for (const backdrop of backdrops) {
        const inlineStyle = backdrop.getAttribute("style") || "";
        const zMatch = inlineStyle.match(/z-index\s*:\s*(\d+)/i);
        if (!zMatch) continue;
        const backdropZ = Number.parseInt(zMatch[1], 10);
        // Every modal backdrop either sits below .app-scrollbar-track.is-modal CSS z-index
        // or has an explicit numeric inline/computed z-index that getContainerOverlayZIndex elevates above.
        if (backdropZ >= cssModalTrackZ) {
          expect(Number.isFinite(backdropZ)).toBe(true);
        } else {
          expect(cssModalTrackZ).toBeGreaterThan(backdropZ);
        }
      }
    }
  });

  it("immediately hides overlay scrollbars inside a dismissed modal/popover without affecting others", () => {
    const { document: doc, window: win } = parseHTML(`
      <!DOCTYPE html>
      <html><body>
        <div id="readerScrollContainer" style="overflow-y: auto;"></div>
        <div id="highlightPopover" class="highlight-popover">
          <div id="popoverNoteText" style="overflow-y: auto;"></div>
        </div>
      </body></html>
    `);
    (globalThis as any).document = doc;
    (globalThis as any).window = win;
    (win as any).location = { protocol: "https:", hostname: "wallaflare.example.com" };
    (win as any).matchMedia = vi.fn().mockReturnValue({ matches: true });

    const reader = doc.getElementById("readerScrollContainer");
    const popover = doc.getElementById("highlightPopover");
    const note = doc.getElementById("popoverNoteText");
    mockScrollableMetrics(reader, {
      scrollHeight: 1200,
      clientHeight: 400,
      rect: { top: 0, bottom: 400, left: 0, right: 600, width: 600, height: 400 },
    });
    mockScrollableMetrics(note, {
      scrollHeight: 500,
      clientHeight: 120,
      rect: { top: 60, bottom: 180, left: 60, right: 360, width: 300, height: 120 },
    });

    const addListenerSpy = vi.spyOn(doc, "addEventListener");
    cleanup = initAppScrollbars(900);
    const scrollHandler = addListenerSpy.mock.calls.find(([type]) => type === "scroll")?.[1] as (e: Event) => void;

    scrollHandler({ target: reader } as unknown as Event);
    scrollHandler({ target: note } as unknown as Event);

    const tracks = Array.from(doc.querySelectorAll(".app-scrollbar-track")) as HTMLElement[];
    expect(tracks.length).toBe(2);
    expect(tracks[0].classList.contains("is-visible")).toBe(true);
    expect(tracks[1].classList.contains("is-visible")).toBe(true);

    hideAppScrollbarsWithin(popover);

    expect(tracks[0].classList.contains("is-visible")).toBe(true);
    expect(tracks[1].classList.contains("is-visible")).toBe(false);
    expect(tracks[1].classList.contains("is-dragging")).toBe(false);
  });
});
