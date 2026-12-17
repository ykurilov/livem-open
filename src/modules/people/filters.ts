import { and, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { bots } from "../channels/schema";
import { PASSAGE_STATUSES, passages, type PassageStatus } from "../conversations/schema";
import { entryLinks, leadMagnets } from "../lead-magnets/schema";
import { ENTRY_PARAMS_LIMITS } from "../entry-params";
import type { DatabaseExecutor } from "../platform/db";
import { people } from "./schema";
import { firstArrivalCondition } from "./sources";

const ids = z.array(z.uuid()).optional();

const fieldConditionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ fieldId: z.uuid(), kind: z.literal("boolean"), equals: z.boolean() }),
  z.strictObject({ fieldId: z.uuid(), kind: z.literal("choice"), anyOf: z.array(z.string()).min(1) }),
  z
    .strictObject({ fieldId: z.uuid(), kind: z.literal("number"), min: z.number().optional(), max: z.number().optional() })
    .refine((condition) => condition.min === undefined || condition.max === undefined || condition.min <= condition.max, {
      message: "«от» больше «до»",
    }),
  z.strictObject({ fieldId: z.uuid(), kind: z.literal("text"), contains: z.string().trim().min(1) }),
]);

/** Пара «параметр рекламы = значение»: ключ и значение — в пределах `entry-params`. */
const entryParamConditionSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_.-]+$/).max(ENTRY_PARAMS_LIMITS.keyLength),
  value: z.string().min(1).max(ENTRY_PARAMS_LIMITS.valueLength),
});

const peopleFilterSchema = z.strictObject({
  botIds: ids,
  leadMagnetIds: ids,
  linkIds: ids,
  statuses: z.array(z.enum(PASSAGE_STATUSES)).optional(),
  fieldConditions: z.array(fieldConditionSchema).optional(),
  withoutActivePassage: z.boolean().optional(),
  /** Параметры рекламы: каждая пара — у любого прихода человека. */
  entryParams: z.array(entryParamConditionSchema).max(10).optional(),
  /** Часть значения любого параметра рекламы любого прихода, без учёта регистра. Пустая строка — без поиска. */
  entryParamSearch: z
    .string()
    .trim()
    .max(ENTRY_PARAMS_LIMITS.valueLength)
    .transform((search) => search || undefined)
    .optional(),
  /** Пришли впервые в лидмагнит по этой ссылке (`null` — без ссылки) с этого дня по Москве: число «Пришли» в «Откуда пришли». */
  arrival: z
    .strictObject({ leadMagnetId: z.uuid(), linkId: z.uuid().nullable(), sinceDay: z.iso.date().optional() })
    .optional(),
});

/** Условие по полю словаря. Вид условия задаёт тип поля: да/нет, выбор из списка, число, текст. */
export type EntryParamCondition = z.infer<typeof entryParamConditionSchema>;

export type FieldCondition = z.infer<typeof fieldConditionSchema>;

/**
 * Фильтр базы — общий для экрана «Люди» и рассылок (там он хранится в `mailings.filter`).
 * Пустой или не заданный список — без ограничения. Лидмагнит, метка и статус относятся к одному прохождению.
 */
export type PeopleFilter = z.infer<typeof peopleFilterSchema>;

export class InvalidPeopleFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPeopleFilterError";
  }
}

/** Проверяет фильтр из формы или из базы. Пустые списки отбрасываются. */
export function parsePeopleFilter(input: unknown): PeopleFilter {
  const parsed = peopleFilterSchema.safeParse(input);
  if (!parsed.success) throw new InvalidPeopleFilterError(`Фильтр не подходит: ${z.prettifyError(parsed.error)}`);
  return Object.fromEntries(
    Object.entries(parsed.data).filter(([, value]) => !(Array.isArray(value) && value.length === 0) && value !== undefined),
  ) as PeopleFilter;
}

const filled = <T>(list: readonly T[] | undefined): list is readonly T[] => Boolean(list && list.length > 0);

function fieldConditionSql(condition: FieldCondition): SQL {
  const value = sql`${people.fieldValues} -> ${condition.fieldId}`;
  switch (condition.kind) {
    case "boolean":
      return sql`${value} = ${JSON.stringify(condition.equals)}::jsonb`;
    case "choice":
      return sql`${value} in (${sql.join(
        condition.anyOf.map((option) => sql`${JSON.stringify(option)}::jsonb`),
        sql`, `,
      )})`;
    case "number": {
      // Только настоящие числа: строка «40» под «больше 20» не попадает
      // CASE: Postgres не обещает проверить тип раньше приведения
      const number = sql`(case when jsonb_typeof(${value}) = 'number' then (${people.fieldValues} ->> ${condition.fieldId})::numeric end)`;
      return sql.join(
        [
          sql`jsonb_typeof(${value}) = 'number'`,
          ...(condition.min !== undefined ? [sql`${number} >= ${condition.min}`] : []),
          ...(condition.max !== undefined ? [sql`${number} <= ${condition.max}`] : []),
        ],
        sql` and `,
      );
    }
    case "text": {
      const pattern = containsPattern(condition.contains);
      return sql`jsonb_typeof(${value}) = 'string' and (${people.fieldValues} ->> ${condition.fieldId}) ilike ${pattern}`;
    }
  }
}

