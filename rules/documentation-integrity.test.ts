import type { Rule } from "markdownlint";
import { lint } from "markdownlint/sync";
import { describe, expect, test } from "vitest";

import relativeLinkTargets from "./relative-link-targets.ts";
import validJsonExamples from "./valid-json-examples.ts";

const diagnosticLines = (rule: Rule, input: string, name = "docs/example.md") =>
  lint({
    config: { default: false, [rule.names[0]]: true },
    customRules: [rule],
    strings: { [name]: input }
  })[name]?.map(({ lineNumber }) => lineNumber);

describe("docs/relative-link-targets", () => {
  test("reports missing inline, image, and reference destinations", () => {
    const input = [
      "[Guide](missing.md?view=1#intro)",
      "![Diagram](missing.svg)",
      "See [guide][g].",
      "",
      "[g]: <../missing.md>"
    ].join("\n");
    expect(diagnosticLines(relativeLinkTargets, input)).toEqual([1, 2, 5]);
  });

  test("resolves paths from the source document and decodes destinations", () => {
    const input = [
      "[Guide][g]",
      "[Readme](../READ%4DE.md#requirements)",
      "[Entity](../REA&#68;ME&#x2E;md)",
      "[Heading](#heading)",
      "[Remote](https://example.org/README.md)",
      "`[Code](missing.md)`",
      "",
      "[g]: <../CONTRIBUTING\\.md>"
    ].join("\n");
    expect(diagnosticLines(relativeLinkTargets, input)).toEqual([]);
  });
});

describe("docs/valid-json-examples", () => {
  test("reports invalid and empty JSON fences, not JSONC or inline examples", () => {
    const input = [
      "`{broken}`",
      "",
      "```jsonc",
      '{ "validOnlyInJSONC": true, }',
      "```",
      "",
      "```json",
      '{ "trailingComma": true, }',
      "```",
      "",
      "~~~json",
      "~~~"
    ].join("\n");
    expect(diagnosticLines(validJsonExamples, input)).toEqual([7, 11]);
  });

  test("parses multiline JSON in nested fences", () => {
    const input = [
      "> [!NOTE]",
      ">",
      "> ```JSON example",
      "> {",
      '>   "foo": [',
      ">     true,",
      ">",
      ">     false",
      ">   ]",
      "> }",
      "> ```"
    ].join("\n");
    expect(diagnosticLines(validJsonExamples, input)).toEqual([]);
  });
});
