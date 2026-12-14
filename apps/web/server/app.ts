import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import type { Server } from "bun";
import { openDatabase } from "../../../src/db/open.ts";
import { smileworkHome } from "../../../src/shared/paths.ts";
import { handleApiRequest } from "./routes.ts";
import { RealtimeHub, type WsClientData } from "./watcher.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATIC_DIR = resolve(SERVER_DIR, "../dist");
const DEFAULT_MIGRATIONS_DIR = resolve(SERVER_DIR, "../../../migrations");

export interface WebAppServerOptions {
  port?: number;
  hostname?: string;
  env?: NodeJS.ProcessEnv;
  staticDir?: string;
  pollIntervalMs?: number;
  debounceMs?: number;
  /** 目前時間（毫秒）；測試 30 分鐘視窗時可覆寫。 */
  now?: () => number;
}

export interface RunningWebAppServer {
  server: Server<WsClientData>;
  url: string;
  port: number;
  realtime: RealtimeHub;
  db: () => Database;
  close: () => void;
}

/** 靜態資產必須存在且是一般檔案；目錄（例如 /assets）交給 Bun.file 只會讀出錯誤。 */
function isStaticFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveStaticAsset(staticDir: string, pathname: string): string | null {
  const root = resolve(staticDir);
  const cleanPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(root, cleanPath);
  if (candidate !== root && !candidate.startsWith(`${root}/`)) {
    return null;
  }
  // 目錄（例如 /assets）或是不存在的路徑都不能交給 Bun.file，先確認是一般檔案。
  if (isStaticFile(candidate)) {
    return candidate;
  }
  const indexHtml = join(root, "index.html");
  if (!pathname.includes(".") && isStaticFile(indexHtml)) {
    return indexHtml;
  }
  return null;
}

/**
 * 建立本機 SmileWork Web App 伺服器（僅綁定 127.0.0.1），整合 REST API、
 * 原生 Bun WebSocket 即時推播與編譯後靜態前端資源。
 */
export function createWebAppServer(options: WebAppServerOptions = {}): RunningWebAppServer {
  const env = options.env ?? process.env;
  const hostname = options.hostname ?? "127.0.0.1";
  const configuredPort = options.port ?? Number(env.SMILEWORK_UI_PORT ?? "4173");
  const port = Number.isFinite(configuredPort) ? configuredPort : 4173;
  const staticDir = options.staticDir ?? DEFAULT_STATIC_DIR;

  let database: Database | null = null;
  const getDb = (): Database => {
    database ??= openDatabase({
      env,
      migrationsDir: DEFAULT_MIGRATIONS_DIR,
    });
    return database;
  };

  const now = options.now ?? Date.now;
  const realtime = new RealtimeHub({
    db: getDb,
    now,
    watchDir: smileworkHome(env),
    // env 必須一起透傳，否則 RealtimeHub 會退回 process.env，自訂 WORKBEE_DATA_DIR 就收不到遙測。
    env,
    pollIntervalMs: options.pollIntervalMs,
    debounceMs: options.debounceMs,
  });

  const server = Bun.serve<WsClientData>({
    hostname,
    port,
    fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        const projectId = url.searchParams.get("projectId")?.trim() || null;
        const upgraded = srv.upgrade(req, {
          data: {
            id: crypto.randomUUID(),
            projectId,
          },
        });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname.startsWith("/api/")) {
        return handleApiRequest(req, { db: getDb, env, realtime, now });
      }

      const assetPath = resolveStaticAsset(staticDir, url.pathname);
      if (assetPath) {
        return new Response(Bun.file(assetPath));
      }

      return new Response(
        "SmileWork Studio 前端尚未建置。請先執行 bun run ui:build 或使用 bun run ui:dev 開發模式。",
        {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        },
      );
    },
    websocket: {
      open(ws) {
        realtime.addClient(ws);
      },
      message(ws, raw) {
        try {
          const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          const msg = JSON.parse(text) as { type?: string; projectId?: string | null };
          if (msg.type === "subscribe") {
            realtime.updateClientProject(ws, msg.projectId ?? null);
          } else if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
          }
        } catch {
          // 忽略非 JSON 訊息
        }
      },
      close(ws) {
        realtime.removeClient(ws);
      },
    },
  });

  const actualPort = server.port ?? port;
  const close = () => {
    realtime.close();
    server.stop(true);
    if (database) {
      database.close();
      database = null;
    }
  };

  return {
    server,
    url: `http://${hostname}:${actualPort}`,
    port: actualPort,
    realtime,
    db: getDb,
    close,
  };
}
