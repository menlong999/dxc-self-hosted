import { spawnSync } from "node:child_process";

import { resolveNpmInvocation } from "./npm-executable.mjs";
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(repositoryRoot);
await import("./check-source.mjs");
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--output-directory" || !args[1])) {
  throw new Error("Usage: build-cli-package.mjs [--output-directory <directory>]");
}
const artifactsRoot = args.length ? path.resolve(args[1]) : path.join(repositoryRoot, ".artifacts");
const packageRoot = path.join(artifactsRoot, "cli-package");
const packageJson = JSON.parse(await readFile(path.join(repositoryRoot, "apps/cli/package.json")));
const artifactPath = path.join(
  artifactsRoot,
  `deployxai-dxc-self-hosted-${packageJson.version}.tgz`,
);
try {
  await access(artifactPath);
  throw new Error(`Refusing to overwrite existing release candidate: ${artifactPath}`);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const publishedReadme = await readFile(path.join(repositoryRoot, "README.md"), "utf8");

await rm(packageRoot, { force: true, recursive: true });
await mkdir(path.join(packageRoot, "dist"), { recursive: true });
await cp(path.join(repositoryRoot, "LICENSE"), path.join(packageRoot, "LICENSE"));
const { metafile } = await build({
  metafile: true,
  banner: {
    js: 'import { createRequire as __dxcCreateRequire } from "node:module"; const require = __dxcCreateRequire(import.meta.url);',
  },
  bundle: true,
  entryPoints: [path.join(repositoryRoot, "apps/cli/src/self-host.ts")],
  external: ["@huggingface/tokenizers", "onnxruntime-web", "sharp", "zod"],
  format: "esm",
  chunkNames: "chunks/[name]-[hash]",
  entryNames: "index",
  logLevel: "info",
  outdir: path.join(packageRoot, "dist"),
  platform: "node",
  splitting: true,
  target: "node22",
});

// Only ship reviewed files, even when a maintainer has local files in a Skill directory.
const allowed = new Set(
  (await readFile(path.join(repositoryRoot, ".dockerignore"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .slice(1)
    .map((rule) => rule.slice(1)),
);
const notices = await readFile(path.join(repositoryRoot, "THIRD_PARTY_NOTICES.md"), "utf8");
const included = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const offset = input.lastIndexOf("node_modules/");
  if (offset < 0) {
    const file = path.relative(repositoryRoot, path.resolve(input)).split(path.sep).join("/");
    if (!allowed.has(file)) throw new Error("Review bundled source: " + file);
    continue;
  }
  const names = input.slice(offset + "node_modules/".length).split("/");
  const dir =
    input.slice(0, offset) +
    "node_modules/" +
    names.slice(0, names[0].startsWith("@") ? 2 : 1).join("/");
  if (included.has(dir)) continue;
  included.add(dir);
  const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  if (!notices.includes("### " + pkg.name + "@" + pkg.version + "\n"))
    throw new Error("Review third-party notice for " + pkg.name + "@" + pkg.version);
}
const officialSkillNames = [
  "dxc-content-workflow",
  "dxc-research",
  "dxc-content-brief",
  "dxc-article-outline",
  "dxc-article-write",
  "dxc-title-write",
  "dxc-visual-plan",
  "dxc-content-review",
  "dxc-wechat-publisher",
  "dxc-project-overview",
  "dxc-knowledge",
  "dxc-memory",
  "dxc-profile",
  "dxc-quote-curator",
];
await mkdir(path.join(packageRoot, "skills"), { recursive: true });
const invocationTemplate = await readFile(
  path.join(repositoryRoot, "skills", ".dxc-cli-invocation.template.md"),
  "utf8",
);
const renderedInvocation = invocationTemplate.replaceAll("{{VERSION}}", packageJson.version).trim();
await Promise.all(
  officialSkillNames.map(async (skillName) => {
    const packagedSkill = path.join(packageRoot, "skills", skillName);
    const prefix = "skills/" + skillName + "/";
    for (const file of allowed) {
      if (!file.startsWith(prefix)) continue;
      const target = path.join(packageRoot, file);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(repositoryRoot, file), target);
    }
    const skillFile = path.join(packagedSkill, "SKILL.md");
    const skill = await readFile(skillFile, "utf8");
    const rendered = skill.replaceAll("{{DXC_CLI_INVOCATION}}", renderedInvocation);
    if (rendered.includes("{{DXC_CLI_INVOCATION}}") || rendered.includes("{{VERSION}}")) {
      throw new Error(`unresolved Skill invocation placeholder: ${skillName}`);
    }
    await writeFile(skillFile, rendered, { mode: 0o600 });
  }),
);
await writeFile(path.join(packageRoot, "README.md"), publishedReadme, { mode: 0o600 });
await cp(
  path.join(repositoryRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(packageRoot, "THIRD_PARTY_NOTICES.md"),
);
await writeFile(
  path.join(packageRoot, "package.json"),
  `${JSON.stringify(
    {
      name: "@deployxai/dxc-self-hosted",
      version: packageJson.version,
      description: "DeployX 内容工作台 CLI 与官方 Skills",
      type: "module",
      bin: {
        "dxc-self-hosted": "dist/index.js",
      },
      engines: {
        node: ">=22.16.0 <23 || >=24.0.0",
      },
      dependencies: {
        "@huggingface/tokenizers": packageJson.dependencies["@huggingface/tokenizers"],
        "onnxruntime-web": packageJson.dependencies["onnxruntime-web"],
        sharp: packageJson.dependencies.sharp,
        zod: packageJson.dependencies.zod,
      },
      license: "AGPL-3.0-only",
      files: ["dist", "skills", "LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"],
      publishConfig: {
        access: "public",
      },
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);

const npmInvocation = resolveNpmInvocation(process.platform);
const packed = spawnSync(
  npmInvocation.executable,
  [
    "pack",
    "--cache",
    path.join(artifactsRoot, "npm-cache"),
    "--pack-destination",
    artifactsRoot,
    "--ignore-scripts",
  ],
  {
    cwd: packageRoot,
    encoding: "utf8",
    shell: npmInvocation.shell,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
if (packed.status !== 0) {
  if (packed.error !== undefined) {
    throw packed.error;
  }
  process.stderr.write(packed.stderr ?? "npm pack failed without stderr\n");
  process.exit(packed.status ?? 1);
}
process.stdout.write(path.join(artifactsRoot, (packed.stdout ?? "").trim()) + "\n");
