import { expect, test } from "@playwright/test";
import { seal } from "../../src/auth/core/cookie-seal";
import { createLeadMagnet } from "../../src/modules/lead-magnets";
import { connectDatabase } from "../../src/modules/platform/db";
import { E2E_SCRIPT } from "../../src/modules/platform/e2e-script";
import { E2E_BASE_URL, E2E_COOKIE_SECRET, E2E_EMAIL, e2eDatabaseUrl } from "./e2e-env";
import { openCreateForm, openTab } from "./open-tab";

test.beforeEach(async ({ context }) => {
  const session = {
    user: { id: "e2e-expert", email: E2E_EMAIL, roles: [] },
    accessToken: "e2e",
    refreshToken: "e2e",
    accessTokenExpiresAt: Date.now() + 24 * 60 * 60 * 1000,
  };
  await context.addCookies([{ name: "auth_session", value: await seal(session, E2E_COOKIE_SECRET), url: E2E_BASE_URL }]);
});

test("эксперт создаёт лидмагнит, правит его через конструктор и проходит тестовый разговор", async ({ page }) => {
  // Первая сборка страниц в `next dev` долгая
  test.setTimeout(180_000);

  await page.goto("/");
  await openCreateForm(page);
  await page.getByLabel("Название").fill("Сквозной лидмагнит");
  await page.getByRole("button", { name: "Создать" }).click();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/, { timeout: 60_000 });

  const constructor = page.getByRole("region", { name: "Конструктор" });
  const constructorInput = constructor.getByRole("textbox");
  await openTab(page, "Настройки");
  const firstMessageField = page.getByLabel("Чем агент начинает разговор (обязательно)");

  // Пока конструктор правит черновик, форма закрыта; после хода — с новыми значениями
  // Ввод до того, как поле достроилось, пропадает: повторяем, пока «Отправить» не станет доступна
  await expect(async () => {
    await constructorInput.fill(`${E2E_SCRIPT.slowTrigger}: сделай первое сообщение и этап знакомства`);
    await expect(page.getByRole("region", { name: "Конструктор", exact: true }).getByRole("button", { name: "Отправить", exact: true })).toBeEnabled({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await constructorInput.press("Enter");
  const busyBanner = page.getByText("Конструктор правит черновик…");
  await expect(busyBanner).toBeVisible();
  await expect(firstMessageField).toBeDisabled();
  await expect(constructor.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.constructorDone })).toBeVisible({ timeout: 30_000 });
  // Страница подтягивает правку конструктора уже после его ответа: на загруженной машине это дольше обычного
  await expect(busyBanner).toBeHidden({ timeout: 45_000 });
  await expect(firstMessageField).toBeEnabled();
  await expect(firstMessageField).toHaveValue(E2E_SCRIPT.firstMessage);

  // Несохранённая правка в настройках закрывает отправку конструктору; «Отменить» её сбрасывает
  await firstMessageField.fill("Черновик правки");
  const hint = constructor.getByText("Сначала сохраните или отмените правку в Настройках");
  await expect(hint).toBeVisible();
  await expect(constructorInput).toBeDisabled();
  // С несохранённой правкой «Публикация» сначала спрашивает; «Остаться» — правка на месте. Обновление и закрытие вкладки тоже спрашивают
  await page.getByRole("link", { name: "Публикация" }).click();
  const leaveDialog = page.getByRole("dialog", { name: "Уйти без сохранения?" });
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.getByRole("button", { name: "Остаться" }).click();
  await expect(leaveDialog).toBeHidden();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/);
  await expect(firstMessageField).toHaveValue("Черновик правки");
  // Тот же вопрос — у меню кабинета
  await page.getByRole("navigation", { name: "Разделы кабинета" }).getByRole("link", { name: "Входящие" }).click();
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.getByRole("button", { name: "Остаться" }).click();
  await expect(leaveDialog).toBeHidden();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/);
  await expect(firstMessageField).toHaveValue("Черновик правки");
  // И «Назад» браузера
  await page.goBack();
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.getByRole("button", { name: "Остаться" }).click();
  await expect(leaveDialog).toBeHidden();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/);
  await expect(firstMessageField).toHaveValue("Черновик правки");
  const unloadAsks = () =>
    page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
  expect(await unloadAsks()).toBe(true);
  await page.getByRole("button", { name: "Отменить" }).click();
  await expect.poll(unloadAsks).toBe(false);
  await expect(firstMessageField).toHaveValue(E2E_SCRIPT.firstMessage);
  await expect(hint).toBeHidden();
  await expect(constructorInput).toBeEnabled();

  // Новый разговор начинается с нового первого сообщения
  await openTab(page, "Разговор");
  await page.getByRole("button", { name: "Начать заново" }).click();
  const preview = page.getByRole("tabpanel", { name: "Разговор" });
  // Первый тест прогона ловит холодную сборку страниц: перезапуск проверки идёт дольше 5 с
  await expect(preview.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.firstMessage })).toBeVisible({ timeout: 30_000 });
  // Этап разговора один: подписи этапа над чатом нет, она повторяла бы название вкладки (несколько этапов — preview-day.spec.ts)
  await expect(preview.getByText(`Этап: ${E2E_SCRIPT.stageName}`)).toHaveCount(0);

  const previewInput = preview.getByRole("textbox", { name: "Сообщение", exact: true });
  // Ввод до того, как поле достроилось, пропадает: повторяем, пока «Отправить» не станет доступна
  await expect(async () => {
    await previewInput.fill("Я коуч");
    await expect(preview.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await previewInput.press("Enter");
  await expect(preview.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.consultantReply })).toBeVisible({ timeout: 30_000 });

  // Недописанная реплика переживает переход на другую вкладку и обратно
  await previewInput.fill("Недописанная реплика");
  await openTab(page, "Настройки");
  await openTab(page, "Разговор", previewInput);
  await expect(previewInput).toHaveValue("Недописанная реплика");

  await previewInput.fill("Я готов к созвону");
  // Ответ виден раньше, чем лента закрыла ход: Enter до этого ничего не отправляет
  await expect(preview.getByRole("button", { name: "Отправить" })).toBeEnabled();
  await expect(preview.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await previewInput.press("Enter");
  await expect(preview.getByText("Диалог завершён")).toBeVisible({ timeout: 30_000 });
  // Прощание — в ленте, в конце последнего ответа, как в мессенджере; под полем ввода его нет
  const lastAnswer = preview.locator("[data-feed-item]").filter({ hasText: E2E_SCRIPT.finalReply });
  await expect(lastAnswer).toContainText(E2E_SCRIPT.farewell);
  await expect(preview.getByText(E2E_SCRIPT.farewell)).toHaveCount(1);
  // Новый лидмагнит продолжает разговор после конца: поле открыто, над ним — что делать дальше (плашка «Продолжить разговор» — preview-after-end.spec.ts)
  await expect(previewInput).toBeEnabled({ timeout: 30_000 });
  await expect(preview.getByText("Напишите как вернувшийся клиент")).toBeVisible();
  await expect(preview.getByText("Что-то пошло не так")).toHaveCount(0);

  // «Автоответ» пишет за вернувшегося клиента, агент отвечает в тот же разговор
  await preview.getByRole("button", { name: "Автоответ" }).click();
  await expect(preview.getByText(E2E_SCRIPT.clientAutoreply)).toBeVisible({ timeout: 30_000 });
  await expect(previewInput).toHaveValue("");
  // Прощание прошлого конца новый ответ не подменяет
  await expect(preview.getByText(E2E_SCRIPT.farewell)).toHaveCount(1);
});

