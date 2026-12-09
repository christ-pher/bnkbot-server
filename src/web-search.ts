export type WebSearchProvider = "auto" | "searxng" | "brave" | "tavily" | "duckduckgo";

export interface WebSearchConfig {
  provider: WebSearchProvider;
  searxngUrl: string;
  braveApiKey: string;
  tavilyApiKey: string;
}

export interface PublicWebSearchConfig {
  provider: WebSearchProvider;
  searxngUrl: string;
  hasBraveApiKey: boolean;
  hasTavilyApiKey: boolean;
  effectiveProvider: Exclude<WebSearchProvider, "auto">;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  engine?: string;
  publishedDate?: string;
}

export interface WebSearchResponse {
  provider: Exclude<WebSearchProvider, "auto">;
  query: string;
  results: WebSearchHit[];
}

export function resolveEffectiveProvider(
  cfg: WebSearchConfig
): Exclude<WebSearchProvider, "auto"> {
  if (cfg.provider !== "auto") return cfg.provider;
  if (cfg.searxngUrl.trim()) return "searxng";
  if (cfg.braveApiKey.trim()) return "brave";
  if (cfg.tavilyApiKey.trim()) return "tavily";
  return "duckduckgo";
}

export function toPublicSearchConfig(cfg: WebSearchConfig): PublicWebSearchConfig {
  return {
    provider: cfg.provider,
    searxngUrl: cfg.searxngUrl,
    hasBraveApiKey: Boolean(cfg.braveApiKey.trim()),
    hasTavilyApiKey: Boolean(cfg.tavilyApiKey.trim()),
    effectiveProvider: resolveEffectiveProvider(cfg),
  };
}

