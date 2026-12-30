import { describe, expect, it } from "vitest";

import {
  CONTENT_ANTI_AI_CHECK_IDS,
  CONTENT_ANTI_AI_REVIEW_GROUPS,
  CONTENT_ANTI_AI_REVIEW_VERSION,
  CONTENT_ARTIFACT_KINDS,
  CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA,
  CONTENT_STAGE_DEFINITIONS,
  contentAuthorSignalCandidateSchema,
  contentAntiAiReviewArtifactSchema,
  contentConfirmationPolicySchema,
  contentMemoryArchiveResultSchema,
  contentProfileInputSchema,
  contentProfileSchema,
  contentProjectManifestSchema,
  contentWorkflowNextActionSchema,
  contentWorkflowNextResultSchema,
  contentWorkflowContextSchema,
  contentWorkflowErrorResultSchema,
  contentWorkflowAdoptedKnowledgeSchema,
  contentWorkflowChoiceIdSchema,
  contentWorkflowWorkItemSchema,
  contentWorkflowWorkItemIdSchema,
} from "../src/content-workflow.js";

function completeAntiAiChecks(status: "block" | "pass" | "unverified" = "pass") {
  return CONTENT_ANTI_AI_CHECK_IDS.map((checkId) => ({
    ...(status === "pass" ? {} : { action: "回到正文阶段按当前证据修复后重新独立审校。" }),
    checkId,
    finding: status === "pass" ? "已直接核对当前正文，未发现该项问题。" : "当前正文命中该项问题。",
    location: "全文或对应章节",
    status,
  }));
}

