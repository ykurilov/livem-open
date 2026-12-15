import type { VoiceInput, VoiceListener, VoiceSession } from "@ykurilov/agent-chat-voice";

/** Билет берём заново чуть раньше срока: диктовка не должна оборваться на середине. */
const RENEW_BEFORE_MS = 60_000;

/** До какого времени действует билет `<посетитель>.<до>.<подпись>`; не разобрать — `null`. */
function ticketUntil(ticket: string): number | null {
  const until = ticket.split(".")[1];
  return until && /^\d+$/.test(until) ? Number(until) : null;
}

/**
 * Голос виджета по билету из входа. Билет живёт сутки, а страница сайта может быть открыта дольше. Истёкший билет
 * перед диктовкой меняется на новый через повторный вход. Отказ сервера по билету (например, часы посетителя врут)
 * помечает билет: следующая диктовка возьмёт новый.
 */
export function renewingVoiceInput({
  ticket,
  make,
  renew,
  now = () => Date.now(),
}: {
  ticket: string;
  make: (ticket: string) => VoiceInput;
  renew: () => Promise<string | null>;
  now?: () => number;
}): VoiceInput {
  let current = { ticket, input: make(ticket), stale: false };

  const fresh = () => {
    const until = ticketUntil(current.ticket);
    return !current.stale && until !== null && until - RENEW_BEFORE_MS > now();
  };

  const startWith = (input: VoiceInput, listener: VoiceListener, context: Parameters<VoiceInput["start"]>[1]) => {
    const used = current;
    return input.start(
      {
        ...listener,
        onError(kind, details) {
          if (kind === "forbidden") used.stale = true;
          listener.onError(kind, details);
        },
      },
      context,
    );
  };

  return {
    start(listener, context) {
      if (fresh()) return startWith(current.input, listener, context);
      let session: VoiceSession | null = null;
      let stopped = false;
      void renew().then(
        (next) => {
          if (stopped) return;
          if (!next) {
            listener.onError("forbidden");
            listener.onEnd();
            return;
          }
          current = { ticket: next, input: make(next), stale: false };
          session = startWith(current.input, listener, context);
        },
        () => {
          if (stopped) return;
          listener.onError("network");
          listener.onEnd();
        },
      );
      return {
        stop() {
          if (session) return session.stop();
          if (stopped) return;
          stopped = true;
          listener.onEnd();
        },
        cancel() {
          stopped = true;
          session?.cancel();
        },
      };
    },
  };
}
