import { afterEach, describe, expect, it, vi } from "vitest";
import { chatApiTransport, pageTransport, WIDGET_VISITOR_KEY } from "./transport";

/** Хранилище сайта в памяти: общее для всех «вкладок» теста, как у настоящего браузера. */
function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

/** Хранилище, запрещённое настройками браузера: любое обращение бросает. */
const deniedStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("SecurityError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

/** Сервер API: вход выдаёт новый токен, остальные запросы запоминают, с каким токеном пришли. */
function fakeServer() {
  let issued = 0;
  const seen: Array<{ path: string; authorization: string | null }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ path, authorization });
    if (path.endsWith("/session")) return Response.json({ token: authorization?.slice("Bearer ".length) ?? `token-${++issued}`, voiceTicket: null });
    if (path.endsWith("/messages") && init?.method === "POST") return Response.json({ item: null });
    return Response.json({ messages: [], handoff: null });
  });
  return { fetch, seen };
}

const tab = () => chatApiTransport({ origin: "https://lm.test", code: "abc" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const plainAddress = () => ({ resume: null, fromNotification: false, fromHomeScreen: false, entryParams: [] as Array<[string, string]> });

describe("транспорт виджета на чужом сайте", () => {
  it("хранилище сайта запрещено — после входа сообщения уходят тем же посетителем, а не без токена", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    vi.stubGlobal("localStorage", deniedStorage);
    const transport = tab();

    expect(await transport.enter()).toMatchObject({ ok: true });
    await transport.send({ text: "Привет", clientId: "c1" });
    await transport.feed(null);

    expect(server.seen.filter((request) => !request.path.endsWith("/session")).map((request) => request.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
    ]);
  });

  it("две вкладки впервые открыли виджет одновременно — каждая читает и пишет своему посетителю", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    const first = tab();
    const second = tab();

    await Promise.all([first.enter(), second.enter()]);
    server.seen.length = 0;
    await first.feed(null);
    await first.send({ text: "Из первой", clientId: "c1" });
    await second.feed(null);

    expect(server.seen.map((request) => request.authorization)).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
    // После перезагрузки виджет вернётся к посетителю из хранилища
    expect(storage.getItem(WIDGET_VISITOR_KEY)).toBe("token-2");
  });

  it("сохранённый посетитель: вход и запросы — с ним; вход потерян — вкладка не стирает чужой токен", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const storage = memoryStorage();
    storage.setItem(WIDGET_VISITOR_KEY, "token-saved");
    vi.stubGlobal("localStorage", storage);
    const transport = tab();

    await transport.enter();
    expect(server.seen.map((request) => request.authorization)).toEqual(["Bearer token-saved"]);

    // Другая вкладка за это время вошла новым посетителем, а этот токен сервер больше не знает
    storage.setItem(WIDGET_VISITOR_KEY, "token-other");
    server.fetch.mockImplementationOnce(async () => new Response(null, { status: 401 }));
    expect(await transport.feed(null)).toEqual({ kind: "lost" });
    expect(storage.getItem(WIDGET_VISITOR_KEY)).toBe("token-other");
  });
});

describe("транспорт страницы чата", () => {
  it("открыта нажатием на уведомление: признак уходит при входе и при повторе входа после сбоя, хотя адрес уже очищен", async () => {
    const bodies: Array<{ fromNotification?: boolean }> = [];
    let networkDown = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (networkDown) throw new TypeError("Failed to fetch");
        return Response.json({ pushKey: null });
      }),
    );
    // Адрес с `from=notification` читается один раз: дальше страница его чистит
    let address = "?from=notification";
    const transport = pageTransport(
      "abc",
      () => {
        const fromNotification = new URLSearchParams(address).get("from") === "notification";
        address = "";
        return { resume: null, fromNotification, fromHomeScreen: false, entryParams: [] };
      },
      () => {},
    );

    expect(await transport.enter()).toMatchObject({ ok: false });
    networkDown = false;
    expect(await transport.enter()).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.fromNotification)).toEqual([true, true]);
  });

  it("параметры рекламы из адреса уходят при входе и при повторе после сбоя сети, хотя адрес уже очищен", async () => {
    const bodies: Array<{ entryParams?: unknown }> = [];
    let networkDown = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (networkDown) throw new TypeError("Failed to fetch");
        return Response.json({ pushKey: null });
      }),
    );
    let pairs: Array<[string, string]> = [["utm_source", "vk"]];
    const transport = pageTransport(
      "abc",
      () => {
        const entryParams = pairs;
        pairs = [];
        return { resume: null, fromNotification: false, fromHomeScreen: false, entryParams };
      },
      () => {},
    );
    expect(await transport.enter()).toMatchObject({ ok: false });
    networkDown = false;
    expect(await transport.enter()).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.entryParams)).toEqual([[["utm_source", "vk"]], [["utm_source", "vk"]]]);
  });

  it("открыта значком с экрана «Домой»: признак уходит при входе", async () => {
    const bodies: Array<{ fromHomeScreen?: boolean }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ pushKey: null });
      }),
    );
    const transport = pageTransport("abc", () => ({ resume: "code-1", fromNotification: false, fromHomeScreen: true, entryParams: [] }), () => {});
    expect(await transport.enter()).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.fromHomeScreen)).toEqual([true]);
  });

  it("фото на медленной связи уходит дольше обычного срока, а текст без ответа сдаётся в обычный срок", async () => {
    vi.useFakeTimers();
    const UPLOAD_MS = 40_000;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => resolve(Response.json({ item: null })), UPLOAD_MS);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("Прервано", "AbortError"));
            });
          }),
      ),
    );
    const transport = pageTransport("abc", plainAddress, () => {});
    const photo = transport.send({ text: "", clientId: "c1", photo: new Blob(["png"], { type: "image/png" }) });
    const text = transport.send({ text: "Привет", clientId: "c2" });
    await vi.advanceTimersByTimeAsync(UPLOAD_MS);
    expect(await photo).toEqual({ ok: true, item: null });
    expect(await text).toMatchObject({ ok: false, status: null });
  });

  it("лента старой вкладки: сервер называет идущий разговор — опрос отдаёт его, а не сбой", async () => {
    const current = { code: "dance", title: "Курс по танцам" };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Сейчас идёт другой разговор", current, closed: true }, { status: 409 })));
    expect(await pageTransport("abc", plainAddress, () => {}).feed(null)).toEqual({ kind: "elsewhere", closed: true, current });
    expect(await tab().feed(null)).toEqual({ kind: "elsewhere", closed: true, current });
  });
});
