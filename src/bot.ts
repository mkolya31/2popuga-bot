import { actionOwner, pending, type ActionKind, type Mark } from "./scheduling.js";
import {
  drain, emptyContainer, initializeSprouting, readSprouting, sproutKey, sproutKinds,
  startSoaking, transfer, undoSprouting, type SproutResult, type UndoSproutResult,
} from "./sprouting.js";
import { createSproutPanel } from "./sprout-panel.js";
import { createReminders } from "./reminders.js";
import { Bot, InlineKeyboard, webhookCallback, type Context } from "grammy";
import type { RequestHandler } from "express";

import {
  attachConfirmationMessage,
  getProcedureStatuses,
  getCareEvent,
  initializeRoutines,
  routineKey,
  routineKinds,
  savePanelMessage,
  undoCareEvent,
  type CareEvent,
  type RecordCareEventResult,
} from "./care-service.js";
import type { AppConfig } from "./config.js";
import type { SQLiteDatabase } from "./database/sqlite.js";
import {
  formatClosed,
  formatReminder,
  formatConfirmation,
  formatDuplicateNotice,
  formatSprouting,
  formatStatus,
  formatUndoNotice,
  formatUndoneConfirmation,
  PANEL_TEXT,
} from "./messages.js";
import {
  getProcedure,
  isProcedureCode,
} from "./procedures.js";

const ALLOWED_UPDATES = ["message", "callback_query"] as const;
const COMPLETE_CALLBACK_PREFIX = "complete:";
const UNDO_CALLBACK_PREFIX = "undo:";

type BotAction = ActionKind<RecordCareEventResult | SproutResult>;

export interface BotRuntime {
  check: () => Promise<void>;
  initialize: () => Promise<void>;
  webhookHandler: RequestHandler;
}

export function createBotRuntime(
  config: AppConfig,
  database: SQLiteDatabase,
  bot: Bot<Context> = new Bot<Context>(config.botToken, {
    client: { timeoutSeconds: 8 },
  }),
  now: () => number = Date.now,
): BotRuntime {
  database.transaction(() => {
    initializeRoutines(database, config.routineTimings);
    initializeSprouting(database, config.allowedChatId, config.sproutTimings);
  })();
  const kinds = new Map<string, BotAction>([
    ...routineKinds(database),
    ...sproutKinds(database, config.sproutTimings),
  ]);
  const feedOwner = sproutKey(config.allowedChatId);
  const reminders = createReminders(database, kinds, {
    async send(action, kind, level, at) {
      if ((action.kind === drain.kind || action.kind === transfer.kind) && action.ownerKey !== feedOwner) {
        throw new Error("Unexpected sprouting chat");
      }
      const message = await bot.api.sendMessage(config.allowedChatId,
        formatReminder(kind, level, at - action.dueAtMs), {
          reply_markup: new InlineKeyboard().text(kind.buttonLabel, `action:${action.id}`),
        });
      return { chatId: message.chat.id, messageId: message.message_id };
    },
    async edit(message, kind) {
      if (message.chat_id !== config.allowedChatId) throw new Error("Unexpected chat");
      await bot.api.editMessageText(message.chat_id, message.message_id,
        formatClosed(kind, message.completed_by, message.completed_at_ms,
          message.state === "cancelled", config.timeZone),
        { reply_markup: { inline_keyboard: [] } });
    },
  }, now, config.timeZone);
  registerHandlers(bot, config, database, now, kinds, reminders);

  const webhookHandler = webhookCallback(bot, "express", {
    onTimeout: "throw",
    secretToken: config.webhook.secret,
    timeoutMilliseconds: Infinity,
  });

  return {
    webhookHandler,
    check: reminders.check,
    async initialize(): Promise<void> {
      // Avoid unbounded initialization retries while shutting down.
      if (!bot.isInited()) bot.botInfo = await bot.api.getMe();
      await bot.api.setWebhook(config.webhook.url, {
        allowed_updates: ALLOWED_UPDATES,
        drop_pending_updates: false,
        secret_token: config.webhook.secret,
      });

      console.log(`Telegram webhook registered for @${bot.botInfo.username}`);
    },
  };
}

