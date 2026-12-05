import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProxyRoutes } from "./proxy-failover";
import {
  AGENT_TIME_ZONE,
  DEFAULT_MODEL_CHOICE,
  PROVIDER_FALLBACK,
  STUB_MODEL_CHOICE,
  createAppCatalog,
  createStubModelCatalog,
} from "./models-catalog";

function recordedFetch() {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ error: { message: "stop" } }), { status: 400, headers: { "content-type": "application/json" } });
  });
  return { calls, fetch: fetchStub as unknown as typeof globalThis.fetch };
}

// Модели SDK в тестах вызываем напрямую, как это делает ядро
type CallableModel = { doGenerate(options: unknown): Promise<{ content: unknown[] }> };

async function callProvider(catalog: ReturnType<typeof createAppCatalog>, providerId: string, fetch: typeof globalThis.fetch) {
  const provider = catalog.providers.find((candidate) => candidate.id === providerId)!;
  const model = catalog.models.find((candidate) => candidate.id === DEFAULT_MODEL_CHOICE.modelId)!;
  const language = provider.createLanguageModel(model.providerModelIds[providerId]!, `${providerId}-key`, { fetch }) as unknown as CallableModel;
  await language
    .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "привет" }] }] })
    .catch(() => undefined);
}

describe("каталог моделей приложения", () => {
  it("по умолчанию — DeepSeek 4.1 Flash у самого DeepSeek; запасные — Together, потом OpenRouter", () => {
    expect(DEFAULT_MODEL_CHOICE).toEqual({ providerId: "deepseek", modelId: "deepseek-4.1-flash" });
    expect(PROVIDER_FALLBACK).toEqual({ byModel: { "deepseek-4.1-flash": ["together", "openrouter"] } });
    const catalog = createAppCatalog({});
    const model = catalog.models.find((candidate) => candidate.id === "deepseek-4.1-flash");
    expect(model?.providerModelIds.deepseek).toBe("deepseek-flash");
    // Снимок страницы модель видит у запасных провайдеров
    expect(model?.toolResultImageProviders).toEqual(expect.arrayContaining(["deepseek", "openrouter"]));
  });

  it("часовой пояс агента — Москва", () => {
    expect(AGENT_TIME_ZONE).toBe("Europe/Moscow");
  });

  it("с TOGETHER_BASE_URL запросы идут на этот адрес с заголовком X-Proxy-Token", async () => {
    const { calls, fetch } = recordedFetch();
    const catalog = createAppCatalog({
      TOGETHER_BASE_URL: "https://proxy.example.test/together/v1",
      PROXY_TOKEN: "secret-proxy-token",
    });
    await callProvider(catalog, "together", fetch);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.startsWith("https://proxy.example.test/together/v1/")).toBe(true);
    expect(calls[0]!.headers.get("x-proxy-token")).toBe("secret-proxy-token");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer together-key");
  });

  it("без TOGETHER_BASE_URL запросы идут напрямую на api.together.xyz без заголовка прокси", async () => {
    const { calls, fetch } = recordedFetch();
    await callProvider(createAppCatalog({ PROXY_TOKEN: "secret-proxy-token" }), "together", fetch);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).host).toBe("api.together.xyz");
    expect(calls[0]!.headers.get("x-proxy-token")).toBeNull();
  });

  it("TOGETHER_BASE_URL без PROXY_TOKEN — ошибка настройки, а не тихий запрос без токена", () => {
    expect(() => createAppCatalog({ TOGETHER_BASE_URL: "https://proxy.example.test/together/v1" })).toThrow(/PROXY_TOKEN/);
  });

  describe("запасной прокси (<ПРОВАЙДЕР>_FALLBACK_BASE_URL)", () => {
    const env = {
      TOGETHER_BASE_URL: "https://fr.proxy.test/together/v1",
      TOGETHER_FALLBACK_BASE_URL: "https://ams.proxy.test/together/v1",
      OPENROUTER_BASE_URL: "https://fr.proxy.test/openrouter/api/v1",
      OPENROUTER_FALLBACK_BASE_URL: "https://ams.proxy.test/openrouter/api/v1",
      PROXY_TOKEN: "secret-proxy-token",
    };
    afterEach(() => {
      resetProxyRoutes();
      vi.restoreAllMocks();
    });

    function network(primary: () => Response | Error) {
      const calls: Array<{ url: string; token: string | null }> = [];
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, token: new Headers(init?.headers).get("x-proxy-token") });
        const answer = url.startsWith("https://fr.") ? primary() : new Response(JSON.stringify({ error: { message: "stop" } }), { status: 400 });
        if (answer instanceof Error) throw answer;
        return answer;
      }) as typeof globalThis.fetch;
      return { calls, fetch };
    }
    const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

    for (const providerId of ["together", "openrouter"]) {
      it(`${providerId}: основной прокси не отвечает — запрос к модели идёт через запасной с тем же пропуском`, async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { calls, fetch } = network(refused);
        await callProvider(createAppCatalog(env), providerId, fetch);
        expect(calls).toHaveLength(2);
        expect(calls[0]!.url.startsWith("https://fr.proxy.test/")).toBe(true);
        expect(calls[1]!.url).toBe(calls[0]!.url.replace("https://fr.", "https://ams."));
        expect(calls[1]!.token).toBe("secret-proxy-token");
      });
    }

    it("ошибка самой модели (400) — без запасного", async () => {
      const { calls, fetch } = network(() => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }));
      await callProvider(createAppCatalog(env), "together", fetch);
      expect(calls).toHaveLength(1);
    });

    it("прямой вызов модели без своего fetch (напоминания, переписка ответа) тоже через запасной", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { calls, fetch } = network(refused);
      vi.stubGlobal("fetch", fetch);
      try {
        const catalog = createAppCatalog(env);
        const provider = catalog.providers.find((candidate) => candidate.id === "together")!;
        const model = catalog.models.find((candidate) => candidate.id === DEFAULT_MODEL_CHOICE.modelId)!;
        const language = provider.createLanguageModel(model.providerModelIds.together!, "together-key") as unknown as CallableModel;
        await language.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "привет" }] }] }).catch(() => undefined);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(calls.map((call) => new URL(call.url).host)).toEqual(["fr.proxy.test", "ams.proxy.test"]);
    });

    it("сверка расхода OpenRouter тоже через запасной", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { calls, fetch } = network(refused);
      const provider = createAppCatalog(env).providers.find((candidate) => candidate.id === "openrouter")!;
      await provider.generationUsage!.lookup({ generationId: "gen-1", apiKey: "k", fetch }).catch(() => undefined);
      expect(calls.map((call) => call.url)).toEqual([
        "https://fr.proxy.test/openrouter/api/v1/generation?id=gen-1",
        "https://ams.proxy.test/openrouter/api/v1/generation?id=gen-1",
      ]);
    });

    it("без запасного адреса — как раньше: одна попытка через основной", async () => {
      const { calls, fetch } = network(refused);
      await callProvider(createAppCatalog({ TOGETHER_BASE_URL: env.TOGETHER_BASE_URL, PROXY_TOKEN: "secret-proxy-token" }), "together", fetch);
      expect(calls.map((call) => new URL(call.url).host)).toEqual(["fr.proxy.test"]);
    });
  });

  it("тестовый провайдер отдаёт подставленную модель", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "готово" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const catalog = createStubModelCatalog(createAppCatalog({}), model);
    const provider = catalog.providers.find((candidate) => candidate.id === STUB_MODEL_CHOICE.providerId)!;
    const language = provider.createLanguageModel("stub-v1", "не-важно") as unknown as CallableModel;
    const result = await language.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "привет" }] }] });
    expect(result.content[0]).toMatchObject({ type: "text", text: "готово" });
  });
});
