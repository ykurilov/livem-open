import { and, desc, eq, ne, notInArray } from "drizzle-orm";
import { tagPassageText } from "../purchases/outgoing";
import { AUTOREPLY_TEXT, autoreplyTextOf, bots, enqueueOutbound, findBotWithCredentials, isStartPress, outboundMessages, type ChannelAdapters } from "../channels";
import type { AgentFlowHandle, FlowEndInput } from "@ykurilov/agent-chat-flows";
import type { HeadlessConsultant } from "../consultant/headless-turn";
import { loadLeadMagnetFlow } from "../flows/runtime";
import { findEntryLinkByCode, getVersion, type LeadMagnetSettings } from "../lead-magnets";
import { ensurePayloadEntryLink, type EntryLink } from "../lead-magnets/links";
import { hasEntryParams, normalizeEntryParams, type EntryParams } from "../entry-params";
import { ENTRY_LABEL_SEPARATOR, parseLabeledStartPayload, START_PAYLOAD_LIMIT } from "../lead-magnets/start-payload";
import { markPersonBlocked, markPersonUnblocked, people, upsertPerson, type Person } from "../people";
import type { Clock } from "../platform/clock";
import type { TokenCipher } from "../platform/crypto";
import type { Database, DatabaseExecutor } from "../platform/db";
import type { JobEnqueuer } from "../platform/queue";
import { readSettings } from "../platform/settings";
import { programStartDate } from "../program";
import { queueSenlerSubscribe, recordSenlerError, SenlerError, senlerConnections, senlerSubscription, type SenlerApi } from "../senler";
import { buildMenu, chooseNoCodeReply, codeFromMenuPayload, findPublishedTarget, isPublishedOnBot, menuOffersSwitch, type StartTarget } from "./no-code";
import { endActivePassages, type PassageEndStatus } from "./passage-end";
import { loadWithoutCodeHistory, REOPEN_WINDOW_MS, whoWritesWithoutCode, type WithoutCodeWriter } from "./returning";
import { programEnded, returnActionOf } from "./program-return";
import { continuableOfLeadMagnet, markReturnedAfterEnd } from "./after-end";
import { noteReturnAfterPause } from "./passage-returns";
import { chatOwnerOf, inboundMessages, passages, type InboundRoute } from "./schema";
import { findHandoffByCode, takeMessengerHandoff, type HandoffTake } from "../messenger-handoff/handoff";
import { claimCallNoticeConnect, confirmCallNoticeConnect } from "../booking/notices";
import { messengerHandoffs } from "../messenger-handoff/schema";

export { AUTOREPLY_TEXT } from "../channels";

export interface RouterDependencies {
  db: Database;
  queue: JobEnqueuer;
  clock: Clock;
  adapters: ChannelAdapters;
  cipher: TokenCipher;
  consultant: Pick<HeadlessConsultant, "startConversation">;
  /**
   * Сценарий разговора: новый разговор закрепляется сразу (`adopt`) — касания идут, даже если человек не ответил на
   * первое сообщение; старый заканчивается снаружи (`end`) — после записи решения, его статус пишет `onFinish`.
   */
  flow: Pick<AgentFlowHandle, "end" | "adopt" | "reopen" | "readRun">;
  /** Senler в сообществе ВК: пришедших по ссылке добавляем в его группу, его подписчикам без ссылки бот не отвечает. */
  senler?: SenlerApi;
}

type InboundRow = typeof inboundMessages.$inferSelect;
type PassageRow = typeof passages.$inferSelect;

const BARE_START_COMMAND = /^\/start(?:@\w+)?$/;

/** Строка о политике обработки персональных данных к первому сообщению. */
export function privacyPolicyLine(url: string): string {
  return `Продолжая разговор, вы соглашаетесь с политикой обработки персональных данных: ${url}`;
}

export function firstMessageText(settings: LeadMagnetSettings, privacyPolicyUrl: string | null): string {
  return [settings.firstMessage.trim(), privacyPolicyUrl ? privacyPolicyLine(privacyPolicyUrl) : ""].filter(Boolean).join("\n\n");
}

/**
 * Задача `inbound-route`: куда идёт входящее — в прохождение, во «Входящие» или никуда. Решение записывается
 * в строку входящего вместе со всеми изменениями; действия после (первое сообщение, автоответ, ход) выводятся
 * из записанного и идемпотентны. Повтор задачи решение не меняет, только довыполняет действия.
 */
