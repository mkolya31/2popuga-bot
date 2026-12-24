import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { AppConfig } from "./config.js";
import type { SQLiteDatabase } from "./database/sqlite.js";
import { formatSproutConfirmation, formatSprouting } from "./messages.js";
import { telegramFailure } from "./reminders.js";
import {
  attachSproutConfirmation, drain, readSprouting, transfer,
  type SproutEvent, type SproutState,
} from "./sprouting.js";

function sproutKeyboard(state: SproutState) {
  const keyboard = new InlineKeyboard();
  if (state.action) {
    const policy = state.action.kind === drain.kind ? drain : transfer;
    keyboard.text(policy.buttonLabel, `sprout:step:${state.action.id}`);
  } else {
    keyboard.text("🌱 Начать замачивание", `sprout:start:${state.startVersion}`);
  }
  if (state.available && state.stock) {
    keyboard.row().text("📭 Корм закончился", `sprout:empty:${state.stock.id}`);
  }
  return keyboard;
}

// The bot serves one chat. After a restart a reminder can publish a fresh panel.
export function createSproutPanel(bot: Bot, db: SQLiteDatabase, config: AppConfig, now: () => number) {
  const { allowedChatId: chat, timeZone } = config;
  let latest: number | undefined;

  async function show(context: Context, refresh = false) {
    const state = readSprouting(db, chat);
    const text = formatSprouting(state, now(), timeZone);
    const options = { reply_markup: sproutKeyboard(state) };
    if (refresh) {
      const query = context.callbackQuery;
      const clicked = query?.data?.startsWith("sprout:") ? query.message?.message_id : undefined;
      const targets = new Set([clicked, latest]);
      let updated = false;
      for (const id of targets) {
        if (id === undefined) continue;
        try {
          await bot.api.editMessageText(chat, id, text, options);
        } catch (error) {
          if (!telegramFailure(error).unchanged) {
            console.warn(`Could not update sprouting panel ${id}`);
            continue;
          }
        }
        latest = id;
        updated = true;
      }
      if (updated) return;
    }
    latest = (await context.reply(text, options)).message_id;
  }

  async function confirm(context: Context, event: SproutEvent) {
    const text = formatSproutConfirmation(event, timeZone);
    if (event.undone_at_ms !== null) {
      if (event.confirmation_message_id !== null) {
        await bot.api.editMessageText(chat, event.confirmation_message_id, text,
          { reply_markup: { inline_keyboard: [] } });
      }
      return;
    }
    const message = await context.reply(text, {
      reply_markup: new InlineKeyboard().text("↩️ Отменить", `sprout-undo:${event.id}`),
    });
    attachSproutConfirmation(db, event, message.message_id);
  }

  return { show, confirm };
}
