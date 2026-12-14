import type { RiskLevel, SignalKind, SignalStatus, WorkStatus } from "./types";

export const STATUS_LABELS: Record<WorkStatus, string> = {
  open: "待認領",
  in_progress: "進行中",
  blocked: "受阻",
  review: "審查中",
  done: "已完成",
  cancelled: "已取消",
};

export const RISK_LABELS: Record<RiskLevel, string> = {
  low: "低風險",
  medium: "中風險",
  high: "高風險",
};

export const PRIORITY_LABELS: Record<string, string> = {
  low: "低",
  normal: "一般",
  high: "高",
};

export const SIGNAL_KIND_LABELS: Record<SignalKind, string> = {
  correction: "糾正",
  failure: "失敗",
  fix: "修好",
  "review-reject": "審查退回",
  lesson: "教訓",
  other: "其他",
};

export const SIGNAL_STATUS_LABELS: Record<SignalStatus, string> = {
  new: "待處理",
  consumed: "已採納",
  dismissed: "已忽略",
};

export const EVENT_KIND_LABELS: Record<string, string> = {
  created: "建立工作",
  updated: "更新欄位",
  status_changed: "狀態變更",
  evidence_added: "新增證據",
  reviewed: "審查結論",
  completed: "結案",
  handoff_added: "交接筆記",
  ruling_added: "紀錄決策",
  note: "更新",
  handoff: "交接",
  ruling: "決策",
};

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 5) return "剛剛";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分鐘前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小時前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 14) return `${diffDay} 天前`;
  return new Date(ms).toLocaleDateString("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function splitLines(input: string): string[] {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function splitComma(input: string): string[] {
  return input
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * 遙測的 sessionId 是裸 ID；對話索引的 sessionRef 帶來源前綴。
 * 前綴取自 run.harness（例如 workbee、claude、codex），沒有 harness 才退回 workbee。
 */
export function toTranscriptRef(sessionId: string, harness?: string | null): string {
  if (sessionId.includes(":")) return sessionId;
  const prefix = harness?.trim().toLowerCase() || "workbee";
  return `${prefix}:${sessionId}`;
}
