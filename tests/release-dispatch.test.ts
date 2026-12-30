import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempDisposableSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { CustomPromisify } from "node:util";

import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import Fastify from "fastify";
import { expect as expectFixture, test as base } from "vitest";
import { parse } from "yaml";

const command: CustomPromisify<typeof execFile.__promisify__> = execFile;
const exec = promisify(command);
const python = await exec("uv", ["python", "find", "--offline", "--system"]);
const workflows = new URL("../.github/workflows/", import.meta.url);
const version = "1.2.3";
const tag = `v${version}`;
const jar = `mcpserver-stdio-${version}-bundle.jar`;
const digest = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;
const releases = "/repos/fixture/repo/releases";
const dispatchBody = { ref: "main", inputs: { tag } };

interface Step {
  name: string;
  id?: string;
  run?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  with?: { push?: boolean };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEnvironment = (value: unknown): value is Record<string, string> =>
  isRecord(value) &&
  Object.values(value).every((item) => typeof item === "string");

const isStep = (value: unknown): value is Step =>
  isRecord(value) &&
  typeof value.name === "string" &&
  ["id", "run", "uses", "if"].every(
    (key) => value[key] === undefined || typeof value[key] === "string"
  ) &&
  (value.env === undefined || isEnvironment(value.env)) &&
  (value.with === undefined ||
    (isRecord(value.with) &&
      (value.with.push === undefined || typeof value.with.push === "boolean")));

const workflow = (file: string, job: string) => {
  const document: unknown = parse(
    readFileSync(new URL(file, workflows), "utf-8")
  );
  if (
    !isRecord(document) ||
    !isEnvironment(document.env) ||
    !isRecord(document.jobs)
  ) {
    throw new Error(`Invalid workflow in ${file}`);
  }
  const target = document.jobs[job];
  if (
    !isRecord(target) ||
    !Array.isArray(target.steps) ||
    !target.steps.every(isStep)
  ) {
    throw new Error(`Invalid steps for ${job} in ${file}`);
  }
  return { env: document.env, steps: target.steps };
};

const evaluate = (source: string, context: data.Dictionary) => {
  const expression = source.trim().replaceAll(/^\$\{\{|\}\}$/gu, "");
  const parsed = new Parser(
    new Lexer(expression).lex().tokens,
    ["steps", "needs"],
    []
  ).parse();
  return new Evaluator(parsed, context).evaluate().coerceString();
};

const auto = workflow("auto-tag-upstream.yaml", "tag-if-new").steps;
const release = workflow("release-on-tag.yaml", "plan");
const prepare = release.steps.find((step) => step.id === "release");
const imagePublication = workflow("release-on-tag.yaml", "publish-image").steps;
const releasePublication = workflow(
  "release-on-tag.yaml",
  "publish-release"
).steps;
const imageCheck = workflow("release-on-tag.yaml", "check-image").steps.find(
  (step) => step.id === "check"
);
const latestSteps = workflow("release-on-tag.yaml", "promote-latest").steps;
const latestPlanStep = latestSteps.find((step) => step.id === "latest");
const latestAdvanceStep = latestSteps.find(
  (step) => step.name === "Advance latest to the verified image"
);
const latestCheckStep = workflow(
  "release-on-tag.yaml",
  "check-latest"
).steps.find((step) => step.run !== undefined);
const upstream = auto.find((step) => step.id === "upstream");
const dispatchStep = auto.find(
  (step) => step.run?.includes("/dispatches") === true
);
const push = imagePublication.find((step) => step.with?.push === true);
const create = releasePublication.find(
  (step) => step.name === "Create GitHub Release (bundle + docker)"
);
const repair = releasePublication.find((step) => Boolean(step.env?.UPLOAD_URL));
const bundleGate = releasePublication.find(
  (step) => step.name === "Refuse conflicting existing bundle bytes"
);
const retag = imagePublication.find((step) => Boolean(step.env?.ALIASES));
const login = imagePublication.find(
  (step) => step.uses?.startsWith("docker/login-action") === true
);
const setup = imagePublication.find(
  (step) => step.uses?.startsWith("docker/setup-buildx-action") === true
);

interface Asset {
  name: string;
  state: string;
  id: number;
  size: number;
  digest?: string;
}

const test = base.extend("fixture", async ({ task }, { onCleanup }) => {
  const directory = mkdtempDisposableSync(
    path.join(tmpdir(), "stdio-release-")
  );
  const root = directory.path;
  const api = Fastify();
  onCleanup(async () => {
    try {
      await api.close();
    } finally {
      directory.remove();
    }
  });
  const state = {
    published: false,
    draft: false,
    hidden: false,
    immutable: false,
    releaseError: 0,
    manifestError: 0,
    dispatchStatus: 204,
    assets: new Array<Asset>(),
    images: new Map<string, string>(),
    tagPageSize: 100,
    dispatches: new Array<unknown>(),
    writes: new Array<string>()
  };
  const current = () => ({
    id: 42,
    tag_name: tag,
    draft: state.draft,
    immutable: state.immutable,
    upload_url: `${address}/upload/42{?name,label}`,
    assets: state.assets
  });
  api.get(`${releases}/tags/${tag}`, (_, reply) => {
    if (
      state.releaseError ||
      !state.published ||
      (state.hidden && state.draft)
    ) {
      return reply.code(state.releaseError || 404).send();
    }
    return current();
  });
  api.get(releases, (request) => {
    expectFixture(request.query).toEqual({ per_page: "100", page: "1" });
    return state.published ? [current()] : [];
  });
  api.get("/token", (request) => {
    expectFixture(request.query).toMatchObject({
      service: "ghcr.io",
      scope: "repository:fixture/repo:pull"
    });
    return { token: "fixture-pull-token" };
  });
  api.get<{ Params: { ref: string } }>(
    "/v2/fixture/repo/manifests/:ref",
    (request, reply) => {
      if (state.manifestError) {
        return reply.code(state.manifestError).send();
      }
      const value = state.images.get(request.params.ref);
      if (value === undefined || value === "") {
        return reply.code(404).send({ errors: [{ code: "MANIFEST_UNKNOWN" }] });
      }
      return reply.header("Docker-Content-Digest", value).send();
    }
  );
  api.get<{ Querystring: { last?: string } }>(
    "/v2/fixture/repo/tags/list",
    (request, reply) => {
      const tags = [...state.images.keys()].toSorted();
      const from =
        request.query.last === undefined
          ? 0
          : tags.indexOf(request.query.last) + 1;
      const page = tags.slice(from, from + state.tagPageSize);
      const last = page.at(-1);
      if (from + page.length < tags.length && last !== undefined) {
        reply.header(
          "Link",
          `</v2/fixture/repo/tags/list?n=100&last=${encodeURIComponent(last)}>; rel="next"`
        );
      }
      return { name: "fixture/repo", tags: page };
    }
  );
  api.post(
    "/repos/fixture/repo/actions/workflows/release-on-tag.yaml/dispatches",
    (request, reply) => {
      state.dispatches.push(request.body);
      return reply
        .code(state.dispatchStatus)
        .send(
          state.dispatchStatus === 204
            ? undefined
            : "fixture: dispatch unavailable"
        );
    }
  );
  api.addContentTypeParser(
    "application/java-archive",
    { parseAs: "buffer" },
    (_, body, done) => {
      done(null, body);
    }
  );
  api.post<{ Querystring: { name: string }; Body: Buffer }>(
    "/upload/42",
    (request, reply) => {
      state.writes.push("upload");
      if (
        state.assets.length ||
        request.query.name !== jar ||
        !request.body.equals(bundle)
      ) {
        return reply.code(422).send();
      }
      const asset = {
        name: jar,
        state: "uploaded",
        size: request.body.length,
        id: 7,
        digest: bundleDigest
      };
      state.assets.push(asset);
      return reply.code(201).send(asset);
    }
  );
  api.delete(`${releases}/assets/7`, (_, reply) => {
    state.writes.push("delete");
    if (state.assets[0]?.state !== "starter") {
      return reply.code(400).send();
    }
    state.assets.length = 0;
    return reply.code(204).send();
  });
  api.patch(`${releases}/42`, (request, reply) => {
    state.writes.push("publish");
    if (state.assets[0]?.state !== "uploaded") {
      return reply.code(400).send();
    }
    expectFixture(request.body).toEqual({ draft: false });
    state.draft = false;
    return current();
  });
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const bundle = Buffer.from("fixture-bundle");
  const bundleDigest = `sha256:${createHash("sha256").update(bundle).digest("hex")}`;
  mkdirSync(path.join(root, "build/libs"), { recursive: true });
  writeFileSync(path.join(root, "build/libs", jar), bundle);
  cpSync(
    new URL("../.github/scripts", import.meta.url),
    path.join(root, ".github/scripts"),
    { recursive: true }
  );
  copyFileSync(
    new URL("fixtures/docker", import.meta.url),
    path.join(root, "docker")
  );
  const output = path.join(root, "output");
  const trace = path.join(root, "git.jsonl");
  const dockerLog = path.join(root, "docker.log");
  const env = {
    ...release.env,
    PATH: `${root}:${path.dirname(python.stdout.trim())}:${process.env.PATH}`,
    HOME: root,
    GITHUB_API_URL: address,
    GITHUB_REPOSITORY: "fixture/repo",
    GITHUB_OUTPUT: output,
    GITHUB_ACTOR: "fixture",
    GH_TOKEN: "fixture-token",
    REGISTRY_URL: address,
    http_proxy: "http://127.0.0.1:1",
    https_proxy: "http://127.0.0.1:1",
    no_proxy: "127.0.0.1",
    GIT_TRACE2_EVENT: trace,
    GIT_ALLOW_PROTOCOL: "file"
  };
  const git = async (...args: string[]) =>
    await exec("git", args, { cwd: root, env, timeout: 10_000 });
  await git("init", "-q");
  await git("init", "--bare", "-q", "origin.git");
  await git("remote", "add", "origin", path.join(root, "origin.git"));
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture"
  );
  const run = async (
    step: Step | undefined,
    variables: Record<string, string>
  ) => {
    if (step?.run === undefined || step.run === "") {
      throw new Error(`Expected a runnable workflow step for ${task.name}`);
    }
    writeFileSync(output, "");
    return await exec(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
      {
        cwd: root,
        env: { ...env, ...variables },
        timeout: 10_000
      }
    );
  };
  const readOutputs = () =>
    Object.fromEntries(
      readFileSync(output, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
  const plan = async (event = "workflow_dispatch") => {
    const refs = await git("ls-remote", "--tags", "origin", `refs/tags/${tag}`);
    if (!refs.stdout.trim()) {
      await git("tag", tag);
      await git("push", "origin", `refs/tags/${tag}`);
    }
    const head = await git("rev-parse", "HEAD");
    await run(prepare, {
      EXPECTED_COMMIT: event === "push" ? head.stdout.trim() : "",
      GITHUB_EVENT_NAME: event,
      INPUT_TAG: event === "push" ? "" : tag,
      GITHUB_REF_NAME: event === "push" ? tag : "main"
    });
    const outputs = readOutputs();
    expectFixture(outputs).toMatchObject({ tag, jar });
    if (prepare?.id === undefined || prepare.id === "") {
      throw new Error("Missing release step ID");
    }
    const context: unknown = JSON.parse(
      JSON.stringify({
        steps: { [prepare.id]: { outputs } },
        needs: {
          plan: { outputs },
          build: { outputs: { sha256: bundleDigest } }
        }
      }),
      data.reviver
    );
    if (!(context instanceof data.Dictionary)) {
      throw new TypeError("Invalid expression context");
    }
    const publication = [
      login,
      setup,
      push,
      retag,
      bundleGate,
      repair,
      create
    ].filter((step) => step !== undefined);
    const selected = publication.filter(
      (step) =>
        step.if === undefined ||
        step.if === "" ||
        evaluate(step.if, context) === "true"
    );
    return {
      selected,
      outputs,
      execute: async (step: Step | undefined) => {
        expectFixture(selected).toContain(step);
        return await run(
          step,
          Object.fromEntries(
            Object.entries(step?.env ?? {})
              .filter(
                ([, value]) =>
                  value.startsWith("${{ steps.") ||
                  value.startsWith("${{ needs.")
              )
              .map(([key, value]) => [key, evaluate(value, context)])
          )
        );
      }
    };
  };
  return {
    async metadata(xml: string) {
      const file = path.join(root, "maven-metadata.xml");
      writeFileSync(file, xml);
      return await run(upstream, { METADATA_URL: pathToFileURL(file).href });
    },
    state,
    git,
    plan,
    bundleDigest,
    latestPlan: async (commit: string, expected: string) => {
      await run(latestPlanStep, {
        TAG: tag,
        EXPECTED_COMMIT: commit,
        EXPECTED_IMAGE: expected
      });
      return readOutputs();
    },
    advanceLatest: async (expected: string) =>
      await run(latestAdvanceStep, { IMAGE_DIGEST: expected }),
    checkLatest: async (commit: string, expected: string) =>
      await run(latestCheckStep, {
        TAG: tag,
        EXPECTED_COMMIT: commit,
        EXPECTED_LATEST: expected
      }),
    checkImage: async (commit: string, expected: string) =>
      await run(imageCheck, {
        TAG: tag,
        EXPECTED_COMMIT: commit,
        IMAGE_DIGEST: expected
      }),
    checkBundle: async (commit: string, expected: string) =>
      await run(
        {
          name: "Check release",
          run: 'python3 .github/scripts/release_state.py --expected-commit "$EXPECTED_COMMIT" --check-release --expected-bundle "$EXPECTED_DIGEST" "$TAG"'
        },
        { TAG: tag, EXPECTED_COMMIT: commit, EXPECTED_DIGEST: expected }
      ),
    trace,
    dispatch: async () => await run(dispatchStep, { TAG: tag }),
    output: () => readFileSync(output, "utf-8"),
    docker: () =>
      existsSync(dockerLog)
        ? readFileSync(dockerLog, "utf-8").trimEnd().split("\n")
        : []
  };
});

test.concurrent.for([
  ["<release>1.2.4</release><latest>1.2.3</latest>", "1.2.4"],
  ["<latest>1.2.3</latest>", "1.2.3"],
  [
    "<versions><version>1</version><version>2</version><version/></versions>",
    "2"
  ]
])("reads metadata %s", async ([body, expected], { fixture, expect }) => {
  const result = await fixture.metadata(
    `<metadata><versioning>${body}</versioning></metadata>`
  );
  expect(result.stdout).toBe(`${expected}\n`);
  expect(fixture.output()).toBe(`version=${expected}\ntag=v${expected}\n`);
});

test.concurrent.for([
  "<metadata>",
  "<metadata/>",
  "<metadata><versioning><release>1.2-rc</release><latest>1.2.3</latest></versioning></metadata>"
])("rejects invalid metadata %s", async (xml, { fixture, expect }) => {
  const failure = fixture.metadata(xml);
  await expect(failure).rejects.toHaveProperty("code", 1);
  await expect(failure).rejects.toHaveProperty(
    "stderr",
    expect.stringContaining("ERROR:")
  );
  expect(fixture.output()).toBe("");
});

test.concurrent("retries a failed dispatch without pushing the tag twice", async ({
  fixture,
  expect
}) => {
  const { state, dispatch, git, plan } = fixture;
  state.dispatchStatus = 503;
  const failure = dispatch();
  await expect(failure).rejects.toHaveProperty(
    "stderr",
    expect.stringContaining("503")
  );
  await expect(failure).rejects.toHaveProperty(
    "stdout",
    expect.stringContaining("fixture: dispatch unavailable")
  );
  const remote = await git(
    "ls-remote",
    "--exit-code",
    "--tags",
    "origin",
    `refs/tags/${tag}`
  );
  state.dispatchStatus = 204;
  await dispatch();
  expect(
    await git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)
  ).toHaveProperty("stdout", remote.stdout);
  const commands = readFileSync(fixture.trace, "utf-8")
    .trimEnd()
    .split("\n")
    .flatMap((line) => {
      const event: unknown = JSON.parse(line);
      if (!isRecord(event) || event.event !== "start") {
        return [];
      }
      if (
        !Array.isArray(event.argv) ||
        !event.argv.every((arg): arg is string => typeof arg === "string")
      ) {
        throw new Error("Invalid Git trace arguments");
      }
      return [event.argv.slice(1)];
    });
  expect(commands.filter((args) => args[0] === "tag")).toMatchObject([
    ["tag", "-a", tag, "-m", expect.any(String)]
  ]);
  expect(commands.filter((args) => args[0] === "push")).toEqual([
    ["push", "origin", `refs/tags/${tag}`]
  ]);
  expect(state.dispatches).toEqual([dispatchBody, dispatchBody]);
  expect(await plan()).toHaveProperty(
    "selected",
    expect.arrayContaining([push, create])
  );
  state.images = new Map([
    [version, digest],
    [tag, digest],
    ["latest", digest]
  ]);
  const { selected } = await plan();
  expect(selected).toContain(create);
  expect(selected).not.toContain(push);
});

test.concurrent.for([
  { draft: true, hidden: false, asset: null, writes: ["upload", "publish"] },
  { draft: true, hidden: true, asset: "uploaded", writes: ["publish"] },
  {
    draft: true,
    hidden: true,
    asset: "starter",
    writes: ["delete", "upload", "publish"]
  },
  { draft: false, hidden: false, asset: null, writes: ["upload"] }
])(
  "repairs draft=$draft hidden=$hidden asset=$asset",
  async ({ draft, hidden, asset, writes }, { fixture, expect }) => {
    const { state, dispatch, plan } = fixture;
    Object.assign(state, { published: true, draft, hidden });
    state.images = new Map([
      [version, digest],
      [tag, digest],
      ["latest", draft ? digest : other],
      ...(draft
        ? []
        : ([
            ["1.2.4", other],
            ["v1.2.4", other]
          ] as const))
    ]);
    if (asset !== null && asset !== "") {
      state.assets.push({
        name: jar,
        id: 7,
        state: asset,
        size: asset === "uploaded" ? 10 : 0,
        ...(asset === "uploaded" ? { digest: fixture.bundleDigest } : {})
      });
    }
    await dispatch();
    expect(state.dispatches).toEqual([dispatchBody]);
    const { selected, execute } = await plan("push");
    expect(selected).toContain(repair);
    expect(selected).not.toContain(create);
    expect(selected).not.toContain(push);
    expect(selected).not.toContain(retag);
    if (bundleGate !== undefined && selected.includes(bundleGate)) {
      await execute(bundleGate);
    }
    await execute(repair);
    expect(state.writes).toEqual(writes);
    expect(state.draft).toBe(false);
    expect(state.assets[0].state).toBe("uploaded");
    expect(await plan()).toHaveProperty("selected", []);
    await dispatch();
    expect(state.dispatches).toEqual([dispatchBody]);
  }
);

test.concurrent("restores the version alias before release creation", async ({
  fixture,
  expect
}) => {
  fixture.state.images = new Map([
    [tag, digest],
    ["latest", digest]
  ]);
  const { selected, execute } = await fixture.plan();
  expect(selected).not.toContain(push);
  await execute(retag);
  expect(fixture.docker()).toEqual([
    `buildx imagetools create --tag ghcr.io/fixture/repo:${version} ghcr.io/fixture/repo@${digest}`
  ]);
});

test.concurrent.for([
  {
    name: "registry lookup",
    status: 403,
    versionDigest: digest,
    latest: digest,
    immutable: false,
    error: "403"
  },
  {
    name: "conflicting tags",
    status: 0,
    versionDigest: other,
    latest: digest,
    immutable: false,
    error: "point to different digests"
  },
  {
    name: "immutable release",
    status: 0,
    versionDigest: digest,
    latest: digest,
    immutable: true,
    error: "Immutable GitHub release 42"
  }
])(
  "blocks $name",
  async (
    { status, versionDigest, latest, immutable, error },
    { fixture, expect }
  ) => {
    const { state, plan, output } = fixture;
    state.published = immutable;
    state.immutable = immutable;
    state.manifestError = status;
    state.images = new Map([
      [version, versionDigest],
      [tag, digest],
      ["latest", latest]
    ]);
    await expect(plan()).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining(error)
    );
    expect(output()).toBe("");
  }
);

