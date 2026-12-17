import { describe, expect, it } from "vitest";
import { ENTRY_PARAMS_LIMITS, entryParamsFromPairs, entryParamsFromRefSource, normalizeEntryParams } from ".";

describe("параметры из ref_source ВКонтакте", () => {
  it("пары через точку с запятой, ключи — маленькими буквами", () => {
    expect(entryParamsFromRefSource("utm_source=vk;Campaign=123;banner=456")).toEqual({ utm_source: "vk", campaign: "123", banner: "456" });
  });

  it("разделители пар — «;» и «&»; запятая и черта — часть значения", () => {
    expect(entryParamsFromRefSource("a=1&b=2;c=3")).toEqual({ a: "1", b: "2", c: "3" });
    expect(entryParamsFromRefSource("utm_term=купить,дёшево;tag=a|b")).toEqual({ utm_term: "купить,дёшево", tag: "a|b" });
  });

  it("закодированные «&», «;» и «=» внутри значения не рвут пару: сначала делим, потом раскодируем", () => {
    expect(entryParamsFromRefSource("ad=a%26b;q=x%3By;f=1%3D2&next=ok")).toEqual({ ad: "a&b", q: "x;y", f: "1=2", next: "ok" });
    expect(entryParamsFromRefSource("ad=%D0%B2%D0%B5%D1%81%D0%BD%D0%B0")).toEqual({ ad: "весна" });
  });

  it("закодированная строка раскодируется", () => {
    expect(entryParamsFromRefSource("utm_source%3Dvk%26campaign%3D123")).toEqual({ utm_source: "vk", campaign: "123" });
    expect(entryParamsFromRefSource("utm_source%3dvk%3Bad%3D%D0%B2%D0%B5%D1%81%D0%BD%D0%B0")).toEqual({ utm_source: "vk", ad: "весна" });
  });

  it("сломанное кодирование не роняет разбор", () => {
    expect(entryParamsFromRefSource("a=100%;b=2")).toEqual({ a: "100%", b: "2" });
  });

  it("строка без «=» — не параметры: это код старта", () => {
    expect(entryParamsFromRefSource("69diuTcj")).toBeNull();
    expect(entryParamsFromRefSource("69diuTcj__ad_campaign__video_01")).toBeNull();
    expect(entryParamsFromRefSource("")).toBeNull();
  });

  it("значение может содержать «=»: делим по первому", () => {
    expect(entryParamsFromRefSource("q=a=b")).toEqual({ q: "a=b" });
  });

  it("плохие ключи, пустые значения и повторы отбрасываются", () => {
    expect(entryParamsFromRefSource("=x;bad key=1;ключ=2;ok=;dup=1;dup=2;good=yes")).toEqual({ dup: "1", good: "yes" });
  });

  it("одни плохие пары — пустой набор, а не код старта", () => {
    expect(entryParamsFromRefSource("bad key=1")).toEqual({});
  });

  it("макрос, который не подставился, сохраняется как текст", () => {
    expect(entryParamsFromRefSource("campaign={{campaign_id}}")).toEqual({ campaign: "{{campaign_id}}" });
  });
});

describe("пределы", () => {
  it("не больше 20 пар", () => {
    const raw = Array.from({ length: 50 }, (_, index) => `k${index}=v`).join(";");
    const params = entryParamsFromRefSource(raw)!;
    expect(Object.keys(params)).toHaveLength(ENTRY_PARAMS_LIMITS.pairs);
    expect(params.k0).toBe("v");
  });

  it("ключ длиннее 40 знаков отбрасывается, значение длиннее 200 обрезается", () => {
    const params = entryParamsFromRefSource(`${"k".repeat(41)}=1;long=${"x".repeat(500)}`)!;
    expect(params).toEqual({ long: "x".repeat(ENTRY_PARAMS_LIMITS.valueLength) });
  });

  it("управляющие знаки убираются, пробелы по краям обрезаются", () => {
    expect(entryParamsFromRefSource("a= x\u0000y\u001f ;b=\u0007")).toEqual({ a: "xy" });
  });

  it("огромная строка разбирается быстро и не целиком", () => {
    const raw = "a=1;" + "x".repeat(5_000_000);
    const started = performance.now();
    expect(entryParamsFromRefSource(raw)).toEqual({ a: "1" });
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("ключи прототипа объекта не ломают набор", () => {
    const params = entryParamsFromRefSource("__proto__=1;constructor=2")!;
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
    expect(params.constructor).toBe("2");
    expect(Object.keys(params)).toEqual(["__proto__", "constructor"]);
  });
});

describe("параметры из адреса веб-чата", () => {
  it("берёт пары, пропуская служебные", () => {
    expect(
      entryParamsFromPairs(
        [
          ["utm_source", "vk"],
          ["click", "42"],
          ["from", "notification"],
          ["resume", "secret"],
        ],
        { skip: ["from", "resume"] },
      ),
    ).toEqual({ utm_source: "vk", click: "42" });
  });

  it("служебный ключ пропускается в любом регистре", () => {
    expect(entryParamsFromPairs([["FROM", "x"]], { skip: ["from"] })).toEqual({});
  });

  it("мусор вместо пар — пустой набор", () => {
    expect(entryParamsFromPairs("oops" as unknown)).toEqual({});
    expect(entryParamsFromPairs([["a"], [1, 2], null, ["b", "2"]] as unknown)).toEqual({ b: "2" });
  });
});

describe("проверка сохранённого набора", () => {
  it("оставляет только подходящие пары", () => {
    expect(normalizeEntryParams({ ok: "1", "bad key": "2", n: 3 })).toEqual({ ok: "1" });
    expect(normalizeEntryParams(null)).toEqual({});
    expect(normalizeEntryParams(["a"])).toEqual({});
  });
});