function registerHandlers(
  bot: Bot<Context>,
  config: AppConfig,
  database: SQLiteDatabase,
  now: () => number,
  kinds: ReadonlyMap<string, BotAction>,
  reminders: ReturnType<typeof createReminders>,
): void {
  bot.use(async (context, next) => {
    if (context.chat?.id !== config.allowedChatId) {
      return;
    }

    await next();
  });

  bot.command("start", async (context) => {
    const panelMessage = await context.reply(PANEL_TEXT, {
      reply_markup: createPanelKeyboard(),
    });

    savePanelMessage(
      database,
      panelMessage.chat.id,
      panelMessage.message_id,
      now(),
    );
  });

  const feedOwner = sproutKey(config.allowedChatId);
  function mark(user: NonNullable<Context["from"]>): Mark {
    return {
      actorDisplayName: getActorDisplayName(user),
      actorTelegramUserId: user.id,
      actorUsername: user.username ?? null,
      chatId: config.allowedChatId,
      nowMs: now(),
    };
  }

  const sproutPanel = createSproutPanel(bot, database, config, now);
  async function finishSprouting(context: Context, result: SproutResult | UndoSproutResult) {
    const error = result.kind === "forbidden" ? getUndoErrorMessage("forbidden")
      : result.kind === "stale" ? "Действие больше не актуально" : undefined;
    await context.answerCallbackQuery(error ? { show_alert: true, text: error } : {})
      .catch(() => console.warn("Could not answer sprouting callback"));
    if (result.kind === "forbidden") return;
    await reminders.sync(feedOwner);
    if ("event" in result) {
      await sproutPanel.confirm(context, result.event)
        .catch(() => console.warn(`Could not display sprouting confirmation ${result.event.id}`));
    }
    await sproutPanel.show(context, true);
  }

  bot.callbackQuery(/^sprout-undo:(\d+)$/u, async context => {
    await reminders.streams.run(feedOwner, async () => {
      const result = undoSprouting(database, Number(context.match[1]), mark(context.from), config.sproutTimings);
      await finishSprouting(context, result);
    });
  });

  bot.callbackQuery(/^sprout:(start|empty):(-?\d+)$/u, async context => {
    const id = Number(context.match[2]);
    await reminders.streams.run(feedOwner, async () => {
      const result = context.match[1] === "start"
        ? startSoaking(database, id, mark(context.from), config.sproutTimings)
        : emptyContainer(database, id, mark(context.from));
      await finishSprouting(context, result);
    });
  });

  bot.callbackQuery(/^(complete|action|sprout:step):/u, async (context) => {
    const data = context.callbackQuery.data;
    const panel = data.startsWith(COMPLETE_CALLBACK_PREFIX);
    const fromSproutPanel = data.startsWith("sprout:step:");
    const value = data.slice(fromSproutPanel ? "sprout:step:".length : data.indexOf(":") + 1);
    if (panel && !isProcedureCode(value)) {
      await context.answerCallbackQuery({ show_alert: true, text: "Неизвестная процедура" });
      return;
    }
    const stale = () => context.answerCallbackQuery({
      show_alert: true, text: "Напоминание больше не актуально",
    });
    const id = !panel && /^\d+$/u.test(value) ? parseEventId(value) : null;
    const owner = panel && isProcedureCode(value) ? routineKey(value)
      : fromSproutPanel ? feedOwner
      : id === null ? undefined : actionOwner(database, id);
    if (!owner || (owner.startsWith("sprout:") && owner !== feedOwner)) {
      await stale();
      return;
    }
    await reminders.streams.run(owner, async () => {
      const action = pending(database, owner);
      if (!action || (!panel && action.id !== id)) {
        if (owner === feedOwner) await finishSprouting(context, { kind: "stale" });
        else await stale();
        return;
      }
      const kind = kinds.get(action.kind);
      if (!kind) {
        console.error(`Unknown kind: ${action.kind}`);
        await stale();
        return;
      }
      const result = kind.complete(action, mark(context.from));
      if (result.kind === "sprouted" || result.kind === "stale") {
        await finishSprouting(context, result);
        return;
      }
      await context.answerCallbackQuery();
      if (result.kind === "duplicate") {
        await context.reply(
          formatDuplicateNotice(result.event, config.timeZone),
        );
        return;
      }

      const confirmationMessage = await context.reply(
          formatConfirmation(result.event, config.timeZone, result.nextDueAtMs),
        {
          reply_markup: new InlineKeyboard().text(
            "↩️ Отменить",
            `${UNDO_CALLBACK_PREFIX}${result.event.id}`,
          ),
        },
      );

      attachConfirmationMessage(
        database,
        result.event.id,
        confirmationMessage.message_id,
      );

      if (
        result.previousEvent !== null &&
        result.previousEvent.confirmationMessageId !== null
      ) {
        await removeEventKeyboard(bot, result.previousEvent);
      }
      await reminders.sync(owner);
    });
  });

  bot.callbackQuery("sprout", async (context) => {
    await context.answerCallbackQuery();
    await reminders.streams.run(feedOwner, () => sproutPanel.show(context));
  });

  bot.callbackQuery("status", async (context) => {
    await context.answerCallbackQuery();
    const statusNowMs = now();
    const statuses = getProcedureStatuses(database, statusNowMs);
    const state = readSprouting(database, config.allowedChatId);
    const sections = [formatStatus(statuses, statusNowMs, config.timeZone)];
    if (state.hasHistory) sections.push(formatSprouting(state, statusNowMs, config.timeZone));
    await context.reply(sections.join("\n\n"));
  });

  bot.callbackQuery(/^undo:/u, async (context) => {
    const eventId = parseEventId(
      context.callbackQuery.data.slice(UNDO_CALLBACK_PREFIX.length),
    );

    if (eventId === null) {
      await context.answerCallbackQuery({
        show_alert: true,
        text: "Некорректная отметка",
      });
      return;
    }

    const event = getCareEvent(database, eventId);
    if (!event) {
      await context.answerCallbackQuery({ show_alert: true, text: getUndoErrorMessage("not_found") });
      return;
    }
    const owner = routineKey(event.procedureCode);
    await reminders.streams.run(owner, async () => {
      const actorDisplayName = getActorDisplayName(context.from);
      const undoneAtMs = now();
      const result = undoCareEvent(
        database,
        eventId,
        context.from.id,
        actorDisplayName,
        undoneAtMs,
      );

      if (result.kind !== "undone") {
        await context.answerCallbackQuery({
          show_alert: true,
          text: getUndoErrorMessage(result.kind),
        });
        return;
      }

      await context.answerCallbackQuery();

      if (result.event.confirmationMessageId !== null) {
        await editUndoneConfirmation(
          bot,
          result.event,
          actorDisplayName,
          result.event.undoneAtMs ?? undoneAtMs,
          config.timeZone,
        );
      }

      await context.reply(
        formatUndoNotice(result.nextDueAtMs, config.timeZone),
      );
      await reminders.sync(owner);
    });
  });
}

