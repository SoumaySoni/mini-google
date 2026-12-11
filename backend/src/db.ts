/**
 * PostgreSQL Database Module for Storing Crawled Pages
 *
 * Responsibilities:
 * 1. Initialize the PostgreSQL connection (supports external PostgreSQL via DATABASE_URL or persistent embedded PostgreSQL via PGlite).
 * 2. Manage the `pages` table schema with essential fields:
 *    - url (TEXT UNIQUE NOT NULL)
 *    - title (TEXT)
 *    - html (TEXT NOT NULL)
 *    - status (INTEGER NOT NULL)
 *    - content_type (TEXT)
 *    - crawled_at (TIMESTAMP WITH TIME ZONE)
 * 3. Provide transactional CRUD functions (savePage, getPageByUrl, getPages, getPageCount).
 */

import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import { Pool, QueryResult } from "pg";
import { PGlite } from "@electric-sql/pglite";

// Load environment variables from .env if present
dotenv.config();

export interface StoredPageInput {
  url: string;
  title: string | null;
  html: string;
  pageText?: string | null;
  status: number;
  contentType: string | null;
  crawledAt?: Date | string;
}

export interface StoredPageRecord {
  id: number;
  url: string;
  title: string | null;
  page_text?: string | null;
  status: number;
  content_type: string | null;
  crawled_at: string | Date;
  html?: string;
  byte_length?: number;
}

// Database client abstraction supporting both pg.Pool and PGlite
interface DatabaseClient {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[]; rowCount?: number | null }>;
  close?(): Promise<void>;
  type: "external" | "embedded";
}

let dbClient: DatabaseClient | null = null;
let isInitializing: Promise<DatabaseClient> | null = null;

/**
 * Initializes and returns the active PostgreSQL client.
 * Connects to process.env.DATABASE_URL if available; otherwise initializes persistent PGlite in backend/data/postgres.
 */
export async function getDb(): Promise<DatabaseClient> {
  if (dbClient) {
    return dbClient;
  }

  if (isInitializing) {
    return isInitializing;
  }

  isInitializing = (async () => {
    const databaseUrl = process.env.DATABASE_URL?.trim();

    if (databaseUrl) {
      console.log(`🔌 Connecting to external PostgreSQL at ${databaseUrl.replace(/:[^:@]+@/, ":****@")}...`);
      const pool = new Pool({
        connectionString: databaseUrl,
        ssl: databaseUrl.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined,
      });

      // Verify connection
      const testResult = await pool.query("SELECT version();");
      console.log(`✅ Connected to external PostgreSQL: ${testResult.rows[0].version.split(",")[0]}`);

      dbClient = {
        query: async <T = any>(sql: string, params?: any[]) => {
          const res = await pool.query(sql, params);
          return { rows: res.rows as T[], rowCount: res.rowCount };
        },
        close: async () => {
          await pool.end();
        },
        type: "external",
      };
    } else {
      const dataDir = path.resolve(__dirname, "../data/postgres");
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      console.log(`📦 Using persistent embedded PostgreSQL (PGlite) at: ${dataDir}`);
      const pglite = new PGlite(dataDir);
      await pglite.waitReady;

      console.log(`✅ Embedded PostgreSQL engine initialized successfully!`);

      dbClient = {
        query: async <T = any>(sql: string, params?: any[]) => {
          const res = await pglite.query<T>(sql, params);
          return { rows: res.rows, rowCount: res.rows.length };
        },
        close: async () => {
          await pglite.close();
        },
        type: "embedded",
      };
    }

    return dbClient;
  })();

  const client = await isInitializing;
  isInitializing = null;
  return client;
}

/**
 * Creates the `pages` table and supporting indexes if they do not exist.
 */
export async function initDb(): Promise<void> {
  const db = await getDb();

  await db.query(`
    CREATE TABLE IF NOT EXISTS pages (
      id SERIAL PRIMARY KEY,
      url TEXT UNIQUE NOT NULL,
      title TEXT,
      html TEXT NOT NULL,
      page_text TEXT,
      status INTEGER NOT NULL,
      content_type TEXT,
      crawled_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      search_vector TSVECTOR GENERATED ALWAYS AS (
        setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
        setweight(to_tsvector('english', regexp_replace(COALESCE(url, ''), '[^a-zA-Z0-9]+', ' ', 'g')), 'B') ||
        setweight(to_tsvector('english', COALESCE(page_text, '')), 'C')
      ) STORED
    );
  `);

  // Ensure existing tables get the generated search_vector column
  await db.query(`
    ALTER TABLE pages
    ADD COLUMN IF NOT EXISTS search_vector TSVECTOR GENERATED ALWAYS AS (
      setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
      setweight(to_tsvector('english', regexp_replace(COALESCE(url, ''), '[^a-zA-Z0-9]+', ' ', 'g')), 'B') ||
      setweight(to_tsvector('english', COALESCE(page_text, '')), 'C')
    ) STORED;
  `);

  await db.query(`CREATE INDEX IF NOT EXISTS idx_pages_url ON pages(url);`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_pages_crawled_at ON pages(crawled_at DESC);`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_pages_search_vector ON pages USING GIN (search_vector);`);

  // Sync sequence to avoid collision if data was modified
  try {
    await db.query(`SELECT setval(pg_get_serial_sequence('pages', 'id'), COALESCE((SELECT MAX(id) FROM pages), 1), (SELECT COUNT(*) > 0 FROM pages));`);
  } catch {}

  console.log(`📑 PostgreSQL schema verified: 'pages' table ready.`);
}