export async function routeInboundMessage(deps: RouterDependencies, inboundMessageId: string): Promise<void> {
  const appSettings = await readSettings(deps.db);
  // Senler спрашиваем до транзакции: ответа сети не ждём, держа строку человека
  const senlerQuiet = await writesAsSenlerSubscriber(deps, inboundMessageId);
  // Брошенный разговор открывается заново вызовом сценария, а он — вне транзакции: первый проход только находит
  // кандидата, второй записывает решение с исходом `flow.reopen`
  let reopenOutcome: ReopenOutcome | undefined;
  for (;;) {
    // Концы сценариев — только после записи решения: при откате транзакции прохождение осталось бы активным, а сценарий — законченным
    const flowEnds: FlowEndInput[] = [];
    const result = await deps.db.transaction(async (tx): Promise<{ routed: InboundRow; callNoticeConnected?: true } | { reopen: ReopenCandidate }> => {
      const [inbound] = await tx.select().from(inboundMessages).where(eq(inboundMessages.id, inboundMessageId)).for("update");
      if (!inbound) throw new Error(`Входящее ${inboundMessageId} не найдено`);
      // Повтор задачи после подключения уведомлений: человек не записан — значит, это был «Старт» эксперта
      if (inbound.processedAt) return inbound.route === "ignored" && !inbound.personId && inbound.startCode ? { routed: inbound, callNoticeConnected: true } : { routed: inbound };

      const [bot] = await tx.select().from(bots).where(eq(bots.id, inbound.botId));
      if (!bot) throw new Error(`Бот ${inbound.botId} не найден`);
      const now = deps.clock.now();
      // «Старт» эксперта по ссылке «Подключить» уведомлений о записях: он не человек лидмагнита, разговора нет
      if (inbound.kind === "message" && inbound.startCode && bot.channel !== "web") {
        const connected = await claimCallNoticeConnect(tx, { botId: bot.id, code: inbound.startCode, chatId: inbound.externalUserId, now });
        if (connected) {
          const [updated] = await tx.update(inboundMessages).set({ processedAt: now, route: "ignored" }).where(eq(inboundMessages.id, inbound.id)).returning();
          return { routed: updated!, callNoticeConnected: true };
        }
      }
      let person = await upsertPerson(tx, {
        channel: bot.channel,
        botId: bot.id,
        externalUserId: inbound.externalUserId,
        displayName: inbound.userName,
        at: now,
      });
      // «Старт» по кнопке веб-чата: человек из веб-чата становится этим аккаунтом мессенджера, разговор — его прежний
      const found = inbound.kind === "message" && inbound.startCode && bot.channel !== "web" ? await findHandoffByCode(tx, inbound.startCode) : null;
      const handoff = found
        ? await takeMessengerHandoff(tx, {
            handoff: found,
            messenger: person,
            bot,
            inbound,
            now,
            isPublishedOnBot: (leadMagnetId) => isPublishedOnBot(tx, bot.id, leadMagnetId),
            endFlow: (input) => void flowEnds.push(input),
          })
        : null;
      if (handoff && handoff.kind !== "foreign") person = handoff.person;

      const decision = await decide(tx, deps, {
        inbound,
        person,
        handoff,
        bot,
        now,
        privacyPolicyUrl: appSettings.privacyPolicyUrl,
        senlerQuiet,
        reopenOutcome,
        endFlow: (input) => void flowEnds.push(input),
      });
      if ("reopen" in decision) return decision;
      await addEntryParamsToPassage(tx, person.id, decision.passageId, inbound.entryParams);
      const [updated] = await tx
        .update(inboundMessages)
        .set({ personId: person.id, processedAt: now, flowEnds, ...decision })
        .where(eq(inboundMessages.id, inbound.id))
        .returning();
      return { routed: updated! };
    });

    if ("reopen" in result) {
      reopenOutcome = await reopenConversation(deps, result.reopen);
      continue;
    }
    if (reopenOutcome) await closeUnusedReopen(deps, reopenOutcome, result.routed);
    if (result.routed.followedUpAt) return;
    if (result.callNoticeConnected) {
      await confirmCallNoticeConnect(deps, { botId: result.routed.botId, chatId: result.routed.externalUserId, inboundId: result.routed.id });
      await deps.db.update(inboundMessages).set({ followedUpAt: deps.clock.now() }).where(eq(inboundMessages.id, inboundMessageId));
      return;
    }
    await followUp(deps, result.routed, appSettings.privacyPolicyUrl);
    // Без отметки задачу, исчерпавшую повторы, доведёт подмётчик (`requeueUnfinishedFollowUps`)
    await deps.db.update(inboundMessages).set({ followedUpAt: deps.clock.now() }).where(eq(inboundMessages.id, inboundMessageId));
    return;
  }
}

/** Брошенный разговор, который можно продолжить: сценарий его чата открывается заново. */
interface ReopenCandidate {
  passageId: string;
  /** Человек: его строка — замок маршрутизации. */
  personId: string;
  /** Владелец чата SDK (`chatOwnerOf`). */
  ownerId: string;
  chatId: string;
  now: Date;
  /** Снимок нового вида (с «Напоминать»): открыть через сколько угодно, без предела в неделю. */
  anyTime: boolean;
  /** Разговор закрыт блокировкой посреди программы (`whoWritesWithoutCode`). */
  afterBlock: boolean;
}

interface ReopenOutcome {
  passageId: string;
  personId: string;
  ownerId: string;
  chatId: string;
  reopened: boolean;
  /** Чем разговор кончился до открытия: с этой причиной он закрывается обратно, если не пригодился. */
  endReason: string;
}

/**
 * Открыть сценарий брошенного (или закрытого блокировкой посреди программы) разговора. Давность проверяем и сами (`whoWritesWithoutCode`), и в SDK (`endedAfter`);
 * у снимка нового вида давность не ограничена.
 * «Не закончен» — сценарий уже открыт: этим же вызовом до сбоя или соседней копией; разговор продолжается.
 */
async function reopenConversation(deps: RouterDependencies, candidate: ReopenCandidate): Promise<ReopenOutcome> {
  const before = await deps.flow.readRun(candidate.ownerId, candidate.chatId);
  const result = await deps.flow.reopen({
    ownerId: candidate.ownerId,
    chatId: candidate.chatId,
    reason: "person_returned",
    ...(!candidate.anyTime && { endedAfter: new Date(candidate.now.getTime() - REOPEN_WINDOW_MS) }),
    // Запретил сообщения посреди программы и снова пишет — как брошенный разговор
    ...(candidate.afterBlock && { allowBlocked: true }),
  });
  return {
    passageId: candidate.passageId,
    personId: candidate.personId,
    ownerId: candidate.ownerId,
    chatId: candidate.chatId,
    reopened: result.reopened || result.reason === "not_ended",
    endReason: before?.endReason ?? "abandoned",
  };
}

