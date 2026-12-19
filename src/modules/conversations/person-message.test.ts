import { describe, expect, it } from "vitest";
import { personMessageText, RETURN_BY_LINK_LABEL } from "./person-message";

describe("текст человека для консультанта", () => {
  it("старт по ссылке и кнопка меню — метка возврата по ссылке", () => {
    expect(personMessageText({ text: "/start Ab3dE5gH", attachmentKind: null, startCode: "Ab3dE5gH" }, 1000)).toBe(RETURN_BY_LINK_LABEL);
    expect(personMessageText({ text: "Начать", attachmentKind: null, startCode: "Ab3dE5gH" }, 1000)).toBe(RETURN_BY_LINK_LABEL);
    expect(personMessageText({ text: "", attachmentKind: null, kind: "button" }, 1000)).toBe(RETURN_BY_LINK_LABEL);
  });

  it("слова человека с кодом ссылки — его слова, а не метка", () => {
    expect(personMessageText({ text: "Можно ли сделать его платным?", attachmentKind: null, startCode: "Ab3dE5gH" }, 1000)).toBe("Можно ли сделать его платным?");
  });
});
