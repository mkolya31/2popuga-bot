import { completeSprouting, defaultSproutTiming, emptyContainer, readSprouting, startSoaking } from "../src/sprouting.js";
import { pending } from "../src/scheduling.js";
import { DAY_MS } from "../src/procedures.js";
import { Bot, type Context } from "grammy";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { createBotRuntime } from "../src/bot.js";
import type { AppConfig } from "../src/config.js";
import { ensureAppState } from "../src/database/app-state.js";
import { openDatabase, type SQLiteDatabase } from "../src/database/sqlite.js";
import { PANEL_TEXT } from "../src/messages.js";

const ALLOWED_CHAT_ID = -1_001_234_567_890;
const NOW_MS = Date.parse("2026-07-24T16:40:00.000Z");

const config: AppConfig = {
  routineTimings: {},
  sproutTimings: { drain: defaultSproutTiming, transfer: defaultSproutTiming },
  allowedChatId: ALLOWED_CHAT_ID,
  botToken: "123456:test-token",
  databasePath: ":memory:",
  nodeEnv: "test",
  port: 3000,
  timeZone: "Europe/Moscow",
  webhook: {
    baseUrl: "https://2popuga.kolyach.me/",
    path: "/telegram/webhook",
    secret: "test_webhook_secret_1234567890_ab",
    url: "https://2popuga.kolyach.me/telegram/webhook",
  },
};

const openDatabases: SQLiteDatabase[] = [];

it("confirms the deadline stored with a custom water interval", async () => {
  const database = createDatabase();
  const bot = createInitializedBot();
  const api = mockTelegramApi(bot);
  const water = { intervalMs: DAY_MS / 2, overdueAfterMs: DAY_MS, repeatEveryMs: null };
  createBotRuntime({ ...config, routineTimings: { water } }, database, bot, () => NOW_MS);
  await bot.handleUpdate(createCallbackUpdate("complete:water", 30));
  expect(api.callsFor("sendMessage").at(-1)?.payload.text).toContain("Следующий срок: 25 июля, 07:40");
  expect(pending(database, "routine:water")).toMatchObject({ ...water, dueAtMs: NOW_MS + DAY_MS / 2 });
});

afterEach(() => {
  vi.restoreAllMocks();

  for (const database of openDatabases.splice(0)) {
    if (database.open) {
      database.close();
    }
  }
});

function createDatabase(): SQLiteDatabase {
  const database = openDatabase(":memory:");
  ensureAppState(database, config.timeZone, NOW_MS);
  openDatabases.push(database);
  return database;
}

function createInitializedBot(): Bot<Context> {
  return new Bot<Context>(config.botToken, {
    botInfo: {
      allows_users_to_create_topics: false,
      can_connect_to_business: false,
      can_join_groups: true,
      can_manage_bots: false,
      can_read_all_group_messages: false,
      first_name: "Test",
      has_main_web_app: false,
      has_topics_enabled: false,
      id: 123_456,
      is_bot: true,
      supports_join_request_queries: false,
      supports_inline_queries: false,
      username: "test_2popuga_bot",
    },
  });
}

function mockTelegramApi(bot: Bot<Context>) {
  let nextMessageId = 100;
  const calls: Array<{
    method: string;
    payload: Record<string, unknown>;
  }> = [];

  bot.api.config.use(async (_previous, method, payload) => {
    const capturedPayload = payload as Record<string, unknown>;
    calls.push({
      method,
      payload: capturedPayload,
    });

    if (method === "sendMessage") {
      const chatId = capturedPayload.chat_id;
      const text = capturedPayload.text;
      const message = {
        chat: createChat(Number(chatId)),
        date: Math.floor(NOW_MS / 1_000),
        message_id: nextMessageId,
        text,
      };
      nextMessageId += 1;

      return { ok: true, result: message } as never;
    }

    if (method === "editMessageText") {
      return {
        ok: true,
        result: {
          chat: createChat(Number(capturedPayload.chat_id)),
          date: Math.floor(NOW_MS / 1_000),
          message_id: capturedPayload.message_id,
          text: capturedPayload.text,
        },
      } as never;
    }

    return { ok: true, result: true } as never;
  });

  return {
    calls,
    callsFor(method: string) {
      return calls.filter((call) => call.method === method);
    },
  };
}

