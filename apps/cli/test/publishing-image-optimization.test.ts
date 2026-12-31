import { createHash, randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { describe, expect, it } from "vitest";

import { preparePublishingDraft } from "../src/publishing-assets.js";
import { optimizePublishingImages } from "../src/publishing-image-optimization.js";

const coverFixture = fileURLToPath(
  new URL("../../../assets/logo/DeployX-Content-DxC-icon-v5-1024.png", import.meta.url),
);

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function oversizedTransparentPng(size = 900): Promise<Buffer> {
  const raw = Buffer.alloc(size * size * 4);
  for (let index = 0; index < raw.length; index += 4) {
    raw[index] = 35;
    raw[index + 1] = 90;
    raw[index + 2] = 180;
    raw[index + 3] = 128;
  }
  return sharp(raw, { raw: { channels: 4, height: size, width: size } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

async function oversizedJpeg(width = 2800): Promise<Buffer> {
  const height = Math.round(width / 2.35);
  return sharp(randomBytes(width * height * 3), {
    raw: { channels: 3, height, width },
  })
    .jpeg({ chromaSubsampling: "4:4:4", quality: 100 })
    .toBuffer();
}

async function writeCoverFixture(target: string): Promise<void> {
  await sharp(coverFixture).resize({ fit: "cover", height: 383, width: 900 }).png().toFile(target);
}

function visualPlanSource(
  input: {
    readonly coverAsset?: string;
    readonly coverSha256?: string;
    readonly inlineAssets?: ReadonlyArray<{
      readonly path: string;
      readonly purpose?: string;
      readonly sha256?: string;
    }>;
  } = {},
): string {
  const inlineAssets = (input.inlineAssets ?? []).map((asset, index) => ({
    path: asset.path,
    placement: `第 ${index + 1} 节后`,
    placementAnchor: `after-heading:第 ${index + 1} 节`,
    purpose: asset.purpose ?? `第 ${index + 1} 张正文图`,
    source: "agent-generated",
    sha256: asset.sha256 ?? "0".repeat(64),
  }));
  const frontmatter = {
    assetsDirectory: "assets/visuals",
    coverAsset: input.coverAsset ?? "assets/visuals/cover.png",
    coverSha256: input.coverSha256 ?? "0".repeat(64),
    coverSource: "agent-generated",
    inlineImagesSupported: true,
    inlineAssets,
    dxc: {
      artifactStatus: "complete",
      contract: "dxc-content-stage@1",
      createdAt: "2026-08-07T00:00:00.000Z",
      inputs: [],
      projectId: "8c23a902-341a-46d2-b4df-d97f08327894",
      skill: "dxc-visual-plan@0.6.0",
      stage: "visual-plan",
      workflowId: "dxc-article@1",
    },
  };
  return `---\n${stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n\n# 视觉计划\n`;
}

async function waitForOptimizedFile(directory: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const files = await readdir(directory).catch(() => []);
    if (files.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the first optimized image");
}

describe("publishing image optimization", () => {
  it("rejects a small file whose extension does not match a decodable image", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-validation-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      const invalidCover = Buffer.from("not-a-real-png", "utf8");
      await writeFile(path.join(assetsDirectory, "cover.png"), invalidCover);
      const planSource = `---
assetsDirectory: assets/visuals
coverAsset: assets/visuals/cover.png
coverSha256: ${sha256(invalidCover)}
coverSource: local-material
inlineImagesSupported: true
inlineAssets: []
dxc:
  artifactStatus: complete
  contract: dxc-content-stage@1
  createdAt: 2026-08-07T00:00:00.000Z
  inputs: []
  projectId: 8c23a902-341a-46d2-b4df-d97f08327894
  skill: dxc-visual-plan@0.6.0
  stage: visual-plan
  workflowId: dxc-article@1
---

# 视觉计划
`;
      await writeFile(visualPlanFile, planSource);

      await expect(
        optimizePublishingImages({ projectDirectory: root, visualPlanFile }),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID" });
      expect(await readFile(visualPlanFile, "utf8")).toBe(planSource);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps originals, preserves PNG alpha, updates the plan, and remains publishable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-optimization-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const articleFile = path.join(artifactsDirectory, "04-article.md");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      await writeCoverFixture(path.join(assetsDirectory, "cover.png"));
      const originalInline = await oversizedTransparentPng();
      expect(originalInline.byteLength).toBeGreaterThan(1024 * 1024);
      const originalPath = path.join(assetsDirectory, "transparent-body.png");
      await writeFile(originalPath, originalInline);
      const originalHash = sha256(originalInline);
      await writeFile(
        articleFile,
        `---
title: 图片优化测试
author: DxC
digest: 验证透明图片优化和派生预览
commentsEnabled: false
tags: [DxC]
---

# 图片优化测试

正文开头。

## 第二节

正文内容。

![透明关系图](assets/visuals/transparent-body.png)
`,
      );
      await writeFile(
        visualPlanFile,
        `---
assetsDirectory: assets
coverAsset: assets/visuals/cover.png
coverSha256: ${"0".repeat(64)}
coverSource: agent-generated
inlineImagesSupported: true
inlineAssets:
  - path: assets/visuals/transparent-body.png
    placement: 第二节后
    placementAnchor: after-heading:第二节
    purpose: 解释透明关系图
    source: agent-generated
    sha256: ${"0".repeat(64)}
dxc:
  artifactStatus: complete
  contract: dxc-content-stage@1
  createdAt: 2026-08-07T00:00:00.000Z
  inputs: []
  projectId: 8c23a902-341a-46d2-b4df-d97f08327894
  skill: dxc-visual-plan@0.6.0
  stage: visual-plan
  workflowId: dxc-article@1
---

# 视觉计划
`,
      );

      const result = await optimizePublishingImages({
        projectDirectory: root,
        visualPlanFile,
      });
      expect(result.data.mutations).toHaveLength(1);
      expect(result.data.mutations[0]).toMatchObject({
        alphaPreserved: true,
        beforeSha256: originalHash,
        from: "assets/visuals/transparent-body.png",
        role: "inline",
      });
      expect((await readFile(originalPath)).equals(originalInline)).toBe(true);

      const planSource = await readFile(visualPlanFile, "utf8");
      const frontmatter = parseYaml(/^---\n([\s\S]*?)\n---/u.exec(planSource)?.[1] ?? "") as {
        inlineAssets: Array<{ path: string; sha256: string; sourcePath?: string }>;
      };
      const optimizedRelative = frontmatter.inlineAssets[0]?.path ?? "";
      expect(optimizedRelative).toMatch(/^assets\/optimized\/.+\.png$/u);
      expect(frontmatter.inlineAssets[0]?.sourcePath).toBe("assets/visuals/transparent-body.png");
      const optimizedBytes = await readFile(path.join(root, optimizedRelative));
      expect(optimizedBytes.byteLength).toBeLessThan(1024 * 1024);
      expect(frontmatter.inlineAssets[0]?.sha256).toBe(sha256(optimizedBytes));
      expect((await sharp(optimizedBytes).metadata()).hasAlpha).toBe(true);

      const prepared = await preparePublishingDraft({
        articleFile,
        assetsDirectory: path.join(root, "assets"),
        coverFile: "auto",
        title: "图片优化测试",
        visualPlanFile,
      });
      expect(prepared).toMatchObject({
        coverMode: "visual-plan",
        collectedInlineCount: 0,
        inlineAssets: [
          {
            logicalPath: "assets/visuals/transparent-body.png",
            mediaType: "image/png",
            path: path.join(root, optimizedRelative),
          },
        ],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("compresses an oversized JPEG cover, keeps the source, and updates the cover contract", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-cover-optimization-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      const original = await oversizedJpeg();
      expect(original.byteLength).toBeGreaterThan(5 * 1024 * 1024);
      const originalPath = path.join(assetsDirectory, "cover.jpg");
      await writeFile(originalPath, original);
      await writeFile(
        visualPlanFile,
        visualPlanSource({
          coverAsset: "assets/visuals/cover.jpg",
          coverSha256: sha256(original),
        }),
      );

      const result = await optimizePublishingImages({ projectDirectory: root, visualPlanFile });

      expect(result.data.mutations).toHaveLength(1);
      expect(result.data.mutations[0]).toMatchObject({
        beforeSha256: sha256(original),
        from: "assets/visuals/cover.jpg",
        role: "cover",
      });
      expect(result.data.mutations[0]?.afterBytes).toBeLessThan(5 * 1024 * 1024);
      expect((await readFile(originalPath)).equals(original)).toBe(true);
      const plan = parseYaml(
        /^---\n([\s\S]*?)\n---/u.exec(await readFile(visualPlanFile, "utf8"))?.[1] ?? "",
      ) as { coverAsset: string; coverSha256: string };
      expect(plan.coverAsset).toMatch(/^assets\/visuals\/optimized\/.+-cover-.+\.jpg$/u);
      const optimized = await readFile(path.join(root, plan.coverAsset));
      expect(plan.coverSha256).toBe(sha256(optimized));
      expect((await sharp(optimized).metadata()).format).toBe("jpeg");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("rejects traversal and a source symlink that escapes the assets directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-path-safety-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const outsideFile = path.join(root, "outside.png");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      await copyFile(coverFixture, outsideFile);

      const traversalPlan = visualPlanSource({
        coverAsset: "assets/visuals/../outside.png",
      });
      await writeFile(visualPlanFile, traversalPlan);
      await expect(
        optimizePublishingImages({ projectDirectory: root, visualPlanFile }),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID" });
      expect(await readFile(visualPlanFile, "utf8")).toBe(traversalPlan);

      await symlink(outsideFile, path.join(assetsDirectory, "cover-link.png"));
      const symlinkPlan = visualPlanSource({
        coverAsset: "assets/visuals/cover-link.png",
      });
      await writeFile(visualPlanFile, symlinkPlan);
      await expect(
        optimizePublishingImages({ projectDirectory: root, visualPlanFile }),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID" });
      expect(await readFile(visualPlanFile, "utf8")).toBe(symlinkPlan);
      expect((await readFile(outsideFile)).equals(await readFile(coverFixture))).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reuses an identical derivative and rejects a conflicting derivative without overwriting it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-derivative-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      await writeCoverFixture(path.join(assetsDirectory, "cover.png"));
      const original = await oversizedTransparentPng();
      await writeFile(path.join(assetsDirectory, "body.png"), original);
      const initialPlan = visualPlanSource({
        inlineAssets: [{ path: "assets/visuals/body.png", sha256: sha256(original) }],
      });
      await writeFile(visualPlanFile, initialPlan);

      const first = await optimizePublishingImages({ projectDirectory: root, visualPlanFile });
      const derivative = first.data.mutations[0]?.to;
      expect(derivative).toMatch(/^assets\/visuals\/optimized\//u);
      const derivativePath = path.join(root, derivative ?? "missing");
      const expectedDerivative = await readFile(derivativePath);
      const firstPlan = await readFile(visualPlanFile, "utf8");

      await writeFile(visualPlanFile, initialPlan);
      const repeated = await optimizePublishingImages({ projectDirectory: root, visualPlanFile });
      expect(repeated.data.mutations[0]?.to).toBe(derivative);
      expect((await readFile(derivativePath)).equals(expectedDerivative)).toBe(true);
      expect(await readFile(visualPlanFile, "utf8")).toBe(firstPlan);

      const conflictingBytes = await readFile(coverFixture);
      await writeFile(visualPlanFile, initialPlan);
      await writeFile(derivativePath, conflictingBytes);
      await expect(
        optimizePublishingImages({ projectDirectory: root, visualPlanFile }),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_CONFLICT" });
      expect(await readFile(visualPlanFile, "utf8")).toBe(initialPlan);
      expect((await readFile(derivativePath)).equals(conflictingBytes)).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 45_000);

  it("keeps an unreferenced deterministic derivative when a later image fails validation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-rollback-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      await writeCoverFixture(path.join(assetsDirectory, "cover.png"));
      const original = await oversizedTransparentPng();
      await writeFile(path.join(assetsDirectory, "first.png"), original);
      await writeFile(path.join(assetsDirectory, "broken.png"), "not-an-image");
      const initialPlan = visualPlanSource({
        inlineAssets: [
          { path: "assets/visuals/first.png", sha256: sha256(original) },
          { path: "assets/visuals/broken.png" },
        ],
      });
      await writeFile(visualPlanFile, initialPlan);

      await expect(
        optimizePublishingImages({ projectDirectory: root, visualPlanFile }),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID" });

      expect(await readFile(visualPlanFile, "utf8")).toBe(initialPlan);
      expect((await readFile(path.join(assetsDirectory, "first.png"))).equals(original)).toBe(true);
      expect(await readdir(path.join(assetsDirectory, "optimized"))).toHaveLength(1);
      expect(await readFile(visualPlanFile, "utf8")).not.toContain("assets/visuals/optimized/");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("detects a concurrent visual-plan edit without committing cached derivatives", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-image-plan-race-"));
    const assetsDirectory = path.join(root, "assets", "visuals");
    const artifactsDirectory = path.join(root, "artifacts");
    const visualPlanFile = path.join(artifactsDirectory, "06-visual-plan.md");
    try {
      await mkdir(assetsDirectory, { recursive: true });
      await mkdir(artifactsDirectory, { recursive: true });
      await writeCoverFixture(path.join(assetsDirectory, "cover.png"));
      const first = await oversizedTransparentPng();
      const second = await oversizedJpeg();
      await writeFile(path.join(assetsDirectory, "first.png"), first);
      await writeFile(path.join(assetsDirectory, "second.jpg"), second);
      const initialPlan = visualPlanSource({
        inlineAssets: [
          { path: "assets/visuals/first.png", sha256: sha256(first) },
          { path: "assets/visuals/second.jpg", sha256: sha256(second) },
        ],
      });
      await writeFile(visualPlanFile, initialPlan);

      const operation = optimizePublishingImages({ projectDirectory: root, visualPlanFile }).then(
        (value) => ({ error: undefined, value }),
        (error: unknown) => ({ error, value: undefined }),
      );
      const optimizedDirectory = path.join(assetsDirectory, "optimized");
      await waitForOptimizedFile(optimizedDirectory);
      const concurrentPlan = `${initialPlan}\n并发修改，必须保留。\n`;
      await writeFile(visualPlanFile, concurrentPlan);

      const outcome = await operation;
      expect(outcome.value).toBeUndefined();
      expect(outcome.error).toMatchObject({ code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_CONFLICT" });
      expect(await readFile(visualPlanFile, "utf8")).toBe(concurrentPlan);
      expect(await readdir(optimizedDirectory)).toHaveLength(2);
      expect(await readFile(visualPlanFile, "utf8")).not.toContain("assets/visuals/optimized/");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 60_000);
});