test("редактор открыт первой страницей вкладки: «Назад» → «Уйти без сохранения» ведёт к списку лидмагнитов", async ({ context }) => {
  const connection = connectDatabase(e2eDatabaseUrl(), { poolSize: 1 });
  try {
    const name = `Первая страница ${Date.now().toString(36)}`;
    const lead = await createLeadMagnet(connection.db, { name });
    // Вкладка, открытая ссылкой: до редактора в её истории ничего нет (у `page.goto` позади остаётся about:blank)
    const opener = await context.newPage();
    const opened = context.waitForEvent("page");
    await opener.evaluate((url) => window.open(url), `${E2E_BASE_URL}/lead-magnets/${lead.id}`);
    const page = await opened;
    expect(await page.evaluate(() => history.length)).toBe(1);
    await openTab(page, "Настройки");
    await page.getByLabel("Описание карточки").fill("Несохранённое описание");
    // Страж ухода ставит служебную запись истории после отрисовки правки: «Назад» раньше неё просто некуда
    await expect.poll(() => page.evaluate(() => history.length)).toBe(2);
    await page.goBack();
    const leaveDialog = page.getByRole("dialog", { name: "Уйти без сохранения?" });
    await leaveDialog.getByRole("button", { name: "Уйти без сохранения" }).click();
    await expect(page).toHaveURL(new RegExp(`^${E2E_BASE_URL}/$`));
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
  } finally {
    await connection.close();
  }
});

