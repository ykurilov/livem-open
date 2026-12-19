import { describe, expect, it } from "vitest";
import { isStartPress } from "./start-press";

describe("старт бота или слова человека", () => {
  it("команды старта во всех видах, которые дают адаптеры, — старт", () => {
    expect(isStartPress({ text: "/start", startCode: null })).toBe(true);
    expect(isStartPress({ text: "/start@live_magnet_bot", startCode: null })).toBe(true);
    expect(isStartPress({ text: "/start Ab3dE5gH", startCode: "Ab3dE5gH" })).toBe(true);
    expect(isStartPress({ text: "/start@live_magnet_bot Zz9Yy8Xx", startCode: "Zz9Yy8Xx" })).toBe(true);
    expect(isStartPress({ text: "  /start  ", startCode: null })).toBe(true);
  });

  it("кнопка ВК «Начать» по ссылке с кодом — старт", () => {
    expect(isStartPress({ text: "Начать", startCode: "Ab3dE5gH" })).toBe(true);
    expect(isStartPress({ text: "начать", startCode: "Ab3dE5gH" })).toBe(true);
    expect(isStartPress({ text: "Start", startCode: "Ab3dE5gH" })).toBe(true);
  });

  it("слова человека — не старт, даже с кодом ссылки", () => {
    expect(isStartPress({ text: "Ау", startCode: "Ab3dE5gH" })).toBe(false);
    expect(isStartPress({ text: "Привет!", startCode: "Ab3dE5gH" })).toBe(false);
    expect(isStartPress({ text: "Начать хочу с сайта", startCode: "Ab3dE5gH" })).toBe(false);
    expect(isStartPress({ text: "/startup идея", startCode: null })).toBe(false);
    expect(isStartPress({ text: "/start и ещё вопрос", startCode: null })).toBe(false);
  });

  it("«Начать» без кода ссылки — слово человека: кнопку без кода адаптер ВК сам превращает в /start", () => {
    expect(isStartPress({ text: "Начать", startCode: null })).toBe(false);
  });

  it("вложение без подписи по ссылке — не старт; пустое сообщение по ссылке без вложения — старт", () => {
    expect(isStartPress({ text: "", startCode: "Ab3dE5gH", attachmentKind: "image" })).toBe(false);
    expect(isStartPress({ text: "", startCode: "Ab3dE5gH", attachmentKind: null })).toBe(true);
    expect(isStartPress({ text: "  ", startCode: "Ab3dE5gH" })).toBe(true);
  });
});
