// Сообщение без кода от человека без идущего разговора: новичок, брошенный недавно разговор или «Входящие»
import { describe, expect, it } from "vitest";
import { REOPEN_WINDOW_MS, whoWritesWithoutCode } from "./returning";

const NOW = new Date("2026-10-19T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const DAY = 24 * 60 * 60_000;

describe("сообщение без кода без идущего разговора", () => {
  it("окно продолжения брошенного разговора — 7 дней", () => {
    expect(REOPEN_WINDOW_MS).toBe(7 * DAY);
  });

  it("ни прохождений, ни рассылок — новичок", () => {
    expect(whoWritesWithoutCode({ lastPassage: null, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "newcomer" });
  });

  it("прохождений не было, но уходила рассылка — не новичок, во «Входящие»", () => {
    expect(whoWritesWithoutCode({ lastPassage: null, lastMailingSentAt: ago(30 * DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
  });

  it("прохождений и рассылок не было, но эксперт отвечал из «Входящих» — не новичок", () => {
    expect(whoWritesWithoutCode({ lastPassage: null, lastMailingSentAt: null, lastStaffReplyAt: ago(2 * DAY), now: NOW })).toEqual({ kind: "inbox" });
  });

  it("брошен меньше 7 дней назад — продолжить тот же разговор", () => {
    const lastPassage = { id: "p1", status: "not_completed" as const, lastActivityAt: ago(7 * DAY - 1) };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "reopen", passageId: "p1" });
  });

  it("брошен ровно 7 дней назад и раньше — во «Входящие»", () => {
    for (const age of [7 * DAY, 90 * DAY]) {
      const lastPassage = { id: "p1", status: "not_completed" as const, lastActivityAt: ago(age) };
      expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
    }
  });

  it("брошен недавно, но после разговора ушла рассылка — во «Входящие» (человек отвечает на рассылку)", () => {
    const lastPassage = { id: "p1", status: "not_completed" as const, lastActivityAt: ago(3 * DAY) };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: ago(1 * DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
    // Рассылка до разговора не мешает
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: ago(5 * DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "reopen", passageId: "p1" });
  });

  it("брошен недавно, но после разговора эксперт ответил из «Входящих» — во «Входящие» (переписка с экспертом)", () => {
    const lastPassage = { id: "p1", status: "not_completed" as const, lastActivityAt: ago(3 * DAY) };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: ago(1 * DAY), now: NOW })).toEqual({ kind: "inbox" });
    // Ответ эксперта до конца разговора не мешает
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: ago(5 * DAY), now: NOW })).toEqual({ kind: "reopen", passageId: "p1" });
  });

  it("«Ждать ответа» дольше недели: брошенный разговор продолжается через сколько угодно; рассылка или ответ эксперта после него — во «Входящие»", () => {
    const lastPassage = { id: "p1", status: "not_completed" as const, lastActivityAt: ago(200 * DAY), reopensAnyTime: true };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "reopen", passageId: "p1", anyTime: true });
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: ago(DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: ago(DAY), now: NOW })).toEqual({ kind: "inbox" });
  });

  it("«Агент продолжит разговор»: завершил или срок вышел — тот же разговор, даже через полгода", () => {
    for (const status of ["completed", "term_ended"] as const) {
      const lastPassage = { id: "p1", status, lastActivityAt: ago(180 * DAY), continuesAfterEnd: true };
      expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "continue", passageId: "p1" });
    }
  });

  it("«Продолжить, а через N дней — начать заново»: до срока — тот же разговор, со срока — лидмагнит заново", () => {
    const lastPassage = { id: "p1", leadMagnetId: "lm1", status: "completed" as const, lastActivityAt: ago(14 * DAY), continuesAfterEnd: true };
    const until = (at: Date) => whoWritesWithoutCode({ lastPassage: { ...lastPassage, continuesUntil: at }, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW });
    expect(until(new Date(NOW.getTime() + 1))).toEqual({ kind: "continue", passageId: "p1" });
    expect(until(NOW)).toEqual({ kind: "restart", passageId: "p1", leadMagnetId: "lm1" });
  });

  it("«Агент продолжит разговор», но после конца ушла рассылка или ответил эксперт — во «Входящие»; заблокировал — тоже", () => {
    const lastPassage = { id: "p1", status: "completed" as const, lastActivityAt: ago(10 * DAY), continuesAfterEnd: true };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: ago(DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: ago(DAY), now: NOW })).toEqual({ kind: "inbox" });
    expect(whoWritesWithoutCode({ lastPassage: { ...lastPassage, status: "blocked" }, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
  });

  it("вернулся после конца, агент передал вопрос, эксперт ответил — разговор с агентом продолжается (аудит 20, P)", () => {
    const lastPassage = { id: "p1", status: "completed" as const, lastActivityAt: ago(2 * DAY), continuesAfterEnd: true, returnedAfterEnd: true };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: ago(DAY), now: NOW })).toEqual({ kind: "continue", passageId: "p1" });
    // Рассылка после возврата по-прежнему уводит во «Входящие»
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: ago(DAY), lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
  });

  it("завершил, срок вышел — во «Входящие», даже если недавно", () => {
    for (const status of ["completed", "term_ended"] as const) {
      const lastPassage = { id: "p1", status, lastActivityAt: ago(DAY) };
      expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "inbox" });
    }
  });

  it("заблокировал посреди разговора и вернулся недавно — тот же разговор, как брошенный", () => {
    const lastPassage = { id: "p1", status: "blocked" as const, lastActivityAt: ago(DAY) };
    expect(whoWritesWithoutCode({ lastPassage, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW })).toEqual({ kind: "reopen", passageId: "p1", afterBlock: true });
  });

  it("заблокировал: давно, после него рассылка или ответ эксперта — во «Входящие»; снимок нового вида — без предела в неделю", () => {
    const lastPassage = { id: "p1", status: "blocked" as const, lastActivityAt: ago(3 * DAY) };
    const who = (over: object, history: { lastMailingSentAt?: Date; lastStaffReplyAt?: Date } = {}) =>
      whoWritesWithoutCode({ lastPassage: { ...lastPassage, ...over }, lastMailingSentAt: history.lastMailingSentAt ?? null, lastStaffReplyAt: history.lastStaffReplyAt ?? null, now: NOW });
    expect(who({ lastActivityAt: ago(8 * DAY) })).toEqual({ kind: "inbox" });
    expect(who({}, { lastMailingSentAt: ago(DAY) })).toEqual({ kind: "inbox" });
    expect(who({}, { lastStaffReplyAt: ago(DAY) })).toEqual({ kind: "inbox" });
    expect(who({ lastActivityAt: ago(60 * DAY), reopensAnyTime: true })).toEqual({ kind: "reopen", passageId: "p1", anyTime: true, afterBlock: true });
  });

  it("заблокировал при «Продолжить, а через N дней — начать заново»: до срока — тот же разговор, со срока — лидмагнит заново", () => {
    const lastPassage = { id: "p1", leadMagnetId: "lm1", status: "blocked" as const, lastActivityAt: ago(2 * DAY), continuesAfterEnd: true, reopensAnyTime: true };
    const until = (at: Date) => whoWritesWithoutCode({ lastPassage: { ...lastPassage, continuesUntil: at }, lastMailingSentAt: null, lastStaffReplyAt: null, now: NOW });
    expect(until(new Date(NOW.getTime() + 1))).toEqual({ kind: "reopen", passageId: "p1", anyTime: true, afterBlock: true });
    expect(until(NOW)).toEqual({ kind: "restart", passageId: "p1", leadMagnetId: "lm1" });
  });
});
