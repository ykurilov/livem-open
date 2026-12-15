import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyRoute, proxyRouteFromEnv, resetProxyRoutes } from "./proxy-failover";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTelegramAdapter } from "../channels/telegram/adapter";
import { basicAuth, refusedBaseUrl, startConnectProxy, startReceiver } from "./test-network";

const PRIMARY = "https://fr.proxy.test/telegram";
const FALLBACK = "https://ams.proxy.test/telegram";

/** Ошибка `fetch` Node так, как её отдаёт undici: `TypeError("fetch failed")` с причиной и кодом. */
function networkError(code: string, message = code): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
}

type Answer = Response | Error;

/** Подменённая сеть: по началу адреса — ответ или ошибка; записывает каждый запрос. */
function network(answers: Record<string, () => Answer>) {
  const calls: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const host = Object.keys(answers).find((prefix) => url.startsWith(prefix));
    const answer = host ? answers[host]!() : new Response("{}", { status: 200 });
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const ok = () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { "content-type": "application/json" } });

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms) };
}

function route(options: Partial<Parameters<typeof createProxyRoute>[0]> = {}) {
  const logs: string[] = [];
  const time = clock();
  const made = createProxyRoute({ name: "Telegram", primary: PRIMARY, fallback: FALLBACK, now: time.now, log: (line) => logs.push(line), ...options });
  return { route: made, logs, time };
}

afterEach(() => resetProxyRoutes());

