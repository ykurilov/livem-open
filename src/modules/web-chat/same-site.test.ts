import { describe, expect, it } from "vitest";
import { webChatRequestRefusal } from "./same-site";

const request = (headers: Record<string, string>) => new Headers(headers);
const JSON_TYPE = { "content-type": "application/json" };

describe("запрос веб-чата со своей страницы", () => {
  it("своя страница — проходит; запрос сервера без заголовков браузера — тоже", () => {
    expect(webChatRequestRefusal(request({ ...JSON_TYPE, "sec-fetch-site": "same-origin", origin: "https://chat.example" }), { json: true })).toBeNull();
    expect(webChatRequestRefusal(request({ ...JSON_TYPE, host: "chat.example", origin: "https://chat.example" }), { json: true })).toBeNull();
    expect(webChatRequestRefusal(request({ ...JSON_TYPE, "x-forwarded-host": "chat.example", origin: "https://chat.example" }), { json: true })).toBeNull();
    expect(webChatRequestRefusal(request(JSON_TYPE), { json: true })).toBeNull();
  });

  it("чужой сайт — отказ: и по признаку браузера, и по Origin у браузера без него", () => {
    for (const site of ["cross-site", "same-site"])
      expect(webChatRequestRefusal(request({ ...JSON_TYPE, "sec-fetch-site": site, origin: "https://evil.example" }), { json: true })).toMatchObject({ status: 403 });
    expect(webChatRequestRefusal(request({ ...JSON_TYPE, host: "chat.example", origin: "https://evil.example" }), { json: true })).toMatchObject({ status: 403 });
    expect(webChatRequestRefusal(request({ ...JSON_TYPE, host: "chat.example", origin: "null" }), { json: true })).toMatchObject({ status: 403 });
  });

  it("вход ждёт JSON: форма с чужого сайта (text/plain с телом-JSON) не проходит даже без признаков браузера", () => {
    expect(webChatRequestRefusal(request({ "content-type": "text/plain" }), { json: true })).toMatchObject({ status: 415 });
    expect(webChatRequestRefusal(request({}), { json: true })).toMatchObject({ status: 415 });
    expect(webChatRequestRefusal(request({ "content-type": "multipart/form-data; boundary=x", "sec-fetch-site": "same-origin" }), { json: false })).toBeNull();
  });
});
