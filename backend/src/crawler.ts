/**
 * Web Crawler Orchestrator & Fetcher Module
 *
 * Responsibilities:
 * 1. Fetch individual webpages and extract normalized links (fetchWebpage).
 * 2. Enforce domain boundary constraints (isSameDomain) to restrict crawls to the starting domain.
 * 3. Orchestrate the crawling loop using UrlFrontier (FIFO queue with seen deduplication).
 * 4. Gracefully handle errors and respect max page limits.
 */

import * as cheerio from "cheerio";
import { extractLinks, extractText, normalizeUrl, normalizeUrls } from "./extractor";
import { UrlFrontier } from "./frontier";
import { initDb, savePage, getPageCount, closeDb } from "./db";
import { saveCrawledPage } from "./page-repository";
import { isUrlAllowed } from "./robots";

export interface CrawlResult {
  url: string;
  title: string;
  snippet: string;
  status: number;
  contentType: string | null;
  html: string;
  pageText: string;
  byteLength: number;
  links: string[];
}

export interface CrawledPage {
  url: string;
  title: string;
  snippet: string;
  status: number;
  contentType: string | null;
  byteLength: number;
  discoveredLinksCount: number;
  sameDomainLinksCount: number;
  newLinksQueued: number;
  links: string[];
  dbId?: number;
  error?: string;
}

export interface FrontierStats {
  queued: number;
  processed: number;
  totalSeen: number;
  visited?: number;
  isEmpty: boolean;
}

export interface CrawlOptions {
  timeoutMs?: number;
  delayMs?: number;
  concurrency?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  silent?: boolean;
  onPageCrawled?: (page: CrawledPage, stats: FrontierStats) => void;
}

export interface CrawlerStats {
  workers: number;
  pagesAttempted: number;
  pagesSucceeded: number;
  pagesFailed: number;
  pagesBlockedByRobots: number;
  urlsDiscovered: number;
  urlsQueued: number;
  retries: number;
  startTime: number;
  endTime: number;
  durationMs: number;
  throughput: number;
  queueRemaining: number;
}

export interface CrawlReport {
  startUrl: string;
  domain: string;
  maxPages: number;
  totalPagesCrawled: number;
  pages: CrawledPage[];
  queueRemaining: string[];
  frontierStats: FrontierStats;
  stats: CrawlerStats;
  durationMs: number;
}

/**
 * Checks whether a candidate URL belongs to the same domain as the base domain or URL.
 *
 * Rules:
 * - Compares normalized hostnames (case-insensitive).
 * - Matches exact hostname (e.g., "example.com" === "example.com").
 * - Tolerates 'www.' prefix variation (e.g. "www.example.com" and "example.com").
 * - Filters out external domains (e.g., "google.com", "github.com", "goodreads.com").
 *
 * @param candidateUrl - The URL to inspect.
 * @param baseDomainOrUrl - The starting URL or base domain to compare against.
 */
export function isSameDomain(candidateUrl: string, baseDomainOrUrl: string): boolean {
  try {
    const candidateObj = new URL(candidateUrl);
    const baseObj = baseDomainOrUrl.includes("://")
      ? new URL(baseDomainOrUrl)
      : new URL(`https://${baseDomainOrUrl}`);

    const candidateHost = candidateObj.hostname.toLowerCase();
    const baseHost = baseObj.hostname.toLowerCase();

    // Port check for local development
    if (candidateHost === "localhost" || candidateHost === "127.0.0.1") {
      if (baseObj.port && candidateObj.port && baseObj.port !== candidateObj.port) {
        return false;
      }
    }

    if (candidateHost === baseHost) {
      return true;
    }

    // Treat 'www.example.com' and 'example.com' as the same domain
    const stripWww = (h: string) => (h.startsWith("www.") ? h.slice(4) : h);
    return stripWww(candidateHost) === stripWww(baseHost);
  } catch {
    return false;
  }
}

/**
 * Fetches a webpage given a URL and returns its HTML content, metadata, and extracted links.
 * Automatically retries on network errors, timeouts, or HTTP 5xx server responses.
 *
 * @param targetUrl - The webpage URL to fetch (http or https)
 * @param timeoutMs - Request timeout in milliseconds (default: 10000ms)
 * @param maxRetries - Maximum retry attempts upon failure (default: 3)
 * @param retryDelayMs - Wait time in milliseconds between retries (default: 1000ms)
 * @param logFn - Optional logging function (defaults to console.log)
 */
