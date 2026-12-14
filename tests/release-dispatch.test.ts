import { execFile } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempDisposableSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import Fastify from "fastify";
import { expect, test as base } from "vitest";
import { parse } from "yaml";

const exec = promisify(execFile);
const python = await exec("uv", ["python", "find", "--offline", "--system"]);
const workflows = new URL("../.github/workflows/", import.meta.url);
const version = "1.2.3";
const tag = `v${version}`;
const jar = `mcpserver-stdio-${version}-bundle.jar`;
const digest = "sha256:" + "a".repeat(64);
const other = "sha256:" + "b".repeat(64);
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

function workflow(file: string): {
  env: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
} {
  return parse(readFileSync(new URL(file, workflows), "utf8"));
}

const auto = workflow("auto-tag-upstream.yaml").jobs["tag-if-new"].steps;
const release = workflow("release-on-tag.yaml");
const steps = release.jobs["build-and-release"].steps;
const [checkout, prepare, ...publication] = steps;
const upstream = auto.find(step => step.id === "upstream");
const dispatch = auto.find(step => step.run?.includes("/dispatches"));
const push = publication.find(step => step.with?.push);
const create = publication.find(step => step.uses?.startsWith("softprops/action-gh-release"));
const repair = publication.find(step => step.env?.UPLOAD_URL);
const retag = publication.find(step => step.env?.ALIASES);
const login = publication.find(step => step.uses?.startsWith("docker/login-action"));
const setup = publication.find(step => step.uses?.startsWith("docker/setup-buildx-action"));

interface Asset {
  name: string;
  state: string;
  id: number;
  size: number;
}

