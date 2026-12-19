import type { AgentFlow } from "@ykurilov/agent-chat-flows/format";
import { z } from "zod";
import { leadMagnetToFlow, NEW_CONVERSATION_NUDGES } from "../flows/settings-to-flow";
import { validateLeadMagnetFlow, type FlowSettingsIssue } from "../flows/validate-flow";
import { DEFAULT_MODEL_CHOICE } from "../platform/models-catalog";
import { productLinkSchema, productPage, type ProductLink } from "../purchases/product-links";
import { textLinkSchema } from "../text-links/text-link";
import { callBookingSchema } from "../booking/setting";
import { messengerHandoffSchema } from "../messenger-handoff/setting";
import { checkedSalesCards, salesCardsSchema } from "../sales-cards/sales-cards";

export const DEFAULT_MAX_PERSON_MESSAGES = 60;
export const STAGE_INSTRUCTION_MAX_LENGTH = 1500;

export const PROGRAM_MIN_DAYS = 2;
export const PROGRAM_MAX_DAYS = 14;
/** Утро программы не раньше 5:00: в 5:00 начинается новый день. */
export const PROGRAM_DAY_STARTS_AT = "05:00";
export const SIDE_TASK_TEXT_MAX_LENGTH = 300;
export const SIDE_TASKS_MAX_COUNT = 10;

/**
 * Что делать с человеком, который вернулся по ссылке лидмагнита после конца его программы. `continue_then_restart` —
 * меньше `returnRestartAfterDays` дней с конца — как `continue`, дальше — как `restart`.
 */
export const RETURN_AFTER_PROGRAM_MODES = ["continue", "inbox", "restart", "continue_then_restart"] as const;
export const RETURN_GUIDANCE_MAX_LENGTH = 1500;
export type ReturnAfterProgramMode = (typeof RETURN_AFTER_PROGRAM_MODES)[number];
/** Что делается с вернувшимся сейчас: режим `continue_then_restart` уже разрешён по давности конца. */
export type ReturnAction = Exclude<ReturnAfterProgramMode, "continue_then_restart">;
export const DEFAULT_RETURN_RESTART_AFTER_DAYS = 14;
export const RETURN_RESTART_AFTER_DAYS_MAX = 365;
const DAY_MS = 24 * 60 * 60_000;

export const stageSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, "У этапа должно быть название"),
  instruction: z
    .string()
    .max(STAGE_INSTRUCTION_MAX_LENGTH, `Инструкция этапа — не длиннее ${STAGE_INSTRUCTION_MAX_LENGTH} знаков`),
  transitionCondition: z.string(),
  /** День программы, в который этап включается сам. `null` — только по условию перехода. */
  startDay: z.number().int("День начала этапа — целое число").min(1, "День начала этапа — не меньше 1").nullable().default(null),
  /** Этап «Продажа»: к нему приложение добавляет правила продажи. Не больше одного на лидмагнит. */
  isSale: z.boolean().default(false),
});

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Время пишется в виде ЧЧ:ММ, например 10:00");

/** Расписание сообщений, которые бот пишет первым, когда человек молчит. */
export const outreachSettingsSchema = z
  .object({
    /** Утреннее сообщение со дня 2, по времени человека. */
    morningAt: timeOfDay,
    /** Со дня 2: через сколько часов тишины каждое следующее сообщение после утреннего или ответа человека. */
    afterSilenceHours: z.array(z.number().positive("Часы тишины — положительные числа")).max(10),
    /** День 1: через сколько минут от начала тишины уходит каждое сообщение (по возрастанию). */
    firstDayAfterSilenceMinutes: z.array(z.number().positive("Минуты тишины — положительные числа")).max(10),
    maxPerDay: z.number().int("Потолок сообщений первым в день — целое число").min(1, "Потолок сообщений первым в день — хотя бы 1").max(10),
    latestAt: timeOfDay,
  })
  .superRefine((outreach, ctx) => {
    const minutes = outreach.firstDayAfterSilenceMinutes;
    if (minutes.some((value, index) => index > 0 && value <= minutes[index - 1]!))
      ctx.addIssue({ code: "custom", message: "Минуты тишины в день 1 идут по возрастанию" });
    if (outreach.morningAt < PROGRAM_DAY_STARTS_AT)
      ctx.addIssue({ code: "custom", message: "Утреннее сообщение — не раньше 5:00: в 5:00 начинается новый день" });
    else if (outreach.morningAt >= outreach.latestAt)
      ctx.addIssue({ code: "custom", message: "Утреннее сообщение должно быть раньше последнего времени для сообщений первым" });
  });

