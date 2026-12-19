import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../tests/integration/db-helper";
import { BASE_SETTINGS, createLiveDialogKit, DEFAULT_CONSULTANT_REPLY, type LiveDialogKit } from "../../../tests/integration/live-dialog-kit";
import { bots } from "../channels/schema";
import { getVersion, newProgramSettings } from "../lead-magnets";
import { countRecipients } from "../mailings";
import { people } from "../people/schema";
import { programStartDate } from "../program";
import { updateSettings } from "../platform/settings";
import { AUTOREPLY_TEXT } from "./router";
import { passages, type PassageStatus } from "./schema";

const POLICY_URL = "https://example.com/privacy";
const DAY = 24 * 60 * 60_000;

let database: TestDatabase;
let kit: LiveDialogKit;
let person: string;

beforeAll(async () => {
  database = await createTestDatabase();
  await updateSettings(database.db, { privacyPolicyUrl: POLICY_URL });
});

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  kit = await createLiveDialogKit(database);
  person = `user-${randomUUID().slice(0, 8)}`;
});

async function start(code: string) {
  await kit.send(person, `/start ${code}`, { startCode: code });
  await kit.drain();
}

async function say(text: string) {
  await kit.send(person, text);
  await kit.drain();
}

describe("маршрутизация входящих", () => {
  it("код ссылки — прохождение на снимке этого лидмагнита и первое сообщение со ссылкой на политику", async () => {
    const lead = await kit.publish({ firstMessage: "Здравствуйте! Что у вас за бизнес?" });
    await start(lead.code);

    const [passage] = await kit.passagesOf(person);
    expect(passage).toMatchObject({ leadMagnetId: lead.leadMagnetId, snapshotId: lead.snapshotId, status: "active" });
    expect((await getVersion(database.db, lead.snapshotId))?.isSnapshot).toBe(true);

    const [first] = kit.textsTo(person);
    expect(kit.textsTo(person)).toHaveLength(1);
    expect(first).toContain("Здравствуйте! Что у вас за бизнес?");
    expect(first).toContain(POLICY_URL);
    expect(kit.calls).toHaveLength(0);

    const person_ = await kit.personOf(person);
    expect(person_).toMatchObject({ channel: "telegram", botId: kit.bot.id, displayName: `Человек ${person}` });
  });

  it("сообщение после завершения — автоответ без модели, раз в сутки, и не в день ручного ответа", async () => {
    const lead = await kit.publish();
    await start(lead.code);
    await say("Я готов, спасибо");
    expect((await kit.passagesOf(person))[0]!.status).toBe("completed");
    const callsAfterFinish = kit.calls.length;
    const sentAfterFinish = kit.textsTo(person).length;

    await say("Ещё вопрос");
    expect(kit.textsTo(person).slice(sentAfterFinish)).toEqual([AUTOREPLY_TEXT]);
    expect(AUTOREPLY_TEXT).toBe("Спасибо за сообщение! Помощь по программе уже закончилась.");

    await say("И ещё");
    expect(kit.textsTo(person).slice(sentAfterFinish)).toHaveLength(1);
    expect(kit.calls).toHaveLength(callsAfterFinish);
    const routes = (await kit.inboundOf(person)).slice(-2).map((row) => row.route);
    expect(routes).toEqual(["inbox", "inbox"]);

    // Новые сутки — снова автоответ
    kit.clock.advance(DAY);
    await say("Доброе утро");
    expect(kit.textsTo(person).slice(sentAfterFinish)).toEqual([AUTOREPLY_TEXT, AUTOREPLY_TEXT]);

    // Эксперт сегодня ответил сам — автоответа нет
    kit.clock.advance(DAY);
    const personRow = (await kit.personOf(person))!;
    await database.db
      .update(people)
      .set({ lastManualReplyOn: kit.clock.mskDate() })
      .where(eq(people.id, personRow.id));
    await say("Спасибо за ответ");
    expect(kit.textsTo(person).slice(sentAfterFinish)).toHaveLength(2);
    expect(kit.calls).toHaveLength(callsAfterFinish);
  });

  it("автоответ — свой текст из настроек бота; пустой или из пробелов — текст по умолчанию", async () => {
    const lead = await kit.publish();
    await start(lead.code);
    await say("Я готов, спасибо");
    const sent = kit.textsTo(person).length;

    await database.db.update(bots).set({ autoreplyText: "Программа закончилась. Напишу вам сам в течение дня." }).where(eq(bots.id, kit.bot.id));
    await say("Ещё вопрос");
    kit.clock.advance(DAY);
    await database.db.update(bots).set({ autoreplyText: "   " }).where(eq(bots.id, kit.bot.id));
    await say("И ещё");

    expect(kit.textsTo(person).slice(sent)).toEqual(["Программа закончилась. Напишу вам сам в течение дня.", AUTOREPLY_TEXT]);
  });

  it("ссылка другого лидмагнита посреди разговора — старое прохождение не завершено, новое стартует", async () => {
    const first = await kit.publish({ firstMessage: "Первый лидмагнит" });
    const second = await kit.publish({ firstMessage: "Второй лидмагнит" });
    await start(first.code);
    await say("Я дизайнер");

    await start(second.code);

    const [old, current] = await kit.passagesOf(person);
    expect(old).toMatchObject({ leadMagnetId: first.leadMagnetId, status: "not_completed" });
    expect(old!.endedAt).not.toBeNull();
    expect(current).toMatchObject({ leadMagnetId: second.leadMagnetId, status: "active" });
    expect(current!.chatId).not.toBe(old!.chatId);
    expect(kit.textsTo(person).at(-1)).toContain("Второй лидмагнит");
  });

  it("та же ссылка посреди разговора — разговор продолжается, человеку повторяется последнее сообщение консультанта, а не первое", async () => {
    const lead = await kit.publish({ firstMessage: "Здравствуйте! Что у вас за бизнес?" });
    await start(lead.code);
    await say("Я дизайнер");
    const sent = kit.textsTo(person);
    const calls = kit.calls.length;

    await start(lead.code);

    expect(await kit.passagesOf(person)).toHaveLength(1);
    expect(kit.textsTo(person)).toEqual([...sent, sent.at(-1)]);
    expect(sent.at(-1)).not.toContain("Что у вас за бизнес?");
    expect(kit.calls).toHaveLength(calls);
    expect((await kit.inboundOf(person)).at(-1)!.route).toBe("ignored");
  });

  it("та же ссылка посреди разговора, но со словами человека (ВК прикладывает код к сообщению) — реплика идёт консультанту", async () => {
    const lead = await kit.publish({ firstMessage: "Здравствуйте! Что у вас за бизнес?" });
    await start(lead.code);
    await say("Я дизайнер");
    const sent = kit.textsTo(person).length;
    const calls = kit.calls.length;

    await kit.send(person, "Можно ли сделать это приложение платным?", { startCode: lead.code });
    await kit.drain();

    expect(await kit.passagesOf(person)).toHaveLength(1);
    expect(kit.calls).toHaveLength(calls + 1);
    expect(kit.calls.at(-1)!.lastUserText).toContain("Можно ли сделать это приложение платным?");
    expect(kit.textsTo(person).slice(sent)).toEqual([DEFAULT_CONSULTANT_REPLY]);
    expect((await kit.inboundOf(person)).at(-1)).toMatchObject({ route: "passage", repeatLastMessage: false });
  });

  it("кнопка ВК «Начать» по той же ссылке посреди разговора — повтор последнего сообщения, модель не зовётся", async () => {
    const lead = await kit.publish();
    await start(lead.code);
    await say("Я дизайнер");
    const sent = kit.textsTo(person);
    const calls = kit.calls.length;

    await kit.send(person, "Начать", { startCode: lead.code });
    await kit.drain();

    expect(kit.textsTo(person)).toEqual([...sent, sent.at(-1)]);
    expect(kit.calls).toHaveLength(calls);
  });

  it("первый вход по ссылке со словами человека — первое сообщение, а следом ответ консультанта на его текст", async () => {
    const lead = await kit.publish({ firstMessage: "Здравствуйте! Что у вас за бизнес?" });

    await kit.send(person, "Привет! У меня онлайн-школа", { startCode: lead.code });
    await kit.drain();

    expect(await kit.passagesOf(person)).toHaveLength(1);
    expect(kit.calls).toHaveLength(1);
    expect(kit.calls[0]!.lastUserText).toContain("У меня онлайн-школа");
    const texts = kit.textsTo(person);
    expect(texts[0]).toContain("Что у вас за бизнес?");
    expect(texts.slice(1)).toEqual([DEFAULT_CONSULTANT_REPLY]);
  });

  it("после завершения ссылка начинает лидмагнит заново", async () => {
    const lead = await kit.publish();
    await start(lead.code);
    await say("Готов");
    await start(lead.code);

    const statuses = (await kit.passagesOf(person)).map((passage) => passage.status);
    expect(statuses).toEqual(["completed", "active"]);
  });

  it("без кода и без разговора: режим «ничего» — во «Входящие» молча; неизвестный код — как без кода", async () => {
    await kit.publish();
    await say("Здравствуйте");
    await kit.send(person, "/start nosuchcode", { startCode: "nosuchcode" });
    await kit.drain();

    expect(kit.textsTo(person)).toEqual([]);
    expect(await kit.passagesOf(person)).toEqual([]);
    expect((await kit.inboundOf(person)).map((row) => row.route)).toEqual(["inbox", "inbox"]);
  });

  it("без кода и без разговора: режим «лидмагнит по умолчанию» — начинает его", async () => {
    const lead = await kit.publish({ firstMessage: "Лидмагнит по умолчанию" });
    await database.db
      .update(bots)
      .set({ noCodeMode: "default", defaultLeadMagnetId: lead.leadMagnetId })
      .where(eq(bots.id, kit.bot.id));

    await kit.send(person, "/start");
    await kit.drain();

    expect((await kit.passagesOf(person))[0]).toMatchObject({ leadMagnetId: lead.leadMagnetId, status: "active" });
    expect(kit.textsTo(person)[0]).toContain("Лидмагнит по умолчанию");
  });

  it("человек заблокировал бота — пометка у человека, прохождение «заблокировано»; разблокировал — пометка снята", async () => {
    const lead = await kit.publish();
    await start(lead.code);

    await kit.webhook([{ type: "blocked", dedupeKey: `${person}-blocked`, userId: person }]);
    await kit.drain();
    expect((await kit.personOf(person))!.blockedAt).not.toBeNull();
    expect((await kit.passagesOf(person))[0]!.status).toBe("blocked");

    await kit.webhook([{ type: "unblocked", dedupeKey: `${person}-unblocked`, userId: person }]);
    await kit.drain();
    expect((await kit.personOf(person))!.blockedAt).toBeNull();
  });

  it("политика не задана — первое сообщение уходит без неё", async () => {
    await updateSettings(database.db, { privacyPolicyUrl: null });
    try {
      const lead = await kit.publish();
      await start(lead.code);
      expect(kit.textsTo(person)).toEqual([BASE_SETTINGS.firstMessage]);
    } finally {
      await updateSettings(database.db, { privacyPolicyUrl: POLICY_URL });
    }
  });

  describe("многодневная программа", () => {
    const programSettings = () => ({ program: newProgramSettings(3) });

    async function setStatus(status: PassageStatus) {
      const [passage] = await kit.passagesOf(person);
      await database.db.update(passages).set({ status, endedAt: kit.clock.now(), nextReminderAt: null }).where(eq(passages.id, passage!.id));
    }

    it("старт: дата дня 1 — по поясу человека, пока пояс неизвестен — по Москве", async () => {
      // 20:30 UTC: в Москве ещё 1 октября (23:30), во Владивостоке уже 2 октября (06:30)
      kit.clock.set(new Date("2026-10-01T20:30:00Z"));
      const lead = await kit.publish(programSettings());

      await start(lead.code);
      expect((await kit.passagesOf(person))[0]!.programStartDate).toBe("2026-10-01");

      const vladivostok = `user-${randomUUID().slice(0, 8)}`;
      await kit.send(vladivostok, "Здравствуйте");
      await kit.drain();
      await database.db.update(people).set({ timeZone: "Asia/Vladivostok" }).where(eq(people.id, (await kit.personOf(vladivostok))!.id));
      await kit.send(vladivostok, `/start ${lead.code}`, { startCode: lead.code });
      await kit.drain();
      expect((await kit.passagesOf(vladivostok))[0]!.programStartDate).toBe("2026-10-02");
    });

    it("лидмагнит без программы дату дня 1 не пишет", async () => {
      const lead = await kit.publish();
      await start(lead.code);
      expect((await kit.passagesOf(person))[0]!.programStartDate).toBeNull();
    });

    it("временный сбой закрепления за сценарием — задача повторяется, начало программы не сдвигается, первое сообщение одно", async () => {
      const lead = await kit.publish(programSettings());
      const startedAt = kit.clock.now().getTime();
      const flow = kit.dialog.flow;
      const adopt = flow.adopt.bind(flow);
      let failures = 1;
      flow.adopt = async (input) => {
        if (failures-- > 0) throw new Error("Connection terminated unexpectedly");
        return adopt(input);
      };

      await expect(start(lead.code)).rejects.toThrow(/Connection terminated/);
      const [passage] = await kit.passagesOf(person);
      expect(await flow.readRun(passage!.personId, passage!.chatId)).toBeNull();

      // Очередь повторяет задачу позже
      kit.clock.advance(60_000);
      const [inbound] = await kit.inboundOf(person);
      await kit.queue.enqueue("inbound-route", { inboundMessageId: inbound!.id });
      await kit.drain();

      expect((await flow.readRun(passage!.personId, passage!.chatId))?.startedAt).toBe(startedAt);
      expect(kit.textsTo(person)).toHaveLength(1);
    });

    it("сценарий снимка с ошибкой — повтор не поможет: разговор начинается без сценария, задача не падает", async () => {
      const lead = await kit.publish(programSettings());
      const flow = kit.dialog.flow;
      flow.adopt = async () => {
        throw new Error("[сценарий] lead@version с ошибками, чат идёт без сценария: нет старта");
      };

      await start(lead.code);

      expect((await kit.passagesOf(person))[0]).toMatchObject({ status: "active" });
      expect(kit.textsTo(person)).toHaveLength(1);
    });

    it.each(["completed", "term_ended", "blocked"] as const)(
      "ссылка лидмагнита, чья программа закончилась (%s), программу заново не начинает: сообщение во «Входящие», автоответ раз в сутки",
      async (status) => {
        const lead = await kit.publish(programSettings());
        await start(lead.code);
        await setStatus(status);
        // Блокировка посреди программы — как брошенный разговор: по ссылке вскоре открывается снова (reopen.integration.test.ts)
        if (status === "blocked") kit.clock.advance(8 * DAY);
        const sent = kit.textsTo(person).length;

        await start(lead.code);
        await start(lead.code);

        expect(await kit.passagesOf(person)).toHaveLength(1);
        expect(kit.textsTo(person).slice(sent)).toEqual([AUTOREPLY_TEXT]);
        expect(kit.calls).toHaveLength(0);
        expect((await kit.inboundOf(person)).at(-1)).toMatchObject({ route: "inbox", startedPassage: false });
      },
    );

    it("программа, брошенная ради другого лидмагнита, по ссылке начинается заново", async () => {
      const program = await kit.publish(programSettings());
      const other = await kit.publish({ firstMessage: "Другой лидмагнит" });
      await start(program.code);
      await start(other.code);
      kit.clock.advance(DAY);

      await start(program.code);

      const rows = await kit.passagesOf(person);
      expect(rows.map((row) => [row.leadMagnetId, row.status])).toEqual([
        [program.leadMagnetId, "not_completed"],
        [other.leadMagnetId, "not_completed"],
        [program.leadMagnetId, "active"],
      ]);
      expect(rows[2]!.programStartDate).toBe(programStartDate(kit.clock.now(), null));
    });

    it("закончившаяся программа не мешает идущему разговору в другом лидмагните", async () => {
      const program = await kit.publish(programSettings());
      const other = await kit.publish({ firstMessage: "Другой лидмагнит" });
      await start(program.code);
      await setStatus("term_ended");
      await start(other.code);

      await start(program.code);

      const rows = await kit.passagesOf(person);
      expect(rows.map((row) => row.status)).toEqual(["term_ended", "active"]);
      expect(rows[1]!.leadMagnetId).toBe(other.leadMagnetId);
      expect((await kit.inboundOf(person)).at(-1)!.route).toBe("inbox");
    });

    it("после «срок вышел» сообщение человека — во «Входящие», автоответ раз в сутки, модель не зовётся", async () => {
      const lead = await kit.publish(programSettings());
      await start(lead.code);
      await setStatus("term_ended");
      const calls = kit.calls.length;
      const sent = kit.textsTo(person).length;

      await say("А что дальше?");
      expect(kit.textsTo(person).slice(sent)).toEqual([AUTOREPLY_TEXT]);
      await say("Алло?");
      expect(kit.textsTo(person).slice(sent)).toHaveLength(1);
      expect((await kit.inboundOf(person)).slice(-2).map((row) => row.route)).toEqual(["inbox", "inbox"]);
      expect(kit.calls).toHaveLength(calls);

      kit.clock.advance(DAY);
      await say("Доброе утро");
      expect(kit.textsTo(person).slice(sent)).toEqual([AUTOREPLY_TEXT, AUTOREPLY_TEXT]);
    });

    describe("настройка «Если человек вернулся после конца программы» — «Начать заново»", () => {
      const restartSettings = () => ({ ...programSettings(), firstMessage: "Начнём с первого дня", returnAfterProgram: "restart" as const });

      it.each(["completed", "term_ended", "blocked"] as const)(
        "ссылка после конца программы (%s) — новое прохождение с первого дня, первое сообщение, без автоответа",
        async (status) => {
          const lead = await kit.publish(restartSettings());
          await start(lead.code);
          await setStatus(status);
          kit.clock.advance(14 * DAY);
          const sent = kit.textsTo(person).length;

          await start(lead.code);

          const rows = await kit.passagesOf(person);
          expect(rows.map((row) => row.status)).toEqual([status, "active"]);
          expect(rows[1]).toMatchObject({ leadMagnetId: lead.leadMagnetId, snapshotId: lead.snapshotId, entryLinkId: rows[0]!.entryLinkId });
          expect(rows[1]!.programStartDate).toBe(programStartDate(kit.clock.now(), null));
          expect(rows[1]!.chatId).not.toBe(rows[0]!.chatId);
          const texts = kit.textsTo(person).slice(sent);
          expect(texts).toHaveLength(1);
          expect(texts[0]).toContain("Начнём с первого дня");
          expect(texts).not.toContain(AUTOREPLY_TEXT);
          expect((await kit.inboundOf(person)).at(-1)).toMatchObject({ route: "passage", startedPassage: true, autoreply: false });
          expect(kit.calls).toHaveLength(0);
        },
      );

      it("вернувшийся без кода — как раньше: «Входящие» с автоответом, программа заново не начинается", async () => {
        const lead = await kit.publish(restartSettings());
        await start(lead.code);
        await setStatus("term_ended");
        kit.clock.advance(14 * DAY);
        const sent = kit.textsTo(person).length;

        await say("Здравствуйте, я снова тут");

        expect(await kit.passagesOf(person)).toHaveLength(1);
        expect(kit.textsTo(person).slice(sent)).toEqual([AUTOREPLY_TEXT]);
        expect((await kit.inboundOf(person)).at(-1)).toMatchObject({ route: "inbox", autoreply: true });
      });

      it("по умолчанию («Передать мне во „Входящие“») ссылка после конца программы — во «Входящие» с автоответом", async () => {
        const lead = await kit.publish(programSettings());
        expect((await getVersion(database.db, lead.snapshotId))?.settings.returnAfterProgram).toBe("inbox");
        await start(lead.code);
        await setStatus("term_ended");

        await start(lead.code);

        expect(await kit.passagesOf(person)).toHaveLength(1);
        expect((await kit.inboundOf(person)).at(-1)).toMatchObject({ route: "inbox", autoreply: true });
      });
    });

    it("закончившаяся программа лидмагнита без программы по-прежнему перезапускается ссылкой", async () => {
      const lead = await kit.publish();
      await start(lead.code);
      await setStatus("term_ended");
      await start(lead.code);
      expect((await kit.passagesOf(person)).map((row) => row.status)).toEqual(["term_ended", "active"]);
    });
  });
});

