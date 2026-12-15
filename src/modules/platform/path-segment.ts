/** Часть адреса без `%`-кодирования; битый `%` в адресе — `null`: такого чата нет, а не ошибка сервера. */
export function decodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}
