import { and, eq, inArray, max } from "drizzle-orm";
import { getVersion, returnModeAt, type LeadMagnetSettings, type ReturnAction } from "../lead-magnets";
import { leadMagnets, leadMagnetVersions } from "../lead-magnets/schema";
import type { Person } from "../people";
import type { DatabaseExecutor } from "../platform/db";
import { passages, type PassageStatus } from "./schema";
import { passagesAfterStartOver } from "./start-over";

/** Программа, брошенная ради другого лидмагнита («не завершил»), не закончилась: возврат по ссылке начинает её заново. */
export const PROGRAM_END_STATUSES: readonly PassageStatus[] = ["completed", "term_ended", "blocked"];

/**
 * У человека было прохождение этого лидмагнита на снимке с программой, и оно закончилось: согласием, сроком или
 * блокировкой. Прохождения до «Начать заново» не считаются.
 */
export async function programEnded(tx: DatabaseExecutor, person: Pick<Person, "id" | "conversationsResetAt">, leadMagnetId: string): Promise<boolean> {
  const ended = await tx
    .select({ settings: leadMagnetVersions.settings })
    .from(passages)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, passages.snapshotId))
    .where(
      passagesAfterStartOver(
        person.conversationsResetAt,
        and(eq(passages.personId, person.id), eq(passages.leadMagnetId, leadMagnetId), inArray(passages.status, [...PROGRAM_END_STATUSES])),
      ),
    );
  return ended.some((row) => row.settings.flow?.schedule ?? row.settings.program);
}

/** Опубликованная версия лидмагнита; снят с публикации или удалён — `null`. */
async function publishedVersionOf(db: DatabaseExecutor, leadMagnetId: string): Promise<{ id: string; settings: LeadMagnetSettings } | null> {
  const [published] = await db
    .select({ id: leadMagnetVersions.id, settings: leadMagnetVersions.settings })
    .from(leadMagnets)
    .innerJoin(leadMagnetVersions, eq(leadMagnetVersions.id, leadMagnets.publishedSnapshotId))
    .where(eq(leadMagnets.id, leadMagnetId));
  return published ?? null;
}

/**
 * Настройки, по которым решается возврат закончившего программу: опубликованная версия его лидмагнита. Программа у него
 * закончилась, доигрывать по старому снимку нечего — эксперт сменил режим возврата, и он действует на всех. Лидмагнит
 * снят с публикации или удалён — снимок прохождения.
 */
export async function returnSettingsAfterEnd(
  db: DatabaseExecutor,
  leadMagnetId: string,
  snapshotSettings: LeadMagnetSettings,
): Promise<LeadMagnetSettings> {
  return (await publishedVersionOf(db, leadMagnetId))?.settings ?? snapshotSettings;
}

/**
 * Настройки разговора сейчас. Программа закончилась — снимок прохождения, но режим возврата и указание эксперта о
 * вернувшихся — из опубликованной версии (`returnSettingsAfterEnd`): по ним агент ведёт вернувшегося. Разговор идёт или
 * брошен — снимок как есть. `key` различает версии для кэша служб консультанта.
 */
export async function passageSettingsNow(
  db: DatabaseExecutor,
  passage: { leadMagnetId: string; status: PassageStatus; snapshotId: string },
  snapshotSettings: LeadMagnetSettings,
): Promise<{ settings: LeadMagnetSettings; key: string }> {
  const asIs = { settings: snapshotSettings, key: passage.snapshotId };
  if (!PROGRAM_END_STATUSES.includes(passage.status)) return asIs;
  const published = await publishedVersionOf(db, passage.leadMagnetId);
  if (!published || published.id === passage.snapshotId) return asIs;
  const { returnAfterProgram, returnRestartAfterDays, returnGuidance } = published.settings;
  const { returnRestartAfterDays: _days, ...rest } = snapshotSettings;
  return {
    settings: { ...rest, returnAfterProgram, returnGuidance, ...(returnRestartAfterDays !== undefined && { returnRestartAfterDays }) },
    key: `${passage.snapshotId}+return@${published.id}`,
  };
}

/**
 * Когда у человека закончилась программа (разговор) этого лидмагнита: согласием, сроком или блокировкой; записей несколько —
 * последний конец. Прохождения до «Начать заново» не считаются. Не заканчивалась — `null`.
 */
export async function lastProgramEndAt(tx: DatabaseExecutor, person: Pick<Person, "id" | "conversationsResetAt">, leadMagnetId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: max(passages.endedAt) })
    .from(passages)
    .where(
      passagesAfterStartOver(
        person.conversationsResetAt,
        and(eq(passages.personId, person.id), eq(passages.leadMagnetId, leadMagnetId), inArray(passages.status, [...PROGRAM_END_STATUSES])),
      ),
    );
  return row?.at ?? null;
}

/**
 * Что делать с вернувшимся по ссылке опубликованного снимка сейчас: продолжить, во «Входящие» или заново. Режим «Продолжить,
 * а через N дней — начать заново» решается давностью последнего конца программы этого лидмагнита у человека.
 */
export async function returnActionOf(
  tx: DatabaseExecutor,
  person: Pick<Person, "id" | "conversationsResetAt">,
  target: { leadMagnetId: string; snapshotId: string },
  now: Date,
): Promise<ReturnAction> {
  const settings = (await getVersion(tx, target.snapshotId))?.settings;
  const endedAt = settings?.returnAfterProgram === "continue_then_restart" ? await lastProgramEndAt(tx, person, target.leadMagnetId) : null;
  return returnModeAt(settings, endedAt, now);
}

/** Настройка опубликованного снимка: вернувшегося по ссылке после конца программы — начать заново (сейчас). */
export async function restartsAfterProgram(
  tx: DatabaseExecutor,
  person: Pick<Person, "id" | "conversationsResetAt">,
  target: { leadMagnetId: string; snapshotId: string },
  now: Date,
): Promise<boolean> {
  return (await returnActionOf(tx, person, target, now)) === "restart";
}

/**
 * Человек вернулся по ссылке или кнопке опубликованного лидмагнита, а его программа у него закончилась, и настройка
 * лидмагнита — не «Начать заново»: заново не начинаем. При «Начать заново» — `false`, как новый старт.
 */
export async function returnGoesToInbox(
  tx: DatabaseExecutor,
  person: Pick<Person, "id" | "conversationsResetAt">,
  target: { leadMagnetId: string; snapshotId: string },
  now: Date,
): Promise<boolean> {
  return (await programEnded(tx, person, target.leadMagnetId)) && !(await restartsAfterProgram(tx, person, target, now));
}
