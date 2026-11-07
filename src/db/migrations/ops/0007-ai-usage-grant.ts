import type { Migration } from "../../migrate.js";

/**
 * `ai_usage` per grant (docs/search/stages-b-c.md §6.2): the grant is part of the key, so the table is rebuilt.
 * Rows from before it keep `grant_id = ''`: they count for the instance cap and for no grant.
 */
export const migration: Migration = {
  version: 7,
  sql: `
DROP TRIGGER ai_usage_grows;
DROP TRIGGER ai_usage_no_delete;
CREATE TABLE ai_usage_by_grant (
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  provider TEXT NOT NULL CHECK (provider IN ('typesafe')),
  model TEXT NOT NULL,
  scope TEXT NOT NULL,
  grant_id TEXT NOT NULL DEFAULT '',
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  unmetered_calls INTEGER NOT NULL DEFAULT 0 CHECK (unmetered_calls >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_nusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_nusd >= 0),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (month, provider, model, scope, grant_id));
INSERT INTO ai_usage_by_grant (month, provider, model, scope, calls, unmetered_calls, input_tokens, output_tokens, cost_nusd, updated_at)
  SELECT month, provider, model, scope, calls, unmetered_calls, input_tokens, output_tokens, cost_nusd, updated_at FROM ai_usage;
DROP TABLE ai_usage;
ALTER TABLE ai_usage_by_grant RENAME TO ai_usage;
CREATE TRIGGER ai_usage_grows BEFORE UPDATE ON ai_usage
WHEN NEW.calls < OLD.calls OR NEW.unmetered_calls < OLD.unmetered_calls OR NEW.input_tokens < OLD.input_tokens
  OR NEW.output_tokens < OLD.output_tokens OR NEW.cost_nusd < OLD.cost_nusd
BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER ai_usage_no_delete BEFORE DELETE ON ai_usage BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
