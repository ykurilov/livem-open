// Склейка записи мессенджера с веб-человеком при переходе (аудит 19): что переходит к общему человеку и что остаётся скрытым.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../tests/integration/db-helper";
import { createLiveDialogKit, DEFAULT_CONSULTANT_REPLY, KIT_CIPHER, type LiveDialogKit } from "../../../tests/integration/live-dialog-kit";
import { bots, outboundMessages } from "../channels/schema";
import { botSendsNoPhotos } from "../consultant/bot-photos";
import { profileNameForTail } from "../consultant/profile-name";
import { continuableOfLeadMagnet } from "../conversations/after-end";
import { passages } from "../conversations/schema";
import { startConversationsOver } from "../conversations/start-over";
import type { LeadMagnetSettings } from "../lead-magnets";
import { mailingRecipients, mailings } from "../mailings/schema";
import { people } from "../people/schema";
import { findWebChatVisitor, openWebChat, sendWebChatMessage, webChatMessengerHandoff, type WebChatDependencies } from "../web-chat";

const OFFER_TOOL = "offer_messenger";
const HANDOFF: Partial<LeadMagnetSettings> = {
  messengerHandoff: { enabled: true, when: "Когда человек согласился пройти программу", how: "", channels: ["telegram"] },
};

let database: TestDatabase;
let kit: LiveDialogKit;
let deps: WebChatDependencies;
let address: string;
let messengerUser: string;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  kit = await createLiveDialogKit(database);
  deps = { db: kit.db, queue: kit.queue, clock: kit.clock, cipher: KIT_CIPHER, adapters: kit.dialogAdapters };
  address = `test-${randomUUID()}`;
  messengerUser = `tg-${randomUUID().slice(0, 8)}`;
  kit.reply = (call) => {
    if (call.toolNames.includes(OFFER_TOOL) && call.lastUserText.includes("в мессенджер"))
      return call.lastToolResult === undefined ? { toolCalls: [{ toolName: OFFER_TOOL, input: {} }] } : { text: "Нажмите кнопку ниже." };
    return { text: DEFAULT_CONSULTANT_REPLY };
  };
});

async function visitor(token: string) {
  const found = await findWebChatVisitor(kit.db, token);
  if (!found) throw new Error("Посетитель не найден");
  return found;
}

/** Веб-чат дошёл до кнопок мессенджера. Возвращает id веб-человека и код перехода. */
async function offered() {
  const lead = await kit.publish(HANDOFF);
  const opened = await openWebChat(deps, { token: null, code: lead.code, address });
  if (opened.kind !== "opened") throw new Error(`Чат не открылся: ${opened.kind}`);
  await kit.drain();
  for (const text of ["Я дизайнер, хочу собрать приложение", "Давайте продолжим в мессенджер"]) {
    await sendWebChatMessage(deps, await visitor(opened.token), { text, clientId: randomUUID(), address });
    await kit.drain();
  }
  const state = await webChatMessengerHandoff(kit.db, kit.dialogAdapters, await visitor(opened.token), lead.code);
  if (state?.state !== "offered") throw new Error(`Кнопок нет: ${JSON.stringify(state)}`);
  const [web] = await kit.db.select({ id: people.id }).from(people).where(eq(people.externalUserId, (await visitor(opened.token)).id));
  return { webId: web!.id, code: new URL(state.buttons[0]!.url).searchParams.get("start")! };
}

async function pressStart(code: string) {
  await kit.send(messengerUser, `/start ${code}`, { startCode: code });
  await kit.drain();
}

/** Человек уже говорил с ботом в мессенджере: его запись и прохождение. */
async function earlierMessengerPerson(settings: Partial<LeadMagnetSettings> = {}) {
  const other = await kit.publish({ name: "Прежний лидмагнит", ...settings });
  await pressStart(other.code);
  const person = (await kit.personOf(messengerUser))!;
  const [passage] = await kit.passagesOf(messengerUser);
  return { other, person, passage: passage! };
}

describe("склейка записей при переходе из веб-чата", () => {
  it("рассылка ушла подписчику бота, а веб-посетителю пропущена — после склейки отчёт помнит доставку", async () => {
    const { person: messenger } = await earlierMessengerPerson();
    const { webId, code } = await offered();
    const [mailing] = await kit.db.insert(mailings).values({ text: "Новости", status: "done" }).returning();
    const [sent] = await kit.db
      .insert(outboundMessages)
      .values({ botId: kit.bot.id, personId: messenger.id, kind: "mailing", mailingId: mailing!.id, text: "Новости", status: "sent", sentAt: kit.clock.now(), idempotencyKey: `mailing-${randomUUID()}` })
      .returning();
    await kit.db.insert(mailingRecipients).values([
      { mailingId: mailing!.id, personId: messenger.id, botId: kit.bot.id, outboundMessageId: sent!.id },
      { mailingId: mailing!.id, personId: webId, botId: kit.bot.id, skipReason: "active" },
    ]);

    await pressStart(code);

    const rows = await kit.db.select().from(mailingRecipients).where(eq(mailingRecipients.mailingId, mailing!.id));
    expect(rows).toEqual([expect.objectContaining({ personId: webId, outboundMessageId: sent!.id, skipReason: null })]);
  });

  it("разговоры, сброшенные «Начать заново» у записи мессенджера, после склейки не оживают", async () => {
    const { other, person: messenger, passage } = await earlierMessengerPerson({ returnAfterProgram: "continue", returnGuidance: "Спроси, как дела" });
    await kit.db.update(passages).set({ status: "completed", endedAt: kit.clock.now() }).where(eq(passages.id, passage.id));
    expect(await continuableOfLeadMagnet(kit.db, { id: messenger.id, conversationsResetAt: null }, other.leadMagnetId)).toEqual({ id: passage.id });
    expect(await startConversationsOver(kit.db, messenger.id, kit.clock.now())).toBe(true);
    const { webId, code } = await offered();

    await pressStart(code);

    const [merged] = await kit.db.select().from(people).where(eq(people.id, webId));
    expect(await continuableOfLeadMagnet(kit.db, merged!, other.leadMagnetId)).toBeNull();
    // Свежий веб-разговор, который продолжается в мессенджере, не прячется
    expect((await kit.passagesOf(messengerUser)).filter((row) => row.status === "active")).toHaveLength(1);
  });

  it("старый чат мессенджера после склейки: имя из профиля и запрет картинок находят общего человека", async () => {
    const { person: messenger } = await earlierMessengerPerson();
    await kit.db.update(people).set({ displayName: "Глеб" }).where(eq(people.id, messenger.id));
    await kit.db.update(bots).set({ canSendPhotos: false }).where(eq(bots.id, kit.bot.id));
    const { code } = await offered();

    await kit.send(messengerUser, `/start ${code}`, { startCode: code });
    await kit.drain();

    expect(await kit.db.select().from(people).where(eq(people.id, messenger.id))).toEqual([]);
    expect(await botSendsNoPhotos(kit.db, messenger.id)).toBe(true);
    expect(await profileNameForTail(kit.db, messenger.id)).not.toBeNull();
  });
});
