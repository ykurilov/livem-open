import { and, arrayContains, eq, gt, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { Clock } from "../platform/clock";
import type { Database } from "../platform/db";
import type { CallBookingChange } from "./port";
import { callBookings, type CallBookingEffect, type CallBookingRow } from "./schema";

/** Как выполнить каждое последствие изменения записи: даёт живой разговор. */
export type CallBookingEffectSteps = Record<CallBookingEffect, (change: CallBookingChange) => Promise<unknown>>;

/** Старше этого не доводим: уведомление или событие через сутки уже ни к чему. */
const RECOVERY_WINDOW_MS = 24 * 60 * 60_000;
const RECOVERY_BATCH = 200;
/** Столько событие «Записался» считается занятым тем, кто его шлёт. Дольше — тот упал, событие можно взять снова. */
const EVENT_CLAIM_LEASE = sql`interval '10 minutes'`;

const dropEffect = (db: Database, bookingId: string, effect: CallBookingEffect, condition?: SQL) =>
  db
    .update(callBookings)
    .set({ effectsPending: sql`nullif(array_remove(${callBookings.effectsPending}, ${effect}), '{}')` })
    .where(and(eq(callBookings.id, bookingId), condition));

/** Снимает последствие с отметки записи: оно больше не нужно или уже сделано. */
export async function dropCallBookingEffect(db: Database, bookingId: string, effect: CallBookingEffect): Promise<void> {
  await dropEffect(db, bookingId, effect);
}

/**
 * Шлёт событие «Записался» один раз. Отметка остаётся до удачи, чтобы падение процесса его не потеряло, а повтор
 * не задваивал: кто занял событие (по времени базы), тот и шлёт; занятое дольше `EVENT_CLAIM_LEASE` можно занять
 * снова. Запись к этому времени отменили или перенесли — событие уже ни к чему, снимаем без отправки.
 */
async function sendBookedEvent(db: Database, change: CallBookingChange, send: () => Promise<unknown>): Promise<void> {
  const bookingId = change.booking.id;
  const [claimed] = await db
    .update(callBookings)
    .set({ eventClaimedAt: sql`now()` })
    .where(
      and(
        eq(callBookings.id, bookingId),
        arrayContains(callBookings.effectsPending, ["event"]),
        or(isNull(callBookings.eventClaimedAt), lt(callBookings.eventClaimedAt, sql`now() - ${EVENT_CLAIM_LEASE}`)),
      ),
    )
    .returning({ status: callBookings.status });
  if (!claimed) return;
  const release = () =>
    db
      .update(callBookings)
      .set({ effectsPending: sql`nullif(array_remove(${callBookings.effectsPending}, 'event'), '{}')`, eventClaimedAt: null })
      .where(eq(callBookings.id, bookingId));
  if (claimed.status !== "booked") {
    await release();
    return;
  }
  try {
    await send();
  } catch (error) {
    await db.update(callBookings).set({ eventClaimedAt: null }).where(eq(callBookings.id, bookingId));
    throw error;
  }
  await release();
}

/**
 * Доводит отмеченные у записи последствия, каждое отдельно: сбой одного не глушит другие и остаётся до подмётчика.
 * Уведомления и напоминание повтор не задваивает — они снимаются с отметки после удачи. Событие сценария — см. `sendBookedEvent`.
 */
export async function applyCallBookingEffects(db: Database, change: CallBookingChange, steps: CallBookingEffectSteps): Promise<void> {
  const [row] = await db.select({ effectsPending: callBookings.effectsPending }).from(callBookings).where(eq(callBookings.id, change.booking.id));
  const failures: unknown[] = [];
  for (const effect of row?.effectsPending ?? []) {
    try {
      if (effect === "event") {
        await sendBookedEvent(db, change, () => steps.event(change));
        continue;
      }
      await steps[effect](change);
      await dropEffect(db, change.booking.id, effect);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; "));
}

/** Каким изменением была запись с отметкой: отмена, перенос (есть прежняя со ссылкой на неё) или новая запись. */
async function changeOf(db: Database, booking: CallBookingRow): Promise<CallBookingChange> {
  if (booking.status === "cancelled") return { kind: "cancelled", booking };
  const [previous] = await db.select().from(callBookings).where(eq(callBookings.rescheduledToId, booking.id));
  return previous ? { kind: "rescheduled", booking, previous } : { kind: "booked", booking };
}

/**
 * Часть задачи `stuck-sweep`: изменение записи зафиксировано, а последствия не доделаны (процесс упал, база моргнула) —
 * доводим. Свежие не трогаем: их ещё доводит сам ход. Возвращает, сколько записей взято.
 */
export async function recoverCallBookingEffects(
  deps: { db: Database; clock: Clock },
  overdueBefore: Date,
  steps: CallBookingEffectSteps,
): Promise<number> {
  const changedAt = sql`coalesce(${callBookings.cancelledAt}, ${callBookings.createdAt})`;
  const rows = await deps.db
    .select()
    .from(callBookings)
    .where(
      and(
        isNotNull(callBookings.effectsPending),
        lt(changedAt, overdueBefore),
        gt(changedAt, new Date(deps.clock.now().getTime() - RECOVERY_WINDOW_MS)),
      ),
    )
    .limit(RECOVERY_BATCH);
  for (const booking of rows) {
    // Перенесённая запись своё отжила: её последствия ушли на новую, старое время слать незачем
    if (booking.status === "rescheduled") {
      await deps.db.update(callBookings).set({ effectsPending: null, eventClaimedAt: null }).where(eq(callBookings.id, booking.id));
      continue;
    }
    await applyCallBookingEffects(deps.db, await changeOf(deps.db, booking), steps).catch((error: unknown) =>
      console.error(`Запись на созвон ${booking.id}: последствия снова не доделаны:`, error instanceof Error ? error.message : error),
    );
  }
  return rows.length;
}
