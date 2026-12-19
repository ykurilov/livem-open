import { createHash, randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, max, ne, or, sql, type SQL } from "drizzle-orm";
import { embedUrl, parseVideoUrl } from "@ykurilov/agent-chat-videos";
import type { ChannelAdapters, ChannelEvent } from "../channels/channel";
import { handedOffPerson, handoffStateForVisitor, lastTakenHandoffId, type WebChatHandoffState } from "../messenger-handoff/handoff";

export type { WebChatHandoffState };
import { bots, outboundMessages } from "../channels/schema";
import { continuableOfLeadMagnet, conversationGoesOn } from "../conversations/after-end";
import { programEnded, restartsAfterProgram, returnActionOf, returnGoesToInbox } from "../conversations/program-return";
import { publishedByCode } from "../conversations/router";
import { loadWithoutCodeHistory, whoWritesWithoutCode } from "../conversations/returning";
import { chatOwnerOf, inboundMessages, passages } from "../conversations/schema";
import { acceptChannelEvents } from "../conversations/webhook";
import { passagesAfterStartOver, startConversationsOver } from "../conversations/start-over";
import { findEntryLinkByCode } from "../lead-magnets/links";
import { entryLinks, leadMagnets, leadMagnetVersions } from "../lead-magnets/schema";
import { entryParamsFromPairs, hasEntryParams } from "../entry-params";
import { parseLabeledStartPayload } from "../lead-magnets/start-payload";
import { WEB_CHAT_SERVICE_PARAMS } from "./service-params";
import { people } from "../people/schema";
import type { Clock } from "../platform/clock";
import type { TokenCipher } from "../platform/crypto";
import type { Database, DatabaseExecutor } from "../platform/db";
import type { JobEnqueuer } from "../platform/queue";
import { isUuid } from "../platform/uuid";
import { CLIENT_PHOTO_NAME, saveClientPhoto } from "../images/client-photos";
import { uploadsDir } from "../mailings/images";
import { isValidTimeZone } from "../program/calendar";
import type { ShownVideoLink } from "../videos/shown-video";
import { messagesPerAddress, newVisitorsPerAddress, sessionsPerAddress, takeWebChatLimit } from "./limits";
import type { WebPushSubscription } from "./push";
import { webChatOutboundVisitors, webChatTokens, webChatVisitors } from "./schema";

export const MESSAGE_MAX_LENGTH = 2000;
export const MESSAGES_PER_MINUTE = 20;
/** Сообщений одного посетителя за сутки: дальше ответы модели слишком дороги для одного разговора. */
export const MESSAGES_PER_DAY = 300;
/** Первая загрузка ленты — только последние элементы: длинная переписка не грузится целиком. */
export const FEED_FIRST_LOAD_LIMIT = 200;
/** Отметку «страница открыта» пишем не чаще: опрос идёт раз в несколько секунд. */
export const SEEN_WRITE_GAP_MS = 10_000;
/** Не чаще одного сообщения за столько миллисекунд. */
const MIN_MESSAGE_GAP_MS = 1000;
const CODE_MAX_LENGTH = 200;
const CLIENT_ID_MAX_LENGTH = 100;
const SECRET_MAX_LENGTH = 200;
/** Сколько код входа ещё действует после первого использования: повтор, если ответ первого запуска потерялся. */
export const RESUME_CODE_REUSE_MS = 10 * 60_000;

/**
 * Имя посетителя в «Людях», пока консультант не узнал настоящее: с началом id, чтобы гостей можно было различить.
 * Имени из профиля мессенджера у веб-посетителя нет — консультанту оно не передаётся (`profileNameForTail`).
 */
export const webVisitorName = (visitorId: string) => `Гость веб-чата ${visitorId.slice(0, 4).toUpperCase()}`;

export interface WebChatDependencies {
  db: Database;
  queue: JobEnqueuer;
  clock: Clock;
  cipher: TokenCipher;
  /** Адаптеры мессенджеров: кнопки перехода и ссылки в бот вместо поля ввода. */
  adapters: ChannelAdapters;
  /** Папка загрузок для фото посетителя; по умолчанию — общая папка загрузок приложения. */
  uploadsDir?: string;
}

export type WebChatVisitor = typeof webChatVisitors.$inferSelect;

export type WebChatOpened =
  | { kind: "opened"; token: string; issued: boolean; visitorId: string; title: string }
  /** Начало разговора не поставилось в очередь: страница просит обновить. Новый токен всё равно в cookie — повтор того же посетителя. */
  | { kind: "retry"; token: string; issued: boolean; error: string }
  /** Лидмагнит сняли с публикации, а у человека идёт разговор другого: этот чат закончен, `current` — куда вернуться. */
  | ({ kind: "closed"; token: string; issued: boolean } & WebChatElsewhere)
  | { kind: "not_found" }
  | { kind: "limited"; error: string };

export type WebChatElsewhere = { title: string; current: { code: string; title: string } };

export interface WebChatVideo {
  title: string;
  url: string;
  /** Адрес встроенного плеера; площадку не узнали — `null`, ролик показывается ссылкой. */
  embedUrl: string | null;
  startLabel?: string;
}

export interface WebChatItem {
  id: string;
  from: "person" | "bot";
  text: string;
  at: string;
  imageUrl?: string;
  video?: WebChatVideo;
  /** Сообщение человека ушло эксперту во «Входящие» без автоответа: бот на него не ответит, «печатает» не нужно. */
  noReply?: true;
  /** Готовые ответы человека: у последнего элемента ответа консультанта. Страница показывает их, только пока он последний в ленте. */
  quickReplies?: string[];
}

export type WebChatSendResult =
  /** `item` — сообщение человека для ленты: страница показывает его сразу, не дожидаясь опроса. */
  | { ok: true; item: WebChatItem | null }
  | { ok: false; reason: "empty" | "too_long" | "too_fast" | "too_many" | "retry" | "messenger" | "photo"; error: string }
  /** `current` — разговор, который идёт сейчас: страница предложит перейти в него или вернуться сюда. */
  | { ok: false; reason: "other_chat"; error: string; current: WebChatElsewhere["current"] };

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Служебный бот веб-чата: на нём держатся люди веб-чата и их исходящие. Один на приложение, создаётся сам. */
export async function ensureWebChatBot(db: DatabaseExecutor, cipher: TokenCipher): Promise<typeof bots.$inferSelect> {
  const find = () => db.select().from(bots).where(and(eq(bots.channel, "web"), eq(bots.externalId, "web")));
  const [existing] = await find();
  if (existing) return existing;
  await db
    .insert(bots)
    .values({
      channel: "web",
      title: "Веб-чат",
      externalId: "web",
      username: "web",
      tokenEncrypted: cipher.encrypt(randomBytes(16).toString("base64url")),
      webhookSecret: randomBytes(32).toString("base64url"),
    })
    .onConflictDoNothing();
  const [created] = await find();
  if (!created) throw new Error("Бот веб-чата не создался");
  return created;
}

