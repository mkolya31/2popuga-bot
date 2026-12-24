# 2popuga-bot

Telegram-бот для фиксации процедур ухода за попугаями и отправки напоминаний.

Согласованные правила MVP находятся в
[`docs/product-rules.md`](docs/product-rules.md).

## Требования

- Node.js 24 LTS
- npm 11+

## Установка

```shell
npm ci
```

SQLite хранит данные по пути `DATABASE_PATH` (по умолчанию
`./data/2popuga.sqlite`). При первом запуске каталог и схема базы данных
создаются автоматически.

При необходимости скопируйте `.env.example` в `.env` и задайте локальные
значения. Для запуска обязательны `BOT_TOKEN`, `ALLOWED_CHAT_ID`,
`WEBHOOK_BASE_URL` и `WEBHOOK_SECRET`.

## Команды

| Команда | Назначение |
| --- | --- |
| `npm run dev` | Запуск приложения в watch-режиме |
| `npm run build` | Сборка TypeScript в `dist/` |
| `npm start` | Запуск собранного приложения |
| `npm test` | Однократный запуск тестов |
| `npm run test:watch` | Запуск тестов в watch-режиме |
| `npm run test:coverage` | Запуск тестов с отчётом о покрытии |
| `npm run lint` | Проверка ESLint |
| `npm run typecheck` | Проверка типов без сборки |

После запуска доступны:

- `GET /healthz` — проверка работы HTTP-процесса;
- `GET /readyz` — проверка регистрации Telegram webhook;
- `POST /telegram/webhook` — приём Telegram updates.

## Напоминания и обновление SQLite

Перед первым запуском версии со схемой v2 остановите старый процесс и сохраните
согласованную копию всего каталога данных, включая файлы WAL, если они остались.
Копирование одного файла работающей базы небезопасно. Запустите один экземпляр
через `npm run build` и `npm start` или штатный деплой Coolify. Миграция сохранит
историю v1. Бот восстановит сроки, зарегистрирует webhook и сразу проверит
напоминания. Далее проверка запускается каждую минуту внутри процесса.

Проверьте `/readyz`, сроки в статусе и закрытие кнопок при выполнении.
После отмены просроченного выполнения дождитесь одного актуального сообщения.
Для отката остановите новую версию, восстановите каталог из копии v1 и запустите
прежнюю версию. Более поздние отметки придётся переносить отдельно.
Подробнее в [руководстве по расписанию](docs/care-scheduling.md).

## Production

В Coolify приложение собирается из корневого `Dockerfile` ветки `production`.
Traefik направляет запросы с `https://2popuga.kolyach.me` на порт `3000`
контейнера. Бот обращается к Telegram напрямую. Каталог `/app/data`
должен сохраняться между деплоями.

При push в `production` GitHub отправляет подписанный webhook в Coolify.
Результат сборки и запуска доступен в разделе Deployments приложения.
Старый workflow `Deploy production` отключён в GitHub.
Порядок проверки и отката описан в [инструкции по миграции](docs/coolify.md).

### Прежняя схема для отката

Старый Compose использует сетевое пространство AmneziaWG-sidecar.
Не запускайте его одновременно с экземпляром в Coolify.

Конфигурация AmneziaWG должна находиться на сервере по пути
`/opt/2popuga-bot/secrets/amneziawg.conf` с правами `0600`. Каталог `secrets`
исключён из Git и Docker build context. Путь можно переопределить переменной
`AMNEZIAWG_CONFIG_PATH`.

После ручного включения старого workflow push в `production` запускает деплой:

1. GitHub Actions подключается к VPS по SSH.
2. Репозиторий синхронизируется в `/opt/2popuga-bot`.
3. `docker compose up --detach --build` пересобирает и запускает контейнер.
4. Workflow проверяет `https://2popuga.kolyach.me/healthz`.

Контейнер подключается к внешней Docker-сети `kolyachmesite_default`. NGINX
проксирует запросы с `2popuga.kolyach.me` на `http://2popuga-bot:3000`.

Необходимые secrets GitHub Environment `production`:

- `VPS_HOST`;
- `VPS_PORT`;
- `VPS_USER`;
- `VPS_SSH_KEY`;
- `VPS_KNOWN_HOSTS`.
