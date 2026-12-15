import { beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ requireUser: vi.fn<() => Promise<unknown>>() }));
const service = vi.hoisted(() => ({
  replaceBotToken: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getBot: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/modules/access", () => access);
vi.mock("@/modules/channels", () => ({ NO_CODE_MODES: [], createBotServiceFromEnv: () => service }));

const { replaceBotTokenAction } = await import("./actions");

const form = (token: string) => {
  const data = new FormData();
  data.set("token", token);
  return data;
};

beforeEach(() => {
  access.requireUser.mockReset().mockResolvedValue({ id: "expert" });
  service.replaceBotToken.mockReset().mockResolvedValue({ ok: true });
  service.getBot.mockReset().mockResolvedValue({ canSendPhotos: true });
});

describe("замена ключа бота ВК", () => {
  it("ключ с правом «Фотографии» — заменён без замечаний", async () => {
    expect(await replaceBotTokenAction("bot", {}, form("vk1.a.new"))).toEqual({ saved: true });
  });

  it("у нового ключа нет права «Фотографии»: ключ заменён — это не ошибка, а предупреждение", async () => {
    service.getBot.mockResolvedValue({ canSendPhotos: false });
    const result = await replaceBotTokenAction("bot", {}, form("vk1.a.new"));
    expect(result.error).toBeUndefined();
    expect(result.saved).toBe(true);
    expect(result.warning).toContain("права «Фотографии» нет");
  });

  it("отказ в замене остаётся ошибкой", async () => {
    service.replaceBotToken.mockResolvedValue({ ok: false, error: "Ключ не подошёл" });
    expect(await replaceBotTokenAction("bot", {}, form("не-ключ"))).toEqual({ error: "Ключ не подошёл" });
  });
});
