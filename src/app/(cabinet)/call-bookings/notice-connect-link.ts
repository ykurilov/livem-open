/**
 * Ссылка на бота, по которой эксперт нажимает «Старт». Нужна, пока бот ждёт «Старта»; у подключённого бота, который подключают
 * заново, — пока не сменится время подключения. Отключённому ссылка не нужна: её код уже мёртв.
 */
export function noticeConnectLink(
  bot: { state: "connected" | "waiting" | "off"; connectedAt: string | null },
  connectedBefore: string | null,
  link: string | undefined,
): string | undefined {
  if (bot.state === "off") return undefined;
  if (bot.state === "connected" && bot.connectedAt !== connectedBefore) return undefined;
  return link;
}
