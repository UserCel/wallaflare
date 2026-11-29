import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import app from '../index';
import { createMockD1Database } from './mock-db';
import { createEntry, getEntryById, getEntries } from '../db/queries';
import {
  OUTBOX_STORAGE_KEY,
  getPendingMutations,
  savePendingMutations,
  enqueueMutation,
  processOutboxMutations,
} from '../client/storage/outbox';

/**
 * Automated Offline Persistence & Sync Audit
 *
 * 1. Scans all client modules (`src/client/`) for mutating network requests
 *    (`POST`, `PUT`, `PATCH`, `DELETE`) and verifies every user-data mutation
 *    either goes through `outbox.ts` (`enqueueMutation`) or is explicitly
 *    justified as online-only (auth, admin, settings, server-only scrape/import).
 * 2. Exercises full offline-to-online round-trip sync against real Hono + MockD1:
 *    star, archive, title edit, bookmark, reading progress, tag add/remove,
 *    annotation create/patch/delete, manual text note, and URL creation.
 */

const INTENTIONALLY_ONLINE_ONLY_MUTATION_FILES = new Set([
  'src/client/sync/api.ts',          // Low-level fetch wrapper
  'src/client/sync/engine.ts',       // Delegates offline queuing to outbox.ts
  'src/client/modals/import.ts',     // Chunked library import (explicitly online bulk operation)
  'src/client/modals/settings.ts',   // Auth/admin/PAT/feed-token/WPM/DB-wipe settings
  'src/client/modals/tags.ts',       // Has enqueueMutation fallback on offline errors; rename/merge also hits server
  'src/client/extractor.ts',         // Live URL scraping (falls back to create_url in add-article.ts)
  'src/client/native/capacitor.ts',  // Delegates URL/note saving to saveArticleWithFallback / outbox
  'src/client/index.ts',             // Composition root (reload/site-cookies/entries wired to outbox)
]);

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('Automated Offline Mutation & Sync Audit', () => {
  it('ensures every modular client feature performing user-data mutations supports offline outbox queuing', () => {
    const rootDir = path.resolve(__dirname, '..');
    const clientDir = path.join(rootDir, 'client');
    const files = collectTsFiles(clientDir);

    const missingOfflineSupport: string[] = [];

    for (const file of files) {
      const rel = path.relative(path.resolve(rootDir, '..'), file).replace(/\\/g, '/');
      if (rel === 'src/client/storage/outbox.ts') continue;
      if (INTENTIONALLY_ONLINE_ONLY_MUTATION_FILES.has(rel)) continue;

      const content = fs.readFileSync(file, 'utf8');
      const hasDirectMutatingFetch =
        /(?:authFetch|fetch)\s*\([^)]*,\s*\{[\s\S]{0,250}method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/i.test(content);

      if (hasDirectMutatingFetch && !content.includes('enqueueMutation')) {
        missingOfflineSupport.push(rel);
      }
    }

    expect(
      missingOfflineSupport,
      `Client modules performing mutating requests without enqueueMutation offline fallback:\n${missingOfflineSupport.join('\n')}`
    ).toEqual([]);
  });

  describe('Offline-to-Online Round-Trip Sync Integration (Hono + MockD1)', () => {
    const SECRET = 'offline-sync-audit-secret';
    let mockDb: any;
    let env: any;
    let accessToken: string;
    let isOffline: boolean;
    const originalWindow = (globalThis as any).window;
    const originalLocalStorage = (globalThis as any).localStorage;
    const originalFetch = (globalThis as any).fetch;

    beforeEach(async () => {
      mockDb = createMockD1Database();
      env = { DB: mockDb, AUTH_TOKEN: SECRET };
      isOffline = false;

      await createEntry(mockDb, {
        url: 'https://example.com/offline-sync-article',
        title: 'Initial Title',
        content: '<p>Paragraph one for offline highlight and note testing.</p>',
        domain_name: 'example.com',
        reading_time: 4,
      });

      const loginRes = await app.request('/oauth/v2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'password', username: 'wallaflare', password: SECRET }),
      }, env);
      accessToken = (await loginRes.json<any>()).access_token;

      const storageMap = new Map<string, string>();
      const ls = {
        getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
        setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
        removeItem: (k: string) => { storageMap.delete(k); },
        clear: () => { storageMap.clear(); },
      };
      ls.setItem('wf_auth_token', accessToken);

      const routedFetch = async (input: any, init: any = {}) => {
        if (isOffline) {
          throw new Error('NetworkError: offline');
        }
        const url = String(input);
        const pathOnly = url.startsWith('http') ? new URL(url).pathname + new URL(url).search : url;
        return app.request(pathOnly, init, env);
      };

      (globalThis as any).localStorage = ls;
      (globalThis as any).fetch = routedFetch;
      (globalThis as any).window = {
        localStorage: ls,
        fetch: routedFetch,
        location: { origin: 'https://wallaflare.example.com' },
        allEntries: [
          {
            id: 1,
            title: 'Initial Title',
            is_archived: 0,
            is_starred: 0,
            annotations: [{ id: 'tmp_ann_1', quote: 'Paragraph one', color: 'yellow', text: '' }],
          },
        ],
      };
    });

    afterEach(() => {
      (globalThis as any).window = originalWindow;
      (globalThis as any).localStorage = originalLocalStorage;
      (globalThis as any).fetch = originalFetch;
      vi.restoreAllMocks();
    });

    it('queues all offline mutations (entries, tags, annotations/notes, progress, new notes/URLs) and syncs them cleanly on reconnect', async () => {
      // 1. Go offline and perform every type of mutation
      isOffline = true;

      enqueueMutation('toggle_star', { id: 1, is_starred: 1 });
      enqueueMutation('toggle_archive', { id: 1, is_archived: 1 });
      enqueueMutation('edit_title', { id: 1, title: 'Updated Offline Title' });
      enqueueMutation('set_bookmark', { id: 1, bookmark: { position: 0.42, quote: 'Paragraph one' } });
      enqueueMutation('set_reading_progress', { id: 1, reading_progress: 0.25 });
      enqueueMutation('set_reading_progress', { id: 1, reading_progress: 0.65 }); // should coalesce
      enqueueMutation('add_tag', { id: 1, tag: 'offline-tag' });
      enqueueMutation('create_annotation', {
        entryId: 1,
        tempId: 'tmp_ann_1',
        quote: 'Paragraph one',
        color: 'yellow',
        text: '',
        target: { selector: { type: 'TextQuoteSelector', exact: 'Paragraph one' } },
      });
      enqueueMutation('patch_annotation', {
        id: 'tmp_ann_1',
        patch: { text: 'Added note while offline', color: 'blue' },
      });
      // Create & delete a second temporary annotation while offline — should cancel out with zero server calls
      enqueueMutation('create_annotation', {
        entryId: 1,
        tempId: 'tmp_ann_cancel',
        quote: 'testing',
        color: 'green',
        text: '',
        target: {},
      });
      enqueueMutation('delete_annotation', { id: 'tmp_ann_cancel' });
      enqueueMutation('create_text', {
        localId: -999,
        title: 'Offline Written Note',
        content: 'Note body written without network',
        tags: 'notes',
      });
      enqueueMutation('create_url', {
        url: 'https://example.com/queued-offline-url',
        title: 'Queued URL',
      });

      // Verify pending queue persisted in localStorage
      const queued = getPendingMutations();
      expect(queued.length).toBe(10); // 12 ops - 1 coalesced progress - 2 cancelled create/delete + 0 = 10
      expect(queued.some((m) => m.action === 'create_annotation' && m.payload.tempId === 'tmp_ann_cancel')).toBe(false);
      expect(JSON.parse((globalThis as any).localStorage.getItem(OUTBOX_STORAGE_KEY) || '[]').length).toBe(10);

      // Wait briefly for offline flush attempt to back off without losing any mutations
      await new Promise((r) => setTimeout(r, 30));
      expect(getPendingMutations().length).toBe(10);

      // Clear nextRetryAt to simulate reconnect / online event trigger
      const resetBackoff = getPendingMutations().map((m) => ({ ...m, nextRetryAt: 0 }));
      savePendingMutations(resetBackoff);

      // 2. Come back online and flush outbox against real Hono + MockD1
      isOffline = false;
      await processOutboxMutations();

      expect(getPendingMutations()).toEqual([]);

      // 3. Verify all changes reached D1 cleanly
      const updatedEntry = await getEntryById(mockDb, 1);
      expect(updatedEntry).toBeTruthy();
      expect(updatedEntry!.is_starred).toBe(1);
      expect(updatedEntry!.is_archived).toBe(1);
      expect(updatedEntry!.title).toBe('Updated Offline Title');
      expect(updatedEntry!.reading_progress).toBeCloseTo(0.65, 2);
      expect(updatedEntry!.bookmark).toContain('0.42');

      const allAfter = await getEntries(mockDb, { page: 1, perPage: 20 });
      expect(allAfter.entries.length).toBe(3); // original #1 + Offline Written Note + Queued URL

      const syncedEntry1 = allAfter.entries.find((e) => e.id === 1) as any;
      expect(syncedEntry1.tags.map((t: any) => t.slug)).toContain('offline-tag');
      expect(syncedEntry1.annotations.length).toBe(1);
      expect(syncedEntry1.annotations[0].text).toBe('Added note while offline');
      expect(syncedEntry1.annotations[0].color).toBe('blue');

      const noteEntry = allAfter.entries.find((e) => e.title === 'Offline Written Note');
      expect(noteEntry).toBeTruthy();
      expect(noteEntry!.content).toContain('Note body written without network');

      const urlEntry = allAfter.entries.find((e) => e.url === 'https://example.com/queued-offline-url');
      expect(urlEntry).toBeTruthy();
    });
  });
});
