-- WorkBee v0.4.0+ 遙測契約對齊。
-- 1. run_telemetry 的 CHECK 放寬：stop_reason 接納 stalled／context_exhausted，
--    max_steps 允許 0（unlimited，不再是唯一的無效值）。
-- 2. 補上 base_commit、completed_commit、tags_json、broker_cache_rejections。
-- 3. 舊版解析器只認扁平欄位，WorkBee v0.4.0 寫出的巢狀計數器整批落成 0；
--    這裡從既有的 raw_json 把值補回來，並用 tags.workId／tags.projectId 補齊歸屬。
-- SQLite 不能改 CHECK，只能重建表；STRICT 與索引一起重建。

ALTER TABLE run_telemetry RENAME TO run_telemetry_legacy;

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
    stop_reason IN (
      'completed', 'max_steps', 'timeout', 'loop_breaker', 'cancelled', 'policy_denied', 'failed',
      'stalled', 'context_exhausted'
    )
  ),
  base_commit TEXT,
  completed_commit TEXT,
  tags_json TEXT,
  steps INTEGER NOT NULL DEFAULT 0 CHECK (steps >= 0),
  max_steps INTEGER NOT NULL DEFAULT 16 CHECK (max_steps >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  prefix_drift_count INTEGER NOT NULL DEFAULT 0 CHECK (prefix_drift_count >= 0),
  broker_cache_hits INTEGER NOT NULL DEFAULT 0 CHECK (broker_cache_hits >= 0),
  broker_cache_misses INTEGER NOT NULL DEFAULT 0 CHECK (broker_cache_misses >= 0),
  broker_cache_rejections INTEGER NOT NULL DEFAULT 0 CHECK (broker_cache_rejections >= 0),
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

INSERT INTO run_telemetry (
  run_id, session_id, project_id, work_id, project_root, worktree_path, branch_name,
  harness, harness_version, model, profile, prompt_prefix_hash,
  started_at, ended_at, duration_ms, stop_reason,
  steps, max_steps, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
  prefix_drift_count, broker_cache_hits, broker_cache_misses,
  codemode_search_calls, codemode_exec_calls, codemode_host_calls, preflight_rejects,
  sandbox_oom_kills, sandbox_timeouts, output_spill_count, policy_denies,
  loop_breaker_trips, compaction_count, exec_queue_wait_ms, ram_throttle_ms,
  raw_json, ingested_at
)
SELECT
  run_id, session_id, project_id, work_id, project_root, worktree_path, branch_name,
  harness, harness_version, model, profile, prompt_prefix_hash,
  started_at, ended_at, duration_ms, stop_reason,
  steps, max_steps, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
  prefix_drift_count, broker_cache_hits, broker_cache_misses,
  codemode_search_calls, codemode_exec_calls, codemode_host_calls, preflight_rejects,
  sandbox_oom_kills, sandbox_timeouts, output_spill_count, policy_denies,
  loop_breaker_trips, compaction_count, exec_queue_wait_ms, ram_throttle_ms,
  raw_json, ingested_at
FROM run_telemetry_legacy;

-- tokens.* → 四個 token 計數器。巢狀值優先，其次是同名扁平欄位，兩者都沒有時保留原值。
-- json_type 先確認是整數，避免字串或小數打壞 STRICT 資料表；MAX(0, …) 夾住負值。
UPDATE run_telemetry
   SET input_tokens = COALESCE(
         CASE json_type(raw_json, '$.tokens.input') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.tokens.input')) END,
         CASE json_type(raw_json, '$.inputTokens') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.inputTokens')) END,
         input_tokens),
       cache_read_tokens = COALESCE(
         CASE json_type(raw_json, '$.tokens.cacheRead') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.tokens.cacheRead')) END,
         CASE json_type(raw_json, '$.cacheReadTokens') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cacheReadTokens')) END,
         cache_read_tokens),
       cache_write_tokens = COALESCE(
         CASE json_type(raw_json, '$.tokens.cacheWrite') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.tokens.cacheWrite')) END,
         CASE json_type(raw_json, '$.cacheWriteTokens') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cacheWriteTokens')) END,
         cache_write_tokens),
       output_tokens = COALESCE(
         CASE json_type(raw_json, '$.tokens.output') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.tokens.output')) END,
         CASE json_type(raw_json, '$.outputTokens') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.outputTokens')) END,
         output_tokens)
 WHERE json_valid(raw_json) = 1;

-- cache.* → 前綴漂移與 broker 快取計數器；promptCacheReadRatio 是衍生比值，不落地。
UPDATE run_telemetry
   SET prefix_drift_count = COALESCE(
         CASE json_type(raw_json, '$.cache.prefixDriftCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cache.prefixDriftCount')) END,
         CASE json_type(raw_json, '$.prefixDriftCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.prefixDriftCount')) END,
         prefix_drift_count),
       broker_cache_hits = COALESCE(
         CASE json_type(raw_json, '$.cache.brokerCacheHits') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cache.brokerCacheHits')) END,
         CASE json_type(raw_json, '$.brokerCacheHits') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.brokerCacheHits')) END,
         broker_cache_hits),
       broker_cache_misses = COALESCE(
         CASE json_type(raw_json, '$.cache.brokerCacheMisses') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cache.brokerCacheMisses')) END,
         CASE json_type(raw_json, '$.brokerCacheMisses') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.brokerCacheMisses')) END,
         broker_cache_misses),
       broker_cache_rejections = COALESCE(
         CASE json_type(raw_json, '$.cache.brokerCacheRejections') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.cache.brokerCacheRejections')) END,
         CASE json_type(raw_json, '$.brokerCacheRejections') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.brokerCacheRejections')) END,
         broker_cache_rejections)
 WHERE json_valid(raw_json) = 1;

