/**
 * Запасной прокси. С московского сервера Telegram, OpenRouter и Together доступны только через наш прокси-посредник
 * (`*_BASE_URL`). Связь с ним бывает рвётся — тогда запрос идёт через запасной (`*_FALLBACK_BASE_URL`), а маршрут
 * запоминает это на время и не ходит в мёртвый основной. Запасного адреса нет — всё как раньше, без обёртки.
 *
 * Переключают только сбои самого пути: соединение не установлено или оборвано, срок вышел, прокси ответил 502/503/504.
 * Ответ получателя (4xx, 429, 500, ошибка API) — как есть: у запасного он будет тем же.
 *
 * Повтор того же запроса через запасной — только когда он не мог дойти до получателя (соединения не было) или
 * его повтор безвреден (`isReplaySafe`). Сообщение человеку при обрыве посреди запроса не повторяется: оно могло уйти.
 */

type Environment = Record<string, string | undefined>;
type Fetch = typeof globalThis.fetch;

export interface ProxyRouteOptions {
  /** Имя направления для журнала: «Telegram», «OpenRouter»… */
  name: string;
  primary: string;
  fallback: string;
  /** Сколько не трогать основной после его сбоя, мс. По умолчанию 5 минут. */
  cooldownMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface FetchViaOptions {
  /** Можно ли повторить запрос, который мог дойти до получателя. По умолчанию — можно. */
  isReplaySafe?: (url: string, init?: RequestInit) => boolean;
  /**
   * Свой срок каждой попытки, мс. Общий срок вызывающего (`AbortSignal.timeout`) тогда в попытку не переходит, а
   * отмена — переходит. Срок должен быть больше срока соединения Node (10 с): зависание до соединения даёт ошибку
   * соединения (повторять можно), зависание после отправки — срок попытки (сообщение могло уйти).
   */
  attemptTimeoutMs?: number;
}

export interface ProxyRoute {
  readonly name: string;
  readonly primary: string;
  readonly fallback: string;
  /** Адрес, через который сейчас идут запросы. */
  currentBase(): string;
  /** `fetch`, который ходит через живой адрес. Запросы не к основному и не к запасному адресу идут как есть. */
  fetchVia(base?: Fetch, options?: FetchViaOptions): Fetch;
}

export const PROXY_COOLDOWN_MS = 5 * 60_000;

/** Ответы самого прокси, когда он не достучался до получателя или перегружен. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** Коды сбоев, при которых соединения не было — запрос до получателя точно не дошёл. */
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** Сбои пути, после которых запрос мог дойти до получателя: связь оборвалась уже во время запроса. */
const BROKEN_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_CLOSED", "ECONNABORTED"]);

type Failure = { kind: "not_connected" | "broken"; reason: string };

/** Сбой пути по ошибке `fetch`; `null` — не сбой пути (отмена вызывающим, ошибка программы). */
function pathFailure(error: unknown): Failure | null {
  if (error instanceof Error && error.name === "TimeoutError") return { kind: "broken", reason: "срок ожидания вышел" };
  if (!(error instanceof TypeError)) return null;
  for (const cause of causesOf(error)) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code !== "string") continue;
    // Обрыв до установки защищённого соединения: запрос ещё не ушёл
    if (code === "ECONNRESET" && /before secure TLS connection/i.test(cause.message)) return { kind: "not_connected", reason: code };
    if (NOT_CONNECTED_CODES.has(code) || code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS")) return { kind: "not_connected", reason: code };
    if (BROKEN_CODES.has(code)) return { kind: "broken", reason: code };
  }
  return null;
}

function causesOf(error: Error): Error[] {
  const found: Error[] = [];
  let current: unknown = error.cause;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    found.push(current);
    if (current instanceof AggregateError) found.push(...current.errors.filter((item): item is Error => item instanceof Error));
    current = current.cause;
  }
  return found;
}

const hostOf = (base: string) => {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
};

const minutes = (ms: number) => `${Math.round(ms / 60_000)} мин`;

/**
 * Ответ 502/503/504 — от самого прокси, а не от получателя. Получатели (Telegram, OpenRouter, Together) отвечают JSON,
 * в том числе «нет провайдера»; прокси (nginx, Traefik) на свой сбой — страницей или текстом.
 */
function isProxyGatewayResponse(response: Response): boolean {
  if (!GATEWAY_STATUSES.has(response.status)) return false;
  return !/\bjson\b/i.test(response.headers.get("content-type") ?? "");
}

/** Адрес под базой с границей пути: `…/tg` не захватывает `…/tg2`. */
function pathUnder(url: string, base: string): string | null {
  if (!url.startsWith(base)) return null;
  const rest = url.slice(base.length);
  return rest === "" || rest.startsWith("/") || rest.startsWith("?") || rest.startsWith("#") ? rest : null;
}

const isTimeout = (reason: unknown) => reason instanceof Error && reason.name === "TimeoutError";

/**
 * Сигнал попытки: отмена вызывающим переходит в попытку, его общий срок — нет (у попытки свой, `attemptTimeoutMs`),
 * иначе запасному достались бы остатки срока, потраченного на мёртвый основной.
 */
function attemptSignal(caller: AbortSignal | null | undefined, timeoutMs: number): { signal: AbortSignal; dispose(): void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!caller) return { signal: timeout, dispose: () => {} };
  const cancel = new AbortController();
  const onAbort = () => {
    if (!isTimeout(caller.reason)) cancel.abort(caller.reason);
  };
  if (caller.aborted) onAbort();
  else caller.addEventListener("abort", onAbort, { once: true });
  return { signal: AbortSignal.any([timeout, cancel.signal]), dispose: () => caller.removeEventListener("abort", onAbort) };
}