const test = base.extend("fixture", async ({}, { onCleanup }) => {
  const directory = mkdtempDisposableSync(join(tmpdir(), "stdio-release-"));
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
    dispatches: new Array<unknown>(),
    writes: new Array<string>()
  };
  const current = () => ({
    id: 42, tag_name: tag, draft: state.draft, immutable: state.immutable,
    upload_url: `${address}/upload/42{?name,label}`, assets: state.assets
  });
  api.get(`${releases}/tags/${tag}`, async (_, reply) => {
    if (state.releaseError || !state.published || state.hidden && state.draft) {
      return reply.code(state.releaseError || 404).send();
    }
    return current();
  });
  api.get(releases, async request => {
    expect(request.query).toEqual({ per_page: "100", page: "1" });
    return state.published ? [current()] : [];
  });
  api.get("/token", async request => {
    expect(request.query).toMatchObject({ service: "ghcr.io", scope: "repository:fixture/repo:pull" });
    return { token: "fixture-pull-token" };
  });
  api.get<{ Params: { ref: string } }>("/v2/fixture/repo/manifests/:ref", async (request, reply) => {
    if (state.manifestError) {
      return reply.code(state.manifestError).send();
    }
    const value = state.images.get(request.params.ref);
    if (!value) {
      return reply.code(404).send({ errors: [{ code: "MANIFEST_UNKNOWN" }] });
    }
    return reply.header("Docker-Content-Digest", value).send();
  });
  api.post("/repos/fixture/repo/actions/workflows/release-on-tag.yaml/dispatches", async (request, reply) => {
    state.dispatches.push(request.body);
    return reply.code(state.dispatchStatus).send(state.dispatchStatus === 204 ? undefined : "fixture: dispatch unavailable");
  });
  api.addContentTypeParser("application/java-archive", { parseAs: "buffer" }, (_, body, done) => done(null, body));
  api.post<{ Querystring: { name: string }; Body: Buffer }>("/upload/42", async (request, reply) => {
    state.writes.push("upload");
    if (state.assets.length || request.query.name !== jar || !request.body.equals(bundle)) {
      return reply.code(422).send();
    }
    const asset = { name: jar, state: "uploaded", size: request.body.length, id: 7 };
    state.assets.push(asset);
    return reply.code(201).send(asset);
  });
  api.delete(`${releases}/assets/7`, async (_, reply) => {
    state.writes.push("delete");
    if (state.assets[0]?.state !== "starter") {
      return reply.code(400).send();
    }
    state.assets.length = 0;
    return reply.code(204).send();
  });
  api.patch(`${releases}/42`, async (request, reply) => {
    state.writes.push("publish");
    if (state.assets[0]?.state !== "uploaded") {
      return reply.code(400).send();
    }
    expect(request.body).toEqual({ draft: false });
    state.draft = false;
    return current();
  });
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const bundle = Buffer.from("fixture-bundle");
  mkdirSync(join(root, "build/libs"), { recursive: true });
  writeFileSync(join(root, "build/libs", jar), bundle);
  cpSync(new URL("../scripts", import.meta.url), join(root, "scripts"), { recursive: true });
  copyFileSync(new URL("./fixtures/docker", import.meta.url), join(root, "docker"));
  const output = join(root, "output");
  const trace = join(root, "git.jsonl");
  const dockerLog = join(root, "docker.log");
  const env = {
    ...release.env,
    PATH: `${root}:${dirname(python.stdout.trim())}:${process.env.PATH}`,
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
  const git = (...args: string[]) => exec("git", args, { cwd: root, env, timeout: 10000 });
  await git("init", "-q");
  await git("init", "--bare", "-q", "origin.git");
  await git("remote", "add", "origin", join(root, "origin.git"));
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-qm", "fixture");

  async function run(step: Step | undefined, variables: Record<string, string>) {
    if (!step?.run) {
      throw new Error("Expected a runnable workflow step");
    }
    writeFileSync(output, "");
    return exec("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      cwd: root, env: { ...env, ...variables }, timeout: 10000
    });
  }

  async function plan(event = "workflow_dispatch") {
    await run(prepare, {
      GITHUB_EVENT_NAME: event, INPUT_TAG: event === "push" ? "" : tag,
      GITHUB_REF_NAME: event === "push" ? tag : "main"
    });
    const outputs = Object.fromEntries(readFileSync(output, "utf8").trimEnd().split("\n").map(line => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    expect(outputs).toMatchObject({ tag, jar });
    if (!prepare.id) {
      throw new Error("Missing release step ID");
    }
    const context = JSON.parse(JSON.stringify({ steps: { [prepare.id]: { outputs } } }), data.reviver);
    function evaluate(source: string) {
      const expression = source.trim().replace(/^\$\{\{|\}\}$/g, "");
      const parsed = new Parser(new Lexer(expression).lex().tokens, ["steps"], []).parse();
      return new Evaluator(parsed, context).evaluate();
    }
    const selected = publication.filter(step => !step.if || evaluate(step.if).coerceString() === "true");
    return {
      selected,
      execute(step: Step | undefined) {
        expect(selected).toContain(step);
        return run(step, Object.fromEntries(Object.entries(step?.env ?? {})
          .filter(([, value]) => value.startsWith("${{ steps."))
          .map(([key, value]) => [key, evaluate(value).coerceString()])));
      }
    };
  }

  return {
    metadata(xml: string) {
      const file = join(root, "maven-metadata.xml");
      writeFileSync(file, xml);
      return run(upstream, { METADATA_URL: pathToFileURL(file).href });
    },
    state, git, plan, trace, dispatch: () => run(dispatch, { TAG: tag }),
    output: () => readFileSync(output, "utf8"),
    docker: () => existsSync(dockerLog) ? readFileSync(dockerLog, "utf8").trimEnd().split("\n") : []
  };
});

base("checks out the workflow revision before reading release state", () => {
  expect(checkout).toMatchObject({ uses: expect.stringMatching(/^actions\/checkout@/), with: { ref: "${{ github.workflow_sha }}" } });
});

test.concurrent.for([
  ["<release>1.2.4</release><latest>1.2.3</latest>", "1.2.4"],
  ["<latest>1.2.3</latest>", "1.2.3"],
  ["<versions><version>1</version><version>2</version><version/></versions>", "2"]
])("reads metadata %s", async ([body, expected], { fixture, expect }) => {
  const result = await fixture.metadata(`<metadata><versioning>${body}</versioning></metadata>`);
  expect(result.stdout).toBe(`${expected}\n`);
  expect(fixture.output()).toBe(`version=${expected}\ntag=v${expected}\n`);
});

test.concurrent.for([
  "<metadata>",
  "<metadata/>",
  "<metadata><versioning><release>1.2-rc</release><latest>1.2.3</latest></versioning></metadata>"
])("rejects invalid metadata %s", async (xml, { fixture, expect }) => {
  await expect(fixture.metadata(xml)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("ERROR:") });
  expect(fixture.output()).toBe("");
});

