# Mini Google — Google-Level Interview Prep & Deep-Dive Question Bank

This guide turns **Mini Google** into a complete interview preparation workbook. Every question is grounded in the actual architecture, code, and trade-offs you built across `backend/` and `frontend/`.

---

## 1. Project Architecture

1. **Walk me through the end-to-end data flow of Mini Google** — from a user entering a seed URL or search query to receiving ranked results.
2. **Why did you separate the crawler, page repository (`page-repository.ts`), database layer (`db.ts`), and Express API (`index.ts`)?** How would you refactor them if the crawler needed to run as a separate microservice?
3. **Why did you store both raw `html` and cleaned `page_text` in PostgreSQL?** What are the storage vs. recomputation trade-offs?
4. **If you had to scale Mini Google from 1,000 pages to 100 million pages, which components break first and why?**

---

## 2. HTTP & Networking

1. **What happens step-by-step when `fetchWebpage()` calls `fetch(url)`?** (DNS resolution, TCP handshake, TLS handshake, HTTP request/response, redirects).
2. **Why did you pass `redirect: "follow"` in `fetchWebpage()` and also track `response.url` as visited?** What bug happens if you only mark the original URL as visited?
3. **Why is `AbortSignal.timeout(timeoutMs)` critical for a web crawler?** What happens to a worker pool if a single server hangs indefinitely without a timeout?
4. **Why do you send a custom `User-Agent` (`MiniGoogleBot/1.0`)?** How do real websites use `User-Agent` for rate limiting, blocking, and `robots.txt` matching?
5. **What is the difference between HTTP 3xx, 4xx, and 5xx status codes in a crawler?** Why does `fetchWebpage()` retry `5xx` errors (`response.status >= 500`) but *not* `404` or `403`?

---

## 3. Web Crawling & HTML Parsing

1. **How does `extractLinks()` + `normalizer.ts` convert raw `<a href="...">` tags into crawlable URLs?**
2. **Why must URLs be normalized before deduplication?** Give 4 examples of different raw `href` strings that point to the exact same page (e.g., `/about`, `/about#team`, `./about`, `https://example.com/about/`).
3. **Why does `normalizer.ts` reject `javascript:`, `mailto:`, `tel:`, and `data:` links and strip `#fragments`?**
4. **How does `isSameDomain()` prevent the crawler from wandering across the entire internet?** How does it handle `www.` vs non-`www.` and `localhost` ports?
5. **How does `extractText()` in `extractor.ts` avoid smashing words together across `<h1>` and `<p>` tags?** Why do you strip `<script>`, `<style>`, and `<noscript>` first?
6. **What happens if a website is a Single Page Application (SPA) rendered purely with client-side JavaScript?** Why won't `fetch()` + `cheerio` see its content, and how would you handle it at scale?

---

## 4. URL Frontier & Deduplication

1. **What is a URL Frontier, and how does `UrlFrontier` in `backend/src/frontier.ts` work?**
2. **Why does `UrlFrontier` maintain both `seen` and `visited` sets instead of just checking `queue.includes(url)`?**
   - Compare $O(1)$ `Set` lookup vs. $O(N)$ `Array.includes()` at 1 million URLs.
3. **Why did `UrlFrontier.next()` compact `this.queue` using `this.head` instead of calling `this.queue.shift()`?**
   - Compare $O(1)$ amortized index pointer vs. $O(N)$ array shifting.
4. **How much memory does `Set<string>` use at 100 million URLs?** How do real search engines solve URL deduplication at web scale (e.g., **Bloom filters**, URL hashing, sharded key-value stores)?
5. **What happens to your in-memory `UrlFrontier` if the Node.js process crashes mid-crawl?** How would you make it persistent and resumable (Redis / PostgreSQL)?

---

## 5. Concurrency & Worker Pools

