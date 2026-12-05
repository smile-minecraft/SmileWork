import type { Database } from "bun:sqlite";
import type { WorkStatus } from "../../../src/domain/index.ts";

export const LIVE_WINDOW_MINUTES = 30;
export const LIVE_WINDOW_MS = LIVE_WINDOW_MINUTES * 60_000;

export interface LiveAgentTask {
  projectId: string;
  projectName: string;
  projectPath: string;
  workId: string;
  title: string;
  status: WorkStatus;
  lastActivityAt: string;
  lastSummary: string | null;
  /** 執行這項工作的子會話；未綁定租約時為 null。 */
  workerSessionId?: string | null;
  /** 工作綁定的 git worktree；未綁定時為 null。 */
  worktreePath?: string | null;
  /** 租約到期時間；未綁定租約時為 null。 */
  leaseExpiresAt?: string | null;
}

export interface LiveAgent {
  actor: string;
  model: string | null;
  lastActivityAt: string;
  tasks: LiveAgentTask[];
}

export interface LiveAgentsSnapshot {
  generatedAt: string;
  windowMinutes: number;
  agents: LiveAgent[];
}

interface ActivityRow {
  actor: string;
  actor_model: string | null;
  at: string;
  summary: string | null;
  work_id: string;
  title: string;
  status: WorkStatus;
  project_id: string;
  root_path: string;
  worker_session_id: string | null;
  worktree_path: string | null;
  lease_expires_at: string | null;
}

export function projectDisplayName(rootPath: string, projectId: string): string {
  return rootPath.split("/").filter(Boolean).pop() ?? projectId;
}

/**
 * 一個 work 在視窗內被某個代理異動過，就視為該代理正在這個 work 上工作。
 * 歸屬看異動者（updated_by／actor），不看 owner。
 */
export function buildLiveAgents(db: Database, nowMs: number): LiveAgentsSnapshot {
  const cutoff = new Date(nowMs - LIVE_WINDOW_MS).toISOString();
  const rows = db
    .query<ActivityRow, [string, string, string]>(
      `SELECT TRIM(a.actor) AS actor, a.actor_model, a.at, a.summary,
              w.work_id, w.title, w.status, w.project_id, p.root_path,
              w.worker_session_id, w.worktree_path, w.lease_expires_at
       FROM (
         SELECT updated_by AS actor, updated_by_model AS actor_model, updated_at AS at,
                NULL AS summary, work_id
         FROM work_items WHERE updated_at >= ?
         UNION ALL
         SELECT actor, actor_model, created_at, summary, work_id
         FROM events WHERE created_at >= ? AND work_id IS NOT NULL
         UNION ALL
         SELECT actor, actor_model, created_at, summary, work_id
         FROM evidence WHERE created_at >= ?
       ) AS a
       JOIN work_items AS w ON w.work_id = a.work_id
       JOIN projects AS p ON p.project_id = w.project_id
       WHERE LOWER(TRIM(a.actor)) NOT IN ('', 'unknown')
       ORDER BY a.at DESC, (a.summary IS NULL), a.actor, a.work_id`,
    )
    .all(cutoff, cutoff, cutoff);

  const agents = new Map<string, LiveAgent>();
  const tasks = new Map<string, LiveAgentTask>();

  // 由新到舊逐列處理：第一次出現的時間就是最新時間，摘要與模型取最新的非空值。
  for (const row of rows) {
    let agent = agents.get(row.actor);
    if (!agent) {
      agent = { actor: row.actor, model: null, lastActivityAt: row.at, tasks: [] };
      agents.set(row.actor, agent);
    }
    if (agent.model === null && row.actor_model && row.actor_model !== "unknown") {
      agent.model = row.actor_model;
    }

    const key = JSON.stringify([row.actor, row.work_id]);
    const task = tasks.get(key);
    if (!task) {
      const created: LiveAgentTask = {
        projectId: row.project_id,
        projectName: projectDisplayName(row.root_path, row.project_id),
        projectPath: row.root_path,
        workId: row.work_id,
        title: row.title,
        status: row.status,
        lastActivityAt: row.at,
        lastSummary: row.summary,
        workerSessionId: row.worker_session_id,
        worktreePath: row.worktree_path,
        leaseExpiresAt: row.lease_expires_at,
      };
      tasks.set(key, created);
      agent.tasks.push(created);
    } else {
      task.lastSummary ??= row.summary;
    }
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowMinutes: LIVE_WINDOW_MINUTES,
    agents: [...agents.values()],
  };
}

/** 最早有一項任務離開視窗的時間點；沒有活躍任務時為 null。 */
export function nextExpiryMs(snapshot: LiveAgentsSnapshot): number | null {
  let earliest: number | null = null;
  for (const agent of snapshot.agents) {
    for (const task of agent.tasks) {
      const expiresAt = Date.parse(task.lastActivityAt) + LIVE_WINDOW_MS;
      if (earliest === null || expiresAt < earliest) earliest = expiresAt;
    }
  }
  return earliest;
}