/** Посетитель по токену из cookie; выдуманный или чужой токен — `null`. */
export async function findWebChatVisitor(db: DatabaseExecutor, token: string | null | undefined): Promise<WebChatVisitor | null> {
  if (!token || token.length > SECRET_MAX_LENGTH) return null;
  const [row] = await db
    .select({ visitor: webChatVisitors })
    .from(webChatTokens)
    .innerJoin(webChatVisitors, eq(webChatVisitors.id, webChatTokens.visitorId))
    .where(eq(webChatTokens.tokenHash, hashToken(token)));
  return row?.visitor ?? null;
}

/** Новый токен посетителя для этого браузера или веб-приложения. */
async function issueToken(db: DatabaseExecutor, visitorId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.insert(webChatTokens).values({ tokenHash: hashToken(token), visitorId });
  return token;
}

/** Новый посетитель веб-чата и его токен: браузер получает его при первом входе, сервер эксперта — для своего посетителя. */
export async function createWebChatVisitor(db: DatabaseExecutor, code: string): Promise<{ visitor: WebChatVisitor; token: string }> {
  const [visitor] = await db.insert(webChatVisitors).values({ lastCode: code }).returning();
  if (!visitor) throw new Error("Посетитель веб-чата не создался");
  return { visitor, token: await issueToken(db, visitor.id) };
}

/**
 * Код входа для веб-приложения с экрана «Домой»: оно начинает без cookie браузера, код в адресе его старта.
 * Пока код не использовали, манифест отдаёт тот же. Использованный код (шифр стёрт) манифест меняет на новый — тогда
 * прежний и гаснет: веб-приложение, получив cookie, сразу перечитывает манифест.
 */
export async function webChatResumeCode(db: DatabaseExecutor, cipher: TokenCipher, visitor: WebChatVisitor): Promise<string> {
  if (visitor.resumeCodeEncrypted) return cipher.decrypt(visitor.resumeCodeEncrypted);
  const code = randomBytes(24).toString("base64url");
  const [saved] = await db
    .update(webChatVisitors)
    .set({ resumeCodeHash: hashToken(code), resumeCodeEncrypted: cipher.encrypt(code), resumeCodeUsedAt: null })
    .where(and(eq(webChatVisitors.id, visitor.id), isNull(webChatVisitors.resumeCodeEncrypted)))
    .returning({ id: webChatVisitors.id });
  if (saved) return code;
  // Код только что выдал соседний запрос — отдаём его
  const [current] = await db.select({ encrypted: webChatVisitors.resumeCodeEncrypted }).from(webChatVisitors).where(eq(webChatVisitors.id, visitor.id));
  return current?.encrypted ? cipher.decrypt(current.encrypted) : code;
}

/**
 * Использовать код входа: посетитель — его владелец. Код помечается использованным, но действует ещё
 * `RESUME_CODE_REUSE_MS` или пока манифест не выдал новый: ответ первого запуска мог потеряться по дороге, и повтор не
 * должен заводить нового посетителя. Код неизвестен или погас — `null`.
 */
async function takeResumeCode(db: DatabaseExecutor, code: string, now: Date): Promise<WebChatVisitor | null> {
  if (code.length > SECRET_MAX_LENGTH) return null;
  const [visitor] = await db
    .update(webChatVisitors)
    .set({ resumeCodeEncrypted: null, resumeCodeUsedAt: sql`coalesce(${webChatVisitors.resumeCodeUsedAt}, ${now.toISOString()}::timestamptz)` })
    .where(
      and(
        eq(webChatVisitors.resumeCodeHash, hashToken(code)),
        or(isNull(webChatVisitors.resumeCodeUsedAt), gt(webChatVisitors.resumeCodeUsedAt, new Date(now.getTime() - RESUME_CODE_REUSE_MS))),
      ),
    )
    .returning();
  return visitor ?? null;
}

/**
 * Открыть чат по ссылке. Посетитель — по токену из cookie, иначе по одноразовому коду входа (`resume`, веб-приложение
 * с экрана «Домой»), иначе новый; в двух последних случаях — новый токен (`issued`).
 * Событие «старт с кодом», как `/start <код>` в Telegram, — когда разговора этого лидмагнита ещё не было или сейчас идёт
 * разговор другого: человек перешёл по другой ссылке. Открыть страницу здесь — ещё и нажать на уведомление или значок
 * на экране «Домой» (`fromNotification`, `fromHomeScreen`), поэтому законченный разговор этого лидмагнита заново не
 * начинается: человек возвращается к переписке.
 * Повтор открытия при том же положении дел второго события не создаёт.
 * Лидмагнит сняли с публикации — свой посетитель, у которого был этот разговор, открывает переписку (без нового начала),
 * остальным чата нет.
 * `address` — адрес посетителя для ограничений; `timeZone` — пояс браузера: им начинается человек, пока консультант не
 * узнал свой.
 */