1. **Why did increasing `concurrency` from `1` to `3` improve throughput from `1.28 pages/sec` to `5.74 pages/sec`?**
   - Explain I/O-bound vs. CPU-bound workloads in Node.js.
2. **How does Node.js run 3 workers "concurrently" if JavaScript is single-threaded?** (Event loop, libuv, non-blocking network I/O).
3. **What happens if you set `concurrency = 1000` on a single machine?** (File descriptor limits, TCP port exhaustion, memory spike, DNS bottlenecks, getting IP-banned by target servers).
4. **How do you balance concurrency with politeness?** Why is global `delayMs` different from **per-host politeness** (e.g., 1 request/sec per domain while crawling 100 different domains in parallel)?

---

## 6. Race Conditions & Synchronization

1. **Why is `frontier.claimNext()` safe from two workers claiming the same URL in Node.js?**
   - What would happen if `claimNext()` had an `await` inside it before advancing `this.head`?
2. **Explain the "Empty Frontier ≠ Crawl Finished" problem.**
   - Suppose Worker 1 is still fetching `A`, while Workers 2 and 3 call `claimNext()` and get `null`. How does `activeWorkers` + `waitForWork()` / `notifyWaiters()` prevent premature termination?
3. **Why is `pagesCrawled >= limit` checked *again* after `await isUrlAllowed(...)`?**
   - Trace the exact interleaving where two workers pass the initial check before `await`, and explain how synchronous `pagesCrawled++` prevents exceeding `maxPages`.
4. **If you moved this worker pool from one Node.js process to 10 separate worker containers sharing a PostgreSQL or Redis queue, how would `claimNext()` change?**
   - Discuss `SELECT ... FOR UPDATE SKIP LOCKED` in PostgreSQL or atomic `LPOP` / Redis Streams.

---

## 7. PostgreSQL & Database Design

1. **Explain every column and constraint in the `pages` table (`url UNIQUE`, `status`, `crawled_at`, `search_vector`).**
2. **Why did you use `ON CONFLICT (url) DO UPDATE` (`upsert`) instead of `INSERT`?** What happens when you re-crawl a page that already exists?
3. **Why did you configure both Prisma (`page-repository.ts`) and raw SQL (`db.ts`)?** What are the strengths and limitations of ORMs vs. raw SQL for specialized features like PostgreSQL Full-Text Search?
4. **What is the difference between a B-Tree index (`idx_pages_url`, `idx_pages_crawled_at`) and a GIN index (`idx_pages_search_vector`)?**

---

## 8. Full-Text Search & GIN Indexes

1. **Why did you replace `ILIKE '%query%'` with PostgreSQL Full-Text Search (`to_tsvector` + `plainto_tsquery`)?**
   - Explain why leading-wildcard `ILIKE '%word%'` cannot use a standard B-Tree index and forces a full sequential scan ($O(N)$).
2. **What is a `tsvector`?** Walk through tokenization, stop-word removal (e.g., `"the"`, `"is"`), and stemming/lexemes (e.g., `"thinking"` → `'think'`).
3. **What is a GIN (Generalized Inverted Index) and how does it map lexemes → row IDs (posting lists)?**
4. **Why is `search_vector` a `GENERATED ALWAYS AS (...) STORED` column instead of computing `to_tsvector()` at query time?**
   - Compare write-time CPU cost + storage overhead vs. read-time latency.
5. **In your `EXPLAIN ANALYZE` output, PostgreSQL showed `Bitmap Index Scan on idx_pages_search_vector` followed by `Bitmap Heap Scan`. Why does GIN use a Bitmap scan, and why does PostgreSQL sometimes prefer a Sequential Scan on very small tables?**

---

## 9. Search Ranking

1. **Explain every signal in your ranking formula:**
   - `setweight` (`A = 1.0` title, `B = 0.4` URL tokens, `C = 0.2` body `page_text`)
   - `ts_rank(..., 1)` length normalization (`1 + log(document length)`)
   - Exact title boost (`+0.5`), URL boost (`+0.3`), and `phraseto_tsquery` phrase boost (`+0.25`)
   - `crawled_at DESC` tie-breaker
