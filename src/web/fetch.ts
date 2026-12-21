import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import type { WebConfig } from './config.js';
import { requestSafePublic, type FetchLike, type LookupFn } from './ssrf.js';

/** Hard cap on response bytes read from a public page. */
export const MAX_RESPONSE_BYTES = 512 * 1024;

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FETCH_HEADERS: Record<string, string> = {
  Accept: 'text/html,text/markdown;q=0.9,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.1',
  'User-Agent': BROWSER_UA,
};

const STRIPPED_TAGS = ['script', 'style', 'noscript', 'svg', 'nav', 'footer'] as const;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  bull: '\u2022',
};

export interface WebFetchOptions {
  maxChars?: number;
  fetchFn?: FetchLike;
  lookupFn?: LookupFn;
  signal?: AbortSignal;
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  text: string;
  truncated: boolean;
  title?: string;
}

function defaultFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

export function mapTransportError(error: unknown, action: string): Error {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || (error.name === 'AbortError' && /timeout/i.test(error.message))) {
      return new Error(`${action} timed out.`);
    }
    if (error.name === 'AbortError') return new Error(`${action} was aborted.`);
    if (error.message.trim() !== '') return error;
  }
  return new Error(`${action} failed.`);
}

export function linkAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 15_000);
  if (signal === undefined) return timeout;
  return AbortSignal.any([timeout, signal]);
}

function codePoint(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) return undefined;
  if (value >= 0xd800 && value <= 0xdfff) return undefined;
  return String.fromCodePoint(value);
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#(?:x|X)[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (entity, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return codePoint(Number.parseInt(body.slice(2), 16)) ?? entity;
    }
    if (body.startsWith('#')) return codePoint(Number.parseInt(body.slice(1), 10)) ?? entity;
    return NAMED_ENTITIES[body] ?? entity;
  });
}

function stripElement(html: string, tag: string): string {
  const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
  const withoutPairs = html.replace(paired, ' ');
  const unclosed = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, 'i');
  return withoutPairs.replace(unclosed, ' ');
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drop non-content tags, decode entities, and collapse whitespace. */
export function htmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of STRIPPED_TAGS) text = stripElement(text, tag);
  text = text.replace(/<[^>]+>/g, ' ');
  return normalizeWhitespace(decodeHtmlEntities(text));
}

const NON_CONTENT_SELECTOR = 'script, style, noscript, svg';
const FENCE_LINE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})(.*)$/;

function fencedLineFlags(lines: readonly string[]): boolean[] {
  let openFence: string | null = null;
  return lines.map((line) => {
    const match = FENCE_LINE.exec(line);
    const marker = match?.[1];
    const info = match?.[2] ?? '';
    if (openFence === null) {
      if (marker !== undefined && !(marker.startsWith('`') && info.includes('`'))) openFence = marker;
      return openFence !== null;
    }
    if (marker !== undefined && marker[0] === openFence[0] && marker.length >= openFence.length && info.trim() === '') {
      openFence = null;
    }
    return true;
  });
}

/** Normalize line endings and blank lines without changing fenced code blocks. */
function normalizeMarkdown(markdown: string): string {
  const text = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  const inFence = fencedLineFlags(lines);
  const collapse = (value: string): string => value.replace(/\n{3,}/g, '\n\n');
  if (!inFence.includes(true)) return collapse(text).trim();

  let marker = '\uE000';
  while (text.includes(marker)) marker += '\uE000';
  const blocks: string[] = [];
  const outside: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (inFence[index] !== true) {
      outside.push(lines[index] ?? '');
      continue;
    }
    const start = index;
    while (index + 1 < lines.length && inFence[index + 1] === true) index += 1;
    outside.push(`${marker}${blocks.length}${marker}`);
    blocks.push(lines.slice(start, index + 1).join('\n'));
  }
  const placeholder = new RegExp(`${marker}(\\d+)${marker}`, 'g');
  const collapsed = collapse(outside.join('\n')).replace(placeholder, (_match, id: string) => blocks[Number(id)] ?? '');
  return collapsed.trim();
}

