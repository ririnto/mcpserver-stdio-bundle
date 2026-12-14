import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import { main } from "markdownlint-cli2";

const args = process.argv.slice(2);
if (args.length === 0) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "*.md"
    ],
    { encoding: "utf-8" }
  );
  for (const file of new Set(files.split("\0"))) {
    if (file !== "" && existsSync(file)) {
      args.push(`:${file}`);
    }
  }
}

process.exitCode = await main({
  argv: args,
  allowStdin: true,
  logMessage: console.log,
  logError: console.error
});
