#!/usr/bin/env node
// `openez` bin of the @openez-graph/cli npm package. It runs the standalone executable from the
// platform package npm installed through optionalDependencies (@openez-graph/cli-<os>-<cpu>),
// which needs neither Bun nor Node. Without one (an unsupported platform, or optional
// dependencies skipped) it falls back to the bundled CLI in dist/, which needs Bun.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const target = `${process.platform}-${process.arch}`;
const exe = process.platform === "win32" ? "openez.exe" : "openez";

function platformBinary() {
  try {
    const dir = path.dirname(require.resolve(`@openez-graph/cli-${target}/package.json`));
    const binary = path.join(dir, "bin", exe);
    return fs.existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

let command = platformBinary();
let args = process.argv.slice(2);
if (!command) {
  command = process.env.OPENEZ_BUN || "bun";
  args = [path.join(__dirname, "..", "dist", "cli.cjs"), ...args];
}

// Async spawn so a signal sent to this wrapper (an agent stopping its MCP server) reaches openez.
const child = spawn(command, args, { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.on("error", (error) => {
  if (command === (process.env.OPENEZ_BUN || "bun") && error.code === "ENOENT") {
    console.error(
      `openez: there is no standalone executable for ${target} (supported: darwin-arm64, ` +
        "darwin-x64, linux-arm64, linux-x64, win32-x64; npm may have skipped optional " +
        "dependencies), and Bun is not installed to run the bundled CLI. Install Bun " +
        "(https://bun.sh) or reinstall without --omit=optional.",
    );
  } else {
    console.error(`openez: could not start ${command}: ${error.message}`);
  }
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 1);
  }
});
