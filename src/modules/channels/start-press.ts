/** Команда старта, как её дают адаптеры: голый `/start` (кнопка «Старт», кнопка ВК «Начать» без кода) или `/start <код>`. */
const START_COMMAND = /^\/start(?:@\w+)?(?:\s+\S+)?$/;

/** Подпись кнопки ВК «Начать»: по ссылке с кодом адаптер оставляет её текст как есть. */
const VK_START_BUTTON = /^(?:начать|start)$/i;

/**
 * Человек нажал старт бота, а не написал своё. ВК прикладывает код ссылки и к обычному сообщению, если человек заново
 * открыл бота по ссылке: такой текст — слова человека, на них нужен ответ. Пустой вход по ссылке без вложения — тоже
 * старт (так приходит вход по ссылке Senler и тихий вход ВК); вложение без подписи — сообщение человека.
 */
export function isStartPress(message: { text: string; startCode?: string | null; attachmentKind?: string | null }): boolean {
  const text = message.text.trim();
  if (START_COMMAND.test(text)) return true;
  if (!message.startCode) return false;
  return VK_START_BUTTON.test(text) || (text === "" && !message.attachmentKind);
}
