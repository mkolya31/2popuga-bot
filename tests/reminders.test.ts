import { expect, it, vi } from "vitest";
import { openDatabase } from "../src/database/sqlite.js";
import { choose, createReminders, type Transport } from "../src/reminders.js";
import { type ActionKind, completeAction, pending, schedule } from "../src/scheduling.js";

const hour = 3600000;
const kind = {
  kind: "custom", intervalMs: 12 * hour, overdueAfterMs: 2 * hour, repeatEveryMs: 3 * hour,
  emoji: "🔎", buttonLabel: "OK", dueLabel: "Due", overdueLabel: "Late", completionLabel: "Done",
  complete: vi.fn(),
};
const kinds = new Map([[kind.kind, kind]]);
const source = { ownerKey: "a", sourceKey: "start", sourceAtMs: 0 };
const success = { chatId: -1, messageId: 1 };
function fixture() {
  const db = openDatabase(":memory:");
  const action = schedule(db, kind, source);
  const send = vi.fn<Transport["send"]>().mockResolvedValue(success);
  let time = action.dueAtMs;
  const start = () => createReminders(db, kinds, { send, edit: vi.fn() }, () => time);
  return { db, action, start, send, set: (t: number) => { time = t; } };
}

it("selects only the current level with independent policies", () => {
  const { db, action } = fixture();
  const last = { level: "overdue" as const, status: "sent", sent_at_ms: 14 * hour, ready_at_ms: 0, sequence: 1 };
  expect(choose(action, 11 * hour)).toBeUndefined();
  expect(choose(action, 12 * hour)?.level).toBe("due");
  expect(choose(action, 13 * hour, { ...last, level: "due" })).toBeUndefined();
  expect(choose(action, 14 * hour)?.level).toBe("overdue");
  expect(choose({ ...action, overdueAfterMs: 24 * hour }, 14 * hour)?.level).toBe("due");
  expect(choose({ ...action, repeatEveryMs: null }, 30 * hour, last)).toBeUndefined();
  expect(choose(action, 17 * hour, last)?.sequence).toBe(2);
  db.close();
});

it("deduplicates on restart and repeats from success without moving the deadline", async () => {
  const { db, action, start, send, set } = fixture();
  await start().check();
  const runtime = start();
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(1);
  set(14 * hour);
  send.mockImplementationOnce(async () => { set(15 * hour); return success; });
  await runtime.check();
  set(18 * hour - 1);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(2);
  set(18 * hour);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(3);
  expect(pending(db, "a")).toEqual(action);
  db.close();
});

it("coalesces a week offline independently for each owner", async () => {
  const { db, start, send, set } = fixture();
  for (const ownerKey of ["b", "c"]) schedule(db, kind, { ...source, ownerKey });
  set(168 * hour);
  await start().check();
  set(169 * hour);
  await start().check();
  expect(send.mock.calls.map(c => c[2])).toEqual(["overdue","overdue","overdue"]);
  db.close();
});

it("honours retry_after across a level change and supersedes failed yellow", async () => {
  const { db, start, send, set } = fixture();
  send.mockRejectedValueOnce({ parameters: { retry_after: 120 } });
  const runtime = start();
  set(14 * hour - 60000);
  await runtime.check();
  set(14 * hour);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(1);
  set(14 * hour + 60000);
  await runtime.check();
  expect(send.mock.calls[1]?.[2]).toBe("overdue");
  expect(db.prepare("SELECT status,sent_at_ms FROM action_notifications WHERE level='due'").get())
    .toEqual({ status: "superseded", sent_at_ms: null });
  db.close();
});

it("isolates blocked sends, recovers interrupted attempts and skips completed retries", async () => {
  const { db, start, send, action } = fixture();
  schedule(db, kind, { ...source, ownerKey: "b" });
  db.exec("INSERT INTO action_notifications(action_id,level,sequence,status) VALUES(1,'due',1,'sending')");
  send.mockRejectedValueOnce({ error_code: 403 });
  const runtime = start();
  await runtime.check();
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(2);
  send.mockRejectedValueOnce(new Error("timeout"));
  const restarted = start();
  await restarted.check();
  expect(send).toHaveBeenCalledTimes(3);
  completeAction(db, action.id, "mark", "A", 13 * hour);
  await restarted.check();
  expect(send).toHaveBeenCalledTimes(3);
  db.close();
});

it("supports two independent two-stage instances using actual marks", async () => {
  const db = openDatabase(":memory:");
  let time = 8 * hour;
  const send = vi.fn<Transport["send"]>().mockResolvedValue(success);
  const transfer: ActionKind<void> = {
    ...kind, kind: "transfer", repeatEveryMs: null,
    complete(action, mark) {
      completeAction(db, action.id, "end", mark.actorDisplayName, mark.nowMs);
    },
  };
  const soak: ActionKind<void> = {
    ...kind, kind: "soak",
    complete(action, mark) {
      db.transaction(() => {
        completeAction(db, action.id, "soaked", mark.actorDisplayName, mark.nowMs);
        schedule(db, transfer, {
          ownerKey: action.ownerKey, sourceKey: "soaked", sourceAtMs: mark.nowMs,
        });
      })();
    },
  };
  const registry = new Map([[soak.kind, soak], [transfer.kind, transfer]]);
  const runtime = createReminders(db, registry, { send, edit: vi.fn() }, () => time);
  const first = schedule(db, soak, { ...source, sourceAtMs: time });
  const second = schedule(db, soak, { ...source, sourceAtMs: time, ownerKey: "b" });
  await runtime.check();
  expect(send).not.toHaveBeenCalled();
  time = 20 * hour;
  await runtime.check();
  expect(send.mock.calls.map(([a,,level]) => [a.ownerKey,level])).toEqual([["a","due"],["b","due"]]);
  expect(pending(db, "a")).toEqual(first);
  time = 22 * hour;
  await runtime.streams.run("a", async () => {
    registry.get(first.kind)!.complete(first, {
      nowMs: time, actorDisplayName: "A", actorTelegramUserId: 42, actorUsername: null, chatId: -1,
    });
  });
  await runtime.check();
  expect(send.mock.calls[2]?.[0]).toEqual(second);
  expect(send.mock.calls[2]?.[2]).toBe("overdue");
  expect(pending(db, "b")).toEqual(second);
  expect(pending(db, "a")).toMatchObject({ kind: "transfer", dueAtMs: 34 * hour });
  time = 34 * hour;
  await runtime.check();
  expect(send.mock.calls.some(([a,,level]) => a.kind === "transfer" && level === "due")).toBe(true);
  db.close();
});
