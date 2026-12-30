import process from "node:process";
import console from "node:console";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveGlobalInstallInvocation } from "./npm-executable.mjs";
const root = path.resolve(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(path.join(root, "apps/cli/package.json"), "utf8"));
const archive = path.resolve(
  process.argv[2] ?? path.join(root, ".artifacts", "deployxai-dxc-self-hosted-" + version + ".tgz"),
);
const work = mkdtempSync(path.join(tmpdir(), "dxc-personal-"));
const prefix = path.join(work, "prefix");
const skills = path.join(work, "skills");
const win = process.platform === "win32";
const bin = win ? prefix : path.join(prefix, "bin");
const env = {
  ...process.env,
  HOME: work,
  USERPROFILE: work,
  DXC_SELF_HOST_STATE_DIR: path.join(work, "device"),
  PATH: bin + path.delimiter + process.env.PATH,
};
function run(executable, args, shell = false) {
  const result = spawnSync(executable, args, {
    cwd: work,
    env,
    encoding: "utf8",
    shell,
    timeout: 180000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    [executable, ...args.slice(0, 2)].join(" ") + " failed, exit " + result.status,
  );
  return result;
}
function cli(...args) {
  const { stdout, stderr } = run(
    win ? "dxc-self-hosted.cmd" : "dxc-self-hosted",
    [...args, "--json"],
    win,
  );
  const result = JSON.parse(stdout);
  assert(result.ok);
  assert.deepEqual(
    stderr.split(/\r?\n/u).filter((line) => line.startsWith("DXC_RESULT ")),
    ["DXC_RESULT " + stdout.trim()],
  );
  return result.data;
}
try {
  mkdirSync(prefix);
  const npm = resolveGlobalInstallInvocation(process.platform, archive);
  run(
    npm.executable,
    [...npm.arguments, "--prefix", prefix, "--ignore-scripts", "--no-fund", "--no-audit"],
    npm.shell,
  );
  const packageDir = path.join(
    prefix,
    win ? "" : "lib",
    "node_modules",
    "@deployxai",
    "dxc-self-hosted",
  );
  const installed = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  assert.equal(installed.name, "@deployxai/dxc-self-hosted");
  assert.equal(installed.version, version);
  assert.equal(installed.license, "AGPL-3.0-only");
  assert.deepEqual(
    readFileSync(path.join(packageDir, "LICENSE")),
    readFileSync(path.join(root, "LICENSE")),
  );
  assert.equal(cli("version").cliVersion, version);
  const result = cli("skills", "install", "--directory", skills);
  assert.equal(result.installed.length, 14);
  assert.equal(result.skillSetVersion, version);
  for (const name of result.installed) {
    const text = readFileSync(path.join(skills, name, "SKILL.md"), "utf8");
    assert(text.includes("dxc-self-hosted version --json") && text.includes(version));
    assert(
      !/\{\{DXC_|\x60dxc (?:workflow|auth|setup|version|update|profile|project|memory|knowledge)/u.test(
        text,
      ),
    );
  }
  assert.equal(cli("doctor", "--directory", skills).status, "ok");
  const { project, workItem: item } = cli("workflow", "start", "--title", "示例文章");
  assert.equal(item.stage, "research");
  assert.equal(
    cli("workflow", "next", "--project", project.projectId).workItem.workItemId,
    item.workItemId,
  );
  console.log(
    "Verified dxc-self-hosted " + version + ", 14 Skills, doctor, workflow and DXC_RESULT",
  );
} finally {
  rmSync(work, { force: true, recursive: true });
}