function createChat(chatId: number) {
  return {
    id: chatId,
    title: "Уход за попугаями",
    type: "supergroup" as const,
  };
}

function createUser(id = 42, firstName = "Максим") {
  return {
    first_name: firstName,
    id,
    is_bot: false,
    username: firstName === "Максим" ? "maxim" : undefined,
  };
}

function createStartUpdate(chatId = ALLOWED_CHAT_ID) {
  return {
    message: {
      chat: createChat(chatId),
      date: Math.floor(NOW_MS / 1_000),
      entities: [{ length: 6, offset: 0, type: "bot_command" }],
      from: createUser(),
      message_id: 1,
      text: "/start",
    },
    update_id: 10,
  } as never;
}

function createCallbackUpdate(
  data: string,
  updateId: number,
  user = createUser(),
  chatId = ALLOWED_CHAT_ID,
) {
  return {
    callback_query: {
      chat_instance: "test-chat-instance",
      data,
      from: user,
      id: `callback-${updateId}`,
      message: {
        chat: createChat(chatId),
        date: Math.floor(NOW_MS / 1_000),
        message_id: 50,
        text: PANEL_TEXT,
      },
    },
    update_id: updateId,
  } as never;
}

describe("Telegram bot runtime", () => {
  it("registers the configured webhook", async () => {
    const bot = createInitializedBot();
    const setWebhook = vi.spyOn(bot.api, "setWebhook").mockResolvedValue(true);
    const runtime = createBotRuntime(config, createDatabase(), bot);

    await runtime.initialize();

    expect(setWebhook).toHaveBeenCalledWith(config.webhook.url, {
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
      secret_token: config.webhook.secret,
    });
  });

  it("publishes and stores the main panel for /start in the allowed chat", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    createBotRuntime(config, database, bot, () => NOW_MS);

    await bot.handleUpdate(createStartUpdate());

    expect(api.callsFor("sendMessage")[0]?.payload).toEqual(
      expect.objectContaining({
        chat_id: ALLOWED_CHAT_ID,
        reply_markup: expect.objectContaining({
          inline_keyboard: [
            [
              {
                callback_data: "complete:water",
                text: "💧 Поменяли воду",
              },
              {
                callback_data: "complete:food",
                text: "🌾 Поменяли корм",
              },
            ],
            [
              {
                callback_data: "complete:tray",
                text: "🧽 Помыли поддон",
              },
            ],
            [{ callback_data: "sprout", text: "🌱 Проращивание" }],
            [{ callback_data: "status", text: "📋 Статус" }],
          ],
        }),
        text: PANEL_TEXT,
      }),
    );
    expect(
      database
        .prepare(
          "SELECT panel_chat_id, panel_message_id FROM app_state WHERE singleton_id = 1",
        )
        .get(),
    ).toEqual({
      panel_chat_id: ALLOWED_CHAT_ID,
      panel_message_id: 100,
    });
  });

  it("ignores messages from any other chat", async () => {
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    createBotRuntime(config, createDatabase(), bot, () => NOW_MS);

    await bot.handleUpdate(createStartUpdate(-999));

    expect(api.callsFor("sendMessage")).toHaveLength(0);
  });

  it("records a procedure and sends a confirmation with an undo button", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    createBotRuntime(config, database, bot, () => NOW_MS);

    await bot.handleUpdate(createCallbackUpdate("complete:water", 20));

    expect(api.callsFor("answerCallbackQuery")[0]?.payload).toEqual({
      callback_query_id: "callback-20",
    });
    expect(api.callsFor("sendMessage")[0]?.payload).toEqual(
      expect.objectContaining({
        chat_id: ALLOWED_CHAT_ID,
        reply_markup: expect.objectContaining({
          inline_keyboard: [
            [{ callback_data: "undo:1", text: "↩️ Отменить" }],
          ],
        }),
        text: [
          "✅ 💧 Вода заменена",
          "Максим · 24 июля, 19:40",
          "Следующий срок: 25 июля, 19:40",
        ].join("\n"),
      }),
    );
    expect(
      database
        .prepare(
          `
            SELECT
              procedure_code,
              actor_telegram_user_id,
              actor_display_name,
              confirmation_message_id
            FROM care_events
          `,
        )
        .get(),
    ).toEqual({
      actor_display_name: "Максим",
      actor_telegram_user_id: 42,
      confirmation_message_id: 100,
      procedure_code: "water",
    });
  });

  it("reports a duplicate from another user without creating a second event", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    let nowMs = NOW_MS;
    createBotRuntime(config, database, bot, () => nowMs);

    await bot.handleUpdate(createCallbackUpdate("complete:food", 25));
    nowMs += 4 * 60_000;
    await bot.handleUpdate(
      createCallbackUpdate(
        "complete:food",
        26,
        createUser(7, "Анна"),
      ),
    );

    expect(api.callsFor("sendMessage")).toHaveLength(2);
    expect(api.callsFor("sendMessage")[1]?.payload.text).toBe(
      "ℹ️ 🌾 Уже отмечено: Корм\nМаксим · 24 июля, 19:40",
    );
    expect(
      database.prepare("SELECT COUNT(*) FROM care_events").pluck().get(),
    ).toBe(1);
  });

  it("removes the older undo button when a new event is recorded", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    let nowMs = NOW_MS;
    createBotRuntime(config, database, bot, () => nowMs);

    await bot.handleUpdate(createCallbackUpdate("complete:tray", 27));
    nowMs += 6 * 60_000;
    await bot.handleUpdate(createCallbackUpdate("complete:tray", 28));

    expect(api.callsFor("editMessageReplyMarkup")[0]?.payload).toEqual({
      chat_id: ALLOWED_CHAT_ID,
      message_id: 100,
    });
    expect(
      database.prepare("SELECT COUNT(*) FROM care_events").pluck().get(),
    ).toBe(2);
  });

  it("undoes the newest procedure when its author presses the button", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    let nowMs = NOW_MS;
    createBotRuntime(config, database, bot, () => nowMs);

    await bot.handleUpdate(createCallbackUpdate("complete:water", 30));
    nowMs += 60_000;
    await bot.handleUpdate(createCallbackUpdate("undo:1", 31));

    expect(api.callsFor("editMessageText")[0]?.payload).toEqual(
      expect.objectContaining({
        chat_id: ALLOWED_CHAT_ID,
        message_id: 100,
        reply_markup: { inline_keyboard: [] },
        text: expect.stringContaining(
          "↩️ Отменено: Максим · 24 июля, 19:41",
        ),
      }),
    );
    expect(api.callsFor("sendMessage").at(-1)?.payload).toEqual({
      chat_id: ALLOWED_CHAT_ID,
      text: "↩️ Отметка отменена\nНовый срок: 25 июля, 19:00",
    });
    expect(
      database
        .prepare(
          "SELECT undone_at_ms, undone_by_telegram_user_id FROM care_events WHERE id = 1",
        )
        .get(),
    ).toEqual({
      undone_at_ms: nowMs,
      undone_by_telegram_user_id: 42,
    });
  });

  it("rejects an undo attempt from another user", async () => {
    const database = createDatabase();
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    createBotRuntime(config, database, bot, () => NOW_MS);

    await bot.handleUpdate(createCallbackUpdate("complete:water", 35));
    await bot.handleUpdate(
      createCallbackUpdate("undo:1", 36, createUser(7, "Анна")),
    );

    expect(api.callsFor("answerCallbackQuery").at(-1)?.payload).toEqual({
      callback_query_id: "callback-36",
      show_alert: true,
      text: "Отменить может только создатель отметки",
    });
    expect(
      database
        .prepare("SELECT undone_at_ms FROM care_events WHERE id = 1")
        .pluck()
        .get(),
    ).toBeNull();
  });

  it("answers the status button with all three procedures", async () => {
    const bot = createInitializedBot();
    const api = mockTelegramApi(bot);
    createBotRuntime(config, createDatabase(), bot, () => NOW_MS);

    await bot.handleUpdate(createCallbackUpdate("status", 40));

    const statusText = api.callsFor("sendMessage")[0]?.payload.text;
    expect(statusText).toContain("🐦 Уход за попугаями — статус");
    expect(statusText).toContain("💧 Вода");
    expect(statusText).toContain("🌾 Корм");
    expect(statusText).toContain("🧽 Поддон");
    expect(statusText).toContain("Последнее выполнение: нет данных");
  });

  it("rejects a webhook request without the configured secret", async () => {
    const runtime = createBotRuntime(
      config,
      createDatabase(),
      createInitializedBot(),
    );
    const app = createApp({
      state: { ready: true },
      webhookHandler: runtime.webhookHandler,
      webhookPath: config.webhook.path,
    });

    const response = await request(app)
      .post(config.webhook.path)
      .send({ update_id: 1 });

    expect(response.status).toBe(401);
  });

  it("accepts a webhook request with the configured secret", async () => {
    const runtime = createBotRuntime(
      config,
      createDatabase(),
      createInitializedBot(),
    );
    const app = createApp({
      state: { ready: true },
      webhookHandler: runtime.webhookHandler,
      webhookPath: config.webhook.path,
    });

    const response = await request(app)
      .post(config.webhook.path)
      .set("X-Telegram-Bot-Api-Secret-Token", config.webhook.secret)
      .send({ update_id: 2 });

    expect(response.status).toBe(200);
  });
});

