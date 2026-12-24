export interface Migration {
  name: string;
  sql: string;
  version: number;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
      CREATE TABLE app_state (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        initial_baseline_at_ms INTEGER NOT NULL CHECK (initial_baseline_at_ms >= 0),
        panel_chat_id INTEGER,
        panel_message_id INTEGER CHECK (panel_message_id IS NULL OR panel_message_id > 0),
        created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
        updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
        CHECK (
          (panel_chat_id IS NULL AND panel_message_id IS NULL)
          OR
          (panel_chat_id IS NOT NULL AND panel_message_id IS NOT NULL)
        )
      ) STRICT;

      CREATE TABLE care_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        procedure_code TEXT NOT NULL CHECK (procedure_code IN ('water', 'food', 'tray')),
        performed_at_ms INTEGER NOT NULL CHECK (performed_at_ms >= 0),
        actor_telegram_user_id INTEGER NOT NULL CHECK (actor_telegram_user_id > 0),
        actor_display_name TEXT NOT NULL CHECK (length(actor_display_name) > 0),
        actor_username TEXT CHECK (actor_username IS NULL OR length(actor_username) > 0),
        confirmation_chat_id INTEGER NOT NULL,
        confirmation_message_id INTEGER CHECK (
          confirmation_message_id IS NULL OR confirmation_message_id > 0
        ),
        created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= performed_at_ms),
        undone_at_ms INTEGER CHECK (
          undone_at_ms IS NULL OR undone_at_ms >= performed_at_ms
        ),
        undone_by_telegram_user_id INTEGER,
        undone_by_display_name TEXT,
        CHECK (
          (
            undone_at_ms IS NULL
            AND undone_by_telegram_user_id IS NULL
            AND undone_by_display_name IS NULL
          )
          OR
          (
            undone_at_ms IS NOT NULL
            AND undone_by_telegram_user_id = actor_telegram_user_id
            AND length(undone_by_display_name) > 0
          )
        )
      ) STRICT;

      CREATE INDEX idx_care_events_active_by_procedure
        ON care_events (procedure_code, performed_at_ms DESC, id DESC)
        WHERE undone_at_ms IS NULL;

      CREATE TABLE reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        procedure_code TEXT NOT NULL CHECK (procedure_code IN ('water', 'food', 'tray')),
        level TEXT NOT NULL CHECK (level IN ('due', 'overdue')),
        scheduled_for_ms INTEGER NOT NULL CHECK (scheduled_for_ms >= 0),
        sent_at_ms INTEGER NOT NULL CHECK (sent_at_ms >= scheduled_for_ms),
        telegram_chat_id INTEGER NOT NULL,
        telegram_message_id INTEGER NOT NULL CHECK (telegram_message_id > 0),
        closed_at_ms INTEGER CHECK (closed_at_ms IS NULL OR closed_at_ms >= sent_at_ms),
        closed_reason TEXT CHECK (
          closed_reason IS NULL OR closed_reason IN ('completed', 'superseded')
        ),
        closed_by_event_id INTEGER REFERENCES care_events(id),
        CHECK (
          (
            closed_at_ms IS NULL
            AND closed_reason IS NULL
            AND closed_by_event_id IS NULL
          )
          OR
          (
            closed_at_ms IS NOT NULL
            AND (
              (closed_reason = 'completed' AND closed_by_event_id IS NOT NULL)
              OR
              (closed_reason = 'superseded' AND closed_by_event_id IS NULL)
            )
          )
        ),
        UNIQUE (procedure_code, level, scheduled_for_ms)
      ) STRICT;

      CREATE INDEX idx_reminders_open_by_procedure
        ON reminders (procedure_code, sent_at_ms DESC, id DESC)
        WHERE closed_at_ms IS NULL;
    `,
  },
  {
    version: 2,
    name: "care_scheduling",
    sql: `
      CREATE TABLE scheduled_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_at_ms INTEGER NOT NULL,
        due_at_ms INTEGER NOT NULL CHECK (due_at_ms = source_at_ms + interval_ms),
        interval_ms INTEGER NOT NULL CHECK (interval_ms > 0),
        overdue_after_ms INTEGER NOT NULL CHECK (overdue_after_ms > 0),
        repeat_every_ms INTEGER CHECK (repeat_every_ms > 0),
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending','completed','superseded','cancelled')),
        completed_at_ms INTEGER,
        completed_by TEXT,
        completion_key TEXT,
        restored_from INTEGER REFERENCES scheduled_actions(id),
        CHECK (state != 'completed' OR
          (completed_at_ms IS NOT NULL AND completed_by IS NOT NULL AND completion_key IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX pending_owner ON scheduled_actions(owner_key) WHERE state='pending';
      CREATE INDEX pending_deadline ON scheduled_actions(due_at_ms) WHERE state='pending';
      CREATE INDEX completed_source ON scheduled_actions(owner_key, completion_key);

      CREATE TABLE action_notifications (
        action_id INTEGER NOT NULL REFERENCES scheduled_actions(id),
        level TEXT NOT NULL CHECK (level IN ('due','overdue')),
        sequence INTEGER NOT NULL CHECK (sequence > 0 AND (level='overdue' OR sequence=1)),
        status TEXT NOT NULL CHECK (status IN ('sending','retry','blocked','sent','superseded')),
        ready_at_ms INTEGER NOT NULL DEFAULT 0,
        sent_at_ms INTEGER,
        chat_id INTEGER,
        message_id INTEGER CHECK (message_id > 0),
        sync TEXT NOT NULL DEFAULT 'open' CHECK (sync IN ('open','pending','closed','unavailable')),
        PRIMARY KEY(action_id, level, sequence),
        CHECK (status != 'sent' OR
          (sent_at_ms IS NOT NULL AND chat_id IS NOT NULL AND message_id IS NOT NULL))
      ) STRICT;
      CREATE INDEX pending_sync ON action_notifications(action_id) WHERE sync='pending';
    `,
  },
  {
    version: 3,
    name: "feed_sprouting",
    sql: `
      CREATE TABLE sprout_batches (
        id INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
      ) STRICT;
      CREATE UNIQUE INDEX one_active_batch ON sprout_batches(chat_id) WHERE active=1;

      CREATE TABLE sprout_events (
        id INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        batch_id INTEGER NOT NULL REFERENCES sprout_batches(id),
        kind TEXT NOT NULL CHECK (kind IN ('start','drain','transfer','empty')),
        performed_at_ms INTEGER NOT NULL CHECK (performed_at_ms >= 0),
        actor_id INTEGER NOT NULL CHECK (actor_id > 0),
        actor_name TEXT NOT NULL CHECK (length(actor_name) > 0),
        actor_username TEXT,
        previous_stage INTEGER REFERENCES sprout_events(id),
        previous_stock INTEGER REFERENCES sprout_events(id),
        confirmation_message_id INTEGER CHECK (confirmation_message_id > 0),
        undone_at_ms INTEGER CHECK (undone_at_ms >= performed_at_ms),
        undone_by INTEGER,
        CHECK ((undone_at_ms IS NULL AND undone_by IS NULL) OR
               (undone_at_ms IS NOT NULL AND undone_by IS NOT NULL AND undone_by=actor_id))
      ) STRICT;
      CREATE INDEX sprout_transfers ON sprout_events(chat_id, id) WHERE kind='transfer';

      CREATE TABLE sprout_state (
        chat_id INTEGER PRIMARY KEY,
        last_batch INTEGER NOT NULL REFERENCES sprout_batches(id),
        stage_id INTEGER REFERENCES sprout_events(id),
        stock_id INTEGER REFERENCES sprout_events(id)
      ) STRICT;
    `,
  },
];