/**
 * Saves or updates a crawled page in PostgreSQL.
 * If the URL already exists, it updates the record with the latest crawl information.
 *
 * @param page - The crawled page details to store.
 * @returns The saved page record with generated id and timestamps.
 */
export async function savePage(page: StoredPageInput): Promise<StoredPageRecord> {
  const db = await getDb();

  const upsertSql = `
    INSERT INTO pages (url, title, html, page_text, status, content_type, crawled_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (url) DO UPDATE SET
      title = EXCLUDED.title,
      html = EXCLUDED.html,
      page_text = EXCLUDED.page_text,
      status = EXCLUDED.status,
      content_type = EXCLUDED.content_type,
      crawled_at = EXCLUDED.crawled_at
    RETURNING id, url, title, page_text, status, content_type, crawled_at;
  `;

  const crawledAt = page.crawledAt ? new Date(page.crawledAt).toISOString() : new Date().toISOString();

  const result = await db.query<StoredPageRecord>(upsertSql, [
    page.url,
    page.title,
    page.html,
    page.pageText ?? null,
    page.status,
    page.contentType,
    crawledAt,
  ]);

  return result.rows[0];
}

/**
 * Retrieves a stored page by its URL, optionally including the raw HTML.
 */
export async function getPageByUrl(
  url: string,
  includeHtml: boolean = false
): Promise<StoredPageRecord | null> {
  const db = await getDb();

  const selectSql = includeHtml
    ? `SELECT id, url, title, html, status, content_type, crawled_at, LENGTH(html) as byte_length FROM pages WHERE url = $1 LIMIT 1;`
    : `SELECT id, url, title, status, content_type, crawled_at, LENGTH(html) as byte_length FROM pages WHERE url = $1 LIMIT 1;`;

  const result = await db.query<StoredPageRecord>(selectSql, [url]);
  return result.rows[0] || null;
}

/**
 * Retrieves a list of stored pages ordered by most recently crawled.
 */
export async function getPages(
  limit: number = 50,
  offset: number = 0,
  includeHtml: boolean = false
): Promise<{ total: number; pages: StoredPageRecord[] }> {
  const db = await getDb();

  const countSql = `SELECT COUNT(*)::INTEGER as count FROM pages;`;
  const countRes = await db.query<{ count: number }>(countSql);
  const total = Number(countRes.rows[0]?.count || 0);

  const selectSql = includeHtml
    ? `SELECT id, url, title, html, status, content_type, crawled_at, LENGTH(html) as byte_length FROM pages ORDER BY crawled_at DESC LIMIT $1 OFFSET $2;`
    : `SELECT id, url, title, status, content_type, crawled_at, LENGTH(html) as byte_length FROM pages ORDER BY crawled_at DESC LIMIT $1 OFFSET $2;`;

  const result = await db.query<StoredPageRecord>(selectSql, [limit, offset]);

  return {
    total,
    pages: result.rows,
  };
}

/**
 * Returns the total count of pages currently stored in PostgreSQL.
 */
export async function getPageCount(): Promise<number> {
  const db = await getDb();
  const res = await db.query<{ count: number }>(`SELECT COUNT(*)::INTEGER as count FROM pages;`);
  return Number(res.rows[0]?.count || 0);
}

/**
 * Removes all pages from the table (useful for clean test resets).
 */
export async function clearPages(): Promise<number> {
  const db = await getDb();
  const res = await db.query(`DELETE FROM pages;`);
  return res.rowCount || 0;
}

/**
 * Search result item representing a matching page with snippet.
 */
export interface SearchResultItem {
  id: number;
  url: string;
  title: string | null;
  snippet: string;
}

/**
 * Paginated search response returned by searchPagesPaginated.
 */
export interface PaginatedSearchResult {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
  results: SearchResultItem[];
}

/**
 * Extracts a concise snippet centered around the query keyword or first matching term.
 */
