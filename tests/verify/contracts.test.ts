import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTRACT_CONFIG_PATH,
  loadVerificationContracts,
  matchingContracts,
  missingContractVerifications,
  requestedRunnerArgs,
  verifyRunSuggestion,
  type ContractVerificationEvidence,
  type RequiredVerification,
  type VerificationContract,
} from "../../src/verify/contracts.ts";
import { withTempDir } from "../helpers/temp.ts";

function writeConfig(root: string, value: unknown): void {
  mkdirSync(join(root, ".smilework"), { recursive: true });
  writeFileSync(
    join(root, CONTRACT_CONFIG_PATH),
    typeof value === "string" ? value : JSON.stringify(value),
    "utf8",
  );
}

async function withProject<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  return withTempDir("verify-contracts", async (root) => {
    return run(root);
  });
}

function contract(
  value: Partial<VerificationContract> & Pick<VerificationContract, "name">,
): VerificationContract {
  return { paths: ["src/**"], required: [{ runner: "bun", script: "test", args: [] }], ...value };
}

function required(overrides: Partial<RequiredVerification> = {}): RequiredVerification {
  return { runner: "bun", script: "test", args: [], ...overrides };
}

function evidence(
  overrides: Partial<ContractVerificationEvidence> = {},
): ContractVerificationEvidence {
  return {
    evidenceId: "evidence-1",
    serverIssued: true,
    passed: true,
    treeFingerprint: "fingerprint-current",
    runner: "bun",
    script: "test",
    args: [],
    ...overrides,
  };
}