/** Сценарий разговора открыт: не закончен или открыт заново после конца. */
async function flowIsOpen(deps: RouterDependencies, ownerId: string, chatId: string): Promise<boolean> {
  const run = await deps.flow.readRun(ownerId, chatId);
  return Boolean(run) && (run!.endedAt === undefined || (run!.reopenedAt ?? 0) > run!.endedAt);
}

/**
 * Между проходами человек начал другой разговор (ссылка, соседняя копия): открытый сценарий брошенного разговора не
 * пригодился — закрываем его обратно с прежней причиной. Прохождение, которое всё же «идёт», не трогаем.
 * Проверка и закрытие — под блокировкой строки человека: маршрутизация его входящих держит её всю транзакцию, поэтому
 * соседняя копия либо уже записала «идёт» (не закрываем), либо после нас увидит закрытый сценарий (`flowIsOpen`) и в разговор не пойдёт.
 */
async function closeUnusedReopen(deps: RouterDependencies, outcome: ReopenOutcome, routed: InboundRow): Promise<void> {
  if (!outcome.reopened || routed.passageId === outcome.passageId) return;
  await deps.db.transaction(async (tx) => {
    await tx.select({ id: people.id }).from(people).where(eq(people.id, outcome.personId)).for("update");
    const [passage] = await tx.select({ status: passages.status }).from(passages).where(eq(passages.id, outcome.passageId));
    if (passage?.status === "active") return;
    await deps.flow.end({ ownerId: outcome.ownerId, chatId: outcome.chatId, reason: outcome.endReason });
  });
}

interface Decision {
  route: InboundRoute;
  passageId?: string;
  startedPassage?: boolean;
  autoreply?: boolean;
  menu?: boolean;
  repeatLastMessage?: boolean;
  answeredAt?: Date;
}

