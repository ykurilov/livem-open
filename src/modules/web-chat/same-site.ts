/**
 * Запрос к веб-чату, который меняет посетителя или пишет за него, — только со своей страницы. Чужой сайт может
 * отправить форму верхнего уровня: cookie жертвы с ней не уйдёт (Lax), зато ответ поставит свою, а тело `text/plain`
 * собирается в валидный JSON — так подсаживают человека в чужой разговор по коду входа. Браузер говорит, откуда
 * запрос (`Sec-Fetch-Site`); у старого — сверка `Origin` с адресом запроса. Без обоих — не браузер (сервер, скрипт).
 * `json` — тело только JSON: форму с JSON-заголовком браузер не отправит. Отказ — статус и текст; можно — `null`.
 */
export function webChatRequestRefusal(headers: Headers, options: { json: boolean }): { status: number; error: string } | null {
  if (options.json && !(headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
    return { status: 415, error: "Ожидается JSON" };
  const site = headers.get("sec-fetch-site");
  const origin = headers.get("origin");
  const foreign = site ? site !== "same-origin" : origin !== null && originHost(origin) !== (headers.get("x-forwarded-host") ?? headers.get("host"));
  return foreign ? { status: 403, error: "Чат открывается только со своей страницы" } : null;
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}
