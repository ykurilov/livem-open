"use client";

import { chatLabelsWithToolTitles } from "@/modules/agent-log/tool-titles";
import { ChatLabelsProvider, russianLabels, type ChatSkin, type ComposerHelper } from "@ykurilov/agent-chat-react";
import { oduvanchikSkin } from "@ykurilov/agent-chat-skin-oduvanchik";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { FlagCheckeredIcon } from "@phosphor-icons/react";
import { ROLE_SWAP_BASE_PATH } from "@/modules/role-swap/base-path";
import type { RoleSwapState } from "@/modules/role-swap";
import { Button, Field, Textarea } from "@/ui/primitives";
import { ConversationStatus } from "./conversation-status";
import type { EditorRestart } from "./editor-header";
import { ConversationRoleMenu } from "./conversation-role";
import { CorrectablePreviewChat } from "./preview-corrections";
import { restartRoleSwap, roleSwapState, startRoleSwap, submitRoleSwap } from "./role-swap-actions";
import { TEST_CLIENT_MAX_CHARS, useTestClient } from "./test-client";

// Эксперт пишет за консультанта, правит реплики клиента
const roleSwapLabels = {
  ...chatLabelsWithToolTitles(russianLabels),
  composerPlaceholder: "Ответьте как консультант…",
  editAnswer: "Поправить",
  answerEdited: "Исправлено",
};

// Модель закреплена в чате при старте: меню моделей в поле ввода нет
const RoleSwapComposer = (props: ComponentProps<ChatSkin["Composer"]>) => <oduvanchikSkin.Composer {...props} modelChoice={undefined} />;
const roleSwapSkin: ChatSkin = { ...oduvanchikSkin, Composer: RoleSwapComposer };

