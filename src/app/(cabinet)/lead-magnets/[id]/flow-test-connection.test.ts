import type { AgentFlow } from "@ykurilov/agent-chat-flows/format";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewFlowTestConnection } from "./flow-test-connection";

afterEach(() => vi.unstubAllGlobals());

// Сценарий серверу не уходит: подключение шлёт только id лидмагнита
const flow = {} as AgentFlow;

function connection() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ chatId: "chat-1" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const onChanged = vi.fn();
  const onRestarted = vi.fn();
  const testChat = previewFlowTestConnection({ leadMagnetId: "lead-1", renderChat: () => null, onRestarted, onChanged });
  return { testChat, onChanged, onRestarted };
}

describe("тестовый чат доски: «Автоответ» узнаёт, что разговор изменился", () => {
  it("перемотка времени (на час, к следующему дню, к следующему сообщению) — разговор изменился", async () => {
    const { testChat, onChanged } = connection();
    await testChat.advance("chat-1", 60_000);
    await testChat.advanceToNextDay!("chat-1");
    await testChat.advanceToNextFirstMessage!("chat-1");
    expect(onChanged).toHaveBeenCalledTimes(3);
  });

  it("первое открытие берёт идущий разговор и ничего не меняет; «Начать заново» — меняет", async () => {
    const { testChat, onChanged, onRestarted } = connection();
    await testChat.start(flow);
    expect(onChanged).not.toHaveBeenCalled();
    await testChat.start(flow);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onRestarted).toHaveBeenCalledTimes(1);
  });

  it("чтение места в сценарии разговор не меняет", async () => {
    const { testChat, onChanged } = connection();
    await testChat.readRun("chat-1");
    expect(onChanged).not.toHaveBeenCalled();
  });
});
