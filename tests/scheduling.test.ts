import { openDatabase } from "../src/database/sqlite.js";
import { expect, it } from "vitest";
import { actionState, completeAction, pending, replaceAction, schedule, validateTiming } from "../src/scheduling.js";

const policy = { kind: "custom", intervalMs: 12, overdueAfterMs: 2, repeatEveryMs: 3 };

it("accepts independent intervals and disabled repeats", () => {
  validateTiming(policy);
  validateTiming({ ...policy, intervalMs: 24, repeatEveryMs: null });
  for (const key of ["intervalMs", "overdueAfterMs", "repeatEveryMs"]) {
    for (const value of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => validateTiming({ ...policy, [key]: value })).toThrow(RangeError);
    }
  }
});

it("isolates streams and restores the same deadline under a fresh identity", () => {
  const db = openDatabase(":memory:");
  const source = { ownerKey: "a", sourceKey: "start", sourceAtMs: 8 };
  const first = schedule(db, policy, source);
  const other = schedule(db, policy, { ...source, ownerKey: "b" });
  expect(() => schedule(db, policy, source)).toThrow();
  expect(() => replaceAction(db, { ...policy, intervalMs: 0 }, source)).toThrow();
  expect(pending(db, "a")).toEqual(first);
  completeAction(db, first.id, "done", "A", 22);
  const next = schedule(db, policy, { ...source, sourceKey: "done", sourceAtMs: 22 });
  expect(next.dueAtMs).toBe(34);
  const restored = replaceAction(db, policy, source, "done");
  expect(restored.dueAtMs).toBe(20);
  expect(restored.id).toBeGreaterThan(next.id);
  expect(pending(db, "b")).toEqual(other);
  expect(() => completeAction(db, first.id, "again", "B", 23)).toThrow();
  db.close();
});

it("includes the exact due and overdue boundaries", () => {
  const action = { ...policy, dueAtMs: 20 };
  expect([19,20,21,22].map(t => actionState(action,t))).toEqual(["normal","due","due","overdue"]);
});
