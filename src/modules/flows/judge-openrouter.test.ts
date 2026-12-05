import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyRouteFromEnv, resetProxyRoutes } from "../platform/proxy-failover";
import { leadMagnetJudgeSettings } from "./runtime";

const PRIMARY = "https://fr.proxy.test/openrouter/api/v1";
const FALLBACK = "https://ams.proxy.test/openrouter/api/v1";

afterEach(() => {
  resetProxyRoutes();
  vi.restoreAllMocks();
});

describe("адрес OpenRouter у судьи сценария", () => {
  it("без запасного — как раньше: основной адрес и пропуск прокси", () => {
    const settings = leadMagnetJudgeSettings({ OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: PRIMARY, PROXY_TOKEN: "t" });
    expect(settings.openrouter).toEqual({ apiKey: "k", baseUrl: PRIMARY, headers: { "X-Proxy-Token": "t" } });
  });

  it("с запасным — судья идёт туда же, куда сейчас ходят модели OpenRouter", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = { OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: PRIMARY, OPENROUTER_FALLBACK_BASE_URL: FALLBACK, PROXY_TOKEN: "t" };
    const settings = leadMagnetJudgeSettings(env);
    expect(settings.openrouter.baseUrl).toBe(PRIMARY);
    expect(settings.openrouter.headers).toEqual({ "X-Proxy-Token": "t" });

    const refused = async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    };
    await proxyRouteFromEnv(env, "OPENROUTER_BASE_URL")!
      .fetchVia(refused)(`${PRIMARY}/models`)
      .catch(() => undefined);
    expect(settings.openrouter.baseUrl).toBe(FALLBACK);
  });
});
