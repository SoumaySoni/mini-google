# Mini Google

A full-stack search engine built from scratch to explore how real web crawlers, URL frontiers, PostgreSQL Full-Text Search (FTS), relevance ranking, and search UIs work end-to-end.

---

## 1. What Mini Google Is

Mini Google is a working vertical slice of a modern search engine:

- **Crawls** websites starting from a seed URL using a concurrent worker pool
- **Respects** `robots.txt` rules (`Allow`, `Disallow`, `User-agent: *`, and `MiniGoogleBot`)
- **Extracts** page `<title>`, clean visible `page_text`, and normalized same-domain links using Cheerio
- **Persists** crawled pages in PostgreSQL (`mini_google.pages`) via Prisma ORM
- **Indexes** pages automatically with a PostgreSQL `GENERATED ALWAYS ... STORED` `tsvector` column and a **GIN index**
- **Ranks** search results using weighted FTS (`Title > URL > Body`) + exact-match & phrase boosts
- **Serves** paginated JSON results over Express (`GET /api/search`) to a Google-inspired Next.js UI

---

## 2. Architecture

```text
                        ┌───────────────────────────────────┐
                        │        Next.js Frontend (:3000)   │
                        │  / (Home)    /search?q=...&page=1 │
                        └─────────────────┬─────────────────┘
                                          │ HTTP / JSON
                                          ▼
                        ┌───────────────────────────────────┐
                        │      Express Backend (:5000)      │
                        │  GET /api/health   POST /api/crawl│
                        │  GET /api/search   GET /api/pages │
                        └────────┬─────────────────┬────────┘
                                 │                 │
             ┌───────────────────▼───┐         ┌───▼────────────────────────┐
             │  Concurrent Crawler   │         │  PostgreSQL Search Engine  │
             │  - UrlFrontier        │         │  - Weighted search_vector  │
             │  - 3 Async Workers    │         │  - GIN index               │
             │  - robots.txt checker │         │  - ts_rank + boosts        │
             │  - Retry & timeout    │         │  - Snippet + pagination    │
             └───────────────────┬───┘         └───────────────▲────────────┘
                                 │                             │
                                 ▼                             │
                        ┌──────────────────────────────────────┴───┐
                        │          PostgreSQL (mini_google)        │
                        │  pages (id, url, title, html, page_text, │
                        │         status, content_type, crawled_at,│
                        │         search_vector [GIN])             │
                        └──────────────────────────────────────────┘
```

---

## 3. Project Structure

```text
mini_google/
├── docker-compose.yml              # Optional multi-container setup (Postgres + Backend + Frontend)
├── package.json                    # Root convenience scripts (concurrently)
├── backend/
│   ├── Dockerfile
│   ├── prisma.config.ts            # Prisma 8 ORM config
│   ├── package.json
│   └── src/
│       ├── index.ts                # Express API server (/api/health, /api/crawl, /api/search, /api/pages)
│       ├── crawler.ts              # Worker pool orchestrator, fetchWebpage() with retries, CrawlerStats
│       ├── frontier.ts             # UrlFrontier (FIFO queue, claimNext(), seen & visited deduplication)
│       ├── extractor.ts            # Cheerio extractLinks() and extractText()
│       ├── normalizer.ts           # URL resolution, protocol filtering, fragment stripping
│       ├── robots.ts               # robots.txt fetcher, origin cache, rule parser, isUrlAllowed()
│       ├── page-repository.ts      # Prisma upsert repository (saveCrawledPage)
│       ├── db.ts                   # Schema init, GIN index, weighted FTS + pagination, snippet helper
│       ├── view-db.ts              # CLI helper to inspect stored pages
│       ├── test-robots.ts          # Unit + live robots.txt test suite
│       └── prisma/
│           ├── contract.prisma     # Prisma 8 Page model mapped to pages table
│           ├── contract.json       # Emitted Prisma contract
│           ├── contract.d.ts       # Emitted TypeScript types
│           └── db.ts               # Typed Prisma PostgreSQL client
└── frontend/
    ├── Dockerfile
    ├── package.json
    └── app/
        ├── page.tsx                # Google-style Home search page + live backend health badge
        └── search/
            └── page.tsx            # Search results UI (highlighting, skeletons, errors, pagination)
```

