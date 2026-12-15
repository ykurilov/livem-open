/**
 * Долгая работа, результат которой кладётся в одно место (уменьшение выбранного фото): результат принимается, только
 * если после неё другую не начинали. Иначе фото, выбранное раньше и уменьшавшееся дольше, заменило бы выбранное позже.
 */
export function createLatestOnly() {
  let latest = 0;
  return async function latestOnly<T>(work: Promise<T>, apply: (value: T) => void): Promise<void> {
    const mine = ++latest;
    const value = await work;
    if (mine === latest) apply(value);
  };
}
