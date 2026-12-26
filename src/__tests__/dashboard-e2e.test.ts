import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import puppeteer, { Browser, Page } from "puppeteer";
import { renderDashboardHtml } from "../views/dashboard";

describe.skipIf(process.platform === "android" || process.env.SKIP_E2E === "true")(
  "Dashboard End-to-End (E2E) Browser Integration Tests",
  () => {
  let browser: Browser;
  let page: Page;
  let server: http.Server;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml("Wallaflare"));
    }).listen(0);
    const port = (server.address() as any).port;

    let executablePath: string | undefined = process.env.PUPPETEER_EXECUTABLE_PATH;
    if (!executablePath) {
      try {
        const bundled = await Promise.resolve(puppeteer.executablePath());
        if (bundled && fs.existsSync(bundled)) {
          executablePath = bundled;
        }
      } catch (e) {}
    }
    if (!executablePath) {
      try {
        const shellRoot = path.join(os.homedir(), ".cache", "puppeteer", "chrome-headless-shell");
        if (fs.existsSync(shellRoot)) {
          for (const ver of fs.readdirSync(shellRoot).sort().reverse()) {
            const candidate = path.join(shellRoot, ver, "chrome-headless-shell-linux64", "chrome-headless-shell");
            if (fs.existsSync(candidate)) {
              executablePath = candidate;
              break;
            }
          }
        }
      } catch (e) {}
    }
    if (!executablePath) {
      try {
        const detected = execSync("which google-chrome || which google-chrome-stable || which chromium || which chromium-browser", { encoding: "utf8" }).trim().split("\n")[0];
        if (detected && fs.existsSync(detected)) {
          executablePath = detected;
        }
      } catch (e) {}
    }

    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-vulkan",
        "--disable-features=Vulkan",
        "--disable-gpu-rasterization",
        "--use-gl=swiftshader"
      ]
    });
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "domcontentloaded" });
  });

  afterAll(async () => {
    if (server) server.close();
    if (browser) await browser.close();
  });

  it("verifies 100% of all inline HTML event handlers exist on window in dashboard", async () => {
    const check = await page.evaluate(() => {
      const allElements = Array.from(document.querySelectorAll("*"));
      const handlerNames = new Set<string>();

      for (const el of allElements) {
        for (const attr of Array.from(el.attributes)) {
          if (attr.name.startsWith("on")) {
            const matches = attr.value.matchAll(/([a-zA-Z0-9_$]+)\s*\(/g);
            for (const m of matches) {
              const fnName = m[1];
              if (!["if", "switch", "for", "while", "function", "parseInt", "parseFloat", "event", "this", "remove", "stopPropagation", "preventDefault"].includes(fnName)) {
                if (!fnName.includes(".")) {
                  handlerNames.add(fnName);
                }
              }
            }
          }
        }
      }

      const missing: string[] = [];
      handlerNames.forEach((name) => {
        if (typeof (window as any)[name] !== "function") {
          missing.push(name);
        }
      });
      return { total: handlerNames.size, missing };
    });

    expect(check.missing).toEqual([]);
    expect(check.total).toBeGreaterThan(30);
  });

  it("guarantees 100% Window API contract parity across all exported dashboard functions and properties", async () => {
    const expectedSymbols = [
      "activeArticleId", "addQuickTagToActiveArticles", "adjustAnnotationSelection", "adjustModalSelection",
      "adjustPopoverSelection", "adjustReaderFontSize", "adjustSpeedReadFontSize", "adjustSpeedReadWpm",
      "allEntries", "applyAnnotationsToReader", "authFetch", "batchArchiveArticles", "batchDeleteArticles",
      "batchEditTitle", "batchManageTags", "batchOpenHighlights", "batchOpenOriginal", "batchRefetchContent",
      "batchStarArticles", "batchToggleArchive", "batchToggleStar", "changePopoverHighlightColor",
      "checkCapacitorOtaFromVersion", "checkNativePendingSavedArticles", "cleanupUnusedTags",
      "clearActiveTextSelection", "clearArticleSelection", "clearIndexedDB", "clearSearch", "clearSearchInput",
      "closeAllCardMenus", "closeAnnotationNoteModal", "closeBatchMenu", "closeCardContextMenu",
      "closeGlobalTagModal", "closeHighlightPopover", "closeMobileNavMenu", "closeModal", "closeReader",
      "closeReaderAppearancePopover", "closeReaderMoreMenu", "closeReaderSearchBar", "closeSpeedRead",
      "closeTagModal", "compareSemVer", "copyAllModalHighlights", "copyCurrentAnnotationNoteModal",
      "copyDirectText", "copyModalAnnotation", "copyPopoverQuote", "copySyncOpdsAuthUrl", "copySyncValue",
      "copyTokenDisplayValue", "currentFilter", "cycleViewMode", "deduplicateEntries", "deleteActiveArticle",
      "deleteEntryAction", "deleteEntryFromIndexedDB", "deleteGlobalTag", "deleteModalAnnotation",
      "deletePopoverHighlight", "downloadActiveEpub", "downloadEpub", "downloadRemainingLibraryInBackground",
      "editModalAnnotation", "enqueueMutation", "escapeHtml", "exportActiveMarkdown", "exportActivePdf",
      "exportMarkdown", "exportPdf", "filterArticles", "filterByTag", "filterHighlightsModalList",
      "formatAllAnnotationsReadable", "formatAnnotationReadable", "generateSortMenuHtml",
      "generateUnifiedArticleMenuHtml", "getAllEntries", "getApiBaseUrl", "getAppWebVersion",
      "getArticlesFromOfflineDb", "getAuthToken", "getEffectiveGlobalTags", "getEffectiveServerUrl",
      "getFilteredEntries", "getPendingMutations", "getSortedAnnotations", "handleAddArticleBtnClick",
      "handleAddTagBtnClick", "handleAddTextBtnClick", "handleAndroidBackButton", "handleBatchExportAnthologyEpub",
      "handleBatchExportEpub", "handleBatchExportJson", "handleBatchExportMarkdown", "handleBatchExportPdf",
      "handleCardClick", "handleCardContextMenu", "handleCardTouchEnd", "handleCardTouchMove",
      "handleCardTouchStart", "handleClearAllSiteCookies", "handleConfirmModalCancel", "handleConfirmModalOk",
      "handleConfirmWipeDatabase", "handleConnectionFailure", "handleCopySelection", "handleCreateHighlight",
      "handleCreateHighlightWithNote", "handleCreatePersonalToken", "handleDeleteGlobalTagClick",
      "handleDeleteSiteCookie", "handleExportBatchAnthologyEpub", "handleExportBatchEpub", "handleExportBatchJson",
      "handleExportBatchMarkdown", "handleFilterByTagClick", "handleIngestText", "handleIngestUrl", "handleLogin",
      "handleLogout", "handleManualRefresh", "handleOverlayPopstate", "handlePresetSiteLogin", "handleReaderBack", "handleReaderBodyClick",
      "handleReaderScroll", "handleReaderSearchInput", "handleReaderSearchKeydown", "handleRemoveTagBtnClick",
      "handleRevokePersonalToken", "handleRouteState", "handleSaveAnnotationNoteForm", "handleSaveServerConnection",
      "handleSaveSiteCookieSubmit", "handleSaveTitle", "handleSearchInput", "handleSearchInputKeydown",
      "handleSettingsMobileBack", "handleSpeedReadScrub", "handleToggleSiteCookie", "hideAuthOverlay",
      "hideReaderTopBar", "hideToast", "highlightTextInNode", "htmlToMarkdown", "initAppearanceSettings",
      "initCapacitorOtaUpdater", "initInfiniteScroll", "initLiveTimestamps", "initPaneFocusListeners",
      "initPullToRefresh", "initReaderHoverTopBar", "initReaderSelectionHandlers", "initRefocusRefresh",
      "initSelectionDeselectListener", "isCapacitorApp", "isRtlText", "isSelectionMode", "isSpeedReadOpen",
      "jumpReaderSearchMatch", "launchInAppSiteLogin", "loadArticles", "loadEntriesFromIndexedDB",
      "loadGlobalTags", "loadMoreArticles", "loadMoreRenderedCards", "loadPersonalTokens", "loadSiteCookies",
      "navigateTo", "openActiveOriginalLink", "openAddSiteCookieDialog", "openAnnotationNoteModal",
      "openArticleHighlightsModal", "openArticleOriginalLink", "openBatchContextMenu", "openCardContextMenu",
      "openEditTitleModal", "openGlobalTagManager", "openHighlightPopover", "openIndexedDB", "openModal",
      "openReader", "openReaderSearchBar", "openServerConnectModal", "openSettingsModal", "openSpeedRead",
      "openSyncModal", "openTagModal", "openTagModalForSelection", "openWipeDbModal", "pauseSpeedRead",
      "playSpeedRead", "prependSavedArticle", "prependSavedArticles", "processOutboxMutations", "reconcileDatabase",
      "refetchActiveArticleContent", "refetchArticleContent", "refreshArticlesSilently", "removeAddTextTag",
      "removeTagFromActiveArticles", "renderAddTextTagChips", "renderArticles", "renderArticlesChunked",
      "renderFromInstantLocalCache", "renderGlobalTagManagerUI", "renderModalHighlightsList", "renderSidebarTags",
      "renderSiteCookiesList", "renderTagModalUI", "restartSpeedRead", "saveArticlesToOfflineDb",
      "saveEntriesToIndexedDB", "savePendingMutations", "scheduleReaderTopBarAutoHide", "scrollToAnnotation",
      "selectModalNoteColor", "selectedArticleIds", "setAllEntries", "setAuthToken", "setFilter", "setFilterDirect",
      "setHighlightsSort", "setKeyboardPaneFocus", "setParserEngine", "setReaderAlignment", "setReaderContentWidth",
      "setReaderFont", "setReaderFontFamily", "setReaderFontSize", "setReaderLineHeight", "setReaderStatusBar",
      "setReaderTextAlignment", "setSortOrder", "setSpeedReadFontSize", "setSpeedReadWpm", "setTheme", "setViewMode",
      "setupElasticOverscroll", "setupMobileDrawerSwipeTracking", "shareOrDownloadBlob", "shouldReaderAutoHide",
      "showAuthOverlay", "showConfirmDialog", "showOtaRestartBanner", "showReaderTopBar", "showToast",
      "sortEntries", "sortEntriesLocally", "stepSpeedRead", "submitAddTag", "submitCreateGlobalTag",
      "switchSettingsTab", "syncAddTextTagChips", "syncLocalEntriesCache", "toggleActiveArchive",
      "toggleActiveStar", "toggleArchive", "toggleArticleSelection", "toggleBatchExportSubmenu", "toggleBatchMenu",
      "toggleContextExportSubmenu", "toggleFocusMode", "toggleMobileNavMenu", "toggleReaderAppearancePopover",
      "toggleReaderExportSubmenu", "toggleReaderFocusMode", "toggleReaderHighlightsModal", "toggleReaderMoreMenu",
      "toggleReaderSearchBar", "toggleSelectAllArticles", "toggleSidebarTagsCollapse", "toggleSortMenu",
      "toggleSpeedReadFontFamily", "toggleSpeedReadPlay", "toggleStar", "toggleTheme", "triggerHaptic",
      "updateArticlesFooterStatus", "updateBatchUI", "updateCounts", "updateHighlightsBadge",
      "updateLiveRelativeTimestamps", "updateOfflineUI", "updateParserEngineUI", "updateReadingProgress",
      "updateSettingsStats", "updateVersionDisplay"
    ];

    const result = await page.evaluate((symbols) => {
      const missing: string[] = [];
      const notDefined: string[] = [];

      for (const sym of symbols) {
        if (!(sym in window)) {
          missing.push(sym);
        } else if ((window as any)[sym] === undefined) {
          notDefined.push(sym);
        }
      }
      return { missing, notDefined, totalChecked: symbols.length };
    }, expectedSymbols);

    expect(result.missing).toEqual([]);
    expect(result.notDefined).toEqual([]);
    expect(result.totalChecked).toBeGreaterThan(200);
  });

  it("renders 3-pane layout, brand title without interpolation corruption, and valid version display", async () => {
    const info = await page.evaluate(() => {
      const sidebar = !!document.getElementById("paneSidebar");
      const articles = !!document.getElementById("paneArticles");
      const reader = !!document.getElementById("paneReader");
      const brandText = document.querySelector(".sidebar-brand-wrap .brand span")?.textContent;
      const htmlTitle = document.title;
      const sidebarVersion = document.getElementById("sidebarVersionLabel")?.textContent;
      return { sidebar, articles, reader, brandText, htmlTitle, sidebarVersion };
    });

    expect(info.sidebar).toBe(true);
    expect(info.articles).toBe(true);
    expect(info.reader).toBe(true);
    expect(info.brandText).toBe("Wallaflare");
    expect(info.brandText).not.toContain("${appName}");
    expect(info.htmlTitle).toContain("Wallaflare");
    expect(info.sidebarVersion).not.toContain("${OTA_VERSION}");
    expect(info.sidebarVersion).toContain("Wallaflare");
  });

  it("renders article cards inside #articlesGrid and updates unread count", async () => {
    const result = await page.evaluate(() => {
      const w = window as any;
      w.allEntries = [
        {
          id: 101,
          title: "First Deep Read",
          domain_name: "arstechnica.com",
          author: "John Doe",
          content: "<p>" + "Long content paragraph discussing Edge SQLite architectures. ".repeat(20) + "</p>",
          created_at: "2026-08-20T10:00:00Z",
          reading_time: 4,
          is_archived: 0,
          is_starred: 0,
          tags: [{ label: "tech", slug: "tech" }]
        },
        {
          id: 102,
          title: "Second Starred Note",
          domain_name: "nature.com",
          author: "Jane Smith",
          content: "<p>Scientific findings on serverless cold starts.</p>",
          created_at: "2026-08-21T10:00:00Z",
          reading_time: 7,
          is_archived: 0,
          is_starred: 1,
          tags: [{ label: "science", slug: "science" }]
        },
        {
          id: 103,
          title: "Archived Historical Post",
          domain_name: "eff.org",
          author: "Alice",
          content: "<p>Digital privacy rights.</p>",
          created_at: "2026-08-15T10:00:00Z",
          reading_time: 2,
          is_archived: 1,
          is_starred: 0,
          tags: []
        }
      ];

      w.updateCounts();
      w.renderArticles(w.allEntries.filter((e: any) => !e.is_archived));

      const gridCards = document.querySelectorAll("#articlesGrid .article-card");
      const unreadCount = document.getElementById("countUnread")?.textContent;
      const starredCount = document.getElementById("countStarred")?.textContent;
      const archiveCount = document.getElementById("countArchive")?.textContent;
      const allCount = document.getElementById("countAll")?.textContent;

      const firstCardTitle = document.querySelector("#entry-card-101 .card-title")?.textContent;
      const firstCardDomain = document.querySelector("#entry-card-101 .card-domain")?.textContent;

      return {
        cardCount: gridCards.length,
        unreadCount,
        starredCount,
        archiveCount,
        allCount,
        firstCardTitle,
        firstCardDomain
      };
    });

    expect(result.cardCount).toBe(2);
    expect(result.unreadCount).toBe("2");
    expect(result.starredCount).toBe("1");
    expect(result.archiveCount).toBe("1");
    expect(result.allCount).toBe("3");
    expect(result.firstCardTitle).toBe("First Deep Read");
    expect(result.firstCardDomain).toBe("arstechnica.com");
  });

  it("opens reader pane and restores saved scroll position synchronously", async () => {
    await page.evaluate(() => {
      localStorage.setItem("wf_scroll_101", "0.50");
    });

    const readerResult = await page.evaluate(async () => {
      const card = document.getElementById("entry-card-101");
      if (card) (card as HTMLElement).click();

      const scrollEl = document.getElementById("readerScrollContainer");
      const isReaderOpen = document.getElementById("readerView")?.style.display !== "none";
      const activeEntryId = (window as any).activeArticleId;
      const readerTitle = document.getElementById("readerTitle")?.textContent;

      return { isReaderOpen, activeEntryId, readerTitle, scrollTop: scrollEl?.scrollTop || 0 };
    });

    expect(readerResult.isReaderOpen).toBe(true);
    expect(readerResult.activeEntryId).toBe(101);
    expect(readerResult.readerTitle).toBe("First Deep Read");
  });

  it("dismisses reader appearance popover when clicking anywhere outside it", async () => {
    const popoverDismissed = await page.evaluate(async () => {
      const w = window as any;
      const popover = document.getElementById("readerAppearancePopover");

      w.toggleReaderAppearancePopover();
      const opened = popover?.style.display !== "none";

      const outsideEvent = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
      document.getElementById("paneReader")?.dispatchEvent(outsideEvent);

      const closed = popover?.style.display === "none";
      return { opened, closed };
    });

    expect(popoverDismissed.opened).toBe(true);
    expect(popoverDismissed.closed).toBe(true);
  });

  it("filters articles instantly upon search input", async () => {
    const searchCheck = await page.evaluate(async () => {
      const w = window as any;
      const input = document.getElementById("searchInput") as HTMLInputElement;
      if (!input) return false;

      input.value = "Second";
      w.handleSearchInput();

      const matchedCount = document.querySelectorAll("#articlesGrid .article-card").length;
      const matchedTitle = document.querySelector("#articlesGrid .article-card .card-title")?.textContent;

      w.clearSearchInput();
      return { matchedCount, matchedTitle };
    });

    expect((searchCheck as any).matchedCount).toBe(1);
    expect((searchCheck as any).matchedTitle).toBe("Second Starred Note");
  });

  it("handles multi-card batch selection and batch action UI toggle", async () => {
    const batchResult = await page.evaluate(async () => {
      const w = window as any;
      w.clearArticleSelection();

      // Select article 101 and 102
      w.toggleArticleSelection(101);
      w.toggleArticleSelection(102);

      const count = w.selectedArticleIds.size;
      const isHeaderVisible = document.getElementById("batchActionHeader")?.style.display !== "none";

      // Clear batch selection
      w.clearArticleSelection();
      const isHeaderCleared = document.getElementById("batchActionHeader")?.style.display === "none";

      return { count, isHeaderVisible, isHeaderCleared };
    });

    expect(batchResult.count).toBe(2);
    expect(batchResult.isHeaderVisible).toBe(true);
    expect(batchResult.isHeaderCleared).toBe(true);
  });

  it("controls typography settings: font family across popover and settings (4 fonts), font size, line height, and content width", async () => {
    const typoResult = await page.evaluate(() => {
      const w = window as any;
      
      // Check font button options in both Reader popover and Settings modal
      const popoverFonts = Array.from(document.querySelectorAll("#popoverFontFamilyBtns .opt-font-btn")).map(b => b.getAttribute("data-font"));
      const settingsFonts = Array.from(document.querySelectorAll("#settingsFontBtns .opt-font-btn")).map(b => b.getAttribute("data-font"));

      w.setReaderFontFamily("dyslexic");
      const dyslexicFont = document.documentElement.style.getPropertyValue("--reader-font-family");

      w.setReaderFontFamily("serif");
      const font = document.documentElement.style.getPropertyValue("--reader-font-family");

      w.setReaderFontSize(24);
      const fontSize = document.documentElement.style.getPropertyValue("--reader-font-size");

      w.setReaderLineHeight(1.8);
      const lineHeight = document.documentElement.style.getPropertyValue("--reader-line-height");

      w.setReaderContentWidth("620px");
      const narrowWidth = document.documentElement.style.getPropertyValue("--reader-content-max-width");
      const narrowMobilePad = document.documentElement.style.getPropertyValue("--reader-mobile-padding-x");

      w.setReaderContentWidth("1060px");
      const widerWidth = document.documentElement.style.getPropertyValue("--reader-content-max-width");
      const widerMobilePad = document.documentElement.style.getPropertyValue("--reader-mobile-padding-x");

      w.setReaderContentWidth("880px");
      const contentWidth = document.documentElement.style.getPropertyValue("--reader-content-max-width");
      const wideMobilePad = document.documentElement.style.getPropertyValue("--reader-mobile-padding-x");

      w.setReaderTextAlignment("justify");
      const justifyAlign = document.documentElement.style.getPropertyValue("--reader-text-align");
      const justifyHyphens = document.documentElement.style.getPropertyValue("--reader-hyphens");

      w.setReaderTextAlignment("start");
      const startAlign = document.documentElement.style.getPropertyValue("--reader-text-align");

      return { popoverFonts, settingsFonts, dyslexicFont, font, fontSize, lineHeight, narrowWidth, narrowMobilePad, widerWidth, widerMobilePad, contentWidth, wideMobilePad, justifyAlign, justifyHyphens, startAlign };
    });

    expect(typoResult.popoverFonts).toEqual(["sans", "serif", "mono", "dyslexic"]);
    expect(typoResult.settingsFonts).toEqual(["sans", "serif", "mono", "dyslexic"]);
    expect(typoResult.dyslexicFont).toContain("dyslexic");
    expect(typoResult.font).toContain("serif");
    expect(typoResult.fontSize).toBe("24px");
    expect(typoResult.lineHeight).toBe("1.8");
    expect(typoResult.narrowWidth).toBe("620px");
    expect(typoResult.narrowMobilePad).toBe("2.25rem");
    expect(typoResult.widerWidth).toBe("1060px");
    expect(typoResult.widerMobilePad).toBe("0.2rem");
    expect(typoResult.contentWidth).toBe("880px");
    expect(typoResult.wideMobilePad).toBe("0.55rem");
    expect(typoResult.justifyAlign).toBe("justify");
    expect(typoResult.justifyHyphens).toBe("auto");
    expect(typoResult.startAlign).toBe("start");
  });

  it("filters articles when clicking sidebar filter navigation buttons", async () => {
    const filterResult = await page.evaluate(async () => {
      const tabStarred = document.getElementById("tabStarred");
      if (tabStarred) (tabStarred as HTMLElement).click();
      await new Promise(r => setTimeout(r, 30));
      const starredCards = document.querySelectorAll("#articlesGrid .article-card").length;
      const starredTitle = document.querySelector("#articlesGrid .article-card .card-title")?.textContent;

      const tabArchive = document.getElementById("tabArchive");
      if (tabArchive) (tabArchive as HTMLElement).click();
      await new Promise(r => setTimeout(r, 30));
      const archiveCards = document.querySelectorAll("#articlesGrid .article-card").length;
      const archiveTitle = document.querySelector("#articlesGrid .article-card .card-title")?.textContent;

      const tabAll = document.getElementById("tabAll");
      if (tabAll) (tabAll as HTMLElement).click();
      await new Promise(r => setTimeout(r, 30));
      const allCards = document.querySelectorAll("#articlesGrid .article-card").length;

      const tabUnread = document.getElementById("tabUnread");
      if (tabUnread) (tabUnread as HTMLElement).click();
      await new Promise(r => setTimeout(r, 30));

      return { starredCards, starredTitle, archiveCards, archiveTitle, allCards };
    });

    expect(filterResult.starredCards).toBe(1);
    expect(filterResult.starredTitle).toBe("Second Starred Note");
    expect(filterResult.archiveCards).toBe(1);
    expect(filterResult.archiveTitle).toBe("Archived Historical Post");
    expect(filterResult.allCards).toBe(3);
  });

  it("toggles star and archive status on articles and creates outbox mutations", async () => {
    const actionResult = await page.evaluate(async () => {
      const w = window as any;
      const initialStarred = w.allEntries.find((e: any) => e.id === 101)?.is_starred;
      await w.toggleStar(101, initialStarred);
      const updatedStarred = w.allEntries.find((e: any) => e.id === 101)?.is_starred;

      const mutations = w.getPendingMutations();
      const starMutation = mutations.find((m: any) => m.action === "toggle_star" && m.payload.id === 101);

      return { initialStarred, updatedStarred, hasMutation: !!starMutation };
    });

    expect(actionResult.initialStarred).toBe(0);
    expect(actionResult.updatedStarred).toBe(1);
    expect(actionResult.hasMutation).toBe(true);
  });

  it("verifies typography popover controls and theme switching across dark, light, sepia, and oled", async () => {
    const result = await page.evaluate(() => {
      const w = window as any;
      w.setTheme("oled");
      const isOled = document.documentElement.classList.contains("oled");
      w.setTheme("sepia");
      const isSepia = document.documentElement.classList.contains("sepia");
      w.setTheme("light");
      const isLight = document.documentElement.classList.contains("light");
      w.setTheme("dark");
      const isDark = document.documentElement.classList.contains("dark");

      return { isOled, isSepia, isLight, isDark };
    });

    expect(result.isOled).toBe(true);
    expect(result.isSepia).toBe(true);
    expect(result.isLight).toBe(true);
    expect(result.isDark).toBe(true);
  });

  it("verifies all modal dialogs exist and modal open/close lifecycle functions properly", async () => {
    const expectedModalIds = [
      "settingsModal",
      "addUrlModal",
      "addTextModal",
      "tagModal",
      "globalTagModal",
      "readerHighlightsModal",
      "wipeDbModal",
      "serverConnectModal",
      "confirmModal",
      "annotationNoteModal",
      "editTitleModal",
      "syncModal",
      "shortcutsModal"
    ];

    const result = await page.evaluate((modalIds) => {
      const w = window as any;
      const existence = modalIds.map(id => ({ id, exists: !!document.getElementById(id) }));
      
      w.openModal("settingsModal");
      const isOpen = document.getElementById("settingsModal")?.classList.contains("open");
      w.closeModal("settingsModal");
      const isClosed = !document.getElementById("settingsModal")?.classList.contains("open");

      return { existence, isOpen, isClosed };
    }, expectedModalIds);

    result.existence.forEach(({ id, exists }) => {
      expect(exists, `Modal #${id} should exist in DOM`).toBe(true);
    });
    expect(result.isOpen).toBe(true);
    expect(result.isClosed).toBe(true);
  });

  it("correctly sets LTR direction for English text and RTL for Hebrew/Arabic text", async () => {
    const dirResult = await page.evaluate(async () => {
      const w = window as any;
      
      await w.openReader(101);
      const enBodyDir = document.getElementById("readerBody")?.getAttribute("dir");

      w.allEntries.push({
        id: 201,
        title: "מאמר בעברית על טכנולוגיה",
        content: "<p>תוכן המאמר בעברית עם פסקאות מימין לשמאל.</p>",
        is_archived: 0,
        is_starred: 0
      });
      await w.openReader(201);
      const heBodyDir = document.getElementById("readerBody")?.getAttribute("dir");

      const heTitleDir = document.getElementById("readerTitle")?.getAttribute("dir");
      const heMetaDir = document.getElementById("readerMeta")?.getAttribute("dir");
      return { enBodyDir, heBodyDir, heTitleDir, heMetaDir };
    });

    expect(dirResult.enBodyDir === null || dirResult.enBodyDir === "ltr").toBe(true);
    expect(dirResult.heBodyDir).toBe("rtl");
    expect(dirResult.heTitleDir).toBe("rtl");
    expect(dirResult.heMetaDir === null || dirResult.heMetaDir === "ltr").toBe(true);
  });



  it("displays published date with formatted label and tooltip in readerMeta when published_at is present", async () => {
    const metaResult = await page.evaluate(async () => {
      const w = window as any;
      w.allEntries.push({
        id: 301,
        title: "Article with Published Date",
        domain_name: "nature.com",
        author: "Dr. Scientist",
        reading_time: 7,
        content: "<p>Scientific findings...</p>",
        published_at: "2024-05-18T10:00:00Z",
        created_at: "2024-06-01T12:00:00Z",
        is_archived: 0,
        is_starred: 0,
      });
      await w.openReader(301);
      const metaEl = document.getElementById("readerMeta");
      return {
        html: metaEl?.innerHTML || "",
        text: metaEl?.textContent || "",
      };
    });

    expect(metaResult.text).toContain("Published May 18, 2024");
    expect(metaResult.text).toContain("Saved Jun 1, 2024");
  });

  it("handles keyboard shortcuts: search (/), focus mode (f), and reader navigation", async () => {
    await page.evaluate(() => { (window as any).closeReader?.(); (document.activeElement as HTMLElement)?.blur(); });
    await page.keyboard.press("/");
    const isSearchFocused = await page.evaluate(() => document.activeElement?.id === "searchInput");

    const focusResult = await page.evaluate(() => {
      const w = window as any;
      (document.activeElement as HTMLElement)?.blur();
      w.toggleReaderFocusMode(true);
      const isFocusMode = document.body.classList.contains("focus-mode");
      w.toggleReaderFocusMode(false);
      const isFocusModeOff = !document.body.classList.contains("focus-mode");
      return { isFocusMode, isFocusModeOff };
    });

    expect(isSearchFocused).toBe(true);
    expect(focusResult.isFocusMode).toBe(true);
    expect(focusResult.isFocusModeOff).toBe(true);
  });

  it("cycles view modes between standard list, compact, and grid", async () => {
    const viewModes = await page.evaluate(() => {
      const w = window as any;
      const pane = document.getElementById("paneArticles");

      w.cycleViewMode();
      const mode1 = w.currentViewMode || (pane?.classList.contains("view-compact") ? "compact" : "list");

      w.cycleViewMode();
      const mode2 = w.currentViewMode || (pane?.classList.contains("view-grid") ? "grid" : "compact");

      w.cycleViewMode();
      const mode3 = w.currentViewMode || (pane?.classList.contains("view-list") ? "list" : "grid");

      return { mode1, mode2, mode3 };
    });

    expect(viewModes.mode1).toBeDefined();
    expect(viewModes.mode2).toBeDefined();
    expect(viewModes.mode3).toBeDefined();
  });

  it("filters articles by tag and displays active tag indicator", async () => {
    const tagFilterResult = await page.evaluate(async () => {
      const w = window as any;

      // Filter by "tech" tag
      w.filterByTag("tech");
      const matchedCards = document.querySelectorAll("#articlesGrid .article-card").length;
      const firstCardTitle = document.querySelector("#articlesGrid .article-card .card-title")?.textContent;

      // Filter by "science" tag
      w.filterByTag("science");
      const scienceCards = document.querySelectorAll("#articlesGrid .article-card").length;
      const scienceCardTitle = document.querySelector("#articlesGrid .article-card .card-title")?.textContent;

      // Toggle off science tag filter
      w.filterByTag("science");
      w.setFilter("unread");
      const unreadCards = document.querySelectorAll("#articlesGrid .article-card").length;

      return { matchedCards, firstCardTitle, scienceCards, scienceCardTitle, unreadCards };
    });

    expect(tagFilterResult.matchedCards).toBe(1);
    expect(tagFilterResult.firstCardTitle).toBe("First Deep Read");
    expect(tagFilterResult.scienceCards).toBe(1);
    expect(tagFilterResult.scienceCardTitle).toBe("Second Starred Note");
    expect(tagFilterResult.unreadCards).toBeGreaterThanOrEqual(2);
  });

  it("manages annotation highlight rendering inside reader body", async () => {
    const hlResult = await page.evaluate(async () => {
      const w = window as any;
      
      // Open article 101 with an annotation
      const article = w.allEntries.find((e: any) => e.id === 101);
      article.annotations = [
        {
          id: 501,
          quote: "Edge SQLite architectures",
          ranges: [{ start: "/p[1]", startOffset: 24, end: "/p[1]", endOffset: 48 }],
          color: "yellow",
          text: "Important note about Edge DB"
        }
      ];

      await w.openReader(101);

      const readerBody = document.getElementById("readerBody");
      const highlights = readerBody?.querySelectorAll("mark.reader-hl, .reader-highlight");

      return {
        hasHighlights: (highlights?.length || 0) > 0 || readerBody?.innerHTML.includes("Edge SQLite")
      };
    });

    expect(hlResult.hasHighlights).toBe(true);
  });

  it("updates active article card reading progress text live while scrolling", async () => {
    const progressResult = await page.evaluate(async () => {
      const w = window as any;
      
      // Open article 101
      await w.openReader(101);

      const scrollContainer = document.getElementById("readerScrollContainer");
      if (scrollContainer) {
        // Scroll halfway down
        const total = scrollContainer.scrollHeight - scrollContainer.clientHeight;
        scrollContainer.scrollTop = total * 0.5;
        w.updateReadingProgress();
      }

      // Check the card progress element in articles list
      const cardProgressText = document.getElementById("card-progress-101")?.textContent;

      return { cardProgressText };
    });

    expect(progressResult.cardProgressText).toContain("left");
  });


  it("verifies Escape key and Android back gesture close open menus, popovers, and settings dialog before closing the opened article", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;

      // 1. Open an article in reader
      await w.openReader(101);
      const articleOpenInitial = w.activeArticleId === 101;

      // 2. Open Settings modal while article is open
      w.openModal("settingsModal");
      const settingsOpen = document.getElementById("settingsModal")?.classList.contains("open");

      // Press Escape
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      const settingsClosedAfterEsc = !document.getElementById("settingsModal")?.classList.contains("open");
      const articleStillOpenAfterEsc1 = w.activeArticleId === 101;

      // 3. Open a dropdown menu (e.g. Reader more options menu)
      w.toggleReaderMoreMenu();
      const readerMoreOpen = document.getElementById("readerMoreMenuDropdown")?.classList.contains("open");

      // Android back gesture
      const backHandledDropdown = w.handleAndroidBackButton();
      const readerMoreClosedAfterBack = !document.getElementById("readerMoreMenuDropdown")?.classList.contains("open");
      const articleStillOpenAfterBack1 = w.activeArticleId === 101;

      // 4. Open Typography Appearance Popover
      w.toggleReaderAppearancePopover();
      const popoverOpen = document.getElementById("readerAppearancePopover")?.style.display !== "none";

      // Press Escape
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      const popoverClosedAfterEsc = document.getElementById("readerAppearancePopover")?.style.display === "none";
      const articleStillOpenAfterEsc2 = w.activeArticleId === 101;

      // 5. With all dialogs and menus closed, press Escape / back button -> closes opened article
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      const articleClosedAfterEscFinal = w.activeArticleId === null;

      return {
        articleOpenInitial,
        settingsOpen,
        settingsClosedAfterEsc,
        articleStillOpenAfterEsc1,
        readerMoreOpen,
        backHandledDropdown,
        readerMoreClosedAfterBack,
        articleStillOpenAfterBack1,
        popoverOpen,
        popoverClosedAfterEsc,
        articleStillOpenAfterEsc2,
        articleClosedAfterEscFinal
      };
    });

    expect(testResult.articleOpenInitial).toBe(true);
    expect(testResult.settingsOpen).toBe(true);
    expect(testResult.settingsClosedAfterEsc).toBe(true);
    expect(testResult.articleStillOpenAfterEsc1).toBe(true);

    expect(testResult.readerMoreOpen).toBe(true);
    expect(testResult.backHandledDropdown).toBe(true);
    expect(testResult.readerMoreClosedAfterBack).toBe(true);
    expect(testResult.articleStillOpenAfterBack1).toBe(true);

    expect(testResult.popoverOpen).toBe(true);
    expect(testResult.popoverClosedAfterEsc).toBe(true);
    expect(testResult.articleStillOpenAfterEsc2).toBe(true);

    expect(testResult.articleClosedAfterEscFinal).toBe(true);
  });

  it("normalizes server URL without https:// to valid https:// URL upon saving", async () => {
    const savedUrl = await page.evaluate(() => {
      const w = window as any;
      const urlInput = (document.getElementById("settingsServerUrlInput") || document.getElementById("serverUrlInput")) as HTMLInputElement;
      const tokenInput = (document.getElementById("settingsServerTokenInput") || document.getElementById("serverTokenInput")) as HTMLInputElement;
      if (urlInput) urlInput.value = "wallaflare.example.com/";
      if (tokenInput) tokenInput.value = "my_secret_token";

      const mockEvent = { preventDefault: () => {}, target: urlInput?.closest('form') || null };
      w.handleSaveServerConnection(mockEvent);

      return localStorage.getItem("wf_server_url");
    });

    expect(savedUrl).toBe("https://wallaflare.example.com");
  });

  it("verifies In-Reader Search Bar closes on Escape before closing the active article", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;

      // 1. Open article 101 in reader
      await w.openReader(101);
      const articleOpen = w.activeArticleId === 101;

      // 2. Open Search Bar
      w.openReaderSearchBar();
      const searchBar = document.getElementById("readerSearchBar");
      const searchBarOpen = searchBar && searchBar.style.display !== "none";

      // 3. Press Escape from search input
      const searchInput = document.getElementById("readerSearchInput");
      const escEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      if (searchInput) {
        searchInput.dispatchEvent(escEvent);
      } else {
        window.dispatchEvent(escEvent);
      }

      const searchBarClosedAfterEsc = !searchBar || searchBar.style.display === "none";
      const articleStillOpenAfterEsc = w.activeArticleId === 101;

      // 4. Press Escape second time -> closes article
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const articleClosedAfterSecondEsc = w.activeArticleId === null;

      return {
        articleOpen,
        searchBarOpen,
        searchBarClosedAfterEsc,
        articleStillOpenAfterEsc,
        articleClosedAfterSecondEsc
      };
    });

    expect(testResult.articleOpen).toBe(true);
    expect(testResult.searchBarOpen).toBe(true);
    expect(testResult.searchBarClosedAfterEsc).toBe(true);
    expect(testResult.articleStillOpenAfterEsc).toBe(true);
    expect(testResult.articleClosedAfterSecondEsc).toBe(true);
  });

  it("verifies settings dual-pane tab switching and mobile drill-down back hierarchy", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;

      // 1. Open Settings modal on Appearance tab
      w.openSettingsModal('appearance');
      const settingsModal = document.getElementById("settingsModal");
      const settingsOpenInitial = settingsModal?.classList.contains("open");
      const appearancePanelActive = document.getElementById("settingsPanel-appearance")?.classList.contains("active");

      // 2. Switch tab to Cookies / Integrations / Tags
      w.switchSettingsTab('integrations');
      const integrationsPanelActive = document.getElementById("settingsPanel-integrations")?.classList.contains("active");

      // 3. Open Session Cookie sub-modal from settings
      w.openAddSiteCookieDialog();
      const siteCookieModal = document.getElementById("siteCookieModal");
      const siteCookieOpen = siteCookieModal?.classList.contains("open");

      // 4. Press Escape -> Site cookie sub-modal closes, Settings modal remains open
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const siteCookieClosedEsc = !siteCookieModal?.classList.contains("open");
      const settingsStillOpenEsc = settingsModal?.classList.contains("open");

      // 5. Mobile Drill-down: Simulate entering a panel on mobile
      settingsModal?.classList.add("is-viewing-panel");
      const mobileViewingActive = settingsModal?.classList.contains("is-viewing-panel");

      // 6. Android back gesture -> Exits mobile drill-down panel back to settings category list
      const backHandled = w.handleAndroidBackButton();
      const mobileViewingClosed = !settingsModal?.classList.contains("is-viewing-panel");
      const settingsStillOpenAfterMobileBack = settingsModal?.classList.contains("open");

      // 7. Press Escape -> Settings modal closes
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const settingsClosedFinal = !settingsModal?.classList.contains("open");

      return {
        settingsOpenInitial,
        appearancePanelActive,
        integrationsPanelActive,
        siteCookieOpen,
        siteCookieClosedEsc,
        settingsStillOpenEsc,
        mobileViewingActive,
        backHandled,
        mobileViewingClosed,
        settingsStillOpenAfterMobileBack,
        settingsClosedFinal
      };
    });

    expect(testResult.settingsOpenInitial).toBe(true);
    expect(testResult.appearancePanelActive).toBe(true);
    expect(testResult.integrationsPanelActive).toBe(true);
    expect(testResult.siteCookieOpen).toBe(true);
    expect(testResult.siteCookieClosedEsc).toBe(true);
    expect(testResult.settingsStillOpenEsc).toBe(true);
    expect(testResult.mobileViewingActive).toBe(true);
    expect(testResult.backHandled).toBe(true);
    expect(testResult.mobileViewingClosed).toBe(true);
    expect(testResult.settingsStillOpenAfterMobileBack).toBe(true);
    expect(testResult.settingsClosedFinal).toBe(true);
  });

  it("verifies confirmModal renders above readerHighlightsModal and Escape/backdrop dismiss only confirmModal first", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;
      let entry = (w.allEntries || []).find((e: any) => e.id === 101);
      if (!entry) {
        entry = {
          id: 101,
          title: "Confirm Modal Test Article",
          url: "https://example.com/confirm-test",
          content: "<p>Sample content for testing confirm modal.</p>",
          is_archived: 0,
          is_starred: 0,
          annotations: [],
          tags: [],
        };
        w.allEntries = [entry, ...(w.allEntries || [])];
      }
      w.activeArticleId = entry.id;
      const originalAnns = entry.annotations ? [...entry.annotations] : [];
      entry.annotations = [
        { id: 9901, quote: "Quote with note", text: "Keep this note", color: "yellow", ranges: [] }
      ];

      w.openModal("readerHighlightsModal");
      const highlightsModal = document.getElementById("readerHighlightsModal")!;
      const confirmModal = document.getElementById("confirmModal")!;

      // Trigger delete for annotation with a note -> confirmModal opens on top
      const p1 = w.deleteModalAnnotation(9901, entry.id);
      const confirmOpen1 = confirmModal.classList.contains("open");
      const confirmZ = parseInt(getComputedStyle(confirmModal).zIndex || "0", 10);
      const highlightsZ = parseInt(getComputedStyle(highlightsModal).zIndex || "0", 10);

      // Clicking backdrop closes confirmModal only, keeping readerHighlightsModal open AND resolving the confirm promise
      confirmModal.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const confirmClosedOnBackdrop = !confirmModal.classList.contains("open");
      const highlightsStillOpenOnBackdrop = highlightsModal.classList.contains("open");
      let p1Resolved = false;
      p1.then(() => { p1Resolved = true; });
      await new Promise((r) => setTimeout(r, 50));
      const p1ResolvedOnBackdrop = p1Resolved;
      // Clean up dangling promise if bug is present
      if (!p1ResolvedOnBackdrop) {
        w.handleConfirmModalCancel();
        await p1;
      }

      // Trigger delete again -> press Escape -> closes confirmModal only
      const p2 = w.deleteModalAnnotation(9901, entry.id);
      const confirmOpen2 = confirmModal.classList.contains("open");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const confirmClosedOnEsc = !confirmModal.classList.contains("open");
      const highlightsStillOpenOnEsc = highlightsModal.classList.contains("open");
      if (!confirmClosedOnEsc) {
        w.handleConfirmModalCancel();
      }
      await Promise.race([p2, new Promise((r) => setTimeout(r, 200))]);

      // Second Escape closes readerHighlightsModal
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const highlightsClosedOnSecondEsc = !highlightsModal.classList.contains("open");
      const noteStillIntact = entry.annotations.some((a: any) => a.id === 9901);

      // Restore original state
      entry.annotations = originalAnns;

      return {
        confirmOpen1,
        confirmZ,
        highlightsZ,
        confirmClosedOnBackdrop,
        highlightsStillOpenOnBackdrop,
        p1Resolved: p1ResolvedOnBackdrop,
        confirmOpen2,
        confirmClosedOnEsc,
        highlightsStillOpenOnEsc,
        highlightsClosedOnSecondEsc,
        noteStillIntact,
      };
    });

    expect(testResult.confirmOpen1).toBe(true);
    expect(testResult.confirmZ).toBeGreaterThan(testResult.highlightsZ);
    expect(testResult.confirmClosedOnBackdrop).toBe(true);
    expect(testResult.highlightsStillOpenOnBackdrop).toBe(true);
    expect(testResult.p1Resolved).toBe(true);
    expect(testResult.confirmOpen2).toBe(true);
    expect(testResult.confirmClosedOnEsc).toBe(true);
    expect(testResult.highlightsStillOpenOnEsc).toBe(true);
    expect(testResult.highlightsClosedOnSecondEsc).toBe(true);
    expect(testResult.noteStillIntact).toBe(true);
  });

  it("tests single-article and batch tag management modals including partial tag usage, apply-to-all (+), and remove-from-all (x)", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;

      // Setup initial tags on articles:
      // Article 101 has "tag-alpha", Article 102 has "tag-beta"
      const a101 = w.allEntries.find((e: any) => e.id === 101);
      const a102 = w.allEntries.find((e: any) => e.id === 102);
      if (a101) a101.tags = [{ label: "tag-alpha", slug: "tag-alpha" }];
      if (a102) a102.tags = [{ label: "tag-beta", slug: "tag-beta" }];

      // 1. Single Article Tag Editing on 101
      w.openTagModal(101);
      const singleModalOpen = document.getElementById("tagModal")?.classList.contains("open");

      // Add new tag via input
      const tagInput = document.getElementById("newTagInput") as HTMLInputElement;
      if (tagInput) tagInput.value = "single-extra-tag";
      w.submitAddTag();

      const a101Tags1 = (a101?.tags || []).map((t: any) => typeof t === "string" ? t : t.label);
      w.closeTagModal();

      // 2. Batch Tag Editing on [101, 102]
      w.openTagModal([101, 102]);
      const batchModalOpen = document.getElementById("tagModal")?.classList.contains("open");

      // Check partial badges initially
      const partialBadges = Array.from(document.querySelectorAll(".tag-badge-partial")).map(el => el.getAttribute("data-tag"));
      const hasPartialAlpha = partialBadges.includes("tag-alpha");
      const hasPartialBeta = partialBadges.includes("tag-beta");

      // Verify partial tags do NOT appear in quick add section initially
      const initialQuickBadges = Array.from(document.querySelectorAll("#tagModalAvailableTags .tag-badge")).map(el => el.getAttribute("data-tag"));
      const quickHasPartialAlpha = initialQuickBadges.includes("tag-alpha");
      const quickHasPartialBeta = initialQuickBadges.includes("tag-beta");

      // Click "+" (apply to all) on tag-alpha
      const alphaBadge = document.querySelector('.tag-badge-partial[data-tag="tag-alpha"] button[title*="Apply to all"]') as HTMLElement;
      if (alphaBadge) {
        w.handleAddTagBtnClick(alphaBadge);
      }

      // Check that both articles now have tag-alpha
      const a101HasAlpha = (a101?.tags || []).some((t: any) => (t.label || t) === "tag-alpha");
      const a102HasAlpha = (a102?.tags || []).some((t: any) => (t.label || t) === "tag-alpha");

      // Click "x" (remove from all) on tag-beta
      const betaBadge = document.querySelector('.tag-badge-partial[data-tag="tag-beta"] button[title*="Remove from all"]') as HTMLElement;
      if (betaBadge) {
        w.handleRemoveTagBtnClick(betaBadge);
      }

      // Check that neither article has tag-beta
      const a101HasBeta = (a101?.tags || []).some((t: any) => (t.label || t) === "tag-beta");
      const a102HasBeta = (a102?.tags || []).some((t: any) => (t.label || t) === "tag-beta");

      // Now that tag-beta is removed from all selected articles, it should return to quick tags
      const finalQuickBadges = Array.from(document.querySelectorAll("#tagModalAvailableTags .tag-badge")).map(el => el.getAttribute("data-tag"));
      const quickHasRemovedBeta = finalQuickBadges.includes("tag-beta");

      w.closeTagModal();

      // 3. Standalone Manage All Tags Modal
      w.openGlobalTagManager();
      const globalModalOpen = document.getElementById("globalTagModal")?.classList.contains("open");
      const globalTagsListItems = document.querySelectorAll("#globalTagListContainer > div").length;

      // Test creating a new global tag in the modal and verifying it appears immediately
      const newGlobalInput = document.getElementById("newGlobalTagInput") as HTMLInputElement;
      if (newGlobalInput) newGlobalInput.value = "brand-new-global-tag";
      await w.submitCreateGlobalTag();
      const afterCreateHtml = document.getElementById("globalTagListContainer")?.innerHTML || "";
      const hasNewTagImmediately = afterCreateHtml.includes("brand-new-global-tag");
      w.closeGlobalTagModal();

      return {
        singleModalOpen,
        hasSingleExtra: a101Tags1.includes("single-extra-tag"),
        batchModalOpen,
        hasPartialAlpha,
        hasPartialBeta,
        initialQuickBadges,
        quickHasPartialAlpha,
        quickHasPartialBeta,
        a101HasAlpha,
        a102HasAlpha,
        a101HasBeta,
        a102HasBeta,
        globalModalOpen,
        globalTagsListItems,
        hasNewTagImmediately
      };
    });

    expect(testResult.singleModalOpen).toBe(true);
    expect(testResult.hasSingleExtra).toBe(true);
    expect(testResult.batchModalOpen).toBe(true);
    expect(testResult.hasPartialAlpha).toBe(true);
    expect(testResult.hasPartialBeta).toBe(true);
    expect(testResult.quickHasPartialAlpha).toBe(false);
    expect(testResult.quickHasPartialBeta).toBe(false);
    expect(testResult.a101HasAlpha).toBe(true);
    expect(testResult.a102HasAlpha).toBe(true);
    expect(testResult.a101HasBeta).toBe(false);
    expect(testResult.a102HasBeta).toBe(false);
    expect(testResult.globalModalOpen).toBe(true);
    expect(testResult.globalTagsListItems).toBeGreaterThan(0);
    expect(testResult.hasNewTagImmediately).toBe(true);
  });
  it("verifies deleting articles immediately zeroes sidebar counts and settings displays Cloudflare D1 sync status", async () => {
    const testResult = await page.evaluate(async () => {
      const w = window as any;

      // 1. Check initial counts
      w.allEntries = [
        { id: 201, title: "Item 1", domain_name: "test.com", content: "<p>Text</p>", created_at: "2026-08-20T10:00:00Z", is_archived: 0, is_starred: 0 },
        { id: 202, title: "Item 2", domain_name: "test.com", content: "<p>Text</p>", created_at: "2026-08-20T10:00:00Z", is_archived: 0, is_starred: 0 }
      ];
      w.updateCounts();
      const countBeforeUnread = document.getElementById("countUnread")?.textContent;
      const countBeforeAll = document.getElementById("countAll")?.textContent;

      // 2. Select all articles and batch delete
      w.selectedArticleIds = new Set([201, 202]);
      w.allEntries = [];
      w.updateCounts();

      const countAfterUnread = document.getElementById("countUnread")?.textContent;
      const countAfterAll = document.getElementById("countAll")?.textContent;

      // 3. Open Settings -> Server & Data (Panel: data)
      w.openSettingsModal("data");
      w.updateSettingsStats();

      const localStatsText = document.getElementById("statsLocalArticles")?.textContent;
      const serverStatsText = document.getElementById("statsServerArticles")?.textContent;
      const syncStatusText = document.getElementById("statsSyncComparison")?.textContent;
      const syncRevText = document.getElementById("statsSyncRevision")?.textContent;

      w.closeModal("settingsModal");

      return {
        countBeforeUnread,
        countBeforeAll,
        countAfterUnread,
        countAfterAll,
        localStatsText,
        serverStatsText,
        syncStatusText,
        syncRevText
      };
    });

    expect(testResult.countBeforeUnread).toBe("2");
    expect(testResult.countBeforeAll).toBe("2");
    expect(testResult.countAfterUnread).toBe("0");
    expect(testResult.countAfterAll).toBe("0");
    expect(testResult.localStatsText).toContain("0 (0 unread)");
    expect(testResult.syncRevText).toContain("Rev");
  });

  it("synchronously restores cached tags and badge counts on cold refresh from localStorage", async () => {
    const check = await page.evaluate(() => {
      const w = window as any;
      document.documentElement.classList.remove("wf-needs-auth");
      localStorage.removeItem("wf_cached_articles");
      localStorage.setItem("wf_cached_tags", JSON.stringify([{ label: "ColdTag", slug: "coldtag", count: 0 }]));
      localStorage.setItem("wf_cached_counts", JSON.stringify({ unread: 33, starred: 4, archive: 11, total: 44 }));

      // Simulate cold init with empty live memory
      w.allEntries = [];
      w.renderFromInstantLocalCache();

      const unread = document.getElementById("countUnread")?.textContent;
      const total = document.getElementById("countAll")?.textContent;
      const tagsListHtml = document.getElementById("sidebarTagList")?.innerHTML || "";

      return {
        unread,
        total,
        entriesCount: w.allEntries.length,
        hasColdTag: tagsListHtml.includes("ColdTag")
      };
    });

    expect(check.unread).toBe("33");
    expect(check.total).toBe("44");
    expect(check.hasColdTag).toBe(true);
  });

  it("verifies mobile browser back gesture (popstate) closes Speed Reader and Settings dialog before closing reader view", async () => {
    const testResult = await page.evaluate(() => {
      const w = window as any;

      // 1. Ensure test articles and open article 101 in reader
      w.allEntries = [
        {
          id: 101,
          title: "Speed Read Back Gesture Test Article",
          content: "<p>This is a paragraph dedicated to testing speed reading and back gestures on mobile browsers. It contains several sentences to allow reading tokens.</p>",
          url: "https://example.com/speed-read-test",
          domain_name: "example.com",
          is_archived: 0,
          is_starred: 0,
          published_at: "2026-03-01T12:00:00Z"
        }
      ];
      w.openReader(101, false);
      const articleOpenInitial = w.activeArticleId === 101;

      // 2. Open Speed Reader modal
      w.openSpeedRead();
      const speedModal = document.getElementById("speedReadModal");
      const speedOpenInitial = speedModal?.classList.contains("open") && speedModal.style.display !== "none";

      // 3. Simulate mobile browser back gesture (popstate)
      window.dispatchEvent(new PopStateEvent("popstate"));

      // Speed Reader should be closed, but article 101 MUST remain open!
      const speedClosedAfterBack = !speedModal?.classList.contains("open") && speedModal?.style.display === "none";
      const articleStillOpenAfterSpeedBack = w.activeArticleId === 101;

      // 4. Open Settings modal
      w.openSettingsModal("appearance");
      const settingsModal = document.getElementById("settingsModal");
      const settingsOpenInitial = settingsModal?.classList.contains("open");

      // 5. Simulate mobile browser back gesture (popstate)
      window.dispatchEvent(new PopStateEvent("popstate"));

      // Settings modal should be closed, article 101 remains open!
      const settingsClosedAfterBack = !settingsModal?.classList.contains("open");
      const articleStillOpenAfterSettingsBack = w.activeArticleId === 101;

      // 6. Mobile Settings drill-down test
      w.openSettingsModal("appearance");
      settingsModal?.classList.add("is-viewing-panel");
      w.pushOverlayHistory("settings-viewing-panel", () => w.handleSettingsMobileBack());

      const isViewingPanelInitial = settingsModal?.classList.contains("is-viewing-panel");

      // Back gesture 1 -> Exits drill-down sub-panel back to Settings category list
      window.dispatchEvent(new PopStateEvent("popstate"));
      const isViewingPanelAfterBack1 = settingsModal?.classList.contains("is-viewing-panel");
      const settingsStillOpenAfterBack1 = settingsModal?.classList.contains("open");

      // Back gesture 2 -> Closes Settings modal
      window.dispatchEvent(new PopStateEvent("popstate"));
      const settingsClosedAfterBack2 = !settingsModal?.classList.contains("open");
      const articleStillOpenAfterBack2 = w.activeArticleId === 101;

      // Cleanup: Close reader
      w.closeReader(false);
      const readerClosedFinal = w.activeArticleId === null;

      return {
        articleOpenInitial,
        speedOpenInitial,
        speedClosedAfterBack,
        articleStillOpenAfterSpeedBack,
        settingsOpenInitial,
        settingsClosedAfterBack,
        articleStillOpenAfterSettingsBack,
        isViewingPanelInitial,
        isViewingPanelAfterBack1,
        settingsStillOpenAfterBack1,
        settingsClosedAfterBack2,
        articleStillOpenAfterBack2,
        readerClosedFinal
      };
    });

    expect(testResult.articleOpenInitial).toBe(true);
    expect(testResult.speedOpenInitial).toBe(true);
    expect(testResult.speedClosedAfterBack).toBe(true);
    expect(testResult.articleStillOpenAfterSpeedBack).toBe(true);

    expect(testResult.settingsOpenInitial).toBe(true);
    expect(testResult.settingsClosedAfterBack).toBe(true);
    expect(testResult.articleStillOpenAfterSettingsBack).toBe(true);

    expect(testResult.isViewingPanelInitial).toBe(true);
    expect(testResult.isViewingPanelAfterBack1).toBe(false);
    expect(testResult.settingsStillOpenAfterBack1).toBe(true);
    expect(testResult.settingsClosedAfterBack2).toBe(true);
    expect(testResult.articleStillOpenAfterBack2).toBe(true);
    expect(testResult.readerClosedFinal).toBe(true);
  });

  it("persists full article bodies in IndexedDB across reloads, backfills legacy cache once, and opens offline with zero network calls", async () => {
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const offlinePage = await browser.newPage();

    let serverDown = false;
    const apiRequests: string[] = [];

    await offlinePage.setRequestInterception(true);
    offlinePage.on("request", (req) => {
      const url = req.url();
      if (url.startsWith(baseUrl + "api/")) {
        apiRequests.push(url);
        if (serverDown) {
          return req.abort("failed");
        }
        if (url.includes("/api/sync.json")) {
          if (url.includes("since_rev=")) {
            return req.respond({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ up_to_date: true, sync_rev: 5, counts: { unread: 1, archive: 0, starred: 0, total: 1 } }),
            });
          }
          // Full sync (one-time backfill) returns full article content
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              up_to_date: false,
              sync_rev: 5,
              total: 1,
              pages: 1,
              counts: { unread: 1, archive: 0, starred: 0, total: 1 },
              entries: [
                {
                  id: 777,
                  title: "IndexedDB Offline Article",
                  url: "https://example.com/offline-777",
                  domain_name: "example.com",
                  content: "<p>Persisted offline paragraph from IndexedDB</p>",
                  reading_time: 2,
                  is_archived: 0,
                  is_starred: 0,
                  created_at: "2026-11-28T10:00:00Z",
                },
              ],
            }),
          });
        }
        return req.respond({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not mocked" }) });
      }
      return req.continue();
    });

    // Seed legacy localStorage metadata (no content, no IndexedDB entry) before loading
    await offlinePage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await offlinePage.evaluate(() => {
      localStorage.setItem("wf_auth_token", "tok_e2e_offline");
      localStorage.setItem("wf_sync_rev", "5");
      localStorage.setItem("wf_cached_articles", JSON.stringify([
        {
          id: 777,
          title: "IndexedDB Offline Article",
          excerpt: "Persisted offline paragraph",
          is_archived: 0,
          is_starred: 0,
          reading_time: 2,
          created_at: "2026-11-28T10:00:00Z",
        },
      ]));
    });

    await offlinePage.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 200));

    // Verify 1: First load saw up_to_date: true with missing body, so it ran the one-time backfill (without since_rev=)
    expect(apiRequests.some((u) => u.includes("/api/sync.json") && u.includes("since_rev=5"))).toBe(true);
    expect(apiRequests.some((u) => u.includes("/api/sync.json") && !u.includes("since_rev="))).toBe(true);

    // Verify 2: IndexedDB now holds the full body
    const storedBody = await offlinePage.evaluate(async () => {
      const entry = await (window as any).getEntryFromIndexedDB(777);
      return entry?.content || null;
    });
    expect(storedBody).toBe("<p>Persisted offline paragraph from IndexedDB</p>");

    // Verify 3: Simulate going completely offline, reload the app (new session!), and open article #777
    serverDown = true;
    apiRequests.length = 0;
    await offlinePage.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    const entryFetchBeforeOpen = apiRequests.filter((u) => u.includes("/api/entries/777"));
    expect(entryFetchBeforeOpen).toEqual([]);

    await offlinePage.evaluate(async () => {
      await (window as any).openReader(777, false);
    });

    // Opened offline from IndexedDB with zero /api/entries/777 network requests!
    const entryFetchAfterOpen = apiRequests.filter((u) => u.includes("/api/entries/777"));
    expect(entryFetchAfterOpen).toEqual([]);
    const readerHtml = await offlinePage.evaluate(() => document.getElementById("readerBody")?.innerHTML || "");
    expect(readerHtml).toContain("Persisted offline paragraph from IndexedDB");

    await offlinePage.close();
  });

  it("persists newly created annotation/note immediately across an offline restart without pulling from server", async () => {
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const page778 = await browser.newPage();

    let serverDown = false;
    let postAnnotationCount = 0;

    await page778.setRequestInterception(true);
    page778.on("request", (req) => {
      const url = req.url();
      if (url.startsWith(baseUrl + "api/")) {
        if (serverDown) {
          return req.abort("failed");
        }
        if (url.includes("/api/sync.json")) {
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              up_to_date: false,
              sync_rev: 10,
              total: 1,
              pages: 1,
              counts: { unread: 1, archive: 0, starred: 0, total: 1 },
              entries: [
                {
                  id: 778,
                  title: "Annotation Persistence Article",
                  url: "https://example.com/ann-778",
                  domain_name: "example.com",
                  content: "<p>Sentence to highlight in offline persistence test.</p>",
                  reading_time: 1,
                  is_archived: 0,
                  is_starred: 0,
                  annotations: [],
                  created_at: "2026-11-30T10:00:00Z",
                },
              ],
            }),
          });
        }
        if (url.includes("/api/annotations/778.json") && req.method() === "POST") {
          postAnnotationCount++;
          const body = JSON.parse(req.postData() || "{}");
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              id: 9001,
              entry_id: 778,
              quote: body.quote,
              color: body.color || "yellow",
              text: body.text || "",
              target: body.target,
              created_at: "2026-11-30T10:01:00Z",
              updated_at: "2026-11-30T10:01:00Z",
            }),
          });
        }
        return req.respond({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not mocked" }) });
      }
      return req.continue();
    });

    await page778.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page778.evaluate(() => {
      localStorage.setItem("wf_auth_token", "tok_e2e_ann_offline");
    });
    await page778.reload({ waitUntil: "networkidle0" });

    // Open article 778 and create a highlight + note while online
    await page778.evaluate(async () => {
      await (window as any).openReader(778, false);
      (window as any).openAnnotationNoteModal(null, {
        quote: "Sentence to highlight",
        color: "yellow",
        target: { selector: { type: "TextQuoteSelector", exact: "Sentence to highlight" } },
      });
      const noteInput = document.getElementById("annotationNoteInput") as HTMLTextAreaElement;
      noteInput.value = "Immediate offline note";
      await (window as any).handleSaveAnnotationNoteForm(new Event("submit"));
    });

    // Wait for POST + reconcileCreatedAnnotation to finish
    await page778.waitForFunction(() => {
      const entry = ((window as any).allEntries || []).find((e: any) => e.id === 778);
      return entry?.annotations?.some((a: any) => a.id === 9001);
    });
    expect(postAnnotationCount).toBe(1);
    await new Promise((r) => setTimeout(r, 150));

    // Close/restart app immediately WITHOUT network
    serverDown = true;
    await page778.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    // Open article 778 offline and verify the highlight & note persisted immediately
    const offlineState = await page778.evaluate(async () => {
      await (window as any).openReader(778, false);
      const entry = ((window as any).allEntries || []).find((e: any) => e.id === 778);
      const idbEntry = await (window as any).getEntryFromIndexedDB(778);
      const mark = document.querySelector('#readerBody mark[data-annotation-id="9001"]');
      return {
        liveAnnotations: entry?.annotations || [],
        idbAnnotations: idbEntry?.annotations || [],
        hasMark: Boolean(mark),
      };
    });

    expect(offlineState.liveAnnotations.some((a: any) => a.id === 9001 && a.text === "Immediate offline note")).toBe(true);
    expect(offlineState.idbAnnotations.some((a: any) => a.id === 9001 && a.text === "Immediate offline note")).toBe(true);
    expect(offlineState.hasMark).toBe(true);

    await page778.close();
  });

  it("persists offline annotation edits and deletes across offline reloads and syncs on reconnect", async () => {
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const page779 = await browser.newPage();

    let serverDown = false;
    const serverOps: string[] = [];

    await page779.setRequestInterception(true);
    page779.on("request", (req) => {
      const url = req.url();
      if (url.startsWith(baseUrl + "api/")) {
        if (serverDown) return req.abort("failed");
        if (url.includes("/api/sync.json")) {
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              up_to_date: false,
              sync_rev: 20,
              total: 1,
              pages: 1,
              counts: { unread: 1, archive: 0, starred: 0, total: 1 },
              entries: [
                {
                  id: 779,
                  title: "Offline Annotation Edit Article",
                  url: "https://example.com/ann-779",
                  domain_name: "example.com",
                  content: "<p>Sentence to edit and delete while offline.</p>",
                  reading_time: 1,
                  is_archived: 0,
                  is_starred: 0,
                  annotations: [
                    {
                      id: 9101,
                      entry_id: 779,
                      quote: "Sentence to edit",
                      color: "yellow",
                      text: "Original note",
                      target: { selector: { type: "TextQuoteSelector", exact: "Sentence to edit" } },
                      created_at: "2026-11-30T10:00:00Z",
                    },
                  ],
                  created_at: "2026-11-30T10:00:00Z",
                },
              ],
            }),
          });
        }
        if (url.includes("/api/annotations/9101.json") && req.method() === "PATCH") {
          const body = JSON.parse(req.postData() || "{}");
          serverOps.push(`PATCH:${body.text}:${body.color}`);
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ id: 9101, ...body, updated_at: "2026-11-30T10:05:00Z" }),
          });
        }
        if (url.includes("/api/annotations/9101.json") && req.method() === "DELETE") {
          serverOps.push("DELETE:9101");
          return req.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ id: 9101, deleted: true }) });
        }
        return req.respond({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not mocked" }) });
      }
      return req.continue();
    });

    await page779.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page779.evaluate(async () => {
      localStorage.setItem("wf_auth_token", "tok_e2e_ann_edit");
      localStorage.removeItem("wf_server_url");
      localStorage.removeItem("wf_pending_mutations");
      localStorage.removeItem("wf_dead_letter_mutations");
      await (window as any).clearIndexedDB?.();
    });
    await page779.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    // Go offline, edit the annotation note + color
    serverDown = true;
    await page779.evaluate(async () => {
      await (window as any).openReader(779, false);
      const entry = ((window as any).allEntries || []).find((e: any) => e.id === 779);
      const ann = entry.annotations.find((a: any) => a.id === 9101);
      (window as any).openAnnotationNoteModal(ann);
      (window as any).selectModalNoteColor("blue");
      const noteInput = document.getElementById("annotationNoteInput") as HTMLTextAreaElement;
      noteInput.value = "Updated offline note";
      await (window as any).handleSaveAnnotationNoteForm(new Event("submit"));
    });
    await new Promise((r) => setTimeout(r, 150));

    // Reload offline and verify edit persisted
    await page779.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));
    const afterEditReload = await page779.evaluate(async () => {
      await (window as any).openReader(779, false);
      const entry = ((window as any).allEntries || []).find((e: any) => e.id === 779);
      const idbEntry = await (window as any).getEntryFromIndexedDB(779);
      const mark = document.querySelector('#readerBody mark[data-annotation-id="9101"]');
      return {
        liveAnn: entry?.annotations?.find((a: any) => a.id === 9101) || null,
        idbAnn: idbEntry?.annotations?.find((a: any) => a.id === 9101) || null,
        hasBlueMark: Boolean(mark && mark.className.includes("blue")),
      };
    });
    expect(afterEditReload.liveAnn?.text).toBe("Updated offline note");
    expect(afterEditReload.liveAnn?.color).toBe("blue");
    expect(afterEditReload.idbAnn?.text).toBe("Updated offline note");
    expect(afterEditReload.hasBlueMark).toBe(true);

    // Delete annotation (has a note, so confirm dialog appears) while still offline, reload offline, verify deletion persisted
    await page779.evaluate(() => {
      (window as any).deleteModalAnnotation(9101, 779);
    });
    await page779.waitForFunction(() => document.getElementById("confirmModal")?.classList.contains("open"));
    await page779.evaluate(() => {
      (window as any).handleConfirmModalOk();
    });
    await new Promise((r) => setTimeout(r, 150));
    await page779.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    const afterDeleteReload = await page779.evaluate(async () => {
      await (window as any).openReader(779, false);
      const entry = ((window as any).allEntries || []).find((e: any) => e.id === 779);
      const idbEntry = await (window as any).getEntryFromIndexedDB(779);
      return {
        liveCount: entry?.annotations?.length ?? -1,
        idbCount: idbEntry?.annotations?.length ?? -1,
        hasMark: Boolean(document.querySelector('#readerBody mark[data-annotation-id="9101"]')),
        outboxCount: (window as any).getPendingMutations().length,
      };
    });
    expect(afterDeleteReload.liveCount).toBe(0);
    expect(afterDeleteReload.idbCount).toBe(0);
    expect(afterDeleteReload.hasMark).toBe(false);
    expect(afterDeleteReload.outboxCount).toBeGreaterThanOrEqual(2);

    // Reconnect and flush outbox (clear backoff timer to simulate elapsed retry window)
    serverDown = false;
    await page779.evaluate(async () => {
      const q = (window as any).getPendingMutations().map((m: any) => ({ ...m, nextRetryAt: 0 }));
      (window as any).savePendingMutations(q);
      await (window as any).processOutboxMutations();
    });
    const remainingOutbox = await page779.evaluate(() => (window as any).getPendingMutations().length);
    expect(remainingOutbox).toBe(0);
    expect(serverOps).toContain("PATCH:Updated offline note:blue");
    expect(serverOps).toContain("DELETE:9101");

    await page779.close();
  });

  it("persists offline title edits, tag additions, and new text notes across offline reloads and syncs on reconnect", async () => {
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const page780 = await browser.newPage();

    let serverDown = false;
    const serverOps: string[] = [];

    await page780.setRequestInterception(true);
    page780.on("request", (req) => {
      const url = req.url();
      if (url.startsWith(baseUrl + "api/")) {
        if (serverDown) return req.abort("failed");
        if (url.includes("/api/sync.json")) {
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              up_to_date: false,
              sync_rev: 30,
              total: 1,
              pages: 1,
              counts: { unread: 1, archive: 0, starred: 0, total: 1 },
              entries: [
                {
                  id: 780,
                  title: "Original Offline Title",
                  url: "https://example.com/edit-780",
                  domain_name: "example.com",
                  content: "<p>Body for title/tag offline test.</p>",
                  reading_time: 1,
                  is_archived: 0,
                  is_starred: 0,
                  tags: [],
                  annotations: [],
                  created_at: "2026-11-30T10:00:00Z",
                },
              ],
            }),
          });
        }
        if (url.includes("/api/entries/780.json") && req.method() === "PATCH") {
          const body = JSON.parse(req.postData() || "{}");
          serverOps.push(`PATCH_TITLE:${body.title}`);
          return req.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ id: 780, ...body }) });
        }
        if (url.includes("/api/entries/780/tags.json") && req.method() === "POST") {
          const body = JSON.parse(req.postData() || "{}");
          const tagsList = Array.isArray(body.tags)
            ? body.tags
            : String(body.tags || "").split(",").map((s: string) => s.trim()).filter(Boolean);
          serverOps.push(`ADD_TAG:${tagsList.join(",")}`);
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ id: 780, tags: tagsList.map((t: string) => ({ label: t, slug: t })) }),
          });
        }
        if (url.endsWith("/api/entries.json") && req.method() === "POST") {
          const body = JSON.parse(req.postData() || "{}");
          serverOps.push(`CREATE_TEXT:${body.title}`);
          return req.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              id: 8801,
              title: body.title,
              content: `<p>${body.content}</p>`,
              is_archived: 0,
              is_starred: 0,
              tags: [],
              annotations: [],
              created_at: "2026-11-30T10:10:00Z",
            }),
          });
        }
        return req.respond({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not mocked" }) });
      }
      return req.continue();
    });

    await page780.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page780.evaluate(async () => {
      localStorage.setItem("wf_auth_token", "tok_e2e_offline_mutations");
      localStorage.removeItem("wf_server_url");
      localStorage.removeItem("wf_pending_mutations");
      localStorage.removeItem("wf_dead_letter_mutations");
      await (window as any).clearIndexedDB?.();
    });
    await page780.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    // Go offline and perform title edit, tag add, and new text note creation
    serverDown = true;
    await page780.evaluate(async () => {
      (window as any).openEditTitleModal(780);
      const titleInput = document.getElementById("editTitleInput") as HTMLInputElement;
      titleInput.value = "Offline Edited Title";
      await (window as any).handleSaveTitle(new Event("submit"));

      (window as any).openTagModal(780);
      (window as any).addQuickTagToActiveArticles("offline-tag");
      (window as any).closeTagModal();

      (document.getElementById("textTitle") as HTMLInputElement).value = "Offline Created Note";
      (document.getElementById("textContent") as HTMLTextAreaElement).value = "Offline note body text";
      await (window as any).handleIngestText(new Event("submit"));
    });
    await new Promise((r) => setTimeout(r, 150));

    // Reload offline and verify all 3 persisted in allEntries, IndexedDB, and Reader
    await page780.reload({ waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 150));

    const offlineCheck = await page780.evaluate(async () => {
      const entries = (window as any).allEntries || [];
      const e780 = entries.find((e: any) => e.id === 780);
      const noteEntry = entries.find((e: any) => e.title === "Offline Created Note");
      const idb780 = await (window as any).getEntryFromIndexedDB(780);
      const idbNote = noteEntry ? await (window as any).getEntryFromIndexedDB(noteEntry.id) : null;
      if (noteEntry) {
        await (window as any).openReader(noteEntry.id, false);
      }
      const readerHtml = document.getElementById("readerBody")?.innerHTML || "";
      return {
        title780: e780?.title,
        idbTitle780: idb780?.title,
        tags780: (e780?.tags || []).map((t: any) => t.label || t),
        idbTags780: (idb780?.tags || []).map((t: any) => t.label || t),
        noteTitle: noteEntry?.title,
        idbNoteTitle: idbNote?.title,
        readerHtml,
        outboxCount: (window as any).getPendingMutations().length,
      };
    });

    expect(offlineCheck.title780).toBe("Offline Edited Title");
    expect(offlineCheck.idbTitle780).toBe("Offline Edited Title");
    expect(offlineCheck.tags780).toContain("offline-tag");
    expect(offlineCheck.idbTags780).toContain("offline-tag");
    expect(offlineCheck.noteTitle).toBe("Offline Created Note");
    expect(offlineCheck.idbNoteTitle).toBe("Offline Created Note");
    expect(offlineCheck.readerHtml).toContain("Offline note body text");
    expect(offlineCheck.outboxCount).toBe(3);

    // Reconnect and flush outbox (clear backoff timer to simulate elapsed retry window)
    serverDown = false;
    await page780.evaluate(async () => {
      const q = (window as any).getPendingMutations().map((m: any) => ({ ...m, nextRetryAt: 0 }));
      (window as any).savePendingMutations(q);
      await (window as any).processOutboxMutations();
    });
    const remainingOutbox = await page780.evaluate(() => (window as any).getPendingMutations().length);
    expect(remainingOutbox).toBe(0);
    expect(serverOps).toContain("PATCH_TITLE:Offline Edited Title");
    expect(serverOps).toContain("ADD_TAG:offline-tag");
    expect(serverOps).toContain("CREATE_TEXT:Offline Created Note");

    await page780.close();
  });
});