/** Попутная задача: консультант решает её к слову, ниже главной цели. */
export const sideTaskSchema = z.object({
  id: z.string().min(1),
  task: z.string().trim().min(1, "У попутной задачи должен быть текст").max(SIDE_TASK_TEXT_MAX_LENGTH, `Текст попутной задачи — не длиннее ${SIDE_TASK_TEXT_MAX_LENGTH} знаков`),
  /** Поле базы, куда пишется ответ; `null` — задача без поля. */
  fieldId: z.string().uuid().nullable(),
  /** Когда задача уместна, словами. Пусто — когда угодно. */
  when: z.string().max(SIDE_TASK_TEXT_MAX_LENGTH, `Условие попутной задачи — не длиннее ${SIDE_TASK_TEXT_MAX_LENGTH} знаков`),
});

/** Программа на несколько дней: срок, рамки дня, сообщения первым, попутные задачи. */
export const programSettingsSchema = z.object({
  days: z.number().int(`Срок воронки — целое число дней`).min(PROGRAM_MIN_DAYS, `Срок воронки — от ${PROGRAM_MIN_DAYS} до ${PROGRAM_MAX_DAYS} дней`).max(PROGRAM_MAX_DAYS, `Срок воронки — от ${PROGRAM_MIN_DAYS} до ${PROGRAM_MAX_DAYS} дней`),
  /** С этого числа сообщений человека за день консультант начинает по-доброму прощаться до завтра. */
  softDailyMessages: z.number().int().min(1, "Мягкая рамка дня — хотя бы 1 сообщение"),
  /** На этом сообщении — последнее прощание «продолжим утром»; дальше консультант до утра не вызывается. */
  hardDailyMessages: z.number().int().min(1, "Жёсткая рамка дня — хотя бы 1 сообщение"),
  outreach: outreachSettingsSchema,
  sideTasks: z.array(sideTaskSchema).max(SIDE_TASKS_MAX_COUNT, `Попутных задач — не больше ${SIDE_TASKS_MAX_COUNT}`),
});

/** Текст, который человек получает как есть: подстановку «{имя}» никто не заполнит. */
function sentAsIs(where: string) {
  return z.string().superRefine((text, ctx) => {
    const placeholder = text.match(/\{[^{}]*\}/)?.[0];
    if (placeholder)
      ctx.addIssue({
        code: "custom",
        message: `В ${where} есть «${placeholder}». Подстановки не заполняются: человек увидит её как есть. Напишите текст без фигурных скобок`,
      });
  });
}

