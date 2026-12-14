import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { command as hooksCommand } from "../../src/cli/commands/hooks.ts";
import { appendTrailer, formatTrailer, hasTrailer } from "../../src/cli/hooks/trailer.ts";
import { openDatabase } from "../../src/db/index.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { registerProject, resolveProject } from "../../src/project/index.ts";
import { createWork, updateWork } from "../../src/work/crud.ts";
import {
  createRepo,
  parseJson,
  runCli,
  runGit,
  withCliEnvironment,
  type CliEnvironment,
} from "./helpers.ts";

interface HookPayloadState {
  installed: boolean;
  managed: boolean;
  foreign: boolean;
}

interface HookStatusPayload extends HookPayloadState {
  hookPath: string;
  prepareCommitMsg: HookPayloadState & { hookPath: string };
}

interface HookCheckPayload {
  ok: boolean;
  registered: number;
  findings: Array<{ id: string; path: string; line: number | null; text: string }>;
}

interface HookInstallPayload {
  hookPath: string;
  status: string;
  prepareCommitMsg: { hookPath: string; status: string } | null;
  blockedPaths: string[];
}

function hookPath(repo: string): string {
  return join(realpathSync(repo), ".git", "hooks", "pre-commit");
}

function prepareCommitMsgPath(repo: string): string {
  return join(realpathSync(repo), ".git", "hooks", "prepare-commit-msg");
}

/** 建立一筆已登記的工作，回傳它的 work ID；hook 檢查的就是這份清單。 */
function seedRegisteredWork(repo: string, home: string, env: NodeJS.ProcessEnv): string {
  const db = openDatabase({ home });
  try {
    const project = resolveProject({ explicitPath: repo, env });
    registerProject(db, project);
    createWork(
      db,
      project,
      { name: "build", model: "test-model", declared: true },
      {
        kind: "task",
        title: "hook fixture",
        nonGoals: [],
        contextRefs: [],
        scopePaths: [],
        acceptance: [],
        dependsOn: [],
        priority: "normal",
        risk: "low",
        labels: [],
      },
    );
    const row = db.query<{ work_id: string }, []>("SELECT work_id FROM work_items").get();
    if (!row) throw new Error("沒有建立測試工作");
    return row.work_id;
  } finally {
    db.close();
  }
}

async function stageFile(repo: string, name: string, content: string): Promise<void> {
  writeFileSync(join(repo, name), content, "utf8");
  await runGit(repo, ["add", name]);
}

const TEST_ACTOR: Actor = { name: "build", model: "test-model", declared: true };

interface BoundWorkOptions {
  status: "open" | "in_progress";
  branchName: string | null;
}

/** 用真正的 createWork／updateWork 建立並綁定工作；hook 查詢的就是這份資料。 */
function seedBoundWork(
  repo: string,
  home: string,
  env: NodeJS.ProcessEnv,
  options: BoundWorkOptions,
): string {
  const db = openDatabase({ home });
  try {
    const project = resolveProject({ explicitPath: repo, env });
    registerProject(db, project);
    const created = createWork(db, project, TEST_ACTOR, {
      kind: "task",
      title: "trailer fixture",
      nonGoals: [],
      contextRefs: [],
      scopePaths: [],
      acceptance: [],
      dependsOn: [],
      priority: "normal",
      risk: "low",
      labels: [],
    });
    if (!created.ok) throw new Error(`建立測試工作失敗：${created.message}`);
    const work = (created.data as { work: { id: string; version: number } }).work;

    const updated = updateWork(db, project, TEST_ACTOR, {
      id: work.id,
      expectedVersion: work.version,
      status: options.status,
      branchName: options.branchName,
    });
    if (!updated.ok) throw new Error(`綁定測試工作失敗：${updated.message}`);
    return work.id;
  } finally {
    db.close();
  }
}

