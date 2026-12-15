import { useState, type FormEvent } from "react";
import { submitKeepingFields } from "./submit-keeping-fields";

/** Сколько раз форму правили, на какой правке её отправили и какой ответ к этому моменту устарел. */
export interface EditTrack {
  edits: number;
  sentAt: number;
  staleResponse: unknown;
}

export const noEdits: EditTrack = { edits: 0, sentAt: 0, staleResponse: undefined };
export const editMade = (track: EditTrack): EditTrack => ({ ...track, edits: track.edits + 1 });
/** Отправка: ответ, который висел на экране, если форму после него правили, к новым значениям не относится. */
export const formSent = (track: EditTrack, shown: unknown): EditTrack => ({
  edits: track.edits,
  sentAt: track.edits,
  staleResponse: track.edits !== track.sentAt ? shown : track.staleResponse,
});
/** Значения в форме уже не те, к которым относится ответ `shown`: правили после отправки, в том числе пока шёл запрос. */
export const editedSinceSend = (track: EditTrack, shown: unknown): boolean => track.edits !== track.sentAt || track.staleResponse === shown;

/**
 * «Сохранено» и «Всё равно сохранить» верны только для значений, которые ушли в запрос. Правка во время запроса
 * не должна получить чужое «Сохранено»: `onChange` формы — `markEdited`, отправка — `submit(действие)`, ответ — `state`.
 */
export function useEditsSinceSend(state: unknown) {
  const [track, setTrack] = useState(noEdits);
  return {
    editedSinceSend: editedSinceSend(track, state),
    markEdited: () => setTrack(editMade),
    submit: (action: (formData: FormData) => void) => {
      const send = submitKeepingFields(action);
      return (event: FormEvent<HTMLFormElement>) => {
        setTrack((current) => formSent(current, state));
        send(event);
      };
    },
  };
}