describe("simple content workflow contracts", () => {
  it("distinguishes first, repeated, and inactive memory archive outcomes", () => {
    const memory = {
      applicationMode: "guide",
      content: "长期保持短段落。",
      id: "11111111-1111-4111-8111-111111111111",
      kind: "writing-preference",
      semanticIndexed: true,
    };
    for (const outcome of ["archived", "already-archived", "already-inactive"] as const) {
      expect(
        contentMemoryArchiveResultSchema.parse({
          command: "memory.archive",
          data: { memories: [], memory, outcome },
          ok: true,
        }).data.outcome,
      ).toBe(outcome);
    }
  });

  it("preserves memory kind and application mode in workflow context", () => {
    expect(
      contentWorkflowContextSchema.parse({
        adoptedKnowledge: [],
        memories: [
          {
            applicationMode: "enforce",
            content: "不得制造焦虑。",
            id: "11111111-1111-4111-8111-111111111111",
            kind: "principle",
          },
          {
            applicationMode: "suggest",
            content: "只供候选使用的本人表达。",
            id: "22222222-2222-4222-8222-222222222222",
            kind: "expression",
          },
        ],
        profile: null,
      }).memories,
    ).toEqual([
      expect.objectContaining({ applicationMode: "enforce", kind: "principle" }),
      expect.objectContaining({ applicationMode: "suggest", kind: "expression" }),
    ]);
  });

  it("reads legacy workflow memories without silently strengthening them", () => {
    expect(
      contentWorkflowContextSchema.parse({
        adoptedKnowledge: [],
        memories: [
          {
            content: "旧项目快照没有保存使用模式。",
            id: "11111111-1111-4111-8111-111111111111",
            kind: "writing-preference",
          },
        ],
        profile: null,
      }).memories[0],
    ).toMatchObject({ applicationMode: "guide", kind: "writing-preference" });
  });

  it("keeps existing two-pass checks, the twelve reported checks, and regression gates separate", () => {
    expect(CONTENT_ANTI_AI_REVIEW_GROUPS.map((group) => group.groupId)).toEqual([
      "existing-structure-pass",
      "existing-language-pass",
      "reported-twelve",
      "whole-article-regression",
    ]);
    expect(CONTENT_ANTI_AI_REVIEW_GROUPS[2]?.checkIds).toHaveLength(12);
    expect(CONTENT_ANTI_AI_REVIEW_GROUPS[0]?.checkIds).toHaveLength(17);
    expect(CONTENT_ANTI_AI_REVIEW_GROUPS[0]?.checkIds).toEqual(
      expect.arrayContaining([
        "S08-grandiose-elevation",
        "S09-vague-attribution",
        "S10-fabricated-objection",
        "S11-forced-triad",
        "S12-isomorphic-chapters",
        "S13-meta-narration",
        "S14-forced-aphorism",
        "S15-standard-summary-chapter",
      ]),
    );
    expect(new Set(CONTENT_ANTI_AI_CHECK_IDS).size).toBe(CONTENT_ANTI_AI_CHECK_IDS.length);
  });

  it("requires a complete current-article anti-AI review receipt before pass", () => {
    const valid = {
      checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
      checks: completeAntiAiChecks(),
      reviewedArticleSha256: "a".repeat(64),
      verdict: "pass",
    };
    expect(contentAntiAiReviewArtifactSchema.safeParse(valid).success).toBe(true);
    expect(
      contentAntiAiReviewArtifactSchema.safeParse({
        ...valid,
        reviewerMode: "independent-clean-context",
      }).success,
    ).toBe(false);
    expect(
      contentAntiAiReviewArtifactSchema.safeParse({
        ...valid,
        checks: valid.checks.slice(1),
      }).success,
    ).toBe(false);
    expect(
      contentAntiAiReviewArtifactSchema.safeParse({
        ...valid,
        checks: [valid.checks[0], ...valid.checks],
      }).success,
    ).toBe(false);
    expect(
      contentAntiAiReviewArtifactSchema.safeParse({
        ...valid,
        checks: completeAntiAiChecks("block"),
      }).success,
    ).toBe(false);
  });

  it("keeps the eight stage, Skill, input, and output mapping in one definition table", () => {
    expect(Object.keys(CONTENT_STAGE_DEFINITIONS).sort()).toEqual(
      [...CONTENT_ARTIFACT_KINDS].sort(),
    );
    expect(
      CONTENT_ARTIFACT_KINDS.map((stage) => ({
        output: CONTENT_STAGE_DEFINITIONS[stage].output,
        skill: CONTENT_STAGE_DEFINITIONS[stage].skill,
        stage: CONTENT_STAGE_DEFINITIONS[stage].stage,
      })),
    ).toEqual([
      { output: "research", skill: "dxc-research", stage: "research" },
      { output: "brief", skill: "dxc-content-brief", stage: "brief" },
      { output: "outline", skill: "dxc-article-outline", stage: "outline" },
      { output: "article", skill: "dxc-article-write", stage: "article" },
      { output: "titles", skill: "dxc-title-write", stage: "titles" },
      { output: "visual-plan", skill: "dxc-visual-plan", stage: "visual-plan" },
      {
        output: "quality-review",
        skill: "dxc-content-review",
        stage: "quality-review",
      },
      { output: "delivery", skill: "dxc-wechat-publisher", stage: "delivery" },
    ]);
    expect(CONTENT_STAGE_DEFINITIONS.article.inputs.optional).toContain("brief");
    expect(CONTENT_STAGE_DEFINITIONS.titles.inputs.optional).toContain("brief");
    expect(CONTENT_STAGE_DEFINITIONS["visual-plan"].inputs.optional).toContain("research");
    expect(CONTENT_STAGE_DEFINITIONS["quality-review"].inputs.optional).toEqual(
      expect.arrayContaining(["brief", "outline", "visual-plan"]),
    );
  });

  it("accepts only the fixed workflow action union", () => {
    expect(contentWorkflowNextActionSchema.safeParse({ type: "run-stage" }).success).toBe(true);
    expect(
      contentWorkflowNextActionSchema.safeParse({
        reviewContract: {
          articleSha256: "a".repeat(64),
          checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
          groups: CONTENT_ANTI_AI_REVIEW_GROUPS,
          materials: {
            context: { adoptedKnowledge: [], memories: [], profile: null },
            resources: {
              inputs: Object.fromEntries(
                CONTENT_STAGE_DEFINITIONS.article.inputs.optional.map((kind) => [
                  kind,
                  { availability: "present", path: `/tmp/${kind}.md` },
                ]),
              ),
              output: { path: "/tmp/article.md", scaffold: "existing" },
            },
          },
          receipt: { path: "/tmp/article-review.json", scaffold: "created" },
          requiredReviewerMode: "independent-clean-context",
        },
        type: "review-article",
      }).success,
    ).toBe(true);
    expect(contentWorkflowNextActionSchema.safeParse({ type: "preview" }).success).toBe(true);
    expect(contentWorkflowNextActionSchema.safeParse({ type: "completed" }).success).toBe(true);
    expect(
      contentWorkflowNextActionSchema.safeParse({
        choices: [
          {
            choiceId: `choice2_ZXhhbXBsZQ.${"a".repeat(32)}`,
            label: "修改正文",
          },
        ],
        purpose: "revision-stage",
        type: "select-revision",
      }).success,
    ).toBe(true);
    expect(
      contentWorkflowNextActionSchema.safeParse({ command: "rm -rf", type: "execute" }).success,
    ).toBe(false);
  });

  it("bounds opaque workflow references before decoding", () => {
    expect(
      contentWorkflowWorkItemIdSchema.safeParse(`wi2_${"A".repeat(241)}.${"a".repeat(32)}`).success,
    ).toBe(false);
    expect(
      contentWorkflowChoiceIdSchema.safeParse(`choice2_${"A".repeat(97)}.${"a".repeat(32)}`)
        .success,
    ).toBe(false);
  });

  it("rejects forbidden verbatim quotes from adopted workflow context", () => {
    expect(
      contentWorkflowAdoptedKnowledgeSchema.safeParse({
        attribution: "第三方作者",
        knowledgeRef: `kr1_example.${"a".repeat(32)}`,
        label: "禁止采用金句",
        snippet: "仅供人工查看",
        sourceType: "quote",
        verbatimUse: "do-not-use-verbatim",
      }).success,
    ).toBe(false);
  });

  it("parses the public named-resource work item contract", () => {
    const checksum = "a".repeat(32);
    expect(
      contentWorkflowNextResultSchema.parse({
        command: "workflow.next",
        data: {
          project: {
            projectId: "11111111-1111-4111-8111-111111111111",
            title: "工作项契约",
          },
          workItem: {
            constraints: { titleMaxCharacters: 32 },
            nextAction: { type: "run-stage" },
            resources: {
              inputs: {
                brief: { availability: "missing" },
                research: { availability: "present", path: "/tmp/research.md" },
              },
              output: { path: "/tmp/article.md", scaffold: "existing" },
            },
            skill: "dxc-article-write",
            stage: "article",
            workItemId: `wi2_ZXhhbXBsZQ.${checksum}`,
          },
        },
        ok: true,
      }).data.workItem.resources?.inputs,
    ).toEqual({
      brief: { availability: "missing" },
      research: { availability: "present", path: "/tmp/research.md" },
    });
  });

  it("requires the real local preview on a visual confirmation work item", () => {
    const workItem = {
      nextAction: {
        presentation: { path: "/tmp/visual-plan.md", type: "artifact" },
        type: "confirm-stage",
      },
      skill: "dxc-visual-plan",
      stage: "visual-plan",
      workItemId: `wi2_ZXhhbXBsZQ.${"a".repeat(32)}`,
    };
    expect(contentWorkflowWorkItemSchema.safeParse(workItem).success).toBe(false);
    expect(
      contentWorkflowWorkItemSchema.safeParse({
        ...workItem,
        nextAction: {
          ...workItem.nextAction,
          preview: { path: "/tmp/current.html", type: "local-preview" },
        },
      }).success,
    ).toBe(true);
  });

  it("keeps cover composition machine-readable without exposing materialized fields", () => {
    const workItem = contentWorkflowWorkItemSchema.parse({
      nextAction: {
        assets: [
          {
            assetId: "cover",
            crop1To1: {
              mode: "preset",
              preset: "center",
              safeArea: CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA,
            },
            outputMediaType: "image/png",
            path: "/tmp/cover.png",
            recommendedDimensions: { height: 800, width: 1880 },
            requiredAspectRatio: "2.35:1",
            role: "cover",
          },
        ],
        type: "generate-assets",
      },
      skill: "dxc-visual-plan",
      stage: "visual-plan",
      workItemId: `wi2_ZXhhbXBsZQ.${"a".repeat(32)}`,
    });
    if (workItem.nextAction.type !== "generate-assets") {
      throw new Error("expected generate-assets action");
    }
    const cover = workItem.nextAction.assets[0];
    if (cover?.role !== "cover") {
      throw new Error("expected cover asset");
    }

    expect(workItem.nextAction).toMatchObject({
      assets: [
        {
          crop1To1: {
            mode: "preset",
            preset: "center",
            safeArea: CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA,
          },
          outputMediaType: "image/png",
          requiredAspectRatio: "2.35:1",
        },
      ],
    });
    expect(
      contentWorkflowWorkItemSchema.safeParse({
        ...workItem,
        nextAction: {
          ...workItem.nextAction,
          assets: [
            {
              ...cover,
              recommendedDimensions: { height: 1200, width: 1200 },
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowWorkItemSchema.safeParse({
        ...workItem,
        nextAction: {
          ...workItem.nextAction,
          assets: [
            {
              ...cover,
              crop1To1: { fallback: "center", mode: "auto", strategy: "attention" },
            },
          ],
        },
      }).success,
    ).toBe(true);
    expect(
      contentWorkflowWorkItemSchema.safeParse({
        ...workItem,
        nextAction: {
          ...workItem.nextAction,
          assets: [
            {
              ...cover,
              crop1To1: {
                mode: "custom",
                safeArea: { height: 1, width: 20 / 47, x: 0.2, y: 0 },
              },
            },
          ],
        },
      }).success,
    ).toBe(true);
    expect(
      contentWorkflowWorkItemSchema.safeParse({
        ...workItem,
        nextAction: {
          ...workItem.nextAction,
          assets: [
            {
              ...cover,
              crop1To1: {
                ...cover.crop1To1,
                safeArea: { height: 0.8, width: 0.8, x: 0.1, y: 0.1 },
              },
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(JSON.stringify(workItem)).not.toMatch(/coverAsset|inlineAssets|placementAnchor/u);
  });

  it("requires actionable stale fields and rejects invented local error codes", () => {
    const stale = {
      command: "workflow.next",
      error: {
        code: "DXC_WORK_ITEM_STALE",
        field: "workItemId",
        message: "工作项已过期。",
        recovery: "使用 expected 返回的当前工作项。",
        retryable: false,
      },
      ok: false,
    };
    expect(contentWorkflowErrorResultSchema.safeParse(stale).success).toBe(false);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...stale,
        error: {
          ...stale.error,
          expected: `wi2_ZXhhbXBsZQ.${"b".repeat(32)}`,
        },
      }).success,
    ).toBe(true);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        command: "workflow.complete",
        error: {
          code: "DXC_TYPO_CODE",
          message: "错误拼写。",
          recovery: "不要猜测错误码。",
          retryable: false,
        },
        ok: false,
      }).success,
    ).toBe(false);
  });

  it("accepts detailed cloud preflight error codes in a workflow failure", () => {
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        command: "workflow.advance",
        error: {
          code: "DXC_PUBLISHING_CLOUD_PREFLIGHT_FAILED",
          errorCodes: ["DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED"],
          message:
            "云端最终模板预检未通过：DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED（交付容量预算超过微信限制）",
          recovery: "请缩短正文后重新生成预览；只有用户明确要求时才能再次执行。",
          retryable: false,
        },
        ok: false,
      }).success,
    ).toBe(true);
  });

  it("requires active-operation context and explicit retry denial for workflow contention", () => {
    const busy = {
      command: "workflow.advance",
      error: {
        code: "DXC_WORKFLOW_BUSY",
        details: {
          activeOperation: "delivering-draft",
          activeSince: "2026-08-30T02:20:31.000Z",
          invocationId: "152720fb-927c-48af-a22e-a8abac88de7c",
        },
        message: "当前文章正在创建或更新微信公众号草稿；原调用已取得执行权，本次没有推进。",
        reason: "active-operation",
        recovery: "保留原调用并停止当前回合；当前调用不得启动新的 CLI 调用。",
        retryAllowed: false,
        retryable: false,
      },
      ok: false,
    };

    expect(contentWorkflowErrorResultSchema.safeParse(busy).success).toBe(true);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...busy,
        error: { ...busy.error, retryAllowed: undefined },
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...busy,
        error: {
          ...busy.error,
          details: { ...busy.error.details, activeOperation: "unlink-lock-file" },
        },
      }).success,
    ).toBe(false);
  });

  it("requires one workflow-domain recovery for an unavailable project reference", () => {
    const unavailableProject = {
      command: "workflow.start",
      error: {
        code: "DXC_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE",
        field: "project",
        message: "无法用当前项目引用进入内容工作流。",
        recovery: "重新读取项目总览，并重新选择其中当前可继续的文章。",
        retryable: false,
      },
      ok: false,
    };

    expect(contentWorkflowErrorResultSchema.safeParse(unavailableProject).success).toBe(true);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...unavailableProject,
        error: { ...unavailableProject.error, field: undefined },
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...unavailableProject,
        error: { ...unavailableProject.error, recovery: "猜测项目标题后重试。" },
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        ...unavailableProject,
        error: { ...unavailableProject.error, code: "DXC_PROJECT_NOT_FOUND" },
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowErrorResultSchema.safeParse({
        command: "workflow.start",
        error: {
          code: "DXC_WORKFLOW_PROJECT_REFERENCE_INVALID",
          message: "已有项目只能使用 --project，不接受标题或目录。",
          recovery: "请按当前 Skill 的恢复动作重试。",
          retryable: false,
        },
        ok: false,
      }).success,
    ).toBe(true);
  });

  it("accepts a new project without checkpoint configuration", () => {
    expect(
      contentProjectManifestSchema.safeParse({
        artifacts: {
          article: "artifacts/04-article.md",
          brief: "artifacts/02-brief.md",
          delivery: "artifacts/08-delivery.md",
          outline: "artifacts/03-outline.md",
          "quality-review": "artifacts/07-quality-review.md",
          research: "artifacts/01-research.md",
          titles: "artifacts/05-titles.md",
          "visual-plan": "artifacts/06-visual-plan.md",
        },
        assetsDirectory: "assets",
        createdAt: "2026-08-10T00:00:00.000Z",
        projectId: "11111111-1111-4111-8111-111111111111",
        schemaVersion: "1",
        title: "简单工作流",
        workflowId: "dxc-article@1",
      }).success,
    ).toBe(true);
  });

  it("accepts confirmation policy but not the retired image authorization policy", () => {
    const current = {
      answers: [],
      questionnaireVersion: "dxc-onboarding@1",
      user: {
        confirmationPolicy: "review-every-stage",
        contentValuePromise: "清晰解释技术产品",
        creatorRole: "产品作者",
        displayName: "作者",
        primaryDomains: ["AI 产品"],
        primaryPlatform: "wechat-official-account",
        targetAudience: "技术产品经理",
        visualGenerationAuthorization: { maxImagesPerRun: 4, mode: "auto-within-limit" },
      },
    };
    expect(contentProfileInputSchema.safeParse(current).success).toBe(false);
    delete (current.user as { visualGenerationAuthorization?: unknown })
      .visualGenerationAuthorization;
    expect(contentProfileInputSchema.parse(current).user.confirmationPolicy).toBe(
      "review-every-stage",
    );
    expect(contentConfirmationPolicySchema.options).toEqual([
      "guided",
      "review-every-stage",
      "auto-until-delivery",
    ]);
  });

  it("defaults new profiles to guided confirmation", () => {
    const profile = contentProfileInputSchema.parse({
      answers: [],
      questionnaireVersion: "dxc-onboarding@1",
      user: {
        contentValuePromise: "清晰解释技术产品",
        creatorRole: "产品作者",
        displayName: "作者",
        primaryDomains: ["AI 产品"],
        primaryPlatform: "wechat-official-account",
        targetAudience: "技术产品经理",
      },
    });
    expect(profile.user.confirmationPolicy).toBe("guided");
  });

  it("reads old stored profiles as guided without requiring a migration", () => {
    const user = {
      contentValuePromise: "清晰解释技术产品",
      creatorRole: "产品作者",
      displayName: "作者",
      primaryDomains: ["AI 产品"],
      primaryPlatform: "wechat-official-account" as const,
      targetAudience: "技术产品经理",
    };
    const profile = contentProfileSchema.parse({
      answers: [],
      createdAt: "2026-08-11T00:00:00.000Z",
      profileId: "11111111-1111-4111-8111-111111111111",
      questionnaireVersion: "dxc-onboarding@1",
      schemaVersion: "1",
      updatedAt: "2026-08-11T00:00:00.000Z",
      user,
    });
    expect(profile.user.confirmationPolicy).toBe("guided");
  });

  it("keeps local author-learning consent explicit and stable candidates non-authoritative", () => {
    const baseProfile = {
      answers: [],
      createdAt: "2026-08-11T00:00:00.000Z",
      profileId: "11111111-1111-4111-8111-111111111111",
      questionnaireVersion: "dxc-onboarding@1",
      schemaVersion: "1",
      updatedAt: "2026-08-11T00:00:00.000Z",
      user: {
        contentValuePromise: "清晰解释技术产品",
        creatorRole: "产品作者",
        displayName: "作者",
        primaryDomains: ["AI 产品"],
        primaryPlatform: "wechat-official-account",
        targetAudience: "技术产品经理",
      },
    };
    expect(
      contentProfileSchema.safeParse({
        ...baseProfile,
        authorLearning: {
          enabled: true,
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      }).success,
    ).toBe(false);
    expect(
      contentProfileSchema.parse({
        ...baseProfile,
        authorLearning: {
          enabled: true,
          enabledAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      }).authorLearning?.enabled,
    ).toBe(true);
    expect(
      contentAuthorSignalCandidateSchema.safeParse({
        candidateId: `asc1_${"a".repeat(32)}`,
        knowledgeEvidence: [],
        projectIds: [
          "11111111-1111-4111-8111-111111111111",
          "22222222-2222-4222-8222-222222222222",
        ],
        semanticStatus: "limited",
        signalIds: ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"],
        summaries: ["用户要求短段落。", "用户再次要求压缩长段落。"],
      }).success,
    ).toBe(true);
  });
});