describe("маршрут через прокси с запасным адресом", () => {
  it("основной не отвечает (отказ соединения) — тот же запрос уходит через запасной, в журнал одна строка", async () => {
    const { route: proxy, logs } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED"), [FALLBACK]: ok });
    const response = await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/getMe`, `${FALLBACK}/bot1:abc/getMe`]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Telegram");
    expect(logs[0]).toContain("fr.proxy.test");
    expect(logs[0]).toContain("ams.proxy.test");
  });

  it("срок соединения с основным вышел — через запасной", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: () => networkError("UND_ERR_CONNECT_TIMEOUT"), [FALLBACK]: ok });
    expect((await proxy.fetchVia(net.fetch)(`${PRIMARY}/x`)).status).toBe(200);
    expect(net.calls).toHaveLength(2);
  });

  it("основной прокси ответил 502/503/504 — повторяемый запрос уходит через запасной", async () => {
    for (const status of [502, 503, 504]) {
      const { route: proxy } = route();
      const net = network({ [PRIMARY]: () => new Response("<html>Bad Gateway</html>", { status }), [FALLBACK]: ok });
      expect((await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/getMe`)).status).toBe(200);
      expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/getMe`, `${FALLBACK}/bot1:abc/getMe`]);
    }
  });

  it("ошибка самого API (4xx, 500, 429) — ответ как есть, без запасного", async () => {
    for (const status of [400, 401, 403, 404, 409, 429, 500]) {
      const { route: proxy, logs } = route();
      const net = network({ [PRIMARY]: () => new Response(JSON.stringify({ ok: false }), { status }) });
      const response = await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" });
      expect(response.status).toBe(status);
      expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`]);
      expect(logs).toEqual([]);
    }
  });

  it("после перехода следующие запросы идут сразу через запасной, мёртвый основной не трогаем", async () => {
    const { route: proxy, logs } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED"), [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch);
    await send(`${PRIMARY}/a`);
    await send(`${PRIMARY}/b`);
    await send(`${PRIMARY}/c`);
    expect(net.calls).toEqual([`${PRIMARY}/a`, `${FALLBACK}/a`, `${FALLBACK}/b`, `${FALLBACK}/c`]);
    expect(logs).toHaveLength(1);
    expect(proxy.currentBase()).toBe(FALLBACK);
  });

  it("через время снова пробует основной; ожил — возвращается на него и пишет об этом", async () => {
    const { route: proxy, logs, time } = route({ cooldownMs: 60_000 });
    let primaryDown = true;
    const net = network({ [PRIMARY]: () => (primaryDown ? networkError("ECONNREFUSED") : ok()), [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch);
    await send(`${PRIMARY}/a`);
    time.advance(30_000);
    await send(`${PRIMARY}/b`);
    expect(net.calls.at(-1)).toBe(`${FALLBACK}/b`);
    primaryDown = false;
    time.advance(31_000);
    await send(`${PRIMARY}/c`);
    expect(net.calls.at(-1)).toBe(`${PRIMARY}/c`);
    expect(proxy.currentBase()).toBe(PRIMARY);
    expect(logs).toHaveLength(2);
  });

  it("отправку человеку при обрыве посреди запроса не повторяет: ошибка наружу, следующий запрос — через запасной", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNRESET", "read ECONNRESET"), [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch, { isReplaySafe: (url) => !/\/send\w*$/.test(url) });
    await expect(send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" })).rejects.toThrow("fetch failed");
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`]);
    await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" });
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`, `${FALLBACK}/bot1:abc/sendMessage`]);
  });

  it("отправку человеку при 502/504 от прокси не повторяет: ответ наружу, основной помечен", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: () => new Response("Bad Gateway", { status: 504 }), [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch, { isReplaySafe: (url) => !/\/send\w*$/.test(url) });
    expect((await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" })).status).toBe(504);
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`]);
    expect(proxy.currentBase()).toBe(FALLBACK);
  });

  it("отправку человеку повторяет через запасной, если до основного не дошло даже соединение", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED"), [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch, { isReplaySafe: () => false });
    expect((await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" })).status).toBe(200);
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`, `${FALLBACK}/bot1:abc/sendMessage`]);
  });

  it("отмена запроса вызывающим — не повод переключаться", async () => {
    const { route: proxy, logs } = route();
    const controller = new AbortController();
    const net = network({
      [PRIMARY]: () => {
        controller.abort();
        return new DOMException("This operation was aborted", "AbortError");
      },
      [FALLBACK]: ok,
    });
    await expect(proxy.fetchVia(net.fetch)(`${PRIMARY}/x`, { signal: controller.signal })).rejects.toThrow();
    expect(net.calls).toEqual([`${PRIMARY}/x`]);
    expect(logs).toEqual([]);
    expect(proxy.currentBase()).toBe(PRIMARY);
  });

  /** Заголовки со статусом 200 пришли, а тело оборвалось — как обрыв связи undici посреди ответа. */
  const bodyBreaks = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":tr'));
          controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  it("у безопасного запроса оборвалось тело ответа основного — тот же запрос через запасной, ответ целиком", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: bodyBreaks, [FALLBACK]: ok });
    const response = await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" });
    expect(await response.json()).toEqual({ ok: true, result: true });
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/getMe`, `${FALLBACK}/bot1:abc/getMe`]);
    expect(proxy.currentBase()).toBe(FALLBACK);
  });

  it("у отправки человеку тело не читается заранее и не повторяется: ответ наружу как есть", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: bodyBreaks, [FALLBACK]: ok });
    const send = proxy.fetchVia(net.fetch, { isReplaySafe: (url) => !/\/send\w*$/.test(url) });
    const response = await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`]);
  });

  it("оба адреса не отвечают — ошибка наружу", async () => {
    const { route: proxy } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED"), [FALLBACK]: () => networkError("ECONNREFUSED") });
    await expect(proxy.fetchVia(net.fetch)(`${PRIMARY}/x`)).rejects.toThrow("fetch failed");
    expect(net.calls).toEqual([`${PRIMARY}/x`, `${FALLBACK}/x`]);
  });

  it("запрос не к основному адресу идёт как есть", async () => {
    const { route: proxy } = route();
    const net = network({});
    await proxy.fetchVia(net.fetch)("https://api.vk.com/method/x");
    expect(net.calls).toEqual(["https://api.vk.com/method/x"]);
  });

  it("в журнал не попадает адрес запроса с токеном", async () => {
    const { route: proxy, logs } = route();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED", `connect ECONNREFUSED ${PRIMARY}/bot1:secret/getMe`), [FALLBACK]: ok });
    await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:secret/getMe`);
    expect(logs.join("\n")).not.toContain("secret");
  });
});

describe("замечания ревью", () => {
  /** Запрос, который висит, пока его не отменят сигналом. */
  const hanging = (calls: string[], url: string, signal?: AbortSignal | null) =>
    new Promise<Response>((_resolve, reject) => {
      calls.push(url);
      signal?.addEventListener("abort", () => reject(signal.reason));
    });

  it("основной висит дольше срока попытки — повторяемый запрос уходит через запасной со своим сроком", async () => {
    const { route: proxy } = route();
    const calls: string[] = [];
    let fallbackSignalAborted: boolean | undefined;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(PRIMARY)) return hanging(calls, url, init?.signal);
      calls.push(url);
      fallbackSignalAborted = init?.signal?.aborted;
      return ok();
    }) as typeof globalThis.fetch;
    // Вызывающий даёт общий срок, как адаптер Telegram: он не должен убить попытку через запасной
    const response = await proxy.fetchVia(fetch, { attemptTimeoutMs: 30 })(`${PRIMARY}/bot1:abc/getMe`, { signal: AbortSignal.timeout(40) });
    expect(response.status).toBe(200);
    expect(calls).toEqual([`${PRIMARY}/bot1:abc/getMe`, `${FALLBACK}/bot1:abc/getMe`]);
    expect(fallbackSignalAborted).toBe(false);
    expect(proxy.currentBase()).toBe(FALLBACK);
  });

  it("основной не соединился до срока вызывающего — отправка человеку уходит через запасной", async () => {
    const { route: proxy } = route();
    const calls: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith(PRIMARY)) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw networkError("UND_ERR_CONNECT_TIMEOUT");
      }
      if (init?.signal?.aborted) throw init.signal.reason;
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (init?.signal?.aborted) throw init.signal.reason;
      return ok();
    }) as typeof globalThis.fetch;
    const send = proxy.fetchVia(fetch, { attemptTimeoutMs: 200, isReplaySafe: () => false });
    const response = await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}", signal: AbortSignal.timeout(45) });
    expect(response.status).toBe(200);
    expect(calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`, `${FALLBACK}/bot1:abc/sendMessage`]);
  });

  it("основной завис после отправки — сообщение человеку не повторяется, следующее идёт через запасной", async () => {
    const { route: proxy } = route();
    const calls: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(PRIMARY)) return hanging(calls, url, init?.signal);
      calls.push(url);
      return ok();
    }) as typeof globalThis.fetch;
    const send = proxy.fetchVia(fetch, { attemptTimeoutMs: 20, isReplaySafe: () => false });
    await expect(send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" })).rejects.toThrow();
    expect(calls).toEqual([`${PRIMARY}/bot1:abc/sendMessage`]);
    await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" });
    expect(calls.at(-1)).toBe(`${FALLBACK}/bot1:abc/sendMessage`);
  });

  it("отмена вызывающим при сроке попытки — ничего не повторяет и не переключает", async () => {
    const { route: proxy } = route();
    const calls: string[] = [];
    const controller = new AbortController();
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => hanging(calls, String(input), init?.signal)) as typeof globalThis.fetch;
    const pending = proxy.fetchVia(fetch, { attemptTimeoutMs: 1000 })(`${PRIMARY}/x`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow();
    expect(calls).toEqual([`${PRIMARY}/x`]);
    expect(proxy.currentBase()).toBe(PRIMARY);
  });

  it("502/503 самого получателя (JSON, «нет провайдера») — ответ как есть, без переключения", async () => {
    for (const status of [502, 503, 504]) {
      const { route: proxy, logs } = route();
      const net = network({
        [PRIMARY]: () => new Response(JSON.stringify({ error: { message: "No endpoints found" } }), { status, headers: { "content-type": "application/json" } }),
        [FALLBACK]: ok,
      });
      expect((await proxy.fetchVia(net.fetch)(`${PRIMARY}/chat/completions`, { method: "POST", body: "{}" })).status).toBe(status);
      expect(net.calls).toHaveLength(1);
      expect(logs).toEqual([]);
      expect(proxy.currentBase()).toBe(PRIMARY);
    }
  });

  it("запоздавший успех основного, начатый до сбоя, не возвращает на основной", async () => {
    const { route: proxy } = route();
    let releaseSlow!: () => void;
    let slow = true;
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith(PRIMARY) && slow) {
        slow = false;
        await new Promise<void>((resolve) => (releaseSlow = resolve));
        return ok();
      }
      if (url.startsWith(PRIMARY)) throw networkError("ECONNREFUSED");
      return ok();
    }) as typeof globalThis.fetch;
    const send = proxy.fetchVia(fetch);
    const longStream = send(`${PRIMARY}/stream`);
    await send(`${PRIMARY}/b`);
    expect(proxy.currentBase()).toBe(FALLBACK);
    releaseSlow();
    await longStream;
    expect(proxy.currentBase()).toBe(FALLBACK);
  });

  it("после остывания основной пробует один запрос; остальные, пока проба идёт, — через запасной", async () => {
    const { route: proxy, time } = route({ cooldownMs: 1000 });
    const calls: string[] = [];
    let primaryDown = true;
    let releaseProbe!: () => void;
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith(PRIMARY) && primaryDown) throw networkError("ECONNREFUSED");
      if (url.startsWith(PRIMARY)) await new Promise<void>((resolve) => (releaseProbe = resolve));
      return ok();
    }) as typeof globalThis.fetch;
    const send = proxy.fetchVia(fetch);
    await send(`${PRIMARY}/a`);
    primaryDown = false;
    time.advance(1001);
    const probe = send(`${PRIMARY}/probe`);
    await send(`${PRIMARY}/other`);
    expect(calls.slice(-2)).toEqual([`${PRIMARY}/probe`, `${FALLBACK}/other`]);
    releaseProbe();
    await probe;
    expect(proxy.currentBase()).toBe(PRIMARY);
  });

  it("адрес с тем же началом, но другим путём (…/tg2 против …/tg) идёт как есть", async () => {
    const { route: proxy } = route({ primary: "https://h.test/tg", fallback: "https://ams.test/tg" });
    const net = network({ "https://h.test/tg2": () => networkError("ECONNREFUSED") });
    await expect(proxy.fetchVia(net.fetch)("https://h.test/tg2/x")).rejects.toThrow();
    expect(net.calls).toEqual(["https://h.test/tg2/x"]);
  });
});

