/**
 * verify_run 回應的精簡輸出：完整輸出已寫進證據檔，回應只帶尾端與錯誤重點，
 * 避免把數十 KB 的日誌塞進代理的上下文。
 */

import { sha256Hex } from "../shared/hash.ts";

export const RESPONSE_STREAM_TAIL_BYTES = 2048;
export const OUTPUT_TAIL_LINES = 40;
export const OUTPUT_TAIL_BYTES = 4096;
export const MAX_ERROR_HIGHLIGHTS = 20;
const MAX_HIGHLIGHT_LENGTH = 300;

const ERROR_LINE_PATTERN =
  /\bFAIL(?:ED|URE)?\b|\bERROR\b|\bAssertionError\b|\berror(?:\[[\w-]+\])?:|\bError:|Exception\b|\bpanicked\b|\(fail\)|✗|✘/;

export interface CompactVerificationOutput {
  stdout: string;
  stderr: string;
  /** stdout 或 stderr 在回應中被截成尾端時為 true；完整內容見 outputPath。 */
  responseTruncated: boolean;
  outputTail: string;
  errorHighlights: string[];
}

/** 取 UTF-8 尾端最多 maxBytes 位元組，不切壞多位元組字元。 */
export function tailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let start = buffer.length - maxBytes;
  // 跳過 UTF-8 的延續位元組（10xxxxxx），從完整字元開始。
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return { text: buffer.subarray(start).toString("utf8"), truncated: true };
}

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

export function buildOutputTail(stdout: string, stderr: string): string {
  const lines = [...nonEmptyLines(stdout), ...nonEmptyLines(stderr)].slice(-OUTPUT_TAIL_LINES);
  return tailBytes(lines.join("\n"), OUTPUT_TAIL_BYTES).text;
}

export function extractErrorHighlights(stdout: string, stderr: string): string[] {
  const highlights: string[] = [];
  for (const line of [...nonEmptyLines(stdout), ...nonEmptyLines(stderr)]) {
    if (!ERROR_LINE_PATTERN.test(line)) continue;
    const trimmed = line.trim();
    highlights.push(
      trimmed.length > MAX_HIGHLIGHT_LENGTH ? `${trimmed.slice(0, MAX_HIGHLIGHT_LENGTH)}…` : trimmed,
    );
    if (highlights.length >= MAX_ERROR_HIGHLIGHTS) break;
  }
  return highlights;
}

export function compactVerificationOutput(stdout: string, stderr: string): CompactVerificationOutput {
  const out = tailBytes(stdout, RESPONSE_STREAM_TAIL_BYTES);
  const err = tailBytes(stderr, RESPONSE_STREAM_TAIL_BYTES);
  return {
    stdout: out.text,
    stderr: err.text,
    responseTruncated: out.truncated || err.truncated,
    outputTail: buildOutputTail(stdout, stderr),
    errorHighlights: extractErrorHighlights(stdout, stderr),
  };
}

/**
 * 錯誤簽章：把每次執行都會變動的片段去掉之後再雜湊，讓「同一個錯誤重複出現」
 * 能被決定性地辨識。只用來判斷迴圈，不是安全雜湊。
 */
export const ERROR_SIGNATURE_MAX_LINES = 12;

const SIGNATURE_NOISE_PATTERNS: readonly RegExp[] = [
  // ANSI 顏色與控制序列。
  /\u001b\[[0-9;?]*[ -/]*[@-~]/gu,
  // ISO 時間戳：2026-11-29T14:01:00.123Z。
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu,
  // 只有時間的戳記：14:01:00.123。
  /\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/gu,
  // 耗時：12ms、1.5s、3 seconds。
  /\b\d+(?:\.\d+)?\s?(?:nanoseconds|seconds|minutes|milliseconds|secs|sec|ms|ns|min|us|µs|s|m)\b/gu,
  // 記憶體位址與 UUID。
  /\b0x[0-9a-fA-F]+\b/gu,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu,
];

/** 去掉時間戳、耗時、位址等變動雜訊，其餘內容保持原樣。 */
export function normalizeErrorLine(line: string): string {
  let text = line;
  for (const pattern of SIGNATURE_NOISE_PATTERNS) text = text.replace(pattern, " ");
  return text.replace(/\s+/gu, " ").trim();
}

/** 簽章內容：優先取 errorHighlights，沒有時退到 stderr／stdout 尾端。 */
export function buildErrorSummary(stdout: string, stderr: string): string {
  const highlights = extractErrorHighlights(stdout, stderr);
  const candidates =
    highlights.length > 0
      ? highlights
      : [
          ...nonEmptyLines(stderr).slice(-ERROR_SIGNATURE_MAX_LINES),
          ...nonEmptyLines(stdout).slice(-ERROR_SIGNATURE_MAX_LINES),
        ];
  return candidates
    .map(normalizeErrorLine)
    .filter((line) => line.length > 0)
    .slice(0, ERROR_SIGNATURE_MAX_LINES)
    .join("\n");
}

/** 失敗驗證的決定性簽章；沒有輸出時用固定的逾時或空輸出字樣。 */
export function buildErrorSignature(
  stdout: string,
  stderr: string,
  options: { timedOut?: boolean } = {},
): string {
  const summary = buildErrorSummary(stdout, stderr);
  const body =
    summary.length > 0 ? summary : options.timedOut === true ? "timeout" : "<no-output>";
  return sha256Hex(body);
}
