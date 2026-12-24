import { once } from "node:events";
import type { Server } from "node:http";
import { schedule } from "node-cron";
import { createApp } from "./app.js";
import { createBotRuntime } from "./bot.js";
import type { AppConfig } from "./config.js";
import { ensureAppState } from "./database/app-state.js";
import type { SQLiteDatabase } from "./database/sqlite.js";

type Timer = (expression: string, tick: () => void) => { stop(): void | Promise<void> };

export function startChecks(check: () => Promise<void>, timer: Timer = schedule) {
  let current: Promise<void> | undefined;
  let stopped = false;
  function tick() {
    if (stopped || current) return;
    current = check()
      .catch(error => console.error("Reminder check failed", error))
      .finally(() => { current = undefined; });
  }
  const task = timer("* * * * *", tick);
  tick();
  return async () => {
    stopped = true;
    try {
      await task.stop();
    } finally {
      await current;
    }
  };
}

export async function startApplication(config: AppConfig, db: SQLiteDatabase,
  build = createBotRuntime, timer: Timer = schedule) {
  const state = { ready: false };
  const handlers = new Set<Promise<unknown>>();
  let server: Server | undefined;
  let stopChecks: (() => Promise<void>) | undefined;

  async function shutdown() {
    state.ready = false;
    const draining = stopChecks?.();
    const closing = new Promise<void>((resolve, reject) => {
      if (!server?.listening) return resolve();
      server.close(error => error ? reject(error) : resolve());
    });
    const results = await Promise.allSettled([closing, draining, ...handlers]);
    db.close();
    for (const result of results.slice(0, 2)) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  try {
    ensureAppState(db, config.timeZone);
    const runtime = build(config, db);
    const app = createApp({
      state,
      webhookPath: config.webhook.path,
      async webhookHandler(req, res, next) {
        if (!state.ready) {
          res.sendStatus(503);
          return;
        }
        // A client may disconnect before grammY finishes updating SQLite.
        const work = Promise.resolve(runtime.webhookHandler(req, res, next));
        handlers.add(work);
        try {
          await work;
        } finally {
          handlers.delete(work);
        }
      },
    });
    server = app.listen(config.port);
    await once(server, "listening");
    await runtime.initialize();
    stopChecks = startChecks(runtime.check, timer);
    state.ready = true;
    return { shutdown, server };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
