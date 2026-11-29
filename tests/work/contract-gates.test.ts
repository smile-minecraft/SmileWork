import { describe, expect, test } from "bun:test";
import type { WorkItem } from "../../src/domain/work.ts";
import {
  CONTRACT_CONFIG_PATH,
  CONTRACT_OVERRIDE_EXEMPTION,
  type VerificationContract,
  type VerificationContractsState,
} from "../../src/verify/contracts.ts";
import type { GitWorkspaceState } from "../../src/verify/git-state.ts";
import {
  contractOverrideRecord,
  evaluateContractGate,
  type EvidenceReference,
  type WorkspaceSnapshot,
} from "../../src/work/gates.ts";

const CONTRACT: VerificationContract = {
  name: "核心驗證",
  paths: ["src/verify/**"],
  required: [{ runner: "bun", script: "test", args: [] }],
};

const LOADED: VerificationContractsState = {
  ok: true,
  configPath: CONTRACT_CONFIG_PATH,
  present: true,
  contracts: [CONTRACT],
};

const GIT: GitWorkspaceState = {
  isGitRepo: true,
  gitHead: "head",
  workingTreeClean: false,
  treeFingerprint: "fingerprint-current",
};

function work(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    workId: "work-1",
    projectId: "project-1",
    kind: "task",
    title: "測試工作",
    status: "in_progress",
    resolution: null,
    owner: "build",
    priority: "normal",
    planId: null,
    objective: null,
    nonGoals: [],
    contextRefs: [],
    scopePaths: ["src/verify"],
    acceptance: [],
    risk: "low",
    workType: null,
    requireRepro: false,
    maxVerifyAttempts: null,
    review: null,
    acceptanceResults: null,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdBy: "build",
    updatedBy: "build",
    ...overrides,
  };
}

function workspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    git: { ...GIT },
    changes: {
      baseRef: "head",
      baseSource: "HEAD",
      files: ["src/verify/contracts.ts"],
      findings: [],
    },
    changesError: null,
    contracts: LOADED,
    ...overrides,
  };
}

function evidence(overrides: Partial<EvidenceReference> = {}): EvidenceReference {
  return {
    evidenceId: "evidence-1",
    serverIssued: true,
    exitCode: 0,
    timedOut: false,
    treeFingerprint: "fingerprint-current",
    runner: "bun",
    script: "test",
    args: [],
    ...overrides,
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    work: work(),
    workspace: workspace(),
    evidence: [evidence()],
    rulings: [],
    action: "送審",
    ...overrides,
  };
}

describe("驗證合約閘門", () => {
  test("沒有工作區快照時不檢查合約", () => {
    expect(evaluateContractGate(input({ workspace: null }))).toEqual([]);
  });

  test("合約檔不存在時不影響既有流程", () => {
    const none: VerificationContractsState = {
      ok: true,
      configPath: CONTRACT_CONFIG_PATH,
      present: false,
      contracts: [],
    };
    expect(evaluateContractGate(input({ workspace: workspace({ contracts: none }) }))).toEqual([]);
  });

  test("改動未命中合約路徑時不需要補跑", () => {
    expect(
      evaluateContractGate(
        input({
          work: work({ scopePaths: ["docs"] }),
          workspace: workspace({
            changes: { baseRef: "head", baseSource: "HEAD", files: ["docs/README.md"], findings: [] },
          }),
        }),
      ),
    ).toEqual([]);
  });

  test("命中合約但沒有當前指紋的通過證據時回 CONTRACT_VERIFICATION_REQUIRED", () => {
    const issues = evaluateContractGate(input({ evidence: [] }));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
    expect(issue.message).toContain("核心驗證");
    expect(issue.nextAction).toContain(CONTRACT_OVERRIDE_EXEMPTION);
    expect(issue.data).toMatchObject({
      configPath: CONTRACT_CONFIG_PATH,
      contracts: ["核心驗證"],
      missing: [{ contract: "核心驗證", runner: "bun", script: "test", args: [] }],
      verifyRunSuggestions: [{ workId: "work-1", runner: "bun", script: "test" }],
      currentTreeFingerprint: "fingerprint-current",
    });
  });

  test("低風險工作也套用合約", () => {
    const issues = evaluateContractGate(input({ work: work({ risk: "low" }), evidence: [] }));
    expect(issues).toHaveLength(1);
  });

  test("設定檔格式錯誤時 fail closed 並列出可修正的位置", () => {
    const broken: VerificationContractsState = {
      ok: false,
      configPath: CONTRACT_CONFIG_PATH,
      error: {
        configPath: CONTRACT_CONFIG_PATH,
        reason: "設定檔含有白名單外的驗證指令。",
        issues: ["contracts.0.required[0]：不支援的 runner：sh。"],
      },
    };
    const issues = evaluateContractGate(
      input({
        workspace: workspace({ contracts: broken }),
        work: work({ scopePaths: ["docs"] }),
        evidence: [],
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe("CONTRACT_VERIFICATION_REQUIRED");
    expect(issues[0]!.nextAction).toContain("contracts.0.required[0]");
    expect(issues[0]!.data).toMatchObject({
      configPath: CONTRACT_CONFIG_PATH,
      reason: "設定檔含有白名單外的驗證指令。",
    });
  });

  test("git repo 內無法取得指紋時 fail closed", () => {
    const issues = evaluateContractGate(
      input({ workspace: workspace({ git: { ...GIT, treeFingerprint: null } }) }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain("指紋");
  });

  test("git repo 內無法取得改動檔案時 fail closed", () => {
    const issues = evaluateContractGate(
      input({
        workspace: workspace({ changes: null, changesError: "git diff 失敗" }),
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.data).toMatchObject({
      workspaceProblem: expect.stringContaining("git diff 失敗"),
    });
  });

  test("不是 git repo 時用 scopePaths 比對，沒有指紋的證據可以對上", () => {
    const issues = evaluateContractGate(
      input({
        workspace: workspace({
          git: { isGitRepo: false, gitHead: null, workingTreeClean: null, treeFingerprint: null },
          changes: null,
        }),
        evidence: [evidence({ treeFingerprint: null })],
      }),
    );
    expect(issues).toEqual([]);
  });

  test("contract-override ruling 豁免檢查並留下稽核紀錄", () => {
    const rulings = [
      { decision: "contract-override：核心驗證由 CI 代跑", rationale: "CI 已通過，本機無法重現" },
    ];
    expect(evaluateContractGate(input({ evidence: [], rulings }))).toEqual([]);

    const record = contractOverrideRecord(input({ evidence: [], rulings }));
    expect(record).toMatchObject({
      configPath: CONTRACT_CONFIG_PATH,
      contracts: ["核心驗證"],
      action: "送審",
      ruling: { decision: rulings[0]!.decision },
    });
  });

  test("沒有命中合約時不寫 override 紀錄", () => {
    const rulings = [{ decision: "contract-override", rationale: "不需要" }];
    expect(
      contractOverrideRecord(
        input({
          rulings,
          work: work({ scopePaths: ["docs"] }),
          workspace: workspace({
            changes: { baseRef: "head", baseSource: "HEAD", files: ["docs/a.md"], findings: [] },
          }),
        }),
      ),
    ).toBeNull();
  });
});
