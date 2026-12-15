import { describe, expect, it } from "vitest";
import { noticeConnectLink } from "./notice-connect-link";

const LINK = "https://t.me/example_bot?start=code";

describe("ссылка подключения бота уведомлений", () => {
  it("ждущему «Старта» ссылка видна", () => {
    expect(noticeConnectLink({ state: "waiting", connectedAt: null }, null, LINK)).toBe(LINK);
  });

  it("после «Отключить» её нет: код уже не работает", () => {
    expect(noticeConnectLink({ state: "off", connectedAt: null }, null, LINK)).toBeUndefined();
  });

  it("подключённому бота подключают заново: ссылка видна, пока время подключения не сменилось", () => {
    expect(noticeConnectLink({ state: "connected", connectedAt: "10:00" }, "10:00", LINK)).toBe(LINK);
    expect(noticeConnectLink({ state: "connected", connectedAt: "10:05" }, "10:00", LINK)).toBeUndefined();
  });
});