function reminderFixture() {
  const db = createDatabase();
  const bot = createInitializedBot();
  const api = mockTelegramApi(bot);
  let time = NOW_MS + DAY_MS;
  const now = () => time;
  const runtime = createBotRuntime(config, db, bot, now);
  const water = () => pending(db, "routine:water")!;
  return {
    db, bot, api, runtime, now, water,
    setTime: (at: number) => { time = at; },
    advance: () => { time += DAY_MS; },
  };
}

it("handles status, completion and undo at night before the morning check", async () => {
  const { db, bot, api, runtime, water, setTime } = reminderFixture();
  await runtime.check();
  const originalWater = water();
  const tray = () => pending(db, "routine:tray")!;
  const originalTray = tray();
  setTime(Date.parse("2026-07-27T07:59:00+03:00"));
  await bot.handleUpdate(createCallbackUpdate("status", 1));
  expect(api.callsFor("sendMessage").at(-1)?.payload.text).toContain("Уход за попугаями — статус");
  await bot.handleUpdate(createCallbackUpdate("complete:water", 2));
  expect(api.callsFor("sendMessage").at(-1)?.payload.text).toContain("✅ 💧 Вода заменена");
  expect(water().id).not.toBe(originalWater.id);
  await bot.handleUpdate(createCallbackUpdate("complete:tray", 3));
  const replaced = tray();
  const edits = api.callsFor("editMessageText");
  expect(edits).toHaveLength(2);
  for (const edit of edits) {
    expect(edit.payload.reply_markup).toEqual({ inline_keyboard: [] });
  }
  await bot.handleUpdate(createCallbackUpdate("undo:2", 4));
  const restored = tray();
  expect(restored.id).not.toBe(replaced.id);
  expect(restored.id).not.toBe(originalTray.id);
  expect(restored.dueAtMs).toBe(originalTray.dueAtMs);
  const before = api.callsFor("sendMessage").length;
  await runtime.check();
  expect(api.callsFor("sendMessage")).toHaveLength(before);
  setTime(Date.parse("2026-07-27T08:00:00+03:00"));
  await runtime.check();
  await runtime.check();
  const morning = api.callsFor("sendMessage").slice(before);
  expect(morning).toHaveLength(2);
  expect(morning.map(call => call.payload.text)).toContain("🟡 🌾 Пора поменять корм");
  expect(morning.find(call => String(call.payload.text).startsWith("🔴"))?.payload).toMatchObject({
    text: expect.stringContaining("🧽 Мытьё поддона просрочено"),
    reply_markup: { inline_keyboard: [[{ callback_data: `action:${restored.id}` }]] },
  });
});