---

## 4. How Crawling Works

Each crawl starts from a normalized seed URL (`crawl(startUrl, maxPages, options)` in `backend/src/crawler.ts`):

1. **Normalize & Seed**: Validates the seed URL (`http:` / `https:`) and pushes it into `UrlFrontier`.
2. **Claim & Check**: A worker claims the next URL via `frontier.claimNext()`, skips it if already visited, and checks `isUrlAllowed()` against `/robots.txt`.
3. **Fetch & Parse (`fetchWebpage`)**:
   - Requests HTML with `MiniGoogleBot/1.0` headers and an `AbortSignal.timeout(timeoutMs)` timeout.
   - Extracts `<title>` (falling back to headings/URL), cleans visible `page_text` (`extractText`), and extracts links (`extractLinks`).
4. **Persist**: Upserts the page into `pages` via `saveCrawledPage()` (Prisma ORM).
5. **Discover & Enqueue**: Filters extracted links to the same domain (`isSameDomain`), deduplicates against `visited` and `seen`, and adds new URLs back into `UrlFrontier`.
6. **Observability (`CrawlerStats`)**: Tracks `workers`, `pagesAttempted`, `pagesSucceeded`, `pagesFailed`, `pagesBlockedByRobots`, `urlsDiscovered`, `urlsQueued`, `retries`, `durationMs`, `throughput`, and `queueRemaining` in memory and prints a summary at completion.

---

## 5. How the Frontier and Workers Work

- **Atomic Claiming (`backend/src/frontier.ts`)**:
  - `claimNext()` runs synchronously in Node's single-threaded event loop: it dequeues the next URL (FIFO), skips any URL already in `visited`, and returns `null` when empty.
  - Because `seen` retains every queued/claimed URL, `add()` and `addMany()` never re-queue a URL that is already queued, in-flight, or crawled.
- **Worker Pool (`backend/src/crawler.ts`)**:
  - Launches `concurrency` async workers (default: `3`) sharing the same `UrlFrontier`.
  - **Safe Completion Condition**: An empty frontier does **not** terminate the crawl if `activeWorkers > 0`, because an in-flight worker may still discover and enqueue new links. Idle workers sleep via `waitForWork()` and wake via `notifyWaiters()` when new links are queued or when `activeWorkers` drops to `0`.

---

## 6. How `robots.txt` Is Handled

Implemented in `backend/src/robots.ts`:

- Extracts the site origin (`https://example.com`) and requests `/robots.txt`, caching parsed rules per origin in memory (`robotsCache`).
- Supports `User-agent: MiniGoogleBot` (preferred) and `User-agent: *` fallback, `Allow`, `Disallow`, comments (`#`), and empty `Disallow:` (allow all).
- Uses longest-prefix matching when `Allow` and `Disallow` overlap.
- Gracefully allows crawling if `/robots.txt` returns `404` or cannot be fetched.
- When blocked, `crawler.ts` logs `Blocked by robots.txt: <url>`, increments `pagesBlockedByRobots`, and continues to the next URL without counting it as crawled.

---

## 7. Retry & Failure Handling

Implemented in `fetchWebpage()` (`backend/src/crawler.ts`):

- Retries automatically on network errors, request timeouts (`AbortSignal.timeout`), and HTTP `5xx` responses (`500`, `502`, `503`, etc.).
- Configurable `maxRetries` (default: `3`) and `retryDelayMs` (default: `1000ms`), logging `Fetch failed: <url>`, `Retry 1/3 ...`, and `Giving up: <url>`.
- Exhausted failures increment `pagesFailed` and record an error entry on `CrawledPage` without crashing the worker pool.