async function decide(
  tx: DatabaseExecutor,
  deps: RouterDependencies,
  input: {
    inbound: InboundRow;
    person: Person;
    /** «Старт» с кодом перехода из веб-чата (`takeMessengerHandoff`); обычное входящее — `null`. */
    handoff: HandoffTake | null;
    bot: typeof bots.$inferSelect;
    now: Date;
    privacyPolicyUrl: string | null;
    /** Пишет без ссылки подписчик Senler (или Senler не ответил): бот молчит, сообщение — эксперту. */
    senlerQuiet: boolean;
    /** Исход `flow.reopen` на втором проходе. */
    reopenOutcome?: ReopenOutcome;
    /** Закончить сценарий разговора после записи решения. */
    endFlow(input: FlowEndInput): void;
  },
): Promise<Decision | { reopen: ReopenCandidate }> {
  const { inbound, person, bot, now } = input;

  if (inbound.kind === "blocked") {
    await markPersonBlocked(tx, person.id, now);
    const [blocked] = await tx
      .select({ chatId: passages.chatId, personId: passages.personId, chatOwnerId: passages.chatOwnerId })
      .from(passages)
      .where(and(eq(passages.personId, person.id), eq(passages.status, "active")));
    await endActivePassages(tx, eq(passages.personId, person.id), "blocked", now);
    if (blocked) input.endFlow({ ownerId: chatOwnerOf(blocked), chatId: blocked.chatId, reason: "blocked" });
    return { route: "ignored" };
  }
  if (inbound.kind === "unblocked") {
    await markPersonUnblocked(tx, person.id);
    return { route: "ignored" };
  }
  if (inbound.kind === "contact") {
    // Человек написал боту ради другого сервиса — отвечает тот. Нам он контакт, которому можно
    // писать: в «Базе» с источником, в рассылках. Источник — только у того, кто ещё не приходил через лидмагнит
    if (person.blockedAt) await markPersonUnblocked(tx, person.id);
    if (!person.source && inbound.contactSource) {
      const [passage] = await tx.select({ id: passages.id }).from(passages).where(eq(passages.personId, person.id)).limit(1);
      if (!passage) await tx.update(people).set({ source: inbound.contactSource }).where(eq(people.id, person.id));
    }
    return { route: "ignored" };
  }
  // Кнопка меню — как переход по основной ссылке выбранного лидмагнита; нажатие подтверждаем мессенджеру после записи
  const isButton = inbound.kind === "button";
  const startCode = isButton ? codeFromMenuPayload(inbound.buttonPayload) : inbound.startCode;
  if (isButton && !startCode) return { route: "ignored" };

  // Написал — значит, бот не заблокирован (мессенджер мог не прислать отдельное событие)
  if (person.blockedAt) await markPersonUnblocked(tx, person.id);
  // Старт бота (команда, кнопка «Начать»), а не слова человека. ВК прикладывает код ссылки и к обычному сообщению,
  // если человек заново открыл бота по ссылке: такие слова ждут ответа, как любая реплика
  const isStartCommand = !isButton && isStartPress({ text: inbound.text, startCode, attachmentKind: inbound.attachmentKind });

  const [active] = await tx
    .select()
    .from(passages)
    .where(and(eq(passages.personId, person.id), eq(passages.status, "active")))
    .for("update");

  const start = async (target: PayloadStartTarget, withText = false) => {
    let entryLinkId = target.entryLinkId;
    if (target.payloadMain) {
      // Повторный старт того же лидмагнита сохраняет исходную атрибуцию, даже если обычный диалог начинается заново.
      const [previous] = await tx.select({ entryLinkId: passages.entryLinkId }).from(passages)
        .where(and(eq(passages.personId, person.id), eq(passages.leadMagnetId, target.leadMagnetId)))
        .orderBy(passages.startedAt, passages.id).limit(1);
      if (previous) entryLinkId = previous.entryLinkId ?? undefined;
      else if (target.payloadLabel) entryLinkId = (await ensurePayloadEntryLink(tx, target.payloadMain, target.payloadLabel)).id;
    }
    const entryParams = target.entryParams ?? normalizeEntryParams(inbound.entryParams);
    return startPassage(tx, deps, { person, now, privacyPolicyUrl: input.privacyPolicyUrl, ...target, entryLinkId, entryParams, withText });
  };

  // Автоответ — раз в сутки и не в день ручного ответа эксперта
  const autoreplyToday = async (): Promise<boolean> => {
    const today = deps.clock.mskDate(now);
    const autoreply = person.lastAutoreplyOn !== today && person.lastManualReplyOn !== today;
    if (autoreply) await tx.update(people).set({ lastAutoreplyOn: today }).where(eq(people.id, person.id));
    return autoreply;
  };

  const withoutCode = async (quiet: boolean): Promise<Decision> => {
    const reply = await chooseNoCodeReply(tx, bot);
    // Новичок написал что-то своё — с этим он пришёл: первое сообщение, а следом ответ консультанта на его текст
    if (reply.kind === "start") return start(reply.target, !quiet);
    if (reply.kind === "menu") return { route: quiet ? "ignored" : "inbox", menu: true };
    return { route: isButton ? "ignored" : "inbox" };
  };

  /**
   * Брошенный (или закрытый блокировкой) разговор открывается заново: первый проход возвращает кандидата, второй — с
   * исходом `flow.reopen`. Не открылся — `null`. Сообщение уходит в ход; нажатие (кнопка, старт по ссылке) — нет:
   * разговор снова идёт, касания сценария — с первого шага, старт по ссылке напоминает последнее сообщение.
   */
  const reopenAbandoned = async (
    writer: Extract<WithoutCodeWriter, { kind: "reopen" }>,
    as: "message" | "press" | "start",
  ): Promise<Decision | { reopen: ReopenCandidate } | null> => {
    const outcome = input.reopenOutcome;
    if (!outcome) {
      const [ended] = await tx
        .select({ chatId: passages.chatId, personId: passages.personId, chatOwnerId: passages.chatOwnerId })
        .from(passages)
        .where(eq(passages.id, writer.passageId));
      return {
        reopen: {
          passageId: writer.passageId,
          personId: person.id,
          ownerId: chatOwnerOf(ended!),
          chatId: ended!.chatId,
          now,
          anyTime: writer.anyTime === true,
          afterBlock: writer.afterBlock === true,
        },
      };
    }
    // Сценарий проверяем ещё раз под блокировкой человека (upsertPerson): соседняя копия могла закрыть его обратно
    if (outcome.passageId !== writer.passageId || !outcome.reopened || !(await flowIsOpen(deps, outcome.ownerId, outcome.chatId))) return null;
    const message = as === "message";
    if (message) {
      const [reopened] = await tx.select().from(passages).where(eq(passages.id, writer.passageId));
      if (reopened) await noteReturnAfterPause(tx, reopened, now);
    }
    await tx
      .update(passages)
      .set({ status: "active", endedAt: null, ...(message && { lastPersonMessageAt: now }) })
      .where(eq(passages.id, writer.passageId));
    if (message) return { route: "passage", passageId: writer.passageId };
    return as === "start" ? { route: "ignored", passageId: writer.passageId, repeatLastMessage: true } : { route: "ignored", passageId: writer.passageId };
  };

  // Реплика в идущий разговор
  const continueActive = async (passage: PassageRow): Promise<Decision> => {
    await noteReturnAfterPause(tx, passage, now);
    await tx.update(passages).set({ lastPersonMessageAt: now }).where(eq(passages.id, passage.id));
    return { route: "passage", passageId: passage.id };
  };

  const handoff = input.handoff;
  if (handoff && handoff.kind !== "foreign" && active?.id === handoff.handoff.passageId) {
    // Перешёл — разговор продолжается здесь, продолжение пишет агент (`messenger-handoff-continue`); повтор «Старта» — как
    // та же ссылка посреди разговора
    if (handoff.kind === "taken") return { route: "ignored", passageId: active.id };
    return isStartCommand ? { route: "ignored", repeatLastMessage: true } : continueActive(active);
  }
  // Код перехода чужой или его разговор уже закончился — как ссылка его лидмагнита
  const found = handoff ? await handoffTarget(tx, handoff.handoff.passageId) : startCode ? await publishedByCode(tx, startCode) : null;
  // Ссылка и кнопка запускают только лидмагнит, опубликованный на этом боте: старая ссылка в отвязанный или заменённый
  // бот — как неизвестный код
  // Веб-чат есть у любого опубликованного лидмагнита: к нему не привязывают
  const target = found && (bot.channel === "web" || (await isPublishedOnBot(tx, bot.id, found.leadMagnetId))) ? found : null;
  if (target) {
    // Та же ссылка посреди разговора — разговор продолжается: старт — напоминаем, на чём остановились; свои слова — реплика
    if (active?.leadMagnetId === target.leadMagnetId) return isStartCommand ? { route: "ignored", repeatLastMessage: true } : continueActive(active);
    // Разговор этого лидмагнита закрыт блокировкой посреди программы, а человек вернулся по его ссылке — как брошенный
    // без кода: тот же разговор. Свои слова — реплика, старт или кнопка — напоминание последнего сообщения
    if (!active) {
      const writer = whoWritesWithoutCode({ ...(await loadWithoutCodeHistory(tx, person.id, person.conversationsResetAt)), now });
      if (writer.kind === "reopen" && writer.afterBlock) {
        const [blocked] = await tx.select({ leadMagnetId: passages.leadMagnetId }).from(passages).where(eq(passages.id, writer.passageId));
        if (blocked?.leadMagnetId === target.leadMagnetId) {
          const reopened = await reopenAbandoned(writer, isButton || isStartCommand ? "start" : "message");
          if (reopened) return reopened;
        }
      }
    }
    // Разговор этого лидмагнита закончился согласием или сроком, а лидмагнит велит продолжать («Агент продолжит
    // разговор» и у снимка разговора, и у опубликованного): тот же чат, агент отвечает с учётом прошлого
    // «Продолжить, а через N дней — начать заново» — по давности конца программы: продолжение или новый старт
    const action = await returnActionOf(tx, person, target, now);
    const resumable = action === "continue" ? await continuableOfLeadMagnet(tx, person, target.leadMagnetId) : null;
    if (resumable) {
      if (active) {
        await endPassage(tx, active, "not_completed", now);
        input.endFlow({ ownerId: chatOwnerOf(active), chatId: active.chatId, reason: "switched", outcome: `перешёл на лидмагнит ${target.leadMagnetId}` });
      }
      await markReturnedAfterEnd(tx, resumable.id, now, true);
      return { route: "passage", passageId: resumable.id };
    }
    // Программа этого лидмагнита у человека уже закончилась: по настройке лидмагнита сообщение уходит эксперту,
    // человеку — автоответ, как вернувшемуся без кода; или лидмагнит начинается заново — новым прохождением, как первый старт
    if (action !== "restart" && (await programEnded(tx, person, target.leadMagnetId))) return { route: "inbox", autoreply: await autoreplyToday() };
    if (active) {
      await endPassage(tx, active, "not_completed", now);
      // Ссылка другого лидмагнита: старый разговор сценария закончен, касаний и сроков у него больше нет
      input.endFlow({ ownerId: chatOwnerOf(active), chatId: active.chatId, reason: "switched", outcome: `перешёл на лидмагнит ${target.leadMagnetId}` });
    }
    // Пришёл по ссылке со своими словами — первое сообщение, а следом ответ консультанта на его текст
    return start(target, !isButton && !isStartCommand);
  }

  // Лидмагнит кнопки сняли с публикации, пока меню висело в переписке: посреди разговора — ничего, иначе — как сообщение
  // без кода (новичок, брошенный разговор, «Входящие»), только кнопка — не реплика: в разговор её не передаём
  if (isButton && active) return { route: "ignored" };

  if (active) {
    // Telegram не сообщает боту об удалении чата, после него человек жмёт «Старт» — голый /start. Есть другие лидмагниты —
    // меню, чтобы сменить; иначе — последнее сообщение бота, чтобы человек не смотрел в пустой чат. Модель не зовём
    if (isStartCommand)
      return BARE_START_COMMAND.test(inbound.text.trim()) && (await menuOffersSwitch(tx, bot, active.leadMagnetId))
        ? { route: "ignored", menu: true }
        : { route: "ignored", repeatLastMessage: true };
    return continueActive(active);
  }

  // Подписчик Senler отвечает на его рассылку: ни лидмагнита по умолчанию, ни меню, ни продолжения брошенного разговора,
  // ни автоответа. Сообщение — во «Входящие» эксперту
  if (input.senlerQuiet) return { route: "inbox" };

  // Режим бота «без кода» — только для новичка. Вернувшийся через месяцы с вопросом про другой курс или с ответом на рассылку
  // не должен попасть во вступление лидмагнита по умолчанию: он во «Входящих» с автоответом раз в день
  const writer = whoWritesWithoutCode({ ...(await loadWithoutCodeHistory(tx, person.id, person.conversationsResetAt)), now });
  if (writer.kind === "newcomer") return withoutCode(isButton || isStartCommand);
  // Вернулся после конца, а лидмагнит велит продолжать: тот же чат без ограничения по давности. Голый /start и кнопка
  // снятого лидмагнита — не реплика разговора
  if (writer.kind === "continue" && !isStartCommand && !isButton) {
    await markReturnedAfterEnd(tx, writer.passageId, now, true);
    return { route: "passage", passageId: writer.passageId };
  }
  // «Продолжить, а через N дней — начать заново», и N дней с конца программы прошло: лидмагнит этого разговора заново,
  // как по ссылке. Написал своё — первое сообщение, а следом ответ консультанта на его текст. Сняли с публикации или
  // отвязали от бота — как у остальных, «Входящие»
  if (writer.kind === "restart" && !isButton) {
    const found = await handoffTarget(tx, writer.passageId);
    if (found && (bot.channel === "web" || (await isPublishedOnBot(tx, bot.id, found.leadMagnetId)))) return start(found, !isStartCommand);
  }
  // Брошенный недавно разговор продолжается тем же чатом. Голый /start — не реплика разговора. Сценарий не открылся
  // (срок программы вышел и др.) — как у остальных, «Входящие»
  if (writer.kind === "reopen" && !isStartCommand) {
    const reopened = await reopenAbandoned(writer, isButton ? "press" : "message");
    if (reopened) return reopened;
  }

  // Голый /start — человек сам просит начать: меню бота, если оно есть, без автоответа
  if (isStartCommand && (await chooseNoCodeReply(tx, bot)).kind === "menu") return { route: "ignored", menu: true };
  return { route: "inbox", autoreply: await autoreplyToday() };
}