const publishedTest = test.extend("published", ({ fixture }) => {
  const { state } = fixture;
  state.published = true;
  state.immutable = true;
  state.assets.push({
    name: jar,
    id: 7,
    size: 10,
    state: "uploaded",
    digest: fixture.bundleDigest
  });
  return fixture;
});

publishedTest.concurrent.for([
  { missing: version, surviving: tag, latest: other },
  { missing: tag, surviving: version, latest: null }
])(
  "restores published alias $missing only",
  async ({ missing, surviving, latest }, { published, expect }) => {
    const { state, dispatch, plan, docker } = published;
    state.images.set(surviving, digest);
    if (latest !== null && latest !== "") {
      state.images.set("latest", latest);
    }
    await dispatch();
    expect(state.dispatches).toEqual([dispatchBody]);
    const { selected, execute } = await plan();
    expect(selected).toEqual([login, setup, retag]);
    await execute(retag);
    expect(docker()).toEqual([
      `buildx imagetools create --tag ghcr.io/fixture/repo:${missing} ghcr.io/fixture/repo@${digest}`
    ]);
    expect(state.writes).toEqual([]);
  }
);

publishedTest.concurrent(
  "skips complete releases",
  async ({ published, expect }) => {
    const { state, dispatch, plan, docker } = published;
    state.images = new Map([
      [version, digest],
      [tag, digest],
      ["latest", digest]
    ]);
    await dispatch();
    expect(await plan()).toHaveProperty("selected", []);
    expect(state.dispatches).toEqual([]);
    expect(docker()).toEqual([]);
    expect(state.writes).toEqual([]);
  }
);

