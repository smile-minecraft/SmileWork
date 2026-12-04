import type { Database } from "bun:sqlite";
import { openDatabase } from "../../db/index.ts";
import { preferRegisteredAncestor } from "../../project/registry.ts";
import { resolveProject } from "../../project/resolve.ts";
import { failureFromError } from "../../shared/result.ts";
import { computeScores, type ScoreReport, type ScoreRole } from "../../telemetry/index.ts";
import type { Command } from "../command.ts";

const USAGE = [
  "用法：smilework score --role worker|orchestrator [參數]",
  "",
  "視角：",
  "  --role worker|orchestrator  必填；worker 聚合 run_telemetry，orchestrator 聚合工作、事件與證據",
  "",
  "參數：",
  "  --project <路徑>         限定單一專案；省略時跨專案聚合",
  "  --since <時間>           ISO 時間或相對時間 7d／24h／30m；worker 比對 ended_at，orchestrator 比對 created_at",
  "  --group-by <欄位,...>    worker：harness、model、profile、promptPrefixHash",
  "                           orchestrator：createdBy、createdByModel、planId",
  "  --compare-prefix <A> <B> 只回兩個 promptPrefixHash 的 A/B 切片；僅 worker 視角",
  "  --json                   以 JSON 輸出完整報告",
  "",
].join("\n");

const VALUE_OPTIONS = new Set(["role", "project", "since", "group-by"]);
const BOOLEAN_OPTIONS = new Set(["json"]);

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
  readonly comparePrefix: readonly [string, string] | null;
}

function parseArgs(args: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  let comparePrefix: readonly [string, string] | null = null;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const separator = body.indexOf("=");
    if (separator >= 0) {
      const key = body.slice(0, separator);
      if (key === "compare-prefix") {
        throw new Error("--compare-prefix 需要兩個 promptPrefixHash，不能寫成 --compare-prefix=…");
      }
      values.set(key, body.slice(separator + 1));
      continue;
    }
    if (body === "compare-prefix") {
      const left = args[index + 1];
      const right = args[index + 2];
      if (
        left === undefined ||
        right === undefined ||
        left.startsWith("--") ||
        right.startsWith("--")
      ) {
        throw new Error("--compare-prefix 需要兩個 promptPrefixHash：--compare-prefix <A> <B>");
      }
      comparePrefix = [left, right];
      index += 2;
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(body, next);
      index += 1;
    } else {
      flags.add(body);
    }
  }

  return { positionals, values, flags, comparePrefix };
}

/** 未知或缺少值的參數直接報錯，避免打錯字卻得到一份默默套錯篩選的報告。 */
function assertKnownArgs(parsed: ParsedArgs): void {
  for (const key of parsed.values.keys()) {
    if (!VALUE_OPTIONS.has(key)) throw new Error(`不支援的參數：--${key}`);
  }
  for (const flag of parsed.flags) {
    if (VALUE_OPTIONS.has(flag)) throw new Error(`--${flag} 缺少值。`);
    if (!BOOLEAN_OPTIONS.has(flag)) throw new Error(`不支援的參數：--${flag}`);
  }
  if (parsed.positionals.length > 0) {
    throw new Error(`不支援的參數：${parsed.positionals.join("、")}`);
  }
}

const RELATIVE_SINCE = /^(\d+)([dhm])$/;
const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/** CLI 邊界負責把 7d／24h／30m 換成 ISO；評分引擎只接受 ISO 時間。 */
function parseSince(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new Error("--since 不能是空字串。");
  const relative = RELATIVE_SINCE.exec(trimmed);
  if (relative !== null) {
    const amount = Number(relative[1]);
    const unit = relative[2] as string;
    if (amount <= 0) throw new Error(`--since 的時間量必須大於 0：${raw}`);
    return new Date(Date.now() - amount * (UNIT_MS[unit] as number)).toISOString();
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    throw new Error(`--since 不是可解析的時間：${raw}（可用 ISO 時間或 7d／24h／30m）`);
  }
  return new Date(timestamp).toISOString();
}

function parseRole(raw: string | undefined): ScoreRole {
  const value = raw?.trim();
  if (value === undefined || value === "") {
    throw new Error("缺少 --role；請指定 worker 或 orchestrator。");
  }
  if (value !== "worker" && value !== "orchestrator") {
    throw new Error(`--role 只能是 worker 或 orchestrator：${value}`);
  }
  return value;
}

function parseGroupBy(raw: string | undefined): readonly string[] | null {
  if (raw === undefined) return null;
  const fields = raw
    .split(",")
    .map((field) => field.trim())
    .filter((field) => field !== "");
  return fields.length === 0 ? null : fields;
}

/** 顯式 --project 走與其他指令相同的專案解析；省略時不限定專案。 */
function resolveProjectId(db: Database, path: string, env: NodeJS.ProcessEnv): string {
  const context = resolveProject({ explicitPath: path, env });
  return preferRegisteredAncestor(db, context).projectId;
}