/**
 * Параметры рекламы входящего — к приходу, который продолжается: второй клик посреди разговора, возврат после конца.
 * Новые пары дописываются, уже записанные значения не меняются, предел пар — тот же. Приход решения или последний
 * приход человека; приходов нет — параметры остаются только у входящего. Новое прохождение их уже записало — без изменений.
 */
async function addEntryParamsToPassage(tx: DatabaseExecutor, personId: string, passageId: string | undefined, raw: unknown) {
  const added = normalizeEntryParams(raw);
  if (!hasEntryParams(added)) return;
  const [passage] = await tx
    .select({ id: passages.id, entryParams: passages.entryParams })
    .from(passages)
    .where(passageId ? eq(passages.id, passageId) : eq(passages.personId, personId))
    .orderBy(desc(passages.startedAt), desc(passages.id))
    .limit(1)
    .for("update");
  if (!passage) return;
  const merged = normalizeEntryParams({ ...passage.entryParams, ...Object.fromEntries(Object.entries(added).filter(([key]) => !Object.hasOwn(passage.entryParams, key))) });
  if (Object.keys(merged).length !== Object.keys(passage.entryParams).length)
    await tx.update(passages).set({ entryParams: merged }).where(eq(passages.id, passage.id));
}

/** Лидмагнит разговора (переход, новое начало после конца) с источником этого разговора. Снят с публикации — `null`. */
async function handoffTarget(tx: DatabaseExecutor, passageId: string): Promise<PayloadStartTarget | null> {
  const [passage] = await tx
    .select({ leadMagnetId: passages.leadMagnetId, entryLinkId: passages.entryLinkId, entryParams: passages.entryParams })
    .from(passages)
    .where(eq(passages.id, passageId));
  const published = passage && (await findPublishedTarget(tx, passage.leadMagnetId));
  if (!published) return null;
  // Параметры рекламы веб-прихода едут в мессенджер вместе с меткой
  return { ...published, ...(passage.entryLinkId && { entryLinkId: passage.entryLinkId }), entryParams: passage.entryParams };
}

