import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectFail, expectOk, withWorkTools, type WorkTestContext } from "./helpers.ts";

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "SmileWork Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "SmileWork Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} 失敗：${result.stderr}`);
}

function commitAll(context: WorkTestContext, message: string): void {
  git(context.projectPath, ["add", "-A"]);
  git(context.projectPath, ["commit", "-m", message]);
}

function writeFile(context: WorkTestContext, path: string, content: string, mode?: number): void {
  const absolute = join(context.projectPath, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
  if (mode !== undefined) chmodSync(absolute, mode);
}

function writeScript(context: WorkTestContext, name: string, body: string): void {
  writeFile(context, `scripts/${name}.sh`, `#!/bin/sh\n${body}\n`, 0o755);
}

function writeContracts(context: WorkTestContext, value: unknown): void {
  writeFile(
    context,
    ".smilework/verify-contracts.json",
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

/** 把合約與腳本提交進 baseCommit，讓它們不算工作改動。 */
function commitContractFixture(context: WorkTestContext, contracts: unknown): void {
  writeContracts(context, contracts);
  commitAll(context, "add verify contracts");
}

const SCRIPT_CONTRACT = {
  version: 1,
  contracts: [
    {
      name: "專案驗證腳本",
      paths: ["scripts/**"],
      required: [{ runner: "script", script: "verify" }],
    },
  ],
};

interface WorkSummary {
  id: string;
  version: number;
  status: string;
}

async function createWork(
  context: WorkTestContext,
  input: Record<string, unknown> = {},
): Promise<WorkSummary> {
  const work = expectOk(
    await context.call("work_create", {
      title: "驗證合約",
      risk: "low",
      ...input,
    }),
  ).data.work;
  return work as WorkSummary;
}

async function claim(context: WorkTestContext, work: WorkSummary): Promise<WorkSummary> {
  return expectOk(
    await context.call("work_update", {
      id: work.id,
      expectedVersion: work.version,
      status: "in_progress",
    }),
  ).data.work as WorkSummary;
}

async function verifyScript(context: WorkTestContext, workId: string, script = "verify") {
  return expectOk(await context.call("verify_run", { workId, runner: "script", script })).data;
}

function expectContractRequired(
  result: ReturnType<typeof expectFail>,
  contractName = "專案驗證腳本",
): void {
  expect(result.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
  expect(result.nextAction).toContain("contract-override");
  expect(result.data).toMatchObject({
    workId: expect.any(String),
    configPath: ".smilework/verify-contracts.json",
    contracts: [contractName],
    missing: [expect.objectContaining({ runner: "script", script: "verify" })],
  });
  expect(result.data.verifyRunSuggestions).toEqual([
    expect.objectContaining({ runner: "script", script: "verify" }),
  ]);
}

describe("路徑連動驗證合約", () => {
  test("沒有合約檔時低風險送審維持原本行為", async () => {
    await withWorkTools(async (context) => {
      writeFile(context, "src/app.ts", "export const value = 1;\n");
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review" });
    });
  });

  test("有合約檔但改動未命中時不額外要求驗證", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, {
        version: 1,
        contracts: [
          { name: "文件", paths: ["docs/**"], required: [{ runner: "script", script: "verify" }] },
        ],
      });
      writeFile(context, "src/app.ts", "export const value = 1;\n");
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });

  test("改動檔案命中合約時，沒有當前指紋的通過證據就擋下送審", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, SCRIPT_CONTRACT);
      const work = await createWork(context);
      const started = await claim(context, work);
      writeFile(context, "scripts/extra.sh", "#!/bin/sh\nexit 0\n", 0o755);

      expectContractRequired(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );
    });
  });

  test("scopePaths 命中合約時，即使沒有實際改動也要求驗證", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, {
        version: 1,
        contracts: [
          {
            name: "核心",
            paths: ["src/verify/**"],
            required: [{ runner: "script", script: "verify" }],
          },
        ],
      });
      const work = await createWork(context, { scopePaths: ["src/verify"] });
      const started = await claim(context, work);

      const blocked = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      expectContractRequired(blocked, "核心");
    });
  });

  test("具備當前指紋的通過證據時可以送審與結案", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      commitContractFixture(context, SCRIPT_CONTRACT);
      const work = await createWork(context, { scopePaths: ["scripts"] });
      const started = await claim(context, work);

      const verified = await verifyScript(context, work.id);
      expect(verified).toMatchObject({ passed: true });

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review" });

      const completed = expectOk(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: submitted.version,
          acceptance: [],
        }),
      ).data;
      expect(completed).toMatchObject({ status: "done" });
    });
  });

  test("舊指紋的通過證據不算數，重跑後才能送審", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      commitContractFixture(context, SCRIPT_CONTRACT);
      const work = await createWork(context, { scopePaths: ["scripts"] });
      const started = await claim(context, work);

      const before = await verifyScript(context, work.id);
      expect(before).toMatchObject({ passed: true });

      writeScript(context, "verify", "echo changed\nexit 0");

      expectContractRequired(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );

      const after = await verifyScript(context, work.id);
      expect(after.treeFingerprint).not.toBe(before.treeFingerprint);

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });

  test("失敗的伺服器證據不能滿足合約", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 1");
      commitContractFixture(context, SCRIPT_CONTRACT);
      const work = await createWork(context, { scopePaths: ["scripts"] });
      const started = await claim(context, work);

      const failed = await verifyScript(context, work.id);
      expect(failed).toMatchObject({ passed: false });

      expectContractRequired(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );
    });
  });

  test("損壞的合約檔讓送審與結案都 fail closed", async () => {
    await withWorkTools(async (context) => {
      writeFile(context, "src/app.ts", "export const value = 1;\n");
      commitContractFixture(context, "{ version: 1, contracts: [ }");
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);

      const reviewBlocked = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      expect(reviewBlocked.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
      expect(reviewBlocked.data).toMatchObject({
        configPath: ".smilework/verify-contracts.json",
      });
      expect(reviewBlocked.nextAction).toContain("JSON");

      const completeBlocked = expectFail(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: started.version,
          acceptance: [],
        }),
      );
      expect(completeBlocked.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
      expect(completeBlocked.data).toMatchObject({
        configPath: ".smilework/verify-contracts.json",
      });
    });
  });

  test("白名單外 runner 的合約檔 fail closed", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, {
        version: 1,
        contracts: [
          { name: "任意指令", paths: ["src/**"], required: [{ runner: "sh", script: "test" }] },
        ],
      });
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);

      const blocked = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      expect(blocked.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
      expect(JSON.stringify(blocked.data)).toContain("sh");
    });
  });

  test("contract-override ruling 豁免合約檢查並寫入稽核事件", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, {
        version: 1,
        contracts: [
          {
            name: "核心",
            paths: ["src/**"],
            required: [{ runner: "bun", script: "test" }],
          },
        ],
      });
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);
      writeFile(context, "src/app.ts", "export const value = 1;\n");

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
          evidence: [
            {
              kind: "ruling",
              summary: "由 CI 代跑驗證",
              details: {
                decision: "contract-override：核心測試由 CI 執行",
                rationale: "本機沒有對應的 bun 測試指令，CI 已提供通過紀錄",
              },
            },
          ],
        }),
      );

      const db = context.openDb();
      try {
        const rows = db
          .query<{ details: string | null }, [string]>(
            "SELECT details FROM events WHERE work_id = ? AND kind = 'contract_override'",
          )
          .all(work.id);
        expect(rows).toHaveLength(1);
        const details = JSON.parse(rows[0]?.details ?? "{}") as Record<string, unknown>;
        expect(details).toMatchObject({
          contracts: ["核心"],
          action: "送審",
          ruling: { decision: "contract-override：核心測試由 CI 執行" },
        });
      } finally {
        db.close();
      }
    });
  });

  test("結案路徑的 contract-override 也會留下稽核事件", async () => {
    await withWorkTools(async (context) => {
      commitContractFixture(context, {
        version: 1,
        contracts: [
          { name: "核心", paths: ["src/**"], required: [{ runner: "bun", script: "test" }] },
        ],
      });
      const work = await createWork(context, { scopePaths: ["src"] });
      const started = await claim(context, work);
      writeFile(context, "src/app.ts", "export const value = 1;\n");

      const ruled = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          evidence: [
            {
              kind: "ruling",
              summary: "由 CI 代跑驗證",
              details: {
                decision: "contract-override：核心測試由 CI 執行",
                rationale: "CI 已提供通過紀錄",
              },
            },
          ],
        }),
      ).data.work as WorkSummary;

      expectOk(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: ruled.version,
          acceptance: [],
        }),
      );

      const db = context.openDb();
      try {
        const rows = db
          .query<{ details: string | null }, [string]>(
            "SELECT details FROM events WHERE work_id = ? AND kind = 'contract_override'",
          )
          .all(work.id);
        expect(rows).toHaveLength(1);
        const details = JSON.parse(rows[0]?.details ?? "{}") as Record<string, unknown>;
        expect(details).toMatchObject({ contracts: ["核心"], action: "結案" });
      } finally {
        db.close();
      }
    });
  });

  test("結案也套用合約：一般的伺服器證據不能取代合約指定的驗證", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      writeScript(context, "check", "exit 0");
      commitContractFixture(context, {
        version: 1,
        contracts: [
          {
            name: "核心",
            paths: ["scripts/**"],
            required: [{ runner: "script", script: "verify" }],
          },
        ],
      });
      const work = await createWork(context, { risk: "medium", scopePaths: ["scripts"] });
      const started = await claim(context, work);

      expectOk(await context.call("verify_run", { workId: work.id, runner: "script", script: "check" }));

      const blocked = expectFail(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: started.version,
          acceptance: [],
        }),
      );
      expectContractRequired(blocked, "核心");

      expectOk(await context.call("verify_run", { workId: work.id, runner: "script", script: "verify" }));
      expectOk(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: started.version,
          acceptance: [],
        }),
      );
    });
  });

  test("合約指定的 cwd 才算數：在別的目錄跑的驗證不能滿足 cwd 合約", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      writeFile(context, "packages/core/scripts/verify.sh", "#!/bin/sh\nexit 0\n", 0o755);
      commitContractFixture(context, {
        version: 1,
        contracts: [
          {
            name: "核心套件",
            paths: ["packages/core/**"],
            required: [{ runner: "script", script: "verify", cwd: "packages/core" }],
          },
        ],
      });
      const work = await createWork(context, { scopePaths: ["packages/core"] });
      const started = await claim(context, work);

      await verifyScript(context, work.id);
      const blocked = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      expectContractRequired(blocked, "核心套件");

      const verified = expectOk(
        await context.call("verify_run", {
          workId: work.id,
          runner: "script",
          script: "verify",
          cwd: "packages/core",
        }),
      ).data;
      expect(verified).toMatchObject({ passed: true });

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });
});