/** Все настройки консультанта. Черновик, версия и снимок хранят их целиком. */
export const leadMagnetSettingsSchema = z.object({
  name: z.string().trim().min(1, "У лидмагнита должно быть название"),
  cardDescription: z.string(),
  /**
   * «Описание клиентов»: кто приходит к лидмагниту, как пишет, в чём сомневается. По нему агент-клиент «Поменяемся
   * ролями» придумывает клиента; консультант его не получает. В настройках, записанных до поля, — пусто.
   */
  clientPortrait: z.string().default(""),
  instruction: z.string(),
  firstMessage: sentAsIs("первом сообщении"),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  /** Уровень рассуждения; `null` — уровень по умолчанию модели. */
  reasoning: z.string().nullable(),
  stages: z.array(stageSchema),
  endCondition: z.string(),
  farewellMessage: sentAsIs("прощальном сообщении"),
  maxPersonMessages: z.number().int().min(1, "Предел сообщений — хотя бы 1").max(1000),
  fieldIds: z.array(z.string().uuid()),
  /** Ролики архива, которые консультант может присылать. */
  videoIds: z.array(z.string().uuid()),
  /** Картинки архива (скриншоты «куда нажать»), которые консультант может показывать. Сохранённые до архива — без картинок. */
  imageIds: z.array(z.string().uuid()).default([]),
  /** Текстовые базы знаний, которые консультант получает в начале контекста; порядок — порядок прикрепления. */
  knowledgeIds: z.array(z.string().uuid()).default([]),
  /** Консультант смотрит снимок страницы по ссылке, которую прислал человек. */
  viewsLinks: z.boolean(),
  /** Консультант принимает картинки клиента (фото, снимки экрана) и видит их. По умолчанию выключено. */
  clientImages: z.boolean().default(false),
  /** Кнопка микрофона в веб-чате и в «Проверке»: человек диктует, текст появляется в поле. По умолчанию выключено. */
  voiceInput: z.boolean().default(false),
  /**
   * Человек написал снова, когда его разговор или программа уже закончились: `continue` — агент продолжает разговор
   * (у новых лидмагнитов по умолчанию; сценарий отвечает после конца), `inbox` — сообщение эксперту во «Входящие»
   * с автоответом (как было до поля), `restart` — лидмагнит начинается заново.
   */
  returnAfterProgram: z.enum(RETURN_AFTER_PROGRAM_MODES).default("inbox"),
  /** Для `continue_then_restart`: через сколько дней с конца программы лидмагнит начинается заново. Нет — 14. */
  returnRestartAfterDays: z
    .number()
    .int("Дней до нового начала — целое число")
    .min(1, "Дней до нового начала — хотя бы 1")
    .max(RETURN_RESTART_AFTER_DAYS_MAX, `Дней до нового начала — не больше ${RETURN_RESTART_AFTER_DAYS_MAX}`)
    .optional(),
  /** «Как вести вернувшихся»: указание агенту для разговора после конца; пусто — общее правило. */
  returnGuidance: z
    .string()
    .max(RETURN_GUIDANCE_MAX_LENGTH, `«Как вести вернувшихся» — не длиннее ${RETURN_GUIDANCE_MAX_LENGTH} знаков`)
    .default(""),
  /** Программа на несколько дней; `null` — один разговор, как раньше. */
  program: programSettingsSchema.nullable().default(null),
  /**
   * Сценарий SDK (`agent-flow`): ноды, переходы, «Дни и время», касания, карточка клиента, попутные задачи. Заменяет
   * `stages`, `program`, `fieldIds`, `viewsLinks` и `instruction`; они пока читаются ради отката и не правятся.
   * Разбор и проверка — в `validateLeadMagnetSettings`.
   */
  flow: z.custom<AgentFlow>((value) => value !== undefined, { message: "У лидмагнита нет сценария (flow)" }),
  /**
   * Ссылки продуктов, оплату которых мы узнаём (GetCourse): к ним на выходе к человеку дописываются метки с его личным
   * кодом. Нет или пусто — ссылки уходят как есть, оплату Василий не отслеживает. У снимков до 21.10.2026 поля нет.
   */
  productLinks: z.array(productLinkSchema).max(10, "Ссылок продуктов — не больше 10").optional(),
  /** Ссылка с подставленным текстом (например, идея уже в поле): её собирает инструмент `text_link`. Нет — инструмента нет. */
  textLink: textLinkSchema.optional(),
  /**
   * Заготовки эксперта («ящик с карточками»): тексты этапов и общая шпаргалка возражений. Консультант видит список
   * (название и «когда уместна»), текст берёт инструментом. В настройках, записанных до поля, — пусто.
   */
  salesCards: salesCardsSchema.default([]),
  /**
   * «Переход в мессенджер»: в веб-чате агент в нужный момент показывает кнопки мессенджеров, и разговор продолжается
   * там. Нет поля или выключено — инструмента нет.
   */
  messengerHandoff: messengerHandoffSchema.optional(),
  /** «Запись на созвон»: агент предлагает свободное время из «Созвонов» и записывает. Нет поля или выключено — инструментов нет. */
  callBooking: callBookingSchema.optional(),
});

