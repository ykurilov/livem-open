import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../tests/integration/db-helper";
import { createLiveDialogKit, DEFAULT_CONSULTANT_REPLY, KIT_CIPHER, type LiveDialogKit } from "../../../tests/integration/live-dialog-kit";
import type { ScriptedCall } from "../platform/scripted-model";
import { requeueAfterBotRepair } from "../channels/outbound";
import { bots } from "../channels/schema";
import { passages } from "../conversations/schema";
import { inboxThreads } from "../inbox/schema";
import { people } from "../people/schema";
import { listCallBookings } from "./bookings";
import { cancelCallByExpert } from "./cabinet";
import { saveCallWindow, updateCallCalendar } from "./calendar";
import { CALL_NOTICE_CONNECTED_TEXT, disconnectCallNoticeBot, listCallNoticeBots, queueCallNotices, sendCallReminder, startCallNoticeConnect } from "./notices";
import { callBookings, callNotices } from "./schema";
import { CALL_BOOKED_EVENT } from "./setting";

const EXPERT = "expert-account";
const PERSON = "person-1";
const LINK = "https://meet.test/expert";

let database: TestDatabase;
let kit: LiveDialogKit;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.drop();
});

const toolOutput = (call: ScriptedCall) => (call.lastToolResult as { value?: { slots?: Array<{ start: string }> } } | undefined)?.value;

/** Модель записывает на первое свободное время, переносит на второе и отменяет — по словам человека. */
function bookingReply(call: ScriptedCall) {
  const text = call.lastUserText;
  if (!call.toolNames.includes("book_call")) return { text: DEFAULT_CONSULTANT_REPLY };
  if (text.includes("отмените")) return call.lastToolResult === undefined ? { toolCalls: [{ toolName: "change_call", input: { action: "cancel" } }] } : { text: "Отменил." };
  if (!text.includes("созвон") && !text.includes("перенесите")) return { text: DEFAULT_CONSULTANT_REPLY };
  if (call.lastToolResult === undefined) return { toolCalls: [{ toolName: "call_free_times", input: {} }] };
  const slots = toolOutput(call)?.slots;
  if (!slots) return { text: "Готово." };
  return text.includes("перенесите")
    ? // Своё время в свободных не значится: первое свободное — уже другое
      { toolCalls: [{ toolName: "change_call", input: { action: "reschedule", start: slots[0]!.start } }] }
    : { toolCalls: [{ toolName: "book_call", input: { start: slots[0]!.start } }] };
}

async function connectExpert() {
  const { link } = await startCallNoticeConnect(kit.db, kit.dialogAdapters, kit.bot.id);
  const code = new URL(link).searchParams.get("start")!;
  await kit.send(EXPERT, `/start ${code}`, { startCode: code });
  await kit.runDue();
}

async function publishWithBooking() {
  return kit.publish(
    {
      stages: [
        { id: "start", name: "Знакомство", instruction: "Узнай задачу.", transitionCondition: "", startDay: null, isSale: false },
        { id: "booked", name: "Записан", instruction: "Человек записан.", transitionCondition: "", startDay: null, isSale: false },
      ],
      callBooking: { enabled: true, when: "Когда человек хочет обсудить задачу", about: "", meetingLink: LINK },
    },
    (flow) => ({
      ...flow,
      states: flow.states.map((state) =>
        state.id === "start" ? { ...state, exits: [...state.exits, { id: "start_booked", when: { type: "event", event: "app", name: CALL_BOOKED_EVENT }, to: "booked" }] } : state,
      ),
    }) as typeof flow,
  );
}