base("uses .yaml workflow filenames", () => {
  expect(readdirSync(workflows).filter(name => name.endsWith(".yml"))).toEqual([]);
});

test.concurrent("retries a failed dispatch without pushing the tag twice", async ({ fixture, expect }) => {
  const { state, dispatch, git, plan } = fixture;
  state.dispatchStatus = 503;
  await expect(dispatch()).rejects.toMatchObject({
    stderr: expect.stringContaining("503"), stdout: expect.stringContaining("fixture: dispatch unavailable")
  });
  const remote = await git("ls-remote", "--exit-code", "--tags", "origin", `refs/tags/${tag}`);
  state.dispatchStatus = 204;
  await dispatch();
  expect((await git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)).stdout).toBe(remote.stdout);
  const commands = readFileSync(fixture.trace, "utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line))
    .filter(event => event.event === "start")
    .map(event => event.argv.slice(1));
  expect(commands.filter(args => args[0] === "tag")).toMatchObject([["tag", "-a", tag, "-m", expect.any(String)]]);
  expect(commands.filter(args => args[0] === "push")).toEqual([["push", "origin", `refs/tags/${tag}`]]);
  expect(state.dispatches).toEqual([dispatchBody, dispatchBody]);
  expect((await plan()).selected).toEqual(expect.arrayContaining([push, create]));
  state.images = new Map([[version, digest], [tag, digest], ["latest", digest]]);
  const { selected } = await plan();
  expect(selected).toContain(create);
  expect(selected).not.toContain(push);
});

test.concurrent.for([
  { draft: true, hidden: false, asset: null, writes: ["upload", "publish"] },
  { draft: true, hidden: true, asset: "uploaded", writes: ["publish"] },
  { draft: true, hidden: true, asset: "starter", writes: ["delete", "upload", "publish"] },
  { draft: false, hidden: false, asset: null, writes: ["upload"] }
])("repairs draft=$draft hidden=$hidden asset=$asset", async ({ draft, hidden, asset, writes }, { fixture, expect }) => {
  const { state, dispatch, plan } = fixture;
  Object.assign(state, { published: true, draft, hidden });
  state.images = new Map([[version, digest], [tag, digest], ["latest", draft ? digest : other]]);
  if (asset) {
    state.assets.push({ name: jar, id: 7, state: asset, size: asset === "uploaded" ? 10 : 0 });
  }
  await dispatch();
  expect(state.dispatches).toEqual([dispatchBody]);
  const { selected, execute } = await plan("push");
  expect(selected).toContain(repair);
  expect(selected).not.toContain(create);
  expect(selected).not.toContain(push);
  expect(selected).not.toContain(retag);
  await execute(repair);
  expect(state.writes).toEqual(writes);
  expect(state.draft).toBe(false);
  expect(state.assets[0].state).toBe("uploaded");
  expect((await plan()).selected).toEqual([]);
  await dispatch();
  expect(state.dispatches).toEqual([dispatchBody]);
});

test.concurrent("restores the version alias before release creation", async ({ fixture, expect }) => {
  fixture.state.images = new Map([[tag, digest], ["latest", digest]]);
  const { selected, execute } = await fixture.plan();
  expect(selected).not.toContain(push);
  await execute(retag);
  expect(fixture.docker()).toEqual([`buildx imagetools create --tag ghcr.io/fixture/repo:${version} ghcr.io/fixture/repo@${digest}`]);
});