it("rejects unknown, foreign and stale reminders including after undo", async () => {
  const { db, bot, api, runtime, water, advance } = reminderFixture();
  await runtime.check();
  const data = `action:${water().id}`;
  expect(api.callsFor("sendMessage")[0]?.payload).toMatchObject({
    chat_id: ALLOWED_CHAT_ID, text: "🟡 💧 Пора поменять воду",
    reply_markup: { inline_keyboard: [[{ callback_data: data }]] },
  });
  await bot.handleUpdate(createCallbackUpdate(data, 1, createUser(), -999));
  await bot.handleUpdate(createCallbackUpdate("action:999", 2));
  expect(db.prepare("SELECT * FROM care_events").all()).toHaveLength(0);
  await bot.handleUpdate(createCallbackUpdate(data, 3));
  expect(api.callsFor("sendMessage").at(-1)?.payload.text).toContain("Следующий срок");
  advance();
  const next = water();
  await bot.handleUpdate(createCallbackUpdate(data, 4));
  expect(water()).toEqual(next);
  await bot.handleUpdate(createCallbackUpdate("undo:1", 5));
  const restored = water();
  await bot.handleUpdate(createCallbackUpdate(data, 6));
  expect(water()).toEqual(restored);
  expect(api.callsFor("answerCallbackQuery").filter(c =>
    c.payload.text === "Напоминание больше не актуально")).toHaveLength(3);
  expect(db.prepare("SELECT * FROM care_events").all()).toHaveLength(1);
});