describe("маршрут из окружения", () => {
  it("без запасного адреса маршрута нет — всё как раньше", () => {
    expect(proxyRouteFromEnv({ TELEGRAM_API_BASE_URL: PRIMARY }, "TELEGRAM_API_BASE_URL")).toBeUndefined();
    expect(proxyRouteFromEnv({ TELEGRAM_API_BASE_URL: PRIMARY, TELEGRAM_API_FALLBACK_BASE_URL: " " }, "TELEGRAM_API_BASE_URL")).toBeUndefined();
  });

  it("с запасным — маршрут; один на процесс для одной пары адресов (память о переключении общая)", () => {
    const env = { TELEGRAM_API_BASE_URL: PRIMARY, TELEGRAM_API_FALLBACK_BASE_URL: FALLBACK };
    const first = proxyRouteFromEnv(env, "TELEGRAM_API_BASE_URL");
    expect(first?.primary).toBe(PRIMARY);
    expect(first?.fallback).toBe(FALLBACK);
    expect(proxyRouteFromEnv({ ...env }, "TELEGRAM_API_BASE_URL")).toBe(first);
  });

  it("запасной без основного ничего не включает", () => {
    expect(proxyRouteFromEnv({ TELEGRAM_API_FALLBACK_BASE_URL: FALLBACK }, "TELEGRAM_API_BASE_URL")).toBeUndefined();
  });
});

