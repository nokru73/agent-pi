import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/mcp/logger.js';
import { createMcpServer } from '../../src/mcp/server.js';
import agentPiBridge, {
  type ExtensionAPI,
  type ExtensionContext,
  type RegisteredTool,
} from '../../src/pi-extension/agent-pi-bridge.js';
import {
  defaultWebConfig,
  resolveStateDir,
  resolveWebConfigPath,
  WebConfigStore,
  type WebConfig,
} from '../../src/web/config.js';
import { executeWebFetch, formatFetchResult, htmlToMarkdown, htmlToText, MAX_RESPONSE_BYTES } from '../../src/web/fetch.js';
import { executeWebSearch, formatSearchResults, MAX_SNIPPET_CHARS, type SearchResult } from '../../src/web/search.js';
import { assertSafePublicUrl, isPrivateOrReservedIp, type FetchLike, type LookupFn } from '../../src/web/ssrf.js';

const tempDirs: string[] = [];
const envKeys = [
  'AGENT_PI_SESSION_ENABLE_WEB',
  'AGENT_PI_WEB_CONFIG_PATH',
  'AGENT_PI_STATE_DIR',
  'TAVILY_API_KEY',
  'BRAVE_API_KEY',
] as const;

let envSnapshot: Array<[string, string | undefined]> = [];