/** Шаблон `ilike` «содержит»: `%`, `_` и `\\` ищутся буквально. */
function containsPattern(text: string): string {
  return `%${text.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** Условие отбора людей по фильтру — для любого запроса к `people`. `undefined` — без ограничений. */
export function peopleFilterCondition(filter: PeopleFilter): SQL | undefined {
  const parts: SQL[] = [];
  if (filled(filter.botIds)) parts.push(inArray(people.botId, [...filter.botIds]));

  const passageParts: SQL[] = [];
  if (filled(filter.leadMagnetIds)) passageParts.push(inArray(passages.leadMagnetId, [...filter.leadMagnetIds]));
  if (filled(filter.linkIds)) passageParts.push(inArray(passages.entryLinkId, [...filter.linkIds]));
  if (filled(filter.statuses)) passageParts.push(inArray(passages.status, [...filter.statuses]));
  if (passageParts.length > 0)
    parts.push(sql`exists (select 1 from ${passages} where ${and(eq(passages.personId, people.id), ...passageParts)})`);

  if (filter.arrival) parts.push(firstArrivalCondition(filter.arrival, people.id));

  if (filter.withoutActivePassage)
    parts.push(sql`not exists (select 1 from ${passages} where ${and(eq(passages.personId, people.id), eq(passages.status, "active"))})`);

  for (const condition of filter.fieldConditions ?? []) parts.push(fieldConditionSql(condition));

  // Пара — у любого прихода; `@>` идёт по индексу `passages_entry_params`
  for (const { key, value } of filter.entryParams ?? [])
    parts.push(
      sql`exists (select 1 from ${passages} where ${passages.personId} = ${people.id} and ${passages.entryParams} @> ${JSON.stringify({ [key]: value })}::jsonb)`,
    );
  if (filter.entryParamSearch)
    parts.push(
      sql`exists (select 1 from ${passages}, jsonb_each_text(${passages.entryParams}) as entry_param where ${passages.personId} = ${people.id} and entry_param.value ilike ${containsPattern(filter.entryParamSearch)})`,
    );
  return parts.length > 0 ? and(...parts) : undefined;
}

export async function countPeople(db: DatabaseExecutor, filter: PeopleFilter): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(people).where(peopleFilterCondition(filter));
  return row?.count ?? 0;
}

export interface PersonListItem {
  id: string;
  displayName: string | null;
  channel: typeof people.$inferSelect.channel;
  botTitle: string;
  blockedAt: Date | null;
  createdAt: Date;
  /** Откуда человек, если пришёл не через лидмагнит. */
  source: typeof people.$inferSelect.source;
  /** Последнее начатое прохождение. */
  lastPassage: { leadMagnetName: string; status: PassageStatus } | null;
}

/** Люди по фильтру, новые сверху. */
export async function listPeople(
  db: DatabaseExecutor,
  filter: PeopleFilter,
  page: { limit: number; offset: number } = { limit: 50, offset: 0 },
): Promise<PersonListItem[]> {
  // Сначала страница людей, потом их последние прохождения: иначе последнее прохождение ищется у каждого человека в базе
  const onPage = db
    .select({
      id: people.id,
      displayName: people.displayName,
      channel: people.channel,
      botTitle: sql<string>`${bots.title}`.as("bot_title"),
      blockedAt: people.blockedAt,
      createdAt: people.createdAt,
      source: people.source,
    })
    .from(people)
    .innerJoin(bots, eq(bots.id, people.botId))
    .where(peopleFilterCondition(filter))
    .orderBy(desc(people.createdAt), desc(people.id))
    .limit(page.limit)
    .offset(page.offset)
    .as("page");

  const lastPassage = db
    .select({ leadMagnetId: passages.leadMagnetId, status: passages.status })
    .from(passages)
    .where(eq(passages.personId, onPage.id))
    .orderBy(desc(passages.startedAt))
    .limit(1)
    .as("last_passage");

  const rows = await db
    .select({
      id: onPage.id,
      displayName: onPage.displayName,
      channel: onPage.channel,
      botTitle: onPage.botTitle,
      blockedAt: onPage.blockedAt,
      createdAt: onPage.createdAt,
      source: onPage.source,
      leadMagnetName: sql<string>`${leadMagnets.draft} ->> 'name'`,
      status: lastPassage.status,
    })
    .from(onPage)
    .leftJoinLateral(lastPassage, sql`true`)
    .leftJoin(leadMagnets, eq(leadMagnets.id, lastPassage.leadMagnetId))
    .orderBy(desc(onPage.createdAt), desc(onPage.id));

  return rows.map(({ leadMagnetName, status, ...row }) => ({
    ...row,
    lastPassage: status ? { leadMagnetName: leadMagnetName ?? "", status } : null,
  }));
}

export interface PeopleFilterOptions {
  bots: Array<{ id: string; title: string; channel: typeof people.$inferSelect.channel }>;
  leadMagnets: Array<{ id: string; name: string }>;
  /** Ссылки с меткой (основные ссылки без метки не нужны: их отличает лидмагнит). */
  links: Array<{ id: string; label: string; leadMagnetName: string }>;
  /** Встречавшиеся параметры рекламы и их значения, частые первыми. */
  entryParams: Array<{ key: string; values: string[] }>;
}

/** Сколько ключей и значений у ключа предлагает фильтр: остальное находит поиск по параметрам. */
const ENTRY_PARAM_KEYS_SHOWN = 50;
const ENTRY_PARAM_VALUES_SHOWN = 100;
/** Варианты — из приходов за последние дни: старые кампании не тянут чтение всей истории. Их людей находит поиск. */
const ENTRY_PARAM_OPTIONS_DAYS = 90;

/**
 * Ключи и значения для фильтра. Читаются только свежие приходы с параметрами (частичный индекс
 * `passages_with_entry_params` по началу прихода), один раз (`materialized`). Топ ключей считается отдельно, значения
 * каждого ключа — своим пределом (`lateral`): ключ с тысячами номеров кликов не вытесняет редкие ключи.
 */
async function listEntryParamOptions(db: DatabaseExecutor): Promise<PeopleFilterOptions["entryParams"]> {
  const { rows } = await db.execute<{ key: string; values: string[] }>(sql`
    with recent as materialized (
      select ${passages.entryParams} as params from ${passages}
      where ${passages.entryParams} <> '{}'::jsonb and ${passages.startedAt} >= now() - make_interval(days => ${ENTRY_PARAM_OPTIONS_DAYS})
    ),
    top_keys as (
      select key, count(*) as uses from recent, jsonb_object_keys(recent.params) as key
      group by key order by uses desc, key limit ${ENTRY_PARAM_KEYS_SHOWN}
    )
    select top_keys.key, key_values.values from top_keys
    cross join lateral (
      select array_agg(value order by uses desc, value) as values from (
        select recent.params ->> top_keys.key as value, count(*) as uses from recent
        where recent.params ? top_keys.key
        group by 1 order by uses desc, value limit ${ENTRY_PARAM_VALUES_SHOWN}
      ) as counted
    ) as key_values
    order by top_keys.uses desc, top_keys.key`);
  return rows.map(({ key, values }) => ({ key, values }));
}

/**
 * Из чего выбирать в фильтре: боты, лидмагниты, метки ссылок, параметры рекламы. Поля — из словаря (`listFields`).
 * `entryParams: false` — экрану без фильтра по параметрам их варианты не считаются.
 */
export async function listPeopleFilterOptions(db: DatabaseExecutor, options: { entryParams?: boolean } = {}): Promise<PeopleFilterOptions> {
  const [botRows, leadRows, linkRows, entryParams] = await Promise.all([
    db.select({ id: bots.id, title: bots.title, channel: bots.channel }).from(bots).orderBy(bots.title),
    db.select({ id: leadMagnets.id, name: sql<string>`${leadMagnets.draft} ->> 'name'` }).from(leadMagnets).orderBy(desc(leadMagnets.createdAt)),
    db
      .select({ id: entryLinks.id, label: entryLinks.label, leadMagnetName: sql<string>`${leadMagnets.draft} ->> 'name'` })
      .from(entryLinks)
      .innerJoin(leadMagnets, eq(leadMagnets.id, entryLinks.leadMagnetId))
      .where(isNotNull(entryLinks.label))
      .orderBy(entryLinks.label),
    options.entryParams === false ? [] : listEntryParamOptions(db),
  ]);
  return { bots: botRows, leadMagnets: leadRows, links: linkRows.map((link) => ({ ...link, label: link.label! })), entryParams };
}
