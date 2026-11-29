import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { openDatabase } from "../../src/db/index.ts";
import { createToolContext } from "../../src/mcp/context.ts";
import type { ToolContext } from "../../src/mcp/types.ts";
import { tool } from "../../src/tools/verify/verify-run.ts";
import { buildErrorSignature, normalizeErrorLine } from "../../src/verify/output.ts";
import { insertTestWorkItem } from "../helpers/db.ts";
import { createGitRepo } from "../helpers/git.ts";
import { withTempHome } from "../helpers/temp.ts";

interface ToolResponse {
  ok: boolean;
  code?: string;
  summary?: string;
  message?: string;
  data?: Record<string, unknown>;
}

interface LoopBreaker {
  tripped: boolean;
  reason: string | null;
  consecutiveSameErrors: number;
  failedAttempts: number;
  errorSignature: string | null;
  workStatus: string;
  workVersion: number;
  statusChanged: boolean;
}

interface LoopFixture {
  home: string;
  project: string;
  db: Database;
  context: ToolContext;
  workId: string;
  install(name: string, body: string): void;
  touchRepo(file: string, content: string): void;
  setMaxAttempts(value: number | null): void;
  work(): { status: string; version: number };
  loopBreakerEvents(): Array<{ details: string | null }>;
  evidenceDetails(evidenceId: string): Record<string, unknown>;
}

