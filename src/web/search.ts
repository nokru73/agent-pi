import {
  effectiveApiKeyEnvVar,
  resolveApiKey,
  type WebConfig,
  type WebProvider,
} from './config.js';
import { htmlToText, linkAbortSignals, mapTransportError } from './fetch.js';
import type { FetchLike } from './ssrf.js';

export const MAX_SNIPPET_CHARS = 400;

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOptions {
  maxResults?: number;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}

interface AnchorHit {
  href: string;
  inner: string;
  index: number;
  end: number;
}

function defaultFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveResultLimit(config: WebConfig, requested?: number): number {
  const configured = Math.min(10, Math.max(1, Math.floor(config.maxResults)));
  if (requested === undefined || !Number.isFinite(requested)) return configured;
  return Math.min(configured, Math.max(1, Math.floor(requested)));
}

function clipSnippet(text: string): string {
  const clean = text.trim();
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  return clean.slice(0, MAX_SNIPPET_CHARS).trimEnd();
}

function readAttr(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i').exec(attrs);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function collectResultAnchors(html: string): AnchorHit[] {
  const hits: AnchorHit[] = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    if (!/\bresult__a\b/i.test(attrs)) continue;
    const href = readAttr(attrs, 'href');
    if (href === undefined) continue;
    const full = match[0];
    hits.push({
      href,
      inner: match[2] ?? '',
      index: match.index,
      end: match.index + full.length,
    });
  }
  return hits;
}

function unwrapDuckDuckGoUrl(href: string): string {
  const trimmed = href.trim();
  if (trimmed.length === 0) return '';
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate, 'https://html.duckduckgo.com');
  } catch {
    return '';
  }
  const uddg = parsed.searchParams.get('uddg');
  if (uddg !== null && uddg.length > 0) {
    try {
      return new URL(uddg).href;
    } catch {
      return '';
    }
  }
  if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname.startsWith('/l/')) return '';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  return parsed.href;
}

function extractSnippet(region: string): string {
  const classAt = region.search(/result__snippet|result-snippet/i);
  if (classAt === -1) return '';
  const tagStart = region.lastIndexOf('<', classAt);
  if (tagStart === -1) return '';
  const tagName = /^<([a-z0-9]+)/i.exec(region.slice(tagStart))?.[1];
  if (tagName === undefined) return '';
  const openEnd = region.indexOf('>', classAt);
  if (openEnd === -1) return '';
  const close = region.toLowerCase().indexOf(`</${tagName.toLowerCase()}>`, openEnd);
  const inner = close === -1 ? region.slice(openEnd + 1) : region.slice(openEnd + 1, close);
  return htmlToText(inner);
}

export function parseDuckDuckGoHtml(html: string, limit: number): SearchResult[] {
  const anchors = collectResultAnchors(html);
  const results: SearchResult[] = [];
  for (let index = 0; index < anchors.length && results.length < limit; index += 1) {
    const anchor = anchors[index];
    if (anchor === undefined) continue;
    const next = anchors[index + 1];
    const url = unwrapDuckDuckGoUrl(decodeHref(anchor.href));
    if (url.length === 0) continue;
    const title = htmlToText(anchor.inner) || url;
    const snippet = clipSnippet(extractSnippet(html.slice(anchor.end, next?.index ?? html.length)));
    results.push({ title, url, snippet });
  }
  return results;
}

function decodeHref(href: string): string {
  return href
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'");
}

function searxngSearchUrl(base: string, query: string): string {
  let parsed: URL;
  try {
    parsed = new URL(base.trim());
  } catch {
    throw new Error('SearXNG URL is not a valid absolute URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('SearXNG URL must use http or https.');
  }
  const pathName = parsed.pathname.replace(/\/+$/, '');
  if (!pathName.endsWith('/search')) {
    parsed.pathname = `${pathName}/search` || '/search';
  }
  parsed.searchParams.set('q', query);
  parsed.searchParams.set('format', 'json');
  return parsed.href;
}

function requireApiKey(config: WebConfig): string {
  const apiKey = resolveApiKey(config);
  if (apiKey !== undefined) return apiKey;
  const envVar = effectiveApiKeyEnvVar(config) ?? 'API key';
  throw new Error(`Missing API key for ${config.provider}. Set apiKey or ${envVar}.`);
}

async function readResponseText(response: Response, provider: WebProvider): Promise<string> {
  if (!response.ok) throw new Error(`Search failed (${provider}): HTTP ${response.status}.`);
  return (await response.text()).replace(/^\uFEFF/, '').slice(0, 1_000_000);
}

function parseJson(text: string, provider: WebProvider): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new Error(`Search failed (${provider}): response was not JSON.`);
  }
}

