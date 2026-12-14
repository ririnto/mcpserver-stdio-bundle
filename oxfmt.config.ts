import { defineConfig } from "oxfmt";
import preset from "ultracite/oxfmt";

export default defineConfig({
  ...preset,
  ignorePatterns: [...preset.ignorePatterns, "**/*.{md,yaml,yml}"],
  trailingComma: "none"
});
