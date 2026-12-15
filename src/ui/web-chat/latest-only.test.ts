import { describe, expect, it } from "vitest";
import { createLatestOnly } from "./latest-only";

function later<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("только последняя из долгих работ", () => {
  it("поздно закончившаяся прежняя работа не заменяет результат начатой после неё", async () => {
    const latestOnly = createLatestOnly();
    const applied: string[] = [];
    const heavy = later<string>();
    const first = latestOnly(heavy.promise, (value) => applied.push(value));
    const second = latestOnly(Promise.resolve("лёгкое фото"), (value) => applied.push(value));
    await second;
    heavy.resolve("тяжёлое фото");
    await first;
    expect(applied).toEqual(["лёгкое фото"]);
  });

  it("если после работы другую не начинали, результат принимается", async () => {
    const latestOnly = createLatestOnly();
    const applied: string[] = [];
    await latestOnly(Promise.resolve("раз"), (value) => applied.push(value));
    await latestOnly(Promise.resolve("два"), (value) => applied.push(value));
    expect(applied).toEqual(["раз", "два"]);
  });
});