export interface PayloadStartTarget extends StartTarget {
  payloadMain?: EntryLink;
  payloadLabel?: string | null;
  /** Параметры рекламы, которые приход берёт не из входящего, а отсюда (переход из веб-чата). */
  entryParams?: EntryParams;
}

/** Опубликованный лидмагнит по коду ссылки (с меткой или без); неизвестный код или снятый лидмагнит — `null`. */
export async function publishedByCode(tx: DatabaseExecutor, code: string): Promise<PayloadStartTarget | null> {
  // Старые коды, включая архивные ссылки, имеют приоритет. Огромные строки в запрос не передаём.
  const exact = code.length <= START_PAYLOAD_LIMIT ? await findEntryLinkByCode(tx, code) : null;
  const parsed = parseLabeledStartPayload(code);
  const main = !exact && parsed ? await findEntryLinkByCode(tx, parsed.code) : null;
  const link = exact ?? (main?.label === null ? main : null);
  if (!link) return null;
  const published = await findPublishedTarget(tx, link.leadMagnetId);
  if (!published) return null;
  // Даже если канонический составной код уже записан, метку разрешаем только в момент старта:
  // повторные /start не меняют источник и не создают пустые строки отчёта.
  if (parsed && (main || (parsed.label && exact?.code === `${parsed.code}${ENTRY_LABEL_SEPARATOR}${parsed.label}`))) {
    const base = main ?? await findEntryLinkByCode(tx, parsed.code);
    if (base?.label === null && base.leadMagnetId === link.leadMagnetId)
      return { ...published, entryLinkId: base.id, payloadMain: base, payloadLabel: parsed.label };
  }
  return { ...published, entryLinkId: link.id };
}

async function startPassage(
  tx: DatabaseExecutor,
  deps: RouterDependencies,
  input: StartTarget & { person: Person; now: Date; privacyPolicyUrl: string | null; withText?: boolean; entryParams?: EntryParams },
): Promise<Decision> {
  const snapshot = await getVersion(tx, input.snapshotId);
  if (!snapshot) throw new Error(`Снимок ${input.snapshotId} не найден`);
  const chatId = await deps.consultant.startConversation({
    ownerId: input.person.id,
    settings: snapshot.settings,
    firstMessage: firstMessageText(snapshot.settings, input.privacyPolicyUrl),
  });
  const { program, flow } = snapshot.settings;
  const [passage] = await tx
    .insert(passages)
    .values({
      personId: input.person.id,
      leadMagnetId: input.leadMagnetId,
      snapshotId: input.snapshotId,
      entryLinkId: input.entryLinkId ?? null,
      entryParams: input.entryParams ?? {},
      chatId,
      lastPersonMessageAt: input.now,
      // Отметка программы для отчёта «Программа»; дни, касания и ночь ведёт сценарий SDK
      ...((flow?.schedule ?? program) && { programStartDate: programStartDate(input.now, input.person.timeZone) }),
    })
    .returning({ id: passages.id });
  // Ссылку «/start» и кнопку отвечает первое сообщение, консультанту они не нужны; свой текст ждёт ответа консультанта
  return { route: "passage", passageId: passage!.id, startedPassage: true, ...(!input.withText && { answeredAt: input.now }) };
}

