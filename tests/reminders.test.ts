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
function fixture(repeatEveryMs = kind.repeatEveryMs) {
  const db = openDatabase(":memory:");
  const action = schedule(db, { ...kind, repeatEveryMs }, source);
  const send = vi.fn<Transport["send"]>().mockResolvedValue(success);
  let time = action.dueAtMs;
  const start = (timeZone = "UTC") =>
    createReminders(db, kinds, { send, edit: vi.fn() }, () => time, timeZone);
  return { db, action, start, send, set: (t: number) => { time = t; } };
}

it.each([
  ["07:59", "UTC", 0],
  ["08:00", "UTC", 1],
  ["22:59", "UTC", 1],
  ["23:00", "UTC", 0],
  ["00:00", "UTC", 0],
  ["22:59", "Europe/Moscow", 0],
] as const)("checks %s UTC in %s", async (utc, zone, count) => {
  const { db, start, send, set } = fixture();
  set(Date.parse(`1970-01-02T${utc}:00Z`));
  await start(zone).check();
  expect(send).toHaveBeenCalledTimes(count);
  db.close();
});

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

it("checks the clock after waiting in the owner stream at 23:00", async () => {
  const { db, start, send, set } = fixture();
  const runtime = start();
  set(23 * hour - 60000);
  const gate = Promise.withResolvers<void>();
  const busy = runtime.streams.run("a", () => gate.promise);
  const checking = runtime.check();
  set(23 * hour);
  gate.resolve();
  await Promise.all([busy, checking]);
  expect(send).not.toHaveBeenCalled();
  expect(db.prepare("SELECT * FROM action_notifications").all()).toEqual([]);
  set(32 * hour);
  await runtime.check();
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(1);
  db.close();
});

it("releases a reservation that crosses 23:00 and reuses its sequence", async () => {
  const { db, send } = fixture();
  const sending = db.prepare("SELECT 1 FROM action_notifications WHERE status='sending'");
  let time = 23 * hour - 60000;
  const runtime = createReminders(db, kinds, { send, edit: vi.fn() }, () => {
    if (sending.get()) time = Math.max(time, 23 * hour);
    return time;
  }, "UTC");
  await runtime.check();
  expect(send).not.toHaveBeenCalled();
  const attempts = db.prepare("SELECT status, sequence, sent_at_ms FROM action_notifications");
  expect(attempts.all()).toEqual([{ status: "retry", sequence: 1, sent_at_ms: null }]);
  time = 32 * hour;
  await runtime.check();
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(1);
  expect(attempts.all()).toEqual([{ status: "sent", sequence: 1, sent_at_ms: time }]);
  db.close();
});

it("reevaluates independent actions after a night restart", async () => {
  const { db, start, send, set, action } = fixture(24 * hour);
  const red = schedule(db, kind, { ...source, ownerKey: "b", sourceAtMs: 11 * hour });
  const yellow = schedule(db, kind, { ...source, ownerKey: "c", sourceAtMs: 19 * hour });
  set(22 * hour);
  const runtime = start();
  await runtime.check();
  expect(send).toHaveBeenCalledWith(action, kind, "overdue", 22 * hour);
  set(23 * hour);
  await runtime.check();
  set(26 * hour);
  const restarted = start();
  await restarted.check();
  set(32 * hour - 1);
  await restarted.check();
  expect(send).toHaveBeenCalledTimes(1);
  set(32 * hour);
  await restarted.check();
  expect(send).toHaveBeenCalledWith(red, kind, "overdue", 32 * hour);
  expect(send).toHaveBeenCalledWith(yellow, kind, "due", 32 * hour);
  await restarted.check();
  await start().check();
  expect(send).toHaveBeenCalledTimes(3);
  db.close();
});

it("coalesces overnight repeats and counts from morning success", async () => {
  const { db, start, send, set } = fixture();
  const runtime = start();
  for (const at of [22, 25, 28, 31]) {
    set(at * hour);
    await runtime.check();
  }
  expect(send).toHaveBeenCalledTimes(1);
  set(32 * hour);
  send.mockImplementationOnce(async () => { set(32 * hour + 60000); return success; });
  await runtime.check();
  set(35 * hour);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(2);
  set(35 * hour + 60000);
  await runtime.check();
  expect(send.mock.calls.map(call => call[2])).toEqual(["overdue", "overdue", "overdue"]);
  db.close();
});

it("respects retry_after overnight until 08:05", async () => {
  const { db, start, send, set } = fixture();
  set(23 * hour - 60000);
  send.mockRejectedValueOnce({ parameters: { retry_after: (9 * 60 + 6) * 60 } });
  await start().check();
  set(32 * hour);
  const runtime = start();
  await runtime.check();
  set(32 * hour + 5 * 60000 - 1);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(1);
  set(32 * hour + 5 * 60000);
  await runtime.check();
  expect(send).toHaveBeenCalledTimes(2);
  db.close();
});

it("coalesces a week offline independently for each owner", async () => {
  const { db, start, send, set } = fixture();
  for (const ownerKey of ["b", "c"]) schedule(db, kind, { ...source, ownerKey });
  set((7 * 24 + 12) * hour);
  await start().check();
  set((7 * 24 + 13) * hour);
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
  const runtime = createReminders(db, registry, { send, edit: vi.fn() }, () => time, "UTC");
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