2. **Why did `"Albert Einstein"` rank `/author/Albert-Einstein/` #1 above pages that merely quoted him?**
3. **Why is length normalization (`flag = 1`) important in `ts_rank`?** What bias occurs without it?
4. **How do TF-IDF, BM25, and PageRank work conceptually, and what would it take to add them to Mini Google?**
5. **How does `generateSnippet()` in `db.ts` work for single-word vs. multi-word queries, and how does PostgreSQL's built-in `ts_headline()` compare?**

---

## 10. API & Backend Architecture

1. **Walk through `GET /api/search?q=<query>&page=1&limit=10` in `backend/src/index.ts`.**
2. **How do you validate and sanitize query parameters (`q`, `page`, `limit`)?** Why clamp `limit` to `1..50`?
3. **Why is parameterized SQL (`$1`, `$2`, `$3`) mandatory for `searchPagesPaginated()`?** Show how string interpolation would expose SQL injection.
4. **How does `COUNT(*) OVER()` compute total results and the paginated slice in one query, and why did you add a fallback `COUNT(*)` query when `offset` is past the last page?**
5. **Compare `OFFSET/LIMIT` pagination vs. Cursor/Keyset pagination.** When does `OFFSET` become slow at scale (e.g., `OFFSET 100000`)?

---

## 11. Next.js & Frontend Architecture

1. **Why is `frontend/app/search/page.tsx` a Client Component (`"use client"`) wrapped in `<Suspense>`?** What are the trade-offs vs. Server-Side Rendering (SSR) in Next.js App Router?
2. **How did you prevent race conditions when a user types or navigates quickly between queries/pages?** (`AbortController` cleanup in `useEffect`).
3. **How did you avoid React 19's `react-hooks/set-state-in-effect` cascading render anti-pattern in `SearchResultsContent`?**
   - Keying `SearchInputBar` with `key={rawQuery}` and deriving loading state from `resultsState.queryKey !== activeQueryKey`.
4. **Look at `highlightQueryTerms()` in `frontend/app/search/page.tsx`: why did reusing a global `RegExp` (`/gi`) with `.test()` cause a subtle bug, and how did you fix it?** (`lastIndex` mutation).
5. **Why is `NEXT_PUBLIC_BACKEND_URL` prefixed with `NEXT_PUBLIC_`?** What happens in Next.js if an environment variable does not have that prefix?

---

## 12. Performance & Scalability

1. **Where are the current bottlenecks in Mini Google if we index 10 million pages?**
   - Single-machine memory (`visited`, `UrlFrontier`, `robotsCache`), single PostgreSQL instance, `OFFSET` pagination, `ILIKE '%...%'` boosts in ranking.
2. **Notice the `CASE WHEN p.title ILIKE '%' || $1 || '%'` boost in `searchPagesPaginated()`: why is that fast *after* `WHERE p.search_vector @@ q.tsq` filters rows, whereas `WHERE title ILIKE` was slow?**
3. **How would you add caching (e.g., Redis) for popular search queries?** What invalidation strategy would you use when pages are re-crawled?
4. **Why is `crawled_at DESC` indexed (`idx_pages_crawled_at`), and how does `/api/pages` benefit from it?**

---

## 13. System Design (Google-Scale Follow-Ups)

1. **Design a distributed web crawler capable of crawling 1 billion pages per month.**
   - Frontier sharding by host/domain, politeness queues, consistent hashing, DNS caching, content deduplication (SimHash / checksums to avoid crawling identical mirrors).
2. **How would you detect and avoid crawler traps (infinite URL loops like `/calendar/2026/01/02/...` or session IDs in query params)?**
3. **How would you split Mini Google into a Search Indexer pipeline and a Query Serving pipeline?** (Inverted index sharding by document ID vs. term ID, scatter-gather queries).
4. **How would you implement crawl freshness / re-crawling?** (News sites crawled every few minutes vs. static pages crawled monthly).