function readResultList(value: unknown, limit: number, snippetKey: string): SearchResult[] {
  if (!Array.isArray(value)) return [];
  const results: SearchResult[] = [];
  for (const entry of value) {
    if (results.length >= limit) break;
    if (!isRecord(entry)) continue;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (url.length === 0) continue;
    const titleRaw = typeof entry.title === 'string' ? entry.title : url;
    const snippetRaw = typeof entry[snippetKey] === 'string' ? entry[snippetKey] : '';
    results.push({
      title: htmlToText(titleRaw) || url,
      url,
      snippet: clipSnippet(htmlToText(snippetRaw)),
    });
  }
  return results;
}

async function searchDuckDuckGo(
  query: string,
  limit: number,
  fetchFn: FetchLike,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const url = new URL('https://html.duckduckgo.com/html/');
  url.searchParams.set('q', query);
  const response = await fetchFn(url, {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: { Accept: 'text/html', 'User-Agent': BROWSER_UA },
  });
  const html = await readResponseText(response, 'duckduckgo');
  return parseDuckDuckGoHtml(html, limit);
}

async function searchSearxng(
  query: string,
  config: WebConfig,
  limit: number,
  fetchFn: FetchLike,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  if (config.searxngUrl === undefined || config.searxngUrl.trim() === '') {
    throw new Error('SearXNG URL is not configured.');
  }
  const response = await fetchFn(searxngSearchUrl(config.searxngUrl, query), {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: { Accept: 'application/json' },
  });
  const data = parseJson(await readResponseText(response, 'searxng'), 'searxng');
  return readResultList(data.results, limit, 'content');
}

async function searchTavily(
  query: string,
  config: WebConfig,
  limit: number,
  fetchFn: FetchLike,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const apiKey = requireApiKey(config);
  const response = await fetchFn('https://api.tavily.com/search', {
    method: 'POST',
    redirect: 'follow',
    signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: limit,
      search_depth: 'basic',
      include_answer: false,
    }),
  });
  const data = parseJson(await readResponseText(response, 'tavily'), 'tavily');
  return readResultList(data.results, limit, 'content');
}

async function searchBrave(
  query: string,
  config: WebConfig,
  limit: number,
  fetchFn: FetchLike,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const apiKey = requireApiKey(config);
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(limit));
  url.searchParams.set('text_decorations', 'false');
  const response = await fetchFn(url, {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
  });
  const data = parseJson(await readResponseText(response, 'brave'), 'brave');
  const web = isRecord(data.web) ? data.web : undefined;
  return readResultList(web?.results, limit, 'description');
}

export function formatSearchResults(results: readonly SearchResult[]): string {
  if (results.length === 0) return 'No search results.';
  return results
    .map((result, index) => {
      const title = result.title.replace(/[[\]]/g, '').trim() || result.url;
      const line = `${index + 1}. [${title}](${result.url})`;
      if (result.snippet.trim().length === 0) return line;
      return `${line}\n   ${result.snippet.trim()}`;
    })
    .join('\n\n');
}

export async function executeWebSearch(
  query: string,
  config: WebConfig,
  options: WebSearchOptions = {},
): Promise<SearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) throw new Error('Web search query is empty.');
  const fetchFn = options.fetchFn ?? defaultFetch;
  const signal = linkAbortSignals(config.timeoutMs, options.signal);
  const limit = resolveResultLimit(config, options.maxResults);
  try {
    switch (config.provider) {
      case 'duckduckgo':
        return await searchDuckDuckGo(trimmed, limit, fetchFn, signal);
      case 'searxng':
        return await searchSearxng(trimmed, config, limit, fetchFn, signal);
      case 'tavily':
        return await searchTavily(trimmed, config, limit, fetchFn, signal);
      case 'brave':
        return await searchBrave(trimmed, config, limit, fetchFn, signal);
      default:
        throw new Error(`Unsupported search provider: ${String(config.provider)}`);
    }
  } catch (error) {
    throw mapTransportError(error, 'Web search');
  }
}
