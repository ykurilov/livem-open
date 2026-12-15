import type { ProviderFallbackConnection } from "@ykurilov/agent-chat-core";

/**
 * Запасной прокси для запросов приложения мимо SDK (Telegram, Firecrawl). С московского сервера они доступны только
 * через наш прокси-посредник (`*_BASE_URL`). Связь с ним бывает рвётся — тогда запрос идёт запасным путём, а маршрут
 * запоминает это на время и не ходит в мёртвый основной. Запасной путь — обычный прокси с логином (`FALLBACK_PROXY_URL`,
 * запрос идёт на сам сервис) или, если его нет, старый обратный прокси (`*_FALLBACK_BASE_URL`). Нет ни того, ни другого —
 * всё как раньше, без обёртки. Запросы к моделям и судье переключает сам SDK (`fallbackConnectionFromEnv`).
 *
 * Переключают только сбои самого пути: соединение не установлено или оборвано, срок вышел, прокси ответил 502/503/504.
 * Ответ получателя (4xx, 429, 500, ошибка API) — как есть: у запасного он будет тем же.
 *
 * Повтор того же запроса через запасной — только когда он не мог дойти до получателя (соединения не было) или
 * его повтор безвреден (`isReplaySafe`). Сообщение человеку при обрыве посреди запроса не повторяется: оно могло уйти.
 * Ответ на безопасный запрос читается целиком внутри попытки, поэтому обрыв посреди тела тоже ведёт на запасной.
 */

type Environment = Record<string, string | undefined>;
type Fetch = typeof globalThis.fetch;

