import { describe, expect, it } from "vitest";
import { VK_PARAMS_EXAMPLE, vkLinkWithParams } from "./vk-params-example";

describe("пример ссылки ВКонтакте с параметрами рекламы", () => {
  it("параметры встают на место кода в ref_source", () => {
    expect(vkLinkWithParams("https://vk.me/club1?ref=abc&ref_source=abc")).toBe(`https://vk.me/club1?ref=abc&ref_source=${VK_PARAMS_EXAMPLE}`);
  });

  it("ссылка без ref_source — параметры дописываются, а не пропадают", () => {
    expect(vkLinkWithParams("https://vk.me/club1?ref=abc")).toBe(`https://vk.me/club1?ref=abc&ref_source=${VK_PARAMS_EXAMPLE}`);
    expect(vkLinkWithParams("https://vk.me/club1")).toBe(`https://vk.me/club1?ref_source=${VK_PARAMS_EXAMPLE}`);
  });
});
