# Contributing

You can implement a change and open and merge a PR without an issue.
If you skip the issue, record the problem, scope, and criteria in the task or PR.
To open an issue, use the [bug report] or the [maintenance template].
Keep changes focused on the agreed scope.
Use synthetic examples.
Remove credentials, personal paths, and private logs before publishing.

Start with the local checks for each part of your change.

- Bundle packaging and the stdio bridge: [Build and checks](#build-and-checks)
- Markdown files: [Documentation checks](#documentation-checks)
- GitHub Actions workflows: [Workflow checks](#workflow-checks)

[PR validation](.github/workflows/validate-pr.yaml) runs the pnpm checks,
release dispatch test, bundle build, and smoke check even for docs-only edits.

## Build and checks

1. Install JDK 25 for `263.8311.190` or JDK 21 for `253.28294.334`.
2. Set `JAVA_HOME` to the JDK installation directory.
3. Install uv and Python 3.11 or later for the bundle checks.
4. Choose a published dependency version, such as `263.8311.190`.
5. Run the checked-in Gradle wrapper and verify the bundle.

```sh
mcp_version=263.8311.190
./gradlew --no-daemon clean build -PmcpVersion="$mcp_version"
jar="build/libs/mcpserver-stdio-${mcp_version}-bundle.jar"
test -f "$jar"
export UV_LOCKED=true
uv run poe check:test:doctor --java "$JAVA_HOME/bin/java" \
  --version "$mcp_version" "$jar"
uv run poe check:test:stdio-smoke --java "$JAVA_HOME/bin/java" "$jar"
git diff --check
```

`UV_LOCKED=true` prevents uv from updating the lockfile.
The first uv run installs Poe from `uv.lock`.
After that, add `--offline` before `poe` to run without downloading packages.

Gradle reads the build plugins and bridge dependency from `gradle/libs.versions.toml`.
The settings plugin loads before the catalog is available.
Keep the bridge HTTP library aligned with the upstream Ktor modules.

PR validation uses Gradle's `ORG_GRADLE_PROJECT_mcpVersion` in place of `MCP_VERSION`.
PR validation builds and smoke tests both versions with their respective JDKs.

For the 263 doctor test, add `--older-java /path/to/jdk-21/bin/java`
to verify the unsupported runtime report.

The smoke check runs the built JAR against a loopback SSE fixture.
It checks MCP initialization, a tool call, and a clean exit after stdin closes.
See [Build from source](README.md#build-from-source) for JAR and Docker builds.

## Documentation checks

Use Node.js 24.24 or later in the 24.x line and the pnpm version declared in `package.json`.
Install the locked dependencies with pnpm.
Maintain the development dependency versions in the `pnpm-workspace.yaml` catalog.
Pass file paths to the Markdown command to check only the files you changed.

```sh
pnpm install --frozen-lockfile
pnpm check
```

The full check needs the [workflow prerequisites](#workflow-checks).
It runs Ultracite, TypeScript, Markdown lint, script discovery and both test groups.
Use `pnpm check:lint` or `pnpm check:typecheck` to run either check alone.
Use `pnpm fix` to apply Ultracite fixes, then rerun `pnpm check`.
For Markdown alone, run `pnpm check:markdownlint-cli2` and `pnpm check:test:markdownlint-rules`.

Review rendered Markdown and cross-file heading fragments.

## Workflow checks

Parse the workflow YAML and inspect its expressions.
The workflows run `.github/scripts/` helpers from the repository root.
Install the [Node.js dependencies](#documentation-checks).
The workflow scripts require uv, Python 3.11 or later, Git, Bash, curl, and jq.
The fixture reads local Maven metadata and tests release recovery on loopback.
Run only the metadata cases with `pnpm check:test:release-dispatch -t metadata`.

```sh
pnpm check:test:release-dispatch
```

> [!CAUTION]
> Use the local fixture to verify release behavior.
> Keep live release dispatch and image publication out of documentation checks.

Preserve the following settings unless the task authorizes a change.

- Triggers and schedules
- Permissions
- Tag formats
- Artifact names
- Image tags

Update references to a workflow file when you rename it.
Use `.yaml` for repository workflows.
GitHub also supports `.yml` in its [workflow syntax].

## Writing

Start each prose sentence on a separate source line.
Use separate sentences for independent clauses that would share a semicolon.
Put at most one sentence in each table cell.
Use lists for enumerations when readers need to scan the items or follow steps.
Separate paragraphs with blank lines and preserve spaces between words.
Keep required content and syntax intact.

- Code
- Metadata
- Quotations
- URLs
- Table syntax
- Licenses

Apply these rules to maintained docs, contributor guidance, and issue text.
Use the same rules for PR text and commit bodies.
Leave generated files and the Gradle wrapper out of prose edits.

## Commits and pull requests

Use a short commit title followed by a blank line and a substantive body.
Explain the reason, changes, actual checks, and material limitations.

```text
docs: explain versioned bundle builds

Readers need the required dependency property and the generated artifact path.
Document JDK 21 and the versioned Docker build argument.
Validate relative links and JSON examples.
Live IDE and Docker integration checks are NOTRUN because this change covers documentation.
```

1. Open an ordinary PR from a feature branch.
2. Fill in the [PR template](.github/pull_request_template.md).
3. Review the complete posted changes.
4. Resolve blockers and meet the repository's merge requirements.
5. Confirm the changes on `main` before closing the linked issue, if any.
6. Remove the task branch after confirming that `main` contains its changes.

[bug report]: .github/ISSUE_TEMPLATE/bug_report.yaml
[maintenance template]: .github/ISSUE_TEMPLATE/maintenance.yaml
[workflow syntax]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#about-yaml-syntax-for-workflows
