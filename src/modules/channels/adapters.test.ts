import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProxyRoutes } from "../platform/proxy-failover";
import { createChannelAdapters } from "./adapters";
import { FakeChannel } from "./fake";

function recordingFetch(calls: string[]): typeof fetch {
  return async (input) => {
    calls.push(input.toString());
    return new Response(JSON.stringify({ ok: true, result: { id: 1, first_name: "B", username: "b_bot" } }));
  };
}

describe("адаптеры мессенджеров из окружения", () => {
  it("Telegram ходит по адресу из TELEGRAM_API_BASE_URL", async () => {
    const calls: string[] = [];
    const adapters = createChannelAdapters({ TELEGRAM_API_BASE_URL: "https://proxy.test/tg" }, { fetch: recordingFetch(calls) });
    await adapters.telegram?.verifyToken("1:abc");
    expect(calls).toEqual(["https://proxy.test/tg/bot1:abc/getMe"]);
  });

  it("через прокси Telegram шлёт пропуск X-Proxy-Token из PROXY_TOKEN", async () => {
    const tokens: Array<string | null> = [];
    const adapters = createChannelAdapters(
      { TELEGRAM_API_BASE_URL: "https://proxy.test/tg", PROXY_TOKEN: "pass-1" },
      {
        fetch: async (_input, init) => {
          tokens.push(new Headers(init?.headers).get("x-proxy-token"));
          return new Response(JSON.stringify({ ok: true, result: { id: 1, first_name: "B", username: "b_bot" } }));
        },
      },
    );
    await adapters.telegram?.verifyToken("1:abc");
    expect(tokens).toEqual(["pass-1"]);
  });

  it("напрямую к api.telegram.org пропуск прокси не уходит", async () => {
    const tokens: Array<string | null> = [];
    await createChannelAdapters(
      { PROXY_TOKEN: "pass-1" },
      {
        fetch: async (_input, init) => {
          tokens.push(new Headers(init?.headers).get("x-proxy-token"));
          return new Response(JSON.stringify({ ok: true, result: { id: 1, first_name: "B", username: "b_bot" } }));
        },
      },
    ).telegram?.verifyToken("1:abc");
    expect(tokens).toEqual([null]);
  });

  it("без переменной (или пустой) — api.telegram.org", async () => {
    const calls: string[] = [];
    await createChannelAdapters({ TELEGRAM_API_BASE_URL: "" }, { fetch: recordingFetch(calls) }).telegram?.verifyToken("1:abc");
    expect(calls).toEqual(["https://api.telegram.org/bot1:abc/getMe"]);
  });

  it("ВК и Max подключены: ходят на api.vk.com и platform-api.max.ru", async () => {
    const calls: string[] = [];
    const answer = { response: { groups: [{ id: 1, name: "G", screen_name: "g" }] }, user_id: 2, first_name: "B", username: "b_bot" };
    const adapters = createChannelAdapters({}, {
      fetch: async (input) => {
        calls.push(input.toString());
        return new Response(JSON.stringify(answer));
      },
    });
    expect(adapters.vk?.kind).toBe("vk");
    expect(adapters.max?.kind).toBe("max");
    await adapters.vk?.verifyToken("vk1.a.x");
    await adapters.max?.verifyToken("max-token");
    expect(calls).toEqual(["https://api.vk.com/method/groups.getById", "https://api.vk.com/method/groups.getTokenPermissions", "https://platform-api.max.ru/me"]);
  });

  it("STUB_CHANNEL=fake — подделки вместо Telegram и ВКонтакте, в продакшене — отказ", () => {
    const fake = createChannelAdapters({ STUB_CHANNEL: "fake" });
    expect(fake.telegram).toBeInstanceOf(FakeChannel);
    expect(fake.vk).toBeInstanceOf(FakeChannel);
    expect(fake.vk?.kind).toBe("vk");
    expect(() => createChannelAdapters({ STUB_CHANNEL: "fake", NODE_ENV: "production" })).toThrow(/STUB_CHANNEL/);
  });
});

describe("Telegram с запасным прокси (TELEGRAM_API_FALLBACK_BASE_URL)", () => {
  const env = { TELEGRAM_API_BASE_URL: "https://fr.proxy.test/tg", TELEGRAM_API_FALLBACK_BASE_URL: "https://ams.proxy.test/tg", PROXY_TOKEN: "pass-1" };
  const bot = { id: "bot-1", token: "1:abc", externalId: "1", username: "b_bot", webhookSecret: "s" };
  const sent = () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));

  afterEach(() => {
    resetProxyRoutes();
    vi.restoreAllMocks();
  });

  function net(primary: () => Response | Error) {
    const calls: Array<{ url: string; token: string | null }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = input.toString();
      calls.push({ url, token: new Headers(init?.headers).get("x-proxy-token") });
      const answer = url.startsWith(env.TELEGRAM_API_BASE_URL) ? primary() : sent();
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { calls, fetch };
  }
  const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

  it("основной прокси не отвечает — сообщение уходит через запасной, один раз и с пропуском", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const network = net(refused);
    const result = await createChannelAdapters(env, { fetch: network.fetch }).telegram!.send(bot, "5", { text: "Привет", idempotencyKey: "k" });
    expect(result).toEqual({ ok: true, externalMessageId: "7" });
    expect(network.calls).toEqual([
      { url: "https://fr.proxy.test/tg/bot1:abc/sendMessage", token: "pass-1" },
      { url: "https://ams.proxy.test/tg/bot1:abc/sendMessage", token: "pass-1" },
    ]);
  });

  it("обрыв посреди отправки — сообщение не повторяется (мог дойти), следующее идёт через запасной", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const network = net(reset);
    const telegram = createChannelAdapters(env, { fetch: network.fetch }).telegram!;
    const first = await telegram.send(bot, "5", { text: "Привет", idempotencyKey: "k" });
    expect(first.ok).toBe(false);
    expect(network.calls.map((call) => call.url)).toEqual(["https://fr.proxy.test/tg/bot1:abc/sendMessage"]);
    await telegram.send(bot, "5", { text: "Ещё", idempotencyKey: "k2" });
    expect(network.calls.map((call) => call.url).at(-1)).toBe("https://ams.proxy.test/tg/bot1:abc/sendMessage");
  });

  it("ошибка Telegram (403 — человек заблокировал бота) — без запасного", async () => {
    const network = net(() => new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }), { status: 403 }));
    const result = await createChannelAdapters(env, { fetch: network.fetch }).telegram!.send(bot, "5", { text: "Привет", idempotencyKey: "k" });
    expect(result.ok).toBe(false);
    expect(network.calls).toHaveLength(1);
  });

  it("проверка бота (getMe) при обрыве идёт через запасной: бот не считается сломанным", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const network = net(reset);
    const check = await createChannelAdapters(env, { fetch: network.fetch }).telegram!.checkConnection(bot);
    expect(network.calls.map((call) => call.url)).toEqual(["https://fr.proxy.test/tg/bot1:abc/getMe", "https://ams.proxy.test/tg/bot1:abc/getMe"]);
    expect(check.ok).toBe(true);
  });
});
