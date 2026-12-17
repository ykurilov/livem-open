/**
 * Параметры входа из рекламной ссылки (`utm_source=vk`, номер объявления): что эксперт вписал в ссылку, то сохраняется
 * у прихода человека. Значения — чужие данные из интернета: только проверенные пары, без исполнения, консультанту не идут.
 */

/** Проверенные пары `ключ → значение`. Ключи — маленькими буквами. */
export type EntryParams = Record<string, string>;

export const ENTRY_PARAMS_LIMITS = {
  /** Пар у одного прихода. */
  pairs: 20,
  keyLength: 40,
  valueLength: 200,
  /** Сколько знаков входа читаем: огромная строка не тормозит разбор. */
  inputLength: 2000,
  /** Сколько пар-кандидатов разбираем (плохие отбрасываются, поэтому их больше, чем `pairs`). */
  candidates: 100,
} as const;

const KEY_PATTERN = /^[a-z0-9_.-]+$/;
/** Разделители пар в `ref_source`: `;` — основной, его можно набрать в поле VK Рекламы без кодирования; `&` — как в адресе. */
const PAIR_SEPARATORS = /[;&]/;
const ENCODED = /%[0-9a-f]{2}/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

function decodeLeniently(raw: string): string {
  if (!ENCODED.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    // Где-то сломанная последовательность: раскодируем то, что раскодируется, остальное — как есть
    return raw.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

function cleanKey(key: unknown): string | null {
  if (typeof key !== "string") return null;
  const lower = key.trim().toLowerCase();
  return lower.length >= 1 && lower.length <= ENTRY_PARAMS_LIMITS.keyLength && KEY_PATTERN.test(lower) ? lower : null;
}

function cleanValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.slice(0, ENTRY_PARAMS_LIMITS.inputLength).replace(CONTROL_CHARS, "").trim();
  if (!clean) return null;
  // По знакам, а не по половинкам суррогатных пар: эмодзи на границе не ломается
  const chars = Array.from(clean);
  return chars.length > ENTRY_PARAMS_LIMITS.valueLength ? chars.slice(0, ENTRY_PARAMS_LIMITS.valueLength).join("").trimEnd() : clean;
}

/** Набор из пар-кандидатов: плохие отброшены, первый ключ побеждает, не больше `pairs`. */
function collect(pairs: Iterable<readonly [unknown, unknown]>, skip: ReadonlySet<string> = new Set()): EntryParams {
  const result: EntryParams = {};
  let count = 0;
  let seen = 0;
  for (const [rawKey, rawValue] of pairs) {
    if (++seen > ENTRY_PARAMS_LIMITS.candidates || count >= ENTRY_PARAMS_LIMITS.pairs) break;
    const key = cleanKey(rawKey);
    const value = cleanValue(rawValue);
    if (!key || value === null || skip.has(key) || Object.prototype.hasOwnProperty.call(result, key)) continue;
    // defineProperty: ключ `__proto__` — обычная пара, а не смена прототипа
    Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
    count++;
  }
  return result;
}

/** Пары по разделителям; ключ и значение делит первый «=». `decode` — раскодировать каждую половину после деления. */
function splitPairs(text: string, decode: boolean): Array<[string, string]> {
  return text.split(PAIR_SEPARATORS, ENTRY_PARAMS_LIMITS.candidates).map((segment) => {
    const at = segment.indexOf("=");
    if (at < 0) return ["", ""];
    const [key, value] = [segment.slice(0, at), segment.slice(at + 1)];
    return decode ? [decodeLeniently(key), decodeLeniently(value)] : [key, value];
  });
}

/**
 * `ref_source` ВКонтакте: пары `ключ=значение` через `;` или `&`. Сначала строка делится по сырым разделителям, потом
 * раскодируется каждая половина пары: закодированные `%26`, `%3B`, `%3D` внутри значения пару не рвут.
 * Без сырого `=` строка могла прийти закодированной целиком (`utm_source%3Dvk%26…`) — тогда раскодируется один раз
 * до деления. И так нет ни одного `=` — это не параметры, а код старта: `null`.
 */
export function entryParamsFromRefSource(raw: string): EntryParams | null {
  const text = raw.slice(0, ENTRY_PARAMS_LIMITS.inputLength);
  if (text.includes("=")) return collect(splitPairs(text, true));
  const decoded = decodeLeniently(text);
  return decoded.includes("=") ? collect(splitPairs(decoded, false)) : null;
}

/** Пары из адреса страницы (уже раскодированные браузером). `skip` — служебные параметры приложения. Мусор — пустой набор. */
export function entryParamsFromPairs(pairs: unknown, options: { skip?: readonly string[] } = {}): EntryParams {
  if (!Array.isArray(pairs)) return {};
  const candidates = pairs
    .slice(0, ENTRY_PARAMS_LIMITS.candidates)
    .flatMap((pair): Array<[unknown, unknown]> => (Array.isArray(pair) && pair.length === 2 ? [[pair[0], pair[1]]] : []));
  return collect(candidates, new Set((options.skip ?? []).map((key) => key.toLowerCase())));
}

/** Повторная проверка набора из базы или тела запроса: остаются только подходящие пары. */
export function normalizeEntryParams(value: unknown): EntryParams {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return collect(Object.entries(value));
}

export function hasEntryParams(params: EntryParams | null | undefined): params is EntryParams {
  return Boolean(params && Object.keys(params).length > 0);
}
