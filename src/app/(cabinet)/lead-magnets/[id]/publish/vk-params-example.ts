/** Параметры рекламы в примере ВКонтакте: макросы VK Рекламы подставят номер кампании и объявления. */
export const VK_PARAMS_EXAMPLE = "utm_source=vk;campaign={{campaign_id}};banner={{banner_id}}";

/** Пример ссылки ВКонтакте с параметрами в `ref_source`; нет `ref_source` — он дописывается, пример не остаётся без параметров. */
export function vkLinkWithParams(url: string): string {
  if (/[?&]ref_source=/.test(url)) return url.replace(/([?&]ref_source=)[^&]*/, `$1${VK_PARAMS_EXAMPLE}`);
  return `${url}${url.includes("?") ? "&" : "?"}ref_source=${VK_PARAMS_EXAMPLE}`;
}
