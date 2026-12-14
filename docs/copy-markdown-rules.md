# Copy the Markdown rules

Copy the files for each rule into your repository's `rules/` directory.
Use Node.js 24 and the Markdownlint versions in the package manifest.

| Rule | Files in `rules/` |
| --- | --- |
| `docs/prose-format` | `prose-format.ts`, |
| | `prose-format.test.ts`, |
| | `prose-format.LICENSE`, |
| | and `fixtures/prose-format/` |
| `docs/no-box-drawing` | `no-box-drawing.ts`, |
| | `no-box-drawing.test.ts`, and `no-box-drawing.LICENSE` |
| `docs/no-em-dash` | `no-em-dash.ts`, `markdown-prose.ts`, |
| | `no-em-dash.test.ts`, and `no-em-dash.LICENSE` |

Merge these entries into your `.markdownlint-cli2.jsonc`.

```json
{
  "config": {
    "docs/no-box-drawing": true,
    "docs/no-em-dash": true,
    "docs/prose-format": true
  },
  "customRules": [
    "rules/no-box-drawing.ts",
    "rules/no-em-dash.ts",
    "rules/prose-format.ts"
  ]
}
```

If you used search-replace for box drawing, remove the duplicate box entry.
Remove its plugin registration and dependency if no other entry uses them.

## Coverage

- `docs/prose-format` checks English sentences joined on one source line.
  It checks headings, paragraphs, and individual table cells.
  It also checks semicolon joins.
  It skips Markdown code, links, and frontmatter.
  It leaves Korean prose alone.
- `docs/no-box-drawing` checks U+2500 through U+257F, including in code.
  Use `+--` and `|` for ASCII trees.
- `docs/no-em-dash` checks paragraphs, list items, and GitHub alerts.
  It skips headings, quotations, ordinary block quotes, and frontmatter.
  It also skips Markdown code, links, images, and generated or license files.
  Inline HTML `<code>` contents are checked as prose.

## Verify the copy

Install the locked dependencies and run the repository checks.

```sh
pnpm install --frozen-lockfile
pnpm check:markdownlint-cli2
pnpm check:test:markdownlint-rules
pnpm check:typescript-scripts
```

The Markdown command reads Markdown paths from the Git index and worktree.
Pass CLI2 arguments to check specific files or standard input.
Copy `scripts/check-markdown.ts` with `scripts/markdownlint-cli2.d.ts`.
Copy `scripts/check-typescript-scripts.ts` and its JSON allowlist together.
Run the suffix check from the root of a Git checkout.
It reports `.cjs` and `.mjs` paths in tracked and unignored files.
For a required suffix, record the exact relative path and a nonempty reason.

The full profile also includes table and skill rules.
Copy `table-separators.ts`, `no-relative-skill-links.ts`,
and `skill-frontmatter.ts` with `markdown-prose.ts` and
`markdown-rules.test.ts`.
Keep `harness.LICENSE` and `sinon.LICENSE` with those files.
Keep the skill-link scope in the destination's Markdownlint configuration.