publishedTest.concurrent.for(
  [
    {
      versionDigest: digest,
      tagDigest: other,
      status: 0,
      message: "point to different digests"
    },
    {
      versionDigest: digest,
      tagDigest: "invalid",
      status: 0,
      message: "no valid manifest digest"
    },
    { versionDigest: digest, tagDigest: digest, status: 503, message: "503" },
    {
      versionDigest: null,
      tagDigest: null,
      status: 0,
      message: "no versioned image digest"
    }
  ].flatMap((example) =>
    ["dispatch", "plan"].map((operation) => ({ ...example, operation }))
  )
)(
  "rejects registry state in $operation: $message",
  async (
    { versionDigest, tagDigest, status, message, operation },
    { published, expect }
  ) => {
    const { state, dispatch, plan, docker, output } = published;
    state.images.set("latest", digest);
    if (versionDigest !== null && versionDigest !== "") {
      state.images.set(version, versionDigest);
    }
    if (tagDigest !== null && tagDigest !== "") {
      state.images.set(tag, tagDigest);
    }
    state.manifestError = status;
    const step = operation === "dispatch" ? dispatch : plan;
    await expect(step()).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining(message)
    );
    expect(output()).toBe("");
    expect(state.dispatches).toEqual([]);
    expect(docker()).toEqual([]);
    expect(state.writes).toEqual([]);
  }
);

