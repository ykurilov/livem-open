import type { AgentSettings, StepContext } from "@ykurilov/agent-chat-core";
import { createImageLibrary, type ImageSource } from "@ykurilov/agent-chat-image-library";
import { createVideoLibrary, type VideoSource } from "@ykurilov/agent-chat-videos";
import type { PersonLinkTools } from "@ykurilov/agent-chat-web-tools";
import { logToolCalls } from "../agent-log/capture";
import { agentContinuesAfterEnd, type LeadMagnetSettings } from "../lead-magnets";
import type { DatabaseExecutor } from "../platform/db";
import { getImages } from "../images";
import { getVideos } from "../videos";
import { getKnowledgeBases, type KnowledgeBaseWithText } from "../knowledge";
import { AGENT_TIME_ZONE, PROVIDER_FALLBACK } from "../platform/models-catalog";
import { buildConsultantInstruction } from "./instruction";
import type { ConversationStore } from "./preview-store";
import { oneImagePerReply, oneVideoPerReply } from "./one-per-reply";
import { createConsultantTools } from "./tools";
import { QUICK_REPLIES_TOOL } from "./quick-replies";
import { appDomainsIn } from "./app-address";
import { leadMagnetKnownTexts } from "./known-texts";
import { viewsLinks } from "./instruction";
import { FLOW_STATE_KEY } from "@ykurilov/agent-chat-flows";
import { stageCardsBlock } from "../sales-cards/sales-cards";
import { enabledMessengerHandoff } from "../messenger-handoff/setting";
import { createMessengerHandoffTool, IN_WEB_CHAT, type MessengerHandoffPort } from "../messenger-handoff/tool";
import { enabledCallBooking } from "../booking/setting";
import { createCallBookingTools, type CallBookingPort } from "../booking/tool";
import { createExpertHandoverTool, type ExpertHandoverPort } from "./expert-handover";

/** Общие на процесс: настройки пересоздаются каждый ход, а помнить показанный ролик и картинку надо весь ответ. */
const limitVideosPerReply = oneVideoPerReply();
const limitImagesPerReply = oneImagePerReply();

/**
 * Настройки агента консультанта для одной версии лидмагнита. Инструкция неизменна — начало запроса из кэша модели.
 * Сценарий SDK (`flow.withChat`) добавляет к ним свою инструкцию, служебные инструменты и строки хвоста.
 */
export function consultantAgentSettings(input: {
  settings: LeadMagnetSettings;
  store: ConversationStore;
  /** Ролики, разрешённые этой версии. Нет разрешённых — инструментов видео у консультанта нет вовсе. */
  videos: VideoSource;
  /** Картинки, разрешённые этой версии. Нет разрешённых — инструментов картинок у консультанта нет вовсе. */
  images: ImageSource;
  /** Просмотр ссылки человека; нужен, только если он включён в настройках. Нет ключа Firecrawl — `null`. */
  personLink?: PersonLinkTools | null;
  /** Наш хвост хода в конце запроса каждого шага, мимо истории (`consultantStepContext`); строки сценария — после него. */
  stepContext?: StepContext;
  /** День программы чата: в него записывается ответ на продажу. Нет — день 1. */
  dayOf?(chat: { ownerId: string; chatId: string }): Promise<number>;
  /** Тексты живых баз знаний версии (`liveConsultantVersion`): последний раздел неизменной инструкции. */
  knowledge?: readonly KnowledgeBaseWithText[];
  /** Переход из веб-чата в мессенджер; нужен, только если он включён в настройках. */
  messengerHandoff?: MessengerHandoffPort;
  /** Запись на созвон; нужна, только если она включена в настройках. */
  callBooking?: CallBookingPort;
  /** Передача вопроса вернувшегося человека эксперту; инструмент — только у версии с «Агент продолжит разговор». */
  expertHandover?: ExpertHandoverPort;
}): AgentSettings {
  const personLink = viewsLinks(input.settings) ? (input.personLink ?? null) : null;
  const appDomains = appDomainsIn(leadMagnetKnownTexts(input.settings));
  const videoLibrary = input.settings.videoIds.length > 0 ? createVideoLibrary({ source: input.videos }) : null;
  const imageLibrary = input.settings.imageIds.length > 0 ? createImageLibrary({ source: input.images }) : null;
  const handoffSetting = enabledMessengerHandoff(input.settings);
  const handoff = handoffSetting && input.messengerHandoff ? { setting: handoffSetting, port: input.messengerHandoff } : null;
  const callSetting = enabledCallBooking(input.settings);
  const callBooking = callSetting && input.callBooking ? { setting: callSetting, port: input.callBooking } : null;
  const expertHandover = agentContinuesAfterEnd(input.settings) ? (input.expertHandover ?? null) : null;
  return {
    instructions: buildConsultantInstruction(input.settings, input.knowledge),
    tools: (model) =>
      logToolCalls(
        {
          ...createConsultantTools({
            store: input.store,
            chatId: model.chatId,
            settings: input.settings,
            saleDay: async () => (input.dayOf ? input.dayOf({ ownerId: model.ownerId, chatId: model.chatId }) : 1),
            state: model.state,
          }),
          ...(videoLibrary && limitVideosPerReply(videoLibrary.tools(model), model)),
          ...(imageLibrary && limitImagesPerReply(imageLibrary.tools(model), model)),
          ...(personLink && personLink(model, { appDomains })),
          ...(handoff && model.viewer?.[IN_WEB_CHAT] === true && createMessengerHandoffTool(handoff.setting, () => handoff.port.offer({ ownerId: model.ownerId, chatId: model.chatId }))),
          ...(callBooking && createCallBookingTools(callBooking.setting, callBooking.port, { ownerId: model.ownerId, chatId: model.chatId })),
          ...(expertHandover && createExpertHandoverTool(expertHandover, { ownerId: model.ownerId, chatId: model.chatId })),
        },
        model.chatId,
      ),
    // Где человек — в начале хода: инструмент перехода только в веб-чате; после перехода он пропадает (один промах кэша)
    ...(handoff && { viewer: async ({ ownerId, chatId }) => ({ [IN_WEB_CHAT]: await handoff.port.inWebChat({ ownerId, chatId }) }) }),
    // Заготовки текущего этапа — блоком рядом с карточкой этапа: ядро шлёт его заново, только когда этап сменился
    ...((input.settings.salesCards ?? []).some((card) => card.stateId !== null) && {
      contextBlocks: ({ state }) => {
        const block = stageCardsBlock(input.settings, currentStateId(state));
        return block ? [block] : [];
      },
    }),
    // Готовые ответы человека кнопками: инструмент SDK с неизменным описанием, начало запроса из кэша не выпадает
    widgets: { basic: [QUICK_REPLIES_TOOL] },
    // Только запись, результат «ok» ответу не нужен: вызов рядом с кнопками не мешает им закрыть ответ
    serviceTools: ["sale_answer", "payment_promised"],
    // Итог и ответ на продажу — по очереди, в порядке вызовов
    sequentialTools: true,
    ...(input.stepContext && { stepContext: input.stepContext }),
    timeZone: AGENT_TIME_ZONE,
    providerFallback: PROVIDER_FALLBACK,
  };
}