function createPanelKeyboard(): InlineKeyboard {
  const water = getProcedure("water");
  const food = getProcedure("food");
  const tray = getProcedure("tray");

  return new InlineKeyboard()
    .text(water.buttonLabel, `${COMPLETE_CALLBACK_PREFIX}${water.code}`)
    .text(food.buttonLabel, `${COMPLETE_CALLBACK_PREFIX}${food.code}`)
    .row()
    .text(tray.buttonLabel, `${COMPLETE_CALLBACK_PREFIX}${tray.code}`)
    .row()
    .text("🌱 Проращивание", "sprout")
    .row()
    .text("📋 Статус", "status");
}

async function removeEventKeyboard(
  bot: Bot<Context>,
  event: CareEvent,
): Promise<void> {
  if (event.confirmationMessageId === null) {
    return;
  }

  try {
    await bot.api.editMessageReplyMarkup(
      event.confirmationChatId,
      event.confirmationMessageId,
    );
  } catch (error) {
    console.warn(
      `Failed to remove keyboard from care event ${event.id}`,
      error,
    );
  }
}

async function editUndoneConfirmation(
  bot: Bot<Context>,
  event: CareEvent,
  actorDisplayName: string,
  undoneAtMs: number,
  timeZone: string,
): Promise<void> {
  if (event.confirmationMessageId === null) {
    return;
  }

  try {
    await bot.api.editMessageText(
      event.confirmationChatId,
      event.confirmationMessageId,
      formatUndoneConfirmation(
        event,
        actorDisplayName,
        undoneAtMs,
        timeZone,
      ),
      {
        reply_markup: { inline_keyboard: [] },
      },
    );
  } catch (error) {
    console.warn(`Failed to mark care event ${event.id} as undone`, error);
  }
}

function getActorDisplayName(user: Context["from"]): string {
  const firstName = user?.first_name.trim();

  if (firstName !== undefined && firstName !== "") {
    return firstName;
  }

  if (user?.username !== undefined && user.username !== "") {
    return `@${user.username}`;
  }

  return user === undefined ? "Пользователь" : `Пользователь ${user.id}`;
}

function parseEventId(value: string): number | null {
  const eventId = Number(value);

  return Number.isSafeInteger(eventId) && eventId > 0 ? eventId : null;
}

function getUndoErrorMessage(
  kind: "already_undone" | "forbidden" | "not_found" | "superseded",
): string {
  switch (kind) {
    case "already_undone":
      return "Эта отметка уже отменена";
    case "forbidden":
      return "Отменить может только создатель отметки";
    case "not_found":
      return "Отметка не найдена";
    case "superseded":
      return "Можно отменить только последнюю отметку процедуры";
  }
}
