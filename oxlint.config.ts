import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  options: { typeAware: true, typeCheck: true },
  rules: {
    "no-continue": "error",
    "no-void": "error"
  }
});