const textsToExpert = () => kit.textsTo(EXPERT);
const MINUTE_MS = 60_000;
const reminderTexts = () => kit.textsTo(PERSON).filter((text) => text.startsWith("Напоминаю"));

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await database.pool.query("delete from app.call_notices; delete from app.call_notify_bots; delete from app.call_bookings; delete from app.call_windows; delete from app.call_calendar");
  kit = await createLiveDialogKit(database, { start: new Date("2026-11-19T09:00:00Z") });
  kit.reply = bookingReply;
  const now = kit.clock.now();
  await updateCallCalendar(kit.db, { timeZone: "Europe/Moscow", callMinutes: 30 }, { now, confirm: true });
  // пт, 20 ноября, 10:00–12:00 по Москве
  await saveCallWindow(kit.db, { date: "2026-11-20", startTime: "10:00", endTime: "12:00", weekly: false }, { now, confirm: true });
});

describe("уведомления эксперту через его бота", () => {
  it("«Старт» по ссылке «Подключить» привязывает аккаунт эксперта: он не становится человеком, ссылка одноразовая", async () => {
    expect((await listCallNoticeBots(kit.db)).find((bot) => bot.botId === kit.bot.id)?.state).toBe("off");
    const { link } = await startCallNoticeConnect(kit.db, kit.dialogAdapters, kit.bot.id);
    expect((await listCallNoticeBots(kit.db)).find((bot) => bot.botId === kit.bot.id)?.state).toBe("waiting");
    const code = new URL(link).searchParams.get("start")!;
    await kit.send(EXPERT, `/start ${code}`, { startCode: code });
    await kit.runDue();

    expect(textsToExpert()).toEqual([CALL_NOTICE_CONNECTED_TEXT]);
    expect(await kit.personOf(EXPERT)).toBeUndefined();
    expect((await listCallNoticeBots(kit.db)).find((bot) => bot.botId === kit.bot.id)?.state).toBe("connected");

    // Второй раз тот же код — уже не подключение
    await kit.send("someone-else", `/start ${code}`, { startCode: code });
    await kit.runDue();
    expect(kit.textsTo("someone-else")).not.toContain(CALL_NOTICE_CONNECTED_TEXT);
  });

  it("запись в разговоре: событие сценария, уведомление эксперту, напоминание человеку за час со ссылкой", async () => {
    await connectExpert();
    const { code, leadMagnetId } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();

    const [booking] = await listCallBookings(kit.db, { now: kit.clock.now() });
    expect(booking).toMatchObject({ status: "booked", leadMagnetId, meetingLink: LINK, personId: (await kit.personOf(PERSON))!.id, testChatId: null });
    expect(booking!.startsAt.toISOString()).toBe("2026-11-20T07:00:00.000Z");
    expect(textsToExpert().at(-1)).toMatch(/Новая запись на созвон: Человек person-1, пт, 20 ноября, 10:00–10:30 \(UTC\+3\)/);

    // Событие «записался» — переход в начале следующего хода
    await kit.send(PERSON, "Спасибо");
    await kit.runDue();
    const [passage] = await kit.passagesOf(PERSON);
    expect((await kit.dialog.flow.readRun(passage!.personId, passage!.chatId))?.state).toBe("booked");

    // Часы — к напоминанию: за час до созвона, один раз
    const before = kit.textsTo(PERSON).length;
    kit.clock.set(new Date("2026-11-20T05:59:00Z"));
    await kit.runDue();
    expect(kit.textsTo(PERSON)).toHaveLength(before);
    await kit.drain();
    const reminders = kit.textsTo(PERSON).slice(before);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain("10:00 (UTC+3)");
    expect(reminders[0]).toContain(LINK);
    // Напоминание о созвоне — служебное сообщение бота: дневной потолок сообщений первым у сценария оно не тратит
    const { rows } = await database.pool.query("select kind from app.outbound_messages where text like 'Напоминаю%'");
    expect(rows).toEqual([{ kind: "system" }]);
  });

  it("перенос и отмена человеком — уведомления эксперту; напоминание только о действующей записи", async () => {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue();
    expect(textsToExpert().at(-1)).toMatch(/Перенос созвона: .*было пт, 20 ноября, 10:00–10:30.*стало пт, 20 ноября, 10:30–11:00/);

    await kit.send(PERSON, "отмените созвон");
    await kit.runDue();
    expect(textsToExpert().at(-1)).toMatch(/Отмена созвона: .*10:30–11:00/);

    const before = kit.textsTo(PERSON).length;
    await kit.drain();
    expect(kit.textsTo(PERSON).slice(before).filter((text) => text.includes("Напоминаю"))).toEqual([]);
  });

  it("отмена экспертом — уведомление с пометкой; отключённый или удалённый бот не шлёт", async () => {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    const [booking] = await listCallBookings(kit.db, { now: kit.clock.now() });

    expect(await cancelCallByExpert({ db: kit.db, queue: kit.queue, clock: kit.clock }, booking!.id, { tellPerson: false })).toBe(true);
    await kit.runDue();
    expect(textsToExpert().at(-1)).toContain("(отменили вы)");
    // Второй раз отменять нечего
    expect(await cancelCallByExpert({ db: kit.db, queue: kit.queue, clock: kit.clock }, booking!.id, { tellPerson: false })).toBe(false);
    const cancelled = (await listCallBookings(kit.db, { now: kit.clock.now() })).find((row) => row.id === booking!.id)!;

    const sentBefore = textsToExpert().length;
    await disconnectCallNoticeBot(kit.db, kit.bot.id);
    await queueCallNotices({ db: kit.db, queue: kit.queue, clock: kit.clock }, { kind: "booked", booking: cancelled! });
    await kit.runDue();
    expect(textsToExpert()).toHaveLength(sentBefore);

    await connectExpert();
    await kit.db.update(bots).set({ deletedAt: kit.clock.now() }).where(eq(bots.id, kit.bot.id));
    await queueCallNotices({ db: kit.db, queue: kit.queue, clock: kit.clock }, { kind: "rescheduled", booking: cancelled!, previous: cancelled! });
    await kit.runDue();
    expect(textsToExpert().filter((text) => text.startsWith("Перенос"))).toEqual([]);
  });

  it("эксперт остановил бота — уведомление не дошло, в блоке видно, что подключить заново", async () => {
    await connectExpert();
    kit.channel.blockUser(EXPERT);
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    const { rows } = await database.pool.query("select status from app.call_notices");
    expect(rows).toEqual([{ status: "failed" }]);
    expect((await listCallNoticeBots(kit.db)).find((bot) => bot.botId === kit.bot.id)?.failure).toMatch(/Подключить/);
  });
});