export async function openWebChat(
  deps: WebChatDependencies,
  input: {
    token: string | null | undefined;
    resume?: string | null;
    code: string;
    address: string;
    timeZone?: string | null;
    /** Страницу открыли нажатием на уведомление: человек читает новое сообщение, а не переходит по ссылке. */
    fromNotification?: boolean;
    /** Страницу открыли значком на экране «Домой»: человек возвращается к переписке, а не переходит по ссылке. */
    fromHomeScreen?: boolean;
    /** Пары `[ключ, значение]` из адреса страницы, как прислал браузер: проверяются здесь, служебные отбрасываются. */
    entryParams?: unknown;
  },
): Promise<WebChatOpened> {
  const now = deps.clock.now();
  if (!(await takeWebChatLimit(deps.db, now, sessionsPerAddress(input.address))))
    return { kind: "limited", error: "Слишком много попыток открыть чат. Подождите минуту и попробуйте снова." };
  const code = input.code.trim();
  if (!code || code.length > CODE_MAX_LENGTH) return { kind: "not_found" };
  const target = await publishedByCode(deps.db, code);

  let visitor = await findWebChatVisitor(deps.db, input.token);
  let issuedToken: string | null = null;
  if (!visitor && input.resume) {
    visitor = await takeResumeCode(deps.db, input.resume, now);
    if (visitor) issuedToken = await issueToken(deps.db, visitor.id);
  }
  if (!target) {
    const title = visitor && (await ownChatTitle(deps.db, visitor, code));
    if (!visitor || !title) return { kind: "not_found" };
    const elsewhere = await webChatElsewhere(deps.db, code, visitor, now);
    if (elsewhere) return { kind: "closed", token: issuedToken ?? input.token ?? "", issued: issuedToken !== null, ...elsewhere };
    return { kind: "opened", token: issuedToken ?? input.token ?? "", issued: issuedToken !== null, visitorId: visitor.id, title };
  }
  if (!visitor) {
    if (!(await takeWebChatLimit(deps.db, now, newVisitorsPerAddress(input.address))))
      return { kind: "limited", error: "Слишком много новых чатов с вашего адреса. Попробуйте через час." };
    ({ visitor, token: issuedToken } = await createWebChatVisitor(deps.db, code));
  }

  const bot = await ensureWebChatBot(deps.db, deps.cipher);
  const person = await findPerson(deps.db, visitor.id);
  const timeZone = input.timeZone?.trim();
  // До начала разговора: дата старта программы и ночь считаются по поясу человека
  // Человек ушёл в мессенджер — его запись уже не веб-чата: вторую запись под поясом браузера не заводим
  const webPerson = !person || person.channel === "web";
  if (timeZone && webPerson && !person?.timeZone && isValidTimeZone(timeZone)) await rememberBrowserTimeZone(deps.db, bot.id, visitor.id, timeZone);
  const history = person ? await passageHistory(deps.db, person, target.leadMagnetId) : null;
  // Человек перешёл в мессенджер, где опубликован и этот лидмагнит: страница зовёт туда, здесь разговор не начинается
  const inMessenger =
    person && !webPerson ? await handoffStateForVisitor(deps.db, deps.adapters, { visitorId: visitor.id, leadMagnetId: target.leadMagnetId, code }) : null;
  const continuing = person ? await continuingChat(deps.db, person, now) : null;
  const otherContinues = continuing !== null && continuing.leadMagnetId !== target.leadMagnetId;
  const token = issuedToken ?? input.token ?? "";
  // Программа этого лидмагнита закончилась, продолжается другой разговор: заново не начнётся, писать сюда нельзя — чат закончен.
  // Значок и уведомление ссылкой не считаются: законченная программа по ним заново не начинается и не закрывает идущий разговор
  const returning = Boolean(input.fromNotification || input.fromHomeScreen) && programFinished(history);
  const elsewhere = otherContinues ? await webChatElsewhere(deps.db, code, visitor, now, { linkRestarts: !returning }) : null;
  if (elsewhere) return { kind: "closed", token, issued: issuedToken !== null, ...elsewhere };
  if (visitor.lastCode !== code) await deps.db.update(webChatVisitors).set({ lastCode: code }).where(eq(webChatVisitors.id, visitor.id));
  // Этот разговор продолжается после конца, а сообщение без кода ушло бы не в него: старт с кодом возвращает в него
  const resumesHere = person && continuing?.leadMagnetId !== target.leadMagnetId ? await resumesAfterEnd(deps.db, person, target, now) : false;
  // Программа этого лидмагнита закончилась, а он велит начинать заново: открыть ссылку — как `/start <код>` в мессенджере.
  // Нажатие на уведомление или значок на экране «Домой» — не ссылка: человек читает ответ эксперта, рассылку, переписку
  const restarts = person && history && !input.fromNotification && !input.fromHomeScreen ? await restartsAfterEnd(deps.db, person, target, history, now) : false;
  // Продолжается другой разговор (идёт или брошен недавно) — сообщение отсюда ушло бы в него: этот начинается, как по ссылке
  if ((!history?.hadThis || otherContinues || resumesHere || restarts) && !inMessenger) {
    // Новое положение дел (другой разговор начался или вернулся после конца, сброс) — новое событие; то же самое — повтор отсекается
    // Записи нет, а переход был — бот мессенджера удалён: старт новой записи не совпадает с самым первым
    const latest = history?.latest?.id ?? (person ? null : await lastTakenHandoffId(deps.db, visitor.id)) ?? "none";
    const since = continuing ? `${latest}:${continuing.passageId}:${continuing.since?.getTime() ?? 0}` : latest;
    const entryParams = entryParamsFromPairs(input.entryParams, { skip: WEB_CHAT_SERVICE_PARAMS });
    const start: ChannelEvent = {
      type: "message",
      dedupeKey: `web-start:${visitor.id}:${target.leadMagnetId}:${since}:${person?.conversationsResetAt?.getTime() ?? 0}`,
      userId: visitor.id,
      userName: webVisitorName(visitor.id),
      text: `/start ${code}`,
      startCode: code,
      ...(hasEntryParams(entryParams) && { entryParams }),
    };
    if ((await acceptChannelEvents(deps, bot.id, [start], { receivedAt: now })) === "retry")
      return { kind: "retry", token, issued: issuedToken !== null, error: "Не получилось начать разговор. Попробуйте снова через минуту." };
  }
  return {
    kind: "opened",
    token,
    issued: issuedToken !== null,
    visitorId: visitor.id,
    title: await leadMagnetTitle(deps.db, target.leadMagnetId),
  };
}

/**
 * «Начать разговор заново» автора на живой веб-странице (вход эксперта проверяет вызывающий): браузер становится новым
 * посетителем — пустая лента, человек без полей и истории, первый «Старт» как у пришедшего впервые. Прежний разговор
 * закрывается как «не завершил» (касания ему больше не уходят) и остаётся отдельным человеком в «Людях» и «Входящих»;
 * прежний токен этого браузера гаснет. Сам разговор начнёт следующее открытие страницы.
 */