test.concurrent("fails closed on a release lookup error", async ({
  fixture,
  expect
}) => {
  fixture.state.releaseError = 403;
  await expect(fixture.dispatch()).rejects.toHaveProperty(
    "stderr",
    expect.stringContaining("403")
  );
  expect(fixture.state.dispatches).toEqual([]);
});

test.concurrent("read-only image check rejects a missing or changed alias", async ({
  fixture,
  expect
}) => {
  const { state, plan, checkImage } = fixture;
  state.images.set(version, digest);
  state.images.set(tag, digest);
  state.images.set("latest", digest);
  const { outputs } = await plan();
  await expect(checkImage(outputs.commit, digest)).resolves.toHaveProperty(
    "stdout",
    expect.stringContaining(digest)
  );
  state.images.delete(version);
  await expect(checkImage(outputs.commit, digest)).rejects.toHaveProperty(
    "code",
    1
  );
  state.images.set(version, other);
  state.images.set(tag, other);
  await expect(checkImage(outputs.commit, digest)).rejects.toHaveProperty(
    "code",
    1
  );
  expect(state.writes).toEqual([]);
});

publishedTest.concurrent(
  "read-only bundle check rejects conflicting release bytes",
  async ({ published, expect }) => {
    const { state, plan, checkBundle, bundleDigest } = published;
    state.images.set(version, digest);
    state.images.set(tag, digest);
    const { outputs } = await plan();
    await expect(
      checkBundle(outputs.commit, bundleDigest)
    ).resolves.toHaveProperty("stdout", expect.stringContaining(bundleDigest));
    state.assets[0].digest = other;
    await expect(
      checkBundle(outputs.commit, bundleDigest)
    ).rejects.toHaveProperty("code", 1);
    expect(state.writes).toEqual([]);
  }
);