function pageLocation(url: string | undefined): URL | undefined {
  if (url === undefined || url.trim() === '') return undefined;
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function markdownResult(markdown: string, title: string): { markdown: string; title?: string } {
  return title.length > 0 ? { markdown, title } : { markdown };
}

/**
 * Extract article Markdown. Images are dropped and no extractor may call the network.
 * Empty or failed extraction falls back to {@link htmlToText}.
 */
export async function htmlToMarkdown(html: string, url?: string): Promise<{ markdown: string; title?: string }> {
  try {
    const location = pageLocation(url);
    const { document } = location === undefined ? parseHTML(html) : parseHTML(html, { location });
    for (const element of document.querySelectorAll(NON_CONTENT_SELECTOR)) element.remove();
    const result = await Defuddle(document, url, {
      markdown: true,
      removeImages: true,
      useAsync: false,
    });
    const title = typeof result.title === 'string' ? result.title.trim() : '';
    const markdown = normalizeMarkdown(typeof result.content === 'string' ? result.content : '');
    if (markdown.length === 0) return markdownResult(htmlToText(html), title);
    return markdownResult(markdown, title);
  } catch {
    return { markdown: htmlToText(html) };
  }
}

function mediaType(contentType: string | null): string {
  if (contentType === null) return '';
  return contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isBlockedMime(mime: string): boolean {
  if (mime.length === 0) return false;
  if (mime === 'application/octet-stream' || mime === 'application/pdf') return true;
  return mime.startsWith('image/') || mime.startsWith('video/');
}

function isJsonMime(mime: string): boolean {
  return mime === 'application/json' || mime.endsWith('+json');
}

function isHtmlMime(mime: string): boolean {
  return mime === 'text/html' || mime === 'application/xhtml+xml';
}

function charsetOf(contentType: string | null): string {
  if (contentType === null) return 'utf-8';
  const match = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType);
  const charset = match?.[1]?.trim().toLowerCase();
  return charset !== undefined && charset.length > 0 ? charset : 'utf-8';
}

function decodeBuffer(buffer: Buffer, contentType: string | null): string {
  const charset = charsetOf(contentType);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<{ buffer: Buffer; truncatedBytes: boolean }> {
  const body = response.body;
  if (body === null) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length <= maxBytes) return { buffer, truncatedBytes: false };
    return { buffer: buffer.subarray(0, maxBytes), truncatedBytes: true };
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncatedBytes = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.subarray(0, remaining)));
        total += remaining;
        truncatedBytes = true;
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { buffer: Buffer.concat(chunks, total), truncatedBytes };
}

async function toReadable(text: string, mime: string, url: string): Promise<{ text: string; title?: string }> {
  if (isJsonMime(mime)) return { text };
  if (isHtmlMime(mime) || (mime.length === 0 && /<\s*(?:html|!doctype|body)\b/i.test(text))) {
    const converted = await htmlToMarkdown(text, url);
    return converted.title === undefined ? { text: converted.markdown } : { text: converted.markdown, title: converted.title };
  }
  return { text };
}

function resolveMaxChars(requested: number | undefined, fallback: number): number {
  const source = requested === undefined || !Number.isFinite(requested) ? fallback : requested;
  const value = Math.floor(source);
  if (!Number.isFinite(value) || value < 1) return Math.max(1, Math.floor(fallback));
  return value;
}

export function truncateClean(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return { text: '', truncated: text.length > 0 };
  const limit = Math.floor(maxChars);
  if (text.length <= limit) return { text, truncated: false };
  if (limit === 1) return { text: text.slice(0, 1), truncated: true };
  const budget = limit - 1;
  let slice = text.slice(0, budget);
  const breakAt = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
  if (breakAt >= Math.floor(budget * 0.6)) slice = slice.slice(0, breakAt);
  return { text: `${slice.trimEnd()}…`, truncated: true };
}

export function formatFetchResult(result: WebFetchResult): string {
  const lines = [`URL: ${result.url}`, `Status: ${result.status}`];
  if (result.title !== undefined) lines.push(`Title: ${result.title}`);
  const header = lines.join('\n');
  if (result.text.length === 0) return header;
  return `${header}\n\n${result.text}`;
}

/**
 * Fetch a public http(s) URL. Redirects are manual and revalidated, at most 5 hops.
 * Binary responses are rejected. Bodies are capped at {@link MAX_RESPONSE_BYTES}.
 */
export async function executeWebFetch(
  rawUrl: string,
  config: WebConfig,
  options: WebFetchOptions = {},
): Promise<WebFetchResult> {
  if (rawUrl.trim() === '') throw new Error('Web fetch URL is empty.');
  const fetchFn = options.fetchFn ?? defaultFetch;
  const signal = linkAbortSignals(config.timeoutMs, options.signal);
  try {
    const { response, url } = await requestSafePublic(rawUrl, {
      fetchFn,
      lookupFn: options.lookupFn,
      signal,
      headers: FETCH_HEADERS,
    });
    try {
      const header = response.headers.get('content-type');
      const mime = mediaType(header);
      if (isBlockedMime(mime)) throw new Error(`Blocked content type: ${mime}.`);
      const { buffer, truncatedBytes } = await readCapped(response, MAX_RESPONSE_BYTES);
      const decoded = decodeBuffer(buffer, header);
      const readable = await toReadable(decoded, mime, url.href);
      const maxChars = resolveMaxChars(options.maxChars, config.maxFetchChars);
      const clipped = truncateClean(readable.text, maxChars);
      return {
        url: url.href,
        status: response.status,
        contentType: mime,
        text: clipped.text,
        truncated: truncatedBytes || clipped.truncated,
        ...(readable.title !== undefined ? { title: readable.title } : {}),
      };
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch (error) {
    throw mapTransportError(error, 'Web fetch');
  }
}
