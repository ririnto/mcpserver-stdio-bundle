import { readFileSync } from "node:fs";

import { applyFixes } from "markdownlint";
import { lint } from "markdownlint/sync";
import { expect, test } from "vitest";

import proseFormat from "./prose-format.ts";

test.each([
  ["valid", []],
  ["invalid", [1, 3, 5, 7, 9, 12, 14, 16]]
] as const)(
  "checks prose formatting in %s Markdown without fixing it",
  (name, lines) => {
    const markdown = readFileSync(
      new URL(`fixtures/prose-format/${name}.md.txt`, import.meta.url),
      "utf-8"
    );
    const { markdown: errors = [] } = lint({
      config: { default: false, "docs/prose-format": true },
      customRules: [proseFormat],
      strings: { markdown }
    });
    expect(errors.map(({ lineNumber }) => lineNumber)).toEqual(lines);
    expect(applyFixes(markdown, errors)).toBe(markdown);
  }
);
