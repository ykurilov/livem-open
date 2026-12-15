import { describe, expect, it } from "vitest";
import { createTelegramNotifier } from "./telegram-notifier";

describe("отправитель тревог в Telegram", () => {
  it("шлёт sendMessage по адресу из настроек", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const notifier = createTelegramNotifier({
      token: "9:tok",
      apiBaseUrl: "https://proxy.test/tg/",
      fetch: async (input, init) => {
        calls.push({ url: input.toString(), body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 200 });
      },
    });
    await notifier.send("42", "Тревога");
    expect(calls).toEqual([{ url: "https://proxy.test/tg/bot9:tok/sendMessage", body: { chat_id: "42", text: "Тревога" } }]);
  });

  it("тревога длиннее предела Telegram (4096 знаков) уходит обрезанной с многоточием", async () => {
    const bodies: Array<{ text: string }> = [];
    const notifier = createTelegramNotifier({
      token: "9:tok",
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      },
    });
    await notifier.send("42", `Консультант молчит. ${"<html>ошибка провайдера</html>".repeat(300)}`);
    const sent = bodies[0]!.text;
    expect(sent.length).toBeLessThanOrEqual(4096);
    expect(sent.startsWith("Консультант молчит.")).toBe(true);
    expect(sent.endsWith("…")).toBe(true);
  });

  it("тревога в пределе уходит как есть", async () => {
    const bodies: Array<{ text: string }> = [];
    const notifier = createTelegramNotifier({
      token: "9:tok",
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      },
    });
    const text = "а".repeat(4000);
    await notifier.send("42", text);
    expect(bodies[0]!.text).toBe(text);
  });

  it("с пропуском прокси шлёт X-Proxy-Token", async () => {
    let proxyToken: string | null = null;
    const notifier = createTelegramNotifier({
      token: "9:tok",
      apiBaseUrl: "https://proxy.test/tg",
      proxyToken: "pass-1",
      fetch: async (_input, init) => {
        proxyToken = new Headers(init?.headers).get("x-proxy-token");
        return new Response("{}", { status: 200 });
      },
    });
    await notifier.send("42", "Тревога");
    expect(proxyToken).toBe("pass-1");
  });

  it("зависший Telegram не вешает проверку навсегда: по таймауту — понятная ошибка", async () => {
    const notifier = createTelegramNotifier({
      token: "9:tok",
      requestTimeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    await expect(notifier.send("42", "Тревога")).rejects.toThrow("Telegram не ответил");
  });

  it("запрос уходит с ограничением по времени по умолчанию", async () => {
    let signal: AbortSignal | null | undefined;
    const notifier = createTelegramNotifier({
      token: "9:tok",
      fetch: async (_input, init) => {
        signal = init?.signal;
        return new Response("{}", { status: 200 });
      },
    });
    await notifier.send("42", "Тревога");
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("отказ Telegram — ошибка с его пояснением", async () => {
    const notifier = createTelegramNotifier({
      token: "9:tok",
      fetch: async () => new Response(JSON.stringify({ description: "chat not found" }), { status: 400 }),
    });
    await expect(notifier.send("42", "x")).rejects.toThrow("chat not found");
  });
});
