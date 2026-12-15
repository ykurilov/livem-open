import { describe, expect, it } from "vitest";
import { editMade, editedSinceSend, formSent, noEdits } from "./edits-since-send";

const first = { saved: true };
const second = { saved: true };

describe("правки формы после отправки", () => {
  it("форму не трогали — ответ верный", () => {
    expect(editedSinceSend(formSent(editMade(noEdits), undefined), first)).toBe(false);
  });

  it("правка после ответа снимает «Сохранено»", () => {
    expect(editedSinceSend(editMade(formSent(editMade(noEdits), undefined)), first)).toBe(true);
  });

  it("правка, пока шёл запрос, не получает «Сохранено» от прежних значений", () => {
    const sent = formSent(editMade(noEdits), undefined);
    const typedWhileSending = editMade(sent);
    // ответ пришёл: форма прежняя, а значения в ней уже новые
    expect(editedSinceSend(typedWhileSending, second)).toBe(true);
  });

  it("после правки новая отправка прячет прежний ответ до нового", () => {
    const edited = editMade(formSent(editMade(noEdits), undefined));
    const resent = formSent(edited, first);
    expect(editedSinceSend(resent, first)).toBe(true);
    expect(editedSinceSend(resent, second)).toBe(false);
  });
});
