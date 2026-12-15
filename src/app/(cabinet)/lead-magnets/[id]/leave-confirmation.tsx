"use client";

import { Dialog } from "@ykurilov/ds-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/ui/primitives";

/** Куда уводит щелчок по ссылке на этой странице; `null` — не уводит (новая вкладка, другой сайт, тот же адрес). */
function leavingHref(event: MouseEvent): string | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return null;
  if (link.target && link.target !== "_self") return null;
  const url = new URL(link.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  if (url.pathname === window.location.pathname && url.search === window.location.search) return null;
  return url.pathname + url.search + url.hash;
}

/** Запасная запись истории с тем же адресом: «Назад» сначала снимает её, и страница успевает спросить. */
const GUARD = "leaveConfirmationGuard";
const onGuard = () => (window.history.state as Record<string, unknown> | null)?.[GUARD] === true;

/** Куда ведёт «Уйти без сохранения» по «Назад», когда назад некуда. */
const LEAD_MAGNETS_LIST = "/";
/** Сколько ждать начала перехода назад: `history.go` за начало истории молчит, ни события, ни ошибки. */
const BACK_FALLBACK_MS = 1_000;

/** Куда уйти после «Уйти без сохранения»: по ссылке или назад по истории. */
type Leave = { href: string } | { back: true };

/**
 * Пока правка не сохранена (`unsavedEdit` — где она), уход со страницы спрашивает: ссылки кабинета и редактора и
 * «Назад» браузера — окном «Уйти без сохранения?», обновление и закрытие вкладки — браузер.
 */
export function useLeaveConfirmation(unsavedEdit: string | null) {
  const router = useRouter();
  const [leaveTo, setLeaveTo] = useState<Leave | null>(null);
  const leaving = useRef(false);
  const unsaved = useRef(unsavedEdit);
  // Стоит ли страница на запасной записи: «Назад» с неё возвращает на тот же адрес
  const wasOnGuard = useRef(false);
  useEffect(() => {
    unsaved.current = unsavedEdit;
  }, [unsavedEdit]);

  // Запасную запись не снимаем сами после сохранения: шаг назад по истории доходит не сразу и обрывал переход,
  // начатый следом. Её пропускает «Назад» самого человека
  useEffect(() => {
    const page = window.location.pathname + window.location.search;
    wasOnGuard.current = onGuard();
    const onBack = () => {
      const cameFromGuard = wasOnGuard.current;
      wasOnGuard.current = onGuard();
      if (leaving.current || wasOnGuard.current || !cameFromGuard) return;
      if (window.location.pathname + window.location.search !== page) return;
      if (!unsaved.current) {
        // Правку сохранили: запасная запись пуста, «Назад» сразу идёт дальше
        window.history.back();
        return;
      }
      window.history.pushState({ [GUARD]: true }, "");
      wasOnGuard.current = true;
      setLeaveTo({ back: true });
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, []);

  useEffect(() => {
    if (!unsavedEdit) return;
    leaving.current = false;
    if (!onGuard()) window.history.pushState({ [GUARD]: true }, "");
    wasOnGuard.current = true;
    const askBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!leaving.current) event.preventDefault();
    };
    // Раньше обработчиков ссылок: переход Next не начинается, если щелчок уже отменён
    const askBeforeLink = (event: MouseEvent) => {
      const href = leavingHref(event);
      if (!href) return;
      event.preventDefault();
      setLeaveTo({ href });
    };
    window.addEventListener("beforeunload", askBeforeUnload);
    document.addEventListener("click", askBeforeLink, true);
    return () => {
      window.removeEventListener("beforeunload", askBeforeUnload);
      document.removeEventListener("click", askBeforeLink, true);
    };
  }, [unsavedEdit]);

  const leave = () => {
    if (!leaveTo) return;
    leaving.current = true;
    if (!("back" in leaveTo)) {
      router.push(leaveTo.href);
      return;
    }
    // Назад — мимо запасной записи и самой страницы редактора. Редактор открыт первой страницей вкладки — назад
    // некуда, и переход молча не случается: тогда — к списку лидмагнитов
    const moved = new AbortController();
    const timer = window.setTimeout(() => {
      moved.abort();
      leaving.current = false;
      setLeaveTo(null);
      router.push(LEAD_MAGNETS_LIST);
    }, BACK_FALLBACK_MS);
    const onMove = () => {
      window.clearTimeout(timer);
      moved.abort();
    };
    window.addEventListener("popstate", onMove, { signal: moved.signal });
    window.addEventListener("beforeunload", onMove, { signal: moved.signal });
    window.history.go(-2);
  };

  return (
    <Dialog open={leaveTo !== null && unsavedEdit !== null} onClose={() => setLeaveTo(null)} title="Уйти без сохранения?">
      <p className="app-muted mb-4">Правка {unsavedEdit} не сохранена и пропадёт.</p>
      <div className="app-dialog-actions">
        <Button type="button" variant="secondary" onClick={leave}>
          Уйти без сохранения
        </Button>
        <Button type="button" onClick={() => setLeaveTo(null)}>
          Остаться
        </Button>
      </div>
    </Dialog>
  );
}