afterEach(async () => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envSnapshot = [];
  vi.unstubAllGlobals();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function rememberEnv(): void {
  envSnapshot = envKeys.map((key) => [key, process.env[key]]);
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-web-'));
  tempDirs.push(dir);
  return dir;
}

function config(overrides: Partial<WebConfig> = {}): WebConfig {
  return { ...defaultWebConfig(), ...overrides };
}

const publicLookup: LookupFn = async (hostname) => {
  if (hostname === 'public.example' || hostname === 'docs.example') {
    return [{ address: '93.184.216.34', family: 4 }];
  }
  if (hostname === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
  if (hostname === 'evil.example') return [{ address: '10.0.0.1', family: 4 }];
  if (hostname === 'mixed.example') {
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ];
  }
  throw new Error(`unexpected lookup ${hostname}`);
};

function requestUrl(input: string | URL): string {
  return typeof input === 'string' ? input : input.href;
}

function htmlResponse(body: string, status = 200, contentType = 'text/html; charset=utf-8'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

const PAGE_HTML = `<!doctype html><html><head>
<style>body{color:SECRET_STYLE}</style>
<script>SECRET_SCRIPT()</script>
</head><body>
<nav>SECRET_NAV</nav>
<h1>Hello &amp; welcome</h1>
<p>Public documentation &#39;here&#39;.</p>
<footer>SECRET_FOOTER</footer>
<noscript>SECRET_NOSCRIPT</noscript>
<svg><text>SECRET_SVG</text></svg>
</body></html>`;

const ARTICLE_HTML = `<!doctype html><html><head><title>Widget Guide</title></head><body>
<nav>SECRET_NAV</nav>
<footer>SECRET_FOOTER</footer>
<aside>SECRET_ASIDE</aside>
<script>SECRET_SCRIPT()</script>
<style>SECRET_STYLE</style>
<noscript>SECRET_NOSCRIPT</noscript>
<svg><text>SECRET_SVG</text></svg>
<article>
<h1>Widget Guide</h1>
<p>Intro paragraph.</p>
<h2>Steps</h2>
<ul><li>First step</li><li>Second step</li></ul>
<p>See <a href="/docs/install">install docs</a> and <a href="guide.html">the guide</a>.</p>
<pre><code class="language-ts"><span class="lineno">1</span><span class="token keyword">const</span> value = 1;

<span class="lineno">4</span>    <span class="token keyword">return</span> value;</code></pre>
<table>
<thead><tr><th>Name</th><th>Qty</th></tr></thead>
<tbody><tr><td>Bolt</td><td>2</td></tr></tbody>
</table>
<img src="https://cdn.example/photo.png" alt="photo">
<img src="data:image/png;base64,AAAA" alt="inline blob">
<p>After images.</p>
</article>
</body></html>`;

const ARTICLE_MARKDOWN = [
  'Intro paragraph.',
  '',
  '## Steps',
  '',
  '- First step',
  '- Second step',
  '',
  'See [install docs](https://public.example/docs/install) and [the guide](https://public.example/docs/guide.html).',
  '',
  '```ts',
  'const value = 1;',
  '',
  '    return value;',
  '```',
  '',
  '| Name | Qty |',
  '| --- | --- |',
  '| Bolt | 2 |',
  '',
  'After images.',
].join('\n');

const BARE_HTML = `<!doctype html><html><head><title>Only Title</title></head><body><nav>SECRET_NAV</nav><footer>SECRET_FOOTER</footer></body></html>`;

const DDG_HTML = `<html><body>
  <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&amp;rut=abc">Example <b>Docs</b></a>
  <a class="result__snippet" href="https://example.com/docs">Hello &amp; welcome to the docs.</a>
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fother.test%2Fpage&amp;rut=zzz">Other Page</a>
  <div class="result__snippet">${'S'.repeat(450)}</div>
  <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fthird.test%2F">Third</a>
  <span class="result__snippet">Third snippet</span>
</body></html>`;

describe('SSRF blocking', () => {
  it('rejects private, loopback, link-local, multicast, and reserved addresses', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.20',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
    ];
    for (const ip of blocked) expect(isPrivateOrReservedIp(ip), ip).toBe(true);

    const allowed = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '11.0.0.1', '::ffff:8.8.8.8', '2001:4860:4860::8888', '::2'];
    for (const ip of allowed) expect(isPrivateOrReservedIp(ip), ip).toBe(false);
  });

  it('blocks literal private targets, local names, credentials, and non-http URLs without fetching', async () => {
    const lookup = vi.fn(publicLookup);
    const cases = [
      'http://127.0.0.1/',
      'http://127.0.0.1:8080/secret',
      'http://10.0.0.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://2130706433/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost/',
      'http://LOCALHOST/admin',
      'http://foo.localhost/x',
      'http://printer.local/',
      'http://metadata.google.internal/',
      'http://user:pass@8.8.8.8/hidden',
      'file:///etc/passwd',
    ];
    for (const target of cases) {
      await expect(assertSafePublicUrl(target, lookup), target).rejects.toThrow(/Blocked URL/);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('blocks hostnames that resolve to any private address and allows public DNS', async () => {
    await expect(assertSafePublicUrl('http://rebind.example/a', publicLookup)).rejects.toThrow(/private or reserved/);
    await expect(assertSafePublicUrl('https://mixed.example/', publicLookup)).rejects.toThrow(/private or reserved/);
    await expect(assertSafePublicUrl('http://missing.example/', async () => [])).rejects.toThrow(/unable to resolve/);
    await expect(assertSafePublicUrl('http://broken.example/', async () => {
      throw new Error('ENOTFOUND');
    })).rejects.toThrow(/unable to resolve/);

    const url = await assertSafePublicUrl('https://public.example/docs', publicLookup);
    expect(url.hostname).toBe('public.example');
    expect(url.pathname).toBe('/docs');
    await expect(assertSafePublicUrl('http://8.8.8.8/dns', publicLookup)).resolves.toMatchObject({ hostname: '8.8.8.8' });
  });

  it('rejects a redirect from a public URL onto loopback and does not follow it', async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (input, init) => {
      expect(init?.redirect).toBe('manual');
      const url = requestUrl(input);
      calls.push(url);
      if (url.startsWith('https://public.example')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    await expect(
      executeWebFetch('https://public.example/start', config(), { fetchFn, lookupFn: publicLookup }),
    ).rejects.toThrow(/127\.0\.0\.1|private or reserved/);
    expect(calls).toEqual(['https://public.example/start']);
  });

  it('rejects a redirect whose host resolves to a private address', async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      calls.push(requestUrl(input));
      return new Response(null, { status: 302, headers: { location: '//evil.example/secret' } });
    };
    await expect(
      executeWebFetch('https://public.example/start', config(), { fetchFn, lookupFn: publicLookup }),
    ).rejects.toThrow(/private or reserved/);
    expect(calls).toEqual(['https://public.example/start']);
  });
});

describe('web fetch', () => {
  it('extracts readable HTML and passes JSON through unchanged', async () => {
    const htmlFetch: FetchLike = async (input, init) => {
      expect(init?.redirect).toBe('manual');
      expect(requestUrl(input)).toBe('https://public.example/docs');
      return htmlResponse(PAGE_HTML);
    };
    const page = await executeWebFetch('https://public.example/docs', config(), {
      fetchFn: htmlFetch,
      lookupFn: publicLookup,
    });
    expect(page.status).toBe(200);
    expect(page.url).toBe('https://public.example/docs');
    expect(page.title).toBe('Hello & welcome');
    expect(page.text).toContain("Public documentation 'here'.");
    expect(page.text).not.toMatch(/SECRET_/);
    expect(page.truncated).toBe(false);

    const payload = '{"ok":true,"html":"<script>keep</script>"}';
    const json = await executeWebFetch('https://docs.example/data', config(), {
      fetchFn: async () => htmlResponse(payload, 200, 'application/json'),
      lookupFn: publicLookup,
    });
    expect(json.text).toBe(payload);
    expect(json.contentType).toBe('application/json');
    expect(json.truncated).toBe(false);
    expect(json.title).toBeUndefined();
  });

  it('returns cleaned Markdown, a title, and no images', async () => {
    const page = await executeWebFetch('https://public.example/docs/widgets', config(), {
      fetchFn: async () => htmlResponse(ARTICLE_HTML),
      lookupFn: publicLookup,
    });
    expect(page.title).toBe('Widget Guide');
    expect(page.contentType).toBe('text/html');
    expect(page.text).toBe(ARTICLE_MARKDOWN);
    expect(page.text).not.toMatch(/SECRET_/);
    expect(page.text).not.toContain('photo.png');
    expect(page.text).not.toContain('data:image');
    expect(page.text).not.toContain('1const');
    expect(page.text).not.toMatch(/!\[[^\]]*\]/);
    expect(formatFetchResult(page)).toBe(
      ['URL: https://public.example/docs/widgets', 'Status: 200', 'Title: Widget Guide', '', ARTICLE_MARKDOWN].join('\n'),
    );
  });

  it('falls back to htmlToText when the page has no extractable article', async () => {
    const parsed = await htmlToMarkdown(BARE_HTML, 'https://public.example/empty');
    expect(parsed.markdown).toBe(htmlToText(BARE_HTML));
    expect(parsed.markdown).toContain('Only Title');
    expect(parsed.markdown).not.toMatch(/SECRET_/);
    expect(parsed.title).toBe('Only Title');

    const page = await executeWebFetch('https://public.example/empty', config(), {
      fetchFn: async () => htmlResponse(BARE_HTML),
      lookupFn: publicLookup,
    });
    expect(page.text).toBe(htmlToText(BARE_HTML));
    expect(page.title).toBe('Only Title');
    expect(formatFetchResult(page)).toContain('Title: Only Title');
    expect(formatFetchResult(page)).toContain(page.text);
  });

  it('does not call the network while converting HTML to Markdown', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('unexpected network');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const parsed = await htmlToMarkdown(ARTICLE_HTML, 'https://public.example/docs/widgets');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(parsed.title).toBe('Widget Guide');
    expect(parsed.markdown).toBe(ARTICLE_MARKDOWN);
  });

  it('converts XHTML and sniffed HTML, and leaves native Markdown unchanged', async () => {
    const xhtml = await executeWebFetch('https://public.example/docs/widgets', config(), {
      fetchFn: async () => htmlResponse(ARTICLE_HTML, 200, 'application/xhtml+xml'),
      lookupFn: publicLookup,
    });
    expect(xhtml.contentType).toBe('application/xhtml+xml');
    expect(xhtml.title).toBe('Widget Guide');
    expect(xhtml.text).toBe(ARTICLE_MARKDOWN);

    const sniffed = await executeWebFetch('https://public.example/docs/widgets', config(), {
      fetchFn: async () => new Response(ARTICLE_HTML, { status: 200, headers: { 'content-type': '' } }),
      lookupFn: publicLookup,
    });
    expect(sniffed.contentType).toBe('');
    expect(sniffed.title).toBe('Widget Guide');
    expect(sniffed.text).toBe(ARTICLE_MARKDOWN);

    const native = '# Already\n\nNative markdown.';
    const markdown = await executeWebFetch('https://public.example/note', config(), {
      fetchFn: async () => htmlResponse(native, 200, 'text/markdown; charset=utf-8'),
      lookupFn: publicLookup,
    });
    expect(markdown.contentType).toBe('text/markdown');
    expect(markdown.text).toBe(native);
    expect(markdown.title).toBeUndefined();
  });

  it('falls back to htmlToText when extraction throws', async () => {
    vi.resetModules();
    vi.doMock('defuddle/node', () => ({
      Defuddle: async () => {
        throw new Error('extractor failed');
      },
    }));
    try {
      const fetchModule = await import('../../src/web/fetch.js');
      const parsed = await fetchModule.htmlToMarkdown(ARTICLE_HTML, 'https://public.example/docs/widgets');
      expect(parsed.markdown).toBe(fetchModule.htmlToText(ARTICLE_HTML));
      expect(parsed.markdown).toContain('SECRET_ASIDE');
      expect(parsed.title).toBeUndefined();
    } finally {
      vi.doUnmock('defuddle/node');
      vi.resetModules();
    }
  });

  it('caps the body at 512 KB and truncates text on a word boundary', async () => {
    const body = 'A'.repeat(MAX_RESPONSE_BYTES + 2048);
    const capped = await executeWebFetch('https://public.example/big', config(), {
      maxChars: MAX_RESPONSE_BYTES + 5000,
      fetchFn: async () => htmlResponse(body, 200, 'text/plain'),
      lookupFn: publicLookup,
    });
    expect(capped.text).toBe('A'.repeat(MAX_RESPONSE_BYTES));
    expect(capped.truncated).toBe(true);

    const sentence = `${'alpha '.repeat(30)}omega`;
    const clipped = await executeWebFetch('https://public.example/clip', config(), {
      maxChars: 30,
      fetchFn: async () => htmlResponse(sentence, 200, 'text/plain'),
      lookupFn: publicLookup,
    });
    expect(clipped.text.length).toBeLessThanOrEqual(30);
    expect(clipped.truncated).toBe(true);
    expect(clipped.text.endsWith('…')).toBe(true);
    expect(clipped.text.startsWith('alpha')).toBe(true);
  });

  it('rejects binary content types', async () => {
    for (const mime of ['application/octet-stream', 'image/png', 'video/mp4', 'application/pdf']) {
      const fetchFn: FetchLike = async () => htmlResponse('data', 200, mime);
      await expect(
        executeWebFetch('https://public.example/file', config(), { fetchFn, lookupFn: publicLookup }),
        mime,
      ).rejects.toThrow(new RegExp(mime.replace('/', '\\/')));
    }
  });

  it('follows at most five redirects and keeps the final public URL', async () => {
    let hops = 0;
    const fetchFn: FetchLike = async () => {
      hops += 1;
      if (hops <= 5) {
        return new Response(null, { status: 302, headers: { location: `https://public.example/hop-${hops}` } });
      }
      return htmlResponse('{"ok":true}', 200, 'application/json');
    };
    const result = await executeWebFetch('https://public.example/start', config(), { fetchFn, lookupFn: publicLookup });
    expect(hops).toBe(6);
    expect(result.url).toBe('https://public.example/hop-5');
    expect(result.text).toBe('{"ok":true}');

    let extra = 0;
    const tooMany: FetchLike = async () => {
      extra += 1;
      return new Response(null, { status: 302, headers: { location: `https://public.example/again-${extra}` } });
    };
    await expect(
      executeWebFetch('https://public.example/start', config(), { fetchFn: tooMany, lookupFn: publicLookup }),
    ).rejects.toThrow(/more than 5 redirects/);
    expect(extra).toBe(6);
  });

  it('maps an aborted timeout to a clean error', async () => {
    const fetchFn: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined) {
          reject(new Error('missing signal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    await expect(
      executeWebFetch('https://public.example/slow', config({ timeoutMs: 30 }), { fetchFn, lookupFn: publicLookup }),
    ).rejects.toThrow(/timed out/);
  });
});

