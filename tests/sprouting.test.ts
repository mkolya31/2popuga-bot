import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openDatabase, type SQLiteDatabase } from "../src/database/sqlite.js";
import { createReminders, type Transport } from "../src/reminders.js";
import { getProcedureStatuses, initializeRoutines } from "../src/care-service.js";
import { ensureAppState } from "../src/database/app-state.js";
import { schedule } from "../src/scheduling.js";
import {
  completeSprouting, drain, emptyContainer, initializeSprouting, transfer, readSprouting, sproutKey, sproutKinds, startSoaking, undoSprouting,
} from "../src/sprouting.js";

const chat = -100;
let db: SQLiteDatabase;
const state = () => readSprouting(db, chat);

beforeEach(() => { db = openDatabase(":memory:"); });
afterEach(() => { db.close(); });

it("reschedules an active batch from each actual mark and preserves the batch on restart", () => {
  const timings = {
    drain: { intervalMs: 8 * hour, overdueAfterMs: hour, repeatEveryMs: null },
    transfer: { intervalMs: 16 * hour, overdueAfterMs: 3 * hour, repeatEveryMs: hour },
  };
  initializeSprouting(db, chat, timings);
  expect(state().hasHistory).toBe(false);
  startSoaking(db, 0, mark(1));
  const first = state().action!;
  initializeSprouting(db, chat, timings);
  expect(state().action).toMatchObject({ ...timings.drain, dueAtMs: 9 * hour, payload: first.payload });
  expect(completeSprouting(db, first, mark(10)).kind).toBe("stale");
  completeSprouting(db, state().action!, mark(10));
  initializeSprouting(db, chat, timings);
  const next = state().action!;
  expect(next).toMatchObject({ ...timings.transfer, dueAtMs: 26 * hour, payload: first.payload });
  initializeSprouting(db, chat, timings);
  expect(state().action).toEqual(next);
  expect(completeSprouting(db, next, mark(26)).kind).toBe("sprouted");
});

