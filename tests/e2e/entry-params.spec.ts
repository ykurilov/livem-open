import { expect, test } from "@playwright/test";
import { seal } from "../../src/auth/core/cookie-seal";
import { bots } from "../../src/modules/channels/schema";
import { createLeadMagnet, publishWithBots, saveDraft } from "../../src/modules/lead-magnets";
import { createTokenCipher } from "../../src/modules/platform/crypto";
import { connectDatabase, type DatabaseConnection } from "../../src/modules/platform/db";
import { E2E_SCRIPT } from "../../src/modules/platform/e2e-script";
import { E2E_BASE_URL, E2E_COOKIE_SECRET, E2E_EMAIL, e2eDatabaseUrl, e2eServerEnv } from "./e2e-env";

let connection: DatabaseConnection;

test.beforeAll(() => {
  connection = connectDatabase(e2eDatabaseUrl(), { poolSize: 2 });
});

test.afterAll(async () => {
  await connection.close();
});

test("ссылка веб-чата с параметрами рекламы: человек находится фильтром и поиском в «Людях», параметры видны в карточке", async ({ browser, page }) => {
  test.setTimeout(180_000);
  const { db } = connection;
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  // Свой ключ: соседние сценарии не добавят ему значений
  const key = `e2e_${tag}`;
  const campaign = `Весна ${tag}`;

  const leadName = `Параметры ${tag}`;
  const lead = await createLeadMagnet(db, { name: leadName });
  await saveDraft(db, lead.id, { ...lead.draft, instruction: "Ты консультант.", firstMessage: E2E_SCRIPT.firstMessage }, "manual");
  // Без мессенджера лидмагнит не публикуется: свой тестовый бот Telegram
  const token = `fake-params${tag}`;
  const [bot] = await db
    .insert(bots)
    .values({
      channel: "telegram",
      title: `Бот параметров ${tag}`,
      externalId: `ext-${token}`,
      username: `bot_params${tag}`,
      tokenEncrypted: createTokenCipher(e2eServerEnv().BOT_TOKEN_KEY!).encrypt(token),
      webhookSecret: `secret-${token}`,
    })
    .returning();
  await publishWithBots(db, lead.id, { telegram: bot!.id });

  const session = {
    user: { id: "e2e-expert", email: E2E_EMAIL, roles: [] },
    accessToken: "e2e",
    refreshToken: "e2e",
    accessTokenExpiresAt: Date.now() + 24 * 60 * 60 * 1000,
  };
  await page.context().addCookies([{ name: "auth_session", value: await seal(session, E2E_COOKIE_SECRET), url: E2E_BASE_URL }]);
  await page.goto(`/lead-magnets/${lead.id}/publish`);
  await expect(page.getByTestId("entry-link-web")).toContainText("/c/", { timeout: 30_000 });
  const webPath = new URL(await page.getByTestId("entry-link-web").innerText()).pathname;

  // Посетитель приходит по рекламной ссылке со своими параметрами
  const visitorContext = await browser.newContext();
  const chat = await visitorContext.newPage();
  await chat.goto(`${webPath}?${new URLSearchParams({ [key]: "vk", campaign })}`);
  await expect(chat.getByRole("log", { name: "Переписка" }).getByText(E2E_SCRIPT.firstMessage)).toBeVisible({ timeout: 30_000 });
  await visitorContext.close();

  // Фильтр «параметр = значение»
  await page.goto("/people");
  await page.getByRole("combobox", { name: "Параметр рекламы" }).selectOption(key);
  await expect(page.getByRole("combobox", { name: "Значение параметра" })).toHaveValue("vk");
  await page.getByRole("button", { name: "Показать" }).click();
  await expect(page).toHaveURL(/param=/);
  await expect(page.getByTestId("people-count")).toHaveText("Найдено: 1");
  const row = page.getByRole("row").filter({ hasText: leadName });
  await expect(row).toBeVisible();

  // Поиск по значению параметра
  await page.getByRole("button", { name: "Сбросить" }).click();
  await page.getByRole("textbox", { name: "Поиск по параметрам рекламы" }).fill(campaign);
  await page.getByRole("button", { name: "Показать" }).click();
  await expect(page.getByTestId("people-count")).toHaveText("Найдено: 1");

  // Карточка показывает параметры прихода
  await row.getByRole("link").first().click();
  await expect(page.getByText(`${key} = vk`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`campaign = ${campaign}`)).toBeVisible();
});