export async function endPassage(tx: DatabaseExecutor, passage: Pick<PassageRow, "id">, status: PassageEndStatus, at: Date): Promise<void> {
  await endActivePassages(tx, eq(passages.id, passage.id), status, at);
}

/** Действия после записи решения. Каждое идемпотентно: повтор задачи не пошлёт второго сообщения. */
async function followUp(deps: RouterDependencies, inbound: InboundRow, privacyPolicyUrl: string | null): Promise<void> {
  await endFlows(deps, inbound.flowEnds);
  if (inbound.kind === "button") await answerButton(deps, inbound);
  if (!inbound.personId) return;

  if (inbound.kind === "message" && inbound.startCode && inbound.route === "ignored" && inbound.passageId) {
    const [handoff] = await deps.db.select({ id: messengerHandoffs.id }).from(messengerHandoffs).where(eq(messengerHandoffs.takenInboundId, inbound.id));
    if (handoff) {
      await deps.queue.enqueue("messenger-handoff-continue", { handoffId: handoff.id }, { singletonKey: handoff.id });
      // Перешёл из веб-чата — пришёл по ссылке, как все: в группу Senler бота
      const [passage] = await deps.db.select({ id: passages.id, leadMagnetId: passages.leadMagnetId }).from(passages).where(eq(passages.id, inbound.passageId));
      if (passage) await queueSenlerSubscribe(deps, inbound.botId, passage);
      return;
    }
  }

  if (inbound.startedPassage && inbound.passageId) {
    const [passage] = await deps.db.select().from(passages).where(eq(passages.id, inbound.passageId));
    const snapshot = passage && (await getVersion(deps.db, passage.snapshotId));
    const text = snapshot ? firstMessageText(snapshot.settings, privacyPolicyUrl) : "";
    if (text)
      await enqueueOutbound(deps, {
        botId: inbound.botId,
        personId: inbound.personId,
        kind: "consultant",
        passageId: inbound.passageId,
        text: await tagPassageText(deps.db, inbound.passageId, text),
        idempotencyKey: `first:${inbound.passageId}`,
      });
    // Начало — момент решения (часы приложения): повтор задачи после сбоя закрепления не сдвигает начало программы
    if (passage) await pinConversation(deps, passage, inbound.processedAt ?? deps.clock.now());
    if (passage && inbound.kind === "message" && inbound.startCode && passage.entryLinkId) await queueSenlerSubscribe(deps, inbound.botId, passage);
    // Ход — после первого сообщения и закрепления: консультант видит своё приветствие и следом текст человека
    if (passage && !inbound.answeredAt) await deps.queue.enqueue("inbound-turn", { passageId: passage.id }, { singletonKey: passage.id });
    return;
  }

  if (inbound.menu) {
    const menu = await buildMenu(deps.db, inbound.botId);
    if (menu)
      await enqueueOutbound(deps, {
        botId: inbound.botId,
        personId: inbound.personId,
        kind: "menu",
        ...menu,
        idempotencyKey: `menu:${inbound.id}`,
      });
    return;
  }

  if (inbound.repeatLastMessage) {
    await repeatLastMessage(deps, inbound, inbound.personId);
    return;
  }

  if (inbound.autoreply) {
    const [bot] = await deps.db.select({ autoreplyText: bots.autoreplyText }).from(bots).where(eq(bots.id, inbound.botId));
    await enqueueOutbound(deps, {
      botId: inbound.botId,
      personId: inbound.personId,
      kind: "autoreply",
      text: bot ? autoreplyTextOf(bot) : AUTOREPLY_TEXT,
      idempotencyKey: `autoreply:${inbound.id}`,
    });
    return;
  }

  // Сообщение — консультанту сразу: окно тишины пачки SDK склеит его с соседними в один ход
  if (inbound.route === "passage" && inbound.passageId && !inbound.answeredAt)
    await deps.queue.enqueue("inbound-turn", { passageId: inbound.passageId }, { singletonKey: inbound.passageId });
}

/** Сколько повторять разбор входящего, пока Senler не отвечает, «подписчик ли» человек. Повторы очереди — около 5 минут. */
const SENLER_PATIENCE_MS = 4 * 60_000;

/**
 * Пишет без ссылки незнакомый нам человек (ни одного прохождения на этом боте), а Senler знает его как активного
 * подписчика — бот молчит, с ним работают рассылки Senler. Бот без Senler или с отказывающим ключом — `false`.
 */