describe("驗證合約設定檔的讀取", () => {
  test("沒有合約檔時回傳無合約狀態", async () => {
    await withProject((root) => {
      expect(loadVerificationContracts(root)).toEqual({
        ok: true,
        configPath: CONTRACT_CONFIG_PATH,
        present: false,
        contracts: [],
      });
    });
  });

  test("合法設定檔會解析並正規化 script", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "套件驗證",
            paths: ["src/**", "tests/**"],
            required: [
              { runner: "bun", script: "test" },
              { runner: "npm", script: "test:p0", args: ["-t", "contract"] },
            ],
          },
          {
            name: "專案腳本",
            paths: ["scripts/**"],
            required: [{ runner: "script", script: "verify" }],
          },
        ],
      });

      const loaded = loadVerificationContracts(root);
      if (!loaded.ok) throw new Error(loaded.error.reason);
      expect(loaded.present).toBe(true);
      expect(loaded.contracts).toEqual([
        {
          name: "套件驗證",
          paths: ["src/**", "tests/**"],
          required: [
            { runner: "bun", script: "test", args: [] },
            { runner: "npm", script: "test:p0", args: ["-t", "contract"] },
          ],
        },
        {
          name: "專案腳本",
          paths: ["scripts/**"],
          required: [{ runner: "script", script: "verify", args: [] }],
        },
      ]);
    });
  });

  test("直接 runner 省略 script 時正規化成空字串", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "pytest",
            paths: ["tests/**"],
            required: [{ runner: "pytest", args: ["-q"] }],
          },
        ],
      });

      const loaded = loadVerificationContracts(root);
      if (!loaded.ok) throw new Error(loaded.error.reason);
      expect(loaded.contracts[0]?.required[0]).toEqual({
        runner: "pytest",
        script: "test",
        args: ["-q"],
      });
    });
  });

  test("required 的 cwd 會正規化成相對路徑", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "子套件",
            paths: ["packages/app/**"],
            required: [{ runner: "bun", script: "test", cwd: "./packages/app/" }],
          },
        ],
      });

      const loaded = loadVerificationContracts(root);
      if (!loaded.ok) throw new Error(loaded.error.reason);
      expect(loaded.contracts[0]?.required[0]).toEqual({
        runner: "bun",
        script: "test",
        args: [],
        cwd: "packages/app",
      });
    });
  });

  test("required 的 cwd 不接受絕對路徑或跳出專案的相對路徑", async () => {
    for (const cwd of ["/etc", "../outside", "packages/../../outside"]) {
      await withProject((root) => {
        writeConfig(root, {
          version: 1,
          contracts: [
            {
              name: "壞 cwd",
              paths: ["src/**"],
              required: [{ runner: "bun", script: "test", cwd }],
            },
          ],
        });
        expect(loadVerificationContracts(root).ok).toBe(false);
      });
    }
  });

  test("空的 contracts 陣列仍是合法設定，只是沒有合約", async () => {
    await withProject((root) => {
      writeConfig(root, { version: 1, contracts: [] });
      const loaded = loadVerificationContracts(root);
      expect(loaded).toEqual({
        ok: true,
        configPath: CONTRACT_CONFIG_PATH,
        present: true,
        contracts: [],
      });
    });
  });

  test("JSON 損壞時回傳可修正的錯誤", async () => {
    await withProject((root) => {
      writeConfig(root, "{ version: 1, contracts: [ }");
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.configPath).toBe(CONTRACT_CONFIG_PATH);
      expect(loaded.error.reason).toContain("JSON");
      expect(loaded.error.issues.length).toBeGreaterThan(0);
    });
  });

  test("version 不是 1 時 fail closed", async () => {
    await withProject((root) => {
      writeConfig(root, { version: 2, contracts: [] });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("version");
    });
  });

  test("未知欄位不被接受", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "多餘欄位",
            paths: ["src/**"],
            required: [{ runner: "bun", script: "test", timeoutMs: 1000 }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
    });
  });

  test("白名單外的 runner 被拒絕", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "任意指令",
            paths: ["src/**"],
            required: [{ runner: "sh", script: "test" }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("sh");
      expect(loaded.error.reason).toContain("白名單");
    });
  });

  test("套件 runner 的 script 不在 family 內時被拒絕", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "建置",
            paths: ["src/**"],
            required: [{ runner: "bun", script: "build" }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("build");
    });
  });

  test("白名單外的旗標被拒絕", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "pytest 外掛",
            paths: ["tests/**"],
            required: [{ runner: "pytest", args: ["-p", "plugin"] }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("-p");
    });
  });

  test("gradle 只允許重跑與測試篩選", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "gradle",
            paths: ["src/**"],
            required: [{ runner: "gradle", args: ["--info"] }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
    });
  });

  test("script runner 不接受 args", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          {
            name: "腳本",
            paths: ["scripts/**"],
            required: [{ runner: "script", script: "verify", args: ["--fast"] }],
          },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("script runner");
    });
  });

  test("設定檔是 symbolic link 時 fail closed", async () => {
    await withProject((root) => {
      mkdirSync(join(root, ".smilework"), { recursive: true });
      symlinkSync(join(root, "outside.json"), join(root, CONTRACT_CONFIG_PATH));
      writeFileSync(join(root, "outside.json"), JSON.stringify({ version: 1, contracts: [] }));
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.reason).toContain("symbolic link");
    });
  });

  test("重複的合約名稱被拒絕", async () => {
    await withProject((root) => {
      writeConfig(root, {
        version: 1,
        contracts: [
          { name: "重複", paths: ["src/**"], required: [{ runner: "bun", script: "test" }] },
          { name: "重複", paths: ["lib/**"], required: [{ runner: "bun", script: "test" }] },
        ],
      });
      const loaded = loadVerificationContracts(root);
      expect(loaded.ok).toBe(false);
      if (loaded.ok) return;
      expect(loaded.error.issues.join("\n")).toContain("重複");
    });
  });
});

