// Устаревший ответ консультанта после починки бота: вопрос человека уходит эксперту во «Входящие» и не теряется при сбое.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../tests/integration/db-helper";
import { reopenAfterUndeliveredAnswer } from "../inbox/undelivered-reply";
import { createFakeClock } from "../platform/clock";
import type { JobEnqueuer } from "../platform/queue";
import { enqueueOutbound, requeueAfterBotRepair, sendOutbound, type OutboundDependencies } from "./outbound";
import { outboundMessages } from "./schema";

vi.mock("../inbox/undelivered-reply", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../inbox/undelivered-reply")>();
  return { ...actual, reopenAfterUndeliveredAnswer: vi.fn(actual.reopenAfterUndeliveredAnswer) };
});

const botId = randomUUID();
const queue: JobEnqueuer = { async enqueue() {} };
const clock = createFakeClock(new Date("2026-10-10T09:00:00Z"));
let database: TestDatabase;

function dependencies(): OutboundDependencies {
  return {
    db: database.db,
    queue,
    clock,
    resolveTarget: async () => {
      throw new Error("Устаревший ответ отправлять нельзя");
    },
    async onBlocked() {},
    async onPermanentFailure() {
      return "message";
    },
  };
}

async function rowOf(id: string) {
  const [row] = await database.db.select().from(outboundMessages).where(eq(outboundMessages.id, id));
  return row!;
}

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.drop();
});

beforeEach(() => {
  vi.mocked(reopenAfterUndeliveredAnswer).mockClear();
});

describe("устаревший ответ после починки бота", () => {
  it("передача во «Входящие» упала — повтор задачи её доводит, вопрос не теряется", async () => {
    const { id } = await enqueueOutbound(dependencies(), { botId, personId: randomUUID(), kind: "consultant", text: "Ответ", idempotencyKey: randomUUID() });
    await database.pool.query("update app.outbound_messages set status = 'failed', awaits_bot_repair = true, created_at = now() - interval '4 days' where id = $1", [id]);

    vi.mocked(reopenAfterUndeliveredAnswer).mockRejectedValueOnce(new Error("База моргнула"));
    await requeueAfterBotRepair({ db: database.db, queue }, botId);
    expect(await rowOf(id)).toMatchObject({ status: "failed", awaitsBotRepair: false, outcomePending: true });

    // Подмётчик ставит задачу по пометке, задача доводит передачу, сообщение не отправляет
    await sendOutbound(dependencies(), id);
    expect(reopenAfterUndeliveredAnswer).toHaveBeenCalledTimes(2);
    expect(vi.mocked(reopenAfterUndeliveredAnswer).mock.calls[1]![2]).toMatch(/устарел/);
    expect(await rowOf(id)).toMatchObject({ status: "failed", outcomePending: false });
  });

  it("передача прошла — пометки не остаётся, повтор ничего не делает", async () => {
    const { id } = await enqueueOutbound(dependencies(), { botId, personId: randomUUID(), kind: "consultant", text: "Ответ", idempotencyKey: randomUUID() });
    await database.pool.query("update app.outbound_messages set status = 'failed', awaits_bot_repair = true, created_at = now() - interval '4 days' where id = $1", [id]);
    await requeueAfterBotRepair({ db: database.db, queue }, botId);
    expect(await rowOf(id)).toMatchObject({ status: "failed", outcomePending: false });
    await sendOutbound(dependencies(), id);
    expect(reopenAfterUndeliveredAnswer).toHaveBeenCalledTimes(1);
  });
});