describe("последствия записи не теряются", () => {
  async function startDialog() {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
  }

  async function sweepLater() {
    kit.clock.set(new Date(kit.clock.now().getTime() + 2 * MINUTE_MS));
    await kit.dialog.sweepStuck();
    await kit.runDue();
  }

  it("событие сценария упало — эксперт всё равно получает уведомление, человек — напоминание", async () => {
    await startDialog();
    vi.spyOn(kit.dialog.flow, "signal").mockRejectedValue(new Error("Сценарий недоступен"));
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    expect(textsToExpert().at(-1)).toMatch(/^Новая запись на созвон/);

    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    await kit.drain();
    expect(reminderTexts()).toHaveLength(1);
  });

  it("очередь упала в момент записи — подмётчик доводит уведомление эксперту и напоминание человеку", async () => {
    await startDialog();
    const enqueue = kit.queue.enqueue.bind(kit.queue);
    vi.spyOn(kit.queue, "enqueue").mockImplementation((async (name, payload, options) => {
      if (name === "call-notice-send" || name === "call-reminder") throw new Error("Очередь недоступна");
      return enqueue(name, payload, options);
    }) as typeof kit.queue.enqueue);
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    expect(textsToExpert().filter((text) => text.startsWith("Новая запись"))).toEqual([]);
    vi.restoreAllMocks();

    await sweepLater();
    expect(textsToExpert().filter((text) => text.startsWith("Новая запись"))).toHaveLength(1);
    // Повторный проход ничего не задваивает
    await sweepLater();
    expect(textsToExpert().filter((text) => text.startsWith("Новая запись"))).toHaveLength(1);

    // Задачи напоминания нет: подмётчик ставит его, когда подошло время
    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    await sweepLater();
    await kit.drain();
    expect(reminderTexts()).toHaveLength(1);
    await sweepLater();
    expect(reminderTexts()).toHaveLength(1);
  });

  it("всё после записи упало (уведомление не записано, событие не дошло) — подмётчик доводит, один раз", async () => {
    await startDialog();
    const insert = kit.db.insert.bind(kit.db);
    vi.spyOn(kit.db, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
      if (table === callNotices) throw new Error("База недоступна");
      return insert(table);
    }) as typeof kit.db.insert);
    vi.spyOn(kit.dialog.flow, "signal").mockRejectedValue(new Error("Сценарий недоступен"));
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    expect(textsToExpert().filter((text) => text.startsWith("Новая запись"))).toEqual([]);
    vi.restoreAllMocks();

    const signal = vi.spyOn(kit.dialog.flow, "signal");
    await sweepLater();
    await sweepLater();
    expect(textsToExpert().filter((text) => text.startsWith("Новая запись"))).toHaveLength(1);
    expect(signal.mock.calls.filter(([input]) => input.name === CALL_BOOKED_EVENT)).toHaveLength(1);

    await kit.send(PERSON, "Спасибо");
    await kit.runDue();
    const [passage] = await kit.passagesOf(PERSON);
    expect((await kit.dialog.flow.readRun(passage!.personId, passage!.chatId))?.state).toBe("booked");
  });

  it("напоминание ждало паузы мессенджера, а человек перенёс созвон — старое время не уходит", async () => {
    await startDialog();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();

    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    kit.channel.failNext({ ok: false, reason: "rate_limited", retryAfterMs: 60_000 });
    await kit.runDue();
    expect(reminderTexts()).toEqual([]);

    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue();
    await kit.drain();
    expect(reminderTexts().filter((text) => text.includes("10:00 (UTC+3)"))).toEqual([]);
  });

  it("записался незадолго до времени напоминания — напоминание не приходит сразу за подтверждением", async () => {
    await startDialog();
    // Записаться можно не ближе чем за час: ближайший созвон через 1 ч 15 мин
    kit.clock.set(new Date("2026-11-20T05:45:00Z"));
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    const [booking] = await listCallBookings(kit.db, { now: kit.clock.now() });
    expect(booking?.startsAt.toISOString()).toBe("2026-11-20T07:00:00.000Z");
    await kit.drain();
    await sweepLater();
    expect(reminderTexts()).toEqual([]);
  });

  it("мессенджер не дал написать первым — напоминание не ушло, эксперт узнаёт об этом в боте и в «Записях»", async () => {
    await startDialog();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();

    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    kit.channel.failNext({ ok: false, reason: "reply_window_closed" });
    await kit.drain();
    expect(reminderTexts()).toEqual([]);

    await sweepLater();
    const notices = textsToExpert().filter((text) => text.startsWith("Напоминание о созвоне не дошло"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/Человек person-1, пт, 20 ноября, 10:00–10:30/);
    expect(notices[0]).toMatch(/не даёт боту писать первым/);
    await sweepLater();
    expect(textsToExpert().filter((text) => text.startsWith("Напоминание о созвоне не дошло"))).toHaveLength(1);

    const [booking] = await listCallBookings(kit.db, { now: kit.clock.now() });
    expect(booking!.reminderFailure).toMatch(/не даёт боту писать первым/);
  });
});