test.concurrent("rejects a moved tag before checking an otherwise valid image", async ({
  fixture,
  expect
}) => {
  const { state, plan, checkImage, git } = fixture;
  state.images.set(version, digest);
  state.images.set(tag, digest);
  state.images.set("latest", digest);
  const { outputs } = await plan();
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "different commit"
  );
  await git("push", "origin", "HEAD:refs/heads/different");
  const changed = await git("rev-parse", "HEAD");
  await git(
    "--git-dir=origin.git",
    "update-ref",
    `refs/tags/${tag}`,
    changed.stdout.trim()
  );
  await expect(checkImage(outputs.commit, digest)).rejects.toHaveProperty(
    "stderr",
    expect.stringContaining("changed from")
  );
  expect(state.writes).toEqual([]);
});

test.concurrent("repairs an incomplete older release without moving the newer latest image", async ({
  fixture,
  expect
}) => {
  const { state, plan, latestPlan, checkLatest, docker } = fixture;
  state.published = true;
  state.tagPageSize = 2;
  state.images.set("1.2.4", other);
  state.images.set("v1.2.4", other);
  state.images.set("latest", other);
  const { selected, outputs, execute } = await plan();
  expect(selected).toContain(push);
  state.images.set(version, digest);
  state.images.set(tag, digest);
  await execute(repair);
  const latest = await latestPlan(outputs.commit, digest);
  expect(latest).toMatchObject({ promote: "false", previous: other });
  await expect(checkLatest(outputs.commit, other)).resolves.toBeDefined();
  expect(state.assets[0].state).toBe("uploaded");
  expect(state.images.get("latest")).toBe(other);
  expect(docker()).toEqual([]);
});