-- codeMode.* → Code Mode 呼叫次數；toolCalls 是 hostCalls 的舊鍵名。
UPDATE run_telemetry
   SET codemode_search_calls = COALESCE(
         CASE json_type(raw_json, '$.codeMode.searchCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codeMode.searchCalls')) END,
         CASE json_type(raw_json, '$.codemodeSearchCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codemodeSearchCalls')) END,
         codemode_search_calls),
       codemode_exec_calls = COALESCE(
         CASE json_type(raw_json, '$.codeMode.execCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codeMode.execCalls')) END,
         CASE json_type(raw_json, '$.codemodeExecCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codemodeExecCalls')) END,
         codemode_exec_calls),
       codemode_host_calls = COALESCE(
         CASE json_type(raw_json, '$.codeMode.hostCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codeMode.hostCalls')) END,
         CASE json_type(raw_json, '$.codeMode.toolCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codeMode.toolCalls')) END,
         CASE json_type(raw_json, '$.codemodeHostCalls') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.codemodeHostCalls')) END,
         codemode_host_calls)
 WHERE json_valid(raw_json) = 1;

-- guardrails.* → 護欄與沙箱計數器。
UPDATE run_telemetry
   SET preflight_rejects = COALESCE(
         CASE json_type(raw_json, '$.guardrails.preflightRejects') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.preflightRejects')) END,
         CASE json_type(raw_json, '$.preflightRejects') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.preflightRejects')) END,
         preflight_rejects),
       sandbox_oom_kills = COALESCE(
         CASE json_type(raw_json, '$.guardrails.sandboxOomKills') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.sandboxOomKills')) END,
         CASE json_type(raw_json, '$.sandboxOomKills') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.sandboxOomKills')) END,
         sandbox_oom_kills),
       sandbox_timeouts = COALESCE(
         CASE json_type(raw_json, '$.guardrails.sandboxTimeouts') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.sandboxTimeouts')) END,
         CASE json_type(raw_json, '$.sandboxTimeouts') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.sandboxTimeouts')) END,
         sandbox_timeouts),
       output_spill_count = COALESCE(
         CASE json_type(raw_json, '$.guardrails.outputSpillCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.outputSpillCount')) END,
         CASE json_type(raw_json, '$.outputSpillCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.outputSpillCount')) END,
         output_spill_count),
       policy_denies = COALESCE(
         CASE json_type(raw_json, '$.guardrails.policyDenies') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.policyDenies')) END,
         CASE json_type(raw_json, '$.policyDenies') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.policyDenies')) END,
         policy_denies),
       loop_breaker_trips = COALESCE(
         CASE json_type(raw_json, '$.guardrails.loopBreakerTrips') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.loopBreakerTrips')) END,
         CASE json_type(raw_json, '$.loopBreakerTrips') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.loopBreakerTrips')) END,
         loop_breaker_trips),
       compaction_count = COALESCE(
         CASE json_type(raw_json, '$.guardrails.compactionCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.compactionCount')) END,
         CASE json_type(raw_json, '$.compactionCount') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.compactionCount')) END,
         compaction_count),
       exec_queue_wait_ms = COALESCE(
         CASE json_type(raw_json, '$.guardrails.execQueueWaitMs') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.execQueueWaitMs')) END,
         CASE json_type(raw_json, '$.execQueueWaitMs') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.execQueueWaitMs')) END,
         exec_queue_wait_ms),
       ram_throttle_ms = COALESCE(
         CASE json_type(raw_json, '$.guardrails.ramThrottleMs') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.guardrails.ramThrottleMs')) END,
         CASE json_type(raw_json, '$.ramThrottleMs') WHEN 'integer'
           THEN MAX(0, json_extract(raw_json, '$.ramThrottleMs')) END,
         ram_throttle_ms)
 WHERE json_valid(raw_json) = 1;

