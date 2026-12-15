import { and, eq, or, sql } from "drizzle-orm";
import { passages } from "../conversations/schema";
import { people } from "../people/schema";
import type { Clock } from "../platform/clock";
import type { Database } from "../platform/db";
import type { JobEnqueuer } from "../platform/queue";
import { senlerAddedSubscribers, senlerConnections, senlerSubscribeAttempts } from "./schema";

const MINUTE_MS = 60_000;
/**
 * Возраст попытки (с момента, как поставлена задача добавить в Senler), с которого подметальщик ставит добавление заново:
 * повторы очереди кончаются примерно через 5 минут. Между попытками растущие паузы — отказ ключа или запрет человека не
 * повторяется каждую минуту сутки.
 */
const RETRY_AT_AGE_MINUTES = [6, 30, 120, 480, 1380];
/** Подметальщик идёт раз в минуту: окно шире шага, чтобы пропущенный запуск не съел попытку. Лишняя задача безвредна. */
const WINDOW_MINUTES = 3;

export interface SenlerSweepDependencies {
  db: Database;
  queue: JobEnqueuer;
  clock: Clock;
}

/**
 * Подметальщик Senler (конституция I, лид не теряется): Senler не отвечал дольше повторов очереди — человека нет в группе,
 * и больше никто к нему не вернётся. Для попыток в боте ВК, где человека нет в `senler_added_subscribers` (в группе из
 * самой попытки: выбранную позже эксперт мог сменить), ставит `senler-subscribe` заново. Возраст — от попытки, а не от
 * старта прохождения: в бот человек мог перейти из веб-чата сильно позже. Возвращает, сколько задач поставил.
 */
export async function sweepSenlerSubscriptions(deps: SenlerSweepDependencies): Promise<number> {
  const now = deps.clock.now().getTime();
  const inWindow = RETRY_AT_AGE_MINUTES.map((age) => {
    const newest = new Date(now - age * MINUTE_MS);
    const oldest = new Date(now - (age + WINDOW_MINUTES) * MINUTE_MS);
    return sql`(${senlerSubscribeAttempts.createdAt} > ${oldest} and ${senlerSubscribeAttempts.createdAt} <= ${newest})`;
  });
  const candidates = await deps.db
    .select({ id: senlerSubscribeAttempts.passageId, botId: people.botId, vkUserId: people.externalUserId, groupId: senlerSubscribeAttempts.groupId })
    .from(senlerSubscribeAttempts)
    .innerJoin(passages, eq(passages.id, senlerSubscribeAttempts.passageId))
    .innerJoin(people, eq(people.id, passages.personId))
    .innerJoin(senlerConnections, eq(senlerConnections.botId, people.botId))
    .where(and(eq(people.channel, "vk"), or(...inWindow)));
  let queued = 0;
  for (const candidate of candidates) {
    const [added] = await deps.db
      .select({ groupId: senlerAddedSubscribers.groupId })
      .from(senlerAddedSubscribers)
      .where(and(eq(senlerAddedSubscribers.botId, candidate.botId), eq(senlerAddedSubscribers.vkUserId, candidate.vkUserId), eq(senlerAddedSubscribers.groupId, candidate.groupId)));
    if (added) continue;
    await deps.queue.enqueue("senler-subscribe", { passageId: candidate.id }, { singletonKey: candidate.id });
    queued += 1;
  }
  return queued;
}
