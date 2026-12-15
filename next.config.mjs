/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Значок разработки слева внизу закрывал кнопку «Раскрыть меню» в боковой панели
  devIndicators: { position: "bottom-right" },
  // Корень сборки — этот проект, а не папка выше с чужим pnpm-workspace.yaml
  outputFileTracingRoot: import.meta.dirname,
  // Пакеты с серверной частью, которые Next не должен бандлить
  // Сценарии SDK читают свои миграции с диска (`drizzle/postgres` рядом с пакетом) — их тоже не бандлить
  // unpdf (текст PDF баз знаний) обращается к import.meta целиком: сборщик Next его не понимает
  serverExternalPackages: ["pg", "pg-boss", "undici", "@ykurilov/agent-chat-storage-postgres", "@ykurilov/agent-chat-flows", "unpdf"],
  // Картинка рассылки — до 10 МБ, плюс текст формы
  experimental: { serverActions: { bodySizeLimit: "11mb" }, proxyClientMaxBodySize: "11mb" },
  // Инструкции агентов читаются с диска во время работы
  // Миграции пакетов SDK лежат рядом с пакетом (`new URL("../drizzle", import.meta.url)`): Turbopack их сам не находит
  outputFileTracingIncludes: {
    "/api/constructor/[...path]": ["./prompts/**/*"],
    "/**": [
      "./node_modules/.pnpm/@ykurilov+agent-chat-storage-postgres@*/node_modules/@ykurilov/agent-chat-storage-postgres/drizzle/**/*",
      "./node_modules/.pnpm/@ykurilov+agent-chat-flows@*/node_modules/@ykurilov/agent-chat-flows/drizzle/**/*",
    ],
  },
  async headers() {
    // Кабинет в чужой рамке не открывается. Встраиваются только веб-чат `/c/…`, короткие ссылки `/i/…`, виджет и API
    const noFraming = [
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
    ];
    return [
      { source: "/:path*", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] },
      { source: "/", headers: noFraming },
      { source: "/:path((?!c$|c/|i$|i/|web-chat|widget\\.js|api/).+)", headers: noFraming },
    ];
  },
  // Сквозные проверки: `next dev` не выгружает заранее собранные страницы, иначе их пересборка посреди теста длится секунды
  ...(process.env.E2E_KEEP_DEV_PAGES ? { onDemandEntries: { maxInactiveAge: 60 * 60 * 1000, pagesBufferLength: 100 } } : {}),
};

export default nextConfig;
