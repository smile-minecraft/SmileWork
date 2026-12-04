-- 1. work_items 補上蜂群租約、子會話歸屬與結案 commit（皆可為 NULL，完全相容舊資料）
ALTER TABLE work_items ADD COLUMN worker_session_id TEXT;
ALTER TABLE work_items ADD COLUMN lease_expires_at TEXT;
ALTER TABLE work_items ADD COLUMN completed_commit TEXT;

CREATE INDEX idx_work_items_lease
  ON work_items(project_id, status, lease_expires_at);

-- 2. 跨 Harness / 跨模型執行遙測表（以 run_id 確保冪等匯入）
CREATE TABLE run_telemetry (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(project_id) ON UPDATE CASCADE ON DELETE SET NULL,
  work_id TEXT REFERENCES work_items(work_id) ON UPDATE CASCADE ON DELETE SET NULL,
  project_root TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  harness TEXT NOT NULL,
  harness_version TEXT,
  model TEXT NOT NULL,
  profile TEXT,
  prompt_prefix_hash TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  stop_reason TEXT NOT NULL CHECK (
    stop_reason IN ('completed', 'max_steps', 'timeout', 'loop_breaker', 'cancelled', 'policy_denied', 'failed')
  ),
  steps INTEGER NOT NULL DEFAULT 0 CHECK (steps >= 0),
  max_steps INTEGER NOT NULL DEFAULT 16 CHECK (max_steps > 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  prefix_drift_count INTEGER NOT NULL DEFAULT 0 CHECK (prefix_drift_count >= 0),
  broker_cache_hits INTEGER NOT NULL DEFAULT 0 CHECK (broker_cache_hits >= 0),
  broker_cache_misses INTEGER NOT NULL DEFAULT 0 CHECK (broker_cache_misses >= 0),
  codemode_search_calls INTEGER NOT NULL DEFAULT 0 CHECK (codemode_search_calls >= 0),
  codemode_exec_calls INTEGER NOT NULL DEFAULT 0 CHECK (codemode_exec_calls >= 0),
  codemode_host_calls INTEGER NOT NULL DEFAULT 0 CHECK (codemode_host_calls >= 0),
  preflight_rejects INTEGER NOT NULL DEFAULT 0 CHECK (preflight_rejects >= 0),
  sandbox_oom_kills INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_oom_kills >= 0),
  sandbox_timeouts INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_timeouts >= 0),
  output_spill_count INTEGER NOT NULL DEFAULT 0 CHECK (output_spill_count >= 0),
  policy_denies INTEGER NOT NULL DEFAULT 0 CHECK (policy_denies >= 0),
  loop_breaker_trips INTEGER NOT NULL DEFAULT 0 CHECK (loop_breaker_trips >= 0),
  compaction_count INTEGER NOT NULL DEFAULT 0 CHECK (compaction_count >= 0),
  exec_queue_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (exec_queue_wait_ms >= 0),
  ram_throttle_ms INTEGER NOT NULL DEFAULT 0 CHECK (ram_throttle_ms >= 0),
  raw_json TEXT,
  ingested_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_run_telemetry_work ON run_telemetry(work_id, ended_at);
CREATE INDEX idx_run_telemetry_slice ON run_telemetry(project_id, harness, model, profile, ended_at);
CREATE INDEX idx_run_telemetry_prefix ON run_telemetry(prompt_prefix_hash);
