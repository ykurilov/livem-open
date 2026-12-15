import { proxyRouteFromEnv } from "./proxy-failover";

// Чтение переменных окружения с понятной ошибкой

export function requireEnv(name: string, env: Record<string, string | undefined> = process.env): string {
  const value = env[name];
  if (!value || value.trim() === "") throw new Error(`Не задана переменная окружения ${name}`);
  return value;
}

export function optionalEnv(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env[name];
  return value && value.trim() !== "" ? value : undefined;
}

/**
 * Отправка человеку (`sendMessage`, `sendPhoto`, `forwardMessage`…) могла дойти до Telegram и при обрыве — её через
 * запасной прокси не повторяем. Остальное (проверки бота, вебхук, файлы) повторять безвредно.
 */
/** Срок одной попытки к Bot API через прокси — как общий срок адаптера Telegram, но у каждой попытки свой. */
export const TELEGRAM_ATTEMPT_TIMEOUT_MS = 15_000;

const telegramReplaySafe = (url: string) => !/\/bot[^/]+\/(send|forward|copy)\w*$/i.test(new URL(url).pathname);

/**
 * Адрес Bot API, пропуск прокси и `fetch`. Пропуск уходит только вместе с прокси-маршрутом, напрямую в Telegram — никогда.
 * С запасным путём (`FALLBACK_PROXY_URL` или `TELEGRAM_API_FALLBACK_BASE_URL`) `fetch` сам уходит туда, когда основной не отвечает.
 */
export function telegramApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  baseFetch?: typeof fetch,
): { apiBaseUrl?: string; proxyToken?: string; fetch?: typeof fetch } {
  const apiBaseUrl = optionalEnv("TELEGRAM_API_BASE_URL", env);
  if (!apiBaseUrl) return baseFetch ? { fetch: baseFetch } : {};
  const route = proxyRouteFromEnv(env, "TELEGRAM_API_BASE_URL");
  const fetch = route ? route.fetchVia(baseFetch, { isReplaySafe: telegramReplaySafe, attemptTimeoutMs: TELEGRAM_ATTEMPT_TIMEOUT_MS }) : baseFetch;
  return { apiBaseUrl, proxyToken: optionalEnv("PROXY_TOKEN", env), ...(fetch && { fetch }) };
}