describe("запасной через обычный прокси с логином", () => {
  const PROXY = "socks5://lm-user:very-secret-password@sg.proxy.test:1080";
  const TELEGRAM = "https://api.telegram.org";

  /** Транспорт обычного прокси: записывает, что ушло через него, и чем ответить. */
  function proxyTransport(answer: () => Answer = ok) {
    const sent: Array<{ proxy: string; url: string; headers: Headers; body: unknown }> = [];
    const transport = (proxy: string) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ proxy, url: String(input), headers: new Headers(init?.headers), body: init?.body });
        const result = answer();
        if (result instanceof Error) throw result;
        return result;
      }) as typeof globalThis.fetch;
    return { sent, transport };
  }

  function viaProxy(options: Partial<Parameters<typeof createProxyRoute>[0]> = {}) {
    const via = proxyTransport();
    const made = route({ fallback: TELEGRAM, fallbackProxy: PROXY, proxyTransport: via.transport, ...options });
    return { ...made, sent: via.sent };
  }

  it("основной не отвечает — запрос идёт на сам Telegram через прокси, без пропуска нашего прокси", async () => {
    const { route: proxy, sent, logs } = viaProxy();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED") });
    const body = JSON.stringify({ url: "https://app.test/hook" });
    const response = await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/setWebhook`, { method: "POST", headers: { "x-proxy-token": "secret-proxy-token", "content-type": "application/json" }, body });
    expect(response.status).toBe(200);
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/setWebhook`]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.proxy).toBe(PROXY);
    expect(sent[0]!.url).toBe(`${TELEGRAM}/bot1:abc/setWebhook`);
    expect(sent[0]!.headers.get("x-proxy-token")).toBeNull();
    expect(sent[0]!.headers.get("content-type")).toBe("application/json");
    expect(sent[0]!.body).toBe(body);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("sg.proxy.test");
    expect(logs[0]).not.toContain("very-secret-password");
    expect(logs[0]).not.toContain("lm-user");
  });

  it("после переключения следующие запросы сразу через прокси, основной не трогается", async () => {
    const { route: proxy, sent } = viaProxy();
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED") });
    const send = proxy.fetchVia(net.fetch);
    await send(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" });
    await send(`${PRIMARY}/bot1:abc/getWebhookInfo`, { method: "POST" });
    expect(net.calls).toEqual([`${PRIMARY}/bot1:abc/getMe`]);
    expect(sent.map((item) => item.url)).toEqual([`${TELEGRAM}/bot1:abc/getMe`, `${TELEGRAM}/bot1:abc/getWebhookInfo`]);
  });

  it("сообщение человеку оборвалось посреди отправки — через прокси не повторяется", async () => {
    const { route: proxy, sent } = viaProxy();
    const net = network({ [PRIMARY]: () => networkError("ECONNRESET", "socket hang up") });
    const send = proxy.fetchVia(net.fetch, { isReplaySafe: (url) => !url.endsWith("/sendMessage") });
    await expect(send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" })).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("ответ получателя через прокси (ошибка API) отдаётся как есть", async () => {
    const via = proxyTransport(() => new Response(JSON.stringify({ ok: false }), { status: 401, headers: { "content-type": "application/json" } }));
    const { route: proxy } = route({ fallback: TELEGRAM, fallbackProxy: PROXY, proxyTransport: via.transport });
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED") });
    expect((await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" })).status).toBe(401);
  });

  it("обычный прокси отказал в соединении (CONNECT не 200, сбой TLS прокси) — сообщение человеку уходит через основной", async () => {
    for (const refusal of [
      networkError("UND_ERR_ABORTED", "Proxy response (407) !== 200 when HTTP Tunneling"),
      networkError("UND_ERR_PRX_TLS", "Secure Proxy Connection failed"),
      networkError("UND_ERR_PRX_CONN", "Proxy connection failed"),
      // Запасной через socks5:// отказал на уровне протокола: undici даёт коды UND_ERR_SOCKS5*
      networkError("UND_ERR_SOCKS5_AUTH_FAILED", "Authentication failed"),
      networkError("UND_ERR_SOCKS5_REPLY_5", "SOCKS5 connection failed: Connection refused"),
      networkError("UND_ERR_SOCKS5", "SOCKS5 proxy error"),
    ]) {
      let primaryDown = true;
      const via = proxyTransport(() => refusal);
      const { route: proxy } = route({ fallback: TELEGRAM, fallbackProxy: PROXY, proxyTransport: via.transport });
      const net = network({ [PRIMARY]: () => (primaryDown ? networkError("ECONNREFUSED") : ok()) });
      const send = proxy.fetchVia(net.fetch, { isReplaySafe: (url) => !url.endsWith("/sendMessage") });
      await expect(send(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" })).rejects.toThrow();
      // Основной ожил, пока не кончилось остывание: запасной первым, его отказ ведёт на основной
      primaryDown = false;
      const response = await send(`${PRIMARY}/bot1:abc/sendMessage`, { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      expect(net.calls.at(-1)).toBe(`${PRIMARY}/bot1:abc/sendMessage`);
      expect(via.sent.at(-1)!.url).toBe(`${TELEGRAM}/bot1:abc/sendMessage`);
    }
  });

  it("ошибка прокси не выдаёт логин и пароль", async () => {
    const via = proxyTransport(() => {
      const cause = Object.assign(new Error(`ECONNREFUSED ${PROXY}`), { code: "ECONNREFUSED" });
      const error = new TypeError(`connect via ${PROXY} failed`, { cause });
      // Стек уже прочитан (журнал, отладчик) — в нём пароль, вычистить нужно и его
      void cause.stack;
      void error.stack;
      return error;
    });
    const { route: proxy } = route({ fallback: TELEGRAM, fallbackProxy: PROXY, proxyTransport: via.transport });
    const net = network({ [PRIMARY]: () => networkError("ECONNREFUSED") });
    const error = await proxy.fetchVia(net.fetch)(`${PRIMARY}/bot1:abc/getMe`, { method: "POST" }).then(
      () => new Error("ответ вместо ошибки"),
      (thrown: unknown) => thrown as Error,
    );
    expect(error).toBeInstanceOf(TypeError);
    for (const text of [error.message, error.stack, (error.cause as Error).message, (error.cause as Error).stack]) expect(text).not.toContain("very-secret-password");
  });
});

describe("тело запроса через настоящий обычный прокси", () => {
  it("картинка Telegram (sendPhoto, FormData) доходит через прокси как multipart с файлом", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const proxy = await startConnectProxy({ tunnel: true });
    const receiver = await startReceiver();
    try {
      const primary = await refusedBaseUrl("/telegram");
      const made = createProxyRoute({ name: "Telegram", primary, fallback: receiver.baseUrl, fallbackProxy: proxy.url("lm-user", "very-secret-password") });
      const adapter = createTelegramAdapter({ apiBaseUrl: primary, proxyToken: "secret-proxy-token", fetch: made.fetchVia() });
      const dir = await mkdtemp(join(tmpdir(), "lm-photo-"));
      const imagePath = join(dir, "cover.png");
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      await writeFile(imagePath, png);
      const bot = { id: "bot-1", token: "1:abc", externalId: "1", username: "live_magnet_bot", webhookSecret: "hook-secret_1" };
      const result = await adapter.send(bot, "5550001", { text: "Подпись", imagePath, idempotencyKey: "k1" });

      expect(result.ok).toBe(true);
      expect(proxy.connects.map((connect) => connect.target)).toEqual([new URL(receiver.baseUrl).host]);
      const [request] = receiver.requests;
      expect(new URL(request!.url).pathname).toBe("/bot1:abc/sendPhoto");
      expect(request!.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
      expect(request!.headers.get("x-proxy-token")).toBeNull();
      const form = await request!.formData();
      expect(form.get("chat_id")).toBe("5550001");
      expect(form.get("caption")).toBe("Подпись");
      const photo = form.get("photo") as File;
      expect(photo.name).toBe("cover.png");
      expect(photo.type).toBe("image/png");
      expect(Buffer.from(await photo.arrayBuffer())).toEqual(png);
    } finally {
      vi.restoreAllMocks();
      await Promise.all([proxy.close(), receiver.close()]);
    }
  });

  it("JSON и Blob тоже доходят через прокси без искажений", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const proxy = await startConnectProxy({ tunnel: true });
    const receiver = await startReceiver();
    try {
      const primary = await refusedBaseUrl("/svc");
      const send = createProxyRoute({ name: "Svc", primary, fallback: receiver.baseUrl, fallbackProxy: proxy.url("lm-user", "very-secret-password") }).fetchVia();
      await send(`${primary}/json`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) });
      await send(`${primary}/blob`, { method: "POST", body: new Blob(["байты"], { type: "text/plain" }) });
      expect(await receiver.requests[0]!.json()).toEqual({ a: 1 });
      expect(receiver.requests[1]!.headers.get("content-type")).toBe("text/plain");
      expect(await receiver.requests[1]!.text()).toBe("байты");
    } finally {
      vi.restoreAllMocks();
      await Promise.all([proxy.close(), receiver.close()]);
    }
  });
});

describe("маршрут из окружения: обычный прокси (FALLBACK_PROXY_URL)", () => {
  const PROXY = "socks5://lm-user:very-secret-password@sg.proxy.test:1080";

  it("прокси главнее старого запасного адреса и ведёт на сам сервис", () => {
    const env = { TELEGRAM_API_BASE_URL: PRIMARY, TELEGRAM_API_FALLBACK_BASE_URL: FALLBACK, FALLBACK_PROXY_URL: PROXY };
    const made = proxyRouteFromEnv(env, "TELEGRAM_API_BASE_URL");
    expect(made?.fallback).toBe("https://api.telegram.org");
    expect(made?.fallbackProxy).toBe(PROXY);
    expect(proxyRouteFromEnv({ FIRECRAWL_BASE_URL: "https://fr.proxy.test/firecrawl", FALLBACK_PROXY_URL: PROXY }, "FIRECRAWL_BASE_URL")?.fallback).toBe("https://api.firecrawl.dev");
  });

  it("без адреса основного прокси маршрута нет: запросы идут напрямую", () => {
    expect(proxyRouteFromEnv({ FALLBACK_PROXY_URL: PROXY }, "TELEGRAM_API_BASE_URL")).toBeUndefined();
  });

  it("настоящий обычный прокси: основной отказал — Telegram просят через прокси с логином", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const proxy = await startConnectProxy();
    try {
      const env = { TELEGRAM_API_BASE_URL: await refusedBaseUrl("/telegram"), FALLBACK_PROXY_URL: proxy.url("lm-user", "very-secret-password") };
      const send = proxyRouteFromEnv(env, "TELEGRAM_API_BASE_URL")!.fetchVia();
      await send(`${env.TELEGRAM_API_BASE_URL}/bot1:abc/getMe`, { method: "POST" }).catch(() => undefined);
      expect(proxy.connects).toEqual([{ target: "api.telegram.org:443", authorization: basicAuth("lm-user", "very-secret-password") }]);
    } finally {
      vi.restoreAllMocks();
      await proxy.close();
    }
  });
});
