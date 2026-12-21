// quick-check: covers .github/workflows/lancerlogin.yml
// The launcher workflow, its release-owned entry (scripts/launch.mjs), the provisioning it runs (scripts/provision.mjs)
// and the slug-based resource discovery of the update controller. Everything here is synthetic: no Cloudflare or GitHub
// request leaves the process, and the only child processes are git and a POSIX shell on local temporary repositories.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Stop, apiBuildDirectory, buildPhase, launch, launchEnvironment, launchRequest, launcherSecrets, pluginTokenVariable, releaseTag, resolveRelease, windowsRefusal, withoutSecrets } from "../scripts/launch.mjs";
import { checkUpdateCredential, configuredRelease, deployedState, installedRelease, provisionDeploy, provisionPreflight, provisionSummary, verifyDeployment } from "../scripts/provision.mjs";
import { createLiveUpgradeIO, discoverInstallationResources, executeWebUpgrade, upgradeHelp, validateUpgradeEnvironment } from "../scripts/run-web-upgrade.mjs";
import * as moduleCheck from "../scripts/check-provision-modules.mjs";
import * as updater from "../scripts/run-web-upgrade.mjs";
import { rehearseLauncherPhases } from "../scripts/rehearse-web-upgrade.mjs";
import { findShell, requireTool, toolSkip } from "./fixtures/host-tools.mjs";

const repositoryRoot = resolve(".");
const launcherPath = ".github/workflows/lancerlogin.yml";
const launcherText = () => readFileSync(join(repositoryRoot, launcherPath), "utf8").replace(/\r\n/g, "\n");
const stepsOf = (workflow) => workflow.split(/\n(?= {6}- )/);
const launchJob = () => launcherText().split(/\n  launch:\n/)[1];
const launchSteps = () => stepsOf(launchJob()).slice(1);
const secretsIn = (text) => [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]).sort();
const runBlock = (step) => {
  const lines = step.split("\n"); const start = lines.findIndex((line) => /^ {8}run: \|$/.test(line));
  return lines.slice(start + 1).map((line) => line.slice(10)).join("\n");
};
const stopped = (code) => (error) => error instanceof Stop && error.code === code;

