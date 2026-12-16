let schemaEnsured = false;
const CURRENT_SCHEMA_VERSION = 'v3';

export function __resetSchemaCacheForTests(): void {
  schemaEnsured = false;
}

function chunkArray<T>(arr: T[], size = 80): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function ensureDatabaseSchema(db: D1Database): Promise<void> {
  if (schemaEnsured || !db) return;
  try {
    // Fast-path: 1-query check so warm/existing DBs skip all DDL & ALTER probes on cold isolate start
    try {
      const verRow = await db
        .prepare("SELECT value FROM config WHERE key = 'schema_version' LIMIT 1")
        .first<{ value: string }>();
      if (verRow?.value === CURRENT_SCHEMA_VERSION) {
        schemaEnsured = true;
        rateLimitsTableEnsured = true;
        syncTablesEnsured = true;
        return;
      }
    } catch {
      // config table doesn't exist yet on fresh DB — fall through to full DDL
    }

    const stmts = [
      `CREATE TABLE IF NOT EXISTS entries (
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
        reading_progress REAL DEFAULT 0,
        bookmark TEXT,
        hashed_url TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL UNIQUE
      )`,
      `CREATE TABLE IF NOT EXISTS entry_tags (
        entry_id INTEGER NOT NULL,
        tag_id INTEGER NOT NULL,
        PRIMARY KEY (entry_id, tag_id),
        FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS auth_rate_limits (
        ip TEXT PRIMARY KEY,
        failed_attempts INTEGER DEFAULT 0,
        last_attempt_at INTEGER NOT NULL,
        locked_until INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS annotations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id INTEGER NOT NULL,
        user_id TEXT DEFAULT 'wallaflare',
        text TEXT DEFAULT '',
        quote TEXT NOT NULL,
        ranges TEXT DEFAULT '[]',
        target TEXT DEFAULT NULL,
        color TEXT DEFAULT 'yellow',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        instance_id INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS deleted_entries (
        entry_id INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL,
        deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS site_cookies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT UNIQUE NOT NULL,
        site_name TEXT,
        cookie_value TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        user_id TEXT DEFAULT 'wallaflare',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT DEFAULT NULL,
        expires_at TEXT DEFAULT NULL,
        revoked_at TEXT DEFAULT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_entries_url ON entries(url)`,
      `CREATE INDEX IF NOT EXISTS idx_entries_domain ON entries(domain_name)`,
      `CREATE INDEX IF NOT EXISTS idx_annotations_entry ON annotations(entry_id)`,
      `CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag_id)`,
      `CREATE INDEX IF NOT EXISTS idx_deleted_entries_rev ON deleted_entries(revision)`,
      `CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `INSERT OR IGNORE INTO sync_state (id, revision, instance_id) VALUES (1, 1, 1)`
    ];

    if (typeof (db as any).batch === 'function') {
      await (db as any).batch(stmts.map(s => db.prepare(s)));
    } else {
      for (const s of stmts) {
        await db.prepare(s).run().catch(() => {});
      }
    }

    try { await db.prepare('ALTER TABLE sync_state ADD COLUMN instance_id INTEGER NOT NULL DEFAULT 1').run(); } catch {}
    try { await db.prepare('ALTER TABLE entries ADD COLUMN reading_progress REAL DEFAULT 0').run(); } catch {}
    try { await db.prepare('ALTER TABLE entries ADD COLUMN revision INTEGER DEFAULT 1').run(); } catch {}
    try { await db.prepare('CREATE INDEX IF NOT EXISTS idx_entries_revision ON entries(revision)').run(); } catch {}
    try { await db.prepare('ALTER TABLE entries ADD COLUMN content_revision INTEGER DEFAULT 1').run(); } catch {}
    try { await db.prepare('ALTER TABLE entries ADD COLUMN bookmark TEXT').run(); } catch {}
    try { await db.prepare('ALTER TABLE entries ADD COLUMN hashed_url TEXT').run(); } catch {}
    try { await db.prepare('CREATE INDEX IF NOT EXISTS idx_entries_hashed_url ON entries(hashed_url)').run(); } catch {}
    try { await db.prepare('ALTER TABLE site_cookies ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1').run(); } catch {}
    try { await db.prepare('ALTER TABLE site_cookies ADD COLUMN revision INTEGER NOT NULL DEFAULT 1').run(); } catch {}

    schemaEnsured = true;
    rateLimitsTableEnsured = true;
    syncTablesEnsured = true;
    await backfillReadingTimesIfNeeded(db);
    await backfillHashedUrlsIfNeeded(db);
    try {
      await setConfig(db, 'schema_version', CURRENT_SCHEMA_VERSION);
    } catch {}
  } catch (err) {
    console.error('Error ensuring database schema:', err);
  }
}

import { EntryRow, WallabagEntry, AnnotationItem, ApiTokenRow, Env } from '../types';
import { calculateReadingTime } from '../utils/text';

export interface TagItem {
  id: number;
  label: string;
  slug: string;
  entry_count?: number;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '') || 'tag';
}

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function formatRfc3339(d?: string | null): string {
  if (!d) return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  if (ISO_UTC_REGEX.test(d)) return d.slice(0, 19) + 'Z';
  const date = new Date(d);
  if (isNaN(date.getTime())) return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function sha1Hex(str: string): string {
  const utf8 = new TextEncoder().encode(str);
  const words: number[] = [];
  for (let i = 0; i < utf8.length; i++) {
    words[i >> 2] = (words[i >> 2] || 0) | (utf8[i] << (24 - (i % 4) * 8));
  }

  const bitLength = utf8.length * 8;
  words[bitLength >> 5] = (words[bitLength >> 5] || 0) | (0x80 << (24 - (bitLength % 32)));
  words[(((bitLength + 64) >> 9) << 4) + 15] = bitLength;

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w: number[] = new Array(80);

  for (let i = 0; i < words.length; i += 16) {
    for (let j = 0; j < 16; j++) {
      w[j] = words[i + j] || 0;
    }
    for (let j = 16; j < 80; j++) {
      const n = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
      w[j] = (n << 1) | (n >>> 31);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let j = 0; j < 80; j++) {
      let f: number;
      let k: number;
      if (j < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (j < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (j < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }

      const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[j] || 0)) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const toHex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `${toHex(h0)}${toHex(h1)}${toHex(h2)}${toHex(h3)}${toHex(h4)}`;
}

const HTML_ENTITY_MAP: Record<string, string> = {
  '&quot;': '"',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&#39;': "'",
  '&nbsp;': ' ',
};

function htmlToPlainText(html: string): string {
  if (!html) return '';
  let s = html;
  if (s.includes('<style') || s.includes('<STYLE')) {
    s = s.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ');
  }
  if (s.includes('<script') || s.includes('<SCRIPT')) {
    s = s.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ');
  }
  s = s.replace(/<[^>]+>/g, ' ');
  if (s.includes('&')) {
    s = s.replace(/&(quot|amp|lt|gt|#39|nbsp);/g, (m) => HTML_ENTITY_MAP[m] ?? m);
  }
  if (s.includes('{"parts":')) {
    s = s.replace(/\{"parts":[\s\S]*?\}\}\]\}/g, ' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function entryRowToWallabag(
  row: EntryRow,
  tags: TagItem[] = [],
  detail: 'full' | 'metadata' = 'full',
  username: string = 'wallaflare'
): WallabagEntry {
  const createdAt = formatRfc3339(row?.created_at);
  const updatedAt = formatRfc3339(row?.updated_at);
  const publishedAt = row?.published_at ? formatRfc3339(row.published_at) : null;
  const isMetadataOnly = detail === 'metadata';
  const plainText = isMetadataOnly ? '' : htmlToPlainText(row?.content || '');

  const rawAnnotations = (row as any)?.annotations || [];
  const entryAnnotations = Array.isArray(rawAnnotations)
    ? rawAnnotations.map((a: any) => ({
        id: Number(a.id || 0),
        annotator_schema_version: 'v1.0',
        quote: String(a.quote || ''),
        text: String(a.text || ''),
        color: String(a.color || 'yellow'),
        ranges: safeJsonParse(a.ranges, []),
        target: a.target ? safeJsonParse(a.target, undefined) : undefined,
        created_at: formatRfc3339(a.created_at),
        updated_at: formatRfc3339(a.updated_at),
        user: 'wallaflare'
      }))
    : [];
  const rawTags = (tags && tags.length > 0) ? tags : ((row as any)?.tags || []);
  const entryTags = Array.isArray(rawTags)
    ? rawTags.map((t: any) => ({
        id: Number(t.id || 0),
        label: String(t.label || ''),
        slug: String(t.slug || '')
      }))
    : [];

  const hashedUrl = row?.url ? sha1Hex(row.url) : null;

  let parsedBookmark = null;
  if (row?.bookmark) {
    if (typeof row.bookmark === 'string') {
      try { parsedBookmark = JSON.parse(row.bookmark); } catch {}
    } else if (typeof row.bookmark === 'object') {
      parsedBookmark = row.bookmark;
    }
  }

  return {
    id: row?.id || 0,
    title: row?.title || 'Untitled',
    url: row?.url || '',
    hashed_url: hashedUrl,
    given_url: row?.url || null,
    hashed_given_url: hashedUrl,
    content: isMetadataOnly ? '' : (row?.content || ''),
    is_archived: row?.is_archived ? 1 : 0,
    archived_at: row?.is_archived ? updatedAt : null,
    is_starred: row?.is_starred ? 1 : 0,
    starred_at: row?.is_starred ? updatedAt : null,
    user_name: username || 'wallaflare',
    revision: Number(row?.revision || 1),
    content_revision: Number(row?.content_revision || 1),
    user_email: 'user@wallaflare.local',
    user_id: 1,
    tags: entryTags,
    is_public: false,
    uid: null,
    created_at: createdAt,
    updated_at: updatedAt,
    published_at: publishedAt,
    published_by: row?.author ? [row.author] : [],
    author: row?.author || null,
    reading_time: row?.reading_time || 1,
    domain_name: row?.domain_name || '',
    preview_picture: row?.preview_picture || null,
    language: row?.language || 'en',
    mimetype: 'text/html',
    text: plainText,
    annotations: entryAnnotations,
    bookmark: parsedBookmark,
    reading_progress: Number(row?.reading_progress || 0),
    origin_url: row?.url || null,
  };
}

export interface GetEntriesFilter {
  is_archived?: number;
  is_starred?: number;
  page?: number;
  perPage?: number;
  order?: 'asc' | 'desc';
  sort?: 'created' | 'updated' | 'archived' | 'title' | 'shortest' | 'longest' | 'reading_time' | 'oldest' | 'newest' | 'updated_at';
  search?: string;
  domain_name?: string;
  since?: string | number;
  since_rev?: number;
  tags?: string | string[];
  tag?: string;
  includeAnnotations?: boolean;
  includeTags?: boolean;
}

export async function getTags(db: D1Database): Promise<TagItem[]> {
  try {
    const query = `
      SELECT t.id, t.label, t.slug, COUNT(et.entry_id) as entry_count
      FROM tags t
      LEFT JOIN entry_tags et ON t.id = et.tag_id
      GROUP BY t.id, t.label, t.slug
      ORDER BY t.label ASC
    `;
    const { results } = await db.prepare(query).all<TagItem>();
    return results || [];
  } catch {
    return [];
  }
}

export async function getEntryTags(db: D1Database, entryId: number): Promise<TagItem[]> {
  try {
    const query = `
      SELECT t.id, t.label, t.slug 
      FROM tags t
      JOIN entry_tags et ON t.id = et.tag_id
      WHERE et.entry_id = ?
      ORDER BY t.label ASC
    `;
    const { results } = await db.prepare(query).bind(entryId).all<TagItem>();
    return results || [];
  } catch {
    return [];
  }
}


export function formatAnnotationResponse(row: any): AnnotationItem {
  return {
    id: Number(row.id || 0),
    entry_id: Number(row.entry_id || 0),
    annotator_schema_version: 'v1.0',
    quote: String(row.quote || ''),
    text: String(row.text || ''),
    color: String(row.color || 'yellow'),
    ranges: safeJsonParse(row.ranges, []),
    target: row.target ? safeJsonParse(row.target, undefined) : undefined,
    created_at: formatRfc3339(row.created_at),
    updated_at: formatRfc3339(row.updated_at),
    user: row.user_id || 'wallaflare'
  };
}

export async function getAllEntryAnnotationsBatch(db: D1Database, entryIds: number[]): Promise<Map<number, AnnotationItem[]>> {
  const map = new Map<number, AnnotationItem[]>();
  if (entryIds.length === 0) return map;

  try {
    for (const chunk of chunkArray(entryIds, 80)) {
      const placeholders = chunk.map(() => '?').join(',');
      const query = `
        SELECT id, entry_id, user_id, quote, text, color, ranges, target, created_at, updated_at
        FROM annotations
        WHERE entry_id IN (${placeholders})
        ORDER BY id ASC
      `;
      const { results } = await db.prepare(query).bind(...chunk).all<any>();
      if (results) {
        for (const r of results) {
          if (!map.has(r.entry_id)) map.set(r.entry_id, []);
          map.get(r.entry_id)!.push(formatAnnotationResponse(r));
        }
      }
    }
  } catch {}
  return map;
}

export async function getEntryAnnotations(db: D1Database, entryId: number): Promise<AnnotationItem[]> {
  try {
    const query = `
      SELECT id, entry_id, user_id, quote, text, color, ranges, target, created_at, updated_at
      FROM annotations
      WHERE entry_id = ?
      ORDER BY id ASC
    `;
    const { results } = await db.prepare(query).bind(entryId).all<any>();
    return (results || []).map(formatAnnotationResponse);
  } catch {
    return [];
  }
}

export async function createAnnotation(
  db: D1Database,
  entryId: number,
  data: { quote: string; text?: string; color?: string; ranges?: any[]; target?: any; user_id?: string; revision?: number }
): Promise<AnnotationItem> {
  const newRev = data.revision !== undefined ? data.revision : await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const rangesStr = JSON.stringify(data.ranges || []);
  const color = data.color || 'yellow';
  const text = data.text || '';
  const quote = data.quote || '';
  const userId = data.user_id || 'wallaflare';

  let targetObj: any = data.target || {};
  if (typeof targetObj === 'string') {
    try { targetObj = JSON.parse(targetObj); } catch { targetObj = {}; }
  }
  if (!targetObj.selector && quote) {
    targetObj.selector = {
      type: "TextQuoteSelector",
      exact: quote
    };
  }
  const targetStr = Object.keys(targetObj).length > 0 ? JSON.stringify(targetObj) : null;

  const res = await db.prepare(`
    INSERT INTO annotations (entry_id, user_id, quote, text, color, ranges, target, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(entryId, userId, quote, text, color, rangesStr, targetStr, now, now).run();

  await db.prepare(`UPDATE entries SET revision = ?, updated_at = ? WHERE id = ?`).bind(newRev, now, entryId).run();

  const id = res.meta.last_row_id || 0;
  return formatAnnotationResponse({
    id,
    entry_id: entryId,
    user_id: userId,
    quote,
    text,
    color,
    ranges: data.ranges || [],
    target: targetStr ? targetObj : null,
    created_at: now,
    updated_at: now
  });
}

export async function updateAnnotation(db: D1Database, id: number, data: { text?: string; quote?: string; ranges?: any[]; color?: string; target?: any; updated_at?: string }): Promise<AnnotationItem | null> {
  const existing = await db.prepare('SELECT * FROM annotations WHERE id = ? LIMIT 1').bind(id).first<any>();
  if (!existing) return null;

  // Last-Write-Wins Conflict Resolution
  if (data.updated_at && existing.updated_at) {
    const clientMs = new Date(data.updated_at).getTime();
    const serverMs = new Date(existing.updated_at).getTime();
    if (!isNaN(clientMs) && !isNaN(serverMs) && clientMs < (serverMs - 2000)) {
      // Server version is newer: preserve existing record and return it to client
      return formatAnnotationResponse(existing);
    }
  }

  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const text = data.text !== undefined ? data.text : existing.text;
  const quote = data.quote !== undefined ? String(data.quote).trim() : existing.quote;
  const color = data.color !== undefined ? data.color : existing.color;
  let rangesStr = existing.ranges;
  if (data.ranges !== undefined) {
    rangesStr = JSON.stringify(data.ranges || []);
  }
  let targetStr = existing.target;
  if (data.target !== undefined) {
    if (data.target && typeof data.target === "object") {
      let existingObj: any = {};
      try { existingObj = JSON.parse(existing.target || "{}"); } catch (e) {}
      const merged = { ...existingObj, ...data.target };
      if (data.quote !== undefined && merged.selector && merged.selector.type === "TextQuoteSelector") {
        merged.selector.exact = quote;
      }
      targetStr = JSON.stringify(merged);
    } else {
      targetStr = data.target ? JSON.stringify(data.target) : null;
    }
  } else if (data.quote !== undefined && existing.target) {
    try {
      const existingObj = JSON.parse(existing.target);
      if (existingObj && existingObj.selector && existingObj.selector.type === "TextQuoteSelector") {
        existingObj.selector.exact = quote;
        targetStr = JSON.stringify(existingObj);
      }
    } catch (e) {}
  }

  await db.prepare(`
    UPDATE annotations SET quote = ?, text = ?, color = ?, ranges = ?, target = ?, updated_at = ? WHERE id = ?
  `).bind(quote, text, color, rangesStr, targetStr, now, id).run();

  await db.prepare(`UPDATE entries SET revision = ?, updated_at = ? WHERE id = ?`).bind(newRev, now, existing.entry_id).run();

  return formatAnnotationResponse({
    ...existing,
    quote,
    text,
    color,
    ranges: rangesStr,
    target: targetStr,
    updated_at: now
  });
}

export async function deleteAnnotation(db: D1Database, id: number): Promise<boolean> {
  const existing = await db.prepare('SELECT entry_id FROM annotations WHERE id = ? LIMIT 1').bind(id).first<{ entry_id: number }>();
  const res = await db.prepare('DELETE FROM annotations WHERE id = ?').bind(id).run();
  const changed = (res.meta.changes || 0) > 0;
  if (changed && existing?.entry_id) {
    const newRev = await bumpSyncRevision(db);
    const now = new Date().toISOString();
    await db.prepare(`UPDATE entries SET revision = ?, updated_at = ? WHERE id = ?`).bind(newRev, now, existing.entry_id).run();
  }
  return changed;
}

export async function getAllEntryTagsBatch(db: D1Database, entryIds: number[]): Promise<Map<number, TagItem[]>> {
  const map = new Map<number, TagItem[]>();
  if (entryIds.length === 0) return map;

  try {
    for (const chunk of chunkArray(entryIds, 80)) {
      const placeholders = chunk.map(() => '?').join(',');
      const query = `
        SELECT et.entry_id, t.id, t.label, t.slug 
        FROM tags t
        JOIN entry_tags et ON t.id = et.tag_id
        WHERE et.entry_id IN (${placeholders})
        ORDER BY t.label ASC
      `;
      const { results } = await db.prepare(query).bind(...chunk).all<{ entry_id: number; id: number; label: string; slug: string }>();
      if (results) {
        for (const r of results) {
          if (!map.has(r.entry_id)) map.set(r.entry_id, []);
          map.get(r.entry_id)!.push({ id: r.id, label: r.label, slug: r.slug });
        }
      }
    }
  } catch {}
  return map;
}

export async function addTagsToEntry(db: D1Database, entryId: number, rawTags: string | string[] | TagItem[]): Promise<TagItem[]> {
  const tagsList = (Array.isArray(rawTags) ? rawTags : String(rawTags).split(','))
    .map(t => (typeof t === 'string' ? t : (t?.label || t?.slug || '')).trim())
    .filter(Boolean);

  if (tagsList.length === 0) {
    return await getEntryTags(db, entryId);
  }

  for (const label of tagsList) {
    const slug = slugify(label);
    try {
      await db.prepare('INSERT OR IGNORE INTO tags (label, slug) VALUES (?, ?)').bind(label, slug).run();
      const tag = await db.prepare('SELECT id, label, slug FROM tags WHERE slug = ? LIMIT 1').bind(slug).first<TagItem>();
      if (tag) {
        await db.prepare('INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').bind(entryId, tag.id).run();
      }
    } catch (e) {
      console.warn('Error saving tag:', e);
    }
  }

  const tagRev = await bumpSyncRevision(db);
  await db.prepare('UPDATE entries SET updated_at = ?, revision = ? WHERE id = ?').bind(new Date().toISOString(), tagRev, entryId).run();
  return await getEntryTags(db, entryId);
}

export async function removeTagFromEntry(db: D1Database, entryId: number, tagIdOrSlug: number | string): Promise<TagItem[]> {
  let tagId: number | null = null;
  const num = Number(tagIdOrSlug);
  if (!isNaN(num) && num > 0) {
    tagId = num;
  } else {
    const tag = await db.prepare('SELECT id FROM tags WHERE slug = ? OR label = ? LIMIT 1').bind(String(tagIdOrSlug), String(tagIdOrSlug)).first<{ id: number }>();
    if (tag) tagId = tag.id;
  }

  if (tagId) {
    await db.prepare('DELETE FROM entry_tags WHERE entry_id = ? AND tag_id = ?').bind(entryId, tagId).run();
    const tagRev = await bumpSyncRevision(db);
  await db.prepare('UPDATE entries SET updated_at = ?, revision = ? WHERE id = ?').bind(new Date().toISOString(), tagRev, entryId).run();
  }

  return await getEntryTags(db, entryId);
}

export interface LibraryCounts {
  unread: number;
  starred: number;
  archive: number;
  total: number;
}

export async function getLibraryCounts(db: D1Database): Promise<LibraryCounts> {
  const row = await db.prepare(`
    SELECT 
      SUM(CASE WHEN is_archived = 0 THEN 1 ELSE 0 END) as unread,
      SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) as starred,
      SUM(CASE WHEN is_archived = 1 THEN 1 ELSE 0 END) as archive,
      COUNT(*) as total
    FROM entries
  `).first<{ unread: number | null; starred: number | null; archive: number | null; total: number | null }>();

  return {
    unread: row?.unread || 0,
    starred: row?.starred || 0,
    archive: row?.archive || 0,
    total: row?.total || 0,
  };
}

export async function deleteTag(db: D1Database, tagIdOrSlug: number | string): Promise<boolean> {
  let tagId: number | null = null;
  const num = Number(tagIdOrSlug);
  if (!isNaN(num) && num > 0) {
    tagId = num;
  } else {
    const tag = await db.prepare('SELECT id FROM tags WHERE slug = ? OR label = ? LIMIT 1').bind(String(tagIdOrSlug), String(tagIdOrSlug)).first<{ id: number }>();
    if (tag) tagId = tag.id;
  }
  if (!tagId) return false;

  const affectedRes = await db.prepare('SELECT entry_id FROM entry_tags WHERE tag_id = ?').bind(tagId).all<{ entry_id: number }>();
  const affectedEntryIds = (affectedRes.results || []).map(r => r.entry_id);

  await db.prepare('DELETE FROM entry_tags WHERE tag_id = ?').bind(tagId).run();
  const res = await db.prepare('DELETE FROM tags WHERE id = ?').bind(tagId).run();
  const deleted = (res.meta?.changes ?? 0) > 0;

  if (deleted && affectedEntryIds.length > 0) {
    const newRev = await bumpSyncRevision(db);
    const now = new Date().toISOString();
    for (const chunk of chunkArray(affectedEntryIds, 80)) {
      const placeholders = chunk.map(() => '?').join(',');
      await db.prepare(`UPDATE entries SET updated_at = ?, revision = ? WHERE id IN (${placeholders})`).bind(now, newRev, ...chunk).run();
    }
  }
  return deleted;
}

export async function renameOrMergeTag(
  db: D1Database,
  tagId: number,
  opts: { label?: string; merge_into_id?: number }
): Promise<{ success: boolean; tag?: TagItem; merged_into_id?: number }> {
  const existing = await db.prepare('SELECT id, label, slug FROM tags WHERE id = ? LIMIT 1').bind(tagId).first<TagItem>();
  if (!existing) return { success: false };

  let targetId: number | null = opts.merge_into_id ? Number(opts.merge_into_id) : null;
  let newLabel = opts.label ? String(opts.label).trim().replace(/^#+/, '') : '';
  let newSlug = newLabel ? slugify(newLabel) : '';

  if (!targetId && newSlug) {
    const conflict = await db.prepare('SELECT id, label, slug FROM tags WHERE slug = ? LIMIT 1').bind(newSlug).first<TagItem>();
    if (conflict && conflict.id !== tagId) {
      targetId = conflict.id;
    }
  }

  const affectedRes = await db.prepare('SELECT entry_id FROM entry_tags WHERE tag_id = ?').bind(tagId).all<{ entry_id: number }>();
  const affectedIds = (affectedRes.results || []).map(r => r.entry_id);

  if (targetId && targetId !== tagId) {
    const targetTag = await db.prepare('SELECT id, label, slug FROM tags WHERE id = ? LIMIT 1').bind(targetId).first<TagItem>();
    if (!targetTag) return { success: false };
    for (const entryId of affectedIds) {
      await db.prepare('INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').bind(entryId, targetId).run();
    }
    await db.prepare('DELETE FROM entry_tags WHERE tag_id = ?').bind(tagId).run();
    await db.prepare('DELETE FROM tags WHERE id = ?').bind(tagId).run();
    if (affectedIds.length > 0) {
      const newRev = await bumpSyncRevision(db);
      const now = new Date().toISOString();
      for (const chunk of chunkArray(affectedIds, 80)) {
        const ph = chunk.map(() => '?').join(',');
        await db.prepare(`UPDATE entries SET updated_at = ?, revision = ? WHERE id IN (${ph})`).bind(now, newRev, ...chunk).run();
      }
    }
    return { success: true, tag: targetTag, merged_into_id: targetId };
  }

  if (!newLabel || !newSlug) return { success: false };
  await db.prepare('UPDATE tags SET label = ?, slug = ? WHERE id = ?').bind(newLabel, newSlug, tagId).run();
  if (affectedIds.length > 0) {
    const newRev = await bumpSyncRevision(db);
    const now = new Date().toISOString();
    for (const chunk of chunkArray(affectedIds, 80)) {
      const ph = chunk.map(() => '?').join(',');
      await db.prepare(`UPDATE entries SET updated_at = ?, revision = ? WHERE id IN (${ph})`).bind(now, newRev, ...chunk).run();
    }
  }
  return { success: true, tag: { id: tagId, label: newLabel, slug: newSlug } };
}

export async function getEntries(
  db: D1Database,
  filter: GetEntriesFilter = {}
): Promise<{ entries: EntryRow[]; total: number; page: number; limit: number; pages: number }> {
  const conditions: string[] = [];
  const params: any[] = [];

  if (filter.is_archived !== undefined) {
    conditions.push('is_archived = ?');
    params.push(filter.is_archived);
  }

  if (filter.is_starred !== undefined) {
    conditions.push('is_starred = ?');
    params.push(filter.is_starred);
  }

  if (filter.domain_name) {
    conditions.push('domain_name = ?');
    params.push(filter.domain_name);
  }

  // Filter by tags
  const rawTagFilter = filter.tags || filter.tag;
  if (rawTagFilter) {
    const tagList = (Array.isArray(rawTagFilter) ? rawTagFilter : String(rawTagFilter).split(','))
      .map(t => t.trim().toLowerCase().replace(/^#+/, ''))
      .filter(Boolean);

    if (tagList.length > 0) {
      const tagPlaceholders = tagList.map(() => '?').join(',');
      conditions.push(`id IN (
        SELECT et.entry_id 
        FROM entry_tags et 
        JOIN tags t ON et.tag_id = t.id 
        WHERE t.slug IN (${tagPlaceholders}) OR t.label IN (${tagPlaceholders})
      )`);
      params.push(...tagList, ...tagList);
    }
  }

  // Handle since parameter: ignore 0 / empty, handle numeric unix timestamps & non-UTC ISO offsets
  if (filter.since !== undefined && filter.since !== '' && filter.since !== '0' && filter.since !== 0) {
    let sinceIso = String(filter.since);
    const num = Number(filter.since);
    if (!isNaN(num) && num > 0) {
      const ms = num < 10000000000 ? num * 1000 : num;
      sinceIso = new Date(ms).toISOString();
    } else {
      const parsedDate = new Date(sinceIso);
      if (!isNaN(parsedDate.getTime())) {
        sinceIso = parsedDate.toISOString();
      }
    }
    conditions.push('updated_at >= ?');
    params.push(sinceIso);
  }

  if (filter.since_rev !== undefined && !isNaN(filter.since_rev) && filter.since_rev > 0) {
    conditions.push('revision > ?');
    params.push(filter.since_rev);
  }

  if (filter.search) {
    const escapedSearch = String(filter.search).replace(/[\\%_]/g, '\\$&');
    conditions.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
    params.push(`%${escapedSearch}%`);
    params.push(`%${escapedSearch}%`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Total count
  const countQuery = `SELECT COUNT(*) as total FROM entries ${whereClause}`;
  const countResult = await db.prepare(countQuery).bind(...params).first<{ total: number }>();
  const total = countResult?.total || 0;

  // Pagination & Sorting
  const page = Math.max(1, filter.page || 1);
  const limit = Math.max(1, Math.min(100, filter.perPage || 30));
  const offset = (page - 1) * limit;

  let sortCol = 'created_at';
  let sortOrder = (filter.order || 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const rawSort = String(filter.sort || '').toLowerCase();
  if (rawSort === 'updated' || rawSort === 'updated_at') {
    sortCol = 'updated_at';
  } else if (rawSort === 'title') {
    sortCol = 'title COLLATE NOCASE';
    if (!filter.order) sortOrder = 'ASC';
  } else if (rawSort === 'shortest') {
    sortCol = 'reading_time';
    sortOrder = 'ASC';
  } else if (rawSort === 'longest') {
    sortCol = 'reading_time';
    sortOrder = 'DESC';
  } else if (rawSort === 'reading_time') {
    sortCol = 'reading_time';
  } else if (rawSort === 'oldest') {
    sortCol = 'created_at';
    sortOrder = 'ASC';
  } else if (rawSort === 'newest') {
    sortCol = 'created_at';
    sortOrder = 'DESC';
  }

  const selectQuery = `
    SELECT * FROM entries 
    ${whereClause} 
    ORDER BY ${sortCol} ${sortOrder} 
    LIMIT ? OFFSET ?
  `;

  const { results } = await db.prepare(selectQuery).bind(...params, limit, offset).all<EntryRow>();
  const entries = results || [];

  // Batch populate tags & annotations in 1 single pass (when requested)
  if (entries.length > 0) {
    const entryIds = entries.map(e => e.id);
    const shouldFetchTags = filter.includeTags !== false;
    const shouldFetchAnns = filter.includeAnnotations !== false;
    const [tagsMap, annotationsMap] = await Promise.all([
      shouldFetchTags ? getAllEntryTagsBatch(db, entryIds) : Promise.resolve(new Map<number, TagItem[]>()),
      shouldFetchAnns ? getAllEntryAnnotationsBatch(db, entryIds) : Promise.resolve(new Map<number, AnnotationItem[]>()),
    ]);
    for (const entry of entries) {
      if (shouldFetchTags) (entry as any).tags = tagsMap.get(entry.id) || [];
      if (shouldFetchAnns) (entry as any).annotations = annotationsMap.get(entry.id) || [];
    }
  }

  return {
    entries,
    total,
    page,
    limit,
    pages: Math.ceil(total / limit) || 1,
  };
}

export async function getEntryById(db: D1Database, id: number): Promise<EntryRow | null> {
  const query = 'SELECT * FROM entries WHERE id = ? LIMIT 1';
  const entry = await db.prepare(query).bind(id).first<EntryRow>();
  if (entry) {
    (entry as any).tags = await getEntryTags(db, entry.id);
    (entry as any).annotations = await getEntryAnnotations(db, entry.id);
  }
  return entry;
}

export async function getEntriesByIds(db: D1Database, ids: number[]): Promise<EntryRow[]> {
  if (!ids || ids.length === 0) return [];
  const uniqueIds = Array.from(new Set(ids));
  const rows: EntryRow[] = [];
  for (const chunk of chunkArray(uniqueIds, 80)) {
    const placeholders = chunk.map(() => '?').join(',');
    const query = `SELECT * FROM entries WHERE id IN (${placeholders})`;
    const res = await db.prepare(query).bind(...chunk).all<EntryRow>();
    if (res.results) rows.push(...res.results);
  }
  if (rows.length === 0) return [];

  const entryIds = rows.map(r => r.id);
  const [tagMap, annMap] = await Promise.all([
    getAllEntryTagsBatch(db, entryIds),
    getAllEntryAnnotationsBatch(db, entryIds),
  ]);

  for (const row of rows) {
    (row as any).tags = tagMap.get(row.id) || [];
    (row as any).annotations = annMap.get(row.id) || [];
  }

  // Preserve the caller's requested order
  const rowMap = new Map(rows.map(r => [r.id, r]));
  return ids.map(id => rowMap.get(id)).filter(Boolean) as EntryRow[];
}

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    const trackingParams = ['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'igshid'];
    for (const key of Array.from(u.searchParams.keys())) {
      if (key.toLowerCase().startsWith('utm_') || trackingParams.includes(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export async function getEntryByUrl(db: D1Database, url: string): Promise<EntryRow | null> {
  const query = 'SELECT * FROM entries WHERE url = ? LIMIT 1';
  let entry = await db.prepare(query).bind(url).first<EntryRow>();
  if (!entry) {
    const canonical = canonicalizeUrl(url);
    if (canonical && canonical !== url) {
      entry = await db.prepare(query).bind(canonical).first<EntryRow>();
    }
  }
  if (entry) {
    (entry as any).tags = await getEntryTags(db, entry.id);
    (entry as any).annotations = await getEntryAnnotations(db, entry.id);
  }
  return entry;
}

export async function checkEntriesExistByHashes(
  db: D1Database,
  hashes: string[]
): Promise<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  if (!hashes || hashes.length === 0) {
    return result;
  }
  for (const h of hashes) {
    result[h] = false;
  }

  const normalized = Array.from(new Set(hashes.map(h => h.toLowerCase())));
  const matchedHashes = new Set<string>();
  for (const chunk of chunkArray(normalized, 80)) {
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT hashed_url FROM entries WHERE hashed_url IN (${placeholders})`)
      .bind(...chunk)
      .all<{ hashed_url: string | null }>();
    for (const row of rows.results || []) {
      if (row.hashed_url) matchedHashes.add(row.hashed_url.toLowerCase());
    }
  }
  for (const orig of hashes) {
    if (matchedHashes.has(orig.toLowerCase())) {
      result[orig] = true;
    }
  }
  return result;
}

export async function checkEntriesExistByUrls(
  db: D1Database,
  urls: string[]
): Promise<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  if (!urls || urls.length === 0) {
    return result;
  }
  const urlHashes = new Map<string, string>();
  for (const u of urls) {
    result[u] = false;
    urlHashes.set(u, sha1Hex(u).toLowerCase());
  }

  const hashList = Array.from(new Set(urlHashes.values()));
  const foundHashes = new Set<string>();
  for (const chunk of chunkArray(hashList, 80)) {
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT hashed_url FROM entries WHERE hashed_url IN (${placeholders})`)
      .bind(...chunk)
      .all<{ hashed_url: string | null }>();
    for (const row of rows.results || []) {
      if (row.hashed_url) foundHashes.add(row.hashed_url.toLowerCase());
    }
  }
  for (const u of urls) {
    const h = urlHashes.get(u);
    if (h && foundHashes.has(h)) {
      result[u] = true;
    }
  }
  return result;
}

export async function createEntry(
  db: D1Database,
  entry: Omit<Partial<EntryRow>, 'tags'> & { tags?: string | string[] | TagItem[]; revision?: number }
): Promise<EntryRow> {
  const newRev = entry.revision !== undefined ? entry.revision : await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const hashedUrl = entry.url ? sha1Hex(entry.url).toLowerCase() : null;
  const query = `
    INSERT INTO entries (
      url, hashed_url, title, content, preview_picture, domain_name, 
      reading_time, language, is_archived, is_starred, 
      created_at, updated_at, author, published_at, revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  const res = await db.prepare(query).bind(
    entry.url || null,
    hashedUrl,
    entry.title || 'Untitled',
    entry.content || '',
    entry.preview_picture || null,
    entry.domain_name || null,
    entry.reading_time || 1,
    entry.language || 'en',
    entry.is_archived ?? 0,
    entry.is_starred ?? 0,
    now,
    now,
    entry.author || null,
    entry.published_at || null,
    newRev
  ).run();

  const id = res.meta?.last_row_id;
  let created: EntryRow | null = null;
  if (id) {
    created = await getEntryById(db, id);
  }

  if (!created) {
    const latest = await db.prepare('SELECT * FROM entries WHERE id = (SELECT MAX(id) FROM entries)').first<EntryRow>();
    if (latest) created = latest;
  }

  const resultEntry: EntryRow = created || {
    id: id || 1,
    url: entry.url || null,
    title: entry.title || 'Untitled',
    content: entry.content || '',
    preview_picture: entry.preview_picture || null,
    domain_name: entry.domain_name || null,
    reading_time: entry.reading_time || 1,
    language: entry.language || 'en',
    is_archived: entry.is_archived ?? 0,
    is_starred: entry.is_starred ?? 0,
    created_at: now,
    updated_at: now,
    author: entry.author || null,
    published_at: entry.published_at || null,
  };

  if (entry.tags) {
    (resultEntry as any).tags = await addTagsToEntry(db, resultEntry.id, entry.tags);
  } else {
    (resultEntry as any).tags = [];
  }

  return resultEntry;
}

export async function updateEntry(
  db: D1Database,
  id: number,
  updates: Omit<Partial<EntryRow>, 'tags'> & { tags?: string | string[] | TagItem[] }
): Promise<EntryRow | null> {
  const existing = await getEntryById(db, id);
  if (!existing) return null;

  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const setClauses: string[] = ['updated_at = ?', 'revision = ?'];
  const params: any[] = [now, newRev];

  let isContentChanged = false;
  if (updates.title !== undefined) {
    setClauses.push('title = ?');
    params.push(updates.title);
    isContentChanged = true;
  }
  if (updates.content !== undefined) {
    setClauses.push('content = ?');
    params.push(updates.content);
    isContentChanged = true;
  }
  if (updates.author !== undefined) {
    setClauses.push('author = ?');
    params.push(updates.author);
    isContentChanged = true;
  }
  if (updates.url !== undefined) {
    setClauses.push('url = ?');
    params.push(updates.url);
    setClauses.push('hashed_url = ?');
    params.push(updates.url ? sha1Hex(updates.url).toLowerCase() : null);
    isContentChanged = true;
  }
  if (isContentChanged) {
    setClauses.push('content_revision = content_revision + 1');
    // Clear outdated client-specific DOM xPointers since article HTML has changed
    try {
      const anns = await db.prepare('SELECT id, quote, target FROM annotations WHERE entry_id = ?').bind(id).all<{ id: number; quote: string; target: string }>();
      if (anns.results && anns.results.length > 0) {
        for (const ann of anns.results) {
          let targetObj: any = {};
          if (ann.target) {
            try { targetObj = JSON.parse(ann.target); } catch { targetObj = {}; }
          }
          if (targetObj.koreader) {
            delete targetObj.koreader;
          }
          if (!targetObj.selector && ann.quote) {
            targetObj.selector = {
              type: "TextQuoteSelector",
              exact: ann.quote
            };
          }
          const updatedTarget = Object.keys(targetObj).length > 0 ? JSON.stringify(targetObj) : null;
          await db.prepare('UPDATE annotations SET target = ? WHERE id = ?').bind(updatedTarget, ann.id).run();
        }
      }
    } catch (e) {
      console.error('[DB] Error clearing annotation koreader targets on content change:', e);
    }
  }
  if (updates.is_archived !== undefined) {
    setClauses.push('is_archived = ?');
    params.push(updates.is_archived);
  }
  if (updates.is_starred !== undefined) {
    setClauses.push('is_starred = ?');
    params.push(updates.is_starred);
  }
  if (updates.published_at !== undefined) {
    setClauses.push('published_at = ?');
    params.push(updates.published_at);
  }
  if (updates.reading_time !== undefined) {
    setClauses.push('reading_time = ?');
    params.push(updates.reading_time);
  }
  if (updates.preview_picture !== undefined) {
    setClauses.push('preview_picture = ?');
    params.push(updates.preview_picture);
  }
  if (updates.domain_name !== undefined) {
    setClauses.push('domain_name = ?');
    params.push(updates.domain_name);
  }
  if (updates.language !== undefined) {
    setClauses.push('language = ?');
    params.push(updates.language);
  }
  if (updates.bookmark !== undefined) {
    setClauses.push('bookmark = ?');
    params.push(updates.bookmark);
  }
  if (updates.reading_progress !== undefined) {
    setClauses.push('reading_progress = ?');
    params.push(Math.min(1, Math.max(0, Number(updates.reading_progress) || 0)));
  }

  params.push(id);
  const query = `UPDATE entries SET ${setClauses.join(', ')} WHERE id = ?`;
  await db.prepare(query).bind(...params).run();

  if (updates.tags !== undefined) {
    await addTagsToEntry(db, id, updates.tags);
  }

  return await getEntryById(db, id);
}

export async function deleteEntriesBatch(db: D1Database, ids: number[]): Promise<number> {
  const validIds = ids.filter(id => typeof id === 'number' && !isNaN(id) && id > 0);
  if (validIds.length === 0) return 0;
  let totalDeleted = 0;
  for (const chunk of chunkArray(validIds, 80)) {
    const placeholders = chunk.map(() => '?').join(',');
    await db.prepare(`DELETE FROM entry_tags WHERE entry_id IN (${placeholders})`).bind(...chunk).run();
    const res = await db.prepare(`DELETE FROM entries WHERE id IN (${placeholders})`).bind(...chunk).run();
    totalDeleted += (res.meta?.changes ?? chunk.length);
  }
  await recordDeletedEntriesBatch(db, validIds);
  return totalDeleted;
}

export async function updateEntriesBatch(db: D1Database, ids: number[], updates: { is_starred?: number; is_archived?: number }): Promise<number> {
  const validIds = ids.filter(id => typeof id === 'number' && !isNaN(id) && id > 0);
  if (validIds.length === 0) return 0;
  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const baseClauses: string[] = ['updated_at = ?', 'revision = ?'];
  const baseParams: any[] = [now, newRev];

  if (updates.is_starred !== undefined) {
    baseClauses.push('is_starred = ?');
    baseParams.push(updates.is_starred ? 1 : 0);
  }
  if (updates.is_archived !== undefined) {
    baseClauses.push('is_archived = ?');
    baseParams.push(updates.is_archived ? 1 : 0);
  }

  let totalUpdated = 0;
  for (const chunk of chunkArray(validIds, 80)) {
    const placeholders = chunk.map(() => '?').join(',');
    const query = `UPDATE entries SET ${baseClauses.join(', ')} WHERE id IN (${placeholders})`;
    const res = await db.prepare(query).bind(...baseParams, ...chunk).run();
    totalUpdated += (res.meta?.changes ?? chunk.length);
  }
  return totalUpdated;
}

export async function addTagsToEntriesBatch(db: D1Database, ids: number[], rawTags: any): Promise<void> {
  const validIds = ids.filter(id => typeof id === 'number' && !isNaN(id) && id > 0);
  if (validIds.length === 0) return;
  const tagsList = (Array.isArray(rawTags) ? rawTags : String(rawTags).split(','))
    .map(t => t.trim())
    .filter(Boolean);
  if (tagsList.length === 0) return;

  const tagIds: number[] = [];
  for (const rawLabel of tagsList) {
    const label = rawLabel.replace(/^#+/, '').trim();
    if (!label) continue;
    const slug = slugify(label);
    if (!slug) continue;
    let tag = await db.prepare('SELECT id FROM tags WHERE slug = ? OR label = ? LIMIT 1').bind(slug, label).first<{ id: number }>();
    if (!tag) {
      await db.prepare('INSERT OR IGNORE INTO tags (label, slug) VALUES (?, ?)').bind(label, slug).run();
      tag = await db.prepare('SELECT id FROM tags WHERE slug = ? OR label = ? LIMIT 1').bind(slug, label).first<{ id: number }>();
    }
    if (tag) tagIds.push(tag.id);
  }
  if (tagIds.length === 0) return;

  const insertStmts: D1PreparedStatement[] = [];
  for (const entryId of validIds) {
    for (const tagId of tagIds) {
      insertStmts.push(db.prepare('INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').bind(entryId, tagId));
    }
  }
  for (const stmtChunk of chunkArray(insertStmts, 80)) {
    if (typeof (db as any).batch === 'function') {
      await (db as any).batch(stmtChunk);
    } else {
      for (const s of stmtChunk) await s.run();
    }
  }

  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  for (const idChunk of chunkArray(validIds, 80)) {
    const placeholders = idChunk.map(() => '?').join(',');
    await db.prepare(`UPDATE entries SET updated_at = ?, revision = ? WHERE id IN (${placeholders})`).bind(now, newRev, ...idChunk).run();
  }
}

export async function removeTagFromEntriesBatch(db: D1Database, ids: number[], tagParam: string | number): Promise<void> {
  const validIds = ids.filter(id => typeof id === 'number' && !isNaN(id) && id > 0);
  if (validIds.length === 0) return;

  let tagId: number | null = null;
  const num = Number(tagParam);
  if (!isNaN(num) && num > 0) {
    tagId = num;
  } else {
    const clean = String(tagParam).trim().toLowerCase().replace(/^#+/, '');
    const tag = await db.prepare('SELECT id FROM tags WHERE slug = ? OR LOWER(label) = ? LIMIT 1').bind(slugify(clean), clean).first<{ id: number }>();
    if (tag) tagId = tag.id;
  }
  if (!tagId) return;

  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  for (const idChunk of chunkArray(validIds, 80)) {
    const placeholders = idChunk.map(() => '?').join(',');
    await db.prepare(`DELETE FROM entry_tags WHERE tag_id = ? AND entry_id IN (${placeholders})`).bind(tagId, ...idChunk).run();
    await db.prepare(`UPDATE entries SET updated_at = ?, revision = ? WHERE id IN (${placeholders})`).bind(now, newRev, ...idChunk).run();
  }
}

export async function deleteEntry(db: D1Database, id: number): Promise<boolean> {
  await db.prepare('DELETE FROM entry_tags WHERE entry_id = ?').bind(id).run();
  const query = 'DELETE FROM entries WHERE id = ?';
  const res = await db.prepare(query).bind(id).run();
  const deleted = (res.meta?.changes ?? 0) > 0;
  if (deleted) {
    await recordDeletedEntry(db, id);
  }
  return deleted;
}

// -------------------------------------------------------------
// Authentication Rate Limiting & Brute Force Protection
// -------------------------------------------------------------

export interface RateLimitStatus {
  allowed: boolean;
  attempts_left: number;
  locked: boolean;
  remaining_seconds?: number;
  remaining_minutes?: number;
  has_record?: boolean;
}

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes lockout
export const FAILURE_WINDOW_MS = 15 * 60 * 1000;   // 15 minutes window without attempts resets counter

let rateLimitsTableEnsured = false;
export async function ensureAuthRateLimitsTable(db: D1Database): Promise<void> {
  if (rateLimitsTableEnsured) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS auth_rate_limits (
        ip TEXT PRIMARY KEY,
        failed_attempts INTEGER DEFAULT 0,
        last_attempt_at INTEGER NOT NULL,
        locked_until INTEGER DEFAULT 0
      )
    `).run();
    rateLimitsTableEnsured = true;
  } catch (err) {
    console.error('Failed ensuring auth_rate_limits table:', err);
  }
}

export function timingSafeCompare(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) {
    let dummy = 0;
    for (let i = 0; i < a.length; i++) {
      dummy |= a.charCodeAt(i) ^ a.charCodeAt(i);
    }
    return false;
  }
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

export type AuthRateLimitScope = 'admin' | 'opds';

function getRateLimitKey(ip: string, scope: AuthRateLimitScope): string {
  return scope === 'admin' ? ip : `${scope}:${ip}`;
}

export async function checkAuthRateLimit(db: D1Database, ip: string, scope: AuthRateLimitScope = 'admin'): Promise<RateLimitStatus> {
  await ensureAuthRateLimitsTable(db);
  const now = Date.now();
  try {
    // 1. Admin lockout check: If admin is locked out, block ALL scopes (admin & opds)
    const adminKey = getRateLimitKey(ip, 'admin');
    const adminRow = await db.prepare(
      'SELECT failed_attempts, last_attempt_at, locked_until FROM auth_rate_limits WHERE ip = ? LIMIT 1'
    ).bind(adminKey).first<{ failed_attempts: number; last_attempt_at: number; locked_until: number }>();

    if (adminRow) {
      if (adminRow.locked_until > now) {
        const remainingSeconds = Math.max(1, Math.ceil((adminRow.locked_until - now) / 1000));
        const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
        return {
          allowed: false,
          attempts_left: 0,
          locked: true,
          remaining_seconds: remainingSeconds,
          remaining_minutes: remainingMinutes
        };
      }
      if (adminRow.locked_until > 0 || (now - adminRow.last_attempt_at > FAILURE_WINDOW_MS)) {
        await db.prepare('DELETE FROM auth_rate_limits WHERE ip = ?').bind(adminKey).run().catch(() => {});
      }
    }

    // 2. If scope is admin, return remaining admin attempts
    if (scope === 'admin') {
      const attemptsLeft = adminRow && (now - adminRow.last_attempt_at <= FAILURE_WINDOW_MS) && adminRow.locked_until <= now
        ? Math.max(0, MAX_FAILED_ATTEMPTS - adminRow.failed_attempts)
        : MAX_FAILED_ATTEMPTS;

      return {
        allowed: attemptsLeft > 0,
        attempts_left: attemptsLeft,
        locked: false,
        has_record: Boolean(adminRow),
      };
    }

    // 3. If scope is opds, check the opds-specific counter
    const opdsKey = getRateLimitKey(ip, 'opds');
    const opdsRow = await db.prepare(
      'SELECT failed_attempts, last_attempt_at, locked_until FROM auth_rate_limits WHERE ip = ? LIMIT 1'
    ).bind(opdsKey).first<{ failed_attempts: number; last_attempt_at: number; locked_until: number }>();

    if (opdsRow) {
      if (opdsRow.locked_until > now) {
        const remainingSeconds = Math.max(1, Math.ceil((opdsRow.locked_until - now) / 1000));
        const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
        return {
          allowed: false,
          attempts_left: 0,
          locked: true,
          remaining_seconds: remainingSeconds,
          remaining_minutes: remainingMinutes
        };
      }
      if (opdsRow.locked_until > 0 || (now - opdsRow.last_attempt_at > FAILURE_WINDOW_MS)) {
        await db.prepare('DELETE FROM auth_rate_limits WHERE ip = ?').bind(opdsKey).run().catch(() => {});
      }
    }

    const attemptsLeft = opdsRow && (now - opdsRow.last_attempt_at <= FAILURE_WINDOW_MS) && opdsRow.locked_until <= now
      ? Math.max(0, MAX_FAILED_ATTEMPTS - opdsRow.failed_attempts)
      : MAX_FAILED_ATTEMPTS;

    return {
      allowed: attemptsLeft > 0,
      attempts_left: attemptsLeft,
      locked: false,
      has_record: Boolean(adminRow || opdsRow),
    };
  } catch {
    return { allowed: true, attempts_left: MAX_FAILED_ATTEMPTS, locked: false };
  }
}

export async function recordFailedAuthAttempt(db: D1Database, ip: string, scope: AuthRateLimitScope = 'admin'): Promise<RateLimitStatus> {
  await ensureAuthRateLimitsTable(db);
  const now = Date.now();
  const targetKey = getRateLimitKey(ip, scope);
  try {
    const row = await db.prepare(
      'SELECT failed_attempts, last_attempt_at, locked_until FROM auth_rate_limits WHERE ip = ? LIMIT 1'
    ).bind(targetKey).first<{ failed_attempts: number; last_attempt_at: number; locked_until: number }>();

    let newCount = 1;
    if (row) {
      if (now - row.last_attempt_at <= FAILURE_WINDOW_MS && row.locked_until <= now) {
        newCount = row.failed_attempts + 1;
      }
    }

    const locked = newCount >= MAX_FAILED_ATTEMPTS;
    const lockedUntil = locked ? now + LOCKOUT_DURATION_MS : 0;

    await db.prepare(`
      INSERT INTO auth_rate_limits (ip, failed_attempts, last_attempt_at, locked_until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET
        failed_attempts = excluded.failed_attempts,
        last_attempt_at = excluded.last_attempt_at,
        locked_until = excluded.locked_until
    `).bind(targetKey, newCount, now, lockedUntil).run();

    const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - newCount);
    const remainingMinutes = locked ? 15 : undefined;
    const remainingSeconds = locked ? 15 * 60 : undefined;

    return {
      allowed: !locked,
      attempts_left: attemptsLeft,
      locked,
      remaining_minutes: remainingMinutes,
      remaining_seconds: remainingSeconds
    };
  } catch (err) {
    console.error('Error recording auth rate limit:', err);
    return { allowed: true, attempts_left: MAX_FAILED_ATTEMPTS, locked: false };
  }
}

export async function resetAuthRateLimit(db: D1Database, ip: string, scope: AuthRateLimitScope = 'admin'): Promise<void> {
  await ensureAuthRateLimitsTable(db);
  try {
    if (scope === 'admin') {
      // Master AUTH_TOKEN resets both admin and opds counters
      await db.prepare('DELETE FROM auth_rate_limits WHERE ip = ? OR ip = ?').bind(ip, `opds:${ip}`).run();
    } else {
      // READ_TOKEN only resets the opds counter
      await db.prepare('DELETE FROM auth_rate_limits WHERE ip = ?').bind(`opds:${ip}`).run();
    }
  } catch {}
}

// -------------------------------------------------------------
// Monotonic Revision & Tombstone Sync Engine
// -------------------------------------------------------------

let syncTablesEnsured = false;
export async function ensureSyncRevisionTables(db: D1Database): Promise<void> {
  if (syncTablesEnsured) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        instance_id INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `).run();
    try {
      await db.prepare('ALTER TABLE sync_state ADD COLUMN instance_id INTEGER NOT NULL DEFAULT 1').run();
    } catch {}
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS deleted_entries (
        entry_id INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL,
        deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `).run();
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS site_cookies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT UNIQUE NOT NULL,
        site_name TEXT,
        cookie_value TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        user_id TEXT DEFAULT 'wallaflare',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `).run();
    await db.prepare(`
      INSERT OR IGNORE INTO sync_state (id, revision, instance_id) VALUES (1, 1, 1)
    `).run();
    try {
      await db.prepare('ALTER TABLE entries ADD COLUMN revision INTEGER DEFAULT 1').run();
    } catch {}
    try {
      await db.prepare('ALTER TABLE entries ADD COLUMN content_revision INTEGER DEFAULT 1').run();
    } catch {}
    try {
      await db.prepare('UPDATE entries SET content_revision = 1 WHERE content_revision IS NULL').run();
    } catch {}
    syncTablesEnsured = true;
  } catch (e) {
    console.error('Error ensuring sync tables:', e);
  }
}

export async function bumpSyncRevision(db: D1Database): Promise<number> {
  await ensureSyncRevisionTables(db);
  try {
    const returned = await db.prepare(`
      UPDATE sync_state 
      SET revision = revision + 1, updated_at = datetime('now') 
      WHERE id = 1
      RETURNING revision
    `).first<{ revision: number }>();
    if (returned?.revision) {
      return returned.revision;
    }
    const res = await db.prepare('SELECT revision FROM sync_state WHERE id = 1').first<{ revision: number }>();
    return res?.revision || 2;
  } catch (e) {
    console.error('Error bumping sync revision:', e);
    return Date.now();
  }
}

export async function getCurrentSyncRevision(db: D1Database): Promise<number> {
  await ensureSyncRevisionTables(db);
  try {
    const res = await db.prepare('SELECT revision FROM sync_state WHERE id = 1').first<{ revision: number }>();
    return res?.revision || 1;
  } catch (e) {
    return 1;
  }
}

export async function recordDeletedEntry(db: D1Database, entryId: number): Promise<number> {
  await ensureSyncRevisionTables(db);
  const newRev = await bumpSyncRevision(db);
  try {
    await db.prepare(`
      INSERT OR REPLACE INTO deleted_entries (entry_id, revision, deleted_at) 
      VALUES (?, ?, datetime('now'))
    `).bind(entryId, newRev).run();
  } catch (e) {}
  return newRev;
}

export async function recordDeletedEntriesBatch(db: D1Database, entryIds: number[]): Promise<number> {
  if (entryIds.length === 0) return await getCurrentSyncRevision(db);
  await ensureSyncRevisionTables(db);
  const newRev = await bumpSyncRevision(db);
  const stmts = entryIds.map(id =>
    db.prepare(`
      INSERT OR REPLACE INTO deleted_entries (entry_id, revision, deleted_at) 
      VALUES (?, ?, datetime('now'))
    `).bind(id, newRev)
  );
  for (const chunk of chunkArray(stmts, 80)) {
    try {
      if (typeof (db as any).batch === 'function') {
        await (db as any).batch(chunk);
      } else {
        for (const s of chunk) await s.run();
      }
    } catch {}
  }
  return newRev;
}

export async function getDeletedEntriesSince(db: D1Database, sinceRevision: number): Promise<number[]> {
  await ensureSyncRevisionTables(db);
  try {
    const { results } = await db.prepare(`
      SELECT entry_id FROM deleted_entries WHERE revision > ?
    `).bind(sinceRevision).all<{ entry_id: number }>();
    return (results || []).map(r => r.entry_id);
  } catch (e) {
    return [];
  }
}


export async function getSyncState(db: D1Database): Promise<{ revision: number; instance_id: number }> {
  await ensureSyncRevisionTables(db);
  try {
    const res = await db.prepare('SELECT revision, instance_id FROM sync_state WHERE id = 1').first<{ revision: number; instance_id: number }>();
    return {
      revision: res?.revision || 1,
      instance_id: res?.instance_id || 0
    };
  } catch (e) {
    return { revision: 1, instance_id: 0 };
  }
}

export async function wipeDatabase(db: D1Database): Promise<{ instance_id: number; revision: number }> {
  clearConfigCache(db);
  await ensureDatabaseSchema(db);
  const now = new Date().toISOString();
  const currentSync = await getSyncState(db);
  const newInstanceId = (currentSync.instance_id || 1) + 1;
  await db.prepare('DELETE FROM entry_tags').run();
  await db.prepare('DELETE FROM annotations').run();
  await db.prepare('DELETE FROM entries').run();
  await db.prepare('DELETE FROM tags').run();
  await db.prepare('DELETE FROM deleted_entries').run();
  await db.prepare('DELETE FROM api_tokens').run().catch(() => {});
  await db.prepare('DELETE FROM config').run().catch(() => {});
  await db.prepare('DELETE FROM sync_state').run();
  await db.prepare('INSERT INTO sync_state (id, revision, instance_id, updated_at) VALUES (1, 1, ?, ?)').bind(newInstanceId, now).run();
  return { instance_id: newInstanceId, revision: 1 };
}


// -------------------------------------------------------------
// Site Cookies Vault (Paywall & Logged-In Sites)
// -------------------------------------------------------------

export interface SiteCookieItem {
  id?: number;
  domain: string;
  site_name?: string;
  cookie_value?: string;
  is_enabled?: number;
  has_cookie?: boolean;
  user_id?: string;
  created_at?: string;
  updated_at?: string;
}

export async function getSiteCookies(db: D1Database, includeValues: boolean = false): Promise<SiteCookieItem[]> {
  await ensureDatabaseSchema(db);
  try {
    const query = includeValues
      ? `SELECT id, domain, site_name, cookie_value, is_enabled, revision, created_at, updated_at, 1 as has_cookie FROM site_cookies ORDER BY domain ASC`
      : `SELECT id, domain, site_name, is_enabled, revision, created_at, updated_at, 1 as has_cookie FROM site_cookies ORDER BY domain ASC`;

    const { results } = await db.prepare(query).all<SiteCookieItem>();
    
    return (results || []).map(r => ({
      ...r,
      is_enabled: r.is_enabled !== undefined ? Number(r.is_enabled) : 1
    }));
  } catch (e) {
    console.error('[CookieVault] getSiteCookies error:', e);
    return [];
  }
}

export async function getSiteCookieForDomain(db: D1Database, targetDomain: string): Promise<string | null> {
  await ensureDatabaseSchema(db);
  try {
    const normalized = targetDomain.toLowerCase().replace(/^www\./, '');

    const { results } = await db.prepare(`
      SELECT domain, cookie_value, is_enabled
      FROM site_cookies
      WHERE is_enabled = 1
    `).all<{ domain: string; cookie_value: string; is_enabled: number }>();

    if (!results || results.length === 0) return null;

    for (const row of results) {
      const rowDomain = row.domain.toLowerCase().replace(/^www\./, '');
      if (normalized === rowDomain || normalized.endsWith('.' + rowDomain)) {
        return row.cookie_value;
      }
    }
    return null;
  } catch (e) {
    console.error('[CookieVault] getSiteCookieForDomain error:', e);
    return null;
  }
}

export async function saveSiteCookie(
  db: D1Database,
  domain: string,
  siteName: string,
  cookieValue: string
): Promise<void> {
  await ensureDatabaseSchema(db);
  const newRev = await bumpSyncRevision(db);
  const now = new Date().toISOString();
  const cleanDomain = domain.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  
  await db.prepare(`
    INSERT INTO site_cookies (domain, site_name, cookie_value, is_enabled, revision, created_at, updated_at)
    VALUES (?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET
      site_name = excluded.site_name,
      cookie_value = excluded.cookie_value,
      is_enabled = 1,
      revision = excluded.revision,
      updated_at = excluded.updated_at
  `).bind(cleanDomain, siteName || cleanDomain, cookieValue, newRev, now, now).run();
}

export async function toggleSiteCookie(db: D1Database, domain: string, isEnabled: boolean): Promise<boolean> {
  await ensureDatabaseSchema(db);
  const newRev = await bumpSyncRevision(db);
  const cleanDomain = domain.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const now = new Date().toISOString();

  const res = await db.prepare(`
    UPDATE site_cookies SET is_enabled = ?, revision = ?, updated_at = ? WHERE domain = ?
  `).bind(isEnabled ? 1 : 0, newRev, now, cleanDomain).run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function deleteSiteCookie(db: D1Database, domain: string): Promise<boolean> {
  await ensureDatabaseSchema(db);
  await bumpSyncRevision(db);
  const cleanDomain = domain.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const res = await db.prepare('DELETE FROM site_cookies WHERE domain = ?').bind(cleanDomain).run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function clearAllSiteCookies(db: D1Database): Promise<boolean> {
  await ensureDatabaseSchema(db);
  try {
    await bumpSyncRevision(db);
    await db.prepare('DELETE FROM site_cookies').run();
    return true;
  } catch (e) {
    console.error('[CookieVault] clearAllSiteCookies error:', e);
    return false;
  }
}

// -------------------------------------------------------------
// Zero-Trust API & Device Token System
// -------------------------------------------------------------

export async function sha256Hex(str: string): Promise<string> {
  const enc = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export function generateRandomToken(prefix: string = 'wfl_tok_'): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}${hex}`;
}

export async function getUniqueTokenLabel(db: D1Database, desiredLabel: string, excludeId?: number): Promise<string> {
  await ensureDatabaseSchema(db);
  const base = desiredLabel.trim() || 'Device Token';
  const rows = await db.prepare(`
    SELECT id, label FROM api_tokens WHERE revoked_at IS NULL
  `).all<{ id: number; label: string }>();

  const activeLabels = new Set(
    (rows.results || [])
      .filter(r => excludeId === undefined || r.id !== excludeId)
      .map(r => r.label.trim().toLowerCase())
  );

  if (!activeLabels.has(base.toLowerCase())) {
    return base;
  }

  let root = base;
  const match = base.match(/^(.*?)\s*\((\d+)\)$/);
  let counter = 2;
  if (match) {
    root = match[1].trim();
    counter = parseInt(match[2], 10) + 1;
  }

  while (activeLabels.has(`${root} (${counter})`.toLowerCase())) {
    counter++;
  }
  return `${root} (${counter})`;
}

export async function createApiToken(
  db: D1Database,
  label: string,
  prefix: string = 'wfl_tok_',
  expiresAt: string | null = null
): Promise<{ id: number; token: string; label: string; token_prefix: string; created_at: string }> {
  await ensureDatabaseSchema(db);
  const uniqueLabel = await getUniqueTokenLabel(db, label);
  const token = generateRandomToken(prefix);
  const tokenHash = await sha256Hex(token);
  const tokenPrefix = token.substring(0, 16) + '...';
  const now = new Date().toISOString();

  const res = await db.prepare(`
    INSERT INTO api_tokens (token_hash, token_prefix, label, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(tokenHash, tokenPrefix, uniqueLabel, now, expiresAt).run();

  const id = res.meta?.last_row_id ?? 0;
  return {
    id: Number(id),
    token,
    label: uniqueLabel,
    token_prefix: tokenPrefix,
    created_at: now
  };
}

export async function verifyApiToken(
  db: D1Database,
  token: string
): Promise<{ valid: boolean; tokenRow?: ApiTokenRow }> {
  if (!token || typeof token !== 'string') return { valid: false };
  await ensureDatabaseSchema(db);
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();

  const row = await db.prepare(`
    SELECT id, token_prefix, label, created_at, last_used_at, expires_at, revoked_at
    FROM api_tokens
    WHERE token_hash = ? AND revoked_at IS NULL
    LIMIT 1
  `).bind(tokenHash).first<ApiTokenRow>();

  if (!row) {
    return { valid: false };
  }

  if (row.expires_at && row.expires_at < now) {
    return { valid: false };
  }

  // Throttle last_used_at writes to at most once every 5 minutes per token
  const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (!lastUsedMs || (Date.now() - lastUsedMs) > 5 * 60 * 1000) {
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .bind(now, row.id)
      .run()
      .catch(() => {});
  }

  return { valid: true, tokenRow: row };
}

export async function getApiTokens(db: D1Database): Promise<ApiTokenRow[]> {
  await ensureDatabaseSchema(db);
  const res = await db.prepare(`
    SELECT id, token_prefix, label, created_at, last_used_at, expires_at, revoked_at
    FROM api_tokens
    ORDER BY id DESC
  `).all<ApiTokenRow>();
  return res.results || [];
}

export async function revokeApiToken(db: D1Database, id: number): Promise<boolean> {
  return deleteApiToken(db, id);
}

export async function deleteApiToken(db: D1Database, id: number): Promise<boolean> {
  await ensureDatabaseSchema(db);
  const res = await db.prepare(`
    DELETE FROM api_tokens WHERE id = ?
  `).bind(id).run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function renameApiToken(
  db: D1Database,
  id: number,
  newLabel: string
): Promise<{ success: boolean; label?: string; error?: string }> {
  await ensureDatabaseSchema(db);
  const cleanLabel = newLabel.trim();
  if (!cleanLabel) {
    return { success: false, error: 'Token label cannot be empty' };
  }

  const existing = await db.prepare(`
    SELECT id, label FROM api_tokens WHERE id = ? AND revoked_at IS NULL
  `).bind(id).first<{ id: number; label: string }>();

  if (!existing) {
    return { success: false, error: 'Token not found or revoked' };
  }

  const uniqueLabel = await getUniqueTokenLabel(db, cleanLabel, id);
  const res = await db.prepare(`
    UPDATE api_tokens SET label = ? WHERE id = ?
  `).bind(uniqueLabel, id).run();

  const changes = res.meta?.changes ?? 0;
  return { success: changes > 0, label: uniqueLabel };
}

// -------------------------------------------------------------
// Config & Vault Store (Master Password & Dedicated Feed Tokens)
// -------------------------------------------------------------

const dbConfigCaches = new WeakMap<object, Map<string, { value: string | null; timestamp: number }>>();
const CONFIG_CACHE_TTL_MS = 60_000; // 1-minute in-memory isolate cache to minimize D1 reads

function getConfigCache(db: D1Database): Map<string, { value: string | null; timestamp: number }> {
  let cache = dbConfigCaches.get(db as object);
  if (!cache) {
    cache = new Map();
    dbConfigCaches.set(db as object, cache);
  }
  return cache;
}

export function clearConfigCache(db?: D1Database): void {
  if (db) {
    dbConfigCaches.delete(db as object);
  }
}

export async function getConfig(db: D1Database, key: string): Promise<string | null> {
  const cache = getConfigCache(db);
  const cached = cache.get(key);
  if (cached && (Date.now() - cached.timestamp < CONFIG_CACHE_TTL_MS)) {
    return cached.value;
  }
  await ensureDatabaseSchema(db);
  const row = await db.prepare('SELECT value FROM config WHERE key = ?').bind(key).first<{ value: string }>();
  const val = row ? row.value : null;
  cache.set(key, { value: val, timestamp: Date.now() });
  return val;
}

export async function setConfig(db: D1Database, key: string, value: string): Promise<void> {
  await ensureDatabaseSchema(db);
  await db.prepare(`
    INSERT INTO config (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).bind(key, value).run();
  const cache = getConfigCache(db);
  cache.set(key, { value, timestamp: Date.now() });
}

export async function deleteConfig(db: D1Database, key: string): Promise<boolean> {
  await ensureDatabaseSchema(db);
  const res = await db.prepare('DELETE FROM config WHERE key = ?').bind(key).run();
  const cache = getConfigCache(db);
  cache.delete(key);
  return (res.meta?.changes ?? 0) > 0;
}

export async function hashPassword(
  password: string,
  saltHex?: string
): Promise<{ hashString: string; saltHex: string; hashHex: string }> {
  let saltBytes: Uint8Array;
  if (saltHex) {
    const matches = saltHex.match(/.{1,2}/g) || [];
    saltBytes = new Uint8Array(matches.map(byte => parseInt(byte, 16)));
  } else {
    saltBytes = crypto.getRandomValues(new Uint8Array(16));
  }
  const actualSaltHex = Array.from(saltBytes).map(b => b.toString(16).padStart(2, '0')).join('');

  const enc = new TextEncoder().encode(password);
  const keyMaterial = await crypto.subtle.importKey('raw', enc, { name: 'PBKDF2' }, false, ['deriveBits']);
  const iterations = 100000;
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const hashHex = Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, '0')).join('');
  const hashString = `pbkdf2:${iterations}:${actualSaltHex}:${hashHex}`;
  return { hashString, saltHex: actualSaltHex, hashHex };
}

export async function verifyPasswordHash(password: string, storedHashString: string): Promise<boolean> {
  if (!password || !storedHashString) return false;
  const parts = storedHashString.split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10);
  const saltHex = parts[2];
  const expectedHashHex = parts[3];
  if (!iterations || !saltHex || !expectedHashHex) return false;

  const matches = saltHex.match(/.{1,2}/g) || [];
  const saltBytes = new Uint8Array(matches.map(byte => parseInt(byte, 16)));
  const enc = new TextEncoder().encode(password);
  const keyMaterial = await crypto.subtle.importKey('raw', enc, { name: 'PBKDF2' }, false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const computedHashHex = Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, '0')).join('');
  return timingSafeCompare(computedHashHex, expectedHashHex);
}

export async function verifyMasterPassword(
  db: D1Database | undefined,
  env: Env,
  candidatePassword: string
): Promise<{ valid: boolean; migrated?: boolean }> {
  if (!candidatePassword) return { valid: false };

  if (db) {
    try {
      const stored = await getConfig(db, 'admin_password');
      if (stored) {
        const valid = await verifyPasswordHash(candidatePassword, stored);
        return { valid };
      }
    } catch (e) {}

    // No password in D1 yet: check env.AUTH_TOKEN
    const envSecret = env.AUTH_TOKEN;
    if (envSecret) {
      if (timingSafeCompare(candidatePassword, envSecret)) {
        // Auto-seed into D1
        try {
          const { hashString } = await hashPassword(candidatePassword);
          await setConfig(db, 'admin_password', hashString);
          return { valid: true, migrated: true };
        } catch (e) {
          return { valid: true };
        }
      }
      return { valid: false };
    }

    // Neither D1 nor env has password
    return { valid: false };
  }

  // Fallback if no D1 binding
  const envSecret = env.AUTH_TOKEN;
  if (!envSecret) return { valid: true };
  return { valid: timingSafeCompare(candidatePassword, envSecret) };
}

export async function setMasterPassword(db: D1Database, newPassword: string): Promise<void> {
  const { hashString } = await hashPassword(newPassword);
  await setConfig(db, 'admin_password', hashString);
}

export async function isMasterPasswordConfigured(db: D1Database | undefined, env: Env): Promise<boolean> {
  // 1. Fast path: If AUTH_TOKEN is set in environment, auth is guaranteed configured (0 D1 reads)
  if (Boolean(env.AUTH_TOKEN)) {
    return true;
  }
  // 2. Otherwise check D1 config table
  if (db) {
    try {
      const stored = await getConfig(db, 'admin_password');
      if (stored) return true;
    } catch (e) {}
  }
  return false;
}

// -------------------------------------------------------------
// Syndication Feed Token Management (RSS 2.0 & OPDS 1.2)
// -------------------------------------------------------------

function generateSecureRandomToken(length = 16): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let token = 'wf_';
  for (let i = 0; i < length - 3; i++) {
    token += chars[bytes[i] % chars.length];
  }
  return token;
}

export async function getOrCreateFeedToken(db: D1Database | undefined, env: Env): Promise<string> {
  if (db) {
    try {
      const stored = await getConfig(db, 'feed_token');
      if (stored && stored.trim().length > 0) {
        return stored.trim();
      }
    } catch (e) {}

    // Check env.READ_TOKEN fallback to seed
    if (env.READ_TOKEN && env.READ_TOKEN.trim().length > 0) {
      const token = env.READ_TOKEN.trim();
      try {
        await setConfig(db, 'feed_token', token);
      } catch (e) {}
      return token;
    }

    // Auto-generate clean 16-char token
    const token = generateSecureRandomToken(16);
    try {
      await setConfig(db, 'feed_token', token);
    } catch (e) {}
    return token;
  }

  return env.READ_TOKEN || 'wf_feed_dev_token';
}

export async function setFeedToken(db: D1Database, token: string): Promise<string> {
  const sanitized = token.trim();
  let finalToken = sanitized;
  if (!finalToken || finalToken === 'regenerate') {
    finalToken = generateSecureRandomToken(16);
  } else {
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(finalToken)) {
      throw new Error('Feed token must be 4-64 alphanumeric characters, underscores, or hyphens.');
    }
  }
  await setConfig(db, 'feed_token', finalToken);
  return finalToken;
}

export async function verifyFeedToken(
  db: D1Database | undefined,
  env: Env,
  candidateToken: string | null | undefined
): Promise<boolean> {
  if (!candidateToken || candidateToken.trim().length === 0) return false;
  const trimmed = candidateToken.trim();

  // 1. Verify against active feed token
  const activeFeedToken = await getOrCreateFeedToken(db, env);
  if (timingSafeCompare(trimmed, activeFeedToken)) {
    return true;
  }

  // 2. Or verify against active api_tokens row (e.g. PAT)
  if (db) {
    try {
      const check = await verifyApiToken(db, trimmed);
      if (check.valid) {
        return true;
      }
    } catch (e) {}
  }

  // Notice: Master password (AUTH_TOKEN / admin_password) is STRICTLY REJECTED here!
  return false;
}

export const DEFAULT_READING_WPM = 200;
export const MIN_READING_WPM = 100;
export const MAX_READING_WPM = 600;

export function clampReadingWpm(wpm: number): number {
  if (!Number.isFinite(wpm)) return DEFAULT_READING_WPM;
  return Math.min(MAX_READING_WPM, Math.max(MIN_READING_WPM, Math.round(wpm)));
}

/**
 * Reads the user's configured reading speed (WPM) from the D1 config table,
 * falling back to 200 WPM if unset or invalid.
 */
export async function getReadingWpm(db: D1Database | undefined): Promise<number> {
  if (!db) return DEFAULT_READING_WPM;
  const raw = await getConfig(db, 'reading_wpm');
  if (!raw) return DEFAULT_READING_WPM;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clampReadingWpm(parsed) : DEFAULT_READING_WPM;
}

/**
 * Persists the user's reading speed (WPM) to the D1 config table, clamped to [100, 600].
 */
export async function setReadingWpm(db: D1Database, wpm: number): Promise<number> {
  const clamped = clampReadingWpm(wpm);
  await setConfig(db, 'reading_wpm', String(clamped));
  return clamped;
}

export const READING_TIME_ALGO_VERSION = '2';

/**
 * One-shot migration that recalculates `reading_time` for existing entries when
 * upgrading to the hybrid word+character reading-time algorithm (`v2`).
 */
export async function backfillHashedUrlsIfNeeded(db: D1Database): Promise<number> {
  if (!db) return 0;
  try {
    const done = await getConfig(db, 'hashed_url_backfill_v1');
    if (done === '1') return 0;

    let updatedCount = 0;
    const PAGE_SIZE = 100;
    let lastId = 0;

    while (true) {
      const { results } = await db
        .prepare('SELECT id, url FROM entries WHERE id > ? AND hashed_url IS NULL AND url IS NOT NULL ORDER BY id ASC LIMIT ?')
        .bind(lastId, PAGE_SIZE)
        .all<{ id: number; url: string | null }>();
      const rows = results || [];
      if (rows.length === 0) break;

      lastId = rows[rows.length - 1].id;
      const stmts: D1PreparedStatement[] = [];
      for (const row of rows) {
        if (row.url) {
          stmts.push(
            db.prepare('UPDATE entries SET hashed_url = ? WHERE id = ?').bind(sha1Hex(row.url).toLowerCase(), row.id)
          );
        }
      }
      if (stmts.length > 0) {
        if (typeof (db as any).batch === 'function') {
          await (db as any).batch(stmts);
        } else {
          for (const s of stmts) await s.run();
        }
        updatedCount += stmts.length;
      }
      if (rows.length < PAGE_SIZE) break;
    }

    await setConfig(db, 'hashed_url_backfill_v1', '1');
    return updatedCount;
  } catch (err) {
    console.warn('Hashed URL backfill skipped/failed:', err);
    return 0;
  }
}

export async function backfillReadingTimesIfNeeded(db: D1Database): Promise<number> {
  if (!db) return 0;
  try {
    const currentVersion = await getConfig(db, 'reading_time_algo_version');
    if (currentVersion === READING_TIME_ALGO_VERSION) return 0;

    const PAGE_SIZE = 50;
    let lastId = 0;
    let totalUpdated = 0;
    let nextRev: number | null = null;
    const stmtSql = 'UPDATE entries SET reading_time = ?, revision = ? WHERE id = ?';

    while (true) {
      const { results } = await db
        .prepare('SELECT id, content, reading_time FROM entries WHERE id > ? ORDER BY id ASC LIMIT ?')
        .bind(lastId, PAGE_SIZE)
        .all<{ id: number; content: string; reading_time: number | null }>();
      const rows = results || [];
      if (rows.length === 0) break;

      lastId = rows[rows.length - 1].id;
      const pageUpdates: Array<{ id: number; readingTime: number }> = [];
      for (const row of rows) {
        const plainText = (row.content || '').replace(/<[^>]+>/g, ' ');
        const nextTime = calculateReadingTime(plainText);
        if (nextTime !== (row.reading_time || 1)) {
          pageUpdates.push({ id: row.id, readingTime: nextTime });
        }
      }

      if (pageUpdates.length > 0) {
        if (nextRev === null) {
          nextRev = await bumpSyncRevision(db);
        }
        if (typeof (db as any).batch === 'function') {
          const batchStmts = pageUpdates.map((u) => db.prepare(stmtSql).bind(u.readingTime, nextRev, u.id));
          await (db as any).batch(batchStmts);
        } else {
          for (const u of pageUpdates) {
            await db.prepare(stmtSql).bind(u.readingTime, nextRev, u.id).run();
          }
        }
        totalUpdated += pageUpdates.length;
      }

      if (rows.length < PAGE_SIZE) break;
    }

    await setConfig(db, 'reading_time_algo_version', READING_TIME_ALGO_VERSION);
    return totalUpdated;
  } catch (err) {
    console.warn('Reading time backfill skipped/failed:', err);
    return 0;
  }
}