describe("отмена экспертом — сообщение человеку", () => {
  const cabinet = () => ({ db: kit.db, queue: kit.queue, clock: kit.clock });
  const activeBooking = async () => (await listCallBookings(kit.db, { now: kit.clock.now() })).find((row) => row.status === "booked")!;

  async function bookInDialog() {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    return activeBooking();
  }

  async function sweepLater() {
    kit.clock.set(new Date(kit.clock.now().getTime() + 2 * MINUTE_MS));
    await kit.dialog.sweepStuck();
    await kit.runDue();
  }

  it("галочка без своих слов — человеку простой текст об отмене; агент видит его и записывает заново", async () => {
    const booking = await bookInDialog();
    const prompts: string[] = [];
    kit.reply = (call) => {
      prompts.push(JSON.stringify(call.options.prompt));
      return bookingReply(call);
    };

    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true, staffName: "Дмитрий" })).toBe(true);
    await kit.runDue();
    const told = kit.textsTo(PERSON).at(-1)!;
    expect(told).toContain("10:00 (UTC+3)");
    expect(told).toMatch(/отмен/);
    expect(told).toMatch(/другое время/);

    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    expect(prompts.some((prompt) => prompt.includes(JSON.stringify(told).slice(1, 40)))).toBe(true);
    expect((await activeBooking())?.startsAt.toISOString()).toBe("2026-11-20T07:00:00.000Z");
  });

  it("свои слова эксперта уходят как есть; галочка снята — человеку ничего", async () => {
    const booking = await bookInDialog();
    await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true, text: "  Простите, заболел. Давайте выберем другой день?  " });
    await kit.runDue();
    expect(kit.textsTo(PERSON).at(-1)).toBe("Простите, заболел. Давайте выберем другой день?");

    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    const again = await activeBooking();
    const before = kit.textsTo(PERSON).length;
    await cancelCallByExpert(cabinet(), again.id, { tellPerson: false, text: "Не уйдёт" });
    await kit.runDue();
    expect(kit.textsTo(PERSON)).toHaveLength(before);
  });

  it("очередь упала при отмене — сообщение доводит подмётчик, один раз", async () => {
    const booking = await bookInDialog();
    const enqueue = kit.queue.enqueue.bind(kit.queue);
    vi.spyOn(kit.queue, "enqueue").mockImplementation((async (name, payload, options) => {
      if (name === "outbound-send") throw new Error("Очередь недоступна");
      return enqueue(name, payload, options);
    }) as typeof kit.queue.enqueue);
    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true, text: "Созвон отменён" })).toBe(true);
    vi.restoreAllMocks();
    await kit.runDue();
    expect(kit.textsTo(PERSON).filter((text) => text === "Созвон отменён")).toEqual([]);

    await sweepLater();
    expect(kit.textsTo(PERSON).filter((text) => text === "Созвон отменён")).toHaveLength(1);
    await sweepLater();
    expect(kit.textsTo(PERSON).filter((text) => text === "Созвон отменён")).toHaveLength(1);
  });

  it("сообщение об отмене не дошло — эксперт узнаёт в боте и в «Записях»", async () => {
    const booking = await bookInDialog();
    kit.channel.blockUser(PERSON);
    await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true });
    await kit.runDue();

    await sweepLater();
    const alerts = textsToExpert().filter((text) => text.startsWith("Сообщение об отмене созвона не дошло"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/Человек person-1, пт, 20 ноября, 10:00–10:30/);
    await sweepLater();
    expect(textsToExpert().filter((text) => text.startsWith("Сообщение об отмене созвона не дошло"))).toHaveLength(1);

    const row = (await listCallBookings(kit.db, { now: kit.clock.now() })).find((item) => item.id === booking.id)!;
    expect(row.cancelMessageFailure).toMatch(/остановил бота/);
  });

  it("человек перешёл из веб-чата в мессенджер, пока отмена ждала отправки, — отмена приходит в мессенджер (аудит 20, J)", async () => {
    const booking = await bookInDialog();
    const person = (await kit.personOf(PERSON))!;
    // Человек записался в веб-чате: его бот — веб-бот
    const [web] = await kit.db
      .insert(bots)
      .values({ channel: "web", title: "Веб-чат", externalId: `web-chat-${person.id}`, username: "web", tokenEncrypted: KIT_CIPHER.encrypt("web"), webhookSecret: `web-${person.id}` })
      .returning();
    await kit.db.update(people).set({ botId: web!.id }).where(eq(people.id, person.id));
    await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true, text: "Созвон отменён, выберите другое время" });
    // До отправки человек нажал «Старт» в мессенджере — теперь пишет оттуда
    await kit.db.update(people).set({ botId: kit.bot.id }).where(eq(people.id, person.id));
    await kit.runDue();
    expect(kit.textsTo(PERSON).filter((text) => text === "Созвон отменён, выберите другое время")).toHaveLength(1);
  });
});