export interface ProxyRouteOptions {
  /** Имя направления для журнала: «Telegram», «OpenRouter»… */
  name: string;
  primary: string;
  /** Адрес запасного: обратный прокси или, с `fallbackProxy`, сам сервис. */
  fallback: string;
  /**
   * Обычный прокси, через который идут запросы к запасному адресу: `http://логин:пароль@хост:порт` (HTTP CONNECT) или
   * `socks5://…`. Заголовки основного прокси (`X-Proxy-Token`) через него получателю не уходят.
   */
  fallbackProxy?: string;
  /** Транспорт через обычный прокси; по умолчанию — `fetch` пакета undici с агентом прокси. */
  proxyTransport?: (proxy: string) => Fetch;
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
  readonly fallbackProxy?: string;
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
  "UND_ERR_PRX_TLS",
  "UND_ERR_PRX_CONN",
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
    // Обычный прокси не открыл туннель (CONNECT не 200) или сам не соединился: до получателя запрос не дошёл
    if (code === "UND_ERR_ABORTED" && /HTTP Tunneling/i.test(cause.message)) return { kind: "not_connected", reason: "прокси отказал в соединении" };
    // socks5-прокси отказал на уровне протокола (вход, ответ на соединение): до получателя запрос не дошёл
    if (NOT_CONNECTED_CODES.has(code) || code.startsWith("UND_ERR_SOCKS5") || code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS")) return { kind: "not_connected", reason: code };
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

/** Заголовки нашего прокси-посредника: получателю через обычный прокси они не уходят. */
const PRIMARY_PROXY_HEADERS = ["x-proxy-token"];

const UNDICI = "undici";

/**
 * Транспорт через обычный прокси: undici грузится только при первом запросе через запасной. Его `fetch` не узнаёт
 * встроенные в Node `FormData` и `Blob` (шлёт «[object FormData]» как text/plain), поэтому тело заранее собирается
 * встроенным `Request` в байты вместе с его заголовками (multipart с границей, тип Blob).
 */
function undiciProxyTransport(proxy: string): Fetch {
  let loaded: Promise<{ fetch: Fetch; dispatcher: unknown }> | undefined;
  return async (input, init) => {
    loaded ??= (import(/* webpackIgnore: true */ UNDICI) as Promise<typeof import("undici")>).then((undici) => ({
      fetch: undici.fetch as unknown as Fetch,
      dispatcher: /^socks5?:/i.test(proxy) ? new undici.Socks5ProxyAgent(proxy) : new undici.ProxyAgent(proxy),
    }));
    const { fetch, dispatcher } = await loaded;
    return fetch(String(input instanceof Request ? input.url : input), { ...(await portableInit(input, init)), dispatcher } as RequestInit);
  };
}

/** Запрос в виде, который поймёт любой `fetch`: тело — байты, заголовки — пары строк. */
async function portableInit(input: RequestInfo | URL, init: RequestInit | undefined): Promise<RequestInit> {
  const request = new Request(input, init);
  const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
  return { ...init, method: request.method, headers: [...request.headers], body };
}

/** Логин и пароль прокси — секреты: из текста ошибки (и её причин) они вычищаются. */
function proxySecrets(proxy: string): string[] {
  try {
    const url = new URL(proxy);
    return [url.password, decodeURIComponent(url.password), url.username, decodeURIComponent(url.username)].filter((value) => value.length >= 3);
  } catch {
    return [proxy];
  }
}

/** Логин и пароль вычищаются из текста и стека ошибки, всех её причин и вложенных ошибок (`AggregateError`). */
function redacted<T>(error: T, secrets: string[]): T {
  const seen = new Set<unknown>();
  const clean = (text: string) => secrets.reduce((result, secret) => result.replaceAll(secret, "***"), text);
  const visit = (current: unknown, depth: number) => {
    if (!(current instanceof Error) || seen.has(current) || depth > 5) return;
    seen.add(current);
    current.message = clean(current.message);
    if (typeof current.stack === "string") current.stack = clean(current.stack);
    visit(current.cause, depth + 1);
    if (current instanceof AggregateError) for (const inner of current.errors) visit(inner, depth + 1);
  };
  visit(error, 0);
  return error;
}

function withoutPrimaryHeaders(init: RequestInit | undefined): RequestInit {
  const headers = new Headers(init?.headers);
  for (const header of PRIMARY_PROXY_HEADERS) headers.delete(header);
  return { ...init, headers };
}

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

/** Статусы, у ответа с которыми тела быть не может. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** Ответ с уже прочитанным телом: дальше его чтение не оборвётся. */
async function readWhole(response: Response): Promise<Response> {
  const body = await response.arrayBuffer();
  const init = { status: response.status, statusText: response.statusText, headers: response.headers };
  return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, init);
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
  const fallbackProxy = options.fallbackProxy;
  const viaProxy = fallbackProxy ? (options.proxyTransport ?? undiciProxyTransport)(fallbackProxy) : undefined;
  const secrets = fallbackProxy ? proxySecrets(fallbackProxy) : [];
  const fallbackName = fallbackProxy ? `${hostOf(fallback)} через прокси ${hostOf(fallbackProxy)}` : hostOf(fallback);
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
      log(`[прокси] ${options.name}: основной ${hostOf(primary)} не отвечает (${reason}) — ${minutes(cooldownMs)} через запасной ${fallbackName}`);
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
            const attemptInit = attempt ? { ...init, signal: attempt.signal } : init;
            const response =
              !isPrimary && viaProxy
                ? await viaProxy(address + path, withoutPrimaryHeaders(attemptInit)).catch((error: unknown) => Promise.reject(redacted(error, secrets)))
                : await send(address + path, attemptInit);
            if (!isProxyGatewayResponse(response)) {
              // Безопасный запрос читается целиком внутри попытки: обрыв связи посреди тела — тоже сбой пути
              const whole = replaySafe ? await readWhole(response) : response;
              if (isPrimary) primaryAnswered(startedEpoch);
              return whole;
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

  return { name: options.name, primary, fallback, ...(fallbackProxy && { fallbackProxy }), currentBase: () => (down ? fallback : primary), fetchVia };
}

/** Переменная обычного прокси с логином — запасной путь для всех направлений: и SDK, и своих запросов. */
export const FALLBACK_PROXY_VARIABLE = "FALLBACK_PROXY_URL";

/** Направления: имя в журнале и собственный адрес сервиса, куда обычный прокси ведёт запросы напрямую. */
const DIRECTIONS: Record<string, { name: string; directBaseUrl: string }> = {
  TELEGRAM_API_BASE_URL: { name: "Telegram", directBaseUrl: "https://api.telegram.org" },
  FIRECRAWL_BASE_URL: { name: "Firecrawl", directBaseUrl: "https://api.firecrawl.dev" },
};

/** Переменная запасного адреса: `TELEGRAM_API_BASE_URL` → `TELEGRAM_API_FALLBACK_BASE_URL`. */
export const fallbackVariableOf = (variable: string) => variable.replace(/_BASE_URL$/, "_FALLBACK_BASE_URL");

const valueOf = (env: Environment, name: string) => env[name]?.trim() || undefined;

/**
 * Запасной путь в форме SDK (`connectProviders.<провайдер>.fallback`, `judge.openrouter.fallback`). Нужен, только когда
 * задан основной прокси (`variable`). Обычный прокси (`FALLBACK_PROXY_URL`) главнее старого запасного адреса; у
 * старого — тот же пропуск, что у основного. Ничего нет — `undefined`.
 */
export function fallbackConnectionFromEnv(env: Environment, variable: string): ProviderFallbackConnection | undefined {
  if (!valueOf(env, variable)) return undefined;
  const proxy = valueOf(env, FALLBACK_PROXY_VARIABLE);
  if (proxy) return { proxy };
  const baseURL = valueOf(env, fallbackVariableOf(variable));
  if (!baseURL) return undefined;
  const token = valueOf(env, "PROXY_TOKEN");
  return { baseURL, ...(token && { headers: { "X-Proxy-Token": token } }) };
}

/** Маршруты процесса: память о мёртвом основном одна на все места, которые ходят по тем же адресам. */
const routes = new Map<string, ProxyRoute>();

/**
 * Маршрут своих запросов по переменной основного адреса (`TELEGRAM_API_BASE_URL`, `FIRECRAWL_BASE_URL`) и запасному
 * пути: обычный прокси (`FALLBACK_PROXY_URL`) на сам сервис или старый `*_FALLBACK_BASE_URL`. Нет основного или
 * запасного — `undefined`: запросы идут как раньше.
 */
export function proxyRouteFromEnv(env: Environment, variable: string): ProxyRoute | undefined {
  const primary = valueOf(env, variable);
  if (!primary) return undefined;
  const direction = DIRECTIONS[variable];
  const proxy = valueOf(env, FALLBACK_PROXY_VARIABLE);
  const fallbackProxy = proxy && direction ? proxy : undefined;
  const fallback = fallbackProxy ? direction!.directBaseUrl : valueOf(env, fallbackVariableOf(variable));
  if (!fallback) return undefined;
  const key = [variable, primary, fallback, fallbackProxy ?? ""].join("\n");
  let route = routes.get(key);
  if (!route) {
    route = createProxyRoute({ name: direction?.name ?? variable, primary, fallback, ...(fallbackProxy && { fallbackProxy }) });
    routes.set(key, route);
  }
  return route;
}

/** Для тестов: забыть маршруты процесса. */
export function resetProxyRoutes(): void {
  routes.clear();
}