-- 文字欄位：baseCommit／completedCommit 與整個 tags 物件。
UPDATE run_telemetry
   SET base_commit = COALESCE(
         CASE json_type(raw_json, '$.baseCommit') WHEN 'text'
           THEN NULLIF(json_extract(raw_json, '$.baseCommit'), '') END,
         base_commit),
       completed_commit = COALESCE(
         CASE json_type(raw_json, '$.completedCommit') WHEN 'text'
           THEN NULLIF(json_extract(raw_json, '$.completedCommit'), '') END,
         completed_commit),
       tags_json = COALESCE(
         CASE json_type(raw_json, '$.tags') WHEN 'object'
           THEN json_extract(raw_json, '$.tags') END,
         tags_json)
 WHERE json_valid(raw_json) = 1;

-- 歸屬：work_id 先由 tags.workId 補齊（僅限 work_items 真的存在的參照），
-- 接著 project_id 由 tags.projectId，最後由 work_id 所屬的專案補齊。
UPDATE run_telemetry
   SET work_id = json_extract(raw_json, '$.tags.workId')
 WHERE work_id IS NULL
   AND json_valid(raw_json) = 1
   AND json_type(raw_json, '$.tags.workId') = 'text'
   AND json_extract(raw_json, '$.tags.workId') IN (SELECT work_id FROM work_items);

UPDATE run_telemetry
   SET project_id = json_extract(raw_json, '$.tags.projectId')
 WHERE project_id IS NULL
   AND json_valid(raw_json) = 1
   AND json_type(raw_json, '$.tags.projectId') = 'text'
   AND json_extract(raw_json, '$.tags.projectId') IN (SELECT project_id FROM projects);

UPDATE run_telemetry
   SET project_id = (
         SELECT w.project_id FROM work_items w WHERE w.work_id = run_telemetry.work_id
       )
 WHERE project_id IS NULL
   AND work_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM work_items w WHERE w.work_id = run_telemetry.work_id);

DROP TABLE run_telemetry_legacy;

CREATE INDEX idx_run_telemetry_work ON run_telemetry(work_id, ended_at);
CREATE INDEX idx_run_telemetry_slice ON run_telemetry(project_id, harness, model, profile, ended_at);
CREATE INDEX idx_run_telemetry_prefix ON run_telemetry(prompt_prefix_hash);
