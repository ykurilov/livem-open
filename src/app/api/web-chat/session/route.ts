import { openWebChat, webChatOpenedAnswer, webChatRequestRefusal, webPushPublicKey } from "@/modules/web-chat";
import { clientAddress, jsonResponse, readVisitorToken, rememberVisitorToken, webChatDependencies } from "@/modules/web-chat/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Открытие чата по ссылке: посетитель из cookie (или по одноразовому коду `resume` — веб-приложение с экрана «Домой»
 * начинает без cookie), новый — с новым токеном в cookie. Разговор этого лидмагнита начинается, если сейчас не идёт.
 * Только со своей страницы: чужой сайт подсадил бы человека к своему посетителю по коду входа.
 */
export async function POST(request: Request) {
  const refusal = webChatRequestRefusal(request.headers, { json: true });
  if (refusal) return jsonResponse({ error: refusal.error }, refusal.status);
  const body = (await request.json().catch(() => null)) as
    | { code?: unknown; resume?: unknown; timeZone?: unknown; fromNotification?: unknown; fromHomeScreen?: unknown; entryParams?: unknown }
    | null;
  const code = typeof body?.code === "string" ? body.code : "";
  const resume = typeof body?.resume === "string" ? body.resume : null;
  const timeZone = typeof body?.timeZone === "string" ? body.timeZone.slice(0, 100) : null;
  const cookieToken = await readVisitorToken();
  const opened = await openWebChat(await webChatDependencies(), {
    token: cookieToken,
    resume,
    code,
    address: clientAddress(request.headers),
    timeZone,
    fromNotification: body?.fromNotification === true,
    fromHomeScreen: body?.fromHomeScreen === true,
    // Параметры рекламы из адреса страницы: чужие данные, проверяет `openWebChat`
    entryParams: body?.entryParams,
  });
  if ((opened.kind === "opened" || opened.kind === "retry" || opened.kind === "closed") && opened.issued) await rememberVisitorToken(opened.token);
  const answer = webChatOpenedAnswer(opened);
  return jsonResponse(opened.kind === "opened" ? { ...answer.body, pushKey: webPushPublicKey() } : answer.body, answer.status);
}
