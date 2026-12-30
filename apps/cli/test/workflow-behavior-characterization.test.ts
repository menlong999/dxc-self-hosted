import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CONTENT_ARTIFACT_KINDS, type ContentArtifactKind } from "@dxc/contracts";
import { describe, expect, it } from "vitest";

import { WorkflowCli } from "../src/workflow.js";

function stageFromResult(result: unknown): ContentArtifactKind | null {
  const data = (result as { readonly data?: unknown }).data;
  if (typeof data !== "object" || data === null) {
    throw new TypeError("workflow result has no data");
  }
  return (data as { readonly workItem: { readonly stage: ContentArtifactKind | null } }).workItem
    .stage;
}

describe("workflow behavior characterization", () => {
  it("enters every domain stage without overwriting an existing artifact", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-characterization-entry-"));
    const homeDirectory = path.join(root, "home");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });

    try {
      await mkdir(homeDirectory, { recursive: true });
      for (const stage of CONTENT_ARTIFACT_KINDS) {
        const directory = path.join(root, stage);
        const started = await workflow.start({
          directory,
          from: stage,
          title: `从 ${stage} 独立进入`,
        });
        expect(stageFromResult(started)).toBe(stage);

        const protectedArtifact = path.join(directory, "artifacts/01-research.md");
        await writeFile(protectedArtifact, "# 用户已有研究\n\n不得覆盖。\n");
        const restarted = await workflow.next({ projectId: projectIdFromResult(started) });
        expect(stageFromResult(restarted)).toBe(stage);
        expect(await readFile(protectedArtifact, "utf8")).toBe("# 用户已有研究\n\n不得覆盖。\n");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("persists only the single linear cursor fields", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-characterization-cursor-"));
    const homeDirectory = path.join(root, "home");
    const directory = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });

    try {
      await mkdir(homeDirectory, { recursive: true });
      await workflow.start({ directory, from: "article", title: "单游标" });
      const state = JSON.parse(
        await readFile(path.join(directory, ".dxc/workflow.json"), "utf8"),
      ) as Record<string, unknown>;

      expect(Object.keys(state).sort()).toEqual([
        "lastCompletedStep",
        "projectId",
        "updatedAt",
        "version",
      ]);
      expect(state).toMatchObject({ lastCompletedStep: "outline", version: 1 });
      expect(state).not.toHaveProperty("checkpoints");
      expect(state).not.toHaveProperty("workItems");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

function projectIdFromResult(result: unknown): string {
  const data = (result as { readonly data?: unknown }).data;
  if (typeof data !== "object" || data === null) {
    throw new TypeError("workflow result has no data");
  }
  return (data as { readonly project: { readonly projectId: string } }).project.projectId;
}