export async function startWebChatOverAsNewVisitor(
  deps: WebChatDependencies,
  input: { token: string | null | undefined; code: string },
): Promise<{ kind: "restarted"; token: string } | { kind: "not_found" }> {
  const code = input.code.trim();
  if (!code || code.length > CODE_MAX_LENGTH || !(await publishedByCode(deps.db, code))) return { kind: "not_found" };
  const previous = await findWebChatVisitor(deps.db, input.token);
  if (previous) {
    const person = await findPerson(deps.db, previous.id);
    if (person?.channel === "web") await startConversationsOver(deps.db, person.id, deps.clock.now());
    await deps.db.delete(webChatTokens).where(eq(webChatTokens.tokenHash, hashToken(input.token!)));
  }
  const [visitor] = await deps.db.insert(webChatVisitors).values({ lastCode: code }).returning();
  if (!visitor) throw new Error("Посетитель веб-чата не создался");
  return { kind: "restarted", token: await issueToken(deps.db, visitor.id) };
}

/** Пояс браузера — человеку веб-чата, у которого пояса ещё нет; узнанный консультантом не трогаем. */
async function rememberBrowserTimeZone(db: DatabaseExecutor, botId: string, visitorId: string, timeZone: string): Promise<void> {
  await db
    .insert(people)
    .values({ channel: "web", botId, externalUserId: visitorId, displayName: webVisitorName(visitorId), timeZone })
    .onConflictDoUpdate({ target: [people.botId, people.externalUserId], set: { timeZone: sql`coalesce(${people.timeZone}, excluded.time_zone)` } });
}

type PassageHistory = Awaited<ReturnType<typeof passageHistory>>;

/** Разговоры человека после «Начать заново»: был ли этот лидмагнит, какой начался последним — всего и этого лидмагнита. */
async function passageHistory(db: DatabaseExecutor, person: NonNullable<Awaited<ReturnType<typeof findPerson>>>, leadMagnetId: string) {
  const rows = await db
    .select({ id: passages.id, leadMagnetId: passages.leadMagnetId, status: passages.status })
    .from(passages)
    .where(passagesAfterStartOver(person.conversationsResetAt, eq(passages.personId, person.id)))
    .orderBy(desc(passages.startedAt));
  return {
    hadThis: rows.some((row) => row.leadMagnetId === leadMagnetId),
    latest: rows[0] ?? null,
    latestOfThis: rows.find((row) => row.leadMagnetId === leadMagnetId) ?? null,
  };
}

/** Последний разговор этого лидмагнита закончился, а опубликованный велит продолжать его сейчас («Агент продолжит разговор», N дней ещё не прошло). */
async function resumesAfterEnd(
  db: DatabaseExecutor,
  person: Pick<typeof people.$inferSelect, "id" | "conversationsResetAt">,
  target: { leadMagnetId: string; snapshotId: string },
  now: Date,
): Promise<boolean> {
  if ((await returnActionOf(db, person, target, now)) !== "continue") return false;
  return (await continuableOfLeadMagnet(db, person, target.leadMagnetId)) !== null;
}

/** Последний разговор этого лидмагнита закончился вместе с программой (не брошен переходом на другой). */
function programFinished(history: PassageHistory | null): boolean {
  const status = history?.latestOfThis?.status;
  return status === "completed" || status === "term_ended" || status === "blocked";
}

/** Последний разговор этого лидмагнита закончился вместе с программой, а опубликованный велит начать заново. */
async function restartsAfterEnd(
  db: DatabaseExecutor,
  person: Pick<typeof people.$inferSelect, "id" | "conversationsResetAt">,
  target: { leadMagnetId: string; snapshotId: string },
  history: PassageHistory,
  now: Date,
): Promise<boolean> {
  if (!programFinished(history)) return false;
  return (await restartsAfterProgram(db, person, target, now)) && (await programEnded(db, person, target.leadMagnetId));
}

/**
 * Сообщение посетителя: в общий путь входящих, как из мессенджера. Повтор того же `clientId` второго не создаёт.
 * `photo` — фото посетителя (подпись можно пустую): только если лидмагнит принимает картинки клиента.
 */
export async function sendWebChatMessage(
  deps: WebChatDependencies,
  visitor: WebChatVisitor,
  input: { text: string; clientId: string; address: string; code?: string; photo?: Uint8Array },
): Promise<WebChatSendResult> {
  const text = input.text.trim();
  if (!text && !input.photo) return { ok: false, reason: "empty", error: "Напишите сообщение" };
  if (text.length > MESSAGE_MAX_LENGTH)
    return { ok: false, reason: "too_long", error: `Сообщение длиннее ${MESSAGE_MAX_LENGTH} знаков: сократите его` };
  const clientId = input.clientId.slice(0, CLIENT_ID_MAX_LENGTH);
  const dedupeKey = `web:${visitor.id}:${clientId}`;
  const repeated = await sentPersonItem(deps.db, dedupeKey);
  if (repeated) return { ok: true, item: repeated };
  // Вместо поля ввода кнопки мессенджеров или ссылка в бот, где человек уже есть: здесь разговор не продолжается
  if (await webChatMessengerHandoff(deps.db, deps.adapters, visitor, input.code ?? visitor.lastCode ?? ""))
    return { ok: false, reason: "messenger", error: "Разговор продолжается в мессенджере: нажмите кнопку под сообщениями" };
  const now = deps.clock.now();
  const current = input.code ? await otherChatForSend(deps.db, visitor, input.code, now) : null;
  if (current) return { ok: false, reason: "other_chat", error: `Сейчас у вас идёт разговор «${current.title}»`, current };

  const bot = await ensureWebChatBot(deps.db, deps.cipher);
  const minuteAgo = new Date(now.getTime() - 60_000);
  const [recent] = await deps.db
    .select({
      today: count(),
      lastMinute: sql<number>`count(*) filter (where ${inboundMessages.receivedAt} > ${minuteAgo})`.mapWith(Number),
      last: max(inboundMessages.receivedAt),
    })
    .from(inboundMessages)
    .where(
      and(
        eq(inboundMessages.botId, bot.id),
        eq(inboundMessages.externalUserId, visitor.id),
        eq(inboundMessages.kind, "message"),
        isNull(inboundMessages.startCode),
        gt(inboundMessages.receivedAt, new Date(now.getTime() - 24 * 60 * 60_000)),
      ),
    );
  if ((recent?.today ?? 0) >= MESSAGES_PER_DAY)
    return { ok: false, reason: "too_many", error: "На сегодня сообщений слишком много. Напишите завтра." };
  const tooFast =
    (recent?.last && now.getTime() - recent.last.getTime() < MIN_MESSAGE_GAP_MS) || (recent?.lastMinute ?? 0) >= MESSAGES_PER_MINUTE;
  if (tooFast || !(await takeWebChatLimit(deps.db, now, messagesPerAddress(input.address))))
    return { ok: false, reason: "too_fast", error: "Слишком часто: подождите немного и отправьте снова" };

  let photoRef: string | undefined;
  if (input.photo) {
    if (!(await webChatPhotosAccepted(deps.db, input.code ?? visitor.lastCode ?? "")))
      return { ok: false, reason: "photo", error: "Этот чат не принимает фото: напишите словами" };
    const saved = await saveClientPhoto(input.photo, deps.uploadsDir ?? uploadsDir());
    if (!saved.ok) return { ok: false, reason: "photo", error: saved.error };
    photoRef = saved.fileName;
  }
  const event: ChannelEvent = {
    type: "message",
    dedupeKey,
    userId: visitor.id,
    userName: webVisitorName(visitor.id),
    text,
    ...(photoRef && { attachment: "image" as const, imageRef: photoRef }),
  };
  const accepted = await acceptChannelEvents(deps, bot.id, [event], { receivedAt: now });
  const item = accepted === "retry" ? null : await sentPersonItem(deps.db, dedupeKey);
  // Фото пишется до приёма: не принято или принят параллельный повтор со своим фото — файл никому не нужен
  if (photoRef && !(await usesPhoto(deps.db, dedupeKey, photoRef))) await unlink(join(deps.uploadsDir ?? uploadsDir(), photoRef)).catch(() => undefined);
  if (accepted === "retry") return { ok: false, reason: "retry", error: "Не получилось отправить: попробуйте ещё раз" };
  return { ok: true, item };
}

