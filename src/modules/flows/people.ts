import type { FlowPeople } from "@ykurilov/agent-chat-flows";
import { desc, eq, isNotNull, sql } from "drizzle-orm";
import { previewConversations } from "../consultant/schema";
import { passages } from "../conversations/schema";
import { leadMagnets } from "../lead-magnets/schema";
import { people } from "../people/schema";
import { isPreviewOwner } from "../platform/cabinet-owner";
import type { Database } from "../platform/db";

/** Тестовые разговоры, открытые сейчас в «Проверке». */
const currentPreviews = sql`${previewConversations.chatId} in (select ${leadMagnets.previewChatId} from ${leadMagnets} where ${leadMagnets.previewChatId} is not null)`;

/**
 * Человек, чей чат сценария у `ownerId`. Обычно это он сам. У чатов склеенной записи владелец — прежний id
 * удалённого человека (`passages.chat_owner_id`): тогда это человек, в которого запись склеили.
 */
export async function personIdOfOwner(db: Database, ownerId: string): Promise<string> {
  const [own] = await db.select({ id: people.id }).from(people).where(eq(people.id, ownerId));
  if (own) return own.id;
  const [merged] = await db.select({ personId: passages.personId }).from(passages).where(eq(passages.chatOwnerId, ownerId)).limit(1);
  return merged?.personId ?? ownerId;
}

/**
 * Пояс человека для сценария: один на все его разговоры, в `people.time_zone`. Узнаёт его SDK (`flow_time_zone`).
 * У тестовых чатов эксперта — в тестовом разговоре: «Проверка» не трогает «Базу».
 */
export function leadMagnetPeople(db: Database): FlowPeople {
  return {
    async readTimeZone(ownerId) {
      if (isPreviewOwner(ownerId)) {
        const [row] = await db
          .select({ timeZone: previewConversations.timeZone })
          .from(previewConversations)
          .where(sql`${currentPreviews} and ${isNotNull(previewConversations.timeZone)}`)
          .orderBy(desc(previewConversations.createdAt))
          .limit(1);
        return row?.timeZone ?? null;
      }
      const [row] = await db.select({ timeZone: people.timeZone }).from(people).where(eq(people.id, await personIdOfOwner(db, ownerId)));
      return row?.timeZone ?? null;
    },

    async writeTimeZone(ownerId, timeZone) {
      if (isPreviewOwner(ownerId)) {
        await db.update(previewConversations).set({ timeZone }).where(currentPreviews);
        return;
      }
      await db.update(people).set({ timeZone }).where(eq(people.id, await personIdOfOwner(db, ownerId)));
    },
  };
}
