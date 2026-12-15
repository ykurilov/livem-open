"use client";

import { PlusIcon, XIcon } from "@phosphor-icons/react";
import { useActionState, useRef, useState } from "react";
import { PageHeader } from "@/ui";
import { keepingFormOnSendFailure } from "@/ui/form-upload";
import { Alert, Button, Field, Input } from "@/ui/primitives";
import { submitKeepingFields } from "@/ui/submit-keeping-fields";
import { createLeadMagnetAction } from "./lead-magnets/actions";

/**
 * Шапка «Лидмагниты» с кнопкой «Новый лидмагнит»: форма создания раскрывается по нажатию и не отодвигает список вниз.
 * Пока лидмагнитов нет, форма открыта сразу — это единственное, что можно сделать на странице.
 * `requestId` станет id лидмагнита: повторное нажатие той же формы не создаст вторую карточку.
 */
export function LeadMagnetsHeaderWithCreate(props: { requestId: string; startOpen: boolean }) {
  // Первый ключ — на всё открытие страницы: она перерисовывается (публикация карточки), а повтор не должен завести вторую
  const [requestId] = useState(props.requestId);
  const [open, setOpen] = useState(props.startOpen);
  const [nameError, setNameError] = useState<string | null>(null);
  // Набранное живёт до «Создать»: случайная «Отмена» прячет форму, но не стирает ввод
  const [name, setName] = useState("");
  const [cardDescription, setCardDescription] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  // Сбой связи показывается у полей, набранное остаётся; успех уводит на страницу нового лидмагнита
  const [state, create, creating] = useActionState<{ error?: string }, FormData>(
    keepingFormOnSendFailure(async (_previous, formData) => {
      await createLeadMagnetAction(formData);
      return {};
    }),
    {},
  );

  return (
    <>
      <PageHeader
        title="Лидмагниты"
        action={
          open ? null : (
            <Button onClick={() => setOpen(true)}>
              <PlusIcon aria-hidden /> Новый лидмагнит
            </Button>
          )
        }
      />
      {open ? (
        <form
          noValidate
          onSubmit={(event) => {
            if (nameRef.current?.value.trim()) return submitKeepingFields(create)(event);
            event.preventDefault();
            setNameError("Напишите название лидмагнита");
            nameRef.current?.focus();
          }}
          className="mb-[var(--yk-space-8)] flex flex-wrap items-start gap-[var(--yk-space-4)]"
        >
          <input type="hidden" name="requestId" value={requestId} />
          <Field label="Название" className="w-full sm:w-80">
            <Input
              ref={nameRef}
              name="name"
              autoFocus={!props.startOpen}
              placeholder="Например, разбор воронки"
              value={name}
              error={nameError ?? undefined}
              onChange={(event) => {
                setName(event.target.value);
                if (nameError) setNameError(null);
              }}
            />
          </Field>
          <Field label="Описание" className="w-full sm:w-80">
            <Input name="cardDescription" placeholder="Коротко для карточки" value={cardDescription} onChange={(event) => setCardDescription(event.target.value)} />
          </Field>
          {/* Кнопки на одной высоте с полями: отступ под подпись поля */}
          <div className="flex gap-[var(--yk-space-2)] sm:mt-[1.6rem]">
            <Button type="submit" loading={creating}>
              {creating ? "Создаю…" : "Создать"}
            </Button>
            {props.startOpen ? null : (
              <Button
                variant="secondary"
                onClick={() => {
                  setOpen(false);
                  setNameError(null);
                }}
              >
                <XIcon aria-hidden /> Отмена
              </Button>
            )}
          </div>
          {state.error ? <Alert variant="danger" title={state.error} className="w-full" /> : null}
        </form>
      ) : null}
    </>
  );
}