async function usesPhoto(db: DatabaseExecutor, dedupeKey: string, photoRef: string): Promise<boolean> {
  const [row] = await db.select({ imageRef: inboundMessages.imageRef }).from(inboundMessages).where(eq(inboundMessages.dedupeKey, dedupeKey));
  return row?.imageRef === photoRef;
}

/**
 * Сообщение написано во вкладке лидмагнита `code`, а продолжится им разговор другого: человек открыл другую ссылку
 * в соседней вкладке, или тот разговор брошен недавно. Такое сообщение ушло бы не тому консультанту.
 */
async function otherContinuingChat(
  db: DatabaseExecutor,
  visitor: WebChatVisitor,
  code: string,
  now: Date,
): Promise<WebChatElsewhere["current"] | null> {
  const leadMagnetId = await webChatLeadMagnetId(db, code);
  const person = leadMagnetId && (await findPerson(db, visitor.id));
  const continuing = person ? await continuingChat(db, person, now) : null;
  return continuing && continuing.leadMagnetId !== leadMagnetId ? continuing.current : null;
}

/**
 * Куда уйдёт сообщение вкладки `code`, если оно не её: идущий разговор другого лидмагнита или старт другого лидмагнита,
 * который очередь ещё не разобрала (идущим ещё считается прежний, а сообщение без кода после разбора ушло бы в новый).
 * Старт самой этой вкладки ещё не разобран — `null`: сообщение встанет в очередь после него и пойдёт в её лидмагнит.
 */
async function otherChatForSend(db: DatabaseExecutor, visitor: WebChatVisitor, code: string, now: Date): Promise<WebChatElsewhere["current"] | null> {
  const leadMagnetId = await webChatLeadMagnetId(db, code);
  const starts = await db
    .select({ startCode: inboundMessages.startCode })
    .from(inboundMessages)
    .where(
      and(
        inArray(inboundMessages.botId, webBotIds(db)),
        eq(inboundMessages.externalUserId, visitor.id),
        isNotNull(inboundMessages.startCode),
        isNull(inboundMessages.processedAt),
      ),
    );
  const startingIds: string[] = [];
  for (const { startCode } of starts) {
    const startingId = startCode ? await webChatLeadMagnetId(db, startCode) : null;
    if (startingId) startingIds.push(startingId);
  }
  if (leadMagnetId && startingIds.includes(leadMagnetId)) return null;
  const continuing = await otherContinuingChat(db, visitor, code, now);
  if (continuing) return continuing;
  for (const startingId of startingIds) {
    const [link] = await db.select({ code: entryLinks.code }).from(entryLinks).where(and(eq(entryLinks.leadMagnetId, startingId), isNull(entryLinks.label)));
    if (link) return { code: link.code, title: await leadMagnetTitle(db, startingId) };
  }
  return null;
}

/** `since` — с какого момента он продолжается: последнее сообщение человека или возврат в него после конца. */
type ContinuingChat = { passageId: string; leadMagnetId: string; since: Date | null; current: WebChatElsewhere["current"] };

/**
 * Разговор, который продолжит сообщение без кода: идущий, а нет его — брошенный недавно (разбор входящих откроет его
 * заново, `whoWritesWithoutCode`) или законченный с «Агент продолжит разговор». Лидмагнит и адрес его чата; иначе `null`.
 */
async function continuingChat(
  db: DatabaseExecutor,
  person: Pick<typeof people.$inferSelect, "id" | "conversationsResetAt">,
  now: Date,
): Promise<ContinuingChat | null> {
  const active = await passageChat(db, and(eq(passages.personId, person.id), eq(passages.status, "active"))!);
  if (active) return active;
  const writer = whoWritesWithoutCode({ ...(await loadWithoutCodeHistory(db, person.id, person.conversationsResetAt)), now });
  return writer.kind === "reopen" || writer.kind === "continue" ? passageChat(db, eq(passages.id, writer.passageId)) : null;
}

async function passageChat(db: DatabaseExecutor, where: SQL): Promise<ContinuingChat | null> {
  const [row] = await db
    .select({
      passageId: passages.id,
      leadMagnetId: passages.leadMagnetId,
      since: sql<Date | null>`greatest(${passages.lastPersonMessageAt}, ${passages.returnedAfterEndAt})`.mapWith(passages.lastPersonMessageAt),
      settings: leadMagnetVersions.settings,
      code: entryLinks.code,
    })
    .from(passages)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, passages.snapshotId))
    .innerJoin(entryLinks, and(eq(entryLinks.leadMagnetId, passages.leadMagnetId), isNull(entryLinks.label)))
    .where(where);
  return row
    ? { passageId: row.passageId, leadMagnetId: row.leadMagnetId, since: row.since, current: { code: row.code, title: row.settings.name.trim() || "Чат" } }
    : null;
}