/** 目前 HEAD 的完整 commit message。 */
async function commitMessage(repo: string): Promise<string> {
  return runGit(repo, ["log", "-1", "--pretty=%B"]);
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** git commit -v 插在訊息檔裡的剪裁線；這一行與其後內容在提交時整段丟棄。 */
const SCISSORS_LINE = "# ------------------------ >8 ------------------------";

/**
 * 依 git commit -v 的實際結構造出說明註解與剪裁線之後的 diff 區塊；
 * 第一行是空行，用來和前面的訊息主體隔開。
 */
function verboseTail(diffLines: readonly string[] = []): string[] {
  return [
    "",
    "# Please enter the commit message for your changes. Lines starting",
    "# with '#' will be ignored, and an empty message aborts the commit.",
    "#",
    "# On branch main",
    "# Changes to be committed:",
    "#\tmodified:   a.txt",
    "#",
    SCISSORS_LINE,
    "# Do not modify or remove the line above.",
    "# Everything below it will be ignored.",
    "diff --git a/a.txt b/a.txt",
    "index 1111111..2222222 100644",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1,2 @@",
    " a",
    "+change",
    ...diffLines,
    "",
  ];
}

/** 失敗也要看得到輸出的 git 呼叫；runGit 遇到非零結束會丟錯。 */
async function gitWithEnvironment(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "SmileWork Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "SmileWork Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** git commit 會把環境變數傳給 hook，所以提交一定要帶測試的 SMILEWORK_HOME。 */
async function commitWithEnvironment(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const result = await gitWithEnvironment(cwd, args, env);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} 失敗（${result.exitCode}）：${result.stderr}`);
  }
}

describe("hooks 子命令", () => {
  test("install 建立可執行的 pre-commit，重複安裝不重寫", async () => {
    await withCliEnvironment("cli-hooks-install", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));

      const first = await runCli(
        ["hooks", "install", "--project", repo, "--json"],
        context.env,
      );
      expect(first.exitCode).toBe(0);
      const installed = parseJson<HookInstallPayload>(first.stdout);
      expect(installed.status).toBe("installed");
      expect(installed.hookPath).toBe(hookPath(repo));

      const path = hookPath(repo);
      expect(existsSync(path)).toBe(true);
      const mode = statSync(path).mode & 0o111;
      expect(mode).not.toBe(0);
      const content = readFileSync(path, "utf8");
      expect(content).toContain("smilework-managed-hook");
      expect(content).toContain("hooks check --staged");

      const second = await runCli(
        ["hooks", "install", "--project", repo, "--json"],
        context.env,
      );
      expect(second.exitCode).toBe(0);
      expect(parseJson<HookInstallPayload>(second.stdout).status).toBe("unchanged");

      const status = await runCli(["hooks", "status", "--project", repo, "--json"], context.env);
      expect(status.exitCode).toBe(0);
      expect(parseJson<HookStatusPayload>(status.stdout)).toMatchObject({
        installed: true,
        managed: true,
        foreign: false,
      });
    });
  }, 30_000);

  test("既有 hook 不被覆蓋，--force 才覆蓋", async () => {
    await withCliEnvironment("cli-hooks-force", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const path = hookPath(repo);
      const foreign = "#!/bin/sh\necho 既有 hook\n";
      writeFileSync(path, foreign, { encoding: "utf8", mode: 0o755 });

      const blocked = await runCli(
        ["hooks", "install", "--project", repo, "--json"],
        context.env,
      );
      expect(blocked.exitCode).toBe(1);
      expect(parseJson<HookInstallPayload>(blocked.stdout).status).toBe("blocked");
      expect(readFileSync(path, "utf8")).toBe(foreign);

      const forced = await runCli(
        ["hooks", "install", "--project", repo, "--force", "--json"],
        context.env,
      );
      expect(forced.exitCode).toBe(0);
      expect(parseJson<HookInstallPayload>(forced.stdout).status).toBe("replaced");
      expect(readFileSync(path, "utf8")).toContain("smilework-managed-hook");
      expect(statSync(path).mode & 0o111).not.toBe(0);
    });
  }, 30_000);

  test("uninstall 只移除本工具的 hook，不動其他 hook", async () => {
    await withCliEnvironment("cli-hooks-uninstall", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const path = hookPath(repo);

      await runCli(["hooks", "install", "--project", repo, "--json"], context.env);
      const removed = await runCli(["hooks", "uninstall", "--project", repo, "--json"], context.env);
      expect(removed.exitCode).toBe(0);
      expect(parseJson<{ status: string }>(removed.stdout).status).toBe("removed");
      expect(existsSync(path)).toBe(false);

      const foreign = "#!/bin/sh\necho 別人的 hook\n";
      writeFileSync(path, foreign, { encoding: "utf8", mode: 0o755 });
      const kept = await runCli(["hooks", "uninstall", "--project", repo, "--json"], context.env);
      expect(kept.exitCode).toBe(0);
      expect(parseJson<{ status: string }>(kept.stdout).status).toBe("foreign");
      expect(readFileSync(path, "utf8")).toBe(foreign);
    });
  }, 30_000);

  test("已安裝的 hook 放行乾淨的提交，阻擋含已登記 ID 的提交", async () => {
    await withCliEnvironment("cli-hooks-run", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);
      await runCli(["hooks", "install", "--project", repo], env);

      await stageFile(repo, "clean.md", "沒有識別碼的內容\n");
      const clean = await runHook(hookPath(repo), repo, env);
      expect(clean.exitCode).toBe(0);

      await runGit(repo, ["reset", "-q"]);
      await stageFile(repo, "dirty.md", `請參考 ${workId} 的說明\n`);
      const dirty = await runHook(hookPath(repo), repo, env);
      expect(dirty.exitCode).toBe(1);
      expect(dirty.stderr).toContain(workId);
      expect(dirty.stderr).toContain("dirty.md");
    });
  }, 30_000);

  test("hooks check 找出暫存內容與檔名裡的已登記 ID", async () => {
    await withCliEnvironment("cli-hooks-check", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);

      await stageFile(repo, "notes.md", "乾淨內容\n");
      const clean = await runCli(["hooks", "check", "--staged", "--json"], env, repo);
      expect(clean.exitCode).toBe(0);
      const cleanPayload = parseJson<HookCheckPayload>(clean.stdout);
      expect(cleanPayload.ok).toBe(true);
      expect(cleanPayload.registered).toBe(1);
      expect(cleanPayload.findings).toEqual([]);

      await stageFile(repo, `${workId}.txt`, "檔名帶識別碼\n");
      const dirty = await runCli(["hooks", "check", "--staged", "--json"], env, repo);
      expect(dirty.exitCode).toBe(1);
      const dirtyPayload = parseJson<HookCheckPayload>(dirty.stdout);
      expect(dirtyPayload.ok).toBe(false);
      expect(dirtyPayload.findings.some((finding) => finding.id === workId)).toBe(true);
      expect(dirtyPayload.findings.some((finding) => finding.path.endsWith(`${workId}.txt`))).toBe(
        true,
      );
    });
  }, 30_000);

  test("超過 maxBuffer 的大 diff 不會因 ENOBUFS 靜默放行", async () => {
    await withCliEnvironment("cli-hooks-check-big-diff", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);

      // 單一檔案就超過 execFileSync 預設 1 MiB 緩衝上限。
      const filler = "x".repeat(2 * 1024 * 1024);
      await stageFile(repo, "big.txt", `${filler}\n請參考 ${workId}\n`);

      const result = await runCli(["hooks", "check", "--staged", "--json"], env, repo);
      expect(result.exitCode).toBe(1);
      const payload = parseJson<HookCheckPayload>(result.stdout);
      expect(payload.findings.some((finding) => finding.id === workId)).toBe(true);
    });
  }, 30_000);

  test("使用者設定 diff.external 時仍會抓到暫存內容裡的 ID", async () => {
    await withCliEnvironment("cli-hooks-check-ext-diff", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);
      await runGit(repo, ["config", "diff.external", "true"]);

      await stageFile(repo, "notes.md", `請參考 ${workId} 的說明\n`);
      const result = await runCli(["hooks", "check", "--staged", "--json"], env, repo);
      expect(result.exitCode).toBe(1);
      const payload = parseJson<HookCheckPayload>(result.stdout);
      expect(payload.findings.some((finding) => finding.id === workId)).toBe(true);
    });
  }, 30_000);

  test("非 ASCII 檔名不會被跳脫，finding 路徑維持原樣", async () => {
    await withCliEnvironment("cli-hooks-check-quotepath", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);

      await stageFile(repo, "報告.md", `請參考 ${workId} 的說明\n`);
      const result = await runCli(["hooks", "check", "--staged", "--json"], env, repo);
      expect(result.exitCode).toBe(1);
      const payload = parseJson<HookCheckPayload>(result.stdout);
      expect(payload.findings).toEqual([
        { id: workId, path: "報告.md", line: 1, text: `請參考 ${workId} 的說明` },
      ]);
    });
  }, 30_000);

  test("git hook 帶進來的 GIT_DIR 不會讓 hooks check 誤報 NOT_GIT_REPOSITORY", async () => {
    await withCliEnvironment("cli-hooks-git-env", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const other = await createRepo(join(context.root, "other"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedRegisteredWork(repo, context.home, env);

      await stageFile(repo, "notes.md", `請參考 ${workId} 的說明\n`);
      // git 跑 hook 或 rebase -x 時會設定這些變數，指向別的 repo 也不能影響檢查。
      const hookEnv = {
        ...env,
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git", "index"),
        GIT_COMMON_DIR: join(other, ".git"),
      };
      const result = await runCli(["hooks", "check", "--staged", "--json"], hookEnv, repo);
      expect(result.exitCode).toBe(1);
      const payload = parseJson<HookCheckPayload>(result.stdout);
      expect(payload.findings.some((finding) => finding.id === workId)).toBe(true);
    });
  }, 30_000);

  test("資料庫不存在時 hook check 不阻擋提交", async () => {
    await withCliEnvironment("cli-hooks-no-db", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const payload = "work-00000000-0000-4000-8000-000000000000";
      await stageFile(repo, "notes.md", `${payload}\n`);

      const result = await runCli(["hooks", "check", "--staged", "--json"], context.env, repo);
      expect(result.exitCode).toBe(0);
      expect(parseJson<HookCheckPayload>(result.stdout).registered).toBe(0);
    });
  }, 30_000);
});

describe("prepare-commit-msg trailer hook", () => {
  test("預設不裝 prepare-commit-msg，帶旗標才安裝，status 看得到", async () => {
    await withCliEnvironment("cli-hooks-prepare-install", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const preparePath = prepareCommitMsgPath(repo);

      const plain = await runCli(["hooks", "install", "--project", repo, "--json"], context.env);
      expect(plain.exitCode).toBe(0);
      expect(parseJson<HookInstallPayload>(plain.stdout).prepareCommitMsg).toBeNull();
      expect(existsSync(preparePath)).toBe(false);

      const plainStatus = await runCli(
        ["hooks", "status", "--project", repo, "--json"],
        context.env,
      );
      expect(plainStatus.exitCode).toBe(0);
      const plainPayload = parseJson<HookStatusPayload>(plainStatus.stdout);
      expect(plainPayload).toMatchObject({ installed: true, managed: true, foreign: false });
      expect(plainPayload.prepareCommitMsg).toMatchObject({
        hookPath: preparePath,
        installed: false,
        managed: false,
        foreign: false,
      });

      const withPrepare = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg", "--json"],
        context.env,
      );
      expect(withPrepare.exitCode).toBe(0);
      const preparePayload = parseJson<HookInstallPayload>(withPrepare.stdout);
      expect(preparePayload.status).toBe("unchanged");
      expect(preparePayload.prepareCommitMsg).toMatchObject({
        hookPath: preparePath,
        status: "installed",
      });
      expect(preparePayload.blockedPaths).toEqual([]);

      expect(existsSync(preparePath)).toBe(true);
      const content = readFileSync(preparePath, "utf8");
      expect(content).toContain("smilework-managed-hook");
      expect(content).toContain('hooks trailer "$1" "$2"');
      expect(statSync(preparePath).mode & 0o111).not.toBe(0);

      const status = await runCli(["hooks", "status", "--project", repo, "--json"], context.env);
      expect(parseJson<HookStatusPayload>(status.stdout).prepareCommitMsg).toMatchObject({
        installed: true,
        managed: true,
        foreign: false,
      });

      const again = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg", "--json"],
        context.env,
      );
      expect(parseJson<HookInstallPayload>(again.stdout).prepareCommitMsg).toMatchObject({
        status: "unchanged",
      });
    });
  }, 30_000);

  test("foreign 或 symlink 的 prepare-commit-msg 不被覆蓋，uninstall 也不刪除", async () => {
    await withCliEnvironment("cli-hooks-prepare-foreign", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const preparePath = prepareCommitMsgPath(repo);
      const foreign = "#!/bin/sh\necho 我的 prepare-commit-msg\n";
      writeFileSync(preparePath, foreign, { encoding: "utf8", mode: 0o755 });

      const blocked = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg", "--json"],
        context.env,
      );
      expect(blocked.exitCode).toBe(1);
      const blockedPayload = parseJson<HookInstallPayload>(blocked.stdout);
      expect(blockedPayload.status).toBe("blocked");
      expect(blockedPayload.blockedPaths).toEqual([preparePath]);
      expect(readFileSync(preparePath, "utf8")).toBe(foreign);
      // 被擋下時不留下半套安裝。
      expect(existsSync(hookPath(repo))).toBe(false);

      const target = join(context.root, "foreign-prepare.sh");
      writeFileSync(target, foreign, "utf8");
      rmSync(preparePath, { force: true });
      symlinkSync(target, preparePath);
      const symlinkBlocked = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg", "--json"],
        context.env,
      );
      expect(symlinkBlocked.exitCode).toBe(1);
      expect(parseJson<HookInstallPayload>(symlinkBlocked.stdout).blockedPaths).toEqual([
        preparePath,
      ]);
      expect(lstatSync(preparePath).isSymbolicLink()).toBe(true);
      expect(readFileSync(preparePath, "utf8")).toBe(foreign);

      rmSync(preparePath, { force: true });
      const installed = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg", "--json"],
        context.env,
      );
      expect(installed.exitCode).toBe(0);
      writeFileSync(preparePath, foreign, { encoding: "utf8", mode: 0o755 });

      const removed = await runCli(
        ["hooks", "uninstall", "--project", repo, "--json"],
        context.env,
      );
      expect(removed.exitCode).toBe(0);
      const removedPayload = parseJson<{
        status: string;
        prepareCommitMsg: { status: string };
      }>(removed.stdout);
      expect(removedPayload.status).toBe("removed");
      expect(removedPayload.prepareCommitMsg.status).toBe("foreign");
      expect(existsSync(hookPath(repo))).toBe(false);
      expect(readFileSync(preparePath, "utf8")).toBe(foreign);
    });
  }, 30_000);

  test("分支綁定進行中工作時 commit 附加 trailer，重跑不重複附加", async () => {
    await withCliEnvironment("cli-hooks-trailer", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      await runCli(["hooks", "install", "--project", repo, "--prepare-commit-msg"], env);

      await stageFile(repo, "feature.txt", "新功能的內容\n");
      await commitWithEnvironment(repo, ["commit", "-m", "feat: add feature"], env);
      const committed = await commitMessage(repo);
      expect(committed).toContain("feat: add feature");
      expect(committed).toContain(`SmileWork-Id: ${workId}`);
      expect(countOccurrences(committed, "SmileWork-Id:")).toBe(1);

      // amend 時訊息已含同一個 trailer，不重複附加。
      await commitWithEnvironment(repo, ["commit", "--amend", "--no-edit"], env);
      const amended = await commitMessage(repo);
      expect(amended).toContain(`SmileWork-Id: ${workId}`);
      expect(countOccurrences(amended, "SmileWork-Id:")).toBe(1);

      // 最後一段已是 trailer 區塊時直接接在後面，不再插入空行。
      const messageFile = join(context.root, "commit-message.txt");
      writeFileSync(messageFile, "feat: trailer block\n\nRefs: 42\n", "utf8");
      await stageFile(repo, "second.txt", "第二個檔案\n");
      await commitWithEnvironment(repo, ["commit", "-F", messageFile], env);
      const withBlock = await commitMessage(repo);
      expect(withBlock).toContain(`Refs: 42\nSmileWork-Id: ${workId}`);
      expect(countOccurrences(withBlock, "SmileWork-Id:")).toBe(1);
    });
  }, 30_000);

  test("prepare-commit-msg 環境裡的 GIT_DIR 不會讓 trailer 查無工作", async () => {
    await withCliEnvironment("cli-hooks-trailer-git-env", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });

      const messageFile = join(context.root, "git-env-message.txt");
      writeFileSync(messageFile, "feat: git env\n", "utf8");
      // git 在跑 prepare-commit-msg 時會把 GIT_DIR 等變數傳給 hook。
      const hookEnv = { ...env, GIT_DIR: join(context.root, "missing", ".git") };
      const applied = await runCli(["hooks", "trailer", messageFile, "message"], hookEnv, repo);
      expect(applied.exitCode).toBe(0);
      expect(readFileSync(messageFile, "utf8")).toContain(`SmileWork-Id: ${workId}`);
    });
  }, 30_000);

  test("commit -v 的剪裁線：trailer 插在剪裁線之前，剪裁線與 diff 逐字保留", async () => {
    await withCliEnvironment("cli-hooks-trailer-scissors", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      await runCli(["hooks", "install", "--project", repo, "--prepare-commit-msg"], env);

      const messageFile = join(context.root, "verbose-message.txt");
      const head = "feat: verbose commit";
      writeFileSync(messageFile, [head, ...verboseTail()].join("\n"), "utf8");

      const applied = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(applied.exitCode).toBe(0);
      expect(applied.stderr).toBe("");

      // trailer 要在說明註解與剪裁線之前，剪裁線與其後的 diff 一個位元都不能動。
      const expected = [head, "", `SmileWork-Id: ${workId}`, ...verboseTail()].join("\n");
      const written = readFileSync(messageFile, "utf8");
      expect(written).toBe(expected);
      expect(written.indexOf(`SmileWork-Id: ${workId}`)).toBeLessThan(
        written.indexOf(SCISSORS_LINE),
      );

      // 同一個訊息檔再跑一次時，剪裁線前已有 trailer 就不再附加。
      const again = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(again.exitCode).toBe(0);
      expect(readFileSync(messageFile, "utf8")).toBe(expected);
    });
  }, 30_000);

  test("diff 裡出現 trailer 樣式的文字不影響判斷", async () => {
    await withCliEnvironment("cli-hooks-trailer-scissors-diff", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      await runCli(["hooks", "install", "--project", repo, "--prepare-commit-msg"], env);

      const messageFile = join(context.root, "verbose-noise.txt");
      const head = "feat: verbose commit";
      // diff 裡原樣出現同一筆工作的 trailer 文字，不能因此判定「已存在」。
      const diffLines = [`+	SmileWork-Id: ${workId}`];
      writeFileSync(messageFile, [head, ...verboseTail(diffLines)].join("\n"), "utf8");

      const applied = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(applied.exitCode).toBe(0);

      const expected = [head, "", `SmileWork-Id: ${workId}`, ...verboseTail(diffLines)].join("\n");
      const written = readFileSync(messageFile, "utf8");
      expect(written).toBe(expected);
      // 一份是補上的 trailer，一份是 diff 內容；兩者都在，而且只有前者在剪裁線之前。
      expect(countOccurrences(written, `SmileWork-Id: ${workId}`)).toBe(2);
      expect(written.indexOf(`SmileWork-Id: ${workId}`)).toBeLessThan(
        written.indexOf(SCISSORS_LINE),
      );

      // 剪裁線前已有同一筆 trailer 時不再附加，diff 裡那一份也不會被誤認。
      const again = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(again.exitCode).toBe(0);
      expect(readFileSync(messageFile, "utf8")).toBe(expected);
    });
  }, 30_000);

  test("git commit -v 之後提交訊息保留 trailer，diff 不會進到訊息", async () => {
    await withCliEnvironment("cli-hooks-trailer-verbose-commit", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      await runCli(["hooks", "install", "--project", repo, "--prepare-commit-msg"], env);

      await stageFile(repo, "verbose.txt", "verbose 的內容\n");
      const template = join(context.root, "template.txt");
      writeFileSync(template, "feat: verbose commit\n", "utf8");
      // commit -v 只在使用編輯器時把剪裁線與 diff 接進訊息檔；編輯器原樣放行，
      // 所以提交訊息會是由 hook 放進剪裁線之前的那份內容。
      await commitWithEnvironment(repo, ["commit", "-v", "-t", template], {
        ...env,
        GIT_EDITOR: "true",
      });

      const committed = await commitMessage(repo);
      expect(committed).toBe(`feat: verbose commit\n\nSmileWork-Id: ${workId}`);
      expect(committed).not.toContain("diff --git");
    });
  }, 30_000);

  test("未綁定、非進行中、多筆綁定或沒有資料庫時 commit 成功且訊息不變", async () => {
    await withCliEnvironment("cli-hooks-trailer-skip", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };

      const noDatabase = await createRepo(join(context.root, "repo-no-db"));
      await runCli(["hooks", "install", "--project", noDatabase, "--prepare-commit-msg"], env);
      await stageFile(noDatabase, "a.txt", "a\n");
      await commitWithEnvironment(noDatabase, ["commit", "-m", "chore: no database"], env);
      expect(await commitMessage(noDatabase)).toBe("chore: no database");

      const unbound = await createRepo(join(context.root, "repo-unbound"));
      seedBoundWork(unbound, context.home, env, { status: "in_progress", branchName: null });
      await runCli(["hooks", "install", "--project", unbound, "--prepare-commit-msg"], env);
      await stageFile(unbound, "b.txt", "b\n");
      await commitWithEnvironment(unbound, ["commit", "-m", "chore: unbound work"], env);
      expect(await commitMessage(unbound)).toBe("chore: unbound work");

      const notInProgress = await createRepo(join(context.root, "repo-open"));
      seedBoundWork(notInProgress, context.home, env, { status: "open", branchName: "main" });
      await runCli(["hooks", "install", "--project", notInProgress, "--prepare-commit-msg"], env);
      await stageFile(notInProgress, "c.txt", "c\n");
      await commitWithEnvironment(notInProgress, ["commit", "-m", "chore: open work only"], env);
      expect(await commitMessage(notInProgress)).toBe("chore: open work only");

      const multiple = await createRepo(join(context.root, "repo-multiple"));
      seedBoundWork(multiple, context.home, env, { status: "in_progress", branchName: "main" });
      seedBoundWork(multiple, context.home, env, { status: "in_progress", branchName: "main" });
      await runCli(["hooks", "install", "--project", multiple, "--prepare-commit-msg"], env);
      await stageFile(multiple, "d.txt", "d\n");
      await commitWithEnvironment(multiple, ["commit", "-m", "chore: two bound works"], env);
      expect(await commitMessage(multiple)).toBe("chore: two bound works");
    });
  }, 30_000);

  test("hooks trailer 在缺檔或沒有參數時 exit 0 且不輸出", async () => {
    await withCliEnvironment("cli-hooks-trailer-safe", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));

      const missing = await runCli(
        ["hooks", "trailer", join(context.root, "nope.txt")],
        context.env,
        repo,
      );
      expect(missing.exitCode).toBe(0);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toBe("");

      const noArgs = await runCli(["hooks", "trailer"], context.env, repo);
      expect(noArgs.exitCode).toBe(0);
      expect(noArgs.stdout).toBe("");
      expect(noArgs.stderr).toBe("");

      const outsideRepo = await runCli(
        ["hooks", "trailer", join(context.root, "nope.txt"), "message"],
        context.env,
        context.root,
      );
      expect(outsideRepo.exitCode).toBe(0);
      expect(outsideRepo.stderr).toBe("");
    });
  }, 30_000);

  test("merge／squash 來源與 detached HEAD 不附加 trailer", async () => {
    await withCliEnvironment("cli-hooks-trailer-source", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      seedBoundWork(repo, context.home, env, { status: "in_progress", branchName: "main" });
      const messageFile = join(context.root, "message.txt");

      writeFileSync(messageFile, "feat: merge style\n", "utf8");
      for (const source of ["merge", "squash"]) {
        const skipped = await runCli(["hooks", "trailer", messageFile, source], env, repo);
        expect(skipped.exitCode).toBe(0);
        expect(skipped.stderr).toBe("");
        expect(readFileSync(messageFile, "utf8")).toBe("feat: merge style\n");
      }

      const applied = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(applied.exitCode).toBe(0);
      expect(readFileSync(messageFile, "utf8")).toContain("SmileWork-Id: ");

      writeFileSync(messageFile, "feat: detached\n", "utf8");
      await runGit(repo, ["checkout", "--detach"]);
      const detached = await runCli(["hooks", "trailer", messageFile, "message"], env, repo);
      expect(detached.exitCode).toBe(0);
      expect(readFileSync(messageFile, "utf8")).toBe("feat: detached\n");
    });
  }, 30_000);

  test("同時安裝兩種 hook 時 pre-commit 仍會阻擋含工作 ID 的提交", async () => {
    await withCliEnvironment("cli-hooks-precommit-kept", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      const workId = seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      const installed = await runCli(
        ["hooks", "install", "--project", repo, "--prepare-commit-msg"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      await stageFile(repo, "leak.md", `請參考 ${workId} 的說明\n`);
      const blocked = await gitWithEnvironment(repo, ["commit", "-m", "chore: leak"], env);
      expect(blocked.exitCode).not.toBe(0);
      expect(blocked.stderr).toContain(workId);
      expect(await commitMessage(repo)).toBe("initial");
    });
  }, 30_000);
});

describe("commit message trailer 的插入位置", () => {
  /** git commit 自己寫進訊息檔的 `#` 說明註解；註解之前的內容才是使用者要提交的訊息。 */
  const COMMENT_BLOCK = [
    "# Please enter the commit message for your changes. Lines starting",
    "# with '#' will be ignored, and an empty message aborts the commit.",
    "#",
    "# On branch main",
    "# Changes to be committed:",
    "#\tmodified:   feature.txt",
    "#",
  ].join("\n");

  test("appendTrailer 把 trailer 插在第一個 # 註解區塊之前", () => {
    const workId = "work-trailer-unit-1";
    const result = appendTrailer(`feat: add feature\n\n${COMMENT_BLOCK}\n`, workId);

    expect(result).toContain(formatTrailer(workId));
    expect(result.indexOf(formatTrailer(workId))).toBeLessThan(result.indexOf("# Please enter"));
    expect(result).toContain(COMMENT_BLOCK);
    expect(hasTrailer(result, workId)).toBe(true);
  });

  test("註解之前沒有任何訊息內容時 appendTrailer 不改動訊息", () => {
    const message = `\n${COMMENT_BLOCK}\n`;
    expect(appendTrailer(message, "work-trailer-unit-2")).toBe(message);
  });

  test("互動式 commit 留空訊息時不會因為 hook 塞入 trailer 而完成空提交", async () => {
    await withCliEnvironment("cli-hooks-empty-message", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      const env = {
        ...context.env,
        SMILEWORK_ACTOR: "build",
        SMILEWORK_MODEL: "test-model",
      };
      seedBoundWork(repo, context.home, env, {
        status: "in_progress",
        branchName: "main",
      });
      await runCli(["hooks", "install", "--project", repo, "--prepare-commit-msg"], env);

      await stageFile(repo, "feature.txt", "新功能的內容\n");
      const before = await runGit(repo, ["rev-parse", "HEAD"]);

      // GIT_EDITOR=true 等於使用者在編輯器直接存檔：訊息檔只剩 git 的 # 說明註解。
      const commit = await gitWithEnvironment(repo, ["commit"], {
        ...env,
        GIT_EDITOR: "true",
      });
      expect(commit.exitCode).not.toBe(0);
      expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(before);
    });
  }, 30_000);
});

