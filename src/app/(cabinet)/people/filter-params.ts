import { InvalidPeopleFilterError, parsePeopleFilter, type PeopleFilter } from "@/modules/people";

import { ARRIVED_WITHOUT_LINK } from "./filter-url";

export { searchParamsFromFilter } from "./filter-url";

export type SearchParams = Record<string, string | string[] | undefined>;

/** `param=ключ=значение`: ключ без «=», значение — всё после первого «=». Без «=» — испорченный фильтр. */
function entryParamFromSearchParam(param: string): { key: string; value: string } {
  const separator = param.indexOf("=");
  if (separator < 0) throw new InvalidPeopleFilterError("Параметр рекламы в адресе без «=».");
  return { key: param.slice(0, separator), value: param.slice(separator + 1) };
}

const list = (value: string | string[] | undefined) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/**
 * Фильтр базы из адреса страницы: `bot`, `lead`, `link`, `status`, `fields` (условия по полям в JSON);
 * приход из «Откуда пришли» — `arrivedLead`, `arrivedLink` (`none` — без ссылки), `arrivedSince`;
 * параметры рекламы — `param=ключ=значение` (повторяется) и `paramSearch`.
 */
export function filterFromSearchParams(params: SearchParams): { filter: PeopleFilter; error?: string } {
  try {
    const fields = list(params.fields)[0];
    const [arrivedLead, arrivedLink, arrivedSince] = [params.arrivedLead, params.arrivedLink, params.arrivedSince].map((value) => list(value)[0]);
    const filter = parsePeopleFilter({
      botIds: list(params.bot),
      leadMagnetIds: list(params.lead),
      linkIds: list(params.link),
      statuses: list(params.status),
      ...(fields && { fieldConditions: JSON.parse(fields) }),
      entryParams: list(params.param).map(entryParamFromSearchParam),
      entryParamSearch: list(params.paramSearch)[0],
      ...(arrivedLead !== undefined && {
        arrival: {
          leadMagnetId: arrivedLead,
          linkId: arrivedLink === ARRIVED_WITHOUT_LINK ? null : arrivedLink,
          ...(arrivedSince !== undefined && { sinceDay: arrivedSince }),
        },
      }),
    });
    return { filter };
  } catch (error) {
    if (error instanceof InvalidPeopleFilterError || error instanceof SyntaxError)
      return { filter: {}, error: "Фильтр в адресе испорчен — показана вся база." };
    throw error;
  }
}

/** Дальше страниц не бывает: 50 × 100 000 = 5 млн человек. */
const MAX_PAGE = 100_000;

export function pageFromSearchParams(params: SearchParams): number {
  const page = Number(list(params.page)[0]);
  return Number.isSafeInteger(page) && page > 1 ? Math.min(page, MAX_PAGE) : 1;
}
