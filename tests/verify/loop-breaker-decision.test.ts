import { describe, expect, test } from "bun:test";
import {
  evaluateLoopBreaker,
  REPEATED_ERROR_THRESHOLD,
  type VerificationAttempt,
} from "../../src/verify/evidence.ts";

function attempt(overrides: Partial<VerificationAttempt> = {}): VerificationAttempt {
  return {
    evidenceId: "evidence-1",
    failed: true,
    errorSignature: "signature-a",
    treeFingerprint: null,
    ...overrides,
  };
}

const OPTIONS = { errorSignature: "signature-a", maxVerifyAttempts: null };

describe("迴圈熔斷判定", () => {
  test("非 git 專案（指紋全為 null）連續 3 次相同錯誤仍會熔斷", () => {
    const history = [attempt(), attempt(), attempt()];
    const decision = evaluateLoopBreaker(history, OPTIONS);
    expect(decision).toMatchObject({
      tripped: true,
      reason: "repeated-same-error",
      consecutiveSameErrors: REPEATED_ERROR_THRESHOLD,
      failedAttempts: 3,
    });
  });

  test("有指紋但沒有改過檔的重複失敗不算迴圈", () => {
    const history = [
      attempt({ treeFingerprint: "fingerprint-1" }),
      attempt({ treeFingerprint: "fingerprint-1" }),
      attempt({ treeFingerprint: "fingerprint-1" }),
    ];
    expect(evaluateLoopBreaker(history, OPTIONS).tripped).toBe(false);
  });

  test("指紋在整段相同錯誤中變過就算迴圈，不只看最後 3 筆", () => {
    const history = [
      attempt({ treeFingerprint: "fingerprint-1" }),
      attempt({ treeFingerprint: "fingerprint-2" }),
      attempt({ treeFingerprint: "fingerprint-2" }),
      attempt({ treeFingerprint: "fingerprint-2" }),
    ];
    const decision = evaluateLoopBreaker(history, OPTIONS);
    expect(decision.tripped).toBe(true);
    expect(decision.reason).toBe("repeated-same-error");
    expect(decision.consecutiveSameErrors).toBe(4);
  });

  test("只失敗兩次不熔斷", () => {
    expect(evaluateLoopBreaker([attempt(), attempt()], OPTIONS).tripped).toBe(false);
  });

  test("錯誤簽章不同時不熔斷", () => {
    const history = [
      attempt({ errorSignature: "signature-b" }),
      attempt(),
      attempt(),
    ];
    expect(evaluateLoopBreaker(history, OPTIONS).tripped).toBe(false);
  });

  test("中間有通過就重新計算連續失敗次數", () => {
    const history = [
      attempt(),
      attempt(),
      attempt({ failed: false, errorSignature: null }),
      attempt(),
      attempt(),
    ];
    const decision = evaluateLoopBreaker(history, OPTIONS);
    expect(decision.tripped).toBe(false);
    expect(decision.consecutiveSameErrors).toBe(2);
    expect(decision.failedAttempts).toBe(4);
  });

  test("最新一筆通過時不熔斷", () => {
    const history = [attempt(), attempt(), attempt({ failed: false, errorSignature: null })];
    expect(evaluateLoopBreaker(history, OPTIONS).tripped).toBe(false);
  });

  test("maxVerifyAttempts 仍然會在累計失敗達標時熔斷", () => {
    const history = [
      attempt({ errorSignature: "signature-a" }),
      attempt({ errorSignature: "signature-b" }),
    ];
    const decision = evaluateLoopBreaker(history, {
      errorSignature: "signature-b",
      maxVerifyAttempts: 2,
    });
    expect(decision.tripped).toBe(true);
    expect(decision.reason).toBe("max-verify-attempts");
  });
});