publishedTest.concurrent(
  "advances latest only from a known earlier version and checks the resulting digest",
  async ({ published, expect }) => {
    const { state, plan, latestPlan, advanceLatest, checkLatest, docker } =
      published;
    state.images.set(version, digest);
    state.images.set(tag, digest);
    state.images.set("1.2.2", other);
    state.images.set("v1.2.2", other);
    state.images.set("latest", other);
    const { outputs } = await plan();
    const latest = await latestPlan(outputs.commit, digest);
    expect(latest).toMatchObject({ promote: "true", digest, previous: other });
    await advanceLatest(digest);
    expect(docker()).toEqual([
      `buildx imagetools create --tag ghcr.io/fixture/repo:latest ghcr.io/fixture/repo@${digest}`
    ]);
    await expect(checkLatest(outputs.commit, digest)).rejects.toHaveProperty(
      "code",
      1
    );
    state.images.set("latest", digest);
    await expect(checkLatest(outputs.commit, digest)).resolves.toBeDefined();
  }
);

publishedTest.concurrent(
  "does not overwrite latest when its existing digest has no earlier version",
  async ({ published, expect }) => {
    const { state, plan, latestPlan } = published;
    state.images.set(version, digest);
    state.images.set(tag, digest);
    state.images.set("latest", other);
    const { outputs } = await plan();
    await expect(latestPlan(outputs.commit, digest)).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("verified earlier version")
    );
    expect(state.images.get("latest")).toBe(other);
  }
);

publishedTest.concurrent(
  "dispatches again to recover a missing latest alias on a complete newest release",
  async ({ published, expect }) => {
    const { state, dispatch } = published;
    state.images.set(version, digest);
    state.images.set(tag, digest);
    await dispatch();
    expect(state.dispatches).toEqual([dispatchBody]);
  }
);

test.concurrent("refuses to finalize a draft with bytes different from the checked bundle", async ({
  fixture,
  expect
}) => {
  const { state, plan } = fixture;
  state.published = true;
  state.draft = true;
  state.images.set(version, digest);
  state.images.set(tag, digest);
  state.images.set("latest", digest);
  state.assets.push({
    name: jar,
    id: 7,
    size: 10,
    state: "uploaded",
    digest: other
  });
  const { selected, execute } = await plan();
  expect(selected).toContain(bundleGate);
  await expect(execute(bundleGate)).rejects.toHaveProperty("code", 1);
  expect(state.draft).toBe(true);
  expect(state.writes).toEqual([]);
});
