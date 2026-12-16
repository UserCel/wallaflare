import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index';
import { EntryRow } from '../types';
import { createMockD1Database as createSharedMockDb } from './mock-db';

function createMockD1Database() {
  let entries: EntryRow[] = [];
  let tags: Array<{ id: number; label: string; slug: string }> = [];
  let entryTags: Array<{ entry_id: number; tag_id: number }> = [];
  let rateLimits: Map<string, { failed_attempts: number; last_attempt_at: number; locked_until: number }> = new Map();
  let config: Map<string, string> = new Map();
  let autoId = 1;
  let autoTagId = 1;

  return {
    _entries: entries,
    _tags: tags,
    _entryTags: entryTags,
    _config: config,
    addEntry(entry: Partial<EntryRow>, tagLabels: string[] = []) {
      const newEntry: EntryRow = {
        id: autoId++,
        url: entry.url || `https://example.com/item-${autoId}`,
        title: entry.title || `Article ${autoId}`,
        content: entry.content || `<p>Content for article ${autoId}</p>`,
        preview_picture: entry.preview_picture || null,
        domain_name: entry.domain_name || 'example.com',
        reading_time: entry.reading_time || 5,
        language: entry.language || 'en',
        author: entry.author || 'Test Author',
        is_archived: entry.is_archived ?? 0,
        is_starred: entry.is_starred ?? 0,
        created_at: entry.created_at || new Date().toISOString(),
        updated_at: entry.updated_at || new Date().toISOString(),
        published_at: entry.published_at || new Date().toISOString(),
      };
      entries.push(newEntry);

      tagLabels.forEach((label) => {
        const slug = label.toLowerCase().replace(/[^\w-]/g, '-');
        let tag = tags.find((t) => t.slug === slug);
        if (!tag) {
          tag = { id: autoTagId++, label, slug };
          tags.push(tag);
        }
        entryTags.push({ entry_id: newEntry.id, tag_id: tag.id });
      });

      return newEntry;
    },
    prepare(query: string) {
      let boundParams: any[] = [];
      const stmt = {
        bind(...params: any[]) {
          boundParams = params;
          return stmt;
        },
        async first<T = any>() {
          if (query.includes('SUM(CASE WHEN is_archived = 0')) {
            const unread = entries.filter((e) => !e.is_archived).length;
            const starred = entries.filter((e) => e.is_starred).length;
            const archive = entries.filter((e) => e.is_archived).length;
            const total = entries.length;
            return { unread, starred, archive, total } as T;
          }
          if (query.includes('SELECT COUNT(*)')) {
            let filtered = [...entries];
            if (query.includes('is_archived = ?')) {
              filtered = filtered.filter((e) => e.is_archived === boundParams[0]);
            }
            if (query.includes('is_starred = ?')) {
              filtered = filtered.filter((e) => e.is_starred === boundParams[0]);
            }
            return { total: filtered.length } as T;
          }
          if (query.includes('SELECT * FROM entries WHERE id = ?')) {
            const id = boundParams[0];
            return (entries.find((e) => e.id === id) || null) as T;
          }
          if (query.includes('FROM auth_rate_limits WHERE ip = ?')) {
            const ip = boundParams[0];
            return (rateLimits.get(ip) || null) as T;
          }
          if (query.includes('FROM config WHERE key = ?')) {
            const key = boundParams[0];
            const val = config.get(key);
            return val !== undefined ? ({ value: val } as T) : null;
          }
          return null as T;
        },
        async all<T = any>() {
          // 1. Entry tags batch query
          if (query.includes('et.entry_id, t.id') || (query.includes('FROM tags') && query.includes('JOIN entry_tags'))) {
            const results = entryTags
              .map((et) => {
                const tag = tags.find((t) => t.id === et.tag_id);
                return tag ? { entry_id: et.entry_id, id: tag.id, label: tag.label, slug: tag.slug } : null;
              })
              .filter(Boolean);
            return { results: results as T[] };
          }
          // 2. Entries query
          if (query.includes('FROM entries')) {
            let filtered = [...entries];
            if (query.includes('is_archived = ?')) {
              const val = boundParams[0];
              filtered = filtered.filter((e) => e.is_archived === val);
            }
            if (query.includes('is_starred = ?')) {
              const val = boundParams[0];
              filtered = filtered.filter((e) => e.is_starred === val);
            }
            if (query.includes('LIKE ?')) {
              const term = String(boundParams[0]).replace(/%/g, '').toLowerCase();
              filtered = filtered.filter(
                (e) =>
                  (e.title && e.title.toLowerCase().includes(term)) ||
                  (e.content && e.content.toLowerCase().includes(term))
              );
            }
            if (query.includes('t.slug IN') || query.includes('et.tag_id IN') || query.includes('entry_tags')) {
              const matchingEntryIds = entryTags
                .filter((et) => {
                  const tag = tags.find((t) => t.id === et.tag_id);
                  return tag && (boundParams.includes(tag.slug) || boundParams.includes(tag.label));
                })
                .map((et) => et.entry_id);
              filtered = filtered.filter((e) => matchingEntryIds.includes(e.id));
            }
            return { results: filtered as T[] };
          }
          // 3. Simple tags list query
          if (query.includes('FROM tags')) {
            return { results: tags as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          if (query.includes('auth_rate_limits') && query.includes('INSERT INTO')) {
            const ip = boundParams[0];
            rateLimits.set(ip, {
              failed_attempts: boundParams[1],
              last_attempt_at: boundParams[2],
              locked_until: boundParams[3]
            });
            return { meta: { changes: 1 } };
          }
          if (query.includes('DELETE FROM auth_rate_limits')) {
            boundParams.forEach(p => rateLimits.delete(p));
            return { meta: { changes: 1 } };
          }
          if (query.includes('config') && query.includes('INSERT INTO')) {
            config.set(boundParams[0], boundParams[1]);
            return { meta: { changes: 1 } };
          }
          if (query.includes('DELETE FROM config')) {
            config.clear();
            return { meta: { changes: 1 } };
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

describe('OPDS 1.2 Catalog Engine (KOReader & Crosspoint Compatibility)', () => {
  let mockDb: ReturnType<typeof createMockD1Database>;
  const READ_SECRET = 'opds_test_secret_123';
  const AUTH_SECRET = 'master_admin_password_456';

  beforeEach(() => {
    mockDb = createMockD1Database();
    mockDb.addEntry({ title: 'Unread Article 1', is_archived: 0, is_starred: 0 }, ['tech', 'news']);
    mockDb.addEntry({ title: 'Starred Article 2', is_archived: 0, is_starred: 1 }, ['tech', 'favorites']);
    mockDb.addEntry({ title: 'Archived Article 3', is_archived: 1, is_starred: 0 }, ['archive']);
  });

  it('rejects unauthenticated requests with 401 and WWW-Authenticate Basic realm header', async () => {
    const res = await app.request('/opds', {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('Basic realm="Wallaflare OPDS"');
  });

  it('authenticates via HTTP Basic Auth (KOReader dialog login)', async () => {
    const basicAuth = 'Basic ' + Buffer.from(`wallaflare:${READ_SECRET}`).toString('base64');
    const res = await app.request('/opds', {
      method: 'GET',
      headers: { Authorization: basicAuth },
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(res.headers.get('Content-Type')).toContain('application/atom+xml');
    expect(res.headers.get('Content-Type')).toContain('profile=opds-catalog');
    expect(text).toContain('urn:wallaflare:opds:root');
    expect(text).toContain('Unread Articles');
    expect(text).toContain('Starred / Favorites');
    expect(text).toContain('Archive');
    expect(text).toContain('Tags');
  });

  it('authenticates via URL query token ?token=... (Crosspoint / QR scan)', async () => {
    const res = await app.request(`/opds?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('urn:wallaflare:opds:root');
    // Verifies token propagation in navigation subsection links
    expect(text).toContain(`token=${READ_SECRET}`);
  });

  it('accepts dedicated READ_TOKEN and rejects AUTH_TOKEN on /opds when READ_TOKEN is set', async () => {
    const dedicatedToken = 'readonly_opds_secret';
    const masterToken = 'master_admin_secret';

    // 1. Valid READ_TOKEN succeeds
    const res = await app.request(`/opds?token=${dedicatedToken}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      AUTH_TOKEN: masterToken,
      READ_TOKEN: dedicatedToken,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('urn:wallaflare:opds:root');

    // 2. AUTH_TOKEN is strictly rejected on /opds with generic message
    const masterOnOpdsRes = await app.request(`/opds?token=${masterToken}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      AUTH_TOKEN: masterToken,
      READ_TOKEN: dedicatedToken,
    });
    expect(masterOnOpdsRes.status).toBe(401);
    const masterText = await masterOnOpdsRes.text();
    expect(masterText).toContain('Dedicated read token required');
  });

  it('strictly rejects AUTH_TOKEN on /opds even when READ_TOKEN is not in env', async () => {
    const masterToken = 'master_admin_secret_only';

    // 1. AUTH_TOKEN is rejected on /opds
    const res = await app.request(`/opds?token=${masterToken}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      AUTH_TOKEN: masterToken,
    });

    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toContain('Dedicated read token required');

    // 2. Wrong token gets the exact same generic error (preventing password detection oracle)
    const wrongRes = await app.request('/opds?token=wrong_token', {
      method: 'GET',
    }, {
      DB: mockDb as any,
      AUTH_TOKEN: masterToken,
    });
    expect(wrongRes.status).toBe(401);
    const wrongText = await wrongRes.text();
    expect(wrongText).toContain('Dedicated read token required');
  });

  it('allows open access to /opds when no secrets are configured in environment', async () => {
    const res = await app.request('/opds', {
      method: 'GET',
    }, {
      DB: mockDb as any,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('urn:wallaflare:opds:root');
  });

  it('serves OpenSearch description at /opds/opensearch.xml', async () => {
    const res = await app.request(`/opds/opensearch.xml?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/opensearchdescription+xml');
    const text = await res.text();
    expect(text).toContain('<OpenSearchDescription');
    expect(text).toContain('/opds/search?q={searchTerms}');
  });

  it('serves unread articles acquisition feed with EPUB download links', async () => {
    const res = await app.request(`/opds/unread?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('kind=acquisition');
    const text = await res.text();
    expect(text).toContain('urn:wallaflare:opds:unread');
    expect(text).toContain('Unread Article 1');
    expect(text).toContain('Starred Article 2');
    expect(text).not.toContain('Archived Article 3');

    // Check acquisition EPUB link and propagated token
    expect(text).toContain('rel="http://opds-spec.org/acquisition"');
    expect(text).toContain('type="application/epub+zip"');
    expect(text).toContain(`/opds/download/1.epub?token=${READ_SECRET}`);
  });

  it('serves starred articles acquisition feed', async () => {
    const res = await app.request(`/opds/starred?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('urn:wallaflare:opds:starred');
    expect(text).toContain('Starred Article 2');
    expect(text).not.toContain('Unread Article 1');
  });

  it('serves tags navigation feed and tag-filtered acquisition feed', async () => {
    const tagsRes = await app.request(`/opds/tags?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(tagsRes.status).toBe(200);
    const tagsText = await tagsRes.text();
    expect(tagsText).toContain('urn:wallaflare:opds:tags');
    expect(tagsText).toContain('tech');
    expect(tagsText).toContain('/opds/tags/tech');

    const tagFilterRes = await app.request(`/opds/tags/tech?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(tagFilterRes.status).toBe(200);
    const tagFilterText = await tagFilterRes.text();
    expect(tagFilterText).toContain('Unread Article 1');
    expect(tagFilterText).toContain('Starred Article 2');
    expect(tagFilterText).not.toContain('Archived Article 3');
  });

  it('searches articles via /opds/search?q=...', async () => {
    const res = await app.request(`/opds/search?q=Starred&token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Starred Article 2');
    expect(text).not.toContain('Unread Article 1');
  });

  it('downloads EPUB directly via /opds/download/:id.epub', async () => {
    const res = await app.request(`/opds/download/1.epub?token=${READ_SECRET}`, {
      method: 'GET',
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/epub+zip');
    expect(res.headers.get('Content-Disposition')).toContain('Unread_Article_1.epub');
    
    const arrayBuffer = await res.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    // Standard ZIP magic bytes (PK\x03\x04)
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
  });
  it('enforces rate limiting on OPDS endpoints: tracks failed attempts and locks out after 5 failures', async () => {
    const testIp = '192.168.10.50';

    // Attempts 1 to 5 with wrong password
    for (let i = 1; i <= 5; i++) {
      const basicAuth = 'Basic ' + Buffer.from('wallaflare:wrong_token_' + i).toString('base64');
      const res = await app.request('/opds', {
        method: 'GET',
        headers: {
          'Authorization': basicAuth,
          'CF-Connecting-IP': testIp
        }
      }, {
        DB: mockDb as any,
        READ_TOKEN: READ_SECRET,
        AUTH_TOKEN: AUTH_SECRET,
      });

      if (i < 5) {
        expect(res.status).toBe(401);
        const text = await res.text();
        expect(text).toContain((5 - i) + ' attempt');
      } else {
        // 5th attempt locks out
        expect(res.status).toBe(429);
        const text = await res.text();
        expect(text).toContain('Locked out for 15 minutes');
      }
    }

    // 6th attempt is immediately rejected with 429 even before validating password
    const lockedRes = await app.request('/opds', {
      method: 'GET',
      headers: {
        'Authorization': 'Basic ' + Buffer.from('wallaflare:' + READ_SECRET).toString('base64'),
        'CF-Connecting-IP': testIp
      }
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });
    expect(lockedRes.status).toBe(429);
  });

  it('resets failed OPDS rate limit attempts upon successful authentication', async () => {
    const testIp = '192.168.10.51';

    // 2 failed attempts
    for (let i = 0; i < 2; i++) {
      await app.request('/opds?token=wrong_secret', {
        method: 'GET',
        headers: { 'CF-Connecting-IP': testIp }
      }, {
        DB: mockDb as any,
        READ_TOKEN: READ_SECRET,
        AUTH_TOKEN: AUTH_SECRET,
      });
    }

    // Successful authentication with ?token=READ_SECRET
    const goodRes = await app.request(`/opds?token=${READ_SECRET}`, {
      method: 'GET',
      headers: { 'CF-Connecting-IP': testIp }
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });
    expect(goodRes.status).toBe(200);

    // After success, a wrong attempt should start fresh (4 attempts left, not 2)
    const freshWrongRes = await app.request('/opds?token=wrong_again', {
      method: 'GET',
      headers: { 'CF-Connecting-IP': testIp }
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });
    expect(freshWrongRes.status).toBe(401);
    const text = await freshWrongRes.text();
    expect(text).toContain('4 attempts remaining');
  });
  it('does NOT consume failed rate limit attempts on empty/cancelled authentication', async () => {
    const testIp = '192.168.10.99';

    // 10 visits with no auth or cancelled prompt (empty password)
    for (let i = 0; i < 10; i++) {
      const basicEmpty = 'Basic ' + Buffer.from('wallaflare:').toString('base64');
      const res = await app.request('/opds', {
        method: 'GET',
        headers: {
          'Authorization': i % 2 === 0 ? basicEmpty : '',
          'CF-Connecting-IP': testIp
        }
      }, {
        DB: mockDb as any,
        READ_TOKEN: READ_SECRET,
        AUTH_TOKEN: AUTH_SECRET,
      });

      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('Basic realm="Wallaflare OPDS"');
    }

    // Since zero failed attempts were recorded, a valid request immediately succeeds
    const goodRes = await app.request(`/opds?token=${READ_SECRET}`, {
      method: 'GET',
      headers: { 'CF-Connecting-IP': testIp }
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });
    expect(goodRes.status).toBe(200);
  });

  it('does not double-escape &amp;amp; in pagination links, honors ?limit=, supports Basic Auth token:, and strips control chars/bad dates', async () => {
    const AUTH_SECRET = 'admin-secret';
    const READ_SECRET = 'opds_token_123';
    const mockDb = createSharedMockDb() as any;
    for (let i = 1; i <= 7; i++) {
      mockDb._entries.push({
        id: i,
        url: `https://example.com/opds-${i}`,
        title: `Title & <Tag> ${i}\u0007`,
        content: `<p>Body ${i}</p>`,
        preview_picture: null,
        domain_name: 'example.com',
        reading_time: 1,
        language: 'en',
        author: null,
        published_at: 'not-a-date',
        is_archived: 0,
        is_starred: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }

    const res = await app.request('/opds/unread?limit=5&page=1', {
      headers: { Authorization: 'Basic ' + Buffer.from(`${READ_SECRET}:`).toString('base64') },
    }, {
      DB: mockDb as any,
      READ_TOKEN: READ_SECRET,
      AUTH_TOKEN: AUTH_SECRET,
    });
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).not.toContain('&amp;amp;');
    expect(xml).not.toContain('\u0007');
    expect(xml).toContain('<opensearch:itemsPerPage>5</opensearch:itemsPerPage>');
    expect((xml.match(/<entry>/g) || []).length).toBe(5);
  });
});