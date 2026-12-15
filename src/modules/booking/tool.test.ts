import { describe, expect, it } from "vitest";
import type { CallBookingSetting } from "./setting";
import { BOOK_CALL_TOOL, CALL_FREE_TIMES_TOOL, CHANGE_CALL_TOOL, createCallBookingTools, type CallBookingPort, type CallBookingView } from "./tool";

const SETTING = { enabled: true, when: "Когда человек хочет обсудить задачу", about: "", meetingLink: "https://meet.test/expert" } as CallBookingSetting;
const CHAT = { ownerId: "owner-1", chatId: "chat-1" };
const BOOKING: CallBookingView = { id: "b1", startsAt: new Date("2026-11-20T07:00:00Z"), endsAt: new Date("2026-11-20T07:30:00Z"), meetingLink: "https://meet.test/expert" };

function portWith(reminder: boolean): CallBookingPort {
  return {
    freeTimes: async () => ({ timeZone: "Europe/Moscow", callMinutes: 30, slots: [], bookings: [] }),
    book: async () => ({ ok: true, booking: BOOKING, timeZone: "Europe/Moscow", reminder }),
    reschedule: async () => ({ ok: true, booking: BOOKING, timeZone: "Europe/Moscow", reminder }),
    cancel: async () => ({ ok: true }),
  };
}

async function run(reminder: boolean, name: string, input: Record<string, unknown>) {
  const tools = createCallBookingTools(SETTING, portWith(reminder), CHAT);
  const execute = tools[name]!.execute!;
  return (await execute(input as never, { toolCallId: "call-1", messages: [], context: {} } as never)) as { ok: boolean; next: string };
}

describe("обещание напоминания в ответе инструмента записи", () => {
  it("напоминание будет — агент обещает его", async () => {
    const result = await run(true, BOOK_CALL_TOOL, { start: "2026-11-20T10:00+03:00" });
    expect(result.next).toMatch(/За час до созвона он получит напоминание/);
  });

  it("созвон скоро и напоминания не будет — агент его не обещает, а сразу даёт время и ссылку", async () => {
    const result = await run(false, BOOK_CALL_TOOL, { start: "2026-11-20T10:00+03:00" });
    expect(result.next).not.toMatch(/получит напоминание/);
    expect(result.next).toMatch(/напоминания не будет/);
    expect(result.next).toMatch(/ссылк/);
  });

  it("перенос на скорое время — то же: без напоминания, время и ссылку сразу", async () => {
    const result = await run(false, CHANGE_CALL_TOOL, { action: "reschedule", start: "2026-11-20T10:00+03:00" });
    expect(result.next).toMatch(/напоминания не будет/);
  });
});

describe("свободное время дня в ответе инструмента", () => {
  it("день с окном 10–18 по 30 минут виден целиком, вечер доступен", async () => {
    // пт, 20 ноября, 10:00–18:00 по Москве: 16 слотов
    const slots = Array.from({ length: 16 }, (_, index) => {
      const startsAt = new Date(Date.UTC(2026, 10, 20, 7, 0) + index * 30 * 60_000);
      return { startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000) };
    });
    const port = { ...portWith(true), freeTimes: async () => ({ timeZone: "Europe/Moscow", callMinutes: 30, slots, bookings: [] }) };
    const tools = createCallBookingTools(SETTING, port, CHAT);
    const result = (await tools[CALL_FREE_TIMES_TOOL]!.execute!({ from: "2026-11-20" } as never, { toolCallId: "call-1", messages: [], context: {} } as never)) as {
      slots: { start: string }[];
    };
    expect(result.slots).toHaveLength(16);
    expect(result.slots.at(-1)!.start).toBe("2026-11-20T17:30+03:00");
  });
});

describe("свободное время с заданной даты", () => {
  it("дата from уходит порту: окно считается от неё, а не только фильтруется", async () => {
    const seen: (string | undefined)[] = [];
    const port = {
      ...portWith(true),
      freeTimes: async (_chat: unknown, from?: string) => {
        seen.push(from);
        return { timeZone: "Europe/Moscow", callMinutes: 30, slots: [], bookings: [] };
      },
    };
    const tools = createCallBookingTools(SETTING, port, CHAT);
    await tools[CALL_FREE_TIMES_TOOL]!.execute!({ from: "2026-12-25" } as never, { toolCallId: "call-2", messages: [], context: {} } as never);
    expect(seen).toEqual(["2026-12-25"]);
  });
});
