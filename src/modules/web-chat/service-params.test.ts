import { describe, expect, it } from "vitest";
import { entryPairsOfSearch, searchWithoutServiceParams, WEB_CHAT_ENTRY_PAIRS_LIMIT, WEB_CHAT_ENTRY_TEXT_LIMIT } from "./service-params";

describe("пары адреса веб-чата для сервера", () => {
  it("без служебных параметров, раскодированные", () => {
    expect(entryPairsOfSearch("?utm_source=vk&from=notification&Resume=x&ad=%D0%B2%D0%B5%D1%81%D0%BD%D0%B0")).toEqual([
      ["utm_source", "vk"],
      ["ad", "весна"],
    ]);
  });

  it("потолок числа пар и длины строк", () => {
    const many = Array.from({ length: 300 }, (_, index) => `k${index}=v`).join("&");
    expect(entryPairsOfSearch(many)).toHaveLength(WEB_CHAT_ENTRY_PAIRS_LIMIT);
    const [[, value]] = entryPairsOfSearch(`a=${"x".repeat(10_000)}`) as [[string, string]];
    expect(value).toHaveLength(WEB_CHAT_ENTRY_TEXT_LIMIT);
  });
});

describe("адрес веб-чата после чтения служебных параметров", () => {
  it("убирает только «resume» и «from», параметры рекламы остаются", () => {
    expect(searchWithoutServiceParams("?resume=x&utm_source=vk&from=notification&ad=%D0%B2")).toBe("?utm_source=vk&ad=%D0%B2");
  });

  it("без остальных параметров — пустая строка", () => {
    expect(searchWithoutServiceParams("?resume=x&from=notification")).toBe("");
    expect(searchWithoutServiceParams("")).toBe("");
  });
});