describe("合約路徑比對", () => {
  const contracts = [
    contract({ name: "核心", paths: ["src/verify/**"] }),
    contract({ name: "文件", paths: ["docs/**"] }),
  ];

  test("改動檔案命中 glob 時觸發合約", () => {
    expect(matchingContracts(contracts, ["src/verify/contracts.ts"])).toEqual([contracts[0]!]);
  });

  test("scopePaths 是上層資料夾時也算命中", () => {
    expect(matchingContracts(contracts, ["src"])).toEqual([contracts[0]!]);
  });

  test("scopePaths 也是 glob 時，重疊的子樹仍會命中", () => {
    expect(matchingContracts(contracts, ["src/**"])).toEqual([contracts[0]!]);
    expect(matchingContracts(contracts, ["tests/**"])).toEqual([]);
  });

  test("未命中時不觸發", () => {
    expect(matchingContracts(contracts, ["tests/verify/contracts.test.ts"])).toEqual([]);
  });

  test("多個合約同時命中時全部回傳", () => {
    expect(matchingContracts(contracts, ["src/verify/run.ts", "docs/README.md"])).toEqual([
      contracts[0]!,
      contracts[1]!,
    ]);
  });

  test("glob 對資料夾與 glob 對 glob 的重疊都會命中", () => {
    expect(matchingContracts(contracts, ["src/verify/*.ts"])).toEqual([contracts[0]!]);
    expect(matchingContracts(contracts, ["src/verify/**/*.ts"])).toEqual([contracts[0]!]);
    expect(matchingContracts(contracts, ["src/verify"])).toEqual([contracts[0]!]);
    expect(matchingContracts(contracts, ["src/verifyx/**"])).toEqual([]);
  });
});

describe("合約驗證證據比對", () => {
  const contracts = [
    contract({
      name: "核心",
      required: [
        { runner: "bun", script: "test", args: [] },
        { runner: "script", script: "verify", args: [] },
      ],
    }),
  ];

  test("具備目前指紋的 serverIssued 通過證據時不需要補跑", () => {
    expect(
      missingContractVerifications(
        contracts,
        [
          evidence({ evidenceId: "e1" }),
          evidence({ evidenceId: "e2", runner: "script", script: "verify" }),
        ],
        "fingerprint-current",
      ),
    ).toEqual([]);
  });

  test("舊指紋的證據不算數", () => {
    expect(
      missingContractVerifications(
        contracts,
        [evidence({ treeFingerprint: "fingerprint-old" })],
        "fingerprint-current",
      ),
    ).toEqual([
      { contract: "核心", runner: "bun", script: "test", args: [] },
      { contract: "核心", runner: "script", script: "verify", args: [] },
    ]);
  });

  test("失敗證據、非 serverIssued 證據與 script 不符的證據都不算數", () => {
    const missing = missingContractVerifications(
      contracts,
      [
        evidence({ passed: false }),
        evidence({ serverIssued: false }),
        evidence({ script: "typecheck" }),
      ],
      "fingerprint-current",
    );
    expect(missing).toHaveLength(2);
  });

  test("合約指定 args 時必須完全相符", () => {
    const filtered = [
      contract({
        name: "核心",
        required: [{ runner: "bun", script: "test", args: ["-t", "contract"] }],
      }),
    ];
    expect(
      missingContractVerifications(
        filtered,
        [evidence({ args: ["-t", "other"] })],
        "fingerprint-current",
      ),
    ).toHaveLength(1);
    expect(
      missingContractVerifications(
        filtered,
        [evidence({ args: ["-t", "contract"] })],
        "fingerprint-current",
      ),
    ).toEqual([]);
  });

  test("合約沒指定 args 時，帶了額外篩選參數的執行不算完整驗證", () => {
    expect(
      missingContractVerifications(contracts, [evidence({ args: ["-t", "one"] })], "current"),
    ).toHaveLength(2);
  });

  test("指紋無法取得時只有同樣沒有指紋的證據能對上", () => {
    const withoutFingerprint = [
      evidence({ treeFingerprint: null }),
      evidence({ treeFingerprint: null, runner: "script", script: "verify" }),
    ];
    expect(missingContractVerifications(contracts, withoutFingerprint, null)).toEqual([]);
    expect(
      missingContractVerifications(contracts, [evidence({ treeFingerprint: "abc" })], null),
    ).toHaveLength(2);
  });

  test("證據的 cwd 必須是專案根目錄", () => {
    const satisfied = [
      evidence({ evidenceId: "e1", cwd: "/repo" }),
      evidence({
        evidenceId: "e2",
        runner: "script",
        script: "verify",
        cwd: "/repo/",
      }),
    ];
    expect(
      missingContractVerifications(contracts, satisfied, "fingerprint-current", { root: "/repo" }),
    ).toEqual([]);
  });

  test("在子目錄執行的證據不能冒充根目錄的完整驗證", () => {
    expect(
      missingContractVerifications(
        contracts,
        [evidence({ cwd: "/repo/subpkg" })],
        "fingerprint-current",
        { root: "/repo" },
      ),
    ).toHaveLength(2);
  });

  test("合約指定 cwd 時證據必須在該相對目錄執行", () => {
    const scoped = [
      contract({
        name: "子套件",
        required: [{ runner: "bun", script: "test", args: [], cwd: "packages/app" }],
      }),
    ];
    expect(
      missingContractVerifications(
        scoped,
        [evidence({ cwd: "/repo/packages/app" })],
        "fingerprint-current",
        { root: "/repo" },
      ),
    ).toEqual([]);
    expect(
      missingContractVerifications(scoped, [evidence({ cwd: "/repo" })], "fingerprint-current", {
        root: "/repo",
      }),
    ).toHaveLength(1);
  });

  test("有 cwd 的證據在沒有根目錄可比對時不算數", () => {
    expect(
      missingContractVerifications(
        contracts,
        [evidence({ cwd: "/repo" })],
        "fingerprint-current",
      ),
    ).toHaveLength(2);
  });

  test("沒有記錄 cwd 的舊證據沿用既有行為", () => {
    expect(
      missingContractVerifications(contracts, [evidence()], "fingerprint-current", {
        root: "/repo",
      }),
    ).toHaveLength(1);
  });

  test("verify_run 建議參數省略直接 runner 的空 script", () => {
    expect(
      verifyRunSuggestion("work-1", { runner: "pytest", script: "", args: ["-q"] }),
    ).toEqual({ workId: "work-1", runner: "pytest", args: ["-q"] });
    expect(verifyRunSuggestion("work-1", required())).toEqual({
      workId: "work-1",
      runner: "bun",
      script: "test",
    });
  });
});

