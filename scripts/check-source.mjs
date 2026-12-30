import process from "node:process";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";

const root = join(import.meta.dirname, "..");
process.chdir(root);
// One exact list controls Docker's input, the network source offer and release checks.
const [deny, ...rules] = readFileSync(".dockerignore", "utf8").trim().split(/\r?\n/u);
assert.equal(deny, "**");
const files = rules.map((rule) => {
  assert.match(rule, /^![a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/u);
  const file = rule.slice(1);
  assert(
    !/(^|\/)(?:\.{1,2}|\.git|secrets|\.artifacts|node_modules|dist|data|\.dxc(?:-self-hosted)?|billing|account|\.env(?!\.example$)[^/]*)(\/|$)|\.(?:pem|p12|pfx|key|log|sqlite|db|tgz|gz|zip)$/iu.test(
      file,
    ),
    file,
  );
  for (const dir of file.split("/").slice(0, -1)) {
    assert(
      !dir.startsWith(".") || file === ".github/workflows/ci.yml",
      "review hidden directory: " + file,
    );
  }
  let item = root;
  for (const part of file.split("/")) {
    item = join(item, part);
    assert(!lstatSync(item).isSymbolicLink(), "unsafe link: " + file);
  }
  assert(lstatSync(item).isFile(), file);
  if (!file.endsWith(".png")) {
    const source = readFileSync(item, "utf8");
    assert(
      !/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{30,}|npm_[a-zA-Z0-9]{36}|\/(?:Users|home)\/[\w.-]+\/(?:Code|Documents)\//u.test(
        source,
      ),
      "review sensitive data in " + file,
    );
    if (file.includes("/src/"))
      assert(
        !/content\.deployxai\.com|api\.mch\.weixin\.qq\.com|\/cgi-bin\/component\/|\/api\/v1\/billing\b|DXC_WECHAT_COMPONENT_/u.test(
          source,
        ),
        "unexpected hosted dependency: " + file,
      );
  }
  return file;
});
assert.equal(new Set(files).size, files.length);
for (const required of [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  ".dockerignore",
  "deploy/self-host/Dockerfile",
  "pnpm-lock.yaml",
  "scripts/check-source.mjs",
])
  assert(files.includes(required), required);
if (existsSync(".git")) {
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  assert.deepEqual([...files].sort(), tracked.sort(), "review changes to the public file list");
}
if (process.argv.includes("--archive")) {
  execFileSync("tar", ["-czf", "source.tar.gz", "--", ...files]);
}
console.log("Checked " + files.length + " source files");