it.each(["complete:water", "action:1"])("closes only water messages via %s", async data => {
  const { db, bot, api, runtime, advance } = reminderFixture();
  for (let i = 0; i < 3; i++) {
    await runtime.check();
    advance();
  }
  await bot.handleUpdate(createCallbackUpdate(data, 1));
  const edits = api.callsFor("editMessageText");
  expect(edits).toHaveLength(3);
  for (const edit of edits) {
    expect(edit.payload).toMatchObject({
      text: expect.stringContaining("✅ 💧 Вода заменена\nМаксим · "),
      reply_markup: { inline_keyboard: [] },
    });
  }
  expect(db.prepare("SELECT DISTINCT sync FROM action_notifications WHERE action_id!=1").pluck().all())
    .toEqual(["open"]);
});

it("recovers pending edits on restart and stops retrying inaccessible messages", async () => {
  const { db, bot, api, runtime, now, advance, water } = reminderFixture();
  await runtime.check();
  advance();
  await runtime.check();
  vi.spyOn(bot.api, "editMessageText").mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce({ error_code: 400 });
  await bot.handleUpdate(createCallbackUpdate("complete:water", 1));
  expect(water().dueAtMs).toBe(now() + DAY_MS);
  await bot.handleUpdate(createCallbackUpdate("action:1", 2));
  expect(api.callsFor("answerCallbackQuery").at(-1)?.payload.text).toContain("не актуально");
  const other = createInitializedBot();
  const log = mockTelegramApi(other);
  const restarted = createBotRuntime(config, db, other, now);
  await restarted.check();
  await restarted.check();
  expect(log.callsFor("editMessageText")).toHaveLength(1);
  await other.handleUpdate(createCallbackUpdate("undo:1", 3));
  expect(log.callsFor("editMessageText").at(-1)?.payload.text).toContain("↩️ Отметка отменена");
  expect(db.prepare("SELECT sync FROM action_notifications WHERE action_id=1 ORDER BY level").pluck().all())
    .toEqual(["closed","unavailable"]);
});

it("finishes an in-flight send before closing it, without locking other owners", async () => {
  const { db, bot, api, runtime, advance, now, water } = reminderFixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && "text" in payload && payload.text === "🟡 💧 Пора поменять воду") {
      started.resolve();
      await resume.promise;
    }
    return prev(method, payload, signal);
  });
  const checking = runtime.check();
  await started.promise;
  expect(db.inTransaction).toBe(false);
  const completing = bot.handleUpdate(createCallbackUpdate("complete:water", 1));
  await bot.handleUpdate(createCallbackUpdate("complete:food", 2));
  expect(water().sourceKey).toBe("baseline");
  expect(pending(db, "routine:food")?.sourceKey).toBe("1");
  advance();
  resume.resolve();
  await Promise.all([checking, completing]);
  expect(water().sourceAtMs).toBe(now());
  expect(api.callsFor("editMessageText")).toHaveLength(1);
});

it("skips the old action when completion wins", async () => {
  const { bot, runtime, api } = reminderFixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "answerCallbackQuery") {
      started.resolve();
      await resume.promise;
    }
    return prev(method, payload, signal);
  });
  const completing = bot.handleUpdate(createCallbackUpdate("complete:water", 1));
  await started.promise;
  await runtime.check();
  resume.resolve();
  await completing;
  expect(api.callsFor("sendMessage").map(c => c.payload.text)).not.toContain("🟡 💧 Пора поменять воду");
});