/** 參數解析的邊界直接呼叫命令模組，不必為每個情境再開一次 CLI 子行程。 */
async function withInProcessEnvironment<T>(
  prefix: string,
  run: (context: CliEnvironment) => Promise<T>,
): Promise<T> {
  return withCliEnvironment(prefix, async (context) => {
    const previous = process.env;
    process.env = { ...context.env };
    try {
      return await run(context);
    } finally {
      process.env = previous;
    }
  });
}

/** 命令會把 JSON 或用法寫到 stdout；測試期間截下來，才不會污染其他測試的輸出。 */
async function captureStdout(
  run: () => number | Promise<number>,
): Promise<{ exitCode: number; stdout: string }> {
  const originalWrite = process.stdout.write;
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { exitCode: await run(), stdout };
  } finally {
    process.stdout.write = originalWrite;
  }
}

describe("hooks 參數解析邊界", () => {
  test("布林旗標不會吃掉後面的子命令", async () => {
    await withInProcessEnvironment("cli-hooks-bool-flag", async (context) => {
      const repo = await createRepo(join(context.root, "repo"));
      // --json 後面的 status 是子命令，不該被當成 --json 的值。
      const result = await captureStdout(() =>
        hooksCommand.run(["--json", "status", "--project", repo]),
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('"hookPath"');
    });
  }, 30_000);

  test("--project 的值剛好是 -h 時走錯誤處理，不會被當成求助", async () => {
    await withInProcessEnvironment("cli-hooks-dash-h-value", async () => {
      const result = await captureStdout(() => hooksCommand.run(["status", "--project", "-h"]));
      expect(result.exitCode).toBe(1);
      expect(result.stdout).not.toContain("用法：smilework hooks");
    });
  }, 30_000);

  test("hooks --help 與 -h 仍會印出用法", async () => {
    await withInProcessEnvironment("cli-hooks-help", async () => {
      for (const flag of ["--help", "-h"]) {
        const result = await captureStdout(() => hooksCommand.run([flag]));
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("用法：smilework hooks");
      }
    });
  }, 30_000);
});

async function runHook(
  path: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([path], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}