const jobOf = (name) => { const rest = launcherText().split(new RegExp("\\n  " + name + ":\\n"))[1]; assert.ok(rest, name); return rest.split(/\n  [a-z]+:\n/)[0]; };
const resolveSteps = () => stepsOf(jobOf("resolve")).slice(1);
const runBlocks = () => [...launcherText().matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((match) => match[2]).concat([...launcherText().matchAll(/\n +run: (?!\|)(.+)/g)].map((match) => match[1]));

test("the launcher runs only on main of a private repository, with fixed inputs and no commit", () => {
  const workflow = launcherText();
  assert.match(workflow, /^name: LancerLogin$/m);
  // The dashboard recognises its run by this title, as it does for the earlier update workflow.
  assert.match(workflow, /^run-name: \$\{\{ inputs\.request_id != '' && format\('LancerLogin web update \{0\}', inputs\.request_id\) \|\| /m);
  const inputs = workflow.split(/\n    inputs:\n/)[1].split(/\n\S/)[0];
  assert.deepEqual([...inputs.matchAll(/^ {6}([a-z_]+):$/gm)].map((match) => match[1]), ["operation", "release", "installation_slug", "request_id"]);
  assert.deepEqual([...inputs.matchAll(/^ {10}- (\S+)$/gm)].map((match) => match[1]), ["create", "resume", "upgrade", "update"]);
  assert.doesNotMatch(workflow, /inputs\.(?!operation\b|release\b|installation_slug\b|request_id\b|outputs\b)/, "no other input, so never a commit, database or address");
  assert.doesNotMatch(workflow, /inputs\.[a-z_]*sha/);
  // Nothing is granted by default; only the job that checks out this repository's plugin selection may read it.
  assert.match(workflow, /^permissions: \{\}$/m);
  const job = launchJob();
  assert.match(job, /^    if: github\.event\.repository\.private == true && github\.ref == 'refs\/heads\/main'$/m);
  assert.match(job, /^    needs: resolve$/m);
  assert.match(job, /^    environment: production$/m);
  assert.match(job, /^    timeout-minutes: 60$/m);
  assert.match(job, /^    permissions:\n      contents: read$/m);
  // The job that holds the secrets is the one in the installation's concurrency group.
  assert.match(job, /^    concurrency:\n      group: lancerlogin-production-installation\n      cancel-in-progress: false$/m);
  // The job that explains a refusal has no environment, so no secret, and runs exactly when the launch job does not.
  const refused = jobOf("refused");
  assert.match(refused, /^    if: github\.event\.repository\.private != true \|\| github\.ref != 'refs\/heads\/main'$/m);
  assert.doesNotMatch(refused, /environment:|secrets\./);
  // One workflow shares the group and environment of the three it replaces.
  for (const name of ["upgrade-web", "refresh-web-update-credential", "provision-template"]) {
    const earlier = readFileSync(join(repositoryRoot, `.github/workflows/${name}.yml`), "utf8");
    assert.match(earlier, /group: lancerlogin-production-installation/, name); assert.match(earlier, /environment: production/, name);
  }
});

test("the release choice is resolved in a job of its own, with no environment, secret, variable or permission", () => {
  const job = jobOf("resolve");
  assert.match(job, /^    if: github\.event\.repository\.private == true && github\.ref == 'refs\/heads\/main'$/m);
  assert.match(job, /^    permissions: \{\}$/m);
  assert.doesNotMatch(job, /^\s+environment:/m, "no environment, so no environment secret or approval");
  assert.doesNotMatch(job, /secrets\./); assert.doesNotMatch(job, /\bvars\b|toJSON/, "no repository variable");
  assert.doesNotMatch(job, /concurrency:/);
  // All that leaves the job is the tag, which the launch job reads as an untrusted value.
  assert.match(job, /^    outputs:\n      tag: \$\{\{ steps\.resolve\.outputs\.tag \|\| steps\.inputs\.outputs\.tag \}\}\n    env:/m);
  assert.match(launchJob(), /TAG: \$\{\{ needs\.resolve\.outputs\.tag \}\}/);
  assert.equal(launcherText().match(/needs\.resolve\.outputs/g).length, 1);
  // The official code runs only here: the launch job runs nothing but the verified release.
  assert.equal(resolveSteps().filter((step) => step.includes("launch.mjs resolve")).length, 1);
  assert.doesNotMatch(launchJob(), /launch\.mjs resolve|lancerlogin-resolver/);
  // It is fetched anonymously, so the job's token is never handed to git.
  assert.doesNotMatch(job, /actions\/checkout@/);
  assert.match(job, /git -C lancerlogin-resolver fetch -q --depth 1 https:\/\/github\.com\/isriah\/LancerLogin HEAD/);
});

test("inputs reach scripts only through the environment, matched as whole strings, and never the runner's environment file", () => {
  const workflow = launcherText();
  const scripts = runBlocks();
  assert.ok(scripts.length >= 8);
  for (const script of scripts) assert.doesNotMatch(script, /\$\{\{/, "no expression is interpolated into a run script");
  // Nothing is written to GITHUB_ENV or GITHUB_PATH at all, so no input can add a variable such as BASH_ENV for later steps.
  assert.doesNotMatch(workflow, /GITHUB_ENV|GITHUB_PATH/);
  // grep accepts a value when any one line matches. [[ =~ ]] with ^ and $ matches the whole value, and a line break is refused first.
  assert.doesNotMatch(workflow, /\bgrep\b/);
  for (const job of ["resolve", "launch"]) {
    const text = jobOf(job);
    assert.match(text, /case "\$2" in \*\$'\\n'\*\|\*\$'\\r'\*\) echo "::error title=launcher_input_invalid::/, job);
    assert.match(text, /if ! \[\[ "\$2" =~ \$3 \]\]; then/, job);
    assert.match(text, /tag_pattern='\^v\(0\|\[1-9\]\[0-9\]\*\)[^']*\$'\n/, job);
    assert.match(text, /check release "\$RELEASE" "\$tag_pattern\|\^\[a-z\]\+\( \[a-z\]\+\)\{0,3\}\\\$" /, job + " checks release as a tag or a plain choice, from start to end");
    for (const input of ["operation", "installation_slug", "request_id"]) assert.match(text, new RegExp(`check ${input} "\\$[A-Z]+" ['"]\\^`), `${job} checks ${input} from its first character`);
  }
  // Only values that matched their whole pattern are written as outputs.
  assert.deepEqual([...workflow.matchAll(/echo "([a-z]+)=([^"]*)" >> "\$GITHUB_OUTPUT"/g)].map((match) => match[0].slice(6, match[0].indexOf('" >>'))), ["tag=$RELEASE", "choice=true", "tag=$TAG", "sha=$sha"]);
});

test("the launcher gives secrets only to preflight and deploy, and only the plugin token to build", () => {
  const [job, ...steps] = stepsOf(launchJob());
  assert.doesNotMatch(job, /\$\{\{\s*secrets\./, "no secret at job level");
  const phase = (name) => { const step = steps.find((entry) => new RegExp(`run: node scripts/launch\\.mjs ${name}$`, "m").test(entry)); assert.ok(step, name); return step; };
  const cloud = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "LANCERLOGIN_MODULE_SELECTION_TOKEN", "LANCERLOGIN_SETUP_CODE", "LANCERLOGIN_WEB_UPDATE_TOKEN"];
  assert.deepEqual(secretsIn(phase("preflight")), cloud);
  assert.deepEqual(secretsIn(phase("deploy")), cloud);
  assert.deepEqual(secretsIn(phase("build")), [pluginTokenVariable]);
  for (const step of steps) if (!/launch\.mjs (preflight|build|deploy)$/m.test(step)) assert.deepEqual(secretsIn(step), [], step.split("\n")[0]);
  // The job's own token (contents: read) reaches only preflight, for its public release reads (ledger N53 b).
  assert.deepEqual(steps.filter((step) => /github\.token/.test(step)), [phase("preflight")]);
  assert.match(phase("preflight"), /GH_TOKEN: \$\{\{ github\.token \}\}/);
  // Every phase is told the tag and commit the verification step printed, and nothing else decides them.
  for (const name of ["preflight", "build", "deploy"]) assert.match(phase(name), /LANCERLOGIN_RELEASE_TAG: \$\{\{ steps\.release\.outputs\.tag \}\}\n\s+LANCERLOGIN_RELEASE_SHA: \$\{\{ steps\.release\.outputs\.sha \}\}/, name);
  // Every secret the launcher names is one launch.mjs knows to keep from children, and the other way round.
  assert.deepEqual([...new Set(secretsIn(launcherText()))], [...launcherSecrets].sort());
  // The three phases run in order, after the release is checked out, and nothing installs dependencies before preflight.
  const order = ["Verify the inputs and the release tag in the official repository", "Check out that release", "node scripts/launch.mjs preflight", "node scripts/launch.mjs build", "node scripts/launch.mjs deploy"].map((text) => steps.findIndex((step) => step.includes(text)));
  assert.deepEqual(order, [...order].sort((x, y) => x - y)); assert.ok(order.every((index) => index >= 0)); assert.equal(order[0], 0, "verification is the launch job's first step");
  assert.doesNotMatch(launcherText(), /npm (ci|install)|npx /, "dependencies are installed by the build phase, without secrets");
  // Node comes from the release's own .node-version, and no checkout keeps a credential.
  assert.match(launchJob(), /node-version-file: lancerlogin-source\/\.node-version/);
  assert.doesNotMatch(launcherText(), /node-version: \d/);
  const checkouts = steps.filter((step) => step.includes("uses: actions/checkout@"));
  assert.equal(checkouts.length, 2);
  for (const step of checkouts) assert.match(step, /persist-credentials: false/);
  // The release checkout takes exactly the commit the verification step printed.
  assert.match(checkouts.find((step) => step.includes("path: lancerlogin-source")), /repository: isriah\/LancerLogin\n\s+ref: \$\{\{ steps\.release\.outputs\.sha \}\}/);
});

const bash = findShell("bash");
test("the launcher takes a tag's commit from the official repository and refuses a fork commit, an unknown tag, a multi-line value and a pattern", { skip: toolSkip(bash) }, async (t) => {
  requireTool(bash);
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-tag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const official = join(root, "official"); await mkdir(official);
  const git = (...args) => { const result = spawnSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.test", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: official, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git("init", "-q");
  await writeFile(join(official, "file"), "release\n"); git("add", "file"); git("commit", "-q", "-m", "release");
  const release = git("rev-parse", "HEAD");
  git("tag", "-a", "v9.9.9", "-m", "annotated"); git("tag", "v9.9.8-beta.2");
  // A commit that no tag names stands in for a fork's commit, which GitHub serves by SHA through the parent repository.
  await writeFile(join(official, "file"), "fork\n"); git("commit", "-q", "-am", "fork");
  const fork = git("rev-parse", "HEAD"); assert.notEqual(fork, release);
  // A later tag on another commit, which a pattern such as v9.9.* would also match.
  git("tag", "v9.9.10");
  const step = launchSteps().find((entry) => entry.includes("name: Verify the inputs and the release tag in the official repository"));
  const block = runBlock(step);
  assert.equal(block.match(/https:\/\/github\.com\/isriah\/LancerLogin/g)?.length, 1, "one fixed official repository");
  await writeFile(join(root, "verify.sh"), `set -eo pipefail\n${block.replace("https://github.com/isriah/LancerLogin", "./official")}\n`);
  const run = async (tag, values = {}) => {
    await writeFile(join(root, "output"), ""); await writeFile(join(root, "env"), "");
    const result = spawnSync(bash.path, ["verify.sh"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000, env: bash.env({ ...process.env, OPERATION: "upgrade", RELEASE: "latest stable", SLUG: "example-club", REQUEST: "", TAG: tag, GITHUB_OUTPUT: "output", GITHUB_ENV: "env", ...values }) });
    return { status: result.status, stdout: result.stdout, output: await readFile(join(root, "output"), "utf8"), env: await readFile(join(root, "env"), "utf8") };
  };
  // An annotated tag is peeled to its commit, never to the tag object.
  for (const tag of ["v9.9.9", "v9.9.8-beta.2"]) {
    const verified = await run(tag);
    assert.equal(verified.status, 0, verified.stdout);
    assert.equal(verified.output, `tag=${tag}\nsha=${release}\n`);
    assert.equal(verified.env, "", "nothing is written to the environment file");
  }
  assert.equal((await run("v9.9.10")).output, `tag=v9.9.10\nsha=${fork}\n`);
  const unknown = await run("v9.9.7");
  assert.equal(unknown.status, 1); assert.match(unknown.stdout, /^::error title=release_tag_unknown::The tag v9\.9\.7 was not found in isriah\/LancerLogin/m); assert.equal(unknown.output, "");
  // A value with one good line in it, a pattern, a commit and a branch are all refused, and write nothing.
  const hostile = ["v9.9.9\nBASH_ENV=/tmp/x", "BASH_ENV=/tmp/x\nv9.9.9", "v9.9.9\n", "v9.9.9\r", "v9.9.9\r\nNODE_OPTIONS=--require=/tmp/x", "v9.9.*", "v9.9.?", "v9.9.[0-9]", "v*", "*", fork, release, fork.slice(0, 12), "main", "HEAD", "refs/heads/main", "v9.9.9^{}", "v9.9.9 --upload-pack=x", "latest stable", ""];
  for (const value of hostile) {
    const refused = await run(value);
    assert.equal(refused.status, 1, JSON.stringify(value)); assert.match(refused.stdout, /^::error title=release_tag_invalid::/m, JSON.stringify(value));
    assert.equal(refused.output, "", JSON.stringify(value)); assert.equal(refused.env, "", JSON.stringify(value));
    assert.doesNotMatch(refused.stdout, /BASH_ENV|NODE_OPTIONS/);
  }
  // The other inputs are held to the same rule before the tag is even looked at.
  const inputs = [{ RELEASE: "latest stable\nBASH_ENV=/tmp/x" }, { RELEASE: "v9.9.9\nv9.9.10" }, { RELEASE: "v9.9.*" }, { RELEASE: fork }, { RELEASE: "Latest Stable" }, { RELEASE: "" },
    { OPERATION: "upgrade\nupdate" }, { OPERATION: "up grade" }, { OPERATION: "" }, { SLUG: "example-club\nX=1" }, { SLUG: "Example" }, { SLUG: "a;b" }, { SLUG: "*" },
    { REQUEST: "11111111-1111-1111-1111-111111111111\nX=1" }, { REQUEST: "1" }, { REQUEST: "$(id)" }];
  for (const values of inputs) {
    const refused = await run("v9.9.9", values);
    assert.equal(refused.status, 1, JSON.stringify(values)); assert.match(refused.stdout, /^::error title=launcher_input_invalid::The (operation|release|installation_slug|request_id) input /m, JSON.stringify(values));
    assert.equal(refused.output, "", JSON.stringify(values)); assert.equal(refused.env, "", JSON.stringify(values));
  }
  for (const values of [{ RELEASE: "latest beta" }, { RELEASE: "v9.9.9", OPERATION: "update", REQUEST: "11111111-1111-1111-1111-111111111111" }]) assert.equal((await run("v9.9.9", values)).status, 0, JSON.stringify(values));
  // The resolve job's own check passes a typed tag straight through and marks anything else as a choice to resolve.
  const first = resolveSteps().find((entry) => entry.includes("name: Check the inputs"));
  await writeFile(join(root, "inputs.sh"), `set -eo pipefail\n${runBlock(first)}\n`);
  const check = async (values) => {
    await writeFile(join(root, "output"), "");
    const result = spawnSync(bash.path, ["inputs.sh"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000, env: bash.env({ ...process.env, OPERATION: "upgrade", RELEASE: "latest stable", SLUG: "example-club", REQUEST: "", GITHUB_OUTPUT: "output", ...values }) });
    return { status: result.status, output: await readFile(join(root, "output"), "utf8") };
  };
  assert.deepEqual(await check({}), { status: 0, output: "choice=true\n" });
  assert.deepEqual(await check({ RELEASE: "v9.9.9" }), { status: 0, output: "tag=v9.9.9\n" });
  for (const values of [{ RELEASE: "v9.9.9\nBASH_ENV=/tmp/x" }, { RELEASE: "latest stable\ntag=v0.0.1" }, { RELEASE: "v9.9.*" }, { SLUG: "x\ny" }]) assert.deepEqual(await check(values), { status: 1, output: "" }, JSON.stringify(values));
});

test("launch.mjs and everything preflight can load use only Node built-ins and this checkout's files", () => {
  // Preflight runs before npm ci. The static and dynamic import closure of the launcher's scripts must not name a package.
  const seen = new Set(); const stack = ["scripts/launch.mjs", "scripts/provision.mjs", "scripts/run-web-upgrade.mjs"].map((path) => join(repositoryRoot, path));
  while (stack.length) {
    const file = normalize(stack.pop()); if (seen.has(file)) continue; seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) { const target = join(dirname(file), specifier); assert.ok(existsSync(target), `${file} imports missing ${specifier}`); stack.push(target); }
      else assert.match(specifier, /^node:/, `${file} imports the package ${specifier}, which does not exist before npm ci`);
    }
  }
  assert.ok(seen.size > 10);
  // The resolver may run on the runner's own Node, so the entry itself imports no TypeScript.
  const entry = readFileSync(join(repositoryRoot, "scripts/launch.mjs"), "utf8");
  assert.deepEqual([...entry.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]).filter((specifier) => !specifier.startsWith("node:")), ["../packages/shared/src/release-policy.mjs", "./workflow-annotations.mjs"]);
});

test("this release holds every file the launcher runs from it, and the launcher says so for a release that does not", async () => {
  const { launcherReleaseRequirements } = await import("../scripts/check-provision-release-compat.mjs");
  const required = launcherReleaseRequirements(launcherText());
  assert.deepEqual(required, [".node-version", "package.json", "scripts/launch.mjs"]);
  for (const path of required) assert.ok(existsSync(join(repositoryRoot, path)), path);
  assert.match(readFileSync(join(repositoryRoot, ".node-version"), "utf8").trim(), /^\d+\.\d+\.\d+$/);
  // A release from before the launcher has no entry script: the launcher stops with a code instead of a Node module error.
  const guard = launchSteps().find((step) => step.includes("release_predates_launcher"));
  assert.match(guard, /\[ ! -f lancerlogin-source\/scripts\/launch\.mjs \]/);
  assert.ok(launchSteps().indexOf(guard) < launchSteps().findIndex((step) => step.includes("launch.mjs preflight")));
  assert.doesNotMatch(guard, /secrets\./);
});

const launcherEnv = (values = {}) => ({ LANCERLOGIN_OPERATION: "upgrade", LANCERLOGIN_RELEASE: "latest stable", LANCERLOGIN_SLUG: "example-club", LANCERLOGIN_REQUEST_ID: "", LANCERLOGIN_REPOSITORY_PRIVATE: "true",
  LANCERLOGIN_RELEASE_TAG: "v2.1.0", LANCERLOGIN_RELEASE_SHA: "b".repeat(40), GITHUB_REPOSITORY: "example/private-install", GITHUB_RUN_ID: "77", PATH: process.env.PATH ?? "", ...values });
const allSecrets = Object.fromEntries(launcherSecrets.map((name) => [name, `synthetic-secret-${name.toLowerCase()}`]));
allSecrets.CLOUDFLARE_API_TOKEN = "cfat_synthetic-secret"; allSecrets.CLOUDFLARE_ACCOUNT_ID = "a".repeat(32);

test("the launcher's inputs and repository variables become the names the scripts read", () => {
  const env = launchEnvironment(launcherEnv({ LANCERLOGIN_VARIABLES: JSON.stringify({ LANCERLOGIN_DATABASE_NAME: "original-data", LANCERLOGIN_WORKER_PLACEMENT_REGION: "aws:us-east-1", LANCERLOGIN_INSTALLATION_SLUG: "example-club", LANCERLOGIN_DATABASE_ID: "22222222-2222-2222-2222-222222222222", LANCERLOGIN_API_URL: "https://example-club-api.account.workers.dev", UNRELATED: 7 }) }));
  assert.deepEqual({ operation: env.INPUT_OPERATION, release: env.RELEASE_SELECTION, slug: env.INSTALLATION_SLUG, tag: env.RELEASE_TAG, sha: env.RELEASE_SHA, private: env.REPOSITORY_PRIVATE, repository: env.UPDATE_REPOSITORY, refresh: env.LANCERLOGIN_UPDATE_REPOSITORY, run: env.EXECUTOR_RUN_ID },
    { operation: "upgrade", release: "latest stable", slug: "example-club", tag: "v2.1.0", sha: "b".repeat(40), private: "true", repository: "example/private-install", refresh: "example/private-install", run: "77" });
  assert.deepEqual([env.DATABASE_NAME, env.LANCERLOGIN_WORKER_PLACEMENT_REGION, env.DECLARED_INSTALLATION_SLUG, env.DATABASE_ID, env.API_URL], ["original-data", "aws:us-east-1", "example-club", "22222222-2222-2222-2222-222222222222", "https://example-club-api.account.workers.dev"]);
  // None of the three earlier variables is required.
  const bare = launchEnvironment(launcherEnv());
  assert.deepEqual([bare.DATABASE_NAME, bare.DECLARED_INSTALLATION_SLUG, bare.DATABASE_ID, bare.API_URL], ["", "", "", ""]);
  for (const invalid of ["[]", "not json", "7"]) assert.throws(() => launchEnvironment(launcherEnv({ LANCERLOGIN_VARIABLES: invalid })), stopped("launcher_variables_invalid"));
  assert.match(launcherText(), /LANCERLOGIN_VARIABLES: \$\{\{ toJSON\(vars\) \}\}/);
  assert.doesNotMatch(launcherText(), /vars\.LANCERLOGIN_/, "no variable is named, so none is required and a release can read a new one");
});

test("a launch request accepts a choice from a person and only an exact tag with a request from the dashboard", () => {
  const request = (values) => launchRequest(launchEnvironment(launcherEnv(values)));
  assert.deepEqual(request({}), { operation: "upgrade", selection: "latest stable", slug: "example-club", requestId: undefined });
  for (const operation of ["create", "resume"]) {
    assert.equal(request({ LANCERLOGIN_OPERATION: operation }).operation, operation);
    assert.throws(() => request({ LANCERLOGIN_OPERATION: operation, LANCERLOGIN_RELEASE: "latest beta" }), stopped("beta_requires_upgrade"));
    // Refused ahead of every other input, as the installation workflow does.
    assert.throws(() => request({ LANCERLOGIN_OPERATION: operation, LANCERLOGIN_RELEASE: "latest beta", LANCERLOGIN_SLUG: "X" }), stopped("beta_requires_upgrade"));
  }
  assert.equal(request({ LANCERLOGIN_RELEASE: "latest beta" }).selection, "latest beta");
  // A person never names a tag, a commit or a branch: only the two choices.
  for (const release of ["", "latest", "v2.1.0-beta.10", "latest nightly", "b".repeat(40), "main"]) assert.throws(() => request({ LANCERLOGIN_RELEASE: release }), stopped("release_selection_invalid"), release);
  assert.throws(() => request({ LANCERLOGIN_OPERATION: "deploy" }), stopped("operation_invalid"));
  assert.throws(() => request({ LANCERLOGIN_SLUG: "Example Club" }), stopped("installation_slug_invalid"));
  assert.throws(() => request({ LANCERLOGIN_REQUEST_ID: "11111111-1111-1111-1111-111111111111" }), stopped("invalid_request"));
  const id = "11111111-1111-1111-1111-111111111111";
  assert.deepEqual(request({ LANCERLOGIN_OPERATION: "update", LANCERLOGIN_RELEASE: "v2.1.0-beta.3", LANCERLOGIN_REQUEST_ID: id }), { operation: "update", selection: "v2.1.0-beta.3", slug: "example-club", requestId: id });
  for (const values of [{ LANCERLOGIN_RELEASE: "latest stable", LANCERLOGIN_REQUEST_ID: id }, { LANCERLOGIN_RELEASE: "v2.1.0" }, { LANCERLOGIN_RELEASE: "b".repeat(40), LANCERLOGIN_REQUEST_ID: id }, { LANCERLOGIN_RELEASE: "v2.1.0", LANCERLOGIN_REQUEST_ID: "1" }]) assert.throws(() => request({ LANCERLOGIN_OPERATION: "update", ...values }), stopped("invalid_request"));
  for (const tag of ["v2.1.0", "v2.1.0-beta.12", "v0.24.0"]) assert.equal(releaseTag(tag), true, tag);
  for (const tag of ["2.1.0", "v2.1", "v2.1.0-rc.1", "v2.1.0+build", "v02.1.0", "latest stable", "b".repeat(40), undefined]) assert.equal(releaseTag(tag), false, String(tag));
});

const assets = (version) => ["install-lancerlogin.sh", ...["arm64", "armv7"].map((arch) => `lancerlogin-kiosk-${version}-linux-${arch}.tar.gz`)].flatMap((name) => [{ name }, { name: `${name}.sha256` }]);
const published = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: tag.includes("-beta."), immutable: true, assets: assets(tag.slice(1)), ...extra });
test("the resolve phase turns a choice into the release the track offers", async () => {
  const github = (routes) => async (url, init) => {
    assert.match(url, /^https:\/\/api\.github\.com\/repos\/isriah\/LancerLogin\//); assert.equal(init.redirect, "error");
    const path = url.replace("https://api.github.com/repos/isriah/LancerLogin", "");
    const value = routes[path];
    return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
  };
  const releases = [published("v2.1.0-beta.9"), published("v2.1.0-beta.10"), published("v2.0.1"), published("v2.1.0-beta.11", { draft: true }), published("v2.1.0-beta.12", { immutable: false }), published("v2.1.0-beta.13", { assets: [] })];
  // The highest complete version wins, never the most recent publication; drafts, mutable betas and incomplete releases do not count.
  assert.equal(await resolveRelease("latest beta", { request: github({ "/releases?per_page=100&page=1": releases }) }), "v2.1.0-beta.10");
  // A stable release newer than every beta is what the Beta track offers.
  assert.equal(await resolveRelease("latest beta", { request: github({ "/releases?per_page=100&page=1": [...releases, published("v2.1.0")] }) }), "v2.1.0");
  await assert.rejects(resolveRelease("latest beta", { request: github({}) }), stopped("release_invalid"));
  await assert.rejects(resolveRelease("latest beta", { request: github({ "/releases?per_page=100&page=1": [] }) }), stopped("release_invalid"));
  // Five full pages cannot prove a newest release.
  const full = Array.from({ length: 100 }, () => published("v2.0.1"));
  await assert.rejects(resolveRelease("latest beta", { request: github(Object.fromEntries([1, 2, 3, 4, 5].map((page) => [`/releases?per_page=100&page=${page}`, full]))) }), stopped("release_invalid"));
  const stable = { "/releases/latest": { tag_name: "v2.0.1" }, "/releases/tags/v2.0.1": published("v2.0.1") };
  assert.equal(await resolveRelease("latest stable", { request: github(stable) }), "v2.0.1");
  for (const routes of [{}, { "/releases/latest": { tag_name: "v2.1.0-beta.1" } }, { "/releases/latest": { tag_name: "main" } }, { ...stable, "/releases/tags/v2.0.1": published("v2.0.1", { draft: true }) }, { ...stable, "/releases/tags/v2.0.1": published("v2.0.1", { prerelease: true }) }, { "/releases/latest": { tag_name: "v2.0.1" } }]) await assert.rejects(resolveRelease("latest stable", { request: github(routes) }), stopped("release_invalid"));
  await assert.rejects(resolveRelease("v2.0.1", { request: github(stable) }), stopped("release_selection_invalid"));
  // The phase writes the tag for the launcher's verification step and nothing else.
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-resolve-"));
  try {
    const output = join(root, "output"); await writeFile(output, "");
    assert.equal(await launch("resolve", launcherEnv({ LANCERLOGIN_RELEASE_TAG: "", LANCERLOGIN_RELEASE_SHA: "", GITHUB_OUTPUT: output }), { request: github(stable) }), "v2.0.1");
    assert.equal(await readFile(output, "utf8"), "tag=v2.0.1\n");
    await assert.rejects(launch("resolve", launcherEnv({ LANCERLOGIN_OPERATION: "update", LANCERLOGIN_RELEASE: "v2.0.1", LANCERLOGIN_REQUEST_ID: "11111111-1111-1111-1111-111111111111" }), { request: github(stable) }), stopped("invalid_request"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("no child of the build phase receives a secret, for an installation and for a dashboard update alike", async () => {
  const leaked = (env) => Object.entries(allSecrets).filter(([name, value]) => env[name] !== undefined || Object.values(env).includes(value)).map(([name]) => name);
  // Every secret, the workflow's own token and the runner's tokens are put in the phase's environment, as an edited launcher could.
  const hostile = { ...allSecrets, GH_TOKEN: "synthetic-gh", GITHUB_TOKEN: "synthetic-github", ACTIONS_RUNTIME_TOKEN: "synthetic-runtime", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-oidc", SESSION_KEY: "synthetic-session", INTEGRATION_KEY: "synthetic-integration", NPM_TOKEN: "synthetic-npm" };
  const extra = ["GH_TOKEN", "GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "SESSION_KEY", "INTEGRATION_KEY", "NPM_TOKEN"];
  for (const operation of ["create", "resume", "upgrade", "update"]) {
    const children = [];
    const env = launchEnvironment(launcherEnv({ ...hostile, LANCERLOGIN_OPERATION: operation, ...(operation === "update" ? { LANCERLOGIN_RELEASE: "v2.1.0", LANCERLOGIN_REQUEST_ID: "11111111-1111-1111-1111-111111111111" } : {}) }));
    const upgrade = { firstPartyModuleIds: async () => ["first"], followedListFile: "followed-modules.resolved.json", composeUpdateModules: async ({ environment, selectionPath, officialModulesPath, followedModulesPath }) => { children.push({ child: "compose", env: environment, selectionPath, officialModulesPath, followedModulesPath }); return ["plugin"]; } };
    const built = await buildPhase(env, launchRequest(env), { upgrade, exists: (path) => path.endsWith("lancerlogin.modules.json"), run: async (program, args, options) => { children.push({ child: [program, ...args].join(" "), env: options.env }); } });
    const names = children.map(({ child }) => child.replace(process.execPath, "node"));
    const selection = resolve("../deployment-control/lancerlogin.modules.json");
    // Wrangler resolves a relative --outdir from the config's folder, so the bundle check is given the absolute folder.
    const apiBuild = `node node_modules/wrangler/bin/wrangler.js deploy --dry-run --outdir ${resolve(".provision/api-build")} --config .provision/wrangler.json`;
    assert.deepEqual(names, operation === "update"
      ? ["npm ci --no-audit", "compose", "npm --workspace @lancerlogin/dashboard run build", apiBuild]
      : ["npm ci --no-audit", `node scripts/compose-modules.mjs --follow-releases --selection ${selection}`, "npm --workspace @lancerlogin/dashboard run build", apiBuild], operation);
    for (const [index, { child, env: childEnv }] of children.entries()) {
      // Composition alone gets the optional read-only plugin token, to fetch private plugins.
      assert.deepEqual(leaked(childEnv), index === 1 ? [pluginTokenVariable] : [], `${operation}: ${child}`);
      for (const name of extra) assert.equal(childEnv[name], undefined, `${operation}: ${child} ${name}`);
      assert.equal(childEnv.PATH, env.PATH, "the child can still find its tools");
    }
    if (operation === "update") { assert.deepEqual(built, { firstPartyModules: ["first"], composedModules: ["plugin"] }); assert.equal(children[1].selectionPath, selection); assert.equal(children[1].officialModulesPath, undefined); assert.equal(children[1].followedModulesPath, undefined); }
    else assert.deepEqual(built, {});
  }
  // The releases preflight verified for this update, official and followed, reach its composition when they were written.
  {
    const children = [];
    const env = launchEnvironment(launcherEnv({ LANCERLOGIN_OPERATION: "update", LANCERLOGIN_RELEASE: "v2.1.0", LANCERLOGIN_REQUEST_ID: "11111111-1111-1111-1111-111111111111" }));
    const upgrade = { firstPartyModuleIds: async () => [], followedListFile: "followed-modules.resolved.json", composeUpdateModules: async (options) => { children.push(options); return []; } };
    await buildPhase(env, launchRequest(env), { upgrade, exists: () => true, run: async () => {} });
    assert.equal(children[0].officialModulesPath, resolve(".provision/official-modules.resolved.json"));
    assert.equal(children[0].followedModulesPath, resolve(".provision/followed-modules.resolved.json"));
  }
  assert.deepEqual(Object.keys(withoutSecrets({ ...hostile, PATH: "x", HOME: "y", WEB_UPDATE_CONFIG: ".provision/wrangler.json" })).sort(), ["HOME", "PATH", "WEB_UPDATE_CONFIG"]);
  // In launch.mjs every child of the build phase is started with one of the two stripped environments.
  const source = readFileSync(join(repositoryRoot, "scripts/launch.mjs"), "utf8");
  const body = source.slice(source.indexOf("export async function buildPhase"), source.indexOf("export async function launch("));
  const environments = [...body.matchAll(/\benv(?:ironment)?: ([^,}]+)/g)].map((match) => match[1].trim());
  assert.deepEqual(environments, ["clean", "withPluginToken", "withPluginToken", "{ ...clean", "clean"]);
  assert.doesNotMatch(body, /process\.env/);
});

/** Node options that make the child report another process.platform, so the entry's platform check runs on any host. */
const asPlatform = (platform) => process.platform === platform ? [] : ["--import", `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`)}`];

test("on Windows the entry stops at once with one line instead of a spawn error", async () => {
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-windows-"));
  try {
    for (const phase of ["resolve", "preflight", "build", "deploy"]) {
      const result = spawnSync(process.execPath, [...asPlatform("win32"), join(repositoryRoot, "scripts/launch.mjs"), phase], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000, env: launcherEnv({ SystemRoot: process.env.SystemRoot ?? "" }) });
      assert.equal(result.status, 1, phase);
      assert.equal(result.stderr, `${windowsRefusal}\n`, phase);
      assert.equal(result.stdout, "", phase);
    }
    assert.match(windowsRefusal, /^[^\n]+ cannot run on Windows\.$/);
    assert.equal(existsSync(join(root, ".provision")), false, "nothing ran");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the build phase's API bundle check is written to .provision/api-build in its checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-api-build-"));
  try {
    await mkdir(join(root, ".provision"), { recursive: true });
    await writeFile(join(root, "worker.js"), "export default { fetch() { return new Response(\"synthetic\"); } };\n");
    await writeFile(join(root, ".provision/wrangler.json"), JSON.stringify({ name: "synthetic-api", main: "../worker.js", compatibility_date: "2025-01-01" }));
    const env = launchEnvironment(launcherEnv());
    const children = [];
    // Only the bundle check runs for real, with this checkout's Wrangler, in the phase's working directory.
    await buildPhase(env, launchRequest(env), { root, exists: () => false, run: async (program, args, options) => {
      children.push({ args, cwd: options.cwd });
      if (options.label !== "api_build") return;
      const result = spawnSync(program, [join(repositoryRoot, args[0]), ...args.slice(1)], { cwd: options.cwd, encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...options.env, CI: "true", WRANGLER_SEND_METRICS: "false" } });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    } });
    const build = children.at(-1);
    assert.equal(build.cwd, root);
    assert.equal(build.args[build.args.indexOf("--outdir") + 1], resolve(root, apiBuildDirectory));
    assert.ok(existsSync(join(root, ".provision/api-build/worker.js")), "the bundle is in .provision/api-build");
    assert.equal(existsSync(join(root, ".provision/.provision")), false, "not in .provision/.provision");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the phases run in order through the launcher, and the synthetic rehearsal passes through them", async () => {
  const cases = await rehearseLauncherPhases();
  assert.deepEqual(cases.map((entry) => entry.synthetic), [true, true]);
  assert.equal(cases[0].verified, true); assert.equal(cases[0].secretsInBuildChildren, 0);
  assert.deepEqual({ claimed: cases[1].claimed, mutations: cases[1].mutations }, { claimed: false, mutations: 0 });
  // The real entry refuses a later phase whose earlier phase did not run, with one error annotation, before any import of dependencies.
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-order-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "2.1.0" }));
    // On a Windows host the entry is run as on the Linux runner, past its Windows refusal.
    const entry = (phase, values = {}) => spawnSync(process.execPath, [...asPlatform("linux"), join(repositoryRoot, "scripts/launch.mjs"), phase], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000, env: launcherEnv({ SystemRoot: process.env.SystemRoot ?? "", ...values }) });
    for (const phase of ["build", "deploy"]) { const result = entry(phase); assert.equal(result.status, 1, phase); assert.match(result.stdout, /^::error title=launch_phase_out_of_order::/m, phase); }
    const identity = entry("preflight", { LANCERLOGIN_RELEASE_TAG: "v2.0.9" });
    assert.equal(identity.status, 1); assert.match(identity.stdout, /^::error title=release_identity_mismatch::Selected tag v2\.0\.9 does not match package version v2\.1\.0/m);
    const unverified = entry("preflight", { LANCERLOGIN_RELEASE_SHA: "main" });
    assert.equal(unverified.status, 1); assert.match(unverified.stdout, /^::error title=release_identity_mismatch::/m);
    assert.match(entry("install").stdout, /^::error title=launch_phase_invalid::/m);
    // A secret is never part of what a phase prints when it stops.
    const stoppedPreflight = entry("preflight", { CLOUDFLARE_API_TOKEN: "user-token-not-account", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), LANCERLOGIN_SETUP_CODE: "synthetic-setup-code-value" });
    assert.equal(stoppedPreflight.status, 1); assert.match(stoppedPreflight.stdout, /^::error title=account_token_required::/m);
    assert.doesNotMatch(stoppedPreflight.stdout + stoppedPreflight.stderr, /user-token-not-account|synthetic-setup-code-value/);
    assert.equal(existsSync(join(root, ".provision/launch-state.json")), false, "a stopped preflight records nothing");
  } finally { await rm(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------------------------
// Item 4: the update controller finds the installation from its slug.

const upgradeEnv = { REPOSITORY_PRIVATE: "true", UPDATE_REPOSITORY: "example/private-install", REQUEST_ID: "11111111-1111-1111-1111-111111111111", RELEASE_TAG: "v1.0.0", RELEASE_SHA: "b".repeat(40), EXECUTOR_RUN_ID: "123", INSTALLATION_SLUG: "example", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "cfat_synthetic" };
const databaseId = "22222222-2222-2222-2222-222222222222";
const accountOrigin = `https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}`;
const result = (value) => Response.json({ success: true, result: value });
/** The read-only Cloudflare answers discovery needs, with any of them replaced. */
function discoveryAccount(overrides = {}) {
  const calls = [];
  const routes = {
    "/workers/scripts/example-api/settings": () => result({ bindings: [{ name: "DB", type: "d1", id: databaseId }, { name: "UPDATE_REPOSITORY", type: "plain_text", text: "example/private-install" }, { name: "ALLOWED_ORIGIN", type: "plain_text", text: "https://example-dashboard.pages.dev" }] }),
    [`/d1/database/${databaseId}`]: () => result({ uuid: databaseId, name: "example-data" }),
    "/workers/subdomain": () => result({ subdomain: "account" }),
    ...overrides,
  };
  const request = async (url, init) => {
    assert.ok(url.startsWith(accountOrigin), url); assert.equal(init.headers.authorization, "Bearer cfat_synthetic"); assert.equal(init.method ?? "GET", "GET", "discovery only reads");
    const path = url.slice(accountOrigin.length); calls.push(path);
    return routes[path] ? routes[path]() : new Response(null, { status: 404 });
  };
  return { request, calls };
}

test("the controller finds the database and Worker address from the slug, without the three variables", async () => {
  const context = validateUpgradeEnvironment(upgradeEnv);
  assert.equal(context.databaseId, undefined); assert.equal(context.apiUrl, undefined);
  const account = discoveryAccount(); const warnings = [];
  const found = await discoverInstallationResources(context, upgradeEnv, { request: account.request, warn: (line) => warnings.push(line) });
  assert.equal(found.databaseId, databaseId); assert.equal(found.apiUrl, "https://example-api.account.workers.dev");
  assert.deepEqual(account.calls, ["/workers/scripts/example-api/settings", `/d1/database/${databaseId}`, "/workers/subdomain"]);
  assert.deepEqual(warnings, []);
  // A database that kept an earlier name is accepted only under LANCERLOGIN_DATABASE_NAME.
  const renamed = discoveryAccount({ [`/d1/database/${databaseId}`]: () => result({ uuid: databaseId, name: "original-data" }) });
  await assert.rejects(discoverInstallationResources(context, upgradeEnv, renamed), { message: "database_identity_mismatch" });
  const named = { ...upgradeEnv, DATABASE_NAME: "original-data" };
  assert.equal((await discoverInstallationResources(validateUpgradeEnvironment(named), named, renamed)).databaseId, databaseId);
  // GitHub repository names are not case sensitive.
  const cased = discoveryAccount({ "/workers/scripts/example-api/settings": () => result({ bindings: [{ name: "DB", type: "d1", id: databaseId }, { name: "UPDATE_REPOSITORY", type: "plain_text", text: "Example/Private-Install" }] }) });
  assert.equal((await discoverInstallationResources(context, upgradeEnv, cased)).databaseId, databaseId);
});

test("discovery refuses another repository's Worker, a missing Worker and a database it cannot identify", async () => {
  const context = validateUpgradeEnvironment(upgradeEnv);
  const settings = (bindings) => ({ "/workers/scripts/example-api/settings": () => result({ bindings }) });
  const db = { name: "DB", type: "d1", id: databaseId }; const repo = { name: "UPDATE_REPOSITORY", type: "plain_text", text: "example/private-install" };
  const cases = [
    ["installation_worker_missing", { "/workers/scripts/example-api/settings": () => Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 }) }, 1],
    // The Worker of another installation: anyone who can dispatch can name any slug, so the Worker must name this repository.
    ["installation_repository_mismatch", settings([db, { ...repo, text: "other/private-install" }]), 1],
    ["installation_repository_mismatch", settings([db]), 1],
    ["installation_repository_mismatch", settings([db, { ...repo, type: "secret_text", text: undefined }]), 1],
    ["installation_repository_mismatch", settings([db, repo, repo]), 1],
    ["worker_database_mismatch", settings([repo]), 1],
    ["worker_database_mismatch", settings([repo, { ...db, type: "kv_namespace" }]), 1],
    ["worker_database_mismatch", settings([repo, { ...db, id: "../other" }]), 1],
    ["database_identity_mismatch", { [`/d1/database/${databaseId}`]: () => result({ uuid: databaseId, name: "renamed-data" }) }, 2],
    ["database_identity_mismatch", { [`/d1/database/${databaseId}`]: () => result({ uuid: "33333333-3333-3333-3333-333333333333", name: "example-data" }) }, 2],
    ["database_identity_mismatch", { [`/d1/database/${databaseId}`]: () => new Response(null, { status: 404 }) }, 2],
    ["workers_subdomain_required", { "/workers/subdomain": () => result({ subdomain: "bad_host/../x" }) }, 3],
    ["cloudflare_request_failed", { "/workers/scripts/example-api/settings": () => new Response(null, { status: 403 }) }, 1],
    ["cloudflare_request_failed", { "/workers/subdomain": () => Response.json({ success: false }) }, 3],
  ];
  for (const [code, overrides, reads] of cases) {
    const account = discoveryAccount(overrides);
    await assert.rejects(discoverInstallationResources(context, upgradeEnv, account), { message: code }, code);
    assert.equal(account.calls.length, reads, `${code} stops at the first failed read`);
    assert.match(upgradeHelp[code], /\S/, `${code} is explained`);
  }
  await assert.rejects(discoverInstallationResources(context, upgradeEnv, { request: async () => { throw new TypeError("fetch failed"); } }), { message: "cloudflare_request_failed" });
});

test("variables that are still set are compared with what was found, and a mismatch only warns", async () => {
  const declared = (values) => { const env = { ...upgradeEnv, ...values }; return [validateUpgradeEnvironment(env), env]; };
  const run = async (values) => { const warnings = []; const [context, env] = declared(values); const found = await discoverInstallationResources(context, env, { request: discoveryAccount().request, warn: (line) => warnings.push(line) }); return { found, warnings }; };
  const matching = await run({ DECLARED_INSTALLATION_SLUG: "example", DATABASE_ID: databaseId, API_URL: "https://example-api.account.workers.dev" });
  assert.deepEqual(matching.warnings, []);
  const stale = await run({ DECLARED_INSTALLATION_SLUG: "old-example", DATABASE_ID: "44444444-4444-4444-4444-444444444444", API_URL: "https://example-api.other.workers.dev" });
  // What the account holds is used, never the stale variable.
  assert.equal(stale.found.databaseId, databaseId); assert.equal(stale.found.apiUrl, "https://example-api.account.workers.dev");
  assert.equal(stale.warnings.length, 3);
  for (const [index, variable] of ["LANCERLOGIN_INSTALLATION_SLUG", "LANCERLOGIN_DATABASE_ID", "LANCERLOGIN_API_URL"].entries()) assert.match(stale.warnings[index], new RegExp(`^::warning title=fixed_resource_variable_mismatch::The production environment variable ${variable} does not match`));
  for (const warning of stale.warnings) assert.doesNotMatch(warning, /44444444|other\.workers\.dev|cfat_/);
  assert.equal((await run({ DATABASE_ID: "not-a-uuid" })).warnings.length, 1);
});

test("a database without the request deploys nothing: the claim is never attempted", async () => {
  const source = await mkdtemp(join(tmpdir(), "lancerlogin-absent-request-"));
  const originalFetch = globalThis.fetch;
  try {
    const git = (...args) => { const outcome = spawnSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: source, encoding: "utf8" }); assert.equal(outcome.status, 0, outcome.stderr); return outcome.stdout.trim(); };
    await writeFile(join(source, "package.json"), JSON.stringify({ version: "1.0.0" }));
    git("init", "-q"); git("add", "package.json"); git("commit", "-q", "-m", "synthetic release");
    const env = { ...upgradeEnv, RELEASE_SHA: git("rev-parse", "HEAD") };
    const statements = []; let stage = "discovery";
    globalThis.fetch = async (url, init = {}) => {
      url = String(url);
      if (url === "https://api.github.com/repos/isriah/LancerLogin/releases/tags/v1.0.0") return Response.json(published("v1.0.0"));
      if (url === "https://api.github.com/repos/isriah/LancerLogin/commits/v1.0.0") return Response.json({ sha: env.RELEASE_SHA });
      assert.ok(url.startsWith(accountOrigin), url);
      const path = url.slice(accountOrigin.length);
      if (path === "/tokens/verify") return result({ status: "active" });
      if (path === "/workers/subdomain") return result({ subdomain: "account" });
      if (path === `/d1/database/${databaseId}`) return result({ uuid: databaseId, name: "example-data" });
      if (path === "/workers/scripts/example-api/settings") return result({ bindings: [{ name: "DB", type: "d1", id: databaseId }, { name: "UPDATE_REPOSITORY", type: "plain_text", text: "example/private-install" }, { name: "ALLOWED_ORIGIN", type: "plain_text", text: "https://example-dashboard.pages.dev" }] });
      if (path === "/pages/projects/example-dashboard") return result({ name: "example-dashboard", production_branch: "main", subdomain: "example-dashboard.pages.dev", domains: [] });
      if (path === `/d1/database/${databaseId}/query`) {
        const { sql } = JSON.parse(init.body); statements.push(sql);
        if (/^PRAGMA table_info/.test(sql)) return result([{ success: true, results: ["update_channel", "mode", "module_selection_sha", "official_pins_json"].map((name) => ({ name })) }]);
        // The discovered database is a real installation's, but it holds no such request.
        if (/FROM web_update_requests/.test(sql)) return result([{ success: true, results: [] }]);
        if (/FROM installation_update_settings/.test(sql)) return result([{ success: true, results: [{ update_channel: "stable" }] }]);
        return result([{ success: true, results: [], meta: { changes: 0 } }]);
      }
      throw new Error(`unexpected request during ${stage}: ${url}`);
    };
    const context = await discoverInstallationResources(validateUpgradeEnvironment(env), env);
    stage = "preflight";
    const io = await createLiveUpgradeIO(context, { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, source, join(source, "control"), { listSecretNames: async () => ["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH"] });
    await assert.rejects(io.inspect(), { message: "update_channel_consent_required" });
    await assert.rejects(executeWebUpgrade(context, io), { message: "preflight_failed" });
    assert.ok(statements.length > 0);
    for (const sql of statements) assert.doesNotMatch(sql, /^\s*(UPDATE|INSERT|DELETE)\b/i, "nothing is claimed or written");
    // The discovered Worker's own configuration is what the preflight phase prepared for the build.
    const config = JSON.parse(await readFile(join(source, ".provision/wrangler.json"), "utf8"));
    assert.equal(config.d1_databases[0].database_id, databaseId); assert.equal(config.name, "example-api"); assert.equal(config.vars.INSTALLATION_SLUG, "example");
  } finally { globalThis.fetch = originalFetch; await rm(source, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------------------------
// Create, resume and upgrade (scripts/provision.mjs), against a synthetic Cloudflare account.

const slug = "example-club"; const setupCode = "synthetic-setup-code";
const provisionEnv = (operation, values = {}) => launchEnvironment(launcherEnv({ ...allSecrets, LANCERLOGIN_SETUP_CODE: setupCode, LANCERLOGIN_WEB_UPDATE_TOKEN: "", LANCERLOGIN_MODULE_SELECTION_TOKEN: "", LANCERLOGIN_PLUGIN_TOKEN: "", LANCERLOGIN_OPERATION: operation, ...values }));
const healthOf = (version, extra = {}) => ({ service: "lancerlogin-api", ok: true, mode: "ready", releaseVersion: version, ...extra });
/**
 * A Cloudflare account and GitHub repository as provisioning reads and changes them. state names what exists; run()
 * stands in for the child processes and changes state the way the real commands would.
 */
function syntheticAccount(initial = {}) {
  const state = { database: false, pages: false, pagesAddress: `${slug}-dashboard.pages.dev`, worker: false, secrets: [], installed: undefined, track: "beta", trackTable: true, admin: false, adminTable: true, health: "from-installed", subdomain: "account", tokens: {}, workflows: { "upgrade-web.yml": "active" }, patch: 200, ...initial };
  const requests = []; const children = []; const log = [];
  const settings = () => ({ bindings: [{ name: "DB", type: "d1", id: databaseId }, ...(state.installed ? [{ name: "RELEASE_VERSION", type: "plain_text", text: state.installed }] : []), ...(state.bindings ?? [])] });
  const request = async (url, init = {}) => {
    url = String(url); const method = init.method ?? "GET"; requests.push({ url, method, init });
    if (url.startsWith("https://api.github.com/repos/example/private-install")) {
      const token = init.headers.authorization.replace("Bearer ", ""); const behaviour = state.tokens[token] ?? {};
      if (behaviour.status) return new Response(null, { status: behaviour.status });
      const path = url.replace("https://api.github.com/repos/example/private-install", "");
      const headers = behaviour.expires ? { "github-authentication-token-expiration": behaviour.expires } : {};
      if (path === "") return Response.json({ private: true }, { headers });
      const workflow = /^\/actions\/workflows\/(.+)$/.exec(path)?.[1];
      if (workflow) return state.workflows[workflow] ? Response.json({ state: state.workflows[workflow], path: `.github/workflows/${workflow}` }, { headers }) : new Response(null, { status: 404 });
      return Response.json([], { headers });
    }
    if (url === `https://${slug}-api.account.workers.dev/health` || url === `https://${slug}-dashboard.pages.dev/api/health`) {
      if (state.health === "down") return new Response("down", { status: 503 });
      const answer = state.health === "from-installed" ? (state.installed ? healthOf(state.installed) : undefined) : state.health;
      return answer ? Response.json(answer) : new Response(null, { status: 404 });
    }
    assert.ok(url.startsWith(accountOrigin), `unexpected request ${url}`);
    assert.equal(init.headers.authorization, "Bearer cfat_synthetic-secret");
    const path = url.slice(accountOrigin.length);
    if (path === "/tokens/verify") return result({ status: "active" });
    if (path === "/workers/scripts" || path === "/d1/database?per_page=1" || path === "/pages/projects") return result([]);
    if (path === "/workers/subdomain") return result({ subdomain: state.subdomain });
    if (path.startsWith("/d1/database?name=")) return result(state.database ? [{ uuid: databaseId, name: decodeURIComponent(/name=([^&]+)/.exec(path)[1]) }, { uuid: "55555555-5555-5555-5555-555555555555", name: "another-example-club-data" }] : []);
    if (path === `/pages/projects/${slug}-dashboard`) {
      if (method === "PATCH") return state.patch === 200 ? result({}) : new Response("no", { status: state.patch });
      return state.pages ? result({ name: `${slug}-dashboard`, subdomain: state.pagesAddress }) : new Response(null, { status: 404 });
    }
    if (path === `/workers/scripts/${slug}-api/settings`) return state.worker ? result(settings()) : new Response(null, { status: 404 });
    if (path === `/workers/scripts/${slug}-api/secrets`) return result(state.secrets.map((name) => ({ name, type: "secret_text" })));
    if (path === `/d1/database/${databaseId}/query`) {
      const { sql, params = [] } = JSON.parse(init.body); assert.match(sql, /^SELECT /, "provisioning only reads D1 itself");
      const rows = /name = 'installation_update_settings'/.test(sql) ? [{ tables: state.trackTable ? 1 : 0 }] : /FROM installation_update_settings/.test(sql) ? [{ update_channel: state.track }]
        : /name = 'installations'/.test(sql) ? [{ tables: state.adminTable ? 1 : 0 }] : /FROM installations/.test(sql) ? [{ installations: state.admin ? 1 : 0 }]
        // The module-drop check (extracted-modules.ts): the table list, then one count per module the build would drop.
        : sql === "SELECT name FROM sqlite_master WHERE type = 'table'" ? ["carpool_plans", "hours_entries", "platform_modules"].map((name) => ({ name }))
        : / AS used$/.test(sql) ? [{ used: state.moduleUse?.[params[0]] ?? 0 }] : undefined;
      assert.ok(rows, sql);
      return result([{ success: true, results: rows }]);
    }
    throw new Error(`unexpected Cloudflare request ${method} ${path}`);
  };
  const run = async (program, args, options = {}) => {
    const name = args[0].replace(/^node_modules\/wrangler\/bin\/wrangler\.js$/, "wrangler"); const rest = args.slice(1);
    children.push({ command: [name, ...rest].join(" "), env: options.env, input: options.input });
    if (name !== "wrangler") return "";
    if (rest[0] === "pages" && rest[1] === "project") state.pages = true;
    if (rest[0] === "d1" && rest[1] === "create") state.database = true;
    if (rest[0] === "deploy") { state.worker = true; state.installed = "2.1.0"; }
    if (rest[0] === "secret" && rest[1] === "bulk") state.secrets = [...new Set([...state.secrets, ...Object.keys(JSON.parse(options.input))])];
    return "";
  };
  let clock = 0;
  const io = { request, run, log: (line) => log.push(line), sleep: async (ms) => { clock += ms; }, now: () => clock };
  return { state, io, requests, children, log };
}
const existingInstallation = (values = {}) => ({ database: true, pages: true, worker: true, secrets: ["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH", "FINGERPRINT_VAULT_KEY"], installed: "2.0.1", admin: true, ...values });
/** provision.mjs reads package.json and writes .provision/ and the Pages output in the working directory. */
async function inCheckout(run) {
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-provision-")); const previous = process.cwd();
  const saved = { repository: process.env.LANCERLOGIN_UPDATE_REPOSITORY, placement: process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION, summary: process.env.GITHUB_STEP_SUMMARY };
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "2.1.0" }));
    process.chdir(root); process.env.LANCERLOGIN_UPDATE_REPOSITORY = "example/private-install"; delete process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION;
    return await run(root);
  } finally {
    process.chdir(previous);
    for (const [name, key] of [["LANCERLOGIN_UPDATE_REPOSITORY", "repository"], ["LANCERLOGIN_WORKER_PLACEMENT_REGION", "placement"]]) { if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key]; }
    await rm(root, { recursive: true, force: true });
  }
}
const preflight = (operation, account, values) => { const env = provisionEnv(operation, values); return provisionPreflight(env, launchRequest(env), account.io); };
const deploy = (operation, account, values) => { const env = provisionEnv(operation, values); return provisionDeploy(env, launchRequest(env), account.io); };

