import { Streams } from "./streams.js";
import type { SQLiteDatabase } from "./database/sqlite.js";
import { actionState, activeById, type Action, type ActionKind } from "./scheduling.js";

type Level = "due" | "overdue";
interface Attempt {
  level: Level;
  sequence: number;
  sent_at_ms: number | null;
  ready_at_ms: number;
  status: string;
}

export function choose(action: Action, now: number, last?: Attempt) {
  const level = actionState(action, now);
  if (level === "normal") return;
  if (!last) return { level, sequence: 1 } as const;
  if (last.status === "sending" || last.status === "blocked" || last.ready_at_ms > now) return;
  if (last.level !== level) {
    if (level === "overdue") return { level, sequence: 1 } as const;
    return;
  }
  if (last.sent_at_ms === null) return { level, sequence: last.sequence } as const;
  if (level === "overdue" && action.repeatEveryMs !== null &&
      now - last.sent_at_ms >= action.repeatEveryMs) {
    return { level, sequence: last.sequence + 1 } as const;
  }
}

interface Message {
  rowid: number;
  kind: string;
  chat_id: number;
  message_id: number;
  completed_by: string | null;
  completed_at_ms: number | null;
  state: string;
}

export interface Transport {
  edit(message: Message, kind: ActionKind<unknown>): Promise<void>;
  send(action: Action, kind: ActionKind<unknown>, level: Level, now: number):
    Promise<{ chatId: number; messageId: number }>;
}

export function telegramFailure(error: unknown) {
  const failure = error as { error_code?: number; parameters?: { retry_after?: number }; description?: string };
  return {
    permanent: [400, 401, 403].includes(failure?.error_code ?? 0),
    delay: (failure?.parameters?.retry_after ?? 0) * 1000,
    unchanged: failure?.description?.includes("message is not modified"),
  };
}

export function createReminders(db: SQLiteDatabase, kinds: ReadonlyMap<string, ActionKind<unknown>>,
  transport: Transport, now: () => number, timeZone: string) {
  const clock = new Intl.DateTimeFormat("en", {
    timeZone, hour: "numeric", hourCycle: "h23", numberingSystem: "latn",
  });

  function canSend(at: number) {
    const hour = Number(clock.formatToParts(at).find(part => part.type === "hour")?.value);
    return hour >= 8 && hour < 23;
  }

  // Only one runtime owns this database. Re-evaluate interrupted attempts on startup.
  db.exec("UPDATE action_notifications SET status='retry' WHERE status IN ('sending','blocked')");

  const reserve = db.transaction((id: number, at: number) => {
    const action = activeById(db, id);
    if (!action) return;
    const kind = kinds.get(action.kind);
    if (!kind) throw new Error(`Unknown action kind: ${action.kind}`);
    const last = db.prepare<[number], Attempt>(`SELECT * FROM action_notifications
      WHERE action_id=? ORDER BY level DESC, sequence DESC LIMIT 1`).get(id);
    const attempt = choose(action, at, last);
    if (!attempt) return;
    if (attempt.level === "overdue") {
      db.prepare(`UPDATE action_notifications SET status='superseded'
        WHERE action_id=? AND level='due' AND status='retry'`).run(id);
    }
    db.prepare(`INSERT INTO action_notifications(action_id,level,sequence,status)
      VALUES(?,?,?,'sending') ON CONFLICT(action_id,level,sequence)
      DO UPDATE SET status='sending'`).run(id, attempt.level, attempt.sequence);
    return { action, kind, ...attempt };
  });

  async function deliver(id: number) {
    const at = now();
    if (!canSend(at)) return;
    const reservation = reserve(id, at);
    if (!reservation) return;
    const { action, kind, level, sequence } = reservation;
    const sendAt = now();
    if (!canSend(sendAt)) {
      db.prepare(`UPDATE action_notifications SET status='retry'
        WHERE action_id=? AND level=? AND sequence=?`).run(id, level, sequence);
      return;
    }
    let message;
    try {
      message = await transport.send(action, kind, level, sendAt);
    } catch (error) {
      const { permanent, delay } = telegramFailure(error);
      db.prepare(`UPDATE action_notifications SET status=?, ready_at_ms=?
        WHERE action_id=? AND level=? AND sequence=?`)
        .run(permanent ? "blocked" : "retry", now() + delay, id, level, sequence);
      console.warn(`Reminder ${id} delivery ${permanent ? "blocked" : "deferred"}`);
      return;
    }
    db.prepare(`UPDATE action_notifications SET status='sent', sent_at_ms=?, chat_id=?, message_id=?
      WHERE action_id=? AND level=? AND sequence=?`)
      .run(now(), message.chatId, message.messageId, id, level, sequence);
  }

  const streams = new Streams();

  async function sync(owner: string) {
    const messages = db.prepare<[string, number], Message>(`
      SELECT n.rowid, n.chat_id, n.message_id, a.kind, a.completed_by, a.completed_at_ms, a.state
      FROM action_notifications n JOIN scheduled_actions a ON a.id=n.action_id
      WHERE n.sync='pending' AND a.owner_key=? AND n.ready_at_ms<=?`).all(owner, now());
    for (const message of messages) {
      const kind = kinds.get(message.kind);
      if (!kind) {
        console.error(`Missing kind for message ${message.rowid}: ${message.kind}`);
        continue;
      }
      let status = "closed";
      let delay = 0;
      try {
        await transport.edit(message, kind);
      } catch (error) {
        const failure = telegramFailure(error);
        if (!failure.unchanged) {
          status = failure.permanent ? "unavailable" : "pending";
          delay = failure.delay;
          console.warn(`Reminder edit ${message.rowid}: ${status}`);
        }
      }
      db.prepare("UPDATE action_notifications SET sync=?, ready_at_ms=? WHERE rowid=?")
        .run(status, now() + delay, message.rowid);
    }
  }

  async function check() {
    const due = db.prepare<[number], { id: number; owner: string }>(`
      SELECT id, owner_key AS owner FROM scheduled_actions
      WHERE state='pending' AND due_at_ms<=?`).all(now());
    const edits = db.prepare<[number], { owner: string }>(`
      SELECT DISTINCT a.owner_key AS owner FROM scheduled_actions a
      JOIN action_notifications n ON n.action_id=a.id
      WHERE n.sync='pending' AND n.ready_at_ms<=?`).all(now());
    const owners = new Map<string, number | undefined>(edits.map(({ owner }) => [owner, undefined]));
    for (const { owner, id } of due) owners.set(owner, id);
    await Promise.all(Array.from(owners, ([owner, id]) => streams.run(owner, async () => {
      try {
        if (id !== undefined) await deliver(id);
      } catch (error) {
        console.error(`Failed to process action ${id}`, error);
      }
      try {
        await sync(owner);
      } catch (error) {
        console.error(`Failed to sync ${owner}`, error);
      }
    })));
  }

  return { check, streams, sync };
}