describe("находки аудита 19: отмена экспертом — не ответ из «Входящих»", () => {
  const cabinet = () => ({ db: kit.db, queue: kit.queue, clock: kit.clock });

  async function bookInDialog() {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    return (await listCallBookings(kit.db, { now: kit.clock.now() })).find((row) => row.status === "booked")!;
  }

  it("разговор брошен, эксперт отменил созвон — ответ человека идёт консультанту, а не во «Входящие»", async () => {
    const booking = await bookInDialog();
    const [passage] = await kit.passagesOf(PERSON);
    await kit.db.update(passages).set({ status: "not_completed", endedAt: kit.clock.now() }).where(eq(passages.id, passage!.id));
    kit.clock.set(new Date(kit.clock.now().getTime() + 10 * MINUTE_MS));

    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true, staffName: "Дмитрий" })).toBe(true);
    await kit.runDue();
    await kit.send(PERSON, "Хорошо, а когда можно?");
    await kit.runDue();

    expect((await kit.inboundOf(PERSON)).at(-1)).toMatchObject({ route: "passage" });
  });

  it("созвон уже прошёл — отмена из открытой вкладки «Записи» не проходит, человеку ничего не уходит", async () => {
    const booking = await bookInDialog();
    kit.clock.set(new Date(booking.endsAt.getTime() + MINUTE_MS));
    const before = kit.textsTo(PERSON).length;

    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true })).toBe(false);
    await kit.runDue();

    expect(kit.textsTo(PERSON)).toHaveLength(before);
    expect((await listCallBookings(kit.db, { now: kit.clock.now(), pastDays: 1 })).find((row) => row.id === booking.id)?.status).toBe("booked");
  });

  it("сообщение об отмене не дошло — во «Входящих» нет ложного «Ваш ответ не ушёл»", async () => {
    const booking = await bookInDialog();
    kit.channel.blockUser(PERSON);
    await cancelCallByExpert(cabinet(), booking.id, { tellPerson: true });
    await kit.runDue();

    const person = await kit.personOf(PERSON);
    expect(await kit.db.select().from(inboxThreads).where(eq(inboxThreads.personId, person!.id))).toEqual([]);
  });
});