test("the release helpers moved out of the installation workflow answer exactly as its embedded policy does", async (t) => {
  const template = readFileSync(join(repositoryRoot, ".github/workflows/provision-template.yml"), "utf8").replace(/\r\n/g, "\n");
  const embedded = template.match(/cat > "\$RUNNER_TEMP\/release-policy\.cjs" <<'EOF'\n([\s\S]*?)\n {10}EOF\n/)[1].split("\n").map((line) => line.slice(10)).join("\n");
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-embedded-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "release-policy.cjs"), embedded);
  const policy = createRequire(import.meta.url)(join(root, "release-policy.cjs"));
  const healths = [healthOf("2.1.0"), healthOf("2.1.0-beta.3"), healthOf("v2.1.0"), healthOf("2.1.0", { mode: "unconfigured" }), healthOf("2.1.0", { ok: false }), healthOf("2.1.0", { service: "other" }), healthOf("2.1.0<script>"), healthOf(7), healthOf("2.0.1"), { releaseVersion: "2.1.0" }, {}, [], null, "text", healthOf("2.1.0", { mode: "MAINTENANCE!" })];
  for (const health of healths) {
    assert.equal(installedRelease(health), policy.installed(health), JSON.stringify(health));
    for (const tag of ["v2.1.0", "v2.1.0-beta.3"]) assert.equal(deployedState(health, tag), policy.deployed(health, tag), `${tag} ${JSON.stringify(health)}`);
  }
  const variable = (text, type = "plain_text") => ({ success: true, result: { bindings: [{ name: "RELEASE_VERSION", type, text }] } });
  for (const settings of [variable("2.1.0"), variable("2.1.0-beta.4"), variable("v2.1.0"), variable("2.1.0", "secret_text"), { success: false, result: variable("2.1.0").result }, { success: true, result: { bindings: [...variable("2.1.0").result.bindings, ...variable("2.0.0").result.bindings] } }, { success: true, result: {} }, undefined]) {
    assert.equal(configuredRelease(settings), policy.configured(settings), JSON.stringify(settings));
  }
  assert.equal(deployedState(healthOf("2.1.0"), "v2.1.0"), "ready"); assert.equal(installedRelease(healthOf("2.1.0-beta.3")), "2.1.0-beta.3");
});

