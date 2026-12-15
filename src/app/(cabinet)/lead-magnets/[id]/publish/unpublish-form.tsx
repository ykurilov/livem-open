"use client";

import { useActionState, useState } from "react";
import { Alert, Button } from "@/ui/primitives";
import { ACTION_SEND_FAILED, keepingFormOnSendFailure } from "@/ui/form-upload";
import { unpublishAction, type UnpublishState } from "./actions";

/** «Снять с публикации» с пояснением и понятной ошибкой. */
export function UnpublishForm({ leadMagnetId }: { leadMagnetId: string }) {
  const [state, formAction, pending] = useActionState<UnpublishState, FormData>(
    keepingFormOnSendFailure(unpublishAction.bind(null, leadMagnetId), ACTION_SEND_FAILED),
    {},
  );
  // Одно нажатие снимать не должно: пока не заметят, новые люди получают отказ
  const [confirming, setConfirming] = useState(false);

  return (
    <form action={formAction} className="mt-[var(--yk-space-4)] flex flex-col gap-2 border-t border-[var(--yk-border)] pt-[var(--yk-space-4)]">
      {/* Кнопка и её последствия — одной строкой: видно, что это отдельное действие, а не продолжение формы выше */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {confirming ? (
          <>
            <Button type="submit" variant="destructive" size="sm" loading={pending}>
              Да, снять
            </Button>
            <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => setConfirming(false)}>
              Отмена
            </Button>
          </>
        ) : (
          <Button type="button" variant="secondary" size="sm" onClick={() => setConfirming(true)}>
            Снять с публикации
          </Button>
        )}
        <span className="min-w-[min(100%,16rem)] flex-1 text-[length:var(--yk-text-small-size)] text-[var(--yk-muted)]">
          {confirming
            ? "Снять лидмагнит с публикации? Ссылки перестанут его запускать, начатые разговоры доиграют."
            : "Ссылки перестанут запускать лидмагнит, бот поведёт себя как без кода. Начатые разговоры доиграют."}
        </span>
      </div>
      {state.error ? (
        <Alert variant="danger" title="Не получилось">
          {state.error}
        </Alert>
      ) : null}
    </form>
  );
}