/** Экран старта: кто клиент и «Начать»; при «Начать заново» — ещё и «Отмена». */
function RoleSwapStart({
  leadMagnetId,
  restarting,
  onStarted,
  onCancel,
}: {
  leadMagnetId: string;
  restarting: boolean;
  onStarted(chatId: string): void;
  onCancel?: () => void;
}) {
  // «Кто клиент» — тот же «Клиент для проверки», что у шестерёнки в «Проверке»; старт сохраняет правку туда
  const testClient = useTestClient();
  const description = testClient?.description ?? "";
  const [brief, setBrief] = useState(description);
  // Описание поправили шестерёнкой в «Проверке», пока экран старта ждал в скрытом режиме: нетронутое поле показывает
  // новое, а текст, который эксперт уже правил здесь, остаётся
  const [shownDescription, setShownDescription] = useState(description);
  if (shownDescription !== description) {
    setShownDescription(description);
    if (brief.trim() === shownDescription) setBrief(description);
  }
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start(event: FormEvent) {
    event.preventDefault();
    setStarting(true);
    setError(null);
    try {
      const run = restarting ? restartRoleSwap : startRoleSwap;
      const result = await run(leadMagnetId, brief.trim() || null);
      // Сервер сохраняет «Кто клиент» до того, как придумывает клиента: сбой придумывания правку не отменяет
      if (!("error" in result) || result.error === "failed") testClient?.saved(brief.trim() || null);
      if ("chatId" in result) onStarted(result.chatId);
      else setError(result.message);
    } catch {
      setError("Нет связи. Проверьте интернет и попробуйте ещё раз.");
    } finally {
      setStarting(false);
    }
  }

  return (
    <form onSubmit={start} className="mx-auto flex w-full max-w-xl flex-col gap-4 overflow-y-auto px-3 py-6">
      <p>Агент сыграет клиента лидмагнита, а вы ответите ему за консультанта. Если ответ клиента звучит не так, как сказал бы живой человек, поправьте его.</p>
      <Field label="Кто клиент" hint="Необязательно. Опишите, какого клиента хотите встретить: его ситуацию, настроение, сомнения. Пусто — агент придумает сам. Это же описание берёт «Автоответ» в «Проверке».">
        <Textarea rows={3} maxLength={TEST_CLIENT_MAX_CHARS} value={brief} disabled={starting} onChange={(event) => setBrief(event.target.value)} />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" loading={starting}>
          Начать
        </Button>
        {onCancel ? (
          <Button variant="secondary" disabled={starting} onClick={onCancel}>
            Отмена
          </Button>
        ) : null}
        <ConversationRoleMenu disabled={starting} />
        {starting ? (
          <span role="status" className="text-[length:var(--yk-text-small-size)] text-[var(--yk-muted)]">
            Придумываю клиента…
          </span>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-[length:var(--yk-text-small-size)] text-[var(--yk-danger)]">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Отдан на разбор и разбор готов (или готовится): второй раз отдавать нечего. Сбой разбора — можно нажать снова. */
const alreadySubmitted = (state: RoleSwapState | null) => state?.finishedReason === "submitted" && state.review !== "failed";

/** «Поменяемся ролями»: агент — клиент лидмагнита, эксперт отвечает за консультанта и правит реплики клиента. */
export function RoleSwapPanel({
  leadMagnetId,
  initial,
  showStage,
  onCorrectionsChanged,
  onSubmitted,
  onRestartChange,
}: {
  leadMagnetId: string;
  initial: RoleSwapState | null;
  /** Этапов разговора больше одного: над перепиской видно, где клиент. */
  showStage: boolean;
  onCorrectionsChanged(): void;
  /** Ответы встали в очередь: пора звать конструктора. */
  onSubmitted(): void;
  /** «Начать заново» в общей строке над колонками: есть, пока идёт разговор; `null` — начинать нечего. */
  onRestartChange(restart: EditorRestart | null): void;
}) {
  const [chatId, setChatId] = useState(initial?.chatId ?? null);
  const [askingAgain, setAskingAgain] = useState(false);
  const [submitted, setSubmitted] = useState(() => alreadySubmitted(initial));
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [stageName, setStageName] = useState(initial?.stageName ?? null);
  const [chatBusy, setChatBusy] = useState(false);

  // Нода меняется после ответа клиента (проверка перехода идёт, пока чат занят) и при переходе на другую ветку
  const busy = useRef(false);
  const lastMessageId = useRef<string | undefined>(undefined);
  const reloadStage = useCallback(() => {
    roleSwapState(leadMagnetId).then((state) => setStageName(state?.stageName ?? null), () => {});
  }, [leadMagnetId]);
  const watchBusy = useCallback(
    (next: boolean) => {
      if (busy.current && !next) reloadStage();
      busy.current = next;
      setChatBusy(next);
    },
    [reloadStage],
  );
  const watchFeed = useCallback(
    (feed: { messages: ReadonlyArray<{ id: string }> }) => {
      const last = feed.messages.at(-1)?.id;
      if (last === lastMessageId.current) return;
      lastMessageId.current = last;
      if (!busy.current) reloadStage();
    },
    [reloadStage],
  );

  async function submit() {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await submitRoleSwap(leadMagnetId);
      if (result.ok) {
        setSubmitted(true);
        // Записывать было нечего (ни одного ответа или уже записаны) — конструктору разбирать нечего
        if (result.recorded > 0) onSubmitted();
      } else setSubmitError(result.message);
    } catch {
      setSubmitError("Нет связи. Проверьте интернет и попробуйте ещё раз.");
    } finally {
      setSubmitting(false);
    }
  }

  // Главное в поле — ответить клиенту: «Закончить и разобрать» контурная, слева, подальше от стрелки отправки.
  // Видна и в закрытом чате: клиент ушёл — отдать на разбор можно
  const composerActions = (composer: ComposerHelper) => (
    <div className="app-composer-actions" data-actions="role-swap">
      {submitted ? null : (
        <Button
          variant="outline"
          size="sm"
          loading={submitting}
          disabled={composer.busy || submitting}
          onClick={() => void submit()}
          aria-label="Закончить и разобрать"
          title="Закончить разговор и отдать ответы конструктору на разбор"
        >
          <FlagCheckeredIcon aria-hidden />
          <span className="composer-action__label">Закончить и разобрать</span>
        </Button>
      )}
      <ConversationRoleMenu />
    </div>
  );

  const restartable = Boolean(chatId) && !askingAgain;
  const restartBlocked = chatBusy || submitting;
  useEffect(() => {
    onRestartChange(restartable ? { onRestart: () => setAskingAgain(true), disabled: restartBlocked } : null);
  }, [onRestartChange, restartable, restartBlocked]);

  if (!chatId || askingAgain)
    return (
      <RoleSwapStart
        leadMagnetId={leadMagnetId}
        restarting={Boolean(chatId)}
        onStarted={(next) => {
          setChatId(next);
          setStageName(null);
          setSubmitted(false);
          setSubmitError(null);
          setAskingAgain(false);
        }}
        {...(chatId && { onCancel: () => setAskingAgain(false) })}
      />
    );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {/* Где сейчас разговор по сценарию — как в «Проверке» */}
      {showStage && stageName ? <ConversationStatus>Этап: {stageName}</ConversationStatus> : null}
      <div className="min-h-0 flex-1">
        <ChatLabelsProvider labels={roleSwapLabels}>
          <CorrectablePreviewChat
            key={chatId}
            api={ROLE_SWAP_BASE_PATH}
            chatId={chatId}
            skin={roleSwapSkin}
            composerActions={composerActions}
            onBusyChange={watchBusy}
            onFeedChange={watchFeed}
            onCorrectionsChanged={onCorrectionsChanged}
          />
        </ChatLabelsProvider>
      </div>
      {submitting ? (
        <p role="status" className="px-3 text-[length:var(--yk-text-small-size)] text-[var(--yk-muted)]">
          Готовлю разбор…
        </p>
      ) : null}
      {submitError ? (
        <p role="alert" className="px-3 text-[length:var(--yk-text-small-size)] text-[var(--yk-danger)]">
          {submitError}
        </p>
      ) : null}
    </div>
  );
}