/** Принятое сообщение человека по ключу повтора; куда его отправит разбор, станет известно позже — это покажет опрос. */
async function sentPersonItem(db: DatabaseExecutor, dedupeKey: string): Promise<WebChatItem | null> {
  const [row] = await db
    .select({ id: inboundMessages.id, text: inboundMessages.text, at: inboundMessages.receivedAt, attachmentKind: inboundMessages.attachmentKind, imageRef: inboundMessages.imageRef })
    .from(inboundMessages)
    .where(eq(inboundMessages.dedupeKey, dedupeKey));
  return row ? { id: row.id, from: "person", text: row.text ?? "", at: row.at.toISOString(), ...personPhoto(row) } : null;
}

/** Фото, которое посетитель прислал сам: в ленте — ссылкой на картинку этого входящего. */
function personPhoto(row: { id: string; attachmentKind: string | null; imageRef: string | null }): { imageUrl?: string } {
  return row.attachmentKind === "image" && row.imageRef && CLIENT_PHOTO_NAME.test(row.imageRef) ? { imageUrl: `/api/web-chat/images/${row.id}` } : {};
}

/**
 * Лента чата: сообщения посетителя и всё, что ему ушло (ответы, напоминания, рассылки, ответы эксперта), по времени.
 * Без `since` — последние `FEED_FIRST_LOAD_LIMIT` элементов, с `since` — всё новее. Страница при этом считается открытой.
 */
export async function readWebChat(
  db: DatabaseExecutor,
  clock: Clock,
  visitor: WebChatVisitor,
  options: { since?: Date } = {},
): Promise<WebChatItem[]> {
  const now = clock.now();
  if (!visitor.lastSeenAt || now.getTime() - visitor.lastSeenAt.getTime() >= SEEN_WRITE_GAP_MS)
    await db.update(webChatVisitors).set({ lastSeenAt: now }).where(eq(webChatVisitors.id, visitor.id));
  const person = await findPerson(db, visitor.id);
  if (!person) return [];
  const since = options.since;
  const limit = since ? undefined : FEED_FIRST_LOAD_LIMIT;

  const inboundQuery = db
    .select({
      id: inboundMessages.id,
      text: inboundMessages.text,
      at: inboundMessages.receivedAt,
      route: inboundMessages.route,
      autoreply: inboundMessages.autoreply,
      menu: inboundMessages.menu,
      attachmentKind: inboundMessages.attachmentKind,
      imageRef: inboundMessages.imageRef,
    })
    .from(inboundMessages)
    .where(
      and(
        inArray(inboundMessages.botId, webBotIds(db)),
        eq(inboundMessages.externalUserId, visitor.id),
        eq(inboundMessages.kind, "message"),
        isNull(inboundMessages.startCode),
        since ? gte(inboundMessages.receivedAt, since) : undefined,
      ),
    )
    .orderBy(desc(inboundMessages.receivedAt));
  const outboundQuery = db
    .select()
    .from(outboundMessages)
    // Только веб-чата: после перехода в мессенджер ответы идут туда, а здесь остаётся прежняя переписка
    .where(
      and(
        visitorOutbound(db, visitor.id, person.id),
        eq(outboundMessages.status, "sent"),
        since ? gte(outboundMessages.sentAt, since) : undefined,
      ),
    )
    .orderBy(desc(outboundMessages.sentAt), desc(outboundMessages.createdAt));
  // Выборка с конца, чтобы взять последние; дальше — снова по времени: сортировка ниже устойчива при равном времени
  const [inbound, outbound] = (limit ? [await inboundQuery.limit(limit), await outboundQuery.limit(limit)] : [await inboundQuery, await outboundQuery]).map(
    (rows) => rows.reverse(),
  ) as [Awaited<typeof inboundQuery>, Awaited<typeof outboundQuery>];

  const entries: Array<{ at: Date; order: number; items: WebChatItem[] }> = [
    // При равном времени ответ бота раньше: человек отвечает на то, что уже видел
    ...outbound.map((row) => ({ at: row.sentAt ?? row.createdAt, order: 0, items: botItems(row) })),
    ...inbound.map((row) => ({
      at: row.at,
      order: 1,
      items: [
        {
          id: row.id,
          from: "person" as const,
          text: row.text ?? "",
          at: row.at.toISOString(),
          ...personPhoto(row),
          ...((row.route === "inbox" || row.route === "ignored") && !row.autoreply && !row.menu && { noReply: true as const }),
        },
      ],
    })),
  ];
  const items = entries.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order).flatMap((entry) => entry.items);
  return limit ? items.slice(-limit) : items;
}

/** Страница скрыта (телефон заблокирован, другое приложение): ответ теперь придёт уведомлением. */
export async function markWebChatAway(db: DatabaseExecutor, visitor: WebChatVisitor): Promise<void> {
  await db.update(webChatVisitors).set({ lastSeenAt: null }).where(eq(webChatVisitors.id, visitor.id));
}

/** Картинка из исходящего — только тому посетителю, кому оно ушло. Иначе `null`. */
export async function webChatImagePath(db: DatabaseExecutor, visitor: Pick<WebChatVisitor, "id">, messageId: string): Promise<string | null> {
  if (!isUuid(messageId)) return null;
  const person = await findPerson(db, visitor.id);
  if (!person) return null;
  const [row] = await db
    .select({ imagePath: outboundMessages.imagePath })
    .from(outboundMessages)
    .where(and(eq(outboundMessages.id, messageId), visitorOutbound(db, visitor.id, person.id)));
  if (row?.imagePath) return row.imagePath;
  // Фото, которое посетитель прислал сам
  const [inbound] = await db
    .select({ imageRef: inboundMessages.imageRef })
    .from(inboundMessages)
    .where(and(eq(inboundMessages.id, messageId), eq(inboundMessages.externalUserId, visitor.id), inArray(inboundMessages.botId, webBotIds(db)), eq(inboundMessages.attachmentKind, "image")));
  return inbound?.imageRef && CLIENT_PHOTO_NAME.test(inbound.imageRef) ? inbound.imageRef : null;
}

/**
 * Подписка на уведомления; `null` — отписка. Подписка — это браузер: за другим посетителем того же браузера (cookie
 * стёрли, воркер остался) она снимается, и уведомления прежнего новому человеку не показываются.
 */
