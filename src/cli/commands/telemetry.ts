import { ingestTelemetry, type TelemetryIngestReport } from "../../telemetry/index.ts";
import { failureFromError } from "../../shared/result.ts";
import type { Command } from "../command.ts";

const USAGE = [
  "用法：smilework telemetry <子命令>",
  "",
  "子命令：",
  "  ingest [--json]  增量匯入 WorkBee 的 telemetry.jsonl（冪等，來源唯讀）",
  "",
  "參數：",
  "  --json           以 JSON 輸出完整匯入報告",
  "",
].join("\n");

function printReport(report: TelemetryIngestReport): void {
  for (const warning of report.warnings) {
    console.error(`提示：${warning}`);
  }
  console.log(`WorkBee 資料目錄：${report.dataDir}`);
  console.log(`遙測檔：${report.sourcePath}`);
  console.log(
    `新增 ${report.inserted} 筆；重複略過 ${report.duplicates} 筆；跳過 ${report.skipped} 筆`,
  );
  for (const skip of report.skippedReasons) {
    const field = skip.field === null ? "" : `（${skip.field}）`;
    console.log(`  跳過原因 ${skip.reason}${field}：${skip.detail} × ${skip.count}`);
  }
  const rotatedDetail =
    report.rotatedFile === null ? "" : `（補讀 ${report.rotatedFile}）`;
  console.log(
    `游標：offset ${report.offset ?? "未記錄"}；inode ${report.inode ?? "未記錄"}；` +
      `輪替 ${report.rotated ? "是" : "否"}${rotatedDetail}；截斷重讀 ${report.truncated ? "是" : "否"}`,
  );
}

export const command: Command = {
  description: "匯入 WorkBee 執行遙測",
  run(args: readonly string[]): number {
    const [first] = args;
    if (first === undefined || first === "--help" || first === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (first !== "ingest") {
      process.stderr.write(`未知的 telemetry 子命令：${first}\n\n${USAGE}`);
      return 1;
    }

    const unknown = args.filter((arg, index) => index > 0 && arg !== "--json");
    if (unknown.length > 0) {
      process.stderr.write(`不支援的參數：${unknown.join("、")}\n\n${USAGE}`);
      return 1;
    }

    try {
      const report = ingestTelemetry();
      if (args.includes("--json")) {
        process.stdout.write(`${JSON.stringify({ telemetry: report }, null, 2)}\n`);
      } else {
        printReport(report);
      }
      return 0;
    } catch (error) {
      const failure = failureFromError(error);
      console.error(`錯誤：${failure.message}`);
      console.error(`下一步：${failure.nextAction}`);
      return 1;
    }
  },
};
