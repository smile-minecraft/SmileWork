import { ZodError } from "zod";
import { ERROR_CODES, SmileworkError } from "../../../src/shared/errors.ts";
import { failureFromError, type ToolFailure } from "../../../src/shared/result.ts";

const CONFLICT_CODES = new Set<string>([
  ERROR_CODES.versionConflict,
  "WORK_ALREADY_CLAIMED",
  "IDEMPOTENCY_CONFLICT",
  "DEPENDENCY_CYCLE",
  "KNOWLEDGE_ALREADY_EXISTS",
  "KNOWLEDGE_VERSION_CONFLICT",
  "KNOWLEDGE_LAYER_CONFLICT",
  "KNOWLEDGE_TARGET_EXISTS",
  "KNOWLEDGE_ARTIFACT_AMBIGUOUS",
  ERROR_CODES.projectIdConflict,
]);

const NOT_FOUND_CODES = new Set<string>([
  ERROR_CODES.notFound,
  ERROR_CODES.projectNotFound,
  "WORK_NOT_FOUND",
  "KNOWLEDGE_NOT_FOUND",
  "KNOWLEDGE_ENTRY_NOT_FOUND",
  "KNOWLEDGE_VERSION_NOT_FOUND",
  "KNOWLEDGE_ARTIFACT_NOT_FOUND",
  "SIGNAL_NOT_FOUND",
]);

const BAD_REQUEST_CODES = new Set<string>([
  ERROR_CODES.validation,
  ERROR_CODES.invalidInput,
  ERROR_CODES.projectRequired,
  ERROR_CODES.notGitRepository,
  ERROR_CODES.pathNotAllowed,
  "PROJECT_UNRESOLVED",
  "INVALID_TRANSITION",
  "KNOWLEDGE_CONTENT_TOO_LARGE",
  "KNOWLEDGE_INVALID_TARGET",
]);

const UNPROCESSABLE_CODES = new Set<string>([
  "GATE_FAILED",
  "COMPLETION_GATE_FAILED",
  "REVIEW_GATE_FAILED",
  "VERIFICATION_REQUIRED",
  "REVIEW_REQUIRED",
  "DIFF_HYGIENE_FAILED",
  "SCOPE_VIOLATION",
  "ACCEPTANCE_INCOMPLETE",
  "DEPENDENCY_INCOMPLETE",
  "SELF_APPROVE_FORBIDDEN",
]);

export function httpStatusForCode(code: string): number {
  if (CONFLICT_CODES.has(code)) return 409;
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (BAD_REQUEST_CODES.has(code)) return 400;
  if (UNPROCESSABLE_CODES.has(code) || code.includes("GATE") || code.includes("CHECK")) return 422;
  return 500;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function failureResponse(failure: ToolFailure): Response {
  return jsonResponse(failure, httpStatusForCode(failure.code));
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }));
    const detail = issues
      .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
      .join("；");
    return jsonResponse(
      {
        ok: false,
        code: ERROR_CODES.validation,
        message: `請求參數格式不正確：${detail}`,
        nextAction: "請檢查欄位內容後再試一次。",
        data: { issues },
      },
      400,
    );
  }
  if (error instanceof SmileworkError) {
    return failureResponse(failureFromError(error));
  }
  return failureResponse(failureFromError(error));
}