function formatScore(value: number | null): string {
  return value === null ? "—" : value.toFixed(1);
}

function formatCost(value: number | null): string {
  return value === null ? "—" : String(Math.round(value * 10) / 10);
}

const SHORT_LABELS: Readonly<Record<string, string>> = {
  outcome: "Outcome",
  contextCache: "Context",
  execution: "Execution",
  delegationYield: "Delegate",
  specStability: "Spec",
  scopeHygiene: "Scope",
  planCostEfficiency: "PlanCost",
};

function renderSliceRows(report: ScoreReport): Array<readonly string[]> {
  const rows: Array<readonly string[]> = [];
  for (const slice of report.slices) {
    const cost =
      report.role === "worker"
        ? formatCost(slice.metrics.avgUncachedInputTokensPerPassedWork)
        : formatCost(slice.metrics.planCostRaw);
    rows.push([
      slice.key,
      String(slice.sampleSize),
      ...slice.dimensions.map((dimension) => formatScore(dimension.score)),
      formatScore(slice.score),
      cost,
      slice.lowSample ? "⚠ 低樣本" : "",
    ]);
  }
  return rows;
}

function renderTable(report: ScoreReport): string[] {
  const costTitle = report.role === "worker" ? "Uncached/Pass" : "CostRaw";
  const headers: string[] = [
    "切片",
    "樣本",
    ...(report.slices[0]?.dimensions.map(
      (dimension) => SHORT_LABELS[dimension.key] ?? dimension.key,
    ) ?? []),
    "總分",
    costTitle,
    "備註",
  ];
  if (report.slices.length === 0) return ["（沒有符合條件的資料）"];

  const rows = renderSliceRows(report);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const width = widths[index] ?? cell.length;
        return index === 0 ? cell.padEnd(width) : cell.padStart(width);
      })
      .join("  ")
      .trimEnd();

  const lines = [renderRow(headers)];
  for (const row of rows) lines.push(renderRow(row));
  return lines;
}

function printReport(report: ScoreReport): void {
  const roleLabel = report.role === "worker" ? "Worker（子代理）" : "Orchestrator（主代理）";
  const project = report.filters.projectId ?? "全部專案";
  const since = report.filters.since ?? "未限定";
  console.log(`${roleLabel} 評分；產生時間 ${report.generatedAt}`);
  console.log(`專案：${project}；since：${since}`);
  console.log(`分組：${report.groupBy.join("、")}`);
  if (report.filters.comparePrefix !== null) {
    console.log(`A/B 前綴：${report.filters.comparePrefix.join(" vs ")}`);
  }
  console.log("");
  for (const line of renderTable(report)) console.log(line);
  console.log("");
  if (report.planCostMedian !== null) {
    console.log(`專案內單位成本中位數：${formatCost(report.planCostMedian)}（Plan Cost 標準化基準）`);
  }
  const low = report.slices.filter((slice) => slice.lowSample).length;
  if (low > 0) {
    console.log(`⚠ 有 ${low} 個切片樣本數小於 5，分數僅供參考。`);
  }
  const drilldowns = report.slices.filter((slice) => slice.drilldown.workIds.length > 0);
  if (drilldowns.length > 0) {
    console.log("");
    console.log("下鑽工作：");
    for (const slice of drilldowns) {
      const suffix = slice.drilldown.truncated ? "（已截斷）" : "";
      console.log(`  ${slice.key}：${slice.drilldown.workIds.join("、")}${suffix}`);
    }
  }
}

function printFailure(error: unknown): void {
  const failure = failureFromError(error);
  console.error(`錯誤：${failure.message}`);
  console.error(`下一步：${failure.nextAction}`);
}

function buildReport(args: ParsedArgs): ScoreReport {
  assertKnownArgs(args);
  const role = parseRole(args.values.get("role"));
  const before = args.values.get("since");
  const since = before === undefined ? null : parseSince(before);
  const projectPath = args.values.get("project")?.trim();
  const groupBy = parseGroupBy(args.values.get("group-by"));
  const db = openDatabase({ env: process.env });
  try {
    const projectId =
      projectPath === undefined || projectPath === ""
        ? null
        : resolveProjectId(db, projectPath, process.env);
    return computeScores(db, {
      role,
      since,
      projectId,
      groupBy,
      comparePrefix: args.comparePrefix,
    });
  } finally {
    db.close();
  }
}

export const command: Command = {
  description: "計算 Worker 與 Orchestrator 確定性評分",
  run(args: readonly string[]): number {
    if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
      process.stdout.write(USAGE);
      return 0;
    }

    let report: ScoreReport;
    try {
      report = buildReport(parseArgs(args));
    } catch (error) {
      printFailure(error);
      return 1;
    }

    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ score: report }, null, 2)}\n`);
      return 0;
    }
    printReport(report);
    return 0;
  },
};