describe("從證據指令還原 verify_run 的額外參數", () => {
  test("套件 runner 去掉 run 與 script 前綴", () => {
    expect(requestedRunnerArgs("bun", "test", ["run", "test", "-t", "x"])).toEqual(["-t", "x"]);
    expect(requestedRunnerArgs("bun", "test", ["run", "test"])).toEqual([]);
    expect(requestedRunnerArgs("npm", "test", ["run", "test", "--", "-q"])).toEqual(["-q"]);
    expect(requestedRunnerArgs("npm", "test", ["run", "test"])).toBeNull();
  });

  test("直接 runner 去掉 test 前綴", () => {
    expect(requestedRunnerArgs("cargo", "test", ["test", "--lib"])).toEqual(["--lib"]);
    expect(requestedRunnerArgs("swift", "test", ["test", "--filter", "Foo"])).toEqual([
      "--filter",
      "Foo",
    ]);
    expect(requestedRunnerArgs("gradle", "test", ["test", "--rerun-tasks"])).toEqual([
      "--rerun-tasks",
    ]);
  });

  test("pytest 沒有前綴，script runner 沒有參數", () => {
    expect(requestedRunnerArgs("pytest", "", ["-q"])).toEqual(["-q"]);
    expect(requestedRunnerArgs("script", "verify", [])).toEqual([]);
    expect(requestedRunnerArgs("script", "verify", ["--fast"])).toBeNull();
  });

  test("前綴對不上或沒有 runner 時無法判定", () => {
    expect(requestedRunnerArgs("bun", "test", ["test", "-t", "x"])).toBeNull();
    expect(requestedRunnerArgs(null, null, ["run", "test"])).toBeNull();
    expect(requestedRunnerArgs("bun", "test", null)).toBeNull();
    expect(requestedRunnerArgs("mystery", "test", ["test"])).toBeNull();
  });
});