/** Этап чата на начало хода: сценарий SDK хранит место чата в состоянии ветки под `FLOW_STATE_KEY` (`FlowRun.state`). */
function currentStateId(state: Record<string, unknown> | undefined): string | null {
  const run = state?.[FLOW_STATE_KEY] as { state?: unknown } | undefined;
  return typeof run?.state === "string" ? run.state : null;
}

/** Версия лидмагнита на этот ход: только живые ролики, картинки и базы знаний, тексты баз и ключ службы. */
export interface LiveConsultantVersion {
  settings: LeadMagnetSettings;
  knowledge: KnowledgeBaseWithText[];
  /**
   * Ключ кэша служб: набор живых роликов и картинок меняет инструкцию и инструменты, набор баз и их правки (`updatedAt`) —
   * инструкцию. Иначе ключ прежний, и начало запроса берётся из кэша модели.
   */
  key: string;
  /** Неизменная инструкция этой версии — та, что уйдёт модели. */
  readonly instruction: string;
}

/**
 * Удалённые из архива ролики, картинки и базы выпадают: без живых у консультанта нет ни инструментов, ни правила о них,
 * ни раздела материалов. Опубликованная версия хранит лишь id, поэтому сверка с архивом — при каждом ходе.
 */
export async function liveConsultantVersion(db: DatabaseExecutor, versionId: string, settings: LeadMagnetSettings): Promise<LiveConsultantVersion> {
  const [liveVideos, liveImages, knowledge] = await Promise.all([
    settings.videoIds.length === 0 ? [] : getVideos(db, settings.videoIds).then((videos) => videos.map((video) => video.id)),
    settings.imageIds.length === 0 ? [] : getImages(db, settings.imageIds).then((images) => images.map((image) => image.id)),
    // Версии, сохранённые до баз знаний, поля не имеют
    getKnowledgeBases(db, settings.knowledgeIds ?? []),
  ]);
  const live = { ...settings, videoIds: liveVideos, imageIds: liveImages, knowledgeIds: knowledge.map((base) => base.id) };
  const knowledgeKey = knowledge.map((base) => `${base.id}@${base.updatedAt.getTime()}`).join(",");
  return {
    settings: live,
    knowledge,
    key: `${versionId}:${live.videoIds.join(",")}:${live.imageIds.join(",")}:${knowledgeKey}`,
    get instruction() {
      return buildConsultantInstruction(live, knowledge);
    },
  };
}

/** Кэш по id версии (или снимка): у каждой версии своя неизменная инструкция и свой сервис. */
export class VersionCache<T> {
  private readonly entries = new Map<string, T>();

  constructor(private readonly limit: number) {}

  async get(key: string, create: () => Promise<T>): Promise<T> {
    const found = this.entries.get(key);
    if (found !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, found);
      return found;
    }
    const created = await create();
    this.entries.set(key, created);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return created;
  }

  values(): T[] {
    return [...this.entries.values()];
  }
}