export type Stage = z.infer<typeof stageSchema>;
export type OutreachSettings = z.infer<typeof outreachSettingsSchema>;
export type SideTask = z.infer<typeof sideTaskSchema>;
export type ProgramSettings = z.infer<typeof programSettingsSchema>;
export type LeadMagnetSettings = z.infer<typeof leadMagnetSettingsSchema>;

export const DEFAULT_SOFT_DAILY_MESSAGES = 20;
export const DEFAULT_HARD_DAILY_MESSAGES = 30;

export const DEFAULT_OUTREACH_SETTINGS: OutreachSettings = {
  morningAt: "10:00",
  afterSilenceHours: [3, 3],
  firstDayAfterSilenceMinutes: [15, 60, 240],
  maxPerDay: 3,
  latestAt: "21:00",
};

/** Программа с настройками по умолчанию из спецификации. */
export function newProgramSettings(days: number): ProgramSettings {
  return {
    days,
    softDailyMessages: DEFAULT_SOFT_DAILY_MESSAGES,
    hardDailyMessages: DEFAULT_HARD_DAILY_MESSAGES,
    outreach: {
      ...DEFAULT_OUTREACH_SETTINGS,
      afterSilenceHours: [...DEFAULT_OUTREACH_SETTINGS.afterSilenceHours],
      firstDayAfterSilenceMinutes: [...DEFAULT_OUTREACH_SETTINGS.firstDayAfterSilenceMinutes],
    },
    sideTasks: [],
  };
}

/** Название, которое ставится, если эксперт не дал своего: настоящим названием оно не считается. */
export const DEFAULT_LEAD_MAGNET_NAME = "Новый лидмагнит";

const REQUIRED_TEXT_SETTINGS = ["name", "cardDescription", "instruction", "firstMessage", "endCondition", "farewellMessage"] as const;
export type RequiredTextSetting = (typeof REQUIRED_TEXT_SETTINGS)[number];

/** Обязательные тексты, которые ещё пусты; основная инструкция — «Общее» сценария, название по умолчанию — пусто. */
export function unfilledSettings(settings: LeadMagnetSettings): RequiredTextSetting[] {
  const text = (key: RequiredTextSetting) => (key === "instruction" ? settings.flow.common : settings[key]) ?? "";
  return REQUIRED_TEXT_SETTINGS.filter((key) => !text(key).trim() || (key === "name" && settings.name.trim() === DEFAULT_LEAD_MAGNET_NAME));
}

export function newLeadMagnetSettings(name: string, cardDescription = ""): LeadMagnetSettings {
  return {
    name,
    cardDescription,
    clientPortrait: "",
    instruction: "",
    firstMessage: "",
    providerId: DEFAULT_MODEL_CHOICE.providerId,
    modelId: DEFAULT_MODEL_CHOICE.modelId,
    reasoning: null,
    stages: [],
    endCondition: "",
    farewellMessage: "",
    maxPersonMessages: DEFAULT_MAX_PERSON_MESSAGES,
    fieldIds: [],
    videoIds: [],
    clientImages: false,
    voiceInput: false,
    returnAfterProgram: "continue",
    returnGuidance: "",
    imageIds: [],
    knowledgeIds: [],
    viewsLinks: false,
    program: null,
    salesCards: [],
    flow: {
      ...leadMagnetToFlow({ name, instruction: "", stages: [], program: null, fieldIds: [], viewsLinks: false }, []),
      // Новый лидмагнит: напоминать 3 дня, ждать ответа без срока
      nudges: NEW_CONVERSATION_NUDGES,
      afterEnd: afterEndFor("continue"),
    },
  };
}