export async function saveWebChatSubscription(
  db: DatabaseExecutor,
  visitor: WebChatVisitor,
  subscription: WebPushSubscription | null,
): Promise<void> {
  if (subscription)
    await db
      .update(webChatVisitors)
      .set({ pushSubscription: null })
      .where(and(sql`${webChatVisitors.pushSubscription}->>'endpoint' = ${subscription.endpoint}`, ne(webChatVisitors.id, visitor.id)));
  await db.update(webChatVisitors).set({ pushSubscription: subscription }).where(eq(webChatVisitors.id, visitor.id));
}

/** Подписка больше не действует: снимается, только если у посетителя всё ещё она, а не сохранённая позже. */
export async function forgetWebChatSubscription(db: DatabaseExecutor, visitorId: string, endpoint: string): Promise<void> {
  await db
    .update(webChatVisitors)
    .set({ pushSubscription: null })
    .where(and(eq(webChatVisitors.id, visitorId), sql`${webChatVisitors.pushSubscription}->>'endpoint' = ${endpoint}`));
}

/**
 * Название чата по коду ссылки (заголовок страницы, манифеста и уведомления): опубликованного лидмагнита — всем;
 * снятого с публикации — только посетителю, у которого был этот разговор. Иначе `null`.
 */
/** «Начать разговор заново» имеет смысл, пока лидмагнит опубликован: на снятом новый разговор не начнётся. */
export async function webChatCanStartOver(db: DatabaseExecutor, code: string): Promise<boolean> {
  if (!code || code.length > CODE_MAX_LENGTH) return false;
  return (await publishedByCode(db, code)) !== null;
}

export async function webChatTitle(db: DatabaseExecutor, code: string, visitor: WebChatVisitor | null): Promise<string | null> {
  if (!code || code.length > CODE_MAX_LENGTH) return null;
  const target = await publishedByCode(db, code);
  if (target) return leadMagnetTitle(db, target.leadMagnetId);
  return visitor ? ownChatTitle(db, visitor, code) : null;
}

/**
 * Разговор лидмагнита ссылки у посетителя был, продолжается разговор другого (идёт или брошен недавно), а этот по ссылке
 * не начнётся: лидмагнит снят с публикации или его программа у человека закончилась. Писать сюда нельзя (ушло бы не тому
 * консультанту), а лента общая и под этим названием читалась бы как чужая. Тогда — название этого чата и адрес того
 * разговора; иначе `null`.
 */
export async function webChatElsewhere(
  db: DatabaseExecutor,
  code: string,
  visitor: WebChatVisitor,
  now: Date,
  /** `linkRestarts: false` — страницу открыли значком или уведомлением, а не ссылкой: заново она не начнётся. */
  options: { linkRestarts?: boolean } = {},
): Promise<WebChatElsewhere | null> {
  if (!code || code.length > CODE_MAX_LENGTH) return null;
  const published = await publishedByCode(db, code);
  const leadMagnetId = await webChatLeadMagnetId(db, code);
  const title = leadMagnetId ? await ownChatTitle(db, visitor, code) : null;
  const person = title ? await findPerson(db, visitor.id) : null;
  if (!title || !person) return null;
  const continuing = await continuingChat(db, person, now);
  if (!continuing || continuing.leadMagnetId === leadMagnetId) return null;
  // Опубликованный по ссылке начинается заново, бросая текущий, — кроме законченной программы с возвратом во «Входящие»;
  // разговор, который агент продолжает после конца, ссылка возвращает
  if (published && (await resumesAfterEnd(db, person, published, now))) return null;
  if (published && options.linkRestarts !== false && !(await returnGoesToInbox(db, person, published, now))) return null;
  return { title, current: continuing.current };
}

/**
 * Вкладка лидмагнита `code` открыта, а продолжается разговор другого: лента общая, и его ответы под этим названием
 * читались бы как продолжение этого чата. Тогда — идущий разговор; `closed` — этот чат закончен (`webChatElsewhere`),
 * иначе ссылка вернёт в него, начав заново. Старт по ссылке ещё не разобран — `null`: вкладка только что открылась.
 */
export async function webChatOtherChat(
  db: DatabaseExecutor,
  code: string,
  visitor: WebChatVisitor,
  now: Date,
  /** Что страница показывает вместо поля ввода (`webChatMessengerHandoff`): пока разговор только в мессенджере, лента — его. */
  handoff: WebChatHandoffState | null = null,
): Promise<{ closed: boolean; current: WebChatElsewhere["current"] } | null> {
  const [pendingStart] = await db
    .select({ id: inboundMessages.id })
    .from(inboundMessages)
    .where(
      and(
        inArray(inboundMessages.botId, webBotIds(db)),
        eq(inboundMessages.externalUserId, visitor.id),
        isNotNull(inboundMessages.startCode),
        isNull(inboundMessages.processedAt),
      ),
    )
    .limit(1);
  if (pendingStart) return null;
  // Человек перешёл в мессенджер, а в веб-чате снова открыл другой лидмагнит (его там нет): лента уже той, новой записи
  if (handoff && (await findPerson(db, visitor.id))?.channel !== "web") return null;
  const elsewhere = await webChatElsewhere(db, code, visitor, now);
  if (elsewhere) return { closed: true, current: elsewhere.current };
  const current = await otherContinuingChat(db, visitor, code, now);
  return current ? { closed: false, current } : null;
}

/** Разговор лидмагнита этой ссылки у посетителя был — название из снимка последнего; не было — `null`. */
async function ownChatTitle(db: DatabaseExecutor, visitor: WebChatVisitor, code: string): Promise<string | null> {
  const leadMagnetId = await webChatLeadMagnetId(db, code);
  const person = leadMagnetId && (await findPerson(db, visitor.id));
  if (!leadMagnetId || !person) return null;
  const [row] = await db
    .select({ settings: leadMagnetVersions.settings })
    .from(passages)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, passages.snapshotId))
    .where(and(eq(passages.personId, person.id), eq(passages.leadMagnetId, leadMagnetId)))
    .orderBy(desc(passages.startedAt))
    .limit(1);
  return row ? row.settings.name.trim() || "Чат" : null;
}

/** У опубликованного лидмагнита ссылки включён «Голосовой ввод». Снятый с публикации или чужой код — нет. */
export async function webChatVoiceInput(db: DatabaseExecutor, code: string): Promise<boolean> {
  return (await publishedSettings(db, code))?.voiceInput === true;
}

/** У опубликованного лидмагнита ссылки включены «Картинки клиента»: человек может прислать фото. */
export async function webChatPhotosAccepted(db: DatabaseExecutor, code: string): Promise<boolean> {
  return (await publishedSettings(db, code))?.clientImages === true;
}