it("restores one overdue reminder after undo and preserves its identity on restart", async () => {
  const { bot, runtime, db, api, advance, water, now } = reminderFixture();
  const original = water();
  for (let day = 0; day < 4; day++) {
    await runtime.check();
    await runtime.check();
    expect(water()).toEqual(original);
    advance();
  }
  const waterMessages = () => api.callsFor("sendMessage")
    .filter(c => String(c.payload.text).includes("💧"));
  expect(waterMessages().map(c => String(c.payload.text).split(" ")[0]))
    .toEqual(["🟡","🔴","🔴","🔴"]);
  const old = `action:${original.id}`;
  await bot.handleUpdate(createCallbackUpdate(old, 1));
  expect(api.callsFor("editMessageText")).toHaveLength(4);
  expect(water().dueAtMs).toBe(now() + DAY_MS);
  await bot.handleUpdate(createCallbackUpdate("undo:1", 2));
  const restored = water();
  expect(restored.id).not.toBe(original.id);
  expect(restored.dueAtMs).toBe(original.dueAtMs);
  const before = waterMessages().length;
  await runtime.check();
  await runtime.check();
  expect(waterMessages().slice(before).map(c => c.payload.text))
    .toEqual(["🔴 💧 Замена воды просрочена на 4 дня"]);
  const restarted = createInitializedBot();
  const log = mockTelegramApi(restarted);
  await createBotRuntime(config, db, restarted, now).check();
  await restarted.handleUpdate(createCallbackUpdate(old, 3));
  expect(log.callsFor("sendMessage")).toHaveLength(0);
  expect(water()).toEqual(restored);
  expect(db.prepare("SELECT COUNT(*) FROM care_events").pluck().get()).toBe(1);
});

const hour = DAY_MS / 24;
function sproutFixture(sproutTimings = config.sproutTimings) {
  const db = createDatabase();
  const bot = createInitializedBot();
  const api = mockTelegramApi(bot);
  let time = NOW_MS;
  const runtime = createBotRuntime({ ...config, sproutTimings }, db, bot, () => time);
  let update = 100;
  const click = (data: string, user = createUser(), chat = ALLOWED_CHAT_ID) =>
    bot.handleUpdate(createCallbackUpdate(data, ++update, user, chat));
  const state = () => readSprouting(db, ALLOWED_CHAT_ID);
  const last = (method = "sendMessage") => api.callsFor(method).at(-1)!.payload;
  return { db, bot, api, runtime, click, state, last, setHours: (h: number) => { time = NOW_MS + h * hour; } };
}

it("uses independent sprout timings for both transitions and undo", async () => {
  const drain = { intervalMs: 6 * hour, overdueAfterMs: hour, repeatEveryMs: null };
  const transfer = { intervalMs: 18 * hour, overdueAfterMs: 3 * hour, repeatEveryMs: 4 * hour };
  const { click, state, setHours } = sproutFixture({ drain, transfer });
  await click("sprout:start:0");
  expect(state().action).toMatchObject({ ...drain, dueAtMs: NOW_MS + 6 * hour });
  setHours(7);
  await click(`sprout:step:${state().action!.id}`);
  expect(state().action).toMatchObject({ ...transfer, dueAtMs: NOW_MS + 25 * hour });
  await click(`sprout-undo:${state().stage!.id}`);
  expect(state().action).toMatchObject({ ...drain, dueAtMs: NOW_MS + 6 * hour });
  await click(`sprout:step:${state().action!.id}`);
  await click(`sprout:step:${state().action!.id}`);
  expect(state().available).toBe(true);
  await click(`sprout-undo:${state().stage!.id}`);
  expect(state().action).toMatchObject({ ...transfer, dueAtMs: NOW_MS + 25 * hour });
});

