"use client";

import React, { useState, useEffect, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Search,
  Mic,
  Camera,
  X,
  Grid3x3,
  Settings,
  MoreVertical,
  SlidersHorizontal,
  Globe,
  AlertCircle,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
} from "lucide-react";

interface SearchResultItem {
  id: number | string;
  url: string;
  title: string | null;
  snippet: string;
}

interface SearchApiResponse {
  success: boolean;
  query: string;
  total: number;
  page?: number;
  limit?: number;
  totalPages?: number;
  hasNextPage?: boolean;
  hasPrevPage?: boolean;
  results: SearchResultItem[];
  error?: string;
}

function parseUrlMeta(rawUrl: string): { hostname: string; breadcrumb: string } {
  try {
    const u = new URL(rawUrl);
    const pathParts = u.pathname.split("/").filter(Boolean);
    return {
      hostname: u.hostname,
      breadcrumb: `${u.origin}${pathParts.length ? ` › ${pathParts.join(" › ")}` : ""}`,
    };
  } catch {
    return { hostname: rawUrl, breadcrumb: rawUrl };
  }
}

function highlightQueryTerms(text: string, query: string): React.ReactNode {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  if (terms.length === 0 || !text) {
    return text;
  }

  const splitRegex = new RegExp(`(${terms.join("|")})`, "gi");
  const matchRegex = new RegExp(`^(${terms.join("|")})$`, "i");
  const parts = text.split(splitRegex);

  return parts.map((part, idx) =>
    matchRegex.test(part) ? (
      <strong key={idx} className="font-semibold text-[#202124]">
        {part}
      </strong>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

function getPageWindow(currentPage: number, totalPages: number): (number | "ellipsis")[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const pages: (number | "ellipsis")[] = [1];
  const start = Math.max(2, currentPage - 2);
  const end = Math.min(totalPages - 1, currentPage + 2);

  if (start > 2) pages.push("ellipsis");
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < totalPages - 1) pages.push("ellipsis");
  pages.push(totalPages);

  return pages;
}

function SearchInputBar({
  initialQuery,
  onSubmitQuery,
}: {
  initialQuery: string;
  onSubmitQuery: (query: string) => void;
}) {
  const [inputVal, setInputVal] = useState(initialQuery);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmitQuery(inputVal.trim());
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="flex-1 flex items-center h-11 px-4 rounded-full border border-[#dfe1e5] sm:border-transparent shadow-[0_2px_5px_1px_rgba(64,60,67,0.16)] hover:shadow-[0_2px_8px_1px_rgba(64,60,67,0.24)] focus-within:shadow-[0_2px_8px_1px_rgba(64,60,67,0.24)] transition-all bg-white"
    >
      <input
        type="text"
        value={inputVal}
        onChange={(e) => setInputVal(e.target.value)}
        placeholder="Search Mini Google..."
        autoComplete="off"
        aria-label="Search query"
        className="flex-1 h-full bg-transparent outline-none text-[#202124] text-[15px] min-w-0"
      />

      {inputVal && (
        <button
          type="button"
          onClick={() => setInputVal("")}
          className="p-1 mr-1 text-[#70757a] hover:text-[#202124] cursor-pointer shrink-0"
          aria-label="Clear search input"
        >
          <X className="w-4 h-4" />
        </button>
      )}

      <div className="h-5 w-[1px] bg-[#dadce0] mx-2 hidden sm:block shrink-0" />

      <button
        type="button"
        className="hidden sm:inline-flex p-1.5 rounded-full hover:bg-[#f1f3f4] text-[#4285F4] transition-colors cursor-pointer shrink-0"
        title="Search by voice"
        aria-label="Search by voice"
      >
        <Mic className="w-4 h-4" />
      </button>

      <button
        type="button"
        className="hidden sm:inline-flex p-1.5 rounded-full hover:bg-[#f1f3f4] text-[#4285F4] transition-colors cursor-pointer mr-1 shrink-0"
        title="Search by image"
        aria-label="Search by image"
      >
        <Camera className="w-4 h-4" />
      </button>

      <button
        type="submit"
        className="p-1.5 rounded-full hover:bg-[#f1f3f4] text-[#4285F4] transition-colors cursor-pointer shrink-0"
        title="Search"
        aria-label="Submit search"
      >
        <Search className="w-4 h-4" />
      </button>
    </form>
  );
}

function SearchResultsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawQuery = searchParams.get("q") || "";
  const trimmedQuery = rawQuery.trim();
  const rawPageParam = parseInt(searchParams.get("page") || "1", 10);
  const currentPage = !isNaN(rawPageParam) && rawPageParam > 0 ? rawPageParam : 1;
  const pageSize = 10;

  const [resultsState, setResultsState] = useState<{
    queryKey: string;
    results: SearchResultItem[];
    totalResults: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
    searchTime: number | null;
    error: string | null;
  }>({
    queryKey: "",
    results: [],
    totalResults: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPrevPage: false,
    searchTime: null,
    error: null,
  });
  const [retryCount, setRetryCount] = useState(0);

  const activeQueryKey = trimmedQuery ? `${trimmedQuery}::${currentPage}::${retryCount}` : "";

  // Fetch real search results from the backend API with race-condition protection
  useEffect(() => {
    if (!trimmedQuery) {
      return;
    }

    const controller = new AbortController();
    const startTime = performance.now();
    const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:5000";

    fetch(
      `${backendUrl}/api/search?q=${encodeURIComponent(trimmedQuery)}&page=${currentPage}&limit=${pageSize}`,
      { signal: controller.signal }
    )
      .then(async (res) => {
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Server responded with HTTP ${res.status}`);
        }
        return res.json() as Promise<SearchApiResponse>;
      })
      .then((data) => {
        const duration = (performance.now() - startTime) / 1000;
        if (data.success && Array.isArray(data.results)) {
          const total = data.total ?? data.results.length;
          const computedTotalPages = data.totalPages ?? (total > 0 ? Math.ceil(total / pageSize) : 0);
          setResultsState({
            queryKey: activeQueryKey,
            results: data.results,
            totalResults: total,
            totalPages: computedTotalPages,
            hasNextPage: data.hasNextPage ?? currentPage < computedTotalPages,
            hasPrevPage: data.hasPrevPage ?? currentPage > 1,
            searchTime: duration,
            error: null,
          });
        } else {
          setResultsState({
            queryKey: activeQueryKey,
            results: [],
            totalResults: 0,
            totalPages: 0,
            hasNextPage: false,
            hasPrevPage: false,
            searchTime: duration,
            error: null,
          });
        }
      })
      .catch((err) => {
        if (err.name === "AbortError") return;
        console.error("Search API error:", err);
        setResultsState({
          queryKey: activeQueryKey,
          results: [],
          totalResults: 0,
          totalPages: 0,
          hasNextPage: false,
          hasPrevPage: false,
          searchTime: null,
          error: err.message || "Failed to connect to search backend",
        });
      });

    return () => controller.abort();
  }, [trimmedQuery, currentPage, activeQueryKey]);

  const isLoading = Boolean(trimmedQuery) && resultsState.queryKey !== activeQueryKey;
  const results = trimmedQuery ? resultsState.results : [];
  const totalResults = trimmedQuery ? resultsState.totalResults : 0;
  const totalPages = trimmedQuery ? resultsState.totalPages : 0;
  const hasNextPage = trimmedQuery ? resultsState.hasNextPage : false;
  const hasPrevPage = trimmedQuery ? resultsState.hasPrevPage : false;
  const searchTime = trimmedQuery ? resultsState.searchTime : null;
  const error = trimmedQuery ? resultsState.error : null;

  const goToPage = (targetPage: number) => {
    if (!trimmedQuery || targetPage < 1) return;
    router.push(`/search?q=${encodeURIComponent(trimmedQuery)}&page=${targetPage}`);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleQuerySubmit = (trimmed: string) => {
    if (trimmed) {
      router.push(`/search?q=${encodeURIComponent(trimmed)}`);
    } else {
      router.push("/search");
    }
  };

  const rangeStart = totalResults > 0 ? (currentPage - 1) * pageSize + 1 : 0;
  const rangeEnd = Math.min(currentPage * pageSize, totalResults);

  return (
    <div className="flex flex-col min-h-screen bg-white text-[#202124] font-sans">
      {/* Top Search Results Header */}
      <header className="sticky top-0 z-20 bg-white border-b border-[#dadce0] px-4 md:px-8 pt-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
          {/* Logo & Search Bar Group */}
          <div className="flex flex-col sm:flex-row sm:items-center flex-1 max-w-[850px] gap-3 sm:gap-6 md:gap-8">
            <div className="flex items-center justify-between sm:justify-start">
              {/* Clickable Mini Google Logo */}
              <Link
                href="/"
                className="text-2xl sm:text-[28px] font-medium tracking-tight select-none shrink-0"
                style={{
                  fontFamily: '"Product Sans", "Google Sans", -apple-system, sans-serif',
                }}
                title="Mini Google Home"
              >
                <span className="text-[#4285F4]">M</span>
                <span className="text-[#EA4335]">i</span>
                <span className="text-[#FBBC05]">n</span>
                <span className="text-[#34A853]">i</span>
                <span className="w-1.5 inline-block" />
                <span className="text-[#4285F4]">G</span>
                <span className="text-[#EA4335]">o</span>
                <span className="text-[#FBBC05]">o</span>
                <span className="text-[#4285F4]">g</span>
                <span className="text-[#34A853]">l</span>
                <span className="text-[#EA4335]">e</span>
              </Link>

              {/* Mobile Sign in button */}
              <button
                type="button"
                className="sm:hidden bg-[#1a73e8] hover:bg-[#1b66ca] text-white text-[13px] font-medium px-4 py-1.5 rounded-md transition-shadow cursor-pointer"
              >
                Sign in
              </button>
            </div>

            {/* Persistent Results Search Bar */}
            <SearchInputBar
              key={rawQuery}
              initialQuery={rawQuery}
              onSubmitQuery={handleQuerySubmit}
            />
          </div>

          {/* Right Header Icons (Desktop) */}
          <div className="hidden sm:flex items-center space-x-3 text-[#5f6368] shrink-0">
            <button
              type="button"
              className="p-2 rounded-full hover:bg-[#f1f3f4] transition-colors cursor-pointer hidden md:flex items-center justify-center"
              title="Quick settings"
            >
              <Settings className="w-5 h-5 text-[#5f6368]" />
            </button>
            <button
              type="button"
              className="p-2 rounded-full hover:bg-[#f1f3f4] transition-colors cursor-pointer flex items-center justify-center"
              title="Google apps"
            >
              <Grid3x3 className="w-5 h-5 text-[#5f6368]" />
            </button>
            <button
              type="button"
              className="bg-[#1a73e8] hover:bg-[#1b66ca] text-white text-[13px] font-medium px-5 py-1.5 rounded-md transition-shadow cursor-pointer"
            >
              Sign in
            </button>
          </div>
        </div>

        {/* Filter Navigation Tabs */}
        <div className="flex items-center space-x-6 text-[13px] text-[#5f6368] mt-3 sm:ml-[160px] md:ml-[184px] overflow-x-auto select-none">
          <span className="flex items-center pb-2.5 text-[#1a73e8] font-medium border-b-2 border-[#1a73e8] cursor-pointer shrink-0">
            <Search className="w-3.5 h-3.5 mr-1.5" />
            All
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors shrink-0">
            Images
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors shrink-0">
            Videos
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors shrink-0">
            News
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors shrink-0">
            Maps
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors shrink-0">
            More
          </span>
          <span className="flex items-center pb-2.5 hover:text-[#202124] cursor-pointer transition-colors ml-auto shrink-0">
            <SlidersHorizontal className="w-3.5 h-3.5 mr-1" />
            Tools
          </span>
        </div>
      </header>

      {/* Main Results Content Area */}
      <main className="flex-1 px-4 sm:px-6 md:pl-[184px] md:pr-8 py-5 max-w-[1200px]">
        {/* Results Metadata */}
        {rawQuery.trim() && !isLoading && !error && (
          <div className="text-[13px] sm:text-[14px] text-[#70757a] mb-5">
            {totalResults > 0 && results.length > 0 ? (
              <>
                {totalPages > 1
                  ? `Page ${currentPage} of ${totalPages} (${rangeStart}–${rangeEnd} of ${totalResults} results)`
                  : `About ${totalResults} ${totalResults === 1 ? "result" : "results"}`}
                {searchTime !== null && ` (${searchTime.toFixed(2)} seconds)`} for{" "}
                <strong className="text-[#202124] font-medium">&ldquo;{rawQuery.trim()}&rdquo;</strong>
              </>
            ) : (
              <>
                0 results {searchTime !== null && `(${searchTime.toFixed(2)} seconds)`} for{" "}
                <strong className="text-[#202124] font-medium">&ldquo;{rawQuery.trim()}&rdquo;</strong>
              </>
            )}
          </div>
        )}

        {/* Empty Query State */}
        {!rawQuery.trim() && (
          <div className="py-8 max-w-[652px]">
            <h1 className="text-[20px] font-normal text-[#202124] mb-2">
              Search the Mini Google Index
            </h1>
            <p className="text-[14px] text-[#5f6368] mb-5">
              Enter a keyword in the search box above, or try one of these indexed queries:
            </p>
            <div className="flex flex-wrap gap-2">
              {["Einstein", "thinking", "Example Domain", "login"].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  onClick={() => router.push(`/search?q=${encodeURIComponent(sample)}`)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-[#f1f3f4] hover:bg-[#e8eaed] text-[13px] text-[#202124] transition-colors cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5 text-[#70757a]" />
                  {sample}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Skeleton Loading State */}
        {isLoading && (
          <div className="space-y-7 max-w-[652px] py-1" aria-busy="true" aria-label="Loading search results">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="animate-pulse space-y-2">
                <div className="flex items-center gap-2">
                  <div className="w-5 h-5 rounded-full bg-[#e8eaed]" />
                  <div className="h-3 w-44 rounded bg-[#e8eaed]" />
                </div>
                <div className="h-5 w-3/4 rounded bg-[#e8eaed]" />
                <div className="h-3.5 w-full rounded bg-[#f1f3f4]" />
                <div className="h-3.5 w-5/6 rounded bg-[#f1f3f4]" />
              </div>
            ))}
          </div>
        )}

        {/* Error Notification */}
        {error && !isLoading && (
          <div className="mb-6 p-4 rounded-xl border border-[#fad2cf] bg-[#fce8e6]/50 text-[#c5221f] text-sm flex items-start gap-3 max-w-[652px]">
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5 text-[#d93025]" />
            <div className="flex-1">
              <p className="font-semibold text-[14px]">Unable to load search results</p>
              <p className="text-[13px] text-[#5f6368] mt-1">{error}</p>
              <button
                type="button"
                onClick={() => setRetryCount((c) => c + 1)}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white border border-[#dadce0] hover:bg-[#f8f9fa] text-xs font-medium text-[#1a73e8] cursor-pointer transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Retry search
              </button>
            </div>
          </div>
        )}

        {/* Out-of-bounds Page Message */}
        {!isLoading && !error && rawQuery.trim() && results.length === 0 && totalResults > 0 && (
          <div className="py-6 max-w-[652px] text-[#202124]">
            <p className="text-[17px] mb-2">
              No results found on <strong>page {currentPage}</strong> (there {totalPages === 1 ? "is" : "are"} {totalPages}{" "}
              {totalPages === 1 ? "page" : "pages"} of results).
            </p>
            <button
              type="button"
              onClick={() => goToPage(1)}
              className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-[#1a73e8] hover:bg-[#1b66ca] text-white text-[13px] font-medium cursor-pointer transition-colors"
            >
              Back to Page 1
            </button>
          </div>
        )}

        {/* No Results Message */}
        {!isLoading && !error && rawQuery.trim() && totalResults === 0 && (
          <div className="py-6 max-w-[652px] text-[#202124]">
            <p className="text-[18px] mb-3">
              Your search - <strong className="font-semibold">&ldquo;{rawQuery.trim()}&rdquo;</strong> - did not match any indexed pages.
            </p>
            <p className="text-[14px] text-[#5f6368] mt-4 font-medium">Suggestions:</p>
            <ul className="list-disc pl-6 text-[14px] text-[#5f6368] space-y-1.5 mt-2">
              <li>Make sure that all words are spelled correctly.</li>
              <li>Try different or more general keywords.</li>
              <li>Try fewer keywords.</li>
              <li>Check if the website has been crawled into Mini Google yet.</li>
            </ul>
          </div>
        )}

        {/* Results List */}
        {!isLoading && !error && results.length > 0 && (
          <div className="space-y-7 max-w-[652px]">
            {results.map((result) => {
              const { hostname, breadcrumb } = parseUrlMeta(result.url);
              const initial = (result.title || hostname).charAt(0).toUpperCase();

              return (
                <article key={result.id} className="group">
                  {/* Domain & URL preview */}
                  <div className="flex items-center space-x-2.5 text-[12px] text-[#202124] mb-1">
                    <div className="w-6 h-6 rounded-full bg-[#f1f3f4] border border-[#e8eaed] flex items-center justify-center text-[11px] text-[#5f6368] font-semibold shrink-0">
                      {initial || <Globe className="w-3.5 h-3.5 text-[#1a73e8]" />}
                    </div>
                    <div className="flex flex-col leading-tight overflow-hidden">
                      <span className="text-[14px] text-[#202124] truncate">
                        {hostname}
                      </span>
                      <span className="text-[12px] text-[#4d5156] truncate">
                        {breadcrumb}
                      </span>
                    </div>

                    <button
                      type="button"
                      className="opacity-0 group-hover:opacity-100 p-1 text-[#5f6368] hover:text-[#202124] transition-opacity ml-auto shrink-0"
                      aria-label="More options"
                    >
                      <MoreVertical className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Title */}
                  <h2 className="text-[19px] sm:text-[20px] leading-snug font-normal text-[#1a0dab]">
                    <a
                      href={result.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:underline inline-flex items-center gap-1.5 break-words"
                    >
                      <span>{result.title || result.url}</span>
                      <ExternalLink className="w-3.5 h-3.5 opacity-40 shrink-0" />
                    </a>
                  </h2>

                  {/* Snippet with highlighted query terms */}
                  <p className="text-[14px] text-[#4d5156] leading-relaxed mt-1 break-words">
                    {result.snippet
                      ? highlightQueryTerms(result.snippet, rawQuery)
                      : "No text snippet available for this page."}
                  </p>
                </article>
              );
            })}
          </div>
        )}

        {/* Pagination Controls */}
        {!isLoading && !error && totalPages > 1 && (
          <nav
            aria-label="Search results pagination"
            className="mt-10 pt-4 flex flex-wrap items-center justify-center sm:justify-start gap-2 max-w-[652px]"
          >
            <button
              type="button"
              disabled={!hasPrevPage}
              onClick={() => goToPage(currentPage - 1)}
              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[14px] font-medium transition-colors ${
                hasPrevPage
                  ? "text-[#1a73e8] hover:bg-[#f1f3f4] cursor-pointer"
                  : "text-[#bdc1c6] cursor-not-allowed"
              }`}
            >
              <ChevronLeft className="w-4 h-4" />
              Previous
            </button>

            <div className="flex items-center gap-1">
              {getPageWindow(currentPage, totalPages).map((item, idx) =>
                item === "ellipsis" ? (
                  <span key={`ellipsis-${idx}`} className="px-1.5 text-[#70757a] text-[14px]">
                    …
                  </span>
                ) : (
                  <button
                    key={item}
                    type="button"
                    onClick={() => goToPage(item)}
                    aria-current={item === currentPage ? "page" : undefined}
                    className={`w-8 h-8 rounded-full text-[14px] font-medium transition-colors ${
                      item === currentPage
                        ? "bg-[#1a73e8] text-white cursor-default"
                        : "text-[#1a0dab] hover:bg-[#f1f3f4] cursor-pointer"
                    }`}
                  >
                    {item}
                  </button>
                )
              )}
            </div>

            <button
              type="button"
              disabled={!hasNextPage}
              onClick={() => goToPage(currentPage + 1)}
              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[14px] font-medium transition-colors ${
                hasNextPage
                  ? "text-[#1a73e8] hover:bg-[#f1f3f4] cursor-pointer"
                  : "text-[#bdc1c6] cursor-not-allowed"
              }`}
            >
              Next
              <ChevronRight className="w-4 h-4" />
            </button>
          </nav>
        )}

        {/* Related Searches Section */}
        {rawQuery.trim() && !isLoading && results.length > 0 && (
          <div className="mt-12 pt-6 border-t border-[#dadce0] max-w-[652px]">
            <h3 className="text-[18px] text-[#202124] font-normal mb-4">
              Related searches
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[14px]">
              {[
                `${rawQuery.trim()} quotes`,
                `${rawQuery.trim()} biography`,
                `${rawQuery.trim()} thinking`,
                `${rawQuery.trim()} books`,
              ].map((related, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => router.push(`/search?q=${encodeURIComponent(related)}`)}
                  className="flex items-center px-4 py-2.5 rounded-full bg-[#f1f3f4] hover:bg-[#e8eaed] text-[#202124] transition-colors text-left cursor-pointer"
                >
                  <Search className="w-4 h-4 text-[#70757a] mr-3 shrink-0" />
                  <span className="truncate">{related}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* Results Footer */}
      <footer className="mt-auto bg-[#f2f2f2] text-[#70757a] text-[13px] border-t border-[#dadce0]">
        <div className="px-4 md:px-8 py-3 border-b border-[#dadce0] flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="font-medium text-[#3c4043]">Mini Google Search</span>
          <span className="w-1 h-1 rounded-full bg-[#70757a]" />
          <span>Backend: {process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:5000"}</span>
          <span className="w-1 h-1 rounded-full bg-[#70757a]" />
          <span className="text-[#188038]">✓ PostgreSQL FTS + GIN</span>
        </div>
        <div className="px-4 md:px-8 py-3 flex flex-wrap gap-x-6 gap-y-2">
          <a href="#help" className="hover:underline">
            Help
          </a>
          <a href="#feedback" className="hover:underline">
            Send feedback
          </a>
          <a href="#privacy" className="hover:underline">
            Privacy
          </a>
          <a href="#terms" className="hover:underline">
            Terms
          </a>
        </div>
      </footer>
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center min-h-screen bg-white text-[#5f6368] text-sm">
          Loading results...
        </div>
      }
    >
      <SearchResultsContent />
    </Suspense>
  );
}
