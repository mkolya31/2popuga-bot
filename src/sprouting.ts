import type { SQLiteDatabase } from "./database/sqlite.js";
import {
  completeAction, pending, removePendingAction, replaceAction, schedule,
  applyTiming, type Action, type ActionKind, type Mark, type Timing,
} from "./scheduling.js";

export interface SproutEvent {
  id: number;
  chat_id: number;
  batch_id: number;
  kind: "start" | "drain" | "transfer" | "empty";
  performed_at_ms: number;
  actor_id: number;
  actor_name: string;
  previous_stage: number | null;
  previous_stock: number | null;
  confirmation_message_id: number | null;
  undone_at_ms: number | null;
}

interface StateRow {
  last_batch: number;
  stage_id: number | null;
  stock_id: number | null;
}

export function sproutKey(chatId: number) {
  return `sprout:${chatId}`;
}

function eventById(db: SQLiteDatabase, chatId: number, id: number | null) {
  if (id === null) return;
  return db.prepare<[number, number], SproutEvent>(
    "SELECT * FROM sprout_events WHERE chat_id=? AND id=?",
  ).get(chatId, id);
}

export function readSprouting(db: SQLiteDatabase, chatId: number) {
  const row = db.prepare<[number], StateRow>("SELECT * FROM sprout_state WHERE chat_id=?").get(chatId);
  const stock = eventById(db, chatId, row?.stock_id ?? null);
  return {
    hasHistory: row !== undefined,
    lastBatch: row?.last_batch ?? 0,
    // When idle, distinguish a transfer from a cancelled start, even in the same batch.
    startVersion: row ? row.stage_id ?? -row.last_batch : 0,
    stage: eventById(db, chatId, row?.stage_id ?? null),
    stock,
    available: stock?.kind === "transfer",
    action: pending(db, sproutKey(chatId)),
  };
}

export type SproutState = ReturnType<typeof readSprouting>;

const hour = 3_600_000;
export const defaultSproutTiming = { intervalMs: 12 * hour, overdueAfterMs: 2 * hour, repeatEveryMs: 2 * hour };
export type SproutTimings = Record<"drain" | "transfer", Timing>;

export const drain = {
  ...defaultSproutTiming, kind: "drain", emoji: "💧",
  buttonLabel: "💧 Завершить замачивание",
  dueLabel: "Пора завершить замачивание",
  overdueLabel: "Завершение замачивания просрочено",
  completionLabel: "Замачивание завершено",
} as const;

export const transfer = {
  ...defaultSproutTiming, kind: "transfer", emoji: "📦",
  buttonLabel: "📦 Переложить в контейнер",
  dueLabel: "Пора переложить корм в контейнер",
  overdueLabel: "Перекладывание в контейнер просрочено",
  completionLabel: "Корм переложен в контейнер",
} as const;

const defaults = { drain, transfer };

export function initializeSprouting(db: SQLiteDatabase, chatId: number, timings: SproutTimings) {
  const action = pending(db, sproutKey(chatId));
  if (action && (action.kind === "drain" || action.kind === "transfer")) {
    applyTiming(db, action, timings[action.kind]);
  }
}

export function sproutKinds(db: SQLiteDatabase, timings: SproutTimings = defaults) {
  const complete = (action: Action, mark: Mark) => completeSprouting(db, action, mark, timings);
  const kinds = new Map<string, ActionKind<SproutResult>>();
  for (const policy of [drain, transfer]) {
    kinds.set(policy.kind, { ...policy, ...timings[policy.kind], complete });
  }
  return kinds;
}

export type SproutResult = { kind: "sprouted"; event: SproutEvent } | { kind: "stale" };

