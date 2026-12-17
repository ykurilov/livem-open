// Без серверного кода: список читает и страница чата в браузере

/**
 * Параметры адреса `/c/<код>`, которые нужны самому приложению (уведомление, код входа веб-приложения): в параметры
 * рекламы прихода они не попадают. Остальные `?ключ=значение` (utm-метки, номера кликов) сохраняются у прихода.
 */
export const WEB_CHAT_SERVICE_PARAMS = ["from", "resume"] as const;

/** Сколько пар адреса страница отправляет на сервер и сколько знаков в каждой строке: сервер всё равно проверит сам. */
export const WEB_CHAT_ENTRY_PAIRS_LIMIT = 100;
export const WEB_CHAT_ENTRY_TEXT_LIMIT = 2000;

/** Пары адреса страницы для сервера: без служебных, с потолком числа и длины. */
export function entryPairsOfSearch(search: string): Array<[string, string]> {
  const skip = new Set<string>(WEB_CHAT_SERVICE_PARAMS);
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of new URLSearchParams(search)) {
    if (pairs.length >= WEB_CHAT_ENTRY_PAIRS_LIMIT) break;
    if (skip.has(key.toLowerCase())) continue;
    pairs.push([key.slice(0, WEB_CHAT_ENTRY_TEXT_LIMIT), value.slice(0, WEB_CHAT_ENTRY_TEXT_LIMIT)]);
  }
  return pairs;
}

/** Адрес без служебных `resume` и `from`, остальные параметры — как были, без перекодирования. */
export function searchWithoutServiceParams(search: string): string {
  const kept = search
    .replace(/^\?/, "")
    .split("&")
    .filter((segment) => {
      const key = segment.split("=", 1)[0]!;
      return segment !== "" && !(WEB_CHAT_SERVICE_PARAMS as readonly string[]).includes(key);
    });
  return kept.length ? `?${kept.join("&")}` : "";
}
