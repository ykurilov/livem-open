import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PeopleFilter } from "@/modules/people";
import { filterFromSearchParams, pageFromSearchParams, searchParamsFromFilter } from "./filter-params";

describe("фильтр базы в адресе страницы", () => {
  it("туда и обратно без потерь", () => {
    const filter: PeopleFilter = {
      botIds: [randomUUID()],
      leadMagnetIds: [randomUUID()],
      linkIds: [randomUUID()],
      statuses: ["completed"],
      fieldConditions: [{ fieldId: randomUUID(), kind: "number", min: 5 }],
    };
    const params = Object.fromEntries(searchParamsFromFilter(filter, 2));
    expect(filterFromSearchParams(params)).toEqual({ filter });
    expect(pageFromSearchParams(params)).toBe(2);
  });

  it("приход из «Откуда пришли» — туда и обратно, и для пришедших без ссылки", () => {
    for (const arrival of [
      { leadMagnetId: randomUUID(), linkId: randomUUID(), sinceDay: "2026-10-19" },
      { leadMagnetId: randomUUID(), linkId: null },
    ]) {
      const params = Object.fromEntries(searchParamsFromFilter({ arrival }));
      expect(filterFromSearchParams(params)).toEqual({ filter: { arrival } });
    }
  });

  it("параметры рекламы и поиск по ним — туда и обратно, значение с «=» и «&» не ломается", () => {
    const filter: PeopleFilter = {
      entryParams: [
        { key: "utm_source", value: "vk" },
        { key: "ad", value: "a=b&c d" },
      ],
      entryParamSearch: "весна",
    };
    const search = searchParamsFromFilter(filter).toString();
    const params: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(search)) {
      const previous = params[key];
      params[key] = previous === undefined ? value : [previous, value].flat();
    }
    expect(params).toMatchObject({ param: ["utm_source=vk", "ad=a=b&c d"], paramSearch: "весна" });
    expect(filterFromSearchParams(params)).toEqual({ filter });
  });

  it("параметр без «=» в адресе — испорченный фильтр", () => {
    expect(filterFromSearchParams({ param: "utm_source" })).toMatchObject({ filter: {}, error: expect.any(String) });
  });

  it("испорченный адрес — вся база и пояснение", () => {
    expect(filterFromSearchParams({ fields: "{не json" })).toMatchObject({ filter: {}, error: expect.any(String) });
    expect(filterFromSearchParams({ bot: "not-a-uuid" })).toMatchObject({ filter: {}, error: expect.any(String) });
    expect(pageFromSearchParams({ page: "-3" })).toBe(1);
  });
});
