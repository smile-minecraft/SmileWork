import { describe, expect, test } from "bun:test";
import type { WorkItem } from "../../../src/domain/work.ts";
import {
  CONTRACT_CONFIG_PATH,
  type VerificationContract,
  type VerificationContractsState,
} from "../../../src/verify/contracts.ts";
import type { GitWorkspaceState } from "../../../src/verify/git-state.ts";
import {
  contractOverrideRecord,
  type EvidenceReference,
  type WorkspaceSnapshot,
} from "../../../src/work/gates.ts";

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

const OVERRIDE_RULING = {
  decision: "contract-override：核心驗證由 CI 代跑",
  rationale: "CI 已通過，本機無法重現",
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

describe("contract-override 稽核內容", () => {
  test("合約全部通過時不記豁免，即使附了 override ruling", () => {
    expect(
      contractOverrideRecord({
        work: work(),
        workspace: workspace(),
        evidence: [evidence()],
        rulings: [OVERRIDE_RULING],
        action: "送審",
      }),
    ).toBeNull();
  });

  test("工作區狀態無法檢查而被豁免時仍留下稽核內容", () => {
    const record = contractOverrideRecord({
      work: work({ scopePaths: ["docs"] }),
      workspace: workspace({ changes: null, changesError: "git diff 失敗" }),
      evidence: [evidence()],
      rulings: [OVERRIDE_RULING],
      action: "結案",
    });
    expect(record).toMatchObject({
      configPath: CONTRACT_CONFIG_PATH,
      action: "結案",
      ruling: { decision: OVERRIDE_RULING.decision },
      matchedPaths: [],
    });
  });

  test("缺少當前指紋的證據而被豁免時留下稽核內容", () => {
    const record = contractOverrideRecord({
      work: work(),
      workspace: workspace(),
      evidence: [],
      rulings: [OVERRIDE_RULING],
      action: "送審",
    });
    expect(record).toMatchObject({
      contracts: ["核心驗證"],
      action: "送審",
      configError: null,
    });
    expect(record?.matchedPaths).toContain("src/verify/contracts.ts");
  });
});