function cleanText(raw: unknown, maxLen: number): string {
  return String(raw ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

async function searchSearxng(
  baseUrl: string,
  opts: { query: string; maxResults: number; categories?: string; timeRange?: string }
): Promise<WebSearchHit[]> {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("SearXNG URL is not configured. Set it in Settings → Web Search.");
  }
  const u = new URL(`${trimmed}/search`);
  u.searchParams.set("q", opts.query);
  u.searchParams.set("format", "json");
  if (opts.categories) u.searchParams.set("categories", opts.categories);
  if (opts.timeRange && ["day", "week", "month", "year"].includes(opts.timeRange)) {
    u.searchParams.set("time_range", opts.timeRange);
  }

  const res = await fetch(u.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "BNKBot/1.0",
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (res.status === 403) {
    throw new Error(
      "SearXNG returned HTTP 403 — enable 'json' under search.formats in your SearXNG settings.yml and restart SearXNG."
    );
  }
  if (!res.ok) {
    throw new Error(`SearXNG HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    results?: Array<{
      title?: string;
      url?: string;
      content?: string;
      engine?: string;
      publishedDate?: string;
    }>;
  };
  const seen = new Set<string>();
  const hits: WebSearchHit[] = [];
  for (const r of json.results || []) {
    const url = typeof r.url === "string" ? r.url.trim() : "";
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    hits.push({
      title: cleanText(r.title || url, 160),
      url,
      snippet: cleanText(r.content || "", 260),
      ...(r.engine ? { engine: String(r.engine) } : {}),
      ...(r.publishedDate ? { publishedDate: String(r.publishedDate) } : {}),
    });
    if (hits.length >= opts.maxResults) break;
  }
  return hits;
}

async function searchBrave(
  apiKey: string,
  opts: { query: string; maxResults: number; timeRange?: string }
): Promise<WebSearchHit[]> {
  if (!apiKey.trim()) {
    throw new Error("Brave Search API key is not configured. Set it in Settings → Web Search.");
  }
  const u = new URL("https://api.search.brave.com/res/v1/web/search");
  u.searchParams.set("q", opts.query);
  u.searchParams.set("count", String(opts.maxResults));
  const freshnessMap: Record<string, string> = { day: "pd", week: "pw", month: "pm", year: "py" };
  if (opts.timeRange && freshnessMap[opts.timeRange]) {
    u.searchParams.set("freshness", freshnessMap[opts.timeRange]);
  }
  const res = await fetch(u.toString(), {
    headers: {
      accept: "application/json",
      "x-subscription-token": apiKey.trim(),
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Brave Search HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
  };
  return (json.web?.results || [])
    .filter((r) => typeof r.url === "string" && /^https?:\/\//i.test(r.url))
    .slice(0, opts.maxResults)
    .map((r) => ({
      title: cleanText(r.title || r.url, 160),
      url: String(r.url),
      snippet: cleanText(r.description || "", 260),
      engine: "brave",
      ...(r.age ? { publishedDate: String(r.age) } : {}),
    }));
}

async function searchTavily(
  apiKey: string,
  opts: { query: string; maxResults: number; timeRange?: string }
): Promise<WebSearchHit[]> {
  if (!apiKey.trim()) {
    throw new Error("Tavily API key is not configured. Set it in Settings → Web Search.");
  }
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey.trim(),
      query: opts.query,
      max_results: opts.maxResults,
      search_depth: "basic",
      ...(opts.timeRange && ["day", "week", "month", "year"].includes(opts.timeRange)
        ? { time_range: opts.timeRange }
        : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Tavily HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
  };
  return (json.results || [])
    .filter((r) => typeof r.url === "string" && /^https?:\/\//i.test(r.url))
    .slice(0, opts.maxResults)
    .map((r) => ({
      title: cleanText(r.title || r.url, 160),
      url: String(r.url),
      snippet: cleanText(r.content || "", 260),
      engine: "tavily",
      ...(r.published_date ? { publishedDate: String(r.published_date) } : {}),
    }));
}

async function searchDuckDuckGo(opts: { query: string; maxResults: number }): Promise<WebSearchHit[]> {
  const u = new URL("https://html.duckduckgo.com/html/");
  u.searchParams.set("q", opts.query);
  const res = await fetch(u.toString(), {
    headers: {
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
      accept: "text/html",
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`DuckDuckGo HTTP ${res.status}`);
  }
  const html = await res.text();
  const hits: WebSearchHit[] = [];
  const seen = new Set<string>();
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(cleanText(sm[1], 260));
  }

  let lm: RegExpExecArray | null;
  let idx = 0;
  while ((lm = linkRe.exec(html)) !== null && hits.length < opts.maxResults) {
    let href = lm[1].replace(/&amp;/g, "&");
    // Unwrap DuckDuckGo uddg redirect links
    try {
      const parsed = new URL(href, "https://duckduckgo.com");
      const uddg = parsed.searchParams.get("uddg");
      if (uddg && /^https?:\/\//i.test(uddg)) href = uddg;
      else href = parsed.href;
    } catch {
      continue;
    }
    const title = cleanText(lm[2], 160);
    const snippet = snippets[idx] || "";
    idx++;
    if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
    seen.add(href);
    hits.push({ title: title || href, url: href, snippet, engine: "duckduckgo" });
  }
  return hits;
}

export async function executeWebSearch(
  cfg: WebSearchConfig,
  opts: { query: string; maxResults?: number; categories?: string; timeRange?: string }
): Promise<WebSearchResponse> {
  const query = opts.query.trim();
  if (!query) throw new Error("query is required");
  const maxResults = Math.max(1, Math.min(15, Math.floor(opts.maxResults ?? 6)));
  const provider = resolveEffectiveProvider(cfg);

  let results: WebSearchHit[];
  switch (provider) {
    case "searxng":
      results = await searchSearxng(cfg.searxngUrl, {
        query,
        maxResults,
        categories: opts.categories,
        timeRange: opts.timeRange,
      });
      break;
    case "brave":
      results = await searchBrave(cfg.braveApiKey, {
        query,
        maxResults,
        timeRange: opts.timeRange,
      });
      break;
    case "tavily":
      results = await searchTavily(cfg.tavilyApiKey, {
        query,
        maxResults,
        timeRange: opts.timeRange,
      });
      break;
    case "duckduckgo":
    default:
      results = await searchDuckDuckGo({ query, maxResults });
      break;
  }

  return { provider, query, results };
}