it("opens without creating state or scheduling anything", () => {
  expect(state()).toEqual({
    hasHistory: false, lastBatch: 0, startVersion: 0, available: false,
    stock: undefined, stage: undefined, action: undefined,
  });
  expect(db.prepare("SELECT * FROM sprout_state").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM scheduled_actions").all()).toEqual([]);
});

it("recovers the previous supply and the current batch after reopening SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "sprout-"));
  const path = join(dir, "sprout.db");
  db.close();
  try {
    db = openDatabase(path);
    fill();
    startSoaking(db, state().startVersion, mark(10, 43));
    const before = state();
    db.close();
    db = openDatabase(path);
    expect(state()).toEqual(before);
    expect(state()).toMatchObject({
      hasHistory: true, available: true, lastBatch: 2,
      stage: { kind: "start", actor_name: "B" }, stock: { kind: "transfer", actor_name: "A" },
    });
    expect(readSprouting(db, -200).hasHistory).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const hour = 3_600_000;
function delivery() {
  let time = 0;
  const success = { chatId: chat, messageId: 10 };
  const send = vi.fn<Transport["send"]>().mockResolvedValue(success);
  const edit = vi.fn<Transport["edit"]>();
  const restart = () => createReminders(db, sproutKinds(db), { send, edit }, () => time);
  const runtime = restart();
  return {
    send, edit, restart, success,
    set: (at: number) => { time = at; },
    check: async (at: number) => { time = at; await runtime.check(); },
    levels: () => send.mock.calls.map(call => call[2]),
  };
}

for (const policy of [drain, transfer]) {
  const source = { ownerKey: sproutKey(chat), sourceKey: "1", sourceAtMs: 8 * hour };

  it(`sends ${policy.kind} at +12h, +14h and two hours from successful delivery`, async () => {
    const action = schedule(db, policy, source);
    const clock = delivery();
    await clock.check(20 * hour - 1);
    expect(clock.levels()).toEqual([]);
    await clock.check(20 * hour);
    await clock.check(22 * hour - 1);
    expect(clock.levels()).toEqual(["due"]);
    clock.send.mockImplementationOnce(async () => { clock.set(23 * hour); return clock.success; });
    await clock.check(22 * hour);
    await clock.check(25 * hour - 1);
    expect(clock.levels()).toEqual(["due", "overdue"]);
    await clock.check(25 * hour);
    expect(clock.levels()).toEqual(["due", "overdue", "overdue"]);
    expect(state().action).toEqual(action);
  });

  it(`coalesces missed ${policy.kind} messages after 19 hours offline`, async () => {
    const action = schedule(db, policy, source);
    const clock = delivery();
    clock.set(27 * hour);
    await clock.restart().check();
    await clock.restart().check();
    await clock.check(29 * hour - 1);
    expect(clock.levels()).toEqual(["overdue"]);
    await clock.check(29 * hour);
    expect(clock.levels()).toEqual(["overdue", "overdue"]);
    expect(state().action).toEqual(action);
  });
}

function mark(hours: number, user = 42) {
  return {
    chatId: chat, actorTelegramUserId: user, actorUsername: null,
    actorDisplayName: user === 42 ? "A" : "B", nowMs: Math.round(hours * hour),
  };
}
const start = (at = 8) => startSoaking(db, state().startVersion, mark(at));
const advance = (at: number) => completeSprouting(db, state().action!, mark(at));

it.each([[9, 21], [22, 34]])("uses the actual drain time at %i:00", (at, deadline) => {
  expect(start().kind).toBe("sprouted");
  const original = state().action!;
  expect(original).toMatchObject({ kind: "drain", sourceAtMs: 8 * hour, dueAtMs: 20 * hour });
  expect(startSoaking(db, 0, mark(9, 43)).kind).toBe("stale");
  expect(state().action).toEqual(original);
  expect(advance(at).kind).toBe("sprouted");
  const after = state();
  expect(after.action).toMatchObject({ kind: "transfer", sourceAtMs: at * hour, dueAtMs: deadline * hour });
  expect(completeSprouting(db, original, mark(at + 1, 43)).kind).toBe("stale");
  expect(state()).toEqual(after);
  expect(db.prepare("SELECT * FROM sprout_events").all()).toHaveLength(2);
});

it("rolls back the mark and completion if scheduling fails", () => {
  start();
  const before = state();
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON scheduled_actions
    BEGIN SELECT RAISE(ABORT, 'no schedule'); END`);
  expect(() => advance(9)).toThrow("no schedule");
  expect(state()).toEqual(before);
  expect(db.prepare("SELECT * FROM sprout_events").all()).toHaveLength(1);
});

function fill() {
  start();
  advance(9);
  advance(9 + 1 / 60);
  return state().stock!;
}

it("transfers at 09:01 even with leftovers, without recording regular care", () => {
  ensureAppState(db, "Europe/Moscow", Date.UTC(2026, 6, 1));
  initializeRoutines(db);
  const food = () => getProcedureStatuses(db, 10 * hour).find(p => p.procedureCode === "food");
  const before = food();
  const first = fill();
  expect(first).toMatchObject({ kind: "transfer", performed_at_ms: 9 * hour + 60_000 });
  expect(state()).toMatchObject({ available: true, action: undefined });
  start(10);
  expect(state().stock).toEqual(first);
  advance(11);
  advance(12);
  expect(state()).toMatchObject({
    action: undefined, available: true, stock: { kind: "transfer", previous_stock: first.id },
  });
  expect(state().stock?.id).not.toBe(first.id);
  expect(food()).toEqual(before);
  expect(db.prepare("SELECT * FROM care_events").all()).toEqual([]);
});

it("empties between batches without reminders and rejects an old source after refill", async () => {
  const first = fill();
  const clock = delivery();
  expect(emptyContainer(db, first.id, mark(10, 43)).kind).toBe("sprouted");
  expect(state()).toMatchObject({
    available: false, action: undefined, stock: { kind: "empty", actor_name: "B", performed_at_ms: 10 * hour },
  });
  expect(emptyContainer(db, first.id, mark(11)).kind).toBe("stale");
  await clock.check(100 * hour);
  expect(clock.levels()).toEqual([]);
  start(101);
  advance(102);
  advance(103);
  const after = state();
  expect(emptyContainer(db, first.id, mark(104)).kind).toBe("stale");
  expect(state()).toEqual(after);
});

it.each(["start", "drain"])("preserves the %s timer and sent reminders on depletion", async stage => {
  const stock = fill();
  start(10);
  if (stage === "drain") advance(11);
  const before = state();
  const clock = delivery();
  const red = before.action!.dueAtMs + 2 * hour;
  await clock.check(red);
  expect(emptyContainer(db, stock.id, mark(red / hour + 1)).kind).toBe("sprouted");
  expect(state()).toMatchObject({ action: before.action, stage: before.stage, available: false });
  await clock.check(red + 2 * hour - 1);
  expect(clock.levels()).toEqual(["overdue"]);
  await clock.check(red + 2 * hour);
  expect(clock.levels()).toEqual(["overdue", "overdue"]);
});

const undo = (id: number, at: number, user = 42) => undoSprouting(db, id, mark(at, user));

it("withdraws a started batch and closes its messages without touching stock", async () => {
  const previous = fill();
  start(10);
  const action = state().action!;
  const clock = delivery();
  await clock.check(22 * hour);
  await clock.check(24 * hour);
  expect(undo(state().stage!.id, 25).kind).toBe("undone");
  expect(state()).toMatchObject({ stage: undefined, action: undefined, stock: previous });
  await clock.check(50 * hour);
  expect(clock.levels()).toEqual(["due", "overdue"]);
  expect(clock.edit).toHaveBeenCalledTimes(2);
  expect(completeSprouting(db, action, mark(50)).kind).toBe("stale");
  expect(start(51).kind).toBe("sprouted");
});

for (const kind of ["drain", "transfer"]) {
  it.each([10, 20, 23])(`restores ${kind} with its original deadline at undo hour %i`, async at => {
    start();
    if (kind === "transfer") advance(8);
    const previous = state();
    const clock = delivery();
    if (at === 23) await clock.check(20 * hour);
    advance(at === 23 ? 21 : 9);
    const oldNext = state().action;
    expect(undo(state().stage!.id, at).kind).toBe("undone");
    const restored = state();
    expect(restored.stage).toEqual(previous.stage);
    expect(restored.stock).toEqual(previous.stock);
    expect(restored.action).toMatchObject({ kind, sourceAtMs: 8 * hour, dueAtMs: 20 * hour });
    expect(restored.action?.id).not.toBe(previous.action!.id);
    expect(completeSprouting(db, previous.action!, mark(at)).kind).toBe("stale");
    if (oldNext) expect(completeSprouting(db, oldNext, mark(at)).kind).toBe("stale");
    clock.send.mockClear();
    await clock.check(at * hour);
    await clock.check(at * hour);
    expect(clock.levels()).toEqual(at === 10 ? [] : [at === 20 ? "due" : "overdue"]);
    if (at === 10) {
      await clock.check(20 * hour);
      expect(clock.levels()).toEqual(["due"]);
    }
  });
}

it("undoes depletion across stage changes without restarting reminders", async () => {
  const stock = fill();
  start(10);
  emptyContainer(db, stock.id, mark(11, 43));
  const empty = state().stock!;
  advance(12);
  const before = state();
  const clock = delivery();
  await clock.check(26 * hour);
  expect(undo(empty.id, 27, 43).kind).toBe("undone");
  expect(state()).toMatchObject({ stock, stage: before.stage, action: before.action });
  await clock.check(28 * hour - 1);
  expect(clock.levels()).toEqual(["overdue"]);
  await clock.check(28 * hour);
  expect(clock.levels()).toEqual(["overdue", "overdue"]);
});

it("a new transfer permanently closes the previous empty mark", () => {
  const first = fill();
  emptyContainer(db, first.id, mark(10));
  const empty = state().stock!;
  start(11);
  advance(12);
  advance(13);
  const refill = state().stock!;
  expect(undo(empty.id, 14).kind).toBe("stale");
  expect(state().stock).toEqual(refill);
  undo(refill.id, 15);
  expect(state().stock).toEqual(empty);
  expect(undo(empty.id, 16).kind).toBe("stale");
});

it.each([true, false])("restores the old supply in either undo order, empty first = %s", emptyFirst => {
  const first = fill();
  start(10);
  advance(11);
  advance(12);
  const refill = state().stock!;
  emptyContainer(db, refill.id, mark(13));
  const empty = state().stock!;
  expect(undo(emptyFirst ? empty.id : refill.id, 14).kind).toBe("undone");
  expect(state().stock).toEqual(emptyFirst ? refill : empty);
  expect(undo(emptyFirst ? refill.id : empty.id, 15).kind).toBe("undone");
  expect(state().stock).toEqual(first);
  expect(state().action).toMatchObject({ kind: "transfer", dueAtMs: 23 * hour });
});

it("skips the cancelled transfer when there was never any earlier stock", () => {
  const first = fill();
  emptyContainer(db, first.id, mark(10));
  const empty = state().stock!;
  undo(first.id, 11);
  undo(empty.id, 12);
  expect(state().stock).toBeUndefined();
});

it("rejects foreign, out-of-order and repeated undo, retaining the audit trail", () => {
  start();
  const soaking = state().stage!;
  advance(10);
  const before = state();
  const drained = before.stage!;
  expect(undo(soaking.id, 11).kind).toBe("stale");
  expect(undo(drained.id, 11, 43).kind).toBe("forbidden");
  expect(undoSprouting(db, drained.id, { ...mark(11), chatId: -200 }).kind).toBe("stale");
  expect(state()).toEqual(before);
  expect(undo(drained.id, 1000).kind).toBe("undone");
  const restored = state();
  expect(undo(drained.id, 1001).kind).toBe("stale");
  expect(state()).toEqual(restored);
  expect(undo(soaking.id, 1002).kind).toBe("undone");
  expect(state().hasHistory).toBe(true);
  expect(db.prepare("SELECT id, undone_by, undone_at_ms FROM sprout_events ORDER BY id").all()).toEqual([
    { id: soaking.id, undone_by: 42, undone_at_ms: 1002 * hour },
    { id: drained.id, undone_by: 42, undone_at_ms: 1000 * hour },
  ]);
});

it("starting another batch permanently invalidates the previous batch's undo", () => {
  const previous = fill();
  start(10);
  expect(undo(previous.id, 11).kind).toBe("stale");
  expect(undo(state().stage!.id, 12).kind).toBe("undone");
  const after = state();
  expect(undo(previous.id, 13).kind).toBe("stale");
  expect(state()).toEqual(after);
  expect(startSoaking(db, previous.id, mark(14)).kind).toBe("stale");
});