export function generateSnippet(text: string | null | undefined, query: string, maxLength: number = 180): string {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;

  const lowerText = clean.toLowerCase();
  const trimmedQuery = query.trim().toLowerCase();
  let matchIndex = trimmedQuery ? lowerText.indexOf(trimmedQuery) : -1;
  let matchLength = trimmedQuery.length;

  // Fall back to the earliest matching individual query term for multi-word queries
  if (matchIndex === -1 && trimmedQuery) {
    const terms = trimmedQuery.split(/\s+/).filter((t) => t.length > 0);
    for (const term of terms) {
      const idx = lowerText.indexOf(term);
      if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
        matchIndex = idx;
        matchLength = term.length;
      }
    }
  }

  if (matchIndex === -1) {
    return clean.slice(0, maxLength).trim() + "...";
  }

  const start = Math.max(0, matchIndex - 40);
  const end = Math.min(clean.length, matchIndex + matchLength + 100);

  let snippet = clean.slice(start, end).trim();
  if (start > 0) snippet = "..." + snippet;
  if (end < clean.length) snippet = snippet + "...";

  return snippet;
}

/**
 * Performs a weighted PostgreSQL Full-Text Search (FTS) across page titles, URLs, and body text,
 * returning both the paginated results slice and total match count.
 *
 * Ranking signals:
 * - Weighted tsvector: Title (A = 1.0) > URL tokens (B = 0.4) > Body text (C = 0.2)
 * - Length-normalized ts_rank (flag 1: divides by 1 + log(document length))
 * - Exact-match boosts for title (+0.5), URL (+0.3), and phrase match (+0.25)
 * - Freshness tie-breaker (crawled_at DESC)
 *
 * @param query - The user search string.
 * @param page - 1-based page number (default: 1).
 * @param limit - Maximum number of matching pages per page (default: 10).
 */
export async function searchPagesPaginated(
  query: string,
  page: number = 1,
  limit: number = 10
): Promise<PaginatedSearchResult> {
  const trimmed = query.trim();
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  const safePage = Math.max(1, Math.floor(page) || 1);
  const offset = (safePage - 1) * safeLimit;

  if (!trimmed) {
    return {
      total: 0,
      page: safePage,
      limit: safeLimit,
      totalPages: 0,
      hasNextPage: false,
      hasPrevPage: false,
      results: [],
    };
  }

  const db = await getDb();

  const sql = `
    WITH queries AS (
      SELECT
        plainto_tsquery('english', $1) AS tsq,
        phraseto_tsquery('english', $1) AS phrase_tsq
    )
    SELECT
      p.id,
      p.url,
      p.title,
      p.page_text,
      COUNT(*) OVER()::INTEGER AS total_count,
      (
        ts_rank('{0.1, 0.2, 0.4, 1.0}', p.search_vector, q.tsq, 1) +
        CASE WHEN p.title ILIKE '%' || $1 || '%' THEN 0.5 ELSE 0 END +
        CASE WHEN p.url ILIKE '%' || $1 || '%' THEN 0.3 ELSE 0 END +
        CASE WHEN p.search_vector @@ q.phrase_tsq THEN 0.25 ELSE 0 END
      ) AS rank
    FROM pages p, queries q
    WHERE p.search_vector @@ q.tsq
    ORDER BY rank DESC, p.crawled_at DESC
    LIMIT $2 OFFSET $3;
  `;

  const res = await db.query<{
    id: number;
    url: string;
    title: string | null;
    page_text: string | null;
    total_count: number;
  }>(sql, [trimmed, safeLimit, offset]);

  let total = res.rows.length > 0 ? Number(res.rows[0].total_count) : 0;

  // If offset is past the last page, query the actual total count so pagination metadata stays accurate
  if (res.rows.length === 0 && offset > 0) {
    const countSql = `
      SELECT COUNT(*)::INTEGER AS total_count
      FROM pages
      WHERE search_vector @@ plainto_tsquery('english', $1);
    `;
    const countRes = await db.query<{ total_count: number }>(countSql, [trimmed]);
    total = Number(countRes.rows[0]?.total_count || 0);
  }

  const totalPages = total > 0 ? Math.ceil(total / safeLimit) : 0;

  return {
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasNextPage: safePage < totalPages,
    hasPrevPage: safePage > 1 && totalPages > 0,
    results: res.rows.map((row) => ({
      id: Number(row.id),
      url: row.url,
      title: row.title || row.url,
      snippet: generateSnippet(row.page_text, trimmed),
    })),
  };
}

/**
 * Performs a weighted PostgreSQL Full-Text Search (FTS) across page titles, URLs, and body text.
 *
 * @param query - The user search string.
 * @param limit - Maximum number of matching pages to return (default: 50).
 */
export async function searchPages(query: string, limit: number = 50): Promise<SearchResultItem[]> {
  const { results } = await searchPagesPaginated(query, 1, limit);
  return results;
}

/**
 * Closes the active database connection.
 */
export async function closeDb(): Promise<void> {
  if (dbClient?.close) {
    await dbClient.close();
    dbClient = null;
  }
}
