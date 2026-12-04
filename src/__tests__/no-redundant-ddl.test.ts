import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockD1Database, TEST_TOKEN } from './mock-db';

/**
 * Wraps a D1Database mock to record any DDL statements (CREATE TABLE / ALTER TABLE)
 * executed via prepare() or batch().
 */
function withDdlSpy(baseDb: any) {
  const ddlQueries: string[] = [];

  const recordIfDdl = (sql: string) => {
    const trimmed = sql.trim();
    if (/^(CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(trimmed)) {
      ddlQueries.push(trimmed);
    }
  };

  const trackedDb: any = {
    prepare(sql: string) {
      const stmt = baseDb.prepare(sql);
      return {
        bind(...params: any[]) {
          const bound = stmt.bind(...params);
          return {
            run: () => { recordIfDdl(sql); return bound.run(); },
            first: (col?: string) => { recordIfDdl(sql); return bound.first(col); },
            all: () => { recordIfDdl(sql); return bound.all(); },
            _sql: sql,
          };
        },
        run: () => { recordIfDdl(sql); return stmt.run(); },
        first: (col?: string) => { recordIfDdl(sql); return stmt.first(col); },
        all: () => { recordIfDdl(sql); return stmt.all(); },
        _sql: sql,
      };
    },
    batch(stmts: any[]) {
      for (const s of stmts) {
        if (s && typeof s._sql === 'string') recordIfDdl(s._sql);
      }
      return baseDb.batch(stmts);
    },
    exec(sql: string) {
      recordIfDdl(sql);
      return baseDb.exec(sql);
    },
    dump() { return baseDb.dump(); },
  };

  return { db: trackedDb as D1Database, ddlQueries };
}

describe('No Redundant DDL on Migrated Databases', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('executes zero CREATE/ALTER TABLE queries on cold isolate when schema_version is current', async () => {
    const baseDb = createMockD1Database();
    // Simulate an already-migrated production database where schema_version is 'v2'
    await baseDb.prepare("INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, ?)").bind('schema_version', 'v2', new Date().toISOString()).run();

    const { db, ddlQueries } = withDdlSpy(baseDb);

    // Fresh module import simulates a brand-new cold Worker isolate (all *Ensured flags = false)
    const queries = await import('../db/queries');

    await queries.ensureDatabaseSchema(db);
    await queries.ensureSyncRevisionTables(db);
    await queries.checkAuthRateLimit(db, '127.0.0.1');
    await queries.saveSiteCookie(db, 'example.com', 'Example', 'session=abc');
    await queries.getSiteCookies(db, true);
    await queries.getSiteCookieForDomain(db, 'example.com');
    await queries.toggleSiteCookie(db, 'example.com', false);
    await queries.deleteSiteCookie(db, 'example.com');

    expect(ddlQueries).toEqual([]);
  });

  it('executes zero CREATE/ALTER TABLE queries during /api/sync.json on cold isolate', async () => {
    const baseDb = createMockD1Database();
    await baseDb.prepare("INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, ?)").bind('schema_version', 'v2', new Date().toISOString()).run();

    const { db, ddlQueries } = withDdlSpy(baseDb);
    const { default: app } = await import('../index');

    const res = await app.request(
      'http://localhost/api/sync.json?page=1&perPage=50&sort=newest&since_rev=1',
      {
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
        },
      },
      { DB: db } as any
    );

    expect(res.status).toBe(200);
    expect(ddlQueries).toEqual([]);
  });
});
