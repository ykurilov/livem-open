import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyRoute } from "../platform/proxy-failover";
import { firecrawlFetch } from "./person-link";

const PRIMARY = "https://fr.proxy.test/firecrawl";
const FALLBACK = "https://api.firecrawl.dev";

afterEach(() => vi.restoreAllMocks());

/** Сеть: основной ведёт себя по `primary`, запасной отвечает снимком. Записывает адреса. */
function network(primary: (signal: AbortSignal | null | undefined) => Promise<Response>) {
  const calls: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(PRIMARY)) return primary(init?.signal);
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

/** Как у Firecrawl в SDK: свой срок 60 с через собственный AbortController, отмена без причины. */
function firecrawlCallerSignal(): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 60_000).unref();
  return controller.signal;
}

const route = () => createProxyRoute({ name: "Firecrawl", primary: PRIMARY, fallback: FALLBACK, log: () => {} });
const scrape = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://site.test" }) };

describe("Firecrawl через запасной путь", () => {
  it("основной завис — после срока попытки снимок запрашивается через запасной", async () => {
    const net = network((signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason))));
    const response = await firecrawlFetch(route(), 30)(net.fetch)(`${PRIMARY}/v2/scrape`, { ...scrape, signal: firecrawlCallerSignal() });
    expect(response.status).toBe(200);
    expect(net.calls).toEqual([`${PRIMARY}/v2/scrape`, `${FALLBACK}/v2/scrape`]);
  });

  it("связь с основным оборвалась посреди запроса — чтение страницы повторяется через запасной", async () => {
    const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    const net = network(() => Promise.reject(reset));
    const response = await firecrawlFetch(route())(net.fetch)(`${PRIMARY}/v2/scrape`, { ...scrape, signal: firecrawlCallerSignal() });
    expect(response.status).toBe(200);
    expect(net.calls).toEqual([`${PRIMARY}/v2/scrape`, `${FALLBACK}/v2/scrape`]);
  });

  it("срок попытки короче собственного срока Firecrawl (60 с): запасному остаётся время", async () => {
    const { FIRECRAWL_ATTEMPT_TIMEOUT_MS } = await import("./person-link");
    expect(FIRECRAWL_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    expect(FIRECRAWL_ATTEMPT_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});