describe('web search', () => {
  it('parses DuckDuckGo HTML, unwraps uddg links, and caps snippets', async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(requestUrl(input));
      expect(url.origin + url.pathname).toBe('https://html.duckduckgo.com/html/');
      expect(url.searchParams.get('q')).toBe('agent-pi docs');
      return htmlResponse(DDG_HTML);
    });
    const results = await executeWebSearch('agent-pi docs', config({ maxResults: 5 }), { fetchFn, maxResults: 2 });
    expect(results).toEqual([
      {
        title: 'Example Docs',
        url: 'https://example.com/docs',
        snippet: 'Hello & welcome to the docs.',
      },
      {
        title: 'Other Page',
        url: 'https://other.test/page',
        snippet: 'S'.repeat(MAX_SNIPPET_CHARS),
      },
    ] satisfies SearchResult[]);
    expect(formatSearchResults(results)).toBe(
      [
        '1. [Example Docs](https://example.com/docs)',
        '   Hello & welcome to the docs.',
        '',
        `2. [Other Page](https://other.test/page)`,
        `   ${'S'.repeat(MAX_SNIPPET_CHARS)}`,
      ].join('\n'),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('queries a local SearXNG instance for JSON results', async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(requestUrl(input));
      expect(url.origin).toBe('http://127.0.0.1:8888');
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('format')).toBe('json');
      expect(url.searchParams.get('q')).toBe('local docs');
      return htmlResponse(
        JSON.stringify({
          results: [
            { title: 'Local result', url: 'https://example.com/a', content: 'From searxng' },
            { title: 'Skip', url: '', content: 'no url' },
            { title: 'Second', url: 'https://example.com/b', content: 'Also' },
          ],
        }),
        200,
        'application/json',
      );
    });
    const results = await executeWebSearch('local docs', config({ provider: 'searxng', searxngUrl: 'http://127.0.0.1:8888' }), {
      fetchFn,
    });
    expect(results).toEqual([
      { title: 'Local result', url: 'https://example.com/a', snippet: 'From searxng' },
      { title: 'Second', url: 'https://example.com/b', snippet: 'Also' },
    ]);
  });

  it('posts to Tavily and refuses to call it without an API key', async () => {
    rememberEnv();
    delete process.env.TAVILY_API_KEY;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(requestUrl(input)).toBe('https://api.tavily.com/search');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer tavily-test-key');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        api_key: 'tavily-test-key',
        query: 'tavily query',
        max_results: 3,
      });
      return htmlResponse(
        JSON.stringify({
          results: [{ title: 'Tavily title', url: 'https://example.com/t', content: 'Tavily snippet' }],
        }),
        200,
        'application/json',
      );
    });
    const results = await executeWebSearch('tavily query', config({ provider: 'tavily', apiKey: 'tavily-test-key', maxResults: 3 }), {
      fetchFn,
    });
    expect(results).toEqual([{ title: 'Tavily title', url: 'https://example.com/t', snippet: 'Tavily snippet' }]);

    const blocked = vi.fn(fetchFn);
    await expect(executeWebSearch('tavily query', config({ provider: 'tavily' }), { fetchFn: blocked })).rejects.toThrow(
      /Missing API key for tavily/,
    );
    expect(blocked).not.toHaveBeenCalled();
  });

  it('calls the Brave web search API with the subscription token', async () => {
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(requestUrl(input));
      expect(url.origin + url.pathname).toBe('https://api.search.brave.com/res/v1/web/search');
      expect(url.searchParams.get('q')).toBe('brave query');
      expect(url.searchParams.get('count')).toBe('4');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-subscription-token')).toBe('brave-test-key');
      return htmlResponse(
        JSON.stringify({
          web: { results: [{ title: 'Brave title', url: 'https://example.com/b', description: 'Brave snippet' }] },
        }),
        200,
        'application/json',
      );
    });
    const results = await executeWebSearch(
      'brave query',
      config({ provider: 'brave', apiKey: 'brave-test-key', maxResults: 4 }),
      { fetchFn },
    );
    expect(results).toEqual([{ title: 'Brave title', url: 'https://example.com/b', snippet: 'Brave snippet' }]);
  });

  it('uses the configured result ceiling when the caller asks for more', async () => {
    const fetchFn = vi.fn(async () => htmlResponse(DDG_HTML));
    const results = await executeWebSearch('cap', config({ maxResults: 1 }), { fetchFn, maxResults: 10 });
    expect(results).toHaveLength(1);
    expect(results[0]?.url).toBe('https://example.com/docs');
  });
});

