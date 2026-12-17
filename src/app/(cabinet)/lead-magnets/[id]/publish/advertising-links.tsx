import { CHANNEL_LABELS } from "@/modules/channels";
import { CopyableLink } from "@/ui";
import { vkLinkWithParams } from "./vk-params-example";

/**
 * Ссылки, в которые рекламщик сам вписывает метку, без доступа к кабинету. Правила длинные и нужны не всем:
 * они свёрнуты под «Подробнее», чтобы не стоять перед формой новой ссылки.
 * Примеры не создают записей: метка появится после первого старта человека в боте.
 */
export function AdvertisingLinks({ examples }: { examples: Array<{ channel: string; url: string }> }) {
  const vk = examples.find((example) => example.channel === CHANNEL_LABELS.vk);
  const web = examples.find((example) => example.channel === CHANNEL_LABELS.web);
  return (
    <details className="group text-[length:var(--yk-text-small-size)]">
      <summary className="app-focus w-fit cursor-pointer font-semibold">Рекламщик может сам вписать метку в ссылку — подробнее</summary>
      <div className="mt-3 flex flex-col gap-3">
        <p>
          Замените <code>video_01</code> названием объявления: до 41 знака, латинские буквы, цифры, <code>_</code> и <code>-</code>.
          Остальную часть ссылки не меняйте. Большие и маленькие буквы не различаются.
        </p>
        <ul aria-label="Примеры рекламных ссылок" className="flex flex-col gap-3">
          {examples.map(({ channel, url }) => (
            <li key={channel} className="flex flex-col gap-1">
              <span className="font-semibold">{channel}</span>
              <CopyableLink url={url} channel={channel} />
            </li>
          ))}
        </ul>
        <p className="text-[var(--yk-muted)]">
          Метка появится в отчёте и фильтре «Люди», когда человек начнёт разговор, а не когда откроет ссылку. Если человек
          уже приходил по другой ссылке, засчитается первая.
        </p>
        {vk || web ? (
          <div className="flex flex-col gap-2">
            <p className="font-semibold">Свои параметры рекламы</p>
            <p>
              К ссылке можно добавить любые параметры: источник, кампанию, номер объявления. Они сохранятся при каждом приходе
              человека, и в разделе «Люди» его можно будет найти по ним.
            </p>
            {web ? (
              <p>
                Веб-чат: допишите параметры в конец ссылки как обычно, например <code>?utm_source=vk&amp;utm_campaign=spring</code>.
              </p>
            ) : null}
            {vk ? (
              <>
                <p>
                  ВКонтакте: впишите параметры после <code>ref_source=</code> через точку с запятой.
                  Запятая и черта — часть значения. Номера кампании и объявления
                  VK Реклама подставит сама вместо <code>{"{{campaign_id}}"}</code> и <code>{"{{banner_id}}"}</code>:
                </p>
                <CopyableLink url={vkLinkWithParams(vk.url)} channel={vk.channel} />
                <p className="text-[var(--yk-muted)]">
                  В VK Рекламе в настройках ссылки выберите «REF-метки вручную». Иначе реклама перепишет метку в ссылке своей, и
                  человек попадёт не в тот лидмагнит.
                </p>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}