async function withLoopFixture(
  options: { status?: string; maxVerifyAttempts?: number | null },
  run: (fixture: LoopFixture) => Promise<void>,
): Promise<void> {
  await withTempHome("loop-breaker", async (home, root) => {
    const project = await createGitRepo(join(root, "project"));
    const db = openDatabase({ home });
    const context = createToolContext({
      env: {
        SMILEWORK_HOME: home,
        SMILEWORK_PROJECT: project,
        SMILEWORK_ACTOR: "test-agent",
        SMILEWORK_MODEL: "test-model",
      },
      cwd: project,
      db,
    });
    const projectContext = context.resolveProject();
    const workId = insertTestWorkItem(db, {
      projectId: projectContext.projectId,
      workId: "work-loop-1",
      status: options.status ?? "in_progress",
    });
    if (options.maxVerifyAttempts !== undefined) {
      db.query("UPDATE work_items SET max_verify_attempts = ? WHERE work_id = ?").run(
        options.maxVerifyAttempts,
        workId,
      );
    }

    const fakeBin = join(root, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`;

    const fixture: LoopFixture = {
      home,
      project,
      db,
      context,
      workId,
      install(name, body) {
        const path = join(fakeBin, name);
        writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
        chmodSync(path, 0o755);
      },
      touchRepo(file, content) {
        writeFileSync(join(project, file), content, "utf8");
      },
      setMaxAttempts(value) {
        db.query("UPDATE work_items SET max_verify_attempts = ? WHERE work_id = ?").run(value, workId);
      },
      work() {
        const row = db
          .query<{ status: string; version: number }, [string]>(
            "SELECT status, version FROM work_items WHERE work_id = ?",
          )
          .get(workId);
        if (!row) throw new Error(`work not found: ${workId}`);
        return row;
      },
      loopBreakerEvents() {
        return db
          .query<{ details: string | null }, [string]>(
            "SELECT details FROM events WHERE work_id = ? AND kind = 'loop_breaker'",
          )
          .all(workId);
      },
      evidenceDetails(evidenceId) {
        const row = db
          .query<{ details: string | null }, [string]>(
            "SELECT details FROM evidence WHERE evidence_id = ?",
          )
          .get(evidenceId);
        return JSON.parse(row?.details ?? "{}") as Record<string, unknown>;
      },
    };

    try {
      await run(fixture);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      db.close();
    }
  });
}

async function verifyBun(fixture: LoopFixture): Promise<{
  response: ToolResponse;
  data: Record<string, unknown>;
  evidenceId: string;
  errorSignature: string | null;
  loopBreaker: LoopBreaker | undefined;
}> {
  const response = (await tool.handler(
    { workId: fixture.workId, runner: "bun", script: "test" },
    fixture.context,
  )) as ToolResponse;
  const data = response.data ?? {};
  const evidence = data.evidence as { evidenceId: string; errorSignature?: string | null };
  return {
    response,
    data,
    evidenceId: evidence.evidenceId,
    errorSignature: evidence.errorSignature ?? null,
    loopBreaker: data.loopBreaker as LoopBreaker | undefined,
  };
}

const FIXED_ERROR = [
  'printf "src/app.test.ts:12:3 FAIL adds two numbers\\n" >&2',
  'printf "  expected 3 to be 4\\n" >&2',
  "exit 1",
].join("\n");

describe("verify_run 的錯誤簽章", () => {
  test("時間戳、耗時與位址等雜訊不影響簽章", () => {
    const first = buildErrorSignature(
      "",
      "FAIL src/app.test.ts after 12ms at 2026-11-29T14:01:00.123Z (0xdeadbeef)\n",
    );
    const second = buildErrorSignature(
      "",
      "FAIL src/app.test.ts after 940ms at 2026-11-30T09:00:00.500Z (0xc0ffee)\n",
    );
    const other = buildErrorSignature("", "FAIL src/other.test.ts after 12ms\n");

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(other).not.toBe(first);
  });

  test("優先使用 errorHighlights，沒有錯誤重點時用輸出的尾端", () => {
    const highlighted = buildErrorSignature("step 1\nstep 2\n", "ERROR 破掉了\n");
    expect(highlighted).toBe(buildErrorSignature("", "ERROR 破掉了\n"));

    const tailed = buildErrorSignature("compile start\nno matching errors here\n", "");
    expect(tailed).toBe(buildErrorSignature("compile start\nno matching errors here\n", ""));
    expect(tailed).not.toBe(buildErrorSignature("nothing at all\n", ""));
  });

  test("沒有輸出時逾時與空輸出的簽章不同", () => {
    expect(buildErrorSignature("", "", { timedOut: true })).not.toBe(
      buildErrorSignature("", "", {}),
    );
    expect(normalizeErrorLine("\u001b[31mERROR\u001b[0m  連線中斷  12ms")).toBe(
      "ERROR 連線中斷",
    );
  });

  test("失敗時寫入決定性 errorSignature，時間戳不同仍得到同一個簽章", async () => {
    await withLoopFixture({}, async (fixture) => {
      const counter = join(fixture.home, "counter");
      fixture.install(
        "bun",
        [
          `n=$(cat "${counter}" 2>/dev/null || echo 0)`,
          "n=$((n+1))",
          `echo "$n" > "${counter}"`,
          'printf "[2026-11-29T14:0%s:00.123Z] ERROR  build failed in app.test.ts\\n" "$n" >&2',
          "exit 1",
        ].join("\n"),
      );

      const first = await verifyBun(fixture);
      const second = await verifyBun(fixture);
      expect(first.errorSignature).toMatch(/^[0-9a-f]{64}$/);
      expect(second.errorSignature).toBe(first.errorSignature);

      expect(fixture.evidenceDetails(first.evidenceId).errorSignature).toBe(first.errorSignature);
      expect(fixture.evidenceDetails(second.evidenceId).errorSignature).toBe(second.errorSignature);
      // 只失敗兩次、指紋也沒變，不會熔斷。
      expect(first.loopBreaker).toBeUndefined();
      expect(second.loopBreaker).toBeUndefined();
      expect(fixture.work()).toMatchObject({ status: "in_progress", version: 1 });
    });
  });

  test("通過時不寫入 errorSignature", async () => {
    await withLoopFixture({}, async (fixture) => {
      fixture.install("bun", 'printf "TESTS: 3 passed\\n"');

      const result = await verifyBun(fixture);
      expect(result.data.passed).toBe(true);
      expect(result.data.errorSignature).toBeUndefined();
      expect(fixture.evidenceDetails(result.evidenceId)).not.toHaveProperty("errorSignature");
    });
  });
});

describe("verify_run 的迴圈熔斷", () => {
  test("連續 3 次相同錯誤且每次都改過程式碼時，自動轉 blocked 並寫入稽核事件", async () => {
    await withLoopFixture({}, async (fixture) => {
      fixture.install("bun", FIXED_ERROR);

      const first = await verifyBun(fixture);
      fixture.touchRepo("notes-1.txt", "第一次修正\n");
      const second = await verifyBun(fixture);
      fixture.touchRepo("notes-2.txt", "第二次修正\n");
      const third = await verifyBun(fixture);

      expect(first.loopBreaker).toBeUndefined();
      expect(second.loopBreaker).toBeUndefined();
      expect(third.loopBreaker).toMatchObject({
        tripped: true,
        reason: "repeated-same-error",
        consecutiveSameErrors: 3,
        failedAttempts: 3,
        errorSignature: third.errorSignature,
        workStatus: "blocked",
        workVersion: 2,
        statusChanged: true,
      });
      expect(third.data.errorSignature).toBe(third.loopBreaker?.errorSignature);

      expect(fixture.work()).toMatchObject({ status: "blocked", version: 2 });
      const events = fixture.loopBreakerEvents();
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]?.details ?? "{}")).toMatchObject({
        reason: "repeated-same-error",
        consecutiveSameErrors: 3,
        failedAttempts: 3,
        fromStatus: "in_progress",
        toStatus: "blocked",
        evidenceId: third.evidenceId,
      });
    });
  });

  test("沒改過程式碼的重複失敗不算迴圈", async () => {
    await withLoopFixture({}, async (fixture) => {
      fixture.install("bun", FIXED_ERROR);

      for (let run = 0; run < 3; run++) {
        const result = await verifyBun(fixture);
        expect(result.loopBreaker).toBeUndefined();
      }
      expect(fixture.work()).toMatchObject({ status: "in_progress", version: 1 });
      expect(fixture.loopBreakerEvents()).toHaveLength(0);
    });
  });

  test("中間有通過就重新計算連續失敗次數", async () => {
    await withLoopFixture({}, async (fixture) => {
      fixture.install("bun", FIXED_ERROR);
      const outcomes: Array<LoopBreaker | undefined> = [];

      for (const step of ["fail", "fail", "pass", "fail", "fail"] as const) {
        fixture.touchRepo(`step-${outcomes.length}.txt`, `${step}\n`);
        fixture.install("bun", step === "pass" ? 'printf "TESTS: 3 passed\\n"' : FIXED_ERROR);
        outcomes.push((await verifyBun(fixture)).loopBreaker);
      }

      expect(outcomes).toEqual([undefined, undefined, undefined, undefined, undefined]);
      expect(fixture.work()).toMatchObject({ status: "in_progress", version: 1 });
    });
  });

  test("達到 maxVerifyAttempts 就熔斷，即使每次錯誤不同", async () => {
    await withLoopFixture({ maxVerifyAttempts: 2 }, async (fixture) => {
      fixture.install("bun", 'printf "ERROR first failure\\n" >&2\nexit 1');
      const first = await verifyBun(fixture);
      expect(first.loopBreaker).toBeUndefined();

      fixture.touchRepo("fix-1.txt", "第一次修正\n");
      fixture.install("bun", 'printf "ERROR second failure\\n" >&2\nexit 1');
      const second = await verifyBun(fixture);

      expect(second.loopBreaker).toMatchObject({
        tripped: true,
        reason: "max-verify-attempts",
        consecutiveSameErrors: 1,
        failedAttempts: 2,
        workStatus: "blocked",
        statusChanged: true,
      });
      expect(fixture.work()).toMatchObject({ status: "blocked", version: 2 });
      expect(fixture.loopBreakerEvents()).toHaveLength(1);
    });
  });

  test("工作不在 in_progress 時只回報熔斷，不改狀態", async () => {
    await withLoopFixture({ status: "review" }, async (fixture) => {
      fixture.install("bun", FIXED_ERROR);

      for (let run = 0; run < 2; run++) {
        fixture.touchRepo(`review-${run}.txt`, "修正\n");
        expect((await verifyBun(fixture)).loopBreaker).toBeUndefined();
      }
      fixture.touchRepo("review-2.txt", "第三次修正\n");
      const third = await verifyBun(fixture);

      expect(third.loopBreaker).toMatchObject({
        tripped: true,
        reason: "repeated-same-error",
        workStatus: "review",
        workVersion: 1,
        statusChanged: false,
      });
      expect(fixture.work()).toMatchObject({ status: "review", version: 1 });
      expect(JSON.parse(fixture.loopBreakerEvents()[0]?.details ?? "{}")).toMatchObject({
        fromStatus: "review",
        toStatus: "review",
      });
    });
  });
});