async function writesAsSenlerSubscriber(deps: RouterDependencies, inboundMessageId: string): Promise<boolean> {
  if (!deps.senler) return false;
  const [inbound] = await deps.db.select().from(inboundMessages).where(eq(inboundMessages.id, inboundMessageId));
  if (!inbound || inbound.processedAt || inbound.kind !== "message" || inbound.startCode) return false;
  const [connected] = await deps.db.select({ botId: senlerConnections.botId }).from(senlerConnections).where(eq(senlerConnections.botId, inbound.botId));
  if (!connected) return false;
  // Наш человек — проходил лидмагнит этого бота (по ссылке, кнопке или по умолчанию): всё как без Senler, Senler не спрашиваем
  const [ours] = await deps.db
    .select({ id: passages.id })
    .from(passages)
    .innerJoin(people, eq(people.id, passages.personId))
    .where(and(eq(people.botId, inbound.botId), eq(people.externalUserId, inbound.externalUserId)))
    .limit(1);
  if (ours) return false;
  try {
    return (await senlerSubscription({ db: deps.db, cipher: deps.cipher, api: deps.senler }, inbound.botId, inbound.externalUserId)) === "subscriber";
  } catch (error) {
    if (!(error instanceof SenlerError && error.kind === "unavailable")) throw error;
    // Senler не ответил: задача падает и повторяется очередью. Не ответил и за отведённое время — человек получает
    // ответ, как без Senler: молчать новичку из-за сбоя Senler нельзя, это потерянный лид
    if (deps.clock.now().getTime() - inbound.receivedAt.getTime() < SENLER_PATIENCE_MS) throw error;
    await recordSenlerError(deps.db, inbound.botId, "Senler долго не отвечал: бот ответил новому человеку, не проверив, подписчик ли он");
    return false;
  }
}

/** Концы сценариев из решения. Повтор после сбоя не закончит разговор, который с тех пор снова идёт. */
async function endFlows(deps: RouterDependencies, ends: FlowEndInput[]): Promise<void> {
  for (const end of ends) {
    const [passage] = await deps.db.select({ status: passages.status }).from(passages).where(eq(passages.chatId, end.chatId));
    if (passage?.status !== "active") await deps.flow.end(end);
  }
}

/**
 * Повтор последнего доставленного сообщения идущего разговора: текст, картинка, кнопки и ролик как были.
 * Ещё ничего не ушло — оно в пути (после перехода из веб-чата веб-сообщения в мессенджер не повторяются).
 */
async function repeatLastMessage(deps: RouterDependencies, inbound: InboundRow, personId: string): Promise<void> {
  const otherWebBots = deps.db.select({ id: bots.id }).from(bots).where(and(eq(bots.channel, "web"), ne(bots.id, inbound.botId)));
  const [last] = await deps.db
    .select({ message: outboundMessages })
    .from(outboundMessages)
    .innerJoin(passages, eq(passages.id, outboundMessages.passageId))
    .where(and(eq(passages.personId, personId), eq(passages.status, "active"), eq(outboundMessages.status, "sent"), notInArray(outboundMessages.botId, otherWebBots)))
    .orderBy(desc(outboundMessages.sentAt), desc(outboundMessages.createdAt))
    .limit(1);
  if (!last) return;
  const { message } = last;
  await enqueueOutbound(deps, {
    botId: inbound.botId,
    personId,
    kind: "system",
    passageId: message.passageId!,
    text: message.text,
    ...(message.imagePath && { imagePath: message.imagePath }),
    ...(message.buttons && { buttons: message.buttons }),
    ...(message.video && { video: message.video }),
    ...(message.quickReplies?.length && { quickReplies: message.quickReplies }),
    followUps: message.followUps,
    idempotencyKey: `repeat:${inbound.id}`,
  });
}

/**
 * Разговор — за сценарием своего снимка с первой минуты: тишина считается от первого сообщения. Время — по часам
 * приложения (время записи прохождения в базе — настоящее, а часы подменяют тесты и eval). Повтор ничего не меняет.
 * Временный сбой уходит наверх: очередь повторит задачу, иначе молчащий человек остался бы без касаний и смены дней.
 * Закрепление, доведённое подмётчиком позже, считает тишину от себя: первое сообщение уходит сейчас, касание сразу за ним некстати.
 */
async function pinConversation(deps: RouterDependencies, passage: PassageRow, startedAt: Date): Promise<void> {
  const loaded = await loadLeadMagnetFlow(deps.db, passage.chatId);
  if (!loaded) return;
  try {
    await deps.flow.adopt({ ownerId: chatOwnerOf(passage), chatId: passage.chatId, ...loaded, startedAt, lastAgentAt: deps.clock.now() });
  } catch (error) {
    if (!isFlowProblem(error)) throw error;
    // Сценарий снимка с ошибкой — повтор не поможет: разговор идёт без сценария, первый ход попробует закрепить его снова
    console.error(`Разговор ${passage.id} не закреплён за сценарием:`, error.message);
  }
}

/** Отказ SDK закрепить чат из-за самого сценария (ошибки, нет состояния): такие он начинает с «[сценарий]». */
function isFlowProblem(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("[сценарий]");
}

async function answerButton(deps: RouterDependencies, inbound: InboundRow): Promise<void> {
  if (!inbound.callbackId) return;
  const found = await findBotWithCredentials(deps.db, deps.cipher, inbound.botId);
  const adapter = found && deps.adapters[found.bot.channel];
  try {
    if (found && adapter?.answerButton) await adapter.answerButton(found.credentials, inbound.callbackId);
  } catch (error) {
    // Не подтвердили нажатие — у человека покрутятся «часики»; разговор от этого не страдает
    console.error("Не удалось подтвердить нажатие кнопки:", error instanceof Error ? error.message : error);
  }
}