---

## 14. Failure Handling & Observability

1. **What happens if a target website returns HTTP 503, drops the TCP connection, or times out?** Trace `fetchWebpage()` + `crawl()` error handling.
2. **What happens if PostgreSQL is temporarily unavailable during a crawl?** How does `initDb()` / `pg.Pool` behave, and how could you add dead-letter queues or retries for DB writes?
3. **Why did `CrawlerStats` track `pagesAttempted`, `pagesSucceeded`, `pagesFailed`, `pagesBlockedByRobots`, `retries`, and `throughput`?**
4. **In production, what additional metrics, structured logs, and alerts would you add?** (p95/p99 search latency, crawl error rate by HTTP status, queue depth over time, DB connection pool saturation).

---

## 15. Docker & Deployment Concepts

1. **Walk through `docker-compose.yml`: how do the `frontend`, `backend`, and `postgres` containers communicate?**
   - Why does `backend` connect to `@postgres:5432` while the browser running `frontend` connects to `http://localhost:5000`?
2. **Why does `backend` use `depends_on: postgres: condition: service_healthy` with `pg_isready`?** What fails without it?
3. **Why is `postgres_data` mounted as a Docker volume?** What happens to crawled pages when containers restart without a volume?
4. **Why do `.dockerignore` files exclude `node_modules`, `.next`, `dist`, and `.env`?**

---

## 16. DSA Connections Inside Mini Google

1. **Graph Traversal (BFS)**: Explain how `UrlFrontier` (FIFO queue) + `visited` (`Set`) implements **Breadth-First Search (BFS)** on the web graph. Why is BFS preferred over DFS for web crawling?
2. **Hash Tables (`Set` / `Map`)**: How are $O(1)$ lookups used in `seen`, `visited`, and `robotsCache`?
3. **Trie / Prefix Matching**: How does `robots.ts` match `Allow` / `Disallow` path prefixes, and how could a **Trie** optimize matching if a `robots.txt` had 10,000 rules?
4. **Inverted Index**: Explain how PostgreSQL's **GIN index** is literally an on-disk Inverted Index (`term → sorted list of doc IDs`) + set intersection (`&&`) / union.
5. **Top-K Retrieval**: How does `ORDER BY rank DESC LIMIT 10` relate to a **Min-Heap of size $K$** ($O(N \log K)$ vs. $O(N \log N)$ full sort)?
6. **Sliding Window**: How does `generateSnippet()` find a compact context window around query terms?

---

## 17. Mock Google Interview Scenarios (Based on Your Code)

1. **Coding Round — Crawler Frontier**:
   > *"Implement a thread-safe / async-safe URL frontier with `add(url)` and `claimNext()` that prevents duplicate crawls and only terminates when all active workers are idle."*
2. **Coding Round — URL Normalizer & Robots Matcher**:
   > *"Given a `robots.txt` string and a list of candidate URLs, resolve relative paths against a base URL, strip fragments, and return only the URLs allowed for `MiniGoogleBot` using longest-prefix precedence."*
3. **System Design Round — Design Mini Google at 1,000× Scale**:
   > *"You built a 3-worker single-node crawler backed by PostgreSQL GIN search. Walk me through how you evolve this to 100M pages and 10,000 QPS search traffic."*
4. **Debugging Round — Real Bugs You Solved**:
   - Why did Prisma fail to decode `crawled_at` initially (`pg/timestamptz-date@1` vs `TimestampJsDate(6)`), and how did you diagnose it?
   - Why did `single_fetch` in `/api/crawl` miss `page_text` during code review?
   - Why did the CLI crawler hang after finishing until `closeDb()` was added?
   - Why did global `/gi` regex `.test()` skip alternating snippet highlights?