it("shares stock and stage text between status and a separate panel, with only valid actions", async () => {
  const { db, state, last, click, setHours } = sproutFixture();
  const mark = {
    actorDisplayName: "Максим", actorUsername: null, actorTelegramUserId: 42,
    nowMs: NOW_MS, chatId: ALLOWED_CHAT_ID,
  };
  const start = () => startSoaking(db, state().startVersion, mark);
  const next = () => completeSprouting(db, state().action!, mark);
  const begin = "🌱 Начать замачивание";
  const drain = "💧 Завершить замачивание";
  const transfer = "📦 Переложить в контейнер";
  const empty = "📭 Корм закончился";
  async function verify(buttons: string[], ...lines: string[]) {
    await click("sprout");
    const panel = last();
    const keyboard = panel.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(keyboard.inline_keyboard.flat().map(b => b.text)).toEqual(buttons);
    for (const line of lines) expect(panel.text).toContain(line);
    await click("status");
    if (state().hasHistory) expect(last().text).toContain(panel.text);
    else expect(last().text).not.toContain("🌱 Проращивание");
  }
  await verify([begin], "Готового корма нет", "Начните замачивание");
  start();
  await verify([drain], "Готового корма нет", "Замачивание с 24 июля, 19:40",
    "Завершить замачивание до 25 июля, 07:40", "🟢 Осталось 12 часов");
  setHours(12);
  await verify([drain], "🟡 Пора");
  setHours(14);
  await verify([drain], "🔴 Просрочено на 2 часа");
  setHours(0);
  next();
  await verify([transfer], "Готового корма нет", "Проращивание с 24 июля, 19:40",
    "Переложить в контейнер до 25 июля, 07:40");
  next();
  await verify([begin, empty], "Готовый корм есть", "Переложили в контейнер: Максим · 24 июля, 19:40");
  start();
  await verify([drain, empty], "Готовый корм есть", "Замачивание с");
  next();
  await verify([transfer, empty], "Готовый корм есть", "Проращивание с");
  next();
  emptyContainer(db, state().stock!.id, mark);
  await verify([begin], "Корм закончился: Максим · 24 июля, 19:40", "Начните замачивание");
});

function button(payload: Record<string, unknown>, row = 0) {
  const markup = payload.reply_markup as { inline_keyboard: { callback_data: string }[][] };
  return markup.inline_keyboard[row]![0]!.callback_data;
}

it.each(["panel", "reminder"])("handles both stages from the %s and retires reminders", async via => {
  const { click, state, last, api, runtime, setHours, db } = sproutFixture();
  await click("sprout");
  const start = button(last());
  await click(start, createUser(), -999);
  expect(state().hasHistory).toBe(false);
  await Promise.all([click(start), click(start, createUser(7, "Анна"))]);
  expect(state().stage?.kind).toBe("start");
  for (const [hours, label] of [[12, "завершить замачивание"], [24, "переложить корм в контейнер"]] as const) {
    await click("sprout");
    const panel = button(last());
    const action = state().action!;
    setHours(hours);
    await runtime.check();
    const notice = api.callsFor("sendMessage").find(c => String(c.payload.text).includes(label))!;
    expect(notice.payload.text).toContain("🟡");
    const data = button(notice.payload);
    expect(data).toBe(`action:${action.id}`);
    await click(data, createUser(), -999);
    expect(state().action).toEqual(action);
    await click(via === "panel" ? panel : data);
    const after = state();
    expect(after.stage?.kind).toBe(action.kind);
    expect(api.callsFor("editMessageText").some(c =>
      String(c.payload.text).startsWith("✅") && JSON.stringify(c.payload.reply_markup) === '{"inline_keyboard":[]}')).toBe(true);
    await click(data);
    await click(panel);
    expect(last("answerCallbackQuery").text).toContain("не актуально");
    expect(state()).toEqual(after);
  }
  expect(state()).toMatchObject({ available: true, action: undefined });
  expect(db.prepare("SELECT * FROM action_notifications WHERE sync='closed'").all()).toHaveLength(2);
  expect(db.prepare("SELECT * FROM care_events").all()).toHaveLength(0);
});

it("serializes simultaneous presses from the panel and a delivered notification", async () => {
  const { click, state, last, db, runtime, setHours } = sproutFixture();
  await click("sprout:start:0");
  await click("sprout");
  const panel = button(last());
  setHours(12);
  await runtime.check();
  const data = button(last());
  await Promise.all([click(panel), click(data, createUser(7, "Анна"))]);
  expect(state().action).toMatchObject({ kind: "transfer", dueAtMs: NOW_MS + 24 * hour });
  expect(db.prepare("SELECT kind FROM sprout_events ORDER BY id").pluck().all()).toEqual(["start", "drain"]);
  expect(last("answerCallbackQuery").text).toContain("не актуально");
});

