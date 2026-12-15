import type { ChatStorage } from "@ykurilov/agent-chat-core";
import { createPersonLinkTool, PERSON_LINKS_PER_CHAT, type PersonLinkTools } from "@ykurilov/agent-chat-web-tools";
import { createFirecrawlServices } from "@ykurilov/agent-chat-web-tools/firecrawl";
import { optionalEnv } from "../platform/env";
import { proxyRouteFromEnv, type ProxyRoute } from "../platform/proxy-failover";

/**
 * Цена снимка Firecrawl, $: один кредит. Оценка по тарифу с ~5 тыс. кредитов в месяц (~$0,005 за кредит).
 * Пишется в журнал расхода SDK (`web_tools`), по нему же считается дневной лимит.
 */
export const FIRECRAWL_SCREENSHOT_USD = 0.005;

type PersonLinkDeps = Parameters<typeof createPersonLinkTool>[0];

/**
 * Просмотр ссылки человека: только адреса из его реплик, не больше трёх за разговор; снимок видят модели с картинками.
 * Реплики сотрудника (ответ эксперта из «Входящих») SDK словами человека не считает.
 */
export function createConsultantPersonLink(deps: Pick<PersonLinkDeps, "storage" | "screenshots" | "fetch" | "resolveHost">): PersonLinkTools {
  return createPersonLinkTool({
    ...deps,
    maxPerChat: PERSON_LINKS_PER_CHAT,
    pricePerViewUsd: FIRECRAWL_SCREENSHOT_USD,
    logError: (message) => console.error(message),
  });
}

/**
 * Срок одной попытки к Firecrawl до ответа. Свой срок у Firecrawl в SDK — 60 с, и он отменяет запрос без причины
 * (маршрут видит отмену вызывающим и не переключает). Поэтому у попытки свой срок короче: зависший основной сменяется
 * запасным, и тому остаётся время. Обычный снимок страницы приходит за 5–15 с.
 */
export const FIRECRAWL_ATTEMPT_TIMEOUT_MS = 25_000;

/**
 * `fetch` Firecrawl через маршрут с запасным путём. Запросы Firecrawl — только чтение страниц (снимок, текст): повтор
 * через запасной ничего не делает дважды, кроме оплаты снимка, поэтому повторяется и оборванный, и зависший запрос.
 */
export function firecrawlFetch(route: ProxyRoute, attemptTimeoutMs = FIRECRAWL_ATTEMPT_TIMEOUT_MS) {
  return (base?: typeof globalThis.fetch) => route.fetchVia(base, { isReplaySafe: () => true, attemptTimeoutMs });
}

/** Просмотр из окружения: без `FIRECRAWL_API_KEY` смотреть ссылки нечем — `null`. */
export function personLinkFromEnv(
  env: Record<string, string | undefined>,
  storage: Pick<ChatStorage, "listMessages" | "listBranchSelections" | "insertUsageRecord">,
): PersonLinkTools | null {
  const apiKey = optionalEnv("FIRECRAWL_API_KEY", env);
  if (!apiKey) return null;
  const baseUrl = optionalEnv("FIRECRAWL_BASE_URL", env);
  const proxyToken = optionalEnv("PROXY_TOKEN", env);
  const route = proxyRouteFromEnv(env, "FIRECRAWL_BASE_URL");
  const firecrawl = createFirecrawlServices({
    apiKey,
    ...(baseUrl && { baseUrl, ...(proxyToken && { headers: { "X-Proxy-Token": proxyToken } }) }),
    ...(route && { fetch: firecrawlFetch(route)() }),
  });
  return createConsultantPersonLink({ screenshots: firecrawl.screenshots, storage });
}
