import type { VoiceInput, VoiceListener } from "@ykurilov/agent-chat-voice";
import { describe, expect, it, vi } from "vitest";
import { renewingVoiceInput } from "./voice-ticket";

const VISITOR = "3f1e2d4c-5b6a-4789-9abc-def012345678";
const ticketUntil = (until: number, tag = "s") => `${VISITOR}.${until}.${tag}`;

function listener(): VoiceListener & { errors: string[]; ended: number } {
  const state = { errors: [] as string[], ended: 0 };
  return Object.assign(state, {
    onConnected: () => undefined,
    onText: () => undefined,
    onError: (kind: string) => void state.errors.push(kind),
    onEnd: () => void (state.ended += 1),
  });
}

/** Голосовой ввод на подмене: помнит, с каким билетом начата каждая диктовка. */
function fakeInputs(failWith?: (ticket: string) => string | null) {
  const started: string[] = [];
  const make = (ticket: string): VoiceInput => ({
    start(target) {
      started.push(ticket);
      const kind = failWith?.(ticket);
      if (kind) {
        target.onError(kind as never);
        target.onEnd();
      }
      return { stop: () => target.onEnd(), cancel: () => undefined };
    },
  });
  return { started, make };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("голос виджета с билетом из входа", () => {
  it("свежий билет — диктовка сразу, без нового входа", async () => {
    const { started, make } = fakeInputs();
    const renew = vi.fn(async () => ticketUntil(9_000, "new"));
    const input = renewingVoiceInput({ ticket: ticketUntil(5_000_000), make, renew, now: () => 1_000 });
    input.start(listener());
    await flush();
    expect(started).toEqual([ticketUntil(5_000_000)]);
    expect(renew).not.toHaveBeenCalled();
  });

  it("билет истёк на открытой странице — новый вход и диктовка с новым билетом", async () => {
    const { started, make } = fakeInputs();
    const renew = vi.fn(async () => ticketUntil(99_000, "new"));
    const input = renewingVoiceInput({ ticket: ticketUntil(5_000), make, renew, now: () => 10_000 });
    input.start(listener());
    await flush();
    expect(started).toEqual([ticketUntil(99_000, "new")]);
    input.start(listener());
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("сервер отказал по билету (часы посетителя врут) — следующая диктовка с новым билетом", async () => {
    const { started, make } = fakeInputs((ticket) => (ticket.endsWith(".old") ? "forbidden" : null));
    const renew = vi.fn(async () => ticketUntil(99_000, "new"));
    const input = renewingVoiceInput({ ticket: ticketUntil(5_000_000, "old"), make, renew, now: () => 1_000 });
    const first = listener();
    input.start(first);
    await flush();
    expect(first.errors).toEqual(["forbidden"]);
    input.start(listener());
    await flush();
    expect(started).toEqual([ticketUntil(5_000_000, "old"), ticketUntil(99_000, "new")]);
  });

  it("новый билет не дали — ошибка доступа и конец диктовки, без зависания", async () => {
    const { started, make } = fakeInputs();
    const input = renewingVoiceInput({ ticket: ticketUntil(5_000), make, renew: async () => null, now: () => 10_000 });
    const target = listener();
    input.start(target);
    await flush();
    expect(started).toEqual([]);
    expect(target.errors).toEqual(["forbidden"]);
    expect(target.ended).toBe(1);
  });

  it("«стоп» до нового билета — диктовка не начинается, конец приходит один раз", async () => {
    const { started, make } = fakeInputs();
    let give: (ticket: string) => void = () => undefined;
    const input = renewingVoiceInput({ ticket: ticketUntil(5_000), make, renew: () => new Promise((resolve) => (give = resolve)), now: () => 10_000 });
    const target = listener();
    input.start(target).stop();
    give(ticketUntil(99_000, "new"));
    await flush();
    expect(started).toEqual([]);
    expect(target.ended).toBe(1);
  });
});
