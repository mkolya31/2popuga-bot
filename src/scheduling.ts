import type { SQLiteDatabase } from "./database/sqlite.js";

export interface Timing {
  intervalMs: number;
  overdueAfterMs: number;
  repeatEveryMs: number | null;
}

export interface Mark {
  actorDisplayName: string;
  actorTelegramUserId: number;
  actorUsername: string | null;
  chatId: number;
  nowMs: number;
}

export interface Action extends Timing {
  id: number;
  kind: string;
  ownerKey: string;
  sourceKey: string;
  sourceAtMs: number;
  dueAtMs: number;
  payload: string;
}

export interface ActionKind<Result> extends Timing {
  kind: string;
  emoji: string;
  buttonLabel: string;
  dueLabel: string;
  overdueLabel: string;
  completionLabel: string;
  complete(action: Action, mark: Mark): Result;
}

export function validateTiming(policy: Timing): void {
  const { intervalMs, overdueAfterMs, repeatEveryMs } = policy;
  const values = [intervalMs, overdueAfterMs];
  if (repeatEveryMs !== null) values.push(repeatEveryMs);
  if (values.some(value => !Number.isSafeInteger(value) || value <= 0)) {
    throw new RangeError("Expected positive safe integer intervals");
  }
}

const selectAction = `SELECT id, kind, owner_key AS ownerKey, source_key AS sourceKey,
  source_at_ms AS sourceAtMs, due_at_ms AS dueAtMs, interval_ms AS intervalMs,
  overdue_after_ms AS overdueAfterMs, repeat_every_ms AS repeatEveryMs, payload
  FROM scheduled_actions`;

export function pending(db: SQLiteDatabase, ownerKey: string): Action | undefined {
  return db.prepare<[string], Action>(selectAction + " WHERE owner_key=? AND state='pending'").get(ownerKey);
}

// Closed reminders still need to route stale clicks to the correct panel.
export function actionOwner(db: SQLiteDatabase, id: number) {
  return db.prepare<[number], { owner: string }>(
    "SELECT owner_key AS owner FROM scheduled_actions WHERE id=?",
  ).get(id)?.owner;
}

export function activeById(db: SQLiteDatabase, id: number): Action | undefined {
  return db.prepare<[number], Action>(selectAction + " WHERE id=? AND state='pending'").get(id);
}

type Source = Pick<Action, "ownerKey" | "sourceKey" | "sourceAtMs"> & { payload?: string };

export function schedule(db: SQLiteDatabase, policy: Timing & { kind: string },
  source: Source, restoredFrom: number | null = null): Action {
  validateTiming(policy);
  const due = source.sourceAtMs + policy.intervalMs;
  if (!Number.isSafeInteger(due)) throw new RangeError("Invalid deadline");
  const result = db.prepare(`INSERT INTO scheduled_actions
    (owner_key, kind, source_key, source_at_ms, due_at_ms, interval_ms, overdue_after_ms,
     repeat_every_ms, payload, restored_from) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(source.ownerKey, policy.kind, source.sourceKey, source.sourceAtMs, due,
      policy.intervalMs, policy.overdueAfterMs, policy.repeatEveryMs, source.payload ?? "null", restoredFrom);
  return activeById(db, Number(result.lastInsertRowid))!;
}

function closeNotifications(db: SQLiteDatabase, id: number) {
  db.prepare(`UPDATE action_notifications SET
    sync=CASE WHEN status='sent' THEN 'pending' ELSE sync END,
    status=CASE WHEN status='sent' THEN status ELSE 'superseded' END
    WHERE action_id=? AND sync!='unavailable'`).run(id);
}

export function completeAction(db: SQLiteDatabase, id: number, key: string, actor: string, at: number) {
  db.transaction(() => {
    const result = db.prepare(`UPDATE scheduled_actions SET state='completed',
      completed_at_ms=?, completed_by=?, completion_key=? WHERE id=? AND state='pending'`)
      .run(at, actor, key, id);
    if (!result.changes) throw new Error("Inactive action");
    closeNotifications(db, id);
  })();
}

export function removePendingAction(db: SQLiteDatabase, ownerKey: string) {
  db.transaction(() => {
    const current = pending(db, ownerKey);
    if (!current) return;
    db.prepare("UPDATE scheduled_actions SET state='superseded' WHERE id=?").run(current.id);
    closeNotifications(db, current.id);
  })();
}

export function replaceAction(db: SQLiteDatabase, policy: Timing & { kind: string },
  source: Source, undoKey?: string): Action {
  return db.transaction(() => {
    removePendingAction(db, source.ownerKey);
    const previous = undoKey === undefined ? undefined : db.prepare(`
      UPDATE scheduled_actions SET state='cancelled'
      WHERE owner_key=? AND state='completed' AND completion_key=? RETURNING id`)
      .pluck().get(source.ownerKey, undoKey) as number | undefined;
    if (previous !== undefined) closeNotifications(db, previous);
    return schedule(db, policy, source, previous);
  })();
}

export function applyTiming(db: SQLiteDatabase, action: Action, timing: Timing): Action {
  if (action.intervalMs !== timing.intervalMs || action.overdueAfterMs !== timing.overdueAfterMs) {
    return replaceAction(db, { ...timing, kind: action.kind }, action);
  }
  // Preserve the last successful send when changing only the repeat period.
  if (action.repeatEveryMs === timing.repeatEveryMs) return action;
  validateTiming(timing);
  db.prepare("UPDATE scheduled_actions SET repeat_every_ms=? WHERE id=? AND state='pending'")
    .run(timing.repeatEveryMs, action.id);
  return { ...action, repeatEveryMs: timing.repeatEveryMs };
}

export function actionState(action: Pick<Action, "dueAtMs" | "overdueAfterMs">, now: number) {
  if (now < action.dueAtMs) return "normal";
  return now - action.dueAtMs < action.overdueAfterMs ? "due" : "overdue";
}