describe('web config MCP tools', () => {
  it('stores settings atomically, redacts apiKey, and reads the defaults', async () => {
    rememberEnv();
    const dir = await tempDir();
    process.env.AGENT_PI_STATE_DIR = dir;
    delete process.env.AGENT_PI_WEB_CONFIG_PATH;
    expect(resolveStateDir()).toBe(dir);
    expect(resolveWebConfigPath()).toBe(path.join(dir, 'web-config.json'));

    const store = new WebConfigStore(path.join(dir, 'web-config.json'));
    const logger = createLogger({
      stream: { write() { return true; } } as NodeJS.WritableStream,
    });
    const server = createMcpServer({ logger, webConfig: store });
    await withClient(server, async (client) => {
      const initial = await client.callTool({ name: 'web_get_config', arguments: {} });
      expect(initial.isError).not.toBe(true);
      expect(initial.structuredContent).toEqual({
        enabled: true,
        provider: 'duckduckgo',
        hasApiKey: false,
        maxResults: 5,
        timeoutMs: 15_000,
        maxFetchChars: 12_000,
      });

      const secret = 'tvly-test-key-9f3a';
      const configured = await client.callTool({
        name: 'web_configure',
        arguments: {
          provider: 'tavily',
          apiKey: secret,
          apiKeyEnvVar: 'AGENT_PI_TEST_TAVILY_KEY',
          maxResults: 3,
          searxngUrl: 'http://127.0.0.1:8888',
        },
      });
      expect(configured.isError).not.toBe(true);
      expect(JSON.stringify(configured)).not.toContain(secret);
      expect(configured.structuredContent).toMatchObject({
        provider: 'tavily',
        hasApiKey: true,
        maxResults: 3,
        apiKeyEnvVar: 'AGENT_PI_TEST_TAVILY_KEY',
        searxngUrl: 'http://127.0.0.1:8888',
      });
      expect(configured.structuredContent).not.toHaveProperty('apiKey');

      const fetched = await client.callTool({ name: 'web_get_config', arguments: {} });
      expect(fetched.structuredContent).toEqual(configured.structuredContent);

      const saved = JSON.parse(await readFile(store.filePath, 'utf8')) as { apiKey?: string };
      expect(saved.apiKey).toBe(secret);
      expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);

      const updated = await client.callTool({ name: 'web_configure', arguments: { maxResults: 2 } });
      expect(updated.structuredContent).toMatchObject({ provider: 'tavily', hasApiKey: true, maxResults: 2 });
      expect(JSON.stringify(updated)).not.toContain(secret);
      expect(JSON.parse(await readFile(store.filePath, 'utf8')).apiKey).toBe(secret);

      const rejected = await client.callTool({
        name: 'web_configure',
        arguments: { searxngUrl: 'file:///etc/passwd' },
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.structuredContent)).toMatch(/VALIDATION_ERROR/);
      expect(JSON.stringify(rejected)).not.toContain(secret);
    });
  });
});

