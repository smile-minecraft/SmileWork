import { describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/client";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { TOOL_DEFINITIONS, toolAnnotations } from "../../src/mcp/registry.ts";
import { WORKER_TOOL_NAMES, createSurfaceEnv, startSurfaceServer } from "./helpers.ts";
import { withTempHome } from "../helpers/temp.ts";

const ANNOTATION_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 改狀態的工具一律 readOnlyHint: false、openWorldHint: false。 */
const MUTATING: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** Managed MCP 的分類規則：readOnlyHint 為真且非 destructiveHint 才算唯讀。 */
const READ_ONLY_TOOL_NAMES = [
  "knowledge_history",
  "knowledge_read",
  "knowledge_search",
  "signal_list",
  "status",
  "transcript_read",
  "transcript_search",
  "work_get",
  "work_list",
  "work_ready",
] as const;

const EXPECTED_ANNOTATIONS: Record<string, ToolAnnotations> = {
  knowledge_history: READ_ONLY,
  knowledge_promote: MUTATING,
  knowledge_read: READ_ONLY,
  knowledge_retire: { ...MUTATING, idempotentHint: true },
  knowledge_revert: MUTATING,
  knowledge_search: READ_ONLY,
  // 會覆寫落地檔並刪掉未列出的附檔。
  knowledge_write: { ...MUTATING, destructiveHint: true },
  signal_list: READ_ONLY,
  signal_mark: { ...MUTATING, idempotentHint: true },
  signal_note: MUTATING,
  status: READ_ONLY,
  transcript_read: READ_ONLY,
  transcript_search: READ_ONLY,
  verify_run: MUTATING,
  // 結案是不可逆的狀態變更。
  work_complete: { ...MUTATING, destructiveHint: true },
  work_create: MUTATING,
  work_get: READ_ONLY,
  work_list: READ_ONLY,
  work_ready: READ_ONLY,
  work_review: MUTATING,
  // 覆寫既有欄位、狀態與證據。
  work_update: { ...MUTATING, destructiveHint: true },
};

function classifyReadOnly(tools: readonly { name: string; annotations?: ToolAnnotations }[]): string[] {
  return tools
    .filter((tool) => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true)
    .map((tool) => tool.name)
    .sort();
}

async function listTools(profile: string): Promise<{ name: string; annotations?: ToolAnnotations }[]> {
  return await withTempHome("mcp-surface-annotations", async (home, root) => {
    const prepared = await createSurfaceEnv({ root, home, profile });
    const server = await startSurfaceServer(prepared.env);
    try {
      const listed = await server.client.listTools();
      return listed.tools.map((tool) => ({ name: tool.name, annotations: tool.annotations }));
    } finally {
      await server.close();
    }
  });
}

describe("MCP 工具 annotations", () => {
  test("registry 的 21 個工具都標好四個欄位，而且與預期一致", () => {
    expect(TOOL_DEFINITIONS).toHaveLength(21);
    expect(TOOL_DEFINITIONS.map((tool) => tool.name).sort()).toEqual(
      Object.keys(EXPECTED_ANNOTATIONS).sort(),
    );
    for (const tool of TOOL_DEFINITIONS) {
      const annotations = toolAnnotations(tool);
      for (const key of ANNOTATION_KEYS) {
        expect(typeof annotations[key]).toBe("boolean");
      }
      expect(annotations).toEqual(EXPECTED_ANNOTATIONS[tool.name]!);
    }
  });

  test("唯讀工具清單精準符合預期", () => {
    expect(classifyReadOnly(TOOL_DEFINITIONS)).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    for (const name of READ_ONLY_TOOL_NAMES) {
      const tool = TOOL_DEFINITIONS.find((candidate) => candidate.name === name);
      expect(toolAnnotations(tool!)).toEqual(READ_ONLY);
    }
  });

  test("寫入工具不會被歸成唯讀", () => {
    const mutating = TOOL_DEFINITIONS.filter(
      (tool) => !(READ_ONLY_TOOL_NAMES as readonly string[]).includes(tool.name),
    );
    expect(mutating).toHaveLength(11);
    for (const tool of mutating) {
      const annotations = toolAnnotations(tool);
      expect(annotations.readOnlyHint).toBe(false);
      expect(annotations.openWorldHint).toBe(false);
      expect(classifyReadOnly([tool])).toEqual([]);
    }
  });

  test("tools/list 帶回 annotations，full、curator、worker 都一樣", async () => {
    const expected = Object.keys(EXPECTED_ANNOTATIONS).length;
    const full = await listTools("full");
    expect(full).toHaveLength(expected);
    for (const tool of full) {
      expect(tool.annotations).toEqual(EXPECTED_ANNOTATIONS[tool.name]!);
    }
    expect(classifyReadOnly(full)).toEqual([...READ_ONLY_TOOL_NAMES].sort());

    // scout／verifier 走 worker profile，唯讀工具的清單要在那裡一樣成立。
    const worker = await listTools("worker");
    expect(worker).toHaveLength(12);
    for (const tool of worker) {
      expect(tool.annotations).toEqual(EXPECTED_ANNOTATIONS[tool.name]!);
    }
    expect(classifyReadOnly(worker)).toEqual(
      WORKER_TOOL_NAMES.filter((name) => (READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)).sort(),
    );
  }, 60_000);
});
