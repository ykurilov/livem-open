import { randomUUID } from "node:crypto";
import { IMAGE_MAX_BYTES } from "../images/image-limits";

/** С запасом на поля формы поверх самого фото. */
const SENT_FORM_MAX_BYTES = IMAGE_MAX_BYTES + 64 * 1024;
const PHOTO_TOO_BIG = "Фото больше 10 МБ: пришлите поменьше";
/** JSON с текстом сообщения: текст до 2000 знаков, с запасом. */
const SENT_JSON_MAX_BYTES = 64 * 1024;

export type SentMessage =
  | { ok: true; text: string; clientId: string; code?: string; photo?: Uint8Array }
  | { ok: false; status: number; error: string };

/**
 * Сообщение посетителя из тела запроса: JSON `{text, clientId?, code?}` или форма с теми же полями и фото `photo`.
 * Без `clientId` — новый: повтор такого запроса даст второе сообщение.
 */
export async function readSentMessage(request: Request): Promise<SentMessage> {
  const field = (value: unknown) => (typeof value === "string" ? value : undefined);
  const rest = (clientId: unknown, code: unknown) => ({ clientId: field(clientId) || randomUUID(), ...(field(code) && { code: field(code) }) });
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    const bytes = await readLimited(request, SENT_JSON_MAX_BYTES);
    if (bytes === "too_big") return { ok: false, status: 413, error: "Сообщение слишком длинное" };
    const body = (await new Response(bytes).json().catch(() => null)) as { text?: unknown; clientId?: unknown; code?: unknown } | null;
    const text = field(body?.text);
    return text === undefined ? { ok: false, status: 400, error: "Напишите сообщение" } : { ok: true, text, ...rest(body?.clientId, body?.code) };
  }
  if (Number(request.headers.get("content-length") ?? 0) > SENT_FORM_MAX_BYTES) return { ok: false, status: 413, error: PHOTO_TOO_BIG };
  const bytes = await readLimited(request, SENT_FORM_MAX_BYTES);
  if (bytes === "too_big") return { ok: false, status: 413, error: PHOTO_TOO_BIG };
  const form = await new Response(bytes, { headers: { "content-type": contentType } }).formData().catch(() => null);
  if (!form) return { ok: false, status: 400, error: "Не удалось прочитать сообщение" };
  const file = form.get("photo");
  const photo = file instanceof Blob && file.size > 0 ? new Uint8Array(await file.arrayBuffer()) : undefined;
  if (photo && photo.byteLength > IMAGE_MAX_BYTES) return { ok: false, status: 413, error: PHOTO_TOO_BIG };
  return { ok: true, text: field(form.get("text")) ?? "", photo, ...rest(form.get("clientId"), form.get("code")) };
}

/** Тело запроса не длиннее `max`: заголовку content-length не верим, его может не быть вовсе. */
async function readLimited(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | "too_big"> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }));
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return "too_big";
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