---

## 8. PostgreSQL Schema

Managed by `initDb()` in `backend/src/db.ts` and mapped in `backend/src/prisma/contract.prisma`:

| Column | Type | Notes |
|---|---|---|
| `id` | `SERIAL PRIMARY KEY` | Auto-incrementing page ID |
| `url` | `TEXT UNIQUE NOT NULL` | Canonical page URL (conflict key for upserts) |
| `title` | `TEXT` | Extracted `<title>` |
| `html` | `TEXT NOT NULL` | Raw HTML source |
| `page_text` | `TEXT` | Cleaned visible text (`<script>`, `<style>`, `<noscript>` stripped) |
| `status` | `INTEGER NOT NULL` | HTTP status code |
| `content_type` | `TEXT` | Response `Content-Type` header |
| `crawled_at` | `TIMESTAMPTZ` | Timestamp of last crawl |
| `search_vector` | `TSVECTOR GENERATED ALWAYS AS (...) STORED` | Auto-maintained weighted full-text vector |

Indexes:
- `pages_url_key` / `idx_pages_url` on `(url)`
- `idx_pages_crawled_at` on `(crawled_at DESC)`
- `idx_pages_search_vector` using `GIN (search_vector)`

---

## 9. Full-Text Search + GIN Index

Instead of computing `to_tsvector()` dynamically on every query, PostgreSQL automatically maintains `search_vector` on every insert/upsert:

```sql
setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
setweight(to_tsvector('english', regexp_replace(COALESCE(url, ''), '[^a-zA-Z0-9]+', ' ', 'g')), 'B') ||
setweight(to_tsvector('english', COALESCE(page_text, '')), 'C')
```

Queries filter with `WHERE p.search_vector @@ plainto_tsquery('english', $1)` backed by `idx_pages_search_vector` (`GIN`), keeping search fast as the `pages` table grows.

---

## 10. Search Ranking

Implemented in `searchPagesPaginated()` (`backend/src/db.ts`):

- **Field Weights**: Title (`A = 1.0`) > URL tokens (`B = 0.4`) > Body text (`C = 0.2`)
- **Length Normalization**: `ts_rank('{0.1, 0.2, 0.4, 1.0}', p.search_vector, q.tsq, 1)` (`1 + log(document length)`)
- **Relevance Boosts**:
  - Exact substring match in `title` (`+0.5`)
  - Exact substring match in `url` (`+0.3`)
  - Exact phrase match via `phraseto_tsquery('english', $1)` (`+0.25`)
- **Tie-Breaker**: `ORDER BY rank DESC, p.crawled_at DESC`
- **Snippets**: `generateSnippet()` extracts a ~180-character window centered around the matched query (or earliest matching term).

---

## 11. Pagination

- **Backend (`GET /api/search?q=<query>&page=1&limit=10`)**:
  - Uses `COUNT(*) OVER()` with `LIMIT $2 OFFSET $3` (clamped `limit` `1..50`, `page >= 1`).
  - Returns `total`, `page`, `limit`, `totalPages`, `hasNextPage`, `hasPrevPage`, and `results`.
- **Frontend (`/search?q=...&page=...`)**:
  - Reads `page` from URL search params, displays result ranges (`Page 1 of 3 (1–10 of 25 results)`), and renders a compact sliding-window page bar (`Previous`, page numbers, `Next`).

---

## 12. API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Checks backend & PostgreSQL connectivity and returns `storedPages` count |
| `GET` | `/api/search?q=<query>&page=1&limit=10` | Paginated, ranked FTS search across `pages` (`400` if `q` is empty) |
| `POST` | `/api/crawl` | Crawls `url` with optional `maxPages` / `limit` (`{ "url": "...", "maxPages": 5 }`) |
| `GET` | `/api/crawl?url=<url>&maxPages=5` | Same crawl trigger via query parameters |
| `GET` | `/api/pages?limit=50&offset=0&includeHtml=false` | Lists stored pages ordered by `crawled_at DESC` |
| `GET` | `/api/pages/by-url?url=<url>` | Retrieves a single stored page (including `html`) by URL |

