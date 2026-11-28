import { createWebAppServer } from "./app.ts";

const running = createWebAppServer();

console.log(`SmileWork Studio 已啟動：${running.url}`);
console.log("按 Ctrl+C 停止伺服器。");

const shutdown = () => {
  running.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
