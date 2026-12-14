import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../src/db/index.ts";
import {
  getProject,
  registerProject,
  relinkProject,
  resolveProject,
} from "../../src/project/index.ts";
import { createGitRepo, createGitWorktree, moveDirectory } from "../helpers/git.ts";
import { withTempDir } from "../helpers/temp.ts";

const repoRoot = join(import.meta.dir, "..", "..");
const cliEntry = "src/cli/index.ts";

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: readonly string[], env: Record<string, string>, cwd = repoRoot): Promise<CliResult> {
  const child = Bun.spawn([process.execPath, cliEntry, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function parseJson<T>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

interface ProjectListPayload {
  projects: Array<{
    projectId: string;
    commonDir: string;
    rootPath: string;
    worktrees: string[];
  }>;
}

describe("project CLI", () => {
  test("project list 可以登記並列出專案與 worktree", async () => {
    await withTempDir("project-list", async (root) => {
      const home = join(root, "home", ".smilework");
      const repo = await createGitRepo(join(root, "repo"));
      const worktree = await createGitWorktree(repo, join(root, "worktree"), "feature");
      const env = { ...process.env, SMILEWORK_HOME: home };

      const main = await runCli(["project", "list", "--project", repo, "--json"], env);
      expect(main.exitCode).toBe(0);
      const mainPayload = parseJson<ProjectListPayload>(main.stdout);
      expect(mainPayload.projects).toHaveLength(1);
      const projectId = mainPayload.projects[0]?.projectId;
      expect(projectId).toBeDefined();

      const linked = await runCli(["project", "list", "--project", worktree, "--json"], env);
      expect(linked.exitCode).toBe(0);
      const linkedPayload = parseJson<ProjectListPayload>(linked.stdout);
      expect(linkedPayload.projects).toHaveLength(1);
      expect(linkedPayload.projects[0]?.projectId).toBe(projectId);
      expect(linkedPayload.projects[0]?.worktrees).toHaveLength(2);
      expect(linkedPayload.projects[0]?.worktrees).toContain(realpathSync(repo));
      expect(linkedPayload.projects[0]?.worktrees).toContain(realpathSync(worktree));

      const plain = await runCli(["project", "list"], env);
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toContain(projectId ?? "");

      const db = openDatabase({ home });
      try {
        const row = db
          .query<{ root_path: string }, []>("SELECT root_path FROM projects")
          .get();
        expect(row?.root_path).toBe(realpathSync(repo));
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("搬移 main 後 relink --id 保留 linked worktree 並更新 root_path", async () => {
    await withTempDir("project-relink-linked", async (root) => {
      const home = join(root, "home", ".smilework");
      const env = { ...process.env, SMILEWORK_HOME: home };
      const originalMain = join(root, "main");
      await createGitRepo(originalMain);
      const linkedPath = await createGitWorktree(originalMain, join(root, "linked"), "feature");

      const mainList = await runCli(["project", "list", "--project", originalMain, "--json"], env);
      expect(mainList.exitCode).toBe(0);
      const oldProjectId = parseJson<ProjectListPayload>(mainList.stdout).projects[0]?.projectId;
      expect(oldProjectId).toBeDefined();

      const linkedList = await runCli(["project", "list", "--project", linkedPath, "--json"], env);
      expect(linkedList.exitCode).toBe(0);
      expect(parseJson<ProjectListPayload>(linkedList.stdout).projects[0]?.worktrees).toHaveLength(2);

      const movedMain = join(root, "main-moved");
      await moveDirectory(originalMain, movedMain);

      const relinked = await runCli(
        ["project", "relink", movedMain, "--id", oldProjectId ?? "", "--json"],
        env,
      );
      expect(relinked.exitCode).toBe(0);
      const payload = parseJson<{ projectId: string }>(relinked.stdout);

      const db = openDatabase({ home });
      try {
        const project = db
          .query<{ root_path: string }, [string]>("SELECT root_path FROM projects WHERE project_id = ?")
          .get(payload.projectId);
        expect(project?.root_path).toBe(realpathSync(movedMain));
        const worktrees = db
          .query<{ worktree_path: string }, [string]>(
            "SELECT worktree_path FROM project_worktrees WHERE project_id = ? ORDER BY worktree_path",
          )
          .all(payload.projectId);
        expect(worktrees).toHaveLength(2);
        expect(worktrees.map((row) => row.worktree_path)).toContain(realpathSync(movedMain));
        expect(worktrees.map((row) => row.worktree_path)).toContain(realpathSync(linkedPath));
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("relink --from 可以用 /var symlink 舊路徑找到專案", async () => {
    await withTempDir("project-relink-from", async (root) => {
      const home = join(root, "home", ".smilework");
      const env = { ...process.env, SMILEWORK_HOME: home };
      const originalPath = join(root, "repo-from");
      await createGitRepo(originalPath);

      const listed = await runCli(["project", "list", "--project", originalPath, "--json"], env);
      expect(listed.exitCode).toBe(0);
      const oldProjectId = parseJson<ProjectListPayload>(listed.stdout).projects[0]?.projectId;
      expect(oldProjectId).toBeDefined();

      const movedPath = join(root, "repo-from-moved");
      await moveDirectory(originalPath, movedPath);

      const fromPath = root === realpathSync(root) ? originalPath : join(root, "repo-from");
      const relinked = await runCli(["project", "relink", movedPath, "--from", fromPath, "--json"], env);
      expect(relinked.exitCode).toBe(0);
      const payload = parseJson<{ previousProjectId: string; projectId: string }>(relinked.stdout);
      expect(payload.previousProjectId).toBe(oldProjectId ?? "");
      expect(payload.projectId).not.toBe(oldProjectId);
    });
  }, 30_000);

  test("project relink 更新專案身分並 cascade 既有資料", async () => {
    await withTempDir("project-relink", async (root) => {
      const home = join(root, "home", ".smilework");
      const env = { ...process.env, SMILEWORK_HOME: home };
      const originalPath = join(root, "repo-a");
      await createGitRepo(originalPath);

      const listed = await runCli(["project", "list", "--project", originalPath, "--json"], env);
      expect(listed.exitCode).toBe(0);
      const oldProjectId = parseJson<ProjectListPayload>(listed.stdout).projects[0]?.projectId;
      expect(oldProjectId).toBeDefined();

      const db = openDatabase({ home });
      try {
        const now = new Date().toISOString();
        db.query(
          `INSERT INTO work_items (work_id, project_id, kind, title, status, owner, priority, created_at, updated_at, created_by, updated_by)
           VALUES ('work-relink-1', ?, 'task', '搬移前的工作', 'open', 'build', 'normal', ?, ?, 'build', 'build')`,
        ).run(oldProjectId ?? "", now, now);
        db.query(
          `INSERT INTO idempotency_keys (project_id, tool, key, request_hash, response, created_at)
           VALUES (?, 'work_create', 'idem-1', 'hash', '{}', ?)`,
        ).run(oldProjectId ?? "", now);
        db.query(
          `INSERT INTO usage_events (usage_id, project_id, action, actor, created_at)
           VALUES ('usage-1', ?, 'knowledge_read', 'build', ?)`,
        ).run(oldProjectId ?? "", now);
        db.query(
          `INSERT INTO id_mappings (entity, layer, source_id, source_root, target_id, imported_at)
           VALUES ('work', 'project', ?, ?, 'work-relink-1', ?)`,
        ).run(`${oldProjectId ?? ""}\u0000legacy-source`, oldProjectId ?? "", now);
      } finally {
        db.close();
      }

      const movedPath = join(root, "repo-b");
      await moveDirectory(originalPath, movedPath);

      const relinked = await runCli(
        ["project", "relink", movedPath, "--id", oldProjectId ?? "", "--json"],
        env,
      );
      expect(relinked.exitCode).toBe(0);
      const payload = parseJson<{
        previousProjectId: string;
        projectId: string;
        commonDir: string;
        worktreePath: string;
      }>(relinked.stdout);
      expect(payload.previousProjectId).toBe(oldProjectId ?? "");
      expect(payload.projectId).not.toBe(oldProjectId);
      expect(payload.worktreePath).toBe(realpathSync(movedPath));
      expect(payload.commonDir).toBe(realpathSync(join(movedPath, ".git")));

      const checkDb = openDatabase({ home });
      try {
        const work = checkDb
          .query<{ project_id: string }, []>("SELECT project_id FROM work_items WHERE work_id = 'work-relink-1'")
          .get();
        expect(work?.project_id).toBe(payload.projectId);
        const idempotency = checkDb
          .query<{ project_id: string }, []>("SELECT project_id FROM idempotency_keys WHERE key = 'idem-1'")
          .get();
        expect(idempotency?.project_id).toBe(payload.projectId);
        const usage = checkDb
          .query<{ project_id: string }, []>("SELECT project_id FROM usage_events WHERE usage_id = 'usage-1'")
          .get();
        expect(usage?.project_id).toBe(payload.projectId);
        const mapping = checkDb
          .query<{ source_root: string; source_id: string }, []>(
            "SELECT source_root, source_id FROM id_mappings WHERE target_id = 'work-relink-1'",
          )
          .get();
        expect(mapping?.source_root).toBe(payload.projectId);
        expect(mapping?.source_id).toBe(`${payload.projectId}\u0000legacy-source`);
        const projects = checkDb
          .query<{ project_id: string; common_dir: string }, []>("SELECT project_id, common_dir FROM projects")
          .all();
        expect(projects).toEqual([
          { project_id: payload.projectId, common_dir: realpathSync(join(movedPath, ".git")) },
        ]);
      } finally {
        checkDb.close();
      }
    });
  }, 30_000);

  test("非 git 舊專案搬移後 relink 會更新 worktree 路徑，不留下舊路徑", async () => {
    await withTempDir("project-relink-legacy", async (root) => {
      const home = join(root, "home", ".smilework");
      const oldPath = join(root, "legacy-a");
      mkdirSync(join(oldPath, ".ultrawork"), { recursive: true });
      writeFileSync(
        join(oldPath, ".ultrawork", "tasks.json"),
        JSON.stringify({ projectId: "legacy-move" }),
        "utf8",
      );

      const db = openDatabase({ home });
      try {
        const first = resolveProject({ explicitPath: oldPath, env: {}, cwd: root });
        registerProject(db, first);
        expect(first.projectId).toBe("legacy-move");

        await moveDirectory(oldPath, join(root, "legacy-b"));
        const relinked = relinkProject(db, {
          newPath: join(root, "legacy-b"),
          projectId: "legacy-move",
        });
        expect(relinked.projectId).toBe("legacy-move");

        const record = getProject(db, "legacy-move");
        expect(record?.rootPath).toBe(realpathSync(join(root, "legacy-b")));
        const worktrees = record?.worktrees.map((worktree) => worktree.worktreePath) ?? [];
        expect(worktrees).toContain(realpathSync(join(root, "legacy-b")));
        expect(worktrees).not.toContain(realpathSync(root) + "/legacy-a");
        expect(worktrees.some((path) => path.endsWith("/legacy-a"))).toBe(false);
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("relink 缺少 --id 與 --from 時回錯誤", async () => {
    await withTempDir("project-relink-missing", async (root) => {
      const home = join(root, "home", ".smilework");
      const repo = await createGitRepo(join(root, "repo"));
      const result = await runCli(["project", "relink", repo], { ...process.env, SMILEWORK_HOME: home });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--id");
      expect(result.stderr).toContain("--from");
    });
  }, 30_000);

  test("GIT_DIR 等 git 環境變數不會讓專案解析指向別的 repo", async () => {
    await withTempDir("project-git-env", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));
      const other = await createGitRepo(join(root, "other"));
      const baseEnv = { ...process.env };

      const clean = await runCli(
        ["project", "list", "--project", repo, "--json"],
        { ...baseEnv, SMILEWORK_HOME: join(root, "home-clean", ".smilework") },
      );
      expect(clean.exitCode).toBe(0);
      const expected = parseJson<ProjectListPayload>(clean.stdout).projects[0];
      expect(expected).toBeDefined();

      // git hook 與 git rebase -x 會設定這些變數；子程序不能用它們改寫 -C 指定的位置。
      const poisoned = await runCli(
        ["project", "list", "--project", repo, "--json"],
        {
          ...baseEnv,
          SMILEWORK_HOME: join(root, "home-poisoned", ".smilework"),
          GIT_DIR: join(other, ".git"),
          GIT_WORK_TREE: other,
          GIT_INDEX_FILE: join(other, ".git", "index"),
          GIT_COMMON_DIR: join(other, ".git"),
        },
      );
      expect(poisoned.exitCode).toBe(0);
      const hijacked = parseJson<ProjectListPayload>(poisoned.stdout).projects[0];
      expect(hijacked?.projectId).toBe(expected?.projectId ?? "");
      expect(hijacked?.worktrees).toContain(realpathSync(repo));
      expect(hijacked?.worktrees).not.toContain(realpathSync(other));

      // GIT_DIR 指向不存在的目錄時，不能把 git 專案誤判成路徑專案。
      const missing = await runCli(
        ["project", "list", "--project", repo, "--json"],
        {
          ...baseEnv,
          SMILEWORK_HOME: join(root, "home-missing", ".smilework"),
          GIT_DIR: join(root, "missing", ".git"),
        },
      );
      expect(missing.exitCode).toBe(0);
      const fallback = parseJson<ProjectListPayload>(missing.stdout).projects[0];
      expect(fallback?.projectId).toBe(expected?.projectId ?? "");
      expect(fallback?.commonDir).toBe(expected?.commonDir ?? "");
    });
  }, 30_000);

  test("project relink 的布林旗標 --json 不吃掉後面的位置參數", async () => {
    await withTempDir("project-relink-flag-order", async (root) => {
      const home = join(root, "home", ".smilework");
      const env = { ...process.env, SMILEWORK_HOME: home };
      const originalPath = await createGitRepo(join(root, "repo-flag-order"));

      const listed = await runCli(["project", "list", "--project", originalPath, "--json"], env);
      expect(listed.exitCode).toBe(0);
      const oldProjectId = parseJson<ProjectListPayload>(listed.stdout).projects[0]?.projectId ?? "";
      expect(oldProjectId).not.toBe("");

      const movedPath = join(root, "repo-flag-order-moved");
      await moveDirectory(originalPath, movedPath);

      // --json 出現在新路徑之前：布林旗標不能把 /new/path 當成自己的值。
      const relinked = await runCli(
        ["project", "relink", "--json", movedPath, "--id", oldProjectId],
        env,
      );
      expect(relinked.exitCode).toBe(0);
      const payload = parseJson<{ projectId: string; worktreePath: string }>(relinked.stdout);
      expect(payload.worktreePath).toBe(realpathSync(movedPath));
      expect(payload.projectId).not.toBe(oldProjectId);

      const db = openDatabase({ home });
      try {
        const project = db
          .query<{ root_path: string }, [string]>("SELECT root_path FROM projects WHERE project_id = ?")
          .get(payload.projectId);
        expect(project?.root_path).toBe(realpathSync(movedPath));
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("relink 遇到其他專案已登記的 worktree 時回結構化錯誤，不拋 SQLite UNIQUE", async () => {
    await withTempDir("project-relink-worktree-conflict", async (root) => {
      const home = join(root, "home", ".smilework");
      const main = await createGitRepo(join(root, "main"));
      const movable = await createGitWorktree(main, join(root, "movable"), "feature-a");
      const target = await createGitWorktree(main, join(root, "target"), "feature-b");

      const db = openDatabase({ home });
      try {
        const project = resolveProject({ explicitPath: main, env: {}, cwd: root });
        registerProject(db, project);
        registerProject(db, resolveProject({ explicitPath: movable, env: {}, cwd: root }));

        const now = new Date().toISOString();
        db.query(
          `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
           VALUES ('import-legacy', 'import:legacy', 'import:legacy', ?, ?, ?)`,
        ).run(now, now, now);
        db.query(
          `INSERT INTO project_worktrees (project_id, worktree_path, git_dir, created_at, last_seen_at)
           VALUES ('import-legacy', ?, NULL, ?, ?)`,
        ).run(realpathSync(target), now, now);

        // 舊 worktree 已經不存在，determineOldWorktreePath 會選它當作要搬的來源。
        const movablePath = realpathSync(movable);
        rmSync(movable, { recursive: true, force: true });

        expect(() =>
          relinkProject(db, { newPath: target, projectId: project.projectId }),
        ).toThrow(expect.objectContaining({ code: "PROJECT_ID_CONFLICT" }));

        const owner = db
          .query<{ project_id: string }, [string]>(
            "SELECT project_id FROM project_worktrees WHERE worktree_path = ?",
          )
          .get(realpathSync(target));
        expect(owner?.project_id).toBe("import-legacy");
        const worktrees = db
          .query<{ worktree_path: string }, [string]>(
            "SELECT worktree_path FROM project_worktrees WHERE project_id = ? ORDER BY worktree_path",
          )
          .all(project.projectId);
        expect(worktrees.map((row) => row.worktree_path)).toEqual([
          realpathSync(main),
          movablePath,
        ]);
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("relink 不會靜默接管其他專案已登記的 worktree", async () => {
    await withTempDir("project-relink-worktree-hijack", async (root) => {
      const home = join(root, "home", ".smilework");
      const repo = await createGitRepo(join(root, "hijack-repo"));

      const db = openDatabase({ home });
      try {
        const now = new Date().toISOString();
        const insertProject = db.query(
          `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        // 匯入專案：root_path 是佔位字串，沒有任何 worktree 紀錄。
        insertProject.run("import-imported", "import:imported", "import:imported", now, now, now);
        insertProject.run("import-owner", "import:owner", "import:owner", now, now, now);
        db.query(
          `INSERT INTO project_worktrees (project_id, worktree_path, git_dir, created_at, last_seen_at)
           VALUES ('import-owner', ?, NULL, ?, ?)`,
        ).run(realpathSync(repo), now, now);

        expect(() =>
          relinkProject(db, { newPath: repo, projectId: "import-imported" }),
        ).toThrow(expect.objectContaining({ code: "PROJECT_ID_CONFLICT" }));

        const owner = db
          .query<{ project_id: string }, [string]>(
            "SELECT project_id FROM project_worktrees WHERE worktree_path = ?",
          )
          .get(realpathSync(repo));
        expect(owner?.project_id).toBe("import-owner");
        const projects = db
          .query<{ project_id: string }, []>("SELECT project_id FROM projects ORDER BY project_id")
          .all();
        expect(projects.map((row) => row.project_id)).toEqual(["import-imported", "import-owner"]);
      } finally {
        db.close();
      }
    });
  }, 30_000);

  test("relink 搬移專案後同步更新既有工作綁定的 worktree_path", async () => {
    await withTempDir("project-relink-work-items", async (root) => {
      const home = join(root, "home", ".smilework");
      const env = { ...process.env, SMILEWORK_HOME: home };
      const originalPath = await createGitRepo(join(root, "repo-bind"));
      const nested = join(originalPath, "packages", "app");
      mkdirSync(nested, { recursive: true });

      const listed = await runCli(["project", "list", "--project", originalPath, "--json"], env);
      expect(listed.exitCode).toBe(0);
      const oldProjectId = parseJson<ProjectListPayload>(listed.stdout).projects[0]?.projectId ?? "";

      const db = openDatabase({ home });
      try {
        const now = new Date().toISOString();
        const insertWork = db.query(
          `INSERT INTO work_items
             (work_id, project_id, kind, title, status, owner, priority, created_at, updated_at, created_by, updated_by, worktree_path)
           VALUES (?, ?, 'task', '綁定的工作', 'in_progress', 'build', 'normal', ?, ?, 'build', 'build', ?)`,
        );
        insertWork.run("work-bound-root", oldProjectId, now, now, realpathSync(originalPath));
        insertWork.run("work-bound-nested", oldProjectId, now, now, realpathSync(nested));
        insertWork.run("work-bound-elsewhere", oldProjectId, now, now, join(root, "elsewhere-worktree"));
      } finally {
        db.close();
      }

      const movedPath = join(root, "repo-bind-moved");
      await moveDirectory(originalPath, movedPath);

      const relinked = await runCli(
        ["project", "relink", movedPath, "--id", oldProjectId, "--json"],
        env,
      );
      expect(relinked.exitCode).toBe(0);

      const checkDb = openDatabase({ home });
      try {
        const rows = checkDb
          .query<{ work_id: string; worktree_path: string | null }, []>(
            "SELECT work_id, worktree_path FROM work_items ORDER BY work_id",
          )
          .all();
        const bound = new Map(rows.map((row) => [row.work_id, row.worktree_path]));
        expect(bound.get("work-bound-root")).toBe(realpathSync(movedPath));
        expect(bound.get("work-bound-nested")).toBe(join(realpathSync(movedPath), "packages", "app"));
        expect(bound.get("work-bound-elsewhere")).toBe(join(root, "elsewhere-worktree"));
      } finally {
        checkDb.close();
      }
    });
  }, 30_000);
});
