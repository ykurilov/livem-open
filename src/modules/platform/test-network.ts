import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";

/**
 * Для тестов: настоящие сокеты на этом компьютере. Обычный прокси с логином (HTTP CONNECT) записывает, куда его просили
 * провести и с каким пропуском, и отказывает (403); с `tunnel` — проводит, но только к получателю на этом компьютере.
 * В интернет тест не ходит.
 */
export interface RecordedConnect {
  target: string;
  authorization: string | null;
}

export async function startConnectProxy(options: { tunnel?: boolean } = {}): Promise<{ url: (login: string, password: string) => string; connects: RecordedConnect[]; close(): Promise<void> }> {
  const connects: RecordedConnect[] = [];
  const server = createServer((_request, response) => response.writeHead(405).end());
  server.on("connect", (request, socket) => {
    const header = request.headers["proxy-authorization"];
    connects.push({ target: request.url ?? "", authorization: typeof header === "string" ? header : null });
    if (!options.tunnel) return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    // Настоящий туннель — только к получателю на этом компьютере
    const [host, port] = (request.url ?? "").split(":");
    if (host !== "127.0.0.1") return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  const port = await listen(server);
  return {
    url: (login, password) => `http://${encodeURIComponent(login)}:${encodeURIComponent(password)}@127.0.0.1:${port}`,
    connects,
    close: () => close(server),
  };
}

/** Адрес, на котором никто не слушает: соединение отклоняется (запрос точно не ушёл). */
export async function refusedBaseUrl(path: string): Promise<string> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return `http://127.0.0.1:${port}${path}`;
}

/**
 * Основной прокси, который принимает запрос целиком и обрывает связь, не ответив: запрос мог дойти до получателя.
 * `received` — сколько запросов он успел принять.
 */
export async function startBreakingServer(path: string): Promise<{ baseUrl: string; received: () => number; close(): Promise<void> }> {
  let received = 0;
  const server = createServer((request) => {
    request.resume();
    request.on("end", () => {
      received++;
      request.socket.destroy();
    });
  });
  const port = await listen(server);
  return { baseUrl: `http://127.0.0.1:${port}${path}`, received: () => received, close: () => close(server) };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

export const basicAuth = (login: string, password: string) => `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;

/** Получатель на этом компьютере: разбирает каждый запрос как `Request` (тип тела, multipart) и отвечает как Telegram. */
export async function startReceiver(): Promise<{ baseUrl: string; requests: Request[]; close(): Promise<void> }> {
  const requests: Request[] = [];
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(name, value);
    requests.push(new Request(`http://receiver${incoming.url}`, { method: incoming.method, headers, ...(chunks.length > 0 && { body: Buffer.concat(chunks) }) }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: 7 } }));
  });
  const port = await listen(server);
  return { baseUrl: `http://127.0.0.1:${port}`, requests, close: () => close(server) };
}
