import { afterEach, describe, expect, it } from "vitest";
import { resetProxyRoutes } from "../platform/proxy-failover";
import { leadMagnetJudgeSettings } from "./runtime";

const PRIMARY = "https://fr.proxy.test/openrouter/api/v1";
const FALLBACK = "https://ams.proxy.test/openrouter/api/v1";

afterEach(() => {
  resetProxyRoutes();
});

describe("запросы судьи сценария к OpenRouter", () => {
  it("без запасного прокси — основной адрес и пропуск прокси, своего fetch нет", () => {
    const settings = leadMagnetJudgeSettings({ OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: PRIMARY, PROXY_TOKEN: "t" });
    expect(settings.openrouter).toEqual({ apiKey: "k", baseUrl: PRIMARY, headers: { "X-Proxy-Token": "t" } });
  });

  it("с FALLBACK_PROXY_URL — запасной путь судьи встроенный в SDK: обычный прокси, своего fetch нет", () => {
    const env = { OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: PRIMARY, OPENROUTER_FALLBACK_BASE_URL: FALLBACK, PROXY_TOKEN: "t", FALLBACK_PROXY_URL: "socks5://lm:very-secret-password@sg.proxy.test:1080" };
    expect(leadMagnetJudgeSettings(env).openrouter).toEqual({
      apiKey: "k",
      baseUrl: PRIMARY,
      headers: { "X-Proxy-Token": "t" },
      fallback: { proxy: "socks5://lm:very-secret-password@sg.proxy.test:1080" },
    });
  });

  it("без FALLBACK_PROXY_URL работает старый запасной адрес — обратный прокси с тем же пропуском", () => {
    const env = { OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: PRIMARY, OPENROUTER_FALLBACK_BASE_URL: FALLBACK, PROXY_TOKEN: "t" };
    expect(leadMagnetJudgeSettings(env).openrouter).toEqual({
      apiKey: "k",
      baseUrl: PRIMARY,
      headers: { "X-Proxy-Token": "t" },
      fallback: { baseURL: FALLBACK, headers: { "X-Proxy-Token": "t" } },
    });
  });
});
