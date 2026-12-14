import { describe, expect, test } from "bun:test";
import { scopePatternsOverlap } from "../../src/shared/path-guard.ts";

describe("scopePaths 交集判定", () => {
  test("相同的具體路徑互相交集", () => {
    expect(scopePatternsOverlap("src/work/crud.ts", "src/work/crud.ts")).toBe(true);
  });

  test("資料夾與其底下的檔案互相交集", () => {
    expect(scopePatternsOverlap("src/work", "src/work/crud.ts")).toBe(true);
    expect(scopePatternsOverlap("src/work/crud.ts", "src/work")).toBe(true);
  });

  test("glob 對資料夾要看得出交集", () => {
    expect(scopePatternsOverlap("src/**/*.ts", "src/work/")).toBe(true);
    expect(scopePatternsOverlap("src/work/", "src/**/*.ts")).toBe(true);
    expect(scopePatternsOverlap("src/verify/**", "src")).toBe(true);
  });

  test("glob 對 glob 要看得出交集", () => {
    expect(scopePatternsOverlap("src/**/*.ts", "src/work/**/*.ts")).toBe(true);
    expect(scopePatternsOverlap("src/work/**", "src/**")).toBe(true);
    expect(scopePatternsOverlap("src/*.ts", "src/work/*.ts")).toBe(false);
  });

  test("前綴相似但不同子樹的路徑不算衝突", () => {
    expect(scopePatternsOverlap("src/work*.ts", "src/work")).toBe(false);
    expect(scopePatternsOverlap("src/work", "src/work*.ts")).toBe(false);
    expect(scopePatternsOverlap("src/work", "src/workflow/a.ts")).toBe(false);
    expect(scopePatternsOverlap("src/work", "src/other")).toBe(false);
  });

  test("完全無關的子樹不算衝突", () => {
    expect(scopePatternsOverlap("docs/**", "src/**")).toBe(false);
    expect(scopePatternsOverlap("src/work/**", "docs")).toBe(false);
  });

  test("單層星號不跨目錄", () => {
    expect(scopePatternsOverlap("src/*.ts", "src/a.ts")).toBe(true);
    expect(scopePatternsOverlap("src/*.ts", "src/x/a.ts")).toBe(false);
  });

  test("**/ 可以為零層", () => {
    expect(scopePatternsOverlap("src/**/*.ts", "src/a.ts")).toBe(true);
  });

  test("開頭的 ./ 與結尾斜線不影響判定", () => {
    expect(scopePatternsOverlap("./src/work", "src/work/crud.ts")).toBe(true);
    expect(scopePatternsOverlap("src/work/", "src/work/crud.ts")).toBe(true);
  });

  test("空字串不與任何範圍交集", () => {
    expect(scopePatternsOverlap("", "src/work")).toBe(false);
    expect(scopePatternsOverlap("src/work", "   ")).toBe(false);
  });

  test("大括號與字元類別 glob 也能判定交集", () => {
    expect(scopePatternsOverlap("src/{a,b}/*.ts", "src/b/x.ts")).toBe(true);
    expect(scopePatternsOverlap("src/[ab]/*.ts", "src/c/x.ts")).toBe(false);
  });
});