export async function fetchWebpage(
  targetUrl: string,
  timeoutMs: number = 10000,
  maxRetries: number = 3,
  retryDelayMs: number = 1000,
  logFn: (msg: string) => void = console.log,
  onRetry?: () => void
): Promise<CrawlResult> {
  // Validate and parse the URL
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new Error(`Unsupported protocol '${parsedUrl.protocol}'. Only http: and https: are allowed.`);
    }
  } catch (err: any) {
    throw new Error(`Invalid URL: ${err.message}`);
  }

  let attempt = 0;
  let lastError: Error | null = null;

  while (attempt <= maxRetries) {
    if (attempt > 0) {
      onRetry?.();
      logFn(`Retry ${attempt}/${maxRetries}`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }

    try {
      // Request the webpage with crawler headers and timeout
      const response = await fetch(parsedUrl.toString(), {
        method: "GET",
        headers: {
          "User-Agent": "MiniGoogleBot/1.0 (+http://localhost:3000/bot)",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });

      // HTTP 5xx status codes indicate transient server errors that should trigger retry
      if (response.status >= 500) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      const contentType = response.headers.get("content-type");
      const html = await response.text();
      const finalUrl = response.url || targetUrl;
      const links = extractLinks(html, finalUrl);
      const pageText = extractText(html);

      const $ = cheerio.load(html);
      const rawTitle = $("title").first().text().trim();
      const heading = $("h1, h2, h3").first().text().trim();
      const title = rawTitle || heading || finalUrl;

      let snippet = $('meta[name="description"]').attr("content")?.trim() || "";
      if (!snippet) {
        $("p").each((_, el) => {
          if (snippet) return;
          const text = $(el).text().replace(/\s+/g, " ").trim();
          if (text.length > 20) {
            snippet = text;
          }
        });
      }
      if (!snippet) {
        snippet = $("body").text().replace(/\s+/g, " ").trim().slice(0, 160);
      }
      if (snippet.length > 200) {
        snippet = snippet.slice(0, 197) + "...";
      }

      return {
        url: finalUrl,
        title,
        snippet,
        status: response.status,
        contentType,
        html,
        pageText,
        byteLength: Buffer.byteLength(html, "utf8"),
        links,
      };
    } catch (err: any) {
      lastError = err;
      if (attempt === 0) {
        logFn(`Fetch failed: ${targetUrl}`);
      }
      attempt++;
    }
  }

  logFn(`Giving up: ${targetUrl}`);
  throw lastError || new Error(`Failed to fetch ${targetUrl} after ${maxRetries} retries`);
}

/**
 * Main Web Crawler Orchestrator.
 *
 * Crawl Loop:
 * 1. Normalize and push start URL to the queue (UrlFrontier).
 * 2. Loop while queue is not empty and pages crawled < maxPages:
 *    a. Dequeue next URL.
 *    b. Fetch page HTML and extract links.
 *    c. Filter links to stay strictly on the same domain.
 *    d. Add new same-domain links to the queue (seen deduplication handled by UrlFrontier).
 * 3. Return crawl report with pages crawled, stats, and remaining queue.
 *
 * @param startUrl - The entry point URL to start crawling from.
 * @param maxPages - Maximum number of pages to crawl (default: 10).
 * @param options - Additional options (timeout, politeness delay, callbacks, logging).
 */
export async function crawl(
  startUrl: string,
  maxPages: number = 10,
  options: CrawlOptions = {}
): Promise<CrawlReport> {
  const startTime = Date.now();
  const limit = Math.max(1, Math.floor(maxPages));
  const workerCount = Math.max(1, Math.floor(options.concurrency ?? 3));
  const log = options.silent ? () => {} : console.log;

  // Validate and normalize the start URL
  const normalizedStart = normalizeUrl(startUrl, startUrl);
  if (!normalizedStart) {
    throw new Error(`Invalid starting URL: '${startUrl}'. Must be a valid HTTP/HTTPS URL.`);
  }

  const startObj = new URL(normalizedStart);
  const targetDomain = startObj.hostname;

  log(`\n======================================================`);
  log(`🕷️  Mini Google Web Crawler`);
  log(`🎯 Starting URL : ${normalizedStart}`);
  log(`🌐 Target Domain: ${targetDomain} (Same-domain only)`);
  log(`👷 Workers      : ${workerCount}`);
  log(`📑 Page Limit   : ${limit}`);
  log(`======================================================\n`);

  // Ensure PostgreSQL schema is ready
  await initDb();

  const frontier = new UrlFrontier();
  const visited = new Set<string>();

  const crawlerStats: CrawlerStats = {
    workers: workerCount,
    pagesAttempted: 0,
    pagesSucceeded: 0,
    pagesFailed: 0,
    pagesBlockedByRobots: 0,
    urlsDiscovered: 0,
    urlsQueued: 0,
    retries: 0,
    startTime,
    endTime: startTime,
    durationMs: 0,
    throughput: 0,
    queueRemaining: 0,
  };

  if (frontier.add(normalizedStart)) {
    crawlerStats.urlsQueued++;
  }

  const pages: CrawledPage[] = [];
  let pagesCrawled = 0;
  let activeWorkers = 0;
  let waiters: Array<() => void> = [];

  const notifyWaiters = () => {
    const pending = waiters;
    waiters = [];
    for (const wake of pending) {
      wake();
    }
  };

  const waitForWork = () =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });

  const runWorker = async (workerId: number): Promise<void> => {
    while (true) {
      if (pagesCrawled >= limit) {
        notifyWaiters();
        break;
      }

      const currentUrl = frontier.claimNext();

      if (!currentUrl) {
        // Frontier is empty, but other workers may still be fetching and discovering links
        if (activeWorkers === 0) {
          notifyWaiters();
          break;
        }
        await waitForWork();
        continue;
      }

      // Prevent duplicate crawls: skip if already visited
      if (visited.has(currentUrl) || frontier.isVisited(currentUrl)) {
        continue;
      }

      activeWorkers++;
      let shouldDelay = false;

      try {
        // Mark as visited/evaluated
        visited.add(currentUrl);
        frontier.markVisited(currentUrl);

        // Check robots.txt permissions before fetching
        const allowed = await isUrlAllowed(currentUrl, "MiniGoogleBot", options.timeoutMs ?? 5000);
        if (!allowed) {
          crawlerStats.pagesBlockedByRobots++;
          log(`[Worker ${workerId}] Blocked by robots.txt:\n${currentUrl}`);
          continue;
        }

        // Re-check page limit after async robots.txt check
        if (pagesCrawled >= limit) {
          notifyWaiters();
          break;
        }

        pagesCrawled++;
        crawlerStats.pagesAttempted++;
        shouldDelay = true;
        log(`[Worker ${workerId}] Crawling: ${currentUrl}`);

        let crawledPage: CrawledPage;

        try {
          const result = await fetchWebpage(
            currentUrl,
            options.timeoutMs ?? 10000,
            options.maxRetries ?? 3,
            options.retryDelayMs ?? 1000,
            log,
            () => {
              crawlerStats.retries++;
            }
          );

          // Track redirected final URL as visited as well
          if (result.url && result.url !== currentUrl) {
            visited.add(result.url);
            frontier.markVisited(result.url);
          }

          // Store crawled page in PostgreSQL via Prisma repository
          const stored = await saveCrawledPage(result);

          crawlerStats.pagesSucceeded++;
          crawlerStats.urlsDiscovered += result.links.length;

          // Filter extracted links for same domain only and not already visited
          const sameDomainLinks: string[] = [];
          const externalLinks: string[] = [];

          for (const link of result.links) {
            if (isSameDomain(link, normalizedStart)) {
              if (!visited.has(link) && !frontier.isVisited(link)) {
                sameDomainLinks.push(link);
              }
            } else {
              externalLinks.push(link);
            }
          }

          // Add new unvisited same-domain links to the frontier
          let newQueuedCount = 0;
          for (const link of sameDomainLinks) {
            if (frontier.add(link)) {
              newQueuedCount++;
            }
          }

          crawlerStats.urlsQueued += newQueuedCount;

          if (newQueuedCount > 0) {
            notifyWaiters();
          }

          crawledPage = {
            url: result.url,
            title: result.title,
            snippet: result.snippet,
            status: result.status,
            contentType: result.contentType,
            byteLength: result.byteLength,
            discoveredLinksCount: result.links.length,
            sameDomainLinksCount: sameDomainLinks.length,
            newLinksQueued: newQueuedCount,
            links: sameDomainLinks,
            dbId: stored.id,
          };

          log(
            `   ↳ [Worker ${workerId}] Status: ${result.status} | Title: "${result.title}" | Found: ${result.links.length} links ` +
              `(${sameDomainLinks.length} internal, +${newQueuedCount} queued) | ` +
              `Queue: ${frontier.size()} | Visited: ${visited.size} | ` +
              `💾 Stored (id: ${stored.id})`
          );
        } catch (err: any) {
          crawlerStats.pagesFailed++;

          crawledPage = {
            url: currentUrl,
            title: currentUrl,
            snippet: `Error encountered while fetching page: ${err.message || "Unknown error"}`,
            status: 0,
            contentType: null,
            byteLength: 0,
            discoveredLinksCount: 0,
            sameDomainLinksCount: 0,
            newLinksQueued: 0,
            links: [],
            error: err.message || "Failed to fetch webpage",
          };

          log(`   ⚠️ [Worker ${workerId}] Error fetching ${currentUrl}: ${err.message}`);
        }

        pages.push(crawledPage);

        if (options.onPageCrawled) {
          options.onPageCrawled(crawledPage, frontier.getStats());
        }
      } finally {
        activeWorkers--;
        notifyWaiters();
      }

      // Optional politeness delay between requests
      if (shouldDelay && options.delayMs && options.delayMs > 0 && pagesCrawled < limit) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, (_, index) => runWorker(index + 1))
  );

  const endTime = Date.now();
  const durationMs = endTime - startTime;
  const durationSeconds = durationMs / 1000;
  const stats = frontier.getStats();

  crawlerStats.endTime = endTime;
  crawlerStats.durationMs = durationMs;
  crawlerStats.queueRemaining = stats.queued;
  crawlerStats.throughput = durationSeconds > 0 ? crawlerStats.pagesSucceeded / durationSeconds : 0;

  log(`\n========== Crawl Statistics ==========`);
  log(`Workers:              ${crawlerStats.workers}`);
  log(`Pages attempted:      ${crawlerStats.pagesAttempted}`);
  log(`Pages succeeded:      ${crawlerStats.pagesSucceeded}`);
  log(`Pages failed:         ${crawlerStats.pagesFailed}`);
  log(`Blocked by robots:    ${crawlerStats.pagesBlockedByRobots}`);
  log(``);
  log(`URLs discovered:      ${crawlerStats.urlsDiscovered}`);
  log(`URLs queued:          ${crawlerStats.urlsQueued}`);
  log(`Retries:              ${crawlerStats.retries}`);
  log(``);
  log(`Duration:             ${durationSeconds.toFixed(2)}s`);
  log(`Throughput:           ${crawlerStats.throughput.toFixed(2)} pages/sec`);
  log(`Queue remaining:      ${crawlerStats.queueRemaining}`);
  log(`======================================\n`);

  return {
    startUrl: normalizedStart,
    domain: targetDomain,
    maxPages: limit,
    totalPagesCrawled: pages.length,
    pages,
    queueRemaining: frontier.getQueue(),
    frontierStats: stats,
    stats: crawlerStats,
    durationMs,
  };
}

/**
 * Object-oriented Crawler wrapper for advanced configurations.
 */
export class Crawler {
  constructor(private defaultOptions: CrawlOptions = {}) {}

  async crawl(startUrl: string, maxPages: number = 10, options?: CrawlOptions): Promise<CrawlReport> {
    return crawl(startUrl, maxPages, { ...this.defaultOptions, ...options });
  }
}

// Re-export underlying components for convenient imports
export { extractLinks, extractText, normalizeUrl, normalizeUrls };
export { UrlFrontier, UrlQueue } from "./frontier";
export { initDb, savePage, getPages, getPageByUrl, getPageCount } from "./db";
export { saveCrawledPage } from "./page-repository";
export { isUrlAllowed } from "./robots";

// CLI entry point: run directly with `npx tsx src/crawler.ts <url> <maxPages>`
if (require.main === module) {
  const targetUrl = process.argv[2] || "https://quotes.toscrape.com";
  const limit = process.argv[3] ? parseInt(process.argv[3], 10) : 5;

  crawl(targetUrl, limit)
    .then(async () => {
      await closeDb();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error("Crawl error:", err);
      await closeDb();
      process.exit(1);
    });
}