async function publishedSettings(db: DatabaseExecutor, code: string) {
  const leadMagnetId = await webChatLeadMagnetId(db, code);
  if (!leadMagnetId) return null;
  const [row] = await db
    .select({ settings: leadMagnetVersions.settings })
    .from(leadMagnets)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, leadMagnets.publishedSnapshotId))
    .where(eq(leadMagnets.id, leadMagnetId));
  return row?.settings ?? null;
}

/**
 * Кто платит за диктовку посетителя: человек и чат его последнего прохождения по лидмагниту ссылки — на них же пишется
 * переписка с консультантом. Голос — только в идущий или продолженный после конца разговор, начатый после «Начать
 * заново»; иначе (разговора нет, закончен, сброшен) — `null`.
 */
export async function webChatVoicePayer(db: DatabaseExecutor, visitorId: string, code: string): Promise<{ ownerId: string; chatId: string } | null> {
  const [leadMagnetId, person] = await Promise.all([webChatLeadMagnetId(db, code), findPerson(db, visitorId)]);
  if (!leadMagnetId || !person) return null;
  const [passage] = await db
    .select({ chatId: passages.chatId, personId: passages.personId, chatOwnerId: passages.chatOwnerId, status: passages.status, returnedAfterEndAt: passages.returnedAfterEndAt })
    .from(passages)
    .where(passagesAfterStartOver(person.conversationsResetAt, and(eq(passages.personId, person.id), eq(passages.leadMagnetId, leadMagnetId))))
    .orderBy(desc(passages.startedAt))
    .limit(1);
  return passage && conversationGoesOn(passage) ? { ownerId: chatOwnerOf(passage), chatId: passage.chatId } : null;
}

/** Лидмагнит ссылки — опубликован он или нет; разбор кода как у `publishedByCode`. Чужой код — `null`. */
export async function webChatLeadMagnetId(db: DatabaseExecutor, code: string): Promise<string | null> {
  if (!code || code.length > CODE_MAX_LENGTH) return null;
  const exact = await findEntryLinkByCode(db, code);
  if (exact) return exact.leadMagnetId;
  const parsed = parseLabeledStartPayload(code);
  const main = parsed ? await findEntryLinkByCode(db, parsed.code) : null;
  return main?.label === null ? main.leadMagnetId : null;
}

async function leadMagnetTitle(db: DatabaseExecutor, leadMagnetId: string): Promise<string> {
  const [row] = await db
    .select({ settings: leadMagnetVersions.settings })
    .from(leadMagnets)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, leadMagnets.publishedSnapshotId))
    .where(eq(leadMagnets.id, leadMagnetId));
  return row?.settings.name.trim() || "Чат";
}

const webBotIds = (db: DatabaseExecutor) => db.select({ id: bots.id }).from(bots).where(eq(bots.channel, "web"));

/**
 * Исходящие веб-чата, ушедшие этому посетителю: его записи человека, кроме помеченных другим браузером, и помеченные им
 * самим (`webChatOutboundVisitors`) — и тогда, когда записи слились или он снова в веб-чате новой записью.
 */
function visitorOutbound(db: DatabaseExecutor, visitorId: string, personId: string): SQL {
  const labeled = (visitor: SQL) =>
    sql`exists (select 1 from ${webChatOutboundVisitors} where ${webChatOutboundVisitors.outboundMessageId} = ${outboundMessages.id} and ${visitor})`;
  return and(
    inArray(outboundMessages.botId, webBotIds(db)),
    or(
      and(eq(outboundMessages.personId, personId), sql`not ${labeled(sql`${webChatOutboundVisitors.visitorId} <> ${visitorId}`)}`),
      labeled(sql`${webChatOutboundVisitors.visitorId} = ${visitorId}`),
    ),
  )!;
}

/** Человек посетителя: в веб-чате, а после перехода в мессенджер — та же запись, уже с аккаунтом мессенджера. */
async function findPerson(db: DatabaseExecutor, visitorId: string) {
  const [person] = await db
    .select()
    .from(people)
    .where(and(inArray(people.botId, webBotIds(db)), eq(people.externalUserId, visitorId)))
    .orderBy(desc(people.createdAt))
    .limit(1);
  return person ?? (await handedOffPerson(db, visitorId));
}

/**
 * Что страница показывает вместо поля ввода: кнопки мессенджеров, где продолжается разговор или ссылка в бот, где
 * человек уже есть. `null` — поле ввода; сервер принимает сообщения ровно тогда же.
 */
export async function webChatMessengerHandoff(
  db: DatabaseExecutor,
  adapters: ChannelAdapters,
  visitor: WebChatVisitor,
  code: string,
): Promise<WebChatHandoffState | null> {
  const trimmed = code.trim();
  const leadMagnetId = await webChatLeadMagnetId(db, trimmed);
  return leadMagnetId ? handoffStateForVisitor(db, adapters, { visitorId: visitor.id, leadMagnetId, code: trimmed }) : null;
}

function botItems(row: typeof outboundMessages.$inferSelect): WebChatItem[] {
  const at = (row.sentAt ?? row.createdAt).toISOString();
  const items: WebChatItem[] = [];
  if (row.text.trim() || row.imagePath)
    items.push({ id: row.id, from: "bot", text: row.text, at, ...(row.imagePath && { imageUrl: `/api/web-chat/images/${row.id}` }) });
  if (row.video) items.push({ id: `${row.id}:video`, from: "bot", text: "", at, video: webChatVideo(row.video) });
  row.followUps.forEach((text, index) => {
    if (text.trim()) items.push({ id: `${row.id}:${index}`, from: "bot", text, at });
  });
  const last = items.at(-1);
  if (last && row.quickReplies?.length) items[items.length - 1] = { ...last, quickReplies: row.quickReplies };
  return items;
}

function webChatVideo(video: ShownVideoLink): WebChatVideo {
  const address = parseVideoUrl(video.url);
  return {
    title: video.title,
    url: video.url,
    embedUrl: address ? embedUrl(address, startSeconds(video.startLabel)) : null,
    ...(video.startLabel && { startLabel: video.startLabel }),
  };
}

/** «3:20» → 200 секунд; без отметки — с начала. */
function startSeconds(label: string | undefined): number | undefined {
  if (!label || !/^\d+(:\d{1,2}){0,2}$/.test(label)) return undefined;
  return label.split(":").reduce((total, part) => total * 60 + Number(part), 0) || undefined;
}