/** После конца разговора сценарий отвечает, только когда агент продолжает разговор; иначе молчит. */
export function afterEndFor(mode: ReturnAfterProgramMode): AgentFlow["afterEnd"] {
  return agentContinuesAfterEnd({ returnAfterProgram: mode }) ? "reply" : "silent";
}

type ReturnSettings = Partial<Pick<LeadMagnetSettings, "returnAfterProgram" | "returnRestartAfterDays">>;

/**
 * Агент может продолжить разговор с вернувшимся после конца: «Агент продолжит разговор» или «Продолжить, а через N дней —
 * начать заново» (пока не прошло N дней). Правила «после конца», передача эксперту, ответ сценария — у обоих.
 */
export function agentContinuesAfterEnd(settings: { returnAfterProgram?: string } | null | undefined): boolean {
  return settings?.returnAfterProgram === "continue" || settings?.returnAfterProgram === "continue_then_restart";
}

/**
 * Что делать с вернувшимся в момент `now`, если его программа (разговор) этого лидмагнита закончилась в `endedAt`.
 * `continue_then_restart`: меньше N дней с конца — продолжение, N и больше — заново; конца не было — продолжение.
 * Настройки, записанные до поля, — «Входящие».
 */
export function returnModeAt(settings: ReturnSettings | null | undefined, endedAt: Date | null, now: Date): ReturnAction {
  const mode = settings?.returnAfterProgram ?? "inbox";
  if (mode !== "continue_then_restart") return mode;
  const restartsAt = returnRestartsAt(settings, endedAt);
  return restartsAt && now >= restartsAt ? "restart" : "continue";
}

/** «14 дней», «1 день», «3 дня». */
export function daysText(days: number): string {
  const last = days % 10;
  const word = days % 100 >= 11 && days % 100 <= 14 ? "дней" : last === 1 ? "день" : last >= 2 && last <= 4 ? "дня" : "дней";
  return `${days} ${word}`;
}

/** «Продолжить, а через N дней — начать заново»: с какого момента лидмагнит начинается заново. Другой режим или конца не было — `null`. */
export function returnRestartsAt(settings: ReturnSettings | null | undefined, endedAt: Date | null): Date | null {
  if (settings?.returnAfterProgram !== "continue_then_restart" || !endedAt) return null;
  return new Date(endedAt.getTime() + (settings.returnRestartAfterDays ?? DEFAULT_RETURN_RESTART_AFTER_DAYS) * DAY_MS);
}

export class InvalidLeadMagnetSettingsError extends Error {
  /** Ошибки сценария с путём от корня настроек (`flow.states[2].exits[0].when.text`); у ошибок старых полей пусто. */
  readonly issues: FlowSettingsIssue[];

  constructor(message: string, issues: FlowSettingsIssue[] = []) {
    super(message);
    this.name = "InvalidLeadMagnetSettingsError";
    this.issues = issues;
  }
}

/** Сценарий разобран со значениями по умолчанию и проверен SDK и нашими проверками; ошибка — с путями. */
function checkedFlow(input: unknown): AgentFlow {
  const result = validateLeadMagnetFlow(input);
  if (result.ok) return result.flow;
  const issues = result.issues.map((issue) => ({ path: issue.path ? `flow.${issue.path}` : "flow", message: issue.message }));
  throw new InvalidLeadMagnetSettingsError(issues.map((issue) => `«${issue.path}»: ${issue.message}`).join("; "), issues);
}

/** Режим «после конца» в сценарии задаёт настройка лидмагнита, а не сам сценарий. */
function withAfterEnd(flow: unknown, mode: ReturnAfterProgramMode): unknown {
  return flow && typeof flow === "object" && !Array.isArray(flow) ? { ...flow, afterEnd: afterEndFor(mode) } : flow;
}