test("«Отмена» в «Новом лидмагните» прячет форму, но не стирает набранное", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await openCreateForm(page);
  if (await page.getByRole("button", { name: "Отмена" }).isHidden()) {
    // Пустой кабинет открывает форму сразу и без «Отмены» — нужен хотя бы один лидмагнит
    await page.getByLabel("Название").fill("Лидмагнит для отмены");
    await page.getByRole("button", { name: "Создать" }).click();
    await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    await page.goto("/");
    await openCreateForm(page);
  }
  await page.getByLabel("Название").fill("Разбор воронки");
  await page.getByLabel("Описание").fill("Коротко о воронке");
  await page.getByRole("button", { name: "Отмена" }).click();
  await expect(page.getByLabel("Название")).toBeHidden();

  await page.getByRole("button", { name: "Новый лидмагнит" }).click();
  await expect(page.getByLabel("Название")).toHaveValue("Разбор воронки");
  await expect(page.getByLabel("Описание")).toHaveValue("Коротко о воронке");
});

test("в проверке лента едет за длинным ответом, даже если сообщение набрано с клавиатуры", async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto("/");
  await openCreateForm(page);
  await page.getByLabel("Название").fill("Лидмагнит с длинными ответами");
  await page.getByRole("button", { name: "Создать" }).click();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const constructorInput = page.getByRole("region", { name: "Конструктор" }).getByRole("textbox");
  // Ввод до того, как поле достроилось, пропадает: повторяем, пока «Отправить» не станет доступна
  await expect(async () => {
    await constructorInput.fill("сделай");
    await expect(page.getByRole("region", { name: "Конструктор", exact: true }).getByRole("button", { name: "Отправить", exact: true })).toBeEnabled({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await constructorInput.press("Enter");
  await page.getByRole("button", { name: "Начать заново" }).click({ timeout: 30_000 });

  const preview = page.getByRole("tabpanel", { name: "Разговор" });
  const previewInput = preview.getByRole("textbox", { name: "Сообщение", exact: true });
  await expect(preview.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.firstMessage })).toBeVisible({ timeout: 45_000 });

  // История выше ленты: до отправки лента уже прокручена вниз
  const replies = preview.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.consultantReply });
  for (let turn = 1; turn <= 4; turn++) {
    // Ввод до того, как поле достроилось, пропадает: повторяем, пока «Отправить» не станет доступна
    await expect(async () => {
      await previewInput.fill(`Сообщение ${turn}`);
      await expect(preview.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await previewInput.press("Enter");
    await expect(replies).toHaveCount(turn, { timeout: 30_000 });
    // Ход закончен (у ответа появилась «Переделать ответ»), а не только напечатан: Enter посреди хода чат не отправляет
    await expect(preview.getByRole("button", { name: "Переделать ответ" })).toBeVisible();
  }

  // Пробел, набранный в поле ввода, — не прокрутка ленты
  await previewInput.click();
  await previewInput.pressSequentially(`Расскажи ${E2E_SCRIPT.longTrigger}`, { delay: 40 });
  await expect(preview.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  // Enter посреди предыдущего хода чат не отправляет, а поле остаётся с текстом: нажимаем, пока поле не очистится
  await expect(async () => {
    if (await previewInput.inputValue()) await previewInput.press("Enter");
    await expect(previewInput).toHaveValue("", { timeout: 1500 });
  }).toPass({ timeout: 30_000 });

  const lastMessageAboveInput = async () => {
    const last = await preview.locator("[data-feed-item]").last().boundingBox();
    const input = await previewInput.boundingBox();
    return Boolean(last && input && last.y + last.height <= input.y + 1);
  };
  await expect.poll(lastMessageAboveInput, { timeout: 5_000 }).toBe(true);
  await expect(preview.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.longReplyEnd })).toBeVisible({ timeout: 90_000 });
  await expect.poll(lastMessageAboveInput, { timeout: 5_000 }).toBe(true);
});

test("после хода конструктора: кнопка перезапуска на всех вкладках, в «Логе» видны вызовы, откат — через подтверждение", async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto("/");
  await openCreateForm(page);
  await page.getByLabel("Название").fill("Лидмагнит с журналом");
  await page.getByRole("button", { name: "Создать" }).click();
  await expect(page).toHaveURL(/\/lead-magnets\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const constructor = page.getByRole("region", { name: "Конструктор" });
  const constructorInput = constructor.getByRole("textbox");
  // Черновика ещё нет: менять нечего, конструктор просит описать лидмагнит
  await expect(constructorInput).toHaveAttribute("placeholder", "Опишите лидмагнит, который нужен…");
  // Ввод до того, как поле достроилось, пропадает: повторяем, пока «Отправить» не станет доступна
  await expect(async () => {
    await constructorInput.fill("сделай первое сообщение");
    await expect(page.getByRole("region", { name: "Конструктор", exact: true }).getByRole("button", { name: "Отправить", exact: true })).toBeEnabled({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await constructorInput.press("Enter");
  await expect(constructor.getByRole("paragraph").filter({ hasText: E2E_SCRIPT.constructorDone })).toBeVisible({ timeout: 30_000 });
  // Плашка инструмента — названием для эксперта, без служебного имени
  await expect(constructor.getByText(/Правка лидмагнита/).first()).toBeVisible();
  await expect(constructor.getByText(/edit_lead_magnet/)).toHaveCount(0);

  // «Начать заново» — в строке над колонками только на «Разговоре», на других вкладках ему не к чему относиться
  const restart = page.getByRole("button", { name: "Начать заново" });
  await expect(restart).toBeVisible();
  for (const tab of ["Настройки", "История", "Лог"]) {
    await page.getByRole("tab", { name: tab }).click();
    await expect(restart).toBeHidden();
  }

  // Лог: ход конструктора — вызов модели с вызовом инструмента и сам вызов инструмента
  const log = page.getByRole("tabpanel", { name: "Лог" });
  const turn = log.getByRole("list", { name: "Ходы агентов" }).getByRole("listitem").filter({ hasText: "Конструктор" }).first();
  // Слова эксперта, а не разработчика: название инструмента и модели из «Настроек», объём вместо «токенов»
  await expect(turn.getByText("вызывает инструмент «Правка лидмагнита»")).toBeVisible({ timeout: 10_000 });
  await expect(turn.locator("summary").filter({ hasText: "Модель · Тестовая модель" }).first()).toBeVisible();
  await expect(turn.getByText(/Объём: прочитано/)).toBeVisible();
  await expect(turn.locator("summary").filter({ hasText: /edit_lead_magnet|stub-v1/ })).toHaveCount(0);
  await expect(turn.getByText(/^токены/)).toHaveCount(0);
  const toolCall = turn.locator("summary").filter({ hasText: "Инструмент · Правка лидмагнита" });
  await expect(toolCall).toBeVisible();
  await toolCall.click();
  await expect(turn.getByText("Аргументы")).toBeVisible();

  // Откат спрашивает подтверждение; «Отмена» ничего не меняет
  await openTab(page, "История");
  const versions = page.getByRole("list", { name: "Версии" }).getByRole("listitem");
  await expect(versions).toHaveCount(2);
  await page.getByRole("button", { name: "Вернуть эту" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/Вернуть черновик к версии от .+\?/)).toBeVisible();
  await expect(dialog.getByText(/Нынешний черновик останется в Истории/)).toBeVisible();
  await dialog.getByRole("button", { name: "Отмена" }).click();
  await expect(dialog).toBeHidden();
  await expect(versions).toHaveCount(2);

  await page.getByRole("button", { name: "Вернуть эту" }).click();
  await dialog.getByRole("button", { name: "Вернуть" }).click();
  await expect(dialog).toBeHidden();
  await expect(versions).toHaveCount(3);
  await expect(versions.first().getByText("Откат")).toBeVisible();
});
