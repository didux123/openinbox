-- AI drafts: when mail arrives in a matching mailbox, an AI model writes a reply and it is saved as
-- a draft in the thread. Nothing is ever sent automatically. Configured by admins in Mail flow.
CREATE TABLE ai_draft_rules (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  addresses TEXT NOT NULL DEFAULT '[]',  -- JSON: recipient addresses or @domains to match; empty = all mail
  senders TEXT NOT NULL DEFAULT '[]',    -- JSON: sender addresses or @domains; empty = any person (not automated mail)
  provider TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai', 'mistral')),
  model TEXT NOT NULL,
  base_url TEXT,                         -- optional API base (OpenAI-compatible services, proxies)
  api_key TEXT NOT NULL,                 -- encrypted
  prompt TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,  -- drafts are saved as this user
  last_status TEXT,                      -- 'ok' | 'error'
  last_error TEXT,
  last_at INTEGER,
  created_at INTEGER NOT NULL
);

-- One job per inbound message. Tried right after delivery, then retried by the minute cron.
CREATE TABLE ai_draft_jobs (
  message_id INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  rule_id INTEGER NOT NULL REFERENCES ai_draft_rules (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  draft_id INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ai_draft_jobs_due ON ai_draft_jobs (status, updated_at) WHERE status IN ('pending', 'running');
