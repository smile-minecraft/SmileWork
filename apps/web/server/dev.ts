import { createWebAppServer } from "./app.ts";

const running = createWebAppServer();
console.log(`[API/WS] SmileWork Studio 後端運行於 ${running.url}`);

const vite = Bun.spawn(["bunx", "vite"], {
  cwd: import.meta.dir + "/..",
  stdout: "inherit",
  stderr: "inherit",
  env: {
    ...process.env,
    SMILEWORK_UI_PORT: String(running.port),
  },
});

const shutdown = () => {
  vite.kill();
  running.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const code = await vite.exited;
running.close();
process.exit(code);