/** Правила между разными частями настроек: программа, этапы, поля. */
function checkProgram(settings: LeadMagnetSettings): void {
  const { program, stages } = settings;
  const stop = (message: string): never => {
    throw new InvalidLeadMagnetSettingsError(message);
  };

  if (program) {
    if (program.softDailyMessages >= program.hardDailyMessages)
      stop("Мягкая рамка дня должна быть меньше жёсткой");
    const taskIds = program.sideTasks.map((task) => task.id);
    if (new Set(taskIds).size !== taskIds.length) stop("У попутных задач повторяются id");
    for (const task of program.sideTasks)
      if (task.fieldId && !settings.fieldIds.includes(task.fieldId))
        stop(`Поле попутной задачи «${task.task}» не подключено к лидмагниту`);
  }

  let previousDay = 0;
  for (const stage of stages) {
    if (stage.startDay === null) continue;
    if (!program) stop(`У этапа «${stage.name}» задан день начала, а воронки на несколько дней нет`);
    if (program && stage.startDay > program.days)
      stop(`Этап «${stage.name}» включается в день ${stage.startDay}, а воронка идёт ${program.days} дн.`);
    if (stage.startDay < previousDay)
      stop(`Дни начала этапов не убывают: «${stage.name}» стоит позже этапа с днём ${previousDay}, а включается раньше`);
    previousDay = stage.startDay;
  }
  if (stages.filter((stage) => stage.isSale).length > 1) stop("Отметка «Продажа» может стоять не больше чем у одного этапа");
}

/** Проверяет настройки целиком; ошибка — понятным текстом (его видит и эксперт, и конструктор). */
/** У одной страницы — одна метка кампании, у одной метки — один продукт: иначе непонятно, какой продукт купили. */
function checkProductPages(products: readonly ProductLink[]): void {
  const campaigns = new Map<string, string>();
  const titles = new Map<string, string>();
  for (const product of products) {
    const page = productPage(product);
    const known = campaigns.get(page);
    if (known !== undefined && known !== product.campaign)
      throw new InvalidLeadMagnetSettingsError(`Ссылки продуктов: у страницы ${page} две метки кампании («${known}» и «${product.campaign}») — одна страница, один продукт`);
    campaigns.set(page, product.campaign);
    const title = titles.get(product.campaign);
    if (title !== undefined && title !== product.title)
      throw new InvalidLeadMagnetSettingsError(
        `Ссылки продуктов: метка кампании «${product.campaign}» стоит у двух продуктов («${title}» и «${product.title}») — по ней не понять, что купили. Дайте им разные метки`,
      );
    titles.set(product.campaign, product.title);
  }
}

export function validateLeadMagnetSettings(settings: unknown): LeadMagnetSettings {
  const parsed = leadMagnetSettingsSchema.safeParse(settings);
  if (parsed.success) {
    const ids = parsed.data.stages.map((stage) => stage.id);
    if (new Set(ids).size !== ids.length) throw new InvalidLeadMagnetSettingsError("У этапов повторяются id");
    const checked = { ...parsed.data, videoIds: [...new Set(parsed.data.videoIds)], imageIds: [...new Set(parsed.data.imageIds)], knowledgeIds: [...new Set(parsed.data.knowledgeIds)], flow: checkedFlow(withAfterEnd(parsed.data.flow, parsed.data.returnAfterProgram)) };
    checkProgram(checked);
    checkProductPages(checked.productLinks ?? []);
    const salesCards = checkedSalesCards(checked.salesCards, new Set(checked.flow.states.map((state) => state.id)));
    if ("error" in salesCards) throw new InvalidLeadMagnetSettingsError(salesCards.error);
    return { ...checked, salesCards };
  }
  throw new InvalidLeadMagnetSettingsError(parsed.error.issues.map((issue) => issue.message).join("; "));
}