function record(db: SQLiteDatabase, mark: Mark, kind: SproutEvent["kind"],
  batch: number, state: SproutState): SproutEvent {
  const result = db.prepare(`INSERT INTO sprout_events
    (chat_id, batch_id, kind, performed_at_ms, actor_id, actor_name, actor_username, previous_stage, previous_stock)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(mark.chatId, batch, kind, mark.nowMs, mark.actorTelegramUserId,
    mark.actorDisplayName, mark.actorUsername, state.stage?.id ?? null, state.stock?.id ?? null);
  return eventById(db, mark.chatId, Number(result.lastInsertRowid))!;
}

function source(event: SproutEvent) {
  return {
    ownerKey: sproutKey(event.chat_id),
    sourceAtMs: event.performed_at_ms,
    sourceKey: String(event.id),
    payload: JSON.stringify({ batch: event.batch_id }),
  };
}

export function startSoaking(db: SQLiteDatabase, version: number, mark: Mark, timings: SproutTimings = defaults): SproutResult {
  return db.transaction((): SproutResult => {
    const state = readSprouting(db, mark.chatId);
    if (state.startVersion !== version || state.action) return { kind: "stale" };
    const batch = db.prepare("INSERT INTO sprout_batches(chat_id) VALUES(?)").run(mark.chatId);
    const event = record(db, mark, "start", Number(batch.lastInsertRowid), state);
    db.prepare(`INSERT INTO sprout_state(chat_id,last_batch,stage_id) VALUES(?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET last_batch=excluded.last_batch, stage_id=excluded.stage_id`)
      .run(mark.chatId, event.batch_id, event.id);
    schedule(db, { ...drain, ...timings.drain }, source(event));
    return { kind: "sprouted", event };
  }).immediate();
}

export function completeSprouting(db: SQLiteDatabase, action: Action, mark: Mark, timings: SproutTimings = defaults): SproutResult {
  return db.transaction((): SproutResult => {
    const state = readSprouting(db, mark.chatId);
    const { stage, lastBatch, action: current } = state;
    if (!current || current.id !== action.id || !stage || stage.batch_id !== lastBatch ||
        current.sourceKey !== String(stage.id) || current.payload !== source(stage).payload ||
        !((current.kind === drain.kind && stage.kind === "start") ||
          (current.kind === transfer.kind && stage.kind === "drain"))) return { kind: "stale" };

    const event = record(db, mark, current.kind, lastBatch, state);
    completeAction(db, current.id, String(event.id), mark.actorDisplayName, mark.nowMs);
    if (current.kind === drain.kind) {
      db.prepare("UPDATE sprout_state SET stage_id=? WHERE chat_id=?").run(event.id, mark.chatId);
      schedule(db, { ...transfer, ...timings.transfer }, source(event));
    } else {
      db.prepare("UPDATE sprout_batches SET active=0 WHERE id=?").run(lastBatch);
      db.prepare("UPDATE sprout_state SET stage_id=?, stock_id=? WHERE chat_id=?")
        .run(event.id, event.id, mark.chatId);
    }
    return { kind: "sprouted", event };
  }).immediate();
}

export function emptyContainer(db: SQLiteDatabase, stockId: number, mark: Mark): SproutResult {
  return db.transaction((): SproutResult => {
    const state = readSprouting(db, mark.chatId);
    if (!state.available || state.stock?.id !== stockId) return { kind: "stale" };
    const event = record(db, mark, "empty", state.stock.batch_id, state);
    db.prepare("UPDATE sprout_state SET stock_id=? WHERE chat_id=?").run(event.id, mark.chatId);
    return { kind: "sprouted", event };
  }).immediate();
}

export type UndoSproutResult =
  | { kind: "undone"; event: SproutEvent }
  | { kind: "forbidden" | "stale" };

export function undoSprouting(db: SQLiteDatabase, id: number, mark: Mark, timings: SproutTimings = defaults): UndoSproutResult {
  return db.transaction((): UndoSproutResult => {
    const event = eventById(db, mark.chatId, id);
    if (!event || event.undone_at_ms !== null) return { kind: "stale" };
    if (event.actor_id !== mark.actorTelegramUserId) return { kind: "forbidden" };
    const state = readSprouting(db, mark.chatId);
    if (event.kind === "empty") {
      // A refill permanently closes undo, even if the refill itself was later undone.
      const refilled = db.prepare("SELECT 1 FROM sprout_events WHERE chat_id=? AND kind='transfer' AND id>?")
        .get(mark.chatId, id);
      if (state.stock?.id !== id || refilled) return { kind: "stale" };
      let previous = eventById(db, mark.chatId, event.previous_stock);
      while (previous && previous.undone_at_ms !== null) {
        previous = eventById(db, mark.chatId, previous.previous_stock);
      }
      db.prepare("UPDATE sprout_state SET stock_id=? WHERE chat_id=?").run(previous?.id ?? null, mark.chatId);
    } else if (state.lastBatch !== event.batch_id || state.stage?.id !== id) {
      return { kind: "stale" };
    } else if (event.kind === "start") {
      removePendingAction(db, sproutKey(mark.chatId));
      db.prepare("UPDATE sprout_batches SET active=0 WHERE id=?").run(event.batch_id);
      db.prepare("UPDATE sprout_state SET stage_id=NULL WHERE chat_id=?").run(mark.chatId);
    } else {
      const previous = eventById(db, mark.chatId, event.previous_stage);
      if (!previous || previous.batch_id !== event.batch_id) throw new Error("Missing previous stage");
      if (event.kind === "transfer") {
        db.prepare("UPDATE sprout_batches SET active=1 WHERE id=?").run(event.batch_id);
        db.prepare("UPDATE sprout_state SET stock_id=? WHERE chat_id=? AND stock_id=?")
          .run(event.previous_stock, mark.chatId, id);
      }
      db.prepare("UPDATE sprout_state SET stage_id=? WHERE chat_id=?").run(previous.id, mark.chatId);
      replaceAction(db, { ...timings[event.kind], kind: event.kind }, source(previous), String(id));
    }

    db.prepare("UPDATE sprout_events SET undone_at_ms=?, undone_by=? WHERE id=?")
      .run(Math.max(mark.nowMs, event.performed_at_ms), mark.actorTelegramUserId, id);
    return { kind: "undone", event: eventById(db, mark.chatId, id)! };
  }).immediate();
}

export function attachSproutConfirmation(db: SQLiteDatabase, event: SproutEvent, messageId: number) {
  const result = db.prepare(`UPDATE sprout_events SET confirmation_message_id=?
    WHERE chat_id=? AND id=? AND confirmation_message_id IS NULL`)
    .run(messageId, event.chat_id, event.id);
  if (!result.changes) throw new Error("Could not attach sprouting confirmation");
}
