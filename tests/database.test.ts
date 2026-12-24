import { initializeRoutines } from "../src/care-service.js";
import { pending } from "../src/scheduling.js";
import { DAY_MS } from "../src/procedures.js";
import { migrations } from "../src/database/migrations.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase, type SQLiteDatabase } from "../src/database/sqlite.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function createDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "2popuga-database-"));
  temporaryDirectories.push(directory);
  return join(directory, "nested", "bot.sqlite");
}

function close(database: SQLiteDatabase): void {
  if (database.open) {
    database.close();
  }
}

describe("openDatabase", () => {
  it("creates parent directories and applies the initial schema", () => {
    const database = openDatabase(createDatabasePath());

    try {
      const tableNames = database
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .pluck()
        .all();

      expect(tableNames).toEqual([
        "action_notifications",
        "app_state",
        "care_events",
        "reminders",
        "scheduled_actions",
        "schema_migrations",
        "sprout_batches",
        "sprout_events",
        "sprout_state",
      ]);
      expect(
        database.prepare("SELECT version, name FROM schema_migrations").get(),
      ).toEqual({
        name: "initial_schema",
        version: 1,
      });
    } finally {
      close(database);
    }
  });

  it("enables foreign keys, WAL, and a busy timeout for file databases", () => {
    const database = openDatabase(createDatabasePath());

    try {
      expect(database.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(database.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(database.pragma("busy_timeout", { simple: true })).toBe(5000);
    } finally {
      close(database);
    }
  });

  it("can be reopened without applying a migration twice", () => {
    const databasePath = createDatabasePath();
    const firstConnection = openDatabase(databasePath);
    close(firstConnection);

    const secondConnection = openDatabase(databasePath);

    try {
      expect(
        secondConnection
          .prepare("SELECT COUNT(*) FROM schema_migrations")
          .pluck()
          .get(),
      ).toBe(3);
    } finally {
      close(secondConnection);
    }
  });

  it("rejects unsupported procedure codes", () => {
    const database = openDatabase(":memory:");

    try {
      expect(() =>
        database
          .prepare(
            `
              INSERT INTO care_events (
                procedure_code,
                performed_at_ms,
                actor_telegram_user_id,
                actor_display_name,
                confirmation_chat_id,
                created_at_ms
              ) VALUES (?, ?, ?, ?, ?, ?)
            `,
          )
          .run("unknown", 1_000, 42, "Maxim", -100, 1_000),
      ).toThrow();
    } finally {
      close(database);
    }
  });

  it("enforces that an event can only be undone by its author", () => {
    const database = openDatabase(":memory:");

    try {
      const result = database
        .prepare(
          `
            INSERT INTO care_events (
              procedure_code,
              performed_at_ms,
              actor_telegram_user_id,
              actor_display_name,
              confirmation_chat_id,
              created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?)
          `,
        )
        .run("water", 1_000, 42, "Maxim", -100, 1_000);

      expect(() =>
        database
          .prepare(
            `
              UPDATE care_events
              SET
                undone_at_ms = ?,
                undone_by_telegram_user_id = ?,
                undone_by_display_name = ?
              WHERE id = ?
            `,
          )
          .run(2_000, 7, "Another user", result.lastInsertRowid),
      ).toThrow();
    } finally {
      close(database);
    }
  });

  it("rejects a database migrated by a newer application", () => {
    const databasePath = createDatabasePath();
    const database = openDatabase(databasePath);
    close(database);

    const newerDatabase = new Database(databasePath);
    newerDatabase
      .prepare(
        "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)",
      )
      .run(4, "future_schema", Date.now());
    newerDatabase.close();

    expect(() => openDatabase(databasePath)).toThrow(
      "Database schema is newer than this application",
    );
  });
});

it("upgrades v1 once without rewriting any historical rows", () => {
  const path = join(mkdtempSync(join(tmpdir(), "care-")), "v1.db");
  temporaryDirectories.push(join(path, ".."));
  const old = new Database(path);
  old.exec(migrations[0]!.sql);
  old.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at_ms INTEGER);
    INSERT INTO schema_migrations VALUES(1,'initial_schema',1);
    INSERT INTO app_state VALUES(1,10,-100,5,1,1);
    INSERT INTO care_events VALUES
      (1,'water',20,42,'A',NULL,-100,2,20,NULL,NULL,NULL),
      (2,'water',30,42,'A',NULL,-100,3,30,31,42,'A');
    INSERT INTO reminders VALUES(1,'water','due',10,11,-100,1,20,'completed',1);
  `);
  const history = (db: SQLiteDatabase) => ["app_state", "care_events", "reminders"]
    .map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = history(old);
  old.close();
  let snapshot;
  for (let i = 0; i < 3; i++) {
    const db = openDatabase(path);
    initializeRoutines(db);
    const actions = ["water", "food", "tray"].map(code => pending(db, "routine:" + code));
    expect(actions.map(a => a?.dueAtMs)).toEqual([20 + DAY_MS, 10 + 2 * DAY_MS, 10 + DAY_MS]);
    snapshot ??= actions;
    expect(actions).toEqual(snapshot);
    expect(history(db)).toEqual(before);
    expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all()).toEqual([1, 2, 3]);
    db.close();
  }
});

it("preserves care history and pending actions when upgrading v2", () => {
  const path = join(mkdtempSync(join(tmpdir(), "care-")), "v2.db");
  temporaryDirectories.push(join(path, ".."));
  const old = new Database(path);
  old.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at_ms INTEGER)`);
  for (const migration of migrations.slice(0, 2)) {
    old.exec(migration.sql);
    old.prepare("INSERT INTO schema_migrations VALUES(?,?,1)").run(migration.version, migration.name);
  }
  old.exec(`
    INSERT INTO app_state VALUES(1,10,-100,5,1,1);
    INSERT INTO care_events VALUES(1,'food',20,42,'A',NULL,-100,2,20,NULL,NULL,NULL);
  `);
  initializeRoutines(old);
  const history = (db: SQLiteDatabase) => ["app_state", "care_events", "scheduled_actions"]
    .map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = history(old);
  old.close();
  const db = openDatabase(path);
  try {
    expect(history(db)).toEqual(before);
    const start = db.prepare("INSERT INTO sprout_batches(chat_id) VALUES(?)");
    start.run(-100);
    expect(() => start.run(-100)).toThrow(/UNIQUE/);
    start.run(-200);
    db.exec("UPDATE sprout_batches SET active=0 WHERE chat_id=-100");
    start.run(-100);
  } finally {
    db.close();
  }
});
