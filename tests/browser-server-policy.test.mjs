import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));

test("automated servers disable Vite WebSockets while ordinary development retains defaults", () => {
  for (const [flags, expected] of [
    [{}, ["default", "default", "default"]],
    [{ AMBLE_BROWSER_TEST: "1" }, [false, false, false]],
    [{ FRONTEND_BENCHMARK: "1" }, [false, false, false]],
  ]) {
    const result = execFileSync(
      process.execPath,
      [
        "-e",
        `
      const server = require('./vite.config.cjs').server;
      console.log(JSON.stringify(['hmr', 'ws', 'forwardConsole'].map(key => server[key] ?? 'default')));
    `,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          AMBLE_BROWSER_TEST: "",
          FRONTEND_BENCHMARK: "",
          ...flags,
        },
        encoding: "utf8",
      },
    );
    assert.deepEqual(JSON.parse(result), expected);
  }
});

test("the Playwright-managed server opts into the automated transport policy", async () => {
  const { default: config } = await import("../playwright.config.mjs");
  if (!config.webServer) return; // Externally supplied servers retain their owner's configuration.
  assert.match(
    config.webServer.command,
    /(?:^|\s)AMBLE_BROWSER_TEST=1(?:\s|$)/,
  );
});
