import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index';
import { createMockD1Database } from './mock-db';
import {
  __resetSchemaCacheForTests,
  createAnnotation,
  createEntry,
  getConfig,
  setFeedToken,
  sha1Hex,
  verifyMasterPassword,
} from '../db/queries';
import { processOutboxMutations, enqueueMutation, savePendingMutations, getPendingMutations } from '../client/storage/outbox';

describe('Systematic Hardening Regressions (Phases 1–3)', () => {
  let mockDb: any;

  beforeEach(() => {
    mockDb = createMockD1Database();
  });

  it('preserves older same-day OAuth tokens while pruning <2-minute probe tokens', async () => {
    const SECRET = 'oauth-prune-secret';
    const env = { DB: mockDb, AUTH_TOKEN: SECRET };
    const tenMinAgoIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const tenSecAgoIso = new Date(Date.now() - 10_000).toISOString();

    await mockDb.prepare(
      'INSERT INTO api_tokens (token_hash, token_prefix, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('older_hash_123', 'wfl_tok_older...', 'Wallabag Android App', tenMinAgoIso, null).run();

    await mockDb.prepare(
      'INSERT INTO api_tokens (token_hash, token_prefix, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('probe_hash_123', 'wfl_tok_probe...', 'Wallabag Android App', tenSecAgoIso, null).run();

    // OAuth exchange prunes <2m probe_hash_123 while preserving 10m-old older_hash_123
    const permRes = await app.request('/oauth/v2/token', {
      method: 'POST',
      headers: { 'User-Agent': 'okhttp/4.9.2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'password', username: 'wallaflare', password: SECRET }),
    }, env);
    expect(permRes.status).toBe(200);

    const all = await mockDb.prepare('SELECT * FROM api_tokens').bind().all();
    const hashes = (all.results || []).map((t: any) => t.token_hash);
    expect(hashes).toContain('older_hash_123');
    expect(hashes).not.toContain('probe_hash_123');
    expect((all.results || []).length).toBe(3);
  });

  it('supports PATCH /api/tags/:idOrLabel.json and outbox rename_global_tag', async () => {
    const env = { DB: mockDb };
    const created = await createEntry(mockDb, {
      url: 'https://example.com/tag-rename',
      title: 'Tag Rename Article',
      content: '<p>Body</p>',
      tags: ['old-label'],
    });
    expect(created.id).toBeGreaterThan(0);

    // Rename by label/slug
    const patchByLabel = await app.request('/api/tags/old-label.json', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'renamed-label' }),
    }, env);
    expect(patchByLabel.status).toBe(200);
    const json1 = await patchByLabel.json() as any;
    expect(json1.success).toBe(true);
    expect(json1.tag.slug).toBe('renamed-label');

    // Rename via outbox mutation
    const origLs = (globalThis as any).localStorage;
    const origFetch = (globalThis as any).fetch;
    const origWin = (globalThis as any).window;
    const store = new Map<string, string>();
    const ls = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    };
    const routedFetch = async (input: any, init: any = {}) => {
      const u = String(input);
      const pathOnly = u.startsWith('http') ? new URL(u).pathname + new URL(u).search : u;
      return app.request(pathOnly, init, env);
    };
    (globalThis as any).localStorage = ls;
    (globalThis as any).window = { localStorage: ls, fetch: routedFetch, location: { origin: 'https://wallaflare.example.com' } };
    (globalThis as any).fetch = routedFetch;

    try {
      enqueueMutation('rename_global_tag', { oldTag: 'renamed-label', newTag: 'final-label' });
      await new Promise(r => setTimeout(r, 30));
      savePendingMutations(getPendingMutations().map(m => ({ ...m, nextRetryAt: 0 })));
      await processOutboxMutations();
      expect(getPendingMutations()).toEqual([]);

      const tagsRes = await app.request('/api/tags.json', {}, env);
      const tagsList = await tagsRes.json() as any[];
      expect(tagsList.some(t => t.slug === 'final-label')).toBe(true);
    } finally {
      (globalThis as any).localStorage = origLs;
      (globalThis as any).fetch = origFetch;
      (globalThis as any).window = origWin;
    }
  });

  it('createAnnotation returns synthesized TextQuoteSelector in target', async () => {
    const entry = await createEntry(mockDb, {
      url: 'https://example.com/ann-target',
      title: 'Ann Target',
      content: '<p>Hello world</p>',
    });
    const ann = await createAnnotation(mockDb, entry.id, {
      quote: 'Hello world',
      color: 'yellow',
    });
    expect(ann.target).toEqual({
      selector: { type: 'TextQuoteSelector', exact: 'Hello world' },
    });
  });

  it('duplicate POST /api/entries with tags returns updated tags', async () => {
    const env = { DB: mockDb };
    await createEntry(mockDb, {
      url: 'https://example.com/dup-tags',
      title: 'Dup Tags',
      content: '<p>Content</p>',
      tags: ['initial-tag'],
    });
    const res = await app.request('/api/entries.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/dup-tags', tags: 'added-tag' }),
    }, env);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.already_exists).toBe(true);
    const slugs = (data.tags || []).map((t: any) => t.slug);
    expect(slugs).toContain('initial-tag');
    expect(slugs).toContain('added-tag');
  });

  it('reports has_read_token: true when only D1 feed_token is configured', async () => {
    const env = { DB: mockDb };
    await setFeedToken(mockDb, 'wf_custom_feed_token_1');
    const infoRes = await app.request('/api/info', {}, env);
    expect((await infoRes.json() as any).has_read_token).toBe(true);
    const verRes = await app.request('/api/app/version.json', {}, env);
    expect((await verRes.json() as any).has_read_token).toBe(true);
    const syncRes = await app.request('/api/sync.json', {}, env);
    expect((await syncRes.json() as any).has_read_token).toBe(true);
  });

  it('omits site_cookies cookie_value in /api/sync.json unless include_cookies=1', async () => {
    const env = { DB: mockDb };
    await app.request('/api/site-cookies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'example.com', site_name: 'Example', cookie_value: 'sid=supersecret' }),
    }, env);

    const defaultSync = await app.request('/api/sync.json', {}, env);
    const defaultData = await defaultSync.json() as any;
    expect(defaultData.site_cookies[0]?.domain).toBe('example.com');
    expect(defaultData.site_cookies[0]?.cookie_value).toBeUndefined();

    const capSync = await app.request('/api/sync.json?include_cookies=1', {}, env);
    const capData = await capSync.json() as any;
    expect(capData.site_cookies[0]?.cookie_value).toBe('sid=supersecret');
  });

  it('rejects CLIENT_SECRET as master password and sets Secure cookie on https://', async () => {
    const env = { DB: mockDb, AUTH_TOKEN: 'real-master-pass', CLIENT_SECRET: 'public-client-secret' };
    const badCheck = await verifyMasterPassword(mockDb, env as any, 'public-client-secret');
    expect(badCheck.valid).toBe(false);

    const loginRes = await app.request('https://wallaflare.example.com/login_check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '_username=wallaflare&_password=real-master-pass',
    }, env);
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get('Set-Cookie')).toContain('; Secure');
  });

  it('resolves /api/entries/exists via indexed hashed_url for single and batch queries', async () => {
    const env = { DB: mockDb };
    const created = await createEntry(mockDb, {
      url: 'https://example.com/indexed-exists',
      title: 'Indexed Exists',
      content: '<p>Body</p>',
    });
    const hash = sha1Hex('https://example.com/indexed-exists');

    const singleRes = await app.request(`/api/entries/exists.json?url=${encodeURIComponent('https://example.com/indexed-exists')}&return_id=1`, {}, env);
    expect((await singleRes.json() as any).exists).toBe(created.id);

    const batchRes = await app.request(`/api/entries/exists.json?hashed_urls[]=${hash}&hashed_urls[]=0000000000000000000000000000000000000000&return_id=1`, {}, env);
    const batchData = await batchRes.json() as any;
    expect(batchData[hash]).toBe(created.id);
    expect(batchData['0000000000000000000000000000000000000000']).toBeNull();
  });

  it('POST /api/import/batch bumps sync_state.revision once per batch', async () => {
    const env = { DB: mockDb };
    const beforeSync = await (await app.request('/api/sync.json', {}, env)).json() as any;
    const beforeRev = beforeSync.sync_rev;

    const importRes = await app.request('/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            url: 'https://example.com/imp-1',
            title: 'Imp 1',
            content: '<p>One</p>',
            annotations: [{ quote: 'One', color: 'yellow' }],
          },
          {
            url: 'https://example.com/imp-2',
            title: 'Imp 2',
            content: '<p>Two</p>',
            annotations: [{ quote: 'Two', color: 'blue' }],
          },
        ],
      }),
    }, env);
    expect(importRes.status).toBe(200);
    const importData = await importRes.json() as any;
    expect(importData.imported).toBe(2);

    const afterSync = await (await app.request('/api/sync.json', {}, env)).json() as any;
    expect(afterSync.sync_rev).toBe(beforeRev + 1);
  });

  it('keeps OTA_VERSION synchronized between ota-meta, ota-bundle, and rendered dashboard HTML', async () => {
    const { OTA_VERSION: metaVer } = await import('../views/ota-meta');
    const { OTA_VERSION: bundleVer } = await import('../views/ota-bundle');
    const { renderDashboardHtml } = await import('../views/dashboard');
    expect(metaVer).toBe(bundleVer);
    const html = renderDashboardHtml('Wallaflare');
    expect(html).toContain(`window.WF_BUILD_VERSION = ${JSON.stringify(metaVer)};`);
  });

  it('upgrades a legacy v2 D1 database missing hashed_url and bookmark without throwing', async () => {
    const legacyDb = createMockD1Database();
    // Simulate a live v2 database before hashed_url/bookmark existed
    await legacyDb.prepare('DROP TABLE IF EXISTS entries').run();
    await legacyDb.prepare(`
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        preview_picture TEXT,
        domain_name TEXT,
        reading_time INTEGER DEFAULT 1,
        language TEXT DEFAULT 'en',
        author TEXT,
        published_at TEXT,
        is_archived INTEGER DEFAULT 0,
        is_starred INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER DEFAULT 1,
        content_revision INTEGER DEFAULT 1,
        reading_progress REAL DEFAULT 0
      )
    `).run();
    await legacyDb.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('schema_version', 'v2')").run();
    await legacyDb.prepare(
      "INSERT INTO entries (url, title, content, created_at, updated_at) VALUES ('https://example.com/legacy', 'Legacy', '<p>Hi</p>', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    ).run();

    __resetSchemaCacheForTests();
    const res = await app.request('/api/entries.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/new-post', title: 'New Post', content: '<p>Body</p>' }),
    }, { DB: legacyDb });
    expect(res.status).toBe(200);
    expect(await getConfig(legacyDb, 'schema_version')).toBe('v3');
    const existsRes = await app.request('/api/entries/exists.json?url=https://example.com/new-post', {}, { DB: legacyDb });
    expect((await existsRes.json() as any).exists).toBe(true);
  });
});