describe('pi bridge web tools', () => {
  function bridgeTools(): RegisteredTool[] {
    const tools: RegisteredTool[] = [];
    const pi: ExtensionAPI = {
      on() {
        return () => undefined;
      },
      registerTool(tool) {
        tools.push(tool);
      },
    };
    agentPiBridge(pi);
    return tools;
  }

  function ctx(): ExtensionContext {
    return {
      ui: {
        select: async () => undefined,
        confirm: async () => false,
        input: async () => undefined,
        notify: () => undefined,
      },
    };
  }

  it('registers web_search and web_fetch when web is enabled', async () => {
    rememberEnv();
    const dir = await tempDir();
    process.env.AGENT_PI_SESSION_ENABLE_WEB = 'true';
    process.env.AGENT_PI_WEB_CONFIG_PATH = path.join(dir, 'missing-web-config.json');
    const names = bridgeTools().map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['ask_user', 'request_advice', 'web_search', 'web_fetch']));
  });

  it('omits web tools when the session flag or config disables them', async () => {
    rememberEnv();
    const dir = await tempDir();
    const configPath = path.join(dir, 'web-config.json');
    await writeFile(configPath, `${JSON.stringify({ enabled: true })}\n`);
    process.env.AGENT_PI_WEB_CONFIG_PATH = configPath;
    process.env.AGENT_PI_SESSION_ENABLE_WEB = 'false';
    expect(bridgeTools().map((tool) => tool.name)).toEqual(['ask_user', 'request_advice']);

    process.env.AGENT_PI_SESSION_ENABLE_WEB = 'true';
    await writeFile(configPath, `${JSON.stringify({ enabled: false })}\n`);
    expect(bridgeTools().map((tool) => tool.name)).toEqual(['ask_user', 'request_advice']);
  });

  it('returns search markdown and SSRF errors as tool text', async () => {
    rememberEnv();
    const dir = await tempDir();
    process.env.AGENT_PI_SESSION_ENABLE_WEB = 'true';
    process.env.AGENT_PI_WEB_CONFIG_PATH = path.join(dir, 'missing-web-config.json');
    const tools = bridgeTools();
    const search = tools.find((tool) => tool.name === 'web_search');
    const fetchTool = tools.find((tool) => tool.name === 'web_fetch');
    expect(search).toBeDefined();
    expect(fetchTool).toBeDefined();
    if (search === undefined || fetchTool === undefined) return;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => htmlResponse(DDG_HTML)),
    );
    const found = await search.execute('search-1', { query: 'agent-pi docs', maxResults: 1 }, undefined, undefined, ctx());
    expect(found.content[0]?.text).toContain('1. [Example Docs](https://example.com/docs)');
    expect(found.content[0]?.text).toContain('Hello & welcome to the docs.');
    expect(found.details.error).toBeUndefined();

    const empty = await search.execute('search-2', { query: '   ' }, undefined, undefined, ctx());
    expect(empty.content[0]?.text).toMatch(/query is empty/i);
    expect(empty.details).toMatchObject({ error: expect.stringMatching(/query is empty/i) });

    vi.stubGlobal('fetch', () => {
      throw new Error('network should not be called');
    });
    const blocked = await fetchTool.execute('fetch-1', { url: 'http://127.0.0.1:8080/' }, undefined, undefined, ctx());
    expect(blocked.content[0]?.text).toMatch(/Blocked URL/);
    expect(blocked.details).toMatchObject({ error: expect.stringMatching(/Blocked URL/) });

    await writeFile(process.env.AGENT_PI_WEB_CONFIG_PATH, '{');
    const broken = await search.execute('search-3', { query: 'docs' }, undefined, undefined, ctx());
    expect(broken.content[0]?.text).toMatch(/valid JSON|Invalid web config/);
  });

  it('returns cleaned Markdown and the page title from web_fetch', async () => {
    rememberEnv();
    const dir = await tempDir();
    process.env.AGENT_PI_SESSION_ENABLE_WEB = 'true';
    process.env.AGENT_PI_WEB_CONFIG_PATH = path.join(dir, 'missing-web-config.json');
    const fetchTool = bridgeTools().find((tool) => tool.name === 'web_fetch');
    expect(fetchTool).toBeDefined();
    if (fetchTool === undefined) return;

    expect(fetchTool.description).toMatch(/cleaned Markdown/);
    expect(fetchTool.promptSnippet).toMatch(/cleaned Markdown/);
    const schema = fetchTool.parameters as { properties?: { maxChars?: { description?: string } } };
    expect(schema.properties?.maxChars?.description).toMatch(/cleaned Markdown/);

    vi.stubGlobal('fetch', vi.fn(async () => htmlResponse(ARTICLE_HTML)));
    const result = await fetchTool.execute('fetch-md', { url: 'https://1.1.1.1/docs/widgets' }, undefined, undefined, ctx());
    expect(result.details).toMatchObject({
      url: 'https://1.1.1.1/docs/widgets',
      status: 200,
      contentType: 'text/html',
      truncated: false,
      title: 'Widget Guide',
    });
    expect(result.content[0]?.text).toContain('Title: Widget Guide');
    expect(result.content[0]?.text).toContain('```ts');
    expect(result.content[0]?.text).toContain('[install docs](https://1.1.1.1/docs/install)');
    expect(result.content[0]?.text).not.toMatch(/SECRET_/);
    expect(result.content[0]?.text).not.toContain('data:image');
    expect(result.content[0]?.text).not.toContain('photo.png');
  });
});

async function withClient(server: McpServer, run: (client: Client) => Promise<void>): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agent-pi-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}
