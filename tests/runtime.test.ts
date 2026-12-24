/// <reference lib="es2024.promise" />
import request from "supertest";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/database/sqlite.js";
import { startApplication, startChecks } from "../src/runtime.js";

const config = { ...loadConfig({
  BOT_TOKEN: "123456:test-token", ALLOWED_CHAT_ID: "-100",
  WEBHOOK_BASE_URL: "https://example.com", WEBHOOK_SECRET: "a".repeat(40),
}), port: 0 };

it("runs immediately, skips overlapping minute ticks and drains the final check", async () => {
  const gate = Promise.withResolvers<void>();
  const check = vi.fn(async () => gate.promise);
  let tick!: () => void;
  const stop = startChecks(check, (expression, run) => {
    expect(expression).toBe("* * * * *");
    tick = run;
    return { stop: vi.fn() };
  });
  tick();
  expect(check).toHaveBeenCalledTimes(1);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  tick();
  await stop();
  tick();
  expect(check).toHaveBeenCalledTimes(2);
});

it("drains both a webhook and a running check before closing SQLite", async () => {
  const db = openDatabase(":memory:");
  const checking = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const order: string[] = [];
  const app = await startApplication(config, db, () => ({
    async initialize() { order.push("initialized"); },
    async check() {
      order.push("check");
      await checking.promise;
      db.exec("SELECT 1");
      order.push("checked");
    },
    async webhookHandler(_req, res) {
      res.sendStatus(200);
      entered.resolve();
      await finish.promise;
      db.exec("SELECT 1");
      order.push("handled");
    },
  }), () => ({ stop() { order.push("stop"); } }));
  await request(app.server).post(config.webhook.path).send({}).expect(200);
  await entered.promise;
  const closing = app.shutdown();
  expect(db.open).toBe(true);
  checking.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(db.open).toBe(true);
  finish.resolve();
  await closing;
  expect(order).toEqual(["initialized","check","stop","checked","handled"]);
  expect(db.open).toBe(false);
});

it("cleans up on failed initialization without starting the timer", async () => {
  const db = openDatabase(":memory:");
  const timer = vi.fn();
  await expect(startApplication(config, db, () => ({
    async initialize() { throw new Error("init failed"); },
    check: vi.fn(), webhookHandler: vi.fn(),
  }), timer)).rejects.toThrow("init failed");
  expect(timer).not.toHaveBeenCalled();
  expect(db.open).toBe(false);
});
