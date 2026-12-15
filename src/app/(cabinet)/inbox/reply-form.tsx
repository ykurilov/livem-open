"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { Alert, Button, Field, Textarea } from "@/ui/primitives";
import { useRememberedDraft } from "@/ui/remembered-draft";
import { submitKeepingFields } from "@/ui/submit-keeping-fields";
import { replyAction, type InboxReplyState } from "./actions";

export function ReplyForm(props: { personId: string; seenUpTo: string; requestId: string }) {
  // Черновик — свой у каждого человека и переживает переход к другой переписке и перезагрузку
  const [text, setText] = useRememberedDraft(`inbox-reply:${props.personId}`);
  const latestText = useRef(text);
  latestText.current = text;
  // «Прочитано до» — на момент, когда эксперт начал писать: страница обновляется сама, и вопрос, пришедший за это время,
  // не должен считаться отвеченным этим ответом
  // Восстановленный черновик тоже помнит свою отметку: вопрос, пришедший после неё, ответом на черновик не закрывается
  const seenKey = `inbox-reply-seen:${props.personId}`;
  const seenOnOpen = useRef(props.seenUpTo);
  const [seenUpTo, setSeenUpTo] = useState<string | null>(null);
  useEffect(() => {
    if (!text.trim()) return;
    if (seenUpTo === null) setSeenUpTo(readSeen(seenKey) ?? seenOnOpen.current);
    else writeSeen(seenKey, seenUpTo);
  }, [text, seenUpTo, seenKey]);
  // Ключ повтора живёт до успеха: страница обновляется сама, и повтор после обрыва сети не должен уйти вторым ответом.
  // Он лежит рядом с черновиком: ответ ушёл, подтверждение потерялось, страницу обновили — тот же текст уйдёт с тем же ключом
  const requestKey = `inbox-reply-request:${props.personId}`;
  const [requestId, setRequestId] = useState(props.requestId);
  const requestRestored = useRef(false);
  useEffect(() => {
    if (!requestRestored.current) {
      requestRestored.current = true;
      const stored = readSeen(requestKey);
      if (stored) {
        setRequestId(stored);
        return;
      }
    }
    if (text.trim()) writeSeen(requestKey, requestId);
  }, [text, requestId, requestKey]);
  // Ответ ушёл — поле пустеет, если эксперт не начал за это время новый; не ушёл — текст остаётся для повтора
  const [state, reply, sending] = useActionState<InboxReplyState, FormData>(async (previous, formData) => {
    let next: InboxReplyState;
    try {
      next = await replyAction(previous, formData);
    } catch {
      // Сбой сервера или связи: текст остаётся в поле, ключ повтора тот же — второй раз ответ не уйдёт
      return { error: "Не получилось отправить ответ. Нажмите «Отправить» ещё раз." };
    }
    const sent = formData.get("text");
    if (next.sent) {
      if (latestText.current === sent) {
        setSeenUpTo(null);
        writeSeen(seenKey, null);
      }
      setText((current) => (current === sent ? "" : current));
      writeSeen(requestKey, null);
      setRequestId(crypto.randomUUID());
    }
    // Ушёл прежний вариант, поправленный текст остаётся в поле: «Отправить» ещё раз отправит уже его
    if (next.earlierSent) {
      writeSeen(requestKey, null);
      setRequestId(crypto.randomUUID());
    }
    return next;
  }, {});
  function changeText(value: string) {
    setText(value);
    if (!value.trim()) {
      writeSeen(seenKey, null);
      writeSeen(requestKey, null);
    }
    setSeenUpTo((current) => (value.trim() ? (current ?? props.seenUpTo) : null));
  }

  return (
    <form onSubmit={submitKeepingFields(reply)} className="flex flex-col gap-[var(--yk-space-4)]">
      <input type="hidden" name="personId" value={props.personId} />
      <input type="hidden" name="seenUpTo" value={seenUpTo ?? props.seenUpTo} />
      <input type="hidden" name="requestId" value={requestId} />
      <Field label="Ваш ответ" hint="Уйдёт от имени бота. Сегодня автоответ этому человеку больше не придёт.">
        <Textarea name="text" rows={3} required value={text} onChange={(event) => changeText(event.target.value)} />
      </Field>
      {state.error ? <Alert variant="danger" title={state.error} /> : null}
      <Button type="submit" loading={sending} className="w-fit">
        Отправить
      </Button>
    </form>
  );
}

function readSeen(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSeen(key: string, value: string | null): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Хранилище закрыто или полно: отметка живёт, пока открыта страница
  }
}