describe("находки аудита 18: старое время и отменённая запись не доходят", () => {
  const cabinet = () => ({ db: kit.db, queue: kit.queue, clock: kit.clock });
  const bookingRows = async () => (await database.pool.query("select id, status, effects_pending from app.call_bookings order by created_at")).rows;
  const newBookingNotices = () => textsToExpert().filter((text) => text.startsWith("Новая запись"));
  const bookedSignals = (signal: { mock: { calls: Array<[{ name: string }]> } }) => signal.mock.calls.filter(([input]) => input.name === CALL_BOOKED_EVENT);

  /** Первый сигнал «записался» не доходит до сценария, остальные сигналы — как обычно. */
  function failBookedSignalOnce() {
    const signal = kit.dialog.flow.signal.bind(kit.dialog.flow);
    let failed = false;
    vi.spyOn(kit.dialog.flow, "signal").mockImplementation(async (input) => {
      if (input.name !== CALL_BOOKED_EVENT || failed) return signal(input);
      failed = true;
      throw new Error("Сценарий недоступен");
    });
  }

  async function bookInDialog() {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    return (await listCallBookings(kit.db, { now: kit.clock.now() })).find((row) => row.status === "booked")!;
  }

  async function sweepLater() {
    kit.clock.set(new Date(kit.clock.now().getTime() + 2 * MINUTE_MS));
    await kit.dialog.sweepStuck();
    await kit.runDue();
  }

  /** Время напоминания: оно записано, а бот сломан — ждёт починки. */
  async function reminderAwaitsBotRepair() {
    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    await kit.runDue("outbound-send");
    const { rowCount } = await database.pool.query(
      "update app.outbound_messages set status = 'failed', awaits_bot_repair = true, created_at = now() where idempotency_key like 'call-reminder:%' and status = 'queued'",
    );
    expect(rowCount).toBe(1);
  }

  it("напоминание ждало починки бота, эксперт отменил созвон — после починки оно не уходит", async () => {
    const booking = await bookInDialog();
    await reminderAwaitsBotRepair();
    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: false })).toBe(true);
    await requeueAfterBotRepair({ db: kit.db, queue: kit.queue }, kit.bot.id);
    await kit.drain();
    expect(reminderTexts()).toEqual([]);
  });

  it("напоминание ждало починки бота, человек перенёс созвон — старое время после починки не уходит", async () => {
    await bookInDialog();
    await reminderAwaitsBotRepair();
    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue();
    await requeueAfterBotRepair({ db: kit.db, queue: kit.queue }, kit.bot.id);
    await kit.drain();
    expect(reminderTexts().filter((text) => text.includes("10:00 (UTC+3)"))).toEqual([]);
  });

  it("бота починили, когда созвон уже начался, — напоминание не уходит, тревоги «не дошло» нет", async () => {
    await bookInDialog();
    await reminderAwaitsBotRepair();
    kit.clock.set(new Date("2026-11-20T07:05:00Z"));
    await requeueAfterBotRepair({ db: kit.db, queue: kit.queue }, kit.bot.id);
    await kit.drain();
    await sweepLater();
    expect(reminderTexts()).toEqual([]);
    expect(textsToExpert().filter((text) => text.startsWith("Напоминание о созвоне не дошло"))).toEqual([]);
  });

  it("процесс упал, когда событие «записался» уже взято, а сигнал не дошёл, — событие доводит подмётчик, один раз", async () => {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    // Сигнал сценария «падает вместе с процессом»: после него ни одна запись в call_bookings уже не проходит
    let crashed = false;
    const signalAsIs = kit.dialog.flow.signal.bind(kit.dialog.flow);
    vi.spyOn(kit.dialog.flow, "signal").mockImplementation(async (input) => {
      if (input.name !== CALL_BOOKED_EVENT) return signalAsIs(input);
      crashed = true;
      throw new Error("Процесс упал");
    });
    const update = kit.db.update.bind(kit.db);
    vi.spyOn(kit.db, "update").mockImplementation(((table: Parameters<typeof update>[0]) => {
      if (crashed && table === callBookings) throw new Error("Процесс упал");
      return update(table);
    }) as typeof kit.db.update);
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    vi.restoreAllMocks();
    expect(crashed).toBe(true);
    expect((await bookingRows())[0]!.effects_pending).toContain("event");

    // Отметка «взято» свежая — подмётчик ждёт; устарела — берёт сам
    const signal = vi.spyOn(kit.dialog.flow, "signal");
    await sweepLater();
    expect(bookedSignals(signal)).toEqual([]);
    await database.pool.query("update app.call_bookings set event_claimed_at = now() - interval '1 hour' where event_claimed_at is not null");
    await sweepLater();
    await sweepLater();
    expect(bookedSignals(signal)).toHaveLength(1);
    await kit.send(PERSON, "Спасибо");
    await kit.runDue();
    const [passage] = await kit.passagesOf(PERSON);
    expect((await kit.dialog.flow.readRun(passage!.personId, passage!.chatId))?.state).toBe("booked");
  });

  it("событие «записался» не дошло, а эксперт отменил запись — подмётчик его не шлёт", async () => {
    failBookedSignalOnce();
    const booking = await bookInDialog();
    vi.restoreAllMocks();
    expect((await bookingRows())[0]!.effects_pending).toContain("event");
    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: false })).toBe(true);
    await kit.runDue();
    const signal = vi.spyOn(kit.dialog.flow, "signal");
    await sweepLater();
    await sweepLater();
    expect(bookedSignals(signal)).toEqual([]);
  });

  it("уведомление о записи не поставилось, а человек перенёс — эксперт не получает «Новая запись» на старое время", async () => {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    const enqueue = kit.queue.enqueue.bind(kit.queue);
    vi.spyOn(kit.queue, "enqueue").mockImplementation((async (name, payload, options) => {
      if (name === "call-notice-send") throw new Error("Очередь недоступна");
      return enqueue(name, payload, options);
    }) as typeof kit.queue.enqueue);
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue();
    vi.restoreAllMocks();
    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue();
    await sweepLater();
    await sweepLater();
    expect(newBookingNotices()).toEqual([]);
    expect(textsToExpert().filter((text) => text.startsWith("Перенос созвона"))).toHaveLength(1);
  });

  it("событие «записался» не дошло, человек перенёс — событие переходит к новой записи", async () => {
    failBookedSignalOnce();
    await bookInDialog();
    expect((await bookingRows())[0]!.effects_pending).toContain("event");
    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue();
    const [previous, current] = await bookingRows();
    expect(previous!.effects_pending).toBeNull();
    expect(current!.effects_pending ?? []).not.toContain("event");
    await kit.send(PERSON, "Спасибо");
    await kit.runDue();
    const [passage] = await kit.passagesOf(PERSON);
    expect((await kit.dialog.flow.readRun(passage!.personId, passage!.chatId))?.state).toBe("booked");
  });

  it("уведомление о записи ещё в очереди, а человек перенёс — уходит только «Перенос»", async () => {
    await connectExpert();
    const { code } = await publishWithBooking();
    await kit.send(PERSON, "/start", { startCode: code });
    await kit.drain();
    await kit.send(PERSON, "Хочу на созвон");
    await kit.runDue("call-notice-send");
    await kit.send(PERSON, "перенесите, пожалуйста");
    await kit.runDue("call-notice-send");
    await kit.drain();
    expect(newBookingNotices()).toEqual([]);
    expect(textsToExpert().filter((text) => text.startsWith("Перенос созвона"))).toHaveLength(1);
  });

  it("эксперт отменяет созвон, пока задача напоминания его читает, — напоминание не записывается", async () => {
    const booking = await bookInDialog();
    kit.clock.set(new Date("2026-11-20T06:00:00Z"));
    const cancel = await database.pool.connect();
    try {
      await cancel.query("begin");
      await cancel.query("select id from app.call_bookings where id = $1 for update", [booking.id]);
      await cancel.query("update app.call_bookings set status = 'cancelled', cancelled_by = 'expert', cancelled_at = now() where id = $1", [booking.id]);
      const reminding = sendCallReminder({ db: kit.db, queue: kit.queue, clock: kit.clock }, booking.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await cancel.query("commit");
      await reminding;
    } finally {
      cancel.release();
    }
    const { rows } = await database.pool.query("select status from app.outbound_messages where idempotency_key = $1", [`call-reminder:${booking.id}`]);
    expect(rows).toEqual([]);
    await kit.drain();
    expect(reminderTexts()).toEqual([]);
  });

  it("уведомление об отмене экспертом не записалось — его доводит подмётчик, один раз", async () => {
    const booking = await bookInDialog();
    const insert = kit.db.insert.bind(kit.db);
    vi.spyOn(kit.db, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
      if (table === callNotices) throw new Error("База недоступна");
      return insert(table);
    }) as typeof kit.db.insert);
    expect(await cancelCallByExpert(cabinet(), booking.id, { tellPerson: false })).toBe(true);
    vi.restoreAllMocks();
    await kit.runDue();
    expect(textsToExpert().filter((text) => text.includes("(отменили вы)"))).toEqual([]);

    await sweepLater();
    await sweepLater();
    expect(textsToExpert().filter((text) => text.includes("(отменили вы)"))).toHaveLength(1);
  });
});
