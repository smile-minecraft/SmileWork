import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { openDatabase } from "../../src/db/index.ts";
import { exportCurrent } from "../../src/export/current/index.ts";
import { importPackage } from "../../src/import/index.ts";
import {
  createKnowledgeEntry,
  findKnowledgeEntry,
  readKnowledgeVersion,
} from "../../src/knowledge/store.ts";
import { validatePackage } from "../export-format/helpers/package.ts";
import { insertTestProject } from "../helpers/db.ts";
import { withTempHome } from "../helpers/temp.ts";
import {
  FIXED_CREATED_AT,
  buildV3Package,
  listFiles,
  readJson,
  readJsonLines,
  scanHashes,
} from "./helpers.ts";

function sortedById(
  records: readonly Record<string, unknown>[],
  key: string,
): Record<string, unknown>[] {
  return [...records].sort((left, right) => String(left[key]).localeCompare(String(right[key])));
}

describe("匯出目前資料庫", () => {
  test("舊資料匯出、匯入、再匯出後 work/events/knowledge 內容相同", async () => {
    const fixture = buildV3Package({ global: true });
    try {
      const sourceHashes = scanHashes(fixture.projectSource);
      const packageHashes = scanHashes(fixture.packageDir);

      await withTempHome("import-roundtrip", async (home, root) => {
        importPackage({ packageDir: fixture.packageDir, home });
        const result = exportCurrent({
          outDir: join(root, "export"),
          home,
          createdAt: FIXED_CREATED_AT,
        });

        const validated = validatePackage(result.outDir);
        expect(validated.manifest.source.kind).toBe("smilework-db");
        expect(validated.manifest.source.projectId).toBe("project");
        expect(validated.manifest.source.layers).toContain("global");

        expect(sortedById(readJsonLines(join(result.outDir, "work.jsonl")), "workId")).toEqual(
          sortedById(readJsonLines(join(fixture.packageDir, "work.jsonl")), "workId"),
        );
        expect(sortedById(readJsonLines(join(result.outDir, "events.jsonl")), "eventId")).toEqual(
          sortedById(readJsonLines(join(fixture.packageDir, "events.jsonl")), "eventId"),
        );

        const originalKnowledge = readJsonLines(
          join(fixture.packageDir, "knowledge", "index.jsonl"),
        );
        const exportedKnowledge = readJsonLines(join(result.outDir, "knowledge", "index.jsonl"));
        expect(sortedById(exportedKnowledge, "knowledgeId")).toEqual(
          sortedById(originalKnowledge, "knowledgeId"),
        );
        for (const entry of originalKnowledge) {
          const knowledgeId = String(entry.knowledgeId);
          for (const version of entry.versions as Array<{ version: number }>) {
            const relative = `knowledge/files/${knowledgeId}/v${version.version}.md`;
            expect(readFileSync(join(result.outDir, relative))).toEqual(
              readFileSync(join(fixture.packageDir, relative)),
            );
          }
        }

        expect(readJsonLines(join(result.outDir, "evidence.jsonl"))).toEqual([]);
        expect(readJsonLines(join(result.outDir, "signals.jsonl"))).toEqual([]);
        expect(listFiles(join(result.outDir, "raw", "project"))).toEqual(
          listFiles(join(fixture.packageDir, "raw", "project")),
        );
      });

      expect(scanHashes(fixture.projectSource)).toEqual(sourceHashes);
      expect(scanHashes(fixture.packageDir)).toEqual(packageHashes);
      expect(readJson(join(fixture.packageDir, "manifest.json")).format).toBe("smilework-export");
    } finally {
      fixture.cleanup();
    }
  });

  test("原生建立的知識快照匯出後匯入另一個 home 仍讀得到相同內容", async () => {
    const body = "# 原生知識\n\n匯出、匯入後內容必須一致。\n";
    await withTempHome("native-knowledge-roundtrip", async (sourceHome, sourceRoot) => {
      const db = openDatabase({ home: sourceHome });
      try {
        insertTestProject(db, "native-project");
        createKnowledgeEntry(
          db,
          {
            knowledgeId: "native-roundtrip",
            layer: "project",
            projectId: "native-project",
            kind: "memory",
            type: "decision",
            title: "往返知識",
            description: "原生快照往返",
            content: body,
            actor: "build",
          },
          { env: { ...process.env, SMILEWORK_HOME: sourceHome } },
        );
      } finally {
        db.close();
      }

      const exported = exportCurrent({
        outDir: join(sourceRoot, "export"),
        home: sourceHome,
        createdAt: FIXED_CREATED_AT,
        projectId: "native-project",
      });
      expect(readJsonLines(join(exported.outDir, "knowledge", "index.jsonl"))).toHaveLength(1);

      await withTempHome("native-knowledge-roundtrip-target", async (targetHome) => {
        importPackage({ packageDir: exported.outDir, home: targetHome });

        const targetDb = openDatabase({ home: targetHome });
        try {
          const entry = findKnowledgeEntry(targetDb, "native-roundtrip", "project", "native-project");
          expect(entry).not.toBeNull();
          const version = readKnowledgeVersion(targetDb, entry!.id, 1, {
            env: { ...process.env, SMILEWORK_HOME: targetHome },
            recordUsage: false,
          });
          expect(version.content).toBe(body);
        } finally {
          targetDb.close();
        }
      });
    });
  });
});