test("create on an empty account passes preflight without changing anything, then deploys in the installation workflow's order", async () => {
  await inCheckout(async (root) => {
    const account = syntheticAccount();
    const checked = await preflight("create", account);
    assert.deepEqual({ d1: checked.plan.d1, pages: checked.plan.pages, worker: checked.plan.worker, secrets: checked.plan.workerSecrets, admin: checked.plan.admin, rotate: checked.plan.rotateSetupCode }, { d1: "missing", pages: "missing", worker: "missing", secrets: "missing", admin: "missing", rotate: false });
    assert.deepEqual(checked.credential, { state: "missing" });
    assert.equal(account.children.length, 0, "preflight starts no process: Wrangler does not exist before npm ci");
    assert.equal(account.requests.every((entry) => entry.method === "GET"), true, "preflight only reads");
    assert.match(account.log.join("\n"), /::warning title=dispatch_credential_not_configured::/);
    // The Worker configuration the build phase needs, for a database that does not exist yet.
    const config = JSON.parse(await readFile(join(root, ".provision/wrangler.json"), "utf8"));
    assert.equal(config.name, `${slug}-api`); assert.equal(config.d1_databases, undefined); assert.equal(config.vars.INSTALLATION_SLUG, slug); assert.equal(config.vars.UPDATE_REPOSITORY, "example/private-install");
    await mkdir(join(root, "apps/dashboard/dist"), { recursive: true });
    const summary = join(root, "summary.md"); await writeFile(summary, "");
    const deployed = await deploy("create", account, { GITHUB_STEP_SUMMARY: summary });
    assert.deepEqual(deployed, { apiUrl: `https://${slug}-api.account.workers.dev`, dashboardUrl: `https://${slug}-dashboard.pages.dev`, databaseId });
    assert.deepEqual(account.children.map((child) => child.command), [
      `wrangler pages project create ${slug}-dashboard --production-branch main`,
      `wrangler d1 create ${slug}-data --binding DB --update-config --config .provision/wrangler.json`,
      `wrangler d1 migrations apply ${slug}-data --remote --config .provision/wrangler.json`,
      "wrangler deploy --config .provision/wrangler.json",
      "wrangler secret bulk --config .provision/wrangler.json",
      "scripts/ensure-fingerprint-vault-key.mjs",
      `wrangler pages deploy apps/dashboard/dist --project-name=${slug}-dashboard --branch=main`,
    ]);
    // The generated secrets go to Wrangler's stdin, hashed setup code included, and nowhere else.
    const bulk = JSON.parse(account.children[4].input);
    assert.deepEqual(Object.keys(bulk), ["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH"]);
    for (const key of ["SESSION_KEY", "INTEGRATION_KEY"]) assert.match(bulk[key], /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(bulk.SESSION_KEY, bulk.INTEGRATION_KEY);
    assert.equal(bulk.BOOTSTRAP_CODE_HASH, (await import("node:crypto")).createHash("sha256").update(setupCode).digest("base64url"));
    const printed = account.log.join("\n") + await readFile(summary, "utf8");
    for (const value of [setupCode, ...Object.values(bulk), "cfat_synthetic-secret", "a".repeat(32)]) assert.equal(printed.includes(value), false, "no secret is logged or written to the summary");
    // Children get the Cloudflare credentials and never the setup code or a GitHub token.
    for (const child of account.children) {
      assert.equal(child.env.CLOUDFLARE_API_TOKEN, "cfat_synthetic-secret"); assert.equal(child.env.CLOUDFLARE_ACCOUNT_ID, "a".repeat(32));
      for (const name of ["LANCERLOGIN_SETUP_CODE", "LANCERLOGIN_WEB_UPDATE_TOKEN", "LANCERLOGIN_MODULE_SELECTION_TOKEN", "LANCERLOGIN_PLUGIN_TOKEN", "DATABASE_ID", "API_URL"]) assert.equal(child.env[name], undefined, `${child.command} ${name}`);
      assert.equal(child.env.WEB_UPDATE_CONFIG, ".provision/wrangler.json"); assert.equal(child.env.CI, "true");
    }
    // The database created by this run is the one deployed and migrated.
    const final = JSON.parse(await readFile(join(root, ".provision/wrangler.json"), "utf8"));
    assert.deepEqual(final.d1_databases.map((binding) => [binding.binding, binding.database_name, binding.database_id]), [["DB", `${slug}-data`, databaseId]]);
    assert.ok(existsSync(join(root, "apps/dashboard/dist/_worker.js")), "the Pages proxy is written before the Pages deployment");
    const patch = account.requests.find((entry) => entry.method === "PATCH");
    assert.deepEqual(JSON.parse(patch.init.body).deployment_configs.production.services.API, { service: `${slug}-api`, environment: "production" });
    const text = await readFile(summary, "utf8");
    assert.match(text, /^## LancerLogin create complete\n\n- Release: v2\.1\.0 \(a stable release\)\n/);
    assert.match(text, /enter the private LANCERLOGIN_SETUP_CODE to create the first Admin/);
    assert.match(text, /### Health check passed/);
    // The three variables are no longer something an installation needs.
    assert.match(text, /Updates through this workflow need no environment variables/);
    assert.match(text, /### Dashboard updates are not set up yet/);
  });
});

test("resume finishes an interrupted setup and upgrade never rotates a secret", async () => {
  await inCheckout(async (root) => {
    await mkdir(join(root, "apps/dashboard/dist"), { recursive: true });
    // Interrupted after the Pages project: the database and Worker are created, the existing project is kept.
    const partial = syntheticAccount({ pages: true });
    await preflight("resume", partial); await deploy("resume", partial);
    assert.deepEqual(partial.children.map((child) => child.command.split(" ").slice(0, 3).join(" ")), ["wrangler d1 create", "wrangler d1 migrations", "wrangler deploy --config", "wrangler secret bulk", "scripts/ensure-fingerprint-vault-key.mjs", "wrangler pages deploy"]);
    // A Worker that exists without its secrets gets them; one with them, and no first Admin yet, gets only the setup code again.
    const noAdmin = syntheticAccount(existingInstallation({ admin: false, installed: "2.1.0" }));
    const plan = (await preflight("resume", noAdmin)).plan;
    assert.deepEqual({ secrets: plan.workerSecrets, admin: plan.admin, rotate: plan.rotateSetupCode }, { secrets: "exists", admin: "missing", rotate: true });
    await deploy("resume", noAdmin);
    const bulks = noAdmin.children.filter((child) => child.command.startsWith("wrangler secret bulk"));
    assert.equal(bulks.length, 1); assert.deepEqual(Object.keys(JSON.parse(bulks[0].input)), ["BOOTSTRAP_CODE_HASH"]);
    assert.match(noAdmin.log.join("\n"), /The first-Admin setup code now matches LANCERLOGIN_SETUP_CODE\./);
    // Upgrade: the module check reads D1 first, then migrations, Worker, vault key and Pages. No secret is generated or changed,
    // also without LANCERLOGIN_SETUP_CODE.
    const account = syntheticAccount(existingInstallation());
    const checked = await preflight("upgrade", account, { LANCERLOGIN_SETUP_CODE: "" });
    assert.deepEqual({ rotate: checked.plan.rotateSetupCode, admin: checked.plan.admin }, { rotate: false, admin: "exists" });
    assert.match(account.log.join("\n"), /Installed release v2\.0\.1, read from https:\/\/example-club-api\.account\.workers\.dev\/health\.\nThis run installs v2\.1\.0\./);
    const summary = join(root, "summary.md"); await writeFile(summary, "");
    await deploy("upgrade", account, { LANCERLOGIN_SETUP_CODE: "", GITHUB_STEP_SUMMARY: summary });
    assert.deepEqual(account.children.map((child) => child.command), ["scripts/check-provision-modules.mjs", `wrangler d1 migrations apply ${slug}-data --remote --config .provision/wrangler.json`, "wrangler deploy --config .provision/wrangler.json", "scripts/ensure-fingerprint-vault-key.mjs", `wrangler pages deploy apps/dashboard/dist --project-name=${slug}-dashboard --branch=main`]);
    assert.equal(account.children.some((child) => child.input !== undefined), false);
    assert.match(await readFile(summary, "utf8"), /The existing installation data and secrets were retained\./);
    // A refused Pages binding warns and still deploys the dashboard.
    const refused = syntheticAccount(existingInstallation({ patch: 403 }));
    await writeFile(summary, "");
    await deploy("upgrade", refused, { GITHUB_STEP_SUMMARY: summary });
    assert.match(refused.log.join("\n"), /::warning title=Pages API binding not added::pages_api_binding_failed_403: /);
    assert.ok(refused.children.at(-1).command.startsWith("wrangler pages deploy"));
    assert.match(await readFile(summary, "utf8"), /### Pages API binding not added\n\nCloudflare did not add the Pages API binding to `example-club-dashboard` \(HTTP 403\)/);
  });
});

test("preflight stops on a collision, an incomplete installation, a refused beta and a downgrade, before any change", async () => {
  await inCheckout(async () => {
    const refusal = async (operation, initial, code, values) => {
      const account = syntheticAccount(initial);
      await assert.rejects(preflight(operation, account, values), stopped(code), `${operation} ${code}`);
      assert.equal(account.children.length, 0); assert.equal(account.requests.every((entry) => entry.method === "GET" || entry.url.endsWith("/query")), true);
      // The deploy phase repeats the checks and stops the same way, so nothing the build phase wrote can skip one.
      const again = syntheticAccount(initial);
      await assert.rejects(deploy(operation, again, values), stopped(code), `${operation} ${code} in deploy`);
      assert.equal(again.children.length, 0, `${code}: deploy changes nothing`);
    };
    await refusal("create", { pages: true }, "installation_resources_exist");
    await refusal("create", existingInstallation(), "installation_resources_exist");
    await refusal("upgrade", { pages: true }, "installation_incomplete");
    await refusal("upgrade", existingInstallation({ secrets: ["SESSION_KEY"] }), "installation_incomplete");
    await refusal("resume", {}, "installation_not_found");
    // A Worker without its database is never given a new, empty one.
    await refusal("resume", { pages: true, worker: true }, "installation_database_missing");
    await refusal("upgrade", existingInstallation({ installed: "2.1.1" }), "release_downgrade_refused");
    await refusal("upgrade", existingInstallation({ installed: "2.2.0-beta.1" }), "release_downgrade_refused");
    await refusal("upgrade", existingInstallation({ track: "stable" }), "beta_track_required", { LANCERLOGIN_RELEASE: "latest beta" });
    await refusal("upgrade", existingInstallation({ trackTable: false }), "beta_track_required", { LANCERLOGIN_RELEASE: "latest beta" });
    await refusal("upgrade", existingInstallation({ health: "down", installed: undefined }), "installed_release_unreadable", { LANCERLOGIN_RELEASE: "latest beta" });
    await refusal("resume", existingInstallation({ admin: false }), "setup_code_required", { LANCERLOGIN_SETUP_CODE: "" });
    await refusal("resume", { pages: true }, "setup_code_required", { LANCERLOGIN_SETUP_CODE: "" });
    await refusal("create", {}, "setup_code_required", { LANCERLOGIN_SETUP_CODE: "short" });
    await refusal("upgrade", existingInstallation(), "setup_code_too_short", { LANCERLOGIN_SETUP_CODE: "short" });
    await refusal("upgrade", existingInstallation(), "account_token_required", { CLOUDFLARE_API_TOKEN: "user-token" });
    await refusal("upgrade", existingInstallation(), "cloudflare_account_id_invalid", { CLOUDFLARE_ACCOUNT_ID: "zone" });
    await refusal("upgrade", existingInstallation(), "private_repository_required", { LANCERLOGIN_REPOSITORY_PRIVATE: "false" });
    await refusal("upgrade", existingInstallation({ subdomain: "" }), "workers_subdomain_required");
    await refusal("upgrade", existingInstallation(), "fixed_database_name_invalid", { LANCERLOGIN_VARIABLES: JSON.stringify({ LANCERLOGIN_DATABASE_NAME: "../other" }) });
    // The same release is deployed again with a notice; the Beta track allows the upgrade.
    const same = syntheticAccount(existingInstallation({ installed: "2.1.0" }));
    await preflight("upgrade", same, { LANCERLOGIN_RELEASE: "latest beta" });
    assert.match(same.log.join("\n"), /Update track: Beta\.[\s\S]*::notice title=release_already_installed::This installation already runs LancerLogin v2\.1\.0, the release that latest beta selects\./);
    // A Worker that does not answer still has its RELEASE_VERSION setting; latest stable also repairs one that has neither.
    const silent = syntheticAccount(existingInstallation({ health: "down", installed: "2.1.1" }));
    await assert.rejects(preflight("upgrade", silent), stopped("release_downgrade_refused"));
    assert.match(silent.log.join("\n"), /Installed release v2\.1\.1, read from the Worker's RELEASE_VERSION setting, because https:\/\/example-club-api\.account\.workers\.dev\/health did not answer with a release\./);
    const unreadable = syntheticAccount(existingInstallation({ health: "down", installed: undefined }));
    await preflight("upgrade", unreadable);
    assert.match(unreadable.log.join("\n"), /::warning title=installed_release_unreadable::The release the Worker example-club-api runs could not be read/);
    // Another account owns the pages.dev address: stopped before the database or Worker exists.
    const taken = syntheticAccount({ pagesAddress: `${slug}-dashboard-abc.pages.dev` });
    await assert.rejects(deploy("create", taken), stopped("pages_address_taken"));
    assert.deepEqual(taken.children.map((child) => child.command), [`wrangler pages project create ${slug}-dashboard --production-branch main`]);
  });
});

test("an unusable optional token never blocks resume or upgrade, and stops create before anything exists", async () => {
  const check = async (operation, tokens, values = {}, workflows) => {
    const account = syntheticAccount({ tokens, ...(workflows ? { workflows } : {}) });
    const env = provisionEnv(operation, { LANCERLOGIN_WEB_UPDATE_TOKEN: "dispatch-token", ...values });
    try { return { credential: await checkUpdateCredential(env, launchRequest(env), account.io), log: account.log.join("\n") }; }
    catch (error) { return { error, log: account.log.join("\n") }; }
  };
  const ready = await check("upgrade", { "dispatch-token": { expires: "2099-11-05 00:00:00 UTC" } });
  assert.deepEqual(ready.credential, { state: "configured", selection: "missing" });
  assert.match(ready.log, /The GitHub token expires 2099-11-05T00:00:00\.000Z\./);
  // The launcher by itself is an update workflow the token can start.
  assert.deepEqual((await check("upgrade", {}, {}, { "lancerlogin.yml": "active" })).credential, { state: "configured", selection: "missing" });
  const cases = [
    [{ "dispatch-token": { status: 401 } }, "dispatch_credential_rejected", /GitHub rejected LANCERLOGIN_WEB_UPDATE_TOKEN/],
    [{ "dispatch-token": { status: 503 } }, "dispatch_credential_check_unavailable", /GitHub did not answer the check of LANCERLOGIN_WEB_UPDATE_TOKEN \(HTTP 503\)/],
    [{ "dispatch-token": { expires: "next week" } }, "token_expiration_unreadable", /unexpected format/],
    [{ "dispatch-token": { status: 404 } }, "dispatch_credential_access_denied", /cannot read this repository/],
    [{ "dispatch-token": { expires: "2020-01-01 00:00:00 UTC" } }, "dispatch_credential_rejected", /expired or been revoked/],
  ];
  for (const [tokens, code, text] of cases) {
    for (const operation of ["resume", "upgrade"]) {
      const skipped = await check(operation, tokens);
      assert.deepEqual(skipped.credential, { state: "skipped", reason: code }, `${operation} ${code}`);
      assert.match(skipped.log, new RegExp(`^::warning title=${code}::`, "m")); assert.match(skipped.log, text);
      assert.match(skipped.log, new RegExp(`The token is optional, so this ${operation} continues as if it were not set\\.`));
    }
    const create = await check("create", tokens);
    assert.ok(stopped(code)(create.error), `create ${code}`);
    assert.match(create.error.detail, /Create stopped before any change\. The token is optional: /);
  }
  // Neither update workflow active: a disabled one is named as such; a missing one reads as no access, as it always has.
  assert.deepEqual((await check("upgrade", {}, {}, { "upgrade-web.yml": "disabled_manually" })).credential, { state: "skipped", reason: "reviewed_workflow_required" });
  assert.deepEqual((await check("upgrade", {}, {}, {})).credential, { state: "skipped", reason: "dispatch_credential_access_denied" });
  // An unusable plugin token is skipped by itself: the dashboard update token is still installed.
  for (const [tokens, code, values] of [[{ "selection-token": { status: 401 } }, "selection_credential_rejected", {}], [{ "selection-token": { status: 500 } }, "selection_credential_check_unavailable", {}], [{}, "selection_credential_must_be_distinct", { LANCERLOGIN_MODULE_SELECTION_TOKEN: "dispatch-token" }], [{ "selection-token": { status: 404 } }, "selection_credential_access_denied", {}]]) {
    const skipped = await check("upgrade", tokens, { LANCERLOGIN_MODULE_SELECTION_TOKEN: "selection-token", ...values });
    assert.deepEqual(skipped.credential, { state: "configured", selection: "skipped" }, code);
    assert.match(skipped.log, new RegExp(`^::warning title=${code}::`, "m"));
    assert.ok(stopped(code)((await check("create", tokens, { LANCERLOGIN_MODULE_SELECTION_TOKEN: "selection-token", ...values })).error), code);
  }
  assert.deepEqual((await check("upgrade", {}, { LANCERLOGIN_MODULE_SELECTION_TOKEN: "selection-token" })).credential, { state: "configured", selection: "configured" });
  const none = await check("upgrade", {}, { LANCERLOGIN_WEB_UPDATE_TOKEN: "", LANCERLOGIN_MODULE_SELECTION_TOKEN: "selection-token" });
  assert.deepEqual(none.credential, { state: "missing" }); assert.match(none.log, /selection_credential_skipped[\s\S]*dispatch_credential_not_configured/);
  // No token value is ever part of a warning or an error.
  for (const outcome of [ready, none, await check("upgrade", { "dispatch-token": { status: 401 } })]) assert.doesNotMatch(outcome.log, /dispatch-token|selection-token/);
  // A working token is installed by the release's refresh script, and a skipped plugin token is left out of it.
  await inCheckout(async (root) => {
    await mkdir(join(root, "apps/dashboard/dist"), { recursive: true });
    const account = syntheticAccount(existingInstallation({ tokens: { "selection-token": { status: 401 } } }));
    await deploy("upgrade", account, { LANCERLOGIN_WEB_UPDATE_TOKEN: "dispatch-token", LANCERLOGIN_MODULE_SELECTION_TOKEN: "selection-token" });
    const refresh = account.children.find((child) => child.command === "scripts/refresh-web-update-credential.mjs");
    assert.equal(refresh.env.LANCERLOGIN_WEB_UPDATE_TOKEN, "dispatch-token"); assert.equal(refresh.env.LANCERLOGIN_MODULE_SELECTION_TOKEN, "");
    for (const child of account.children.filter((entry) => entry !== refresh)) assert.equal(child.env.LANCERLOGIN_WEB_UPDATE_TOKEN, undefined, child.command);
    const skippedDispatch = syntheticAccount(existingInstallation({ tokens: { "dispatch-token": { status: 401 } } }));
    await deploy("upgrade", skippedDispatch, { LANCERLOGIN_WEB_UPDATE_TOKEN: "dispatch-token" });
    assert.equal(skippedDispatch.children.some((child) => child.command.includes("refresh-web-update-credential")), false);
  });
  const summary = provisionSummary({ operation: "upgrade", tag: "v2.1.0", slug, repository: "example/private-install", apiUrl: "https://example-club-api.account.workers.dev", dashboardUrl: "https://example-club-dashboard.pages.dev", databaseId, admin: "exists", credential: { state: "skipped", reason: "dispatch_credential_rejected" } }).join("\n");
  assert.match(summary, /### GitHub token not installed\n\n`LANCERLOGIN_WEB_UPDATE_TOKEN` is set but could not be used \(`dispatch_credential_rejected`\)/);
});

test("the health check after a deployment waits for the release just deployed and names what answered instead", async () => {
  const target = { slug, tag: "v2.1.0", operation: "upgrade", apiOrigin: `https://${slug}-api.account.workers.dev`, dashboardUrl: `https://${slug}-dashboard.pages.dev` };
  // The previous release keeps answering for a while: the check polls until both addresses report the new one.
  const propagating = syntheticAccount({ health: healthOf("2.0.1") });
  const sleep = propagating.io.sleep; let polls = 0;
  propagating.io.sleep = async (ms) => { if (++polls === 3) propagating.state.health = healthOf("2.1.0"); await sleep(ms); };
  await verifyDeployment(target, propagating.io);
  assert.equal(polls, 3);
  assert.match(propagating.log.join("\n"), /both answer as LancerLogin v2\.1\.0 in the ready mode/);
  for (const [health, code, text] of [[healthOf("2.0.1"), "installation_health_release_mismatch", /still reports LancerLogin release 2\.0\.1 instead of 2\.1\.0 after 120 seconds/], [healthOf("2.1.0", { mode: "unconfigured" }), "installation_health_not_ready", /in the mode unconfigured instead of ready/], ["down", "installation_health_no_answer", /did not answer with LancerLogin's health status within 120 seconds \(last answer: HTTP 503\)/]]) {
    const account = syntheticAccount({ health });
    await assert.rejects(verifyDeployment(target, account.io), (error) => stopped(code)(error) && text.test(error.detail) && /run this workflow again with the operation upgrade and the same slug/.test(error.detail), code);
  }
  await assert.rejects(verifyDeployment({ ...target, operation: "create" }, syntheticAccount({ health: "down" }).io), (error) => /with the operation resume and the same slug/.test(error.detail));
});

test("an upgrade or resume never takes a plugin below the commit the installation runs, nor composes it again unchecked", async () => {
  const source = "https://github.com/example/lancerlogin-carpool.git"; const outreach = "https://github.com/example/lancerlogin-outreach.git";
  const start = "a".repeat(40); const installedCommit = "b".repeat(40); const newest = "c".repeat(40);
  const pkg = (moduleId, version) => ({ encoding: "base64", content: Buffer.from(JSON.stringify({ version, lancerlogin: { moduleId, contract: 1, core: ">=2.0.0-beta.1 <3.0.0" } })).toString("base64") });
  const versions = { [start]: "1.0.0", [installedCommit]: "1.1.0", [newest]: "1.2.0" };
  const run = (operation, { github = "up", health = {}, bindings = [] } = {}) => inCheckout(async (root) => {
    await mkdir(join(root, "scripts")); await writeFile(join(root, "scripts/official-modules.json"), JSON.stringify({ format: 1, status: "active", modules: [{ id: "hour-tracking", source: outreach, commit: start }] }));
    const selectionPath = join(root, "lancerlogin.modules.json");
    await writeFile(selectionPath, JSON.stringify({ format: 1, modules: [{ id: "carpool", source, follow: "stable", commit: start }, { id: "held", source: "https://github.com/example/held.git", commit: start }] }));
    const account = syntheticAccount(operation === "create" ? {} : existingInstallation({ health: { ...healthOf("2.0.1"), ...health }, bindings }));
    const asked = [];
    const request = async (url, init = {}) => {
      url = String(url);
      const match = /^https:\/\/api\.github\.com\/repos\/example\/lancerlogin-(carpool|outreach)(\/.*)$/.exec(url);
      if (!match) { assert.ok(!url.startsWith("https://api.github.com/repos/example/held"), "a held module is never looked up"); return account.io.request(url, init); }
      asked.push({ url, authorization: init.headers.authorization });
      if (github === "down") return new Response(null, { status: 503 });
      if (github === "gone") return new Response(null, { status: 404 });
      const moduleId = match[1] === "carpool" ? "carpool" : "hour-tracking"; const { pathname, searchParams } = new URL(url); const path = pathname.replace(/^\/repos\/example\/lancerlogin-(carpool|outreach)/, "");
      if (path === "/releases") return Response.json(github === "older" ? [{ tag_name: "v1.0.0", draft: false, prerelease: false, immutable: true }] : [{ tag_name: "v1.2.0", draft: false, prerelease: false, immutable: true }, { tag_name: "v1.1.0", draft: false, prerelease: false, immutable: true }]);
      if (path === "/commits/v1.2.0") return Response.json({ sha: newest });
      if (path === "/commits/v1.1.0") return Response.json({ sha: installedCommit });
      if (path === "/commits/v1.0.0") return Response.json({ sha: start });
      if (path === "/releases/tags/v1.1.0") return Response.json({ tag_name: "v1.1.0", draft: false, prerelease: false, immutable: true });
      if (path === "/contents/package.json") return Response.json(pkg(moduleId, versions[searchParams.get("ref")]));
      if (path.startsWith("/compare/")) return Response.json({ status: "ahead" });
      return new Response(null, { status: 404 });
    };
    const io = { ...account.io, request, releases: { root, selectionPath, directory: ".provision", token: "ghs_synthetic0123456789abcdef" } };
    const env = provisionEnv(operation, operation === "upgrade" ? { LANCERLOGIN_SETUP_CODE: "" } : {});
    await provisionPreflight(env, launchRequest(env), io);
    const read = async (name) => JSON.parse(await readFile(join(root, ".provision", name), "utf8"));
    return { official: (await read("official-modules.resolved.json")).modules[0].commit, followed: await read("followed-modules.resolved.json"), asked, log: account.log.join("\n") };
  });
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const running = { pluginCommits: { "hour-tracking": { commit: installedCommit, sourceHash: hash(outreach), floor: start }, carpool: { commit: installedCommit, sourceHash: hash(source), floor: start } } };
  for (const operation of ["upgrade", "resume"]) {
    // GitHub answers: the newest release, for the official plugin and the followed entry; the held entry is untouched.
    const moved = await run(operation, { health: running });
    assert.equal(moved.official, newest); assert.deepEqual(moved.followed, [{ id: "carpool", source, commit: newest }]);
    // The workflow's own token goes with these public reads, to api.github.com only.
    assert.ok(moved.asked.length > 0 && moved.asked.every(({ authorization }) => authorization === "Bearer ghs_synthetic0123456789abcdef"));
    // N53 (e): GitHub down, or the repositories gone: the installed release cannot be checked again and the floor is
    // older, so the run stops before any change instead of composing either.
    for (const github of ["down", "gone"]) await assert.rejects(run(operation, { github, health: running }), stopped("plugin_installed_unreadable"), `${operation} ${github}`);
    // Only an older release is published now (the newer ones were withdrawn): still the installed commit, once its own
    // release passes the checks a recorded release gets.
    const older = await run(operation, { github: "older", health: running });
    assert.equal(older.official, installedCommit); assert.deepEqual(older.followed, [{ id: "carpool", source, commit: installedCommit }]);
    assert.ok(older.asked.some(({ url }) => url.endsWith("/releases/tags/v1.1.0")));
    // N53 (f): a Worker deployed by this release lists only official plugins on /health; the followed plugin's commit is
    // read from the Worker's settings, with the account's Cloudflare credential.
    const { pluginCommitVariables } = await import("../scripts/official-module-releases.mjs");
    const recorded = Object.entries(pluginCommitVariables({ "hour-tracking": { source: outreach, commit: installedCommit, official: true, floor: start }, carpool: { source, commit: installedCommit, selected: true, floor: start } })).map(([name, text]) => ({ name, type: "plain_text", text }));
    const officialOnly = { pluginCommits: { "hour-tracking": running.pluginCommits["hour-tracking"] }, pluginCommitsRecorded: true };
    const fromSettings = await run(operation, { github: "older", health: officialOnly, bindings: recorded });
    assert.equal(fromSettings.official, installedCommit); assert.deepEqual(fromSettings.followed, [{ id: "carpool", source, commit: installedCommit }]);
    // Recorded with verified commits, they are kept when GitHub is down: an outage does not block a normal run.
    const verifiedRecorded = Object.entries(pluginCommitVariables({ "hour-tracking": { source: outreach, commit: installedCommit, official: true, floor: start }, carpool: { source, commit: installedCommit, selected: true, floor: start } }, { verified: true })).map(([name, text]) => ({ name, type: "plain_text", text }));
    const outage = await run(operation, { github: "down", health: officialOnly, bindings: verifiedRecorded });
    assert.equal(outage.official, installedCommit); assert.deepEqual(outage.followed, [{ id: "carpool", source, commit: installedCommit }]);
    // The Worker says they are recorded but the settings do not have them: stop, rather than lose the followed plugin.
    await assert.rejects(run(operation, { github: "older", health: officialOnly }), stopped("plugin_commits_unreadable"));
    // N53 review 1: a Worker of this release with no variables (provision-template.yml), or with variables left from
    // another build, says pluginCommitsRecorded: false and lists every plugin on /health, which is what is read.
    const leftOver = [{ name: "PLUGIN_COMMITS_1", type: "plain_text", text: JSON.stringify({ carpool: { commit: start, sourceHash: hash(source), floor: start } }) }];
    for (const bindings of [[], leftOver]) {
      const listed = await run(operation, { github: "older", health: { ...running, pluginCommitsRecorded: false }, bindings });
      assert.equal(listed.official, installedCommit); assert.deepEqual(listed.followed, [{ id: "carpool", source, commit: installedCommit }]);
    }
    // The module ran from another repository (a fork) before the selection named this one: nothing of it is kept, with
    // GitHub answering or not.
    const fromFork = { pluginCommits: { "hour-tracking": { commit: start, sourceHash: hash(outreach), floor: start }, carpool: { commit: installedCommit, sourceHash: hash("https://github.com/other/fork.git"), floor: start } } };
    assert.deepEqual((await run(operation, { github: "down", health: fromFork })).followed, []);
    assert.deepEqual((await run(operation, { health: fromFork })).followed, [{ id: "carpool", source, commit: newest }]);
    // A Worker from before the field reports no commits: the behaviour before it, the shipped and starting commits.
    const unknown = await run(operation, { github: "down" });
    assert.equal(unknown.official, start); assert.deepEqual(unknown.followed, []);
  }
  // create has no installation: nothing is installed, so a failed read composes the shipped and starting commits.
  const created = await run("create", { github: "down" });
  assert.equal(created.official, start); assert.deepEqual(created.followed, []);
  assert.equal((await run("create")).official, newest);
});

test("the build phase composes the plugin releases preflight resolved, and resolves them itself only when preflight could not", async () => {
  const commands = async (exists) => {
    const children = [];
    const env = launchEnvironment(launcherEnv({ LANCERLOGIN_OPERATION: "upgrade" }));
    await buildPhase(env, launchRequest(env), { exists, run: async (program, args) => { children.push(args.join(" ")); } });
    return children.find((child) => child.startsWith("scripts/compose-modules.mjs"));
  };
  const official = resolve(".provision/official-modules.resolved.json"); const followed = resolve(".provision/followed-modules.resolved.json");
  assert.equal(await commands(() => true), `scripts/compose-modules.mjs --official-list ${official} --followed-list ${followed} --selection ${resolve("../deployment-control/lancerlogin.modules.json")}`);
  assert.equal(await commands((path) => path.endsWith("lancerlogin.modules.json")), `scripts/compose-modules.mjs --follow-releases --selection ${resolve("../deployment-control/lancerlogin.modules.json")}`);
  assert.equal(await commands((path) => path === official), "scripts/compose-modules.mjs --follow-releases", "one list without the other is not used");
});

// ---------------------------------------------------------------------------------------------------------------------
// The module-drop check runs in preflight, before npm ci and the builds, and again at the start of deploy.

const shippedOfficial = { format: 1, status: "active", modules: [{ id: "hour-tracking", source: "https://github.com/example/lancerlogin-outreach.git", commit: "a".repeat(40) }] };
const carpoolEntry = { id: "carpool", source: "https://github.com/example/lancerlogin-carpool.git", commit: "c".repeat(40) };

test("an upgrade that would drop a module in use is refused in preflight before any build, and deploy still refuses it", async () => {
  await inCheckout(async (root) => {
    await mkdir(join(root, "scripts")); await writeFile(join(root, "scripts/official-modules.json"), JSON.stringify(shippedOfficial));
    await mkdir(join(root, "apps/dashboard/dist"), { recursive: true });
    // No selection file: the build composes the official modules alone, so Carpool, which the installation uses, would be dropped.
    const selectionPath = join(root, "control/lancerlogin.modules.json");
    const account = syntheticAccount(existingInstallation({ moduleUse: { carpool: 2 } }));
    // The plugins' GitHub releases cannot be read here, so the shipped commits are composed.
    const request = async (url, init) => String(url).startsWith("https://api.github.com/") ? new Response(null, { status: 404 }) : account.io.request(url, init);
    const io = { ...account.io, request, releases: { root, selectionPath, directory: ".provision" } };
    // scripts/check-provision-modules.mjs in-process, as its main() runs it in deploy: the modules composition recorded, against the installation's D1.
    const checked = [];
    io.run = async (program, args, options = {}) => {
      if (args[0] === "scripts/check-provision-modules.mjs") {
        const refusal = await moduleCheck.moduleDropRefusal({ composed: await moduleCheck.composedModuleIds(), query: moduleCheck.d1Query({ accountId: options.env.CLOUDFLARE_ACCOUNT_ID, apiToken: options.env.CLOUDFLARE_API_TOKEN, databaseId, request }) });
        checked.push(refusal);
        if (refusal) throw new Error("script_failed");
      }
      return account.io.run(program, args, options);
    };
    const builds = [];
    const deps = { root, exists: () => false, run: async (program, args) => { builds.push(args.join(" ")); return ""; },
      provision: { provisionPreflight: (env, launched) => provisionPreflight(env, launched, io), provisionDeploy: (env, launched) => provisionDeploy(env, launched, io) } };
    const env = launcherEnv({ ...allSecrets, LANCERLOGIN_SETUP_CODE: "", LANCERLOGIN_WEB_UPDATE_TOKEN: "", LANCERLOGIN_MODULE_SELECTION_TOKEN: "", LANCERLOGIN_PLUGIN_TOKEN: "" });

    let refused;
    await assert.rejects(launch("preflight", env, deps), (error) => { refused = error; return stopped("module_migration_required")(error); });
    assert.match(refused.detail, /^Upgrade refused before any change: Carpool \(carpool\) is in use and now a separate plugin that this build does not include\. Add the module's plugin entry .* to lancerlogin\.modules\.json/);
    // Nothing was installed, composed or built, and the build phase cannot start without a finished preflight.
    await assert.rejects(launch("build", env, deps), stopped("launch_phase_out_of_order"));
    assert.deepEqual(builds, [], "no build command ran");
    assert.equal(account.children.length, 0);
    assert.equal(account.requests.every((entry) => entry.method === "GET" || entry.url.endsWith("/query")), true, "preflight only reads");
    assert.equal(existsSync(join(root, ".provision/launch-state.json")), false);

    // Carpool is disabled and its data deleted: preflight passes and the build runs.
    account.state.moduleUse = {};
    await launch("preflight", env, deps);
    await launch("build", env, deps);
    assert.equal(builds[0], "ci --no-audit", "the build phase ran");
    // Composition recorded the official modules alone. Carpool is used again before deploy: deploy refuses, with the same code and text.
    await writeFile(join(root, ".provision/module-migrations.json"), JSON.stringify({ format: 1, modules: [{ id: "hour-tracking" }] }));
    account.state.moduleUse = { carpool: 1 };
    await assert.rejects(launch("deploy", env, deps), { message: "script_failed" });
    assert.deepEqual(checked, [{ code: refused.code, message: refused.detail }]);
    assert.equal(account.children.length, 0, "nothing was migrated or deployed");
    // Unused again: deploy runs the check first, then the changes.
    account.state.moduleUse = {};
    await launch("deploy", env, deps);
    assert.deepEqual(checked.at(-1), undefined);
    assert.equal(account.children[0].command, "scripts/check-provision-modules.mjs");
    assert.ok(account.children.some((child) => child.command === "wrangler deploy --config .provision/wrangler.json"));
  });
});

test("a dashboard update that would drop a module in use fails its request in preflight before any build, and again at deploy", async () => {
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-planned-modules-"));
  try {
    await mkdir(join(root, "scripts")); await writeFile(join(root, "scripts/official-modules.json"), JSON.stringify(shippedOfficial));
    const selectionPath = join(root, "lancerlogin.modules.json");
    let carpoolRows = 2;
    const query = async (sql, params = []) => {
      if (sql === "SELECT name FROM sqlite_master WHERE type = 'table'") return ["carpool_plans", "platform_modules"].map((name) => ({ name }));
      if (/ AS used$/.test(sql)) return [{ used: params[0] === "carpool" ? carpoolRows : 0 }];
      assert.fail(`unexpected query ${sql}`);
    };
    const records = []; const record = async (code) => { records.push(code); };
    // Without a selection, only the official modules would be composed: the unclaimed request fails with the code the dashboard explains.
    await assert.rejects(updater.plannedModuleGuard({ selectionPath, source: root, query, record }), { message: "module_migration_required" });
    assert.deepEqual(records, ["module_migration_required:carpool"]);
    // A selection that keeps Carpool's plugin refuses nothing.
    await writeFile(selectionPath, JSON.stringify({ format: 1, modules: [carpoolEntry] }));
    await updater.plannedModuleGuard({ selectionPath, source: root, query, record });
    assert.equal(records.length, 1);
    // An unreadable selection is composition's to refuse; the check then runs at deploy.
    await writeFile(selectionPath, "{"); const lines = [];
    await updater.plannedModuleGuard({ selectionPath, source: root, query, record, log: (line) => lines.push(line) });
    assert.equal(records.length, 1); assert.match(lines.join("\n"), /runs at the start of deploy/);
    // Deploy: composition left Carpool out, so the request fails with the same code.
    carpoolRows = 1;
    await assert.rejects(updater.preflightModules({ pinnedSelectionSha: null, selectionPath, compose: async () => ["hour-tracking"], query, refuse: record }), { message: "module_migration_required" });
    assert.deepEqual(records, ["module_migration_required:carpool", "module_migration_required:carpool"]);
    // The launcher's preflight phase (inspect) runs the guard; deploy (preflight with the prebuilt modules) runs preflightModules.
    const source = readFileSync(join(repositoryRoot, "scripts/run-web-upgrade.mjs"), "utf8");
    assert.match(source.slice(source.indexOf("    async inspect() {"), source.indexOf("    async preflight() {")), /await plannedModuleGuard\(\{ selectionPath: selection, source,/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