export function createProxyRoute(options: ProxyRouteOptions): ProxyRoute {
  const primary = options.primary.replace(/\/+$/, "");
  const fallback = options.fallback.replace(/\/+$/, "");
  const cooldownMs = options.cooldownMs ?? PROXY_COOLDOWN_MS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));
  /** Основной считается мёртвым: запросы идут через запасной, после остывания — одна проба основного. */
  let down = false;
  let downUntil = 0;
  /** Номер последней отметки сбоя: успех основного считается, только если запрос начат после неё. */
  let failureEpoch = 0;
  let probeInFlight = false;

  function primaryFailed(reason: string) {
    failureEpoch++;
    downUntil = now() + cooldownMs;
    if (!down) {
      down = true;
      log(`[прокси] ${options.name}: основной ${hostOf(primary)} не отвечает (${reason}) — ${minutes(cooldownMs)} через запасной ${hostOf(fallback)}`);
    }
  }

  function primaryAnswered(startedEpoch: number) {
    if (startedEpoch !== failureEpoch || !down) return;
    down = false;
    log(`[прокси] ${options.name}: основной ${hostOf(primary)} снова отвечает — запросы идут через него`);
  }

  /** Порядок адресов для нового запроса и признак пробы основного. */
  function plan(): { order: string[]; probe: boolean } {
    if (!down) return { order: [primary, fallback], probe: false };
    if (downUntil > now() || probeInFlight) return { order: [fallback, primary], probe: false };
    probeInFlight = true;
    return { order: [primary, fallback], probe: true };
  }

  function fetchVia(base?: Fetch, fetchOptions: FetchViaOptions = {}): Fetch {
    // Глобальный fetch берётся в момент запроса: тесты и инструменты подменяют его после сборки
    const send: Fetch = base ?? ((input, init) => globalThis.fetch(input, init));
    return async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const path = pathUnder(url, primary) ?? pathUnder(url, fallback);
      // Тело-поток повторно не отправить; запросы мимо маршрута — как есть
      if (path === null || input instanceof Request || init?.body instanceof ReadableStream) return send(input, init);

      const replaySafe = fetchOptions.isReplaySafe?.(url, init) ?? true;
      const { order, probe } = plan();
      let lastError: unknown;
      try {
        for (const [index, address] of order.entries()) {
          const isLast = index === order.length - 1;
          const isPrimary = address === primary;
          const startedEpoch = failureEpoch;
          const attempt = fetchOptions.attemptTimeoutMs ? attemptSignal(init?.signal, fetchOptions.attemptTimeoutMs) : undefined;
          // Отмена вызывающим — ничего не повторять. Его общий срок вышел без своего срока попытки — повторять не на что
          const callerCancelled = () => Boolean(init?.signal?.aborted && !isTimeout(init.signal.reason));
          const callerOutOfTime = () => Boolean(!attempt && init?.signal?.aborted);
          try {
            const response = await send(address + path, attempt ? { ...init, signal: attempt.signal } : init);
            if (!isProxyGatewayResponse(response)) {
              if (isPrimary) primaryAnswered(startedEpoch);
              return response;
            }
            if (isPrimary) primaryFailed(`ответ ${response.status}`);
            // Прокси мог успеть передать запрос получателю — неповторяемое не повторяем
            if (isLast || !replaySafe || callerCancelled() || callerOutOfTime()) return response;
            await response.body?.cancel().catch(() => undefined);
          } catch (error) {
            if (callerCancelled()) throw error;
            const failure = pathFailure(error);
            if (!failure) throw error;
            if (isPrimary) primaryFailed(failure.reason);
            if (isLast || (failure.kind === "broken" && !replaySafe) || callerOutOfTime()) throw error;
            lastError = error;
          } finally {
            attempt?.dispose();
          }
        }
        throw lastError;
      } finally {
        if (probe) probeInFlight = false;
      }
    };
  }

  return { name: options.name, primary, fallback, currentBase: () => (down ? fallback : primary), fetchVia };
}

/** Имя направления в журнале по переменной адреса. */
const ROUTE_NAMES: Record<string, string> = {
  TELEGRAM_API_BASE_URL: "Telegram",
  OPENROUTER_BASE_URL: "OpenRouter",
  TOGETHER_BASE_URL: "Together",
  DEEPSEEK_BASE_URL: "DeepSeek",
};

/** Переменная запасного адреса: `TELEGRAM_API_BASE_URL` → `TELEGRAM_API_FALLBACK_BASE_URL`. */
export const fallbackVariableOf = (variable: string) => variable.replace(/_BASE_URL$/, "_FALLBACK_BASE_URL");

/** Маршруты процесса: память о мёртвом основном одна на все места, которые ходят по тем же адресам. */
const routes = new Map<string, ProxyRoute>();

/**
 * Маршрут по переменной основного адреса (`TELEGRAM_API_BASE_URL`, `OPENROUTER_BASE_URL`…) и её запасной паре.
 * Нет основного или запасного — `undefined`: запросы идут как раньше.
 */
export function proxyRouteFromEnv(env: Environment, variable: string): ProxyRoute | undefined {
  const primary = env[variable]?.trim();
  const fallback = env[fallbackVariableOf(variable)]?.trim();
  if (!primary || !fallback) return undefined;
  const key = `${variable}\n${primary}\n${fallback}`;
  let route = routes.get(key);
  if (!route) {
    route = createProxyRoute({ name: ROUTE_NAMES[variable] ?? variable, primary, fallback });
    routes.set(key, route);
  }
  return route;
}

/** Для тестов: забыть маршруты процесса. */
export function resetProxyRoutes(): void {
  routes.clear();
}