---

## 13. Local Setup

### Prerequisites
- **Node.js** 20+ (tested on Node 24)
- **PostgreSQL** 15+ (tested on PostgreSQL 18; `backend/src/db.ts` also supports embedded PGlite when `DATABASE_URL` is omitted, while Prisma uses `DATABASE_URL`)

### 1. Install dependencies
```bash
npm install --prefix backend
npm install --prefix frontend
```

### 2. Configure environment (`backend/.env`)
Create/update `backend/.env`:
```env
PORT=5000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/mini_google
```
Ensure the `mini_google` database exists in PostgreSQL.

### 3. Emit Prisma contract (if modified)
```bash
cd backend
npx prisma contract emit
```

---

## 14. How to Run Frontend & Backend

### Run Backend & Frontend separately
```bash
# Terminal 1 — Backend (:5000)
npm run dev --prefix backend

# Terminal 2 — Frontend (:3000)
npm run dev --prefix frontend
```

### Run CLI Crawler directly
```bash
cd backend
npx tsx src/crawler.ts https://quotes.toscrape.com 6
```

### Run Tests & Checks
```bash
# TypeScript checks
cd backend && npx tsc --noEmit
cd frontend && npx tsc --noEmit

# Robots.txt unit + live test suite
cd backend && npx tsx src/test-robots.ts
```

---

## 15. Docker Setup (Optional Future Step)

A `docker-compose.yml` and service Dockerfiles (`backend/Dockerfile`, `frontend/Dockerfile`) are included for running **Frontend → Backend → PostgreSQL** together without installing Node or PostgreSQL locally:

```bash
docker compose up --build
```

> **Note:** Docker configuration is implemented in the repository; container runtime verification is pending on a machine with Docker installed.

---

## 16. Example Results

### Crawler Output (3 Workers, 6 Pages)
```text
========== Crawl Statistics ==========
Workers:              3
Pages attempted:      6
Pages succeeded:      6
Pages failed:         0
Blocked by robots:    0

URLs discovered:      117
URLs queued:          51
Retries:              0

Duration:             3.46s
Throughput:           1.73 pages/sec
Queue remaining:      45
======================================
```

### Search API (`GET /api/search?q=Einstein&page=1&limit=2`)
```json
{
  "success": true,
  "query": "Einstein",
  "total": 5,
  "page": 1,
  "limit": 2,
  "totalPages": 3,
  "hasNextPage": true,
  "hasPrevPage": false,
  "results": [
    {
      "id": 4,
      "url": "http://quotes.toscrape.com/author/Albert-Einstein/",
      "title": "Quotes to Scrape",
      "snippet": "Quotes to Scrape Login Albert Einstein Born: March 14, 1879 in Ulm, Germany..."
    },
    {
      "id": 2,
      "url": "https://quotes.toscrape.com/",
      "title": "Quotes to Scrape",
      "snippet": "...thout changing our thinking.” by Albert Einstein (about) Tags: change..."
    }
  ]
}
```

---

## 17. Future Improvements

- **Distributed / Persistent Frontier**: Move `UrlFrontier` and `visited` tracking to Redis or PostgreSQL for multi-process / resumable crawls.
- **Per-Host Rate Limiting**: Enforce domain-level crawl politeness delays across workers.
- **Link Graph & PageRank**: Store outgoing/incoming link edges in a `links` table to add authority/PageRank signals alongside `ts_rank`.
- **PostgreSQL `ts_headline`**: Generate highlighted snippets directly inside PostgreSQL for even more accurate multi-term excerpts.
- **Docker Runtime Verification & Cloud Deployment**: Verify `docker compose up --build` and deploy to Render/Railway + Vercel/Neon.