it("updates the panel, confirms each mark and limits undo to its author", async () => {
  const { click, last, state, api, db, setHours } = sproutFixture();
  await click("sprout");
  let panel = last();
  let undo = "";
  for (const [row, label, expected] of [
    [0, "🌱 Замачивание начато", "Завершить замачивание"],
    [0, "💧 Замачивание завершено", "Переложить в контейнер"],
    [0, "📦 Корм переложен в контейнер", "Готовый корм есть"],
    [1, "📭 Корм закончился", "Готового корма нет"],
  ] as const) {
    await click(button(panel, row));
    expect(last().text).toBe(`✅ ${label}\nМаксим · 24 июля, 19:40`);
    expect(last().reply_markup).toMatchObject({ inline_keyboard: [[{ text: "↩️ Отменить" }]] });
    undo = button(last());
    panel = last("editMessageText");
    expect(panel.message_id).toBe(100);
    expect(panel.text).toContain(expected);
  }
  expect(db.prepare("SELECT confirmation_message_id FROM sprout_events ORDER BY id").pluck().all())
    .toEqual([101, 102, 103, 104]);
  setHours(1);
  await click(undo, createUser(7, "Анна"));
  expect(last("answerCallbackQuery").text).toContain("только создатель");
  expect(state().available).toBe(false);
  await click(undo);
  expect(state().available).toBe(true);
  expect(api.callsFor("editMessageText").at(-2)?.payload).toMatchObject({
    message_id: 104, text: expect.stringContaining("↩️ Отменено: Максим · 24 июля, 20:40"),
    reply_markup: { inline_keyboard: [] },
  });
  expect(last("editMessageText").text).toContain("Готовый корм есть");
  await click(undo);
  expect(last("answerCallbackQuery").text).toContain("не актуально");
});

it("restores the panel and one overdue reminder after undoing a reminder transition", async () => {
  const { click, state, last, api, runtime, setHours } = sproutFixture();
  await click("sprout");
  await click(button(last()));
  const original = state().action!;
  setHours(14);
  await runtime.check();
  const data = button(last());
  await click(data);
  expect(last("editMessageText").text).toContain("Переложить в контейнер");
  await click(button(last()));
  const restored = state().action!;
  expect(restored.id).not.toBe(original.id);
  expect(restored.dueAtMs).toBe(original.dueAtMs);
  expect(last("editMessageText").text).toContain("Завершить замачивание");
  await click(data);
  expect(state().action).toEqual(restored);
  const count = api.callsFor("sendMessage").length;
  await runtime.check();
  await runtime.check();
  expect(api.callsFor("sendMessage")).toHaveLength(count + 1);
  expect(last().text).toBe("🔴 💧 Завершение замачивания просрочено на 2 часа");
  expect(button(last())).toBe(`action:${restored.id}`);
});

it("reopens committed state even after Telegram fails to confirm and refresh", async () => {
  const { bot, click, last, state, db } = sproutFixture();
  await click("sprout");
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && "text" in payload && String(payload.text).startsWith("✅")) {
      throw new Error("offline");
    }
    return prev(method, payload, signal);
  });
  vi.spyOn(bot.api, "editMessageText").mockRejectedValue(new Error("offline"));
  await click(button(last()));
  const after = state();
  expect(after.stage?.confirmation_message_id).toBeNull();
  await click("sprout");
  expect(last().text).toContain("Замачивание с 24 июля, 19:40");
  expect(button(last())).toBe(`sprout:step:${after.action!.id}`);
  expect(db.prepare("SELECT * FROM sprout_events").all()).toHaveLength(1);
});

it("invalidates a start button after a corrected transfer, but keeps it across stock changes", async () => {
  const { click, state, last } = sproutFixture();
  await click("sprout");
  await click(button(last()));
  const panel = () => last("editMessageText");
  await click(button(panel()));
  await click(button(panel()));
  const oldStart = button(panel());
  await click(button(last()));
  await click(button(panel()));
  const currentStart = button(panel());
  const after = state();
  expect(currentStart).not.toBe(oldStart);
  await click(oldStart);
  expect(state()).toEqual(after);
  await click(button(panel(), 1));
  await click(currentStart);
  expect(state().stage?.kind).toBe("start");
  await click(button(last()));
  expect(state().action).toBeUndefined();
  await click(button(panel()));
  expect(state().stage?.kind).toBe("start");
});