describe("параметры рекламы у прихода", () => {
  it("второй клик посреди разговора дописывает новые пары к текущему приходу, записанные значения не меняются", async () => {
    const lead = await kit.publish();
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: { utm_source: "vk", campaign: "123" } });
    await kit.drain();
    await say("Привет");
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: { utm_source: "other", banner: "7" } });
    await kit.drain();
    // Ссылка без кода (только параметры) посреди разговора — тоже к текущему приходу
    await kit.send(person, "/start", { entryParams: { click: "99" } });
    await kit.drain();

    const rows = await kit.passagesOf(person);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entryParams).toEqual({ utm_source: "vk", campaign: "123", banner: "7", click: "99" });
  });

  it("дописанные пары не выходят за предел пар у прихода", async () => {
    const lead = await kit.publish();
    const many = (prefix: string) => Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`${prefix}${i}`, "1"]));
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: many("a") });
    await kit.drain();
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: many("b") });
    await kit.drain();

    const params = (await kit.passagesOf(person))[0]!.entryParams;
    expect(Object.keys(params)).toHaveLength(20);
    expect(Object.keys(params).filter((key) => key.startsWith("a"))).toHaveLength(15);
  });

  it("вернулся с параметрами, а разговор уже закончился — пары дописываются к последнему приходу", async () => {
    const lead = await kit.publish();
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: { banner: "1" } });
    await kit.drain();
    await database.db.update(passages).set({ status: "completed", endedAt: new Date() }).where(eq(passages.personId, (await kit.personOf(person))!.id));
    await kit.send(person, "/start", { entryParams: { banner: "2", click: "5" } });
    await kit.drain();

    const rows = await kit.passagesOf(person);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entryParams).toEqual({ banner: "1", click: "5" });
  });

  it("человек без приходов пишет с параметрами — сообщение обрабатывается как обычно", async () => {
    await kit.send(person, "/start", { entryParams: { banner: "1" } });
    await kit.drain();
    expect(await kit.passagesOf(person)).toHaveLength(0);
    expect((await kit.inboundOf(person))[0]!.processedAt).not.toBeNull();
  });

  it("каждый приход — со своими параметрами", async () => {
    const first = await kit.publish();
    const second = await kit.publish();
    await kit.send(person, `/start ${first.code}`, { startCode: first.code, entryParams: { banner: "1" } });
    await kit.drain();
    await kit.send(person, `/start ${second.code}`, { startCode: second.code, entryParams: { banner: "2" } });
    await kit.drain();

    const rows = await kit.passagesOf(person);
    expect(rows.map((row) => row.entryParams)).toEqual([{ banner: "1" }, { banner: "2" }]);
  });

  it("без кода, лидмагнит по умолчанию — параметры тоже сохраняются; без параметров — пустой набор", async () => {
    const lead = await kit.publish();
    await database.db.update(bots).set({ noCodeMode: "default", defaultLeadMagnetId: lead.leadMagnetId }).where(eq(bots.id, kit.bot.id));
    await kit.send(person, "/start", { entryParams: { utm_source: "vk" } });
    await kit.drain();
    expect((await kit.passagesOf(person))[0]!.entryParams).toEqual({ utm_source: "vk" });

    const other = `user-${randomUUID().slice(0, 8)}`;
    await kit.send(other, "/start");
    await kit.drain();
    expect((await kit.passagesOf(other))[0]!.entryParams).toEqual({});
  });

  it("параметры записываются у входящего", async () => {
    const lead = await kit.publish();
    await kit.send(person, `/start ${lead.code}`, { startCode: lead.code, entryParams: { click: "42" } });
    await kit.drain();
    expect((await kit.inboundOf(person))[0]!.entryParams).toEqual({ click: "42" });
  });
});