test.concurrent.for([
  { name: "registry lookup", status: 403, versionDigest: digest, latest: digest, immutable: false, error: "403" },
  { name: "conflicting tags", status: 0, versionDigest: other, latest: digest, immutable: false, error: "point to different digests" },
  { name: "ambiguous latest", status: 0, versionDigest: digest, latest: other, immutable: false, error: "registry state cannot show" },
  { name: "immutable release", status: 0, versionDigest: digest, latest: digest, immutable: true, error: "Immutable GitHub release 42" }
])("blocks $name", async ({ status, versionDigest, latest, immutable, error }, { fixture, expect }) => {
  const { state, plan, output } = fixture;
  state.published = immutable;
  state.immutable = immutable;
  state.manifestError = status;
  state.images = new Map([[version, versionDigest], [tag, digest], ["latest", latest]]);
  await expect(plan()).rejects.toMatchObject({ stderr: expect.stringContaining(error) });
  expect(output()).toBe("");
});

const published = test.extend("published", ({ fixture }) => {
  const { state } = fixture;
  state.published = true;
  state.immutable = true;
  state.assets.push({ name: jar, id: 7, size: 10, state: "uploaded" });
  return fixture;
});

published.concurrent.for([
  { missing: version, surviving: tag, latest: other },
  { missing: tag, surviving: version, latest: null }
])("restores published alias $missing only", async ({ missing, surviving, latest }, { published, expect }) => {
  const { state, dispatch, plan, docker } = published;
  state.images.set(surviving, digest);
  if (latest) {
    state.images.set("latest", latest);
  }
  await dispatch();
  expect(state.dispatches).toEqual([dispatchBody]);
  const { selected, execute } = await plan();
  expect(selected).toEqual([login, setup, retag]);
  await execute(retag);
  expect(docker()).toEqual([`buildx imagetools create --tag ghcr.io/fixture/repo:${missing} ghcr.io/fixture/repo@${digest}`]);
  expect(state.writes).toEqual([]);
});

published.concurrent("skips complete releases", async ({ published, expect }) => {
  const { state, dispatch, plan, docker } = published;
  state.images = new Map([[version, digest], [tag, digest]]);
  await dispatch();
  expect((await plan()).selected).toEqual([]);
  expect(state.dispatches).toEqual([]);
  expect(docker()).toEqual([]);
  expect(state.writes).toEqual([]);
});

published.concurrent.for([
  { versionDigest: digest, tagDigest: other, status: 0, message: "point to different digests" },
  { versionDigest: digest, tagDigest: "invalid", status: 0, message: "no valid manifest digest" },
  { versionDigest: digest, tagDigest: digest, status: 503, message: "503" },
  { versionDigest: null, tagDigest: null, status: 0, message: "no versioned image digest" }
])("rejects registry state: $message", async ({ versionDigest, tagDigest, status, message }, { published, expect }) => {
  const { state, dispatch, plan, docker, output } = published;
  state.images.set("latest", digest);
  if (versionDigest) {
    state.images.set(version, versionDigest);
  }
  if (tagDigest) {
    state.images.set(tag, tagDigest);
  }
  state.manifestError = status;
  for (const step of [dispatch, plan]) {
    await expect(step()).rejects.toMatchObject({ stderr: expect.stringContaining(message) });
    expect(output()).toBe("");
    expect(state.dispatches).toEqual([]);
    expect(docker()).toEqual([]);
    expect(state.writes).toEqual([]);
  }
});

test.concurrent("fails closed on a release lookup error", async ({ fixture, expect }) => {
  fixture.state.releaseError = 403;
  await expect(fixture.dispatch()).rejects.toMatchObject({ stderr: expect.stringContaining("403") });
  expect(fixture.state.dispatches).toEqual([]);
});
