import { z } from "zod";
import { publishingDraftAttentionDiagnosticsSchema, wechatTemplateIdSchema } from "./publishing.js";

export const CONTENT_WORKFLOW_ID = "dxc-article@1";
export const CONTENT_PROFILE_QUESTIONNAIRE_VERSION = "dxc-onboarding@1";
export const CONTENT_ANTI_AI_REVIEW_VERSION = "dxc-anti-ai-review@2";

export const CONTENT_ANTI_AI_EXISTING_STRUCTURE_CHECK_IDS = [
  "S01-brief-order",
  "S02-heading-task",
  "S03-structure-pattern-density",
  "S04-concept-scene-relation",
  "S05-case-observation-question",
  "S06-first-mention-bridge",
  "S07-structural-edit-substance",
  "S08-grandiose-elevation",
  "S09-vague-attribution",
  "S10-fabricated-objection",
  "S11-forced-triad",
  "S12-isomorphic-chapters",
  "S13-meta-narration",
  "S14-forced-aphorism",
  "S15-standard-summary-chapter",
  "S16-paragraph-tail-deletion",
  "S17-ending-stop",
] as const;

export const CONTENT_ANTI_AI_EXISTING_LANGUAGE_CHECK_IDS = [
  "L01-opening-entry",
  "L02-case-self-defense",
  "L03-real-conflict-only",
  "L04-chapter-asymmetry",
  "L05-author-rhythm-viewpoint",
  "L06-no-invented-humanity",
] as const;

export const CONTENT_ANTI_AI_REPORTED_CHECK_IDS = [
  "N01-binary-clause-overuse",
  "N02-triad-parallelism",
  "N03-formulaic-frames",
  "N04-semantic-repetition",
  "N05-forced-summary",
  "N06-empty-abstraction",
  "N07-choppy-short-sentences",
  "N08-card-stack-order",
  "N09-boundary-repetition",
  "N10-ungrounded-emotion",
  "N11-hindsight-omniscience",
  "N12-ornamental-completeness",
] as const;

export const CONTENT_ANTI_AI_REGRESSION_CHECK_IDS = [
  "R01-reader-path-continuity",
  "R02-causal-logic",
  "R03-sentence-fluency",
  "R04-fact-claim-preservation",
  "R05-necessary-structure-preservation",
  "R06-lived-sequence",
  "R07-author-voice-preservation",
  "R08-concept-continuity",
  "R09-heading-body-cohesion",
] as const;

export const CONTENT_ANTI_AI_CHECK_IDS = [
  ...CONTENT_ANTI_AI_EXISTING_STRUCTURE_CHECK_IDS,
  ...CONTENT_ANTI_AI_EXISTING_LANGUAGE_CHECK_IDS,
  ...CONTENT_ANTI_AI_REPORTED_CHECK_IDS,
  ...CONTENT_ANTI_AI_REGRESSION_CHECK_IDS,
] as const;

export const CONTENT_ANTI_AI_REVIEW_GROUPS = [
  {
    checkIds: CONTENT_ANTI_AI_EXISTING_STRUCTURE_CHECK_IDS,
    groupId: "existing-structure-pass",
  },
  {
    checkIds: CONTENT_ANTI_AI_EXISTING_LANGUAGE_CHECK_IDS,
    groupId: "existing-language-pass",
  },
  { checkIds: CONTENT_ANTI_AI_REPORTED_CHECK_IDS, groupId: "reported-twelve" },
  {
    checkIds: CONTENT_ANTI_AI_REGRESSION_CHECK_IDS,
    groupId: "whole-article-regression",
  },
] as const;

export const contentAntiAiReviewCheckIdSchema = z.enum(CONTENT_ANTI_AI_CHECK_IDS);
export const contentAntiAiReviewCheckSchema = z
  .object({
    action: z.string().trim().min(4).max(500).optional(),
    checkId: contentAntiAiReviewCheckIdSchema,
    finding: z.string().trim().min(4).max(500),
    location: z.string().trim().min(1).max(300),
    status: z.enum(["block", "pass", "unverified"]),
  })
  .strict()
  .superRefine((check, context) => {
    if (check.status === "pass" && check.action !== undefined) {
      context.addIssue({
        code: "custom",
        message: "passing check must not prescribe a repair action",
        path: ["action"],
      });
    }
    if (check.status !== "pass" && check.action === undefined) {
      context.addIssue({
        code: "custom",
        message: "blocked or unverified check requires one repair action",
        path: ["action"],
      });
    }
  });

export const contentAntiAiReviewArtifactSchema = z
  .object({
    checklistVersion: z.literal(CONTENT_ANTI_AI_REVIEW_VERSION),
    checks: z.array(contentAntiAiReviewCheckSchema).length(CONTENT_ANTI_AI_CHECK_IDS.length),
    reviewedArticleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    verdict: z.enum(["block", "pass"]),
  })
  .strict()
  .superRefine((review, context) => {
    for (const [index, expected] of CONTENT_ANTI_AI_CHECK_IDS.entries()) {
      if (review.checks[index]?.checkId !== expected) {
        context.addIssue({
          code: "custom",
          message: `review check ${index + 1} must be ${expected}`,
          path: ["checks", index, "checkId"],
        });
      }
    }
    if (review.verdict === "pass") {
      for (const [index, check] of review.checks.entries()) {
        if (check.status !== "pass") {
          context.addIssue({
            code: "custom",
            message: "pass verdict requires every anti-AI and regression check to pass",
            path: ["checks", index, "status"],
          });
        }
      }
    }
  });

export const contentAntiAiReviewContractSchema = z
  .object({
    articleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    checklistVersion: z.literal(CONTENT_ANTI_AI_REVIEW_VERSION),
    groups: z
      .array(
        z
          .object({
            checkIds: z.array(contentAntiAiReviewCheckIdSchema).min(1),
            groupId: z.enum([
              "existing-structure-pass",
              "existing-language-pass",
              "reported-twelve",
              "whole-article-regression",
            ]),
          })
          .strict(),
      )
      .length(CONTENT_ANTI_AI_REVIEW_GROUPS.length),
    materials: z.lazy(() => contentArticleReviewMaterialsSchema),
    receipt: z
      .object({ path: z.string().trim().min(1).max(4_096), scaffold: z.literal("created") })
      .strict(),
    requiredReviewerMode: z.literal("independent-clean-context"),
  })
  .strict()
  .superRefine((contract, context) => {
    if (JSON.stringify(contract.groups) !== JSON.stringify(CONTENT_ANTI_AI_REVIEW_GROUPS)) {
      context.addIssue({
        code: "custom",
        message: "review groups must match the current checklist contract",
        path: ["groups"],
      });
    }
  });

export const CONTENT_ARTIFACT_KINDS = [
  "research",
  "brief",
  "outline",
  "article",
  "titles",
  "visual-plan",
  "quality-review",
  "delivery",
] as const;

export const contentArtifactKindSchema = z.enum(CONTENT_ARTIFACT_KINDS);

export const DXC_STAGE_SKILL_NAMES = [
  "dxc-research",
  "dxc-content-brief",
  "dxc-article-outline",
  "dxc-article-write",
  "dxc-title-write",
  "dxc-visual-plan",
  "dxc-content-review",
  "dxc-wechat-publisher",
] as const;

export const dxcStageSkillNameSchema = z.enum(DXC_STAGE_SKILL_NAMES);

export interface ContentStageDefinition {
  readonly inputs: {
    readonly optional: readonly (typeof CONTENT_ARTIFACT_KINDS)[number][];
    readonly required: readonly (typeof CONTENT_ARTIFACT_KINDS)[number][];
  };
  readonly output: (typeof CONTENT_ARTIFACT_KINDS)[number];
  readonly skill: (typeof DXC_STAGE_SKILL_NAMES)[number];
  readonly stage: (typeof CONTENT_ARTIFACT_KINDS)[number];
}

export const CONTENT_STAGE_DEFINITIONS = {
  article: {
    inputs: { optional: ["research", "brief", "outline"], required: [] },
    output: "article",
    skill: "dxc-article-write",
    stage: "article",
  },
  brief: {
    inputs: { optional: ["research"], required: [] },
    output: "brief",
    skill: "dxc-content-brief",
    stage: "brief",
  },
  delivery: {
    inputs: { optional: [], required: ["article", "titles", "visual-plan", "quality-review"] },
    output: "delivery",
    skill: "dxc-wechat-publisher",
    stage: "delivery",
  },
  outline: {
    inputs: { optional: ["research", "brief"], required: [] },
    output: "outline",
    skill: "dxc-article-outline",
    stage: "outline",
  },
  "quality-review": {
    inputs: {
      optional: ["research", "brief", "outline", "visual-plan"],
      required: ["article", "titles"],
    },
    output: "quality-review",
    skill: "dxc-content-review",
    stage: "quality-review",
  },
  research: {
    inputs: { optional: [], required: [] },
    output: "research",
    skill: "dxc-research",
    stage: "research",
  },
  titles: {
    inputs: { optional: ["brief"], required: ["article"] },
    output: "titles",
    skill: "dxc-title-write",
    stage: "titles",
  },
  "visual-plan": {
    inputs: { optional: ["research", "outline"], required: ["article", "titles"] },
    output: "visual-plan",
    skill: "dxc-visual-plan",
    stage: "visual-plan",
  },
} as const satisfies Record<(typeof CONTENT_ARTIFACT_KINDS)[number], ContentStageDefinition>;

export const contentWorkflowWorkItemIdSchema = z
  .string()
  .max(280)
  .regex(/^wi2_[A-Za-z0-9_-]{1,240}\.[a-f0-9]{32}$/u);
export const contentWorkflowChoiceIdSchema = z
  .string()
  .max(140)
  .regex(/^choice2_[A-Za-z0-9_-]{1,96}\.[a-f0-9]{32}$/u);
export const contentWorkflowSectionIdSchema = z
  .string()
  .regex(/^(?:sec_[0-9]{2}_[a-f0-9]{8}|sec2_[a-f0-9]{12})$/u);
export const contentWorkflowAssetIdSchema = z.enum([
  "cover",
  ...Array.from({ length: 20 }, (_, index) => `inline-${String(index + 1).padStart(2, "0")}`),
]);

export const contentWorkflowChoiceSchema = z
  .object({
    choiceId: contentWorkflowChoiceIdSchema,
    label: z.string().trim().min(1).max(640),
    requiresConfirmation: z.literal(true).optional(),
  })
  .strict();

export const CONTENT_WORKFLOW_COVER_ASPECT_RATIO = 2.35;
export const CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL = "2.35:1" as const;
export const CONTENT_WORKFLOW_COVER_ASPECT_RATIO_TOLERANCE = 0.01;
export const CONTENT_WORKFLOW_COVER_RECOMMENDED_DIMENSIONS = {
  height: 800,
  width: 1_880,
} as const;
export const CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH = 20 / 47;
export const CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X = 27 / 47;
export const CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA = {
  height: 1,
  width: CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH,
  x: 27 / 94,
  y: 0,
} as const;

const contentWorkflowCoverRecommendedDimensionsSchema = z
  .object({
    height: z.literal(CONTENT_WORKFLOW_COVER_RECOMMENDED_DIMENSIONS.height),
    width: z.literal(CONTENT_WORKFLOW_COVER_RECOMMENDED_DIMENSIONS.width),
  })
  .strict();

const contentWorkflowCoverSafeAreaSchema = z
  .object({
    height: z.literal(1),
    width: z.literal(CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH),
    x: z.number().min(0).max(CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X),
    y: z.literal(0),
  })
  .strict();

const contentWorkflowCoverSquareCropSchema = z.discriminatedUnion("mode", [
  z
    .object({
      fallback: z.literal("center"),
      mode: z.literal("auto"),
      strategy: z.literal("attention"),
    })
    .strict(),
  z
    .object({
      mode: z.literal("preset"),
      preset: z.enum(["left", "center", "right"]),
      safeArea: contentWorkflowCoverSafeAreaSchema,
    })
    .strict()
    .superRefine((value, context) => {
      const expectedX =
        value.preset === "left"
          ? 0
          : value.preset === "right"
            ? CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X
            : CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA.x;
      if (value.safeArea.x !== expectedX) {
        context.addIssue({
          code: "custom",
          message: "preset safe area does not match its horizontal position",
          path: ["safeArea", "x"],
        });
      }
    }),
  z
    .object({
      mode: z.literal("custom"),
      safeArea: contentWorkflowCoverSafeAreaSchema,
    })
    .strict(),
]);

export const contentWorkflowAssetAssignmentSchema = z.discriminatedUnion("role", [
  z
    .object({
      assetId: z.literal("cover"),
      crop1To1: contentWorkflowCoverSquareCropSchema,
      outputMediaType: z.literal("image/png"),
      path: z.string().trim().min(1).max(4_096),
      recommendedDimensions: contentWorkflowCoverRecommendedDimensionsSchema,
      requiredAspectRatio: z.literal(CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL),
      role: z.literal("cover"),
    })
    .strict(),
  z
    .object({
      assetId: contentWorkflowAssetIdSchema.exclude(["cover"]),
      outputMediaType: z.literal("image/png"),
      path: z.string().trim().min(1).max(4_096),
      role: z.literal("inline"),
      sectionId: contentWorkflowSectionIdSchema,
    })
    .strict(),
]);

export const articleWechatTargetSchema = z
  .object({
    accountId: z.uuid(),
    bindingVersion: z.uuid(),
    context: z.string().regex(/^[a-f0-9]{64}$/u),
    displayName: z.string().min(1),
    accountType: z.string().min(1),
  })
  .strict();
export type ArticleWechatTarget = z.infer<typeof articleWechatTargetSchema>;
export const contentWorkflowNextActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run-stage") }).strict(),
  z
    .object({
      reviewContract: contentAntiAiReviewContractSchema,
      type: z.literal("review-article"),
    })
    .strict(),
  z
    .object({
      assets: z.array(contentWorkflowAssetAssignmentSchema).min(1).max(21),
      type: z.literal("generate-assets"),
    })
    .strict(),
  z
    .object({
      presentation: z
        .object({ path: z.string().trim().min(1).max(4_096), type: z.literal("artifact") })
        .strict(),
      preview: z
        .object({ path: z.string().trim().min(1).max(4_096), type: z.literal("local-preview") })
        .strict()
        .optional(),
      type: z.literal("confirm-stage"),
    })
    .strict(),
  z
    .object({
      choices: z.array(contentWorkflowChoiceSchema).min(1),
      purpose: z.enum(["wechat-account", "wechat-delivery-operation"]),
      type: z.literal("select-choice"),
    })
    .strict(),
  z
    .object({
      choices: z.array(contentWorkflowChoiceSchema).min(1).max(7),
      purpose: z.literal("revision-stage"),
      type: z.literal("select-revision"),
    })
    .strict(),
  z.object({ type: z.literal("preview") }).strict(),
  z
    .object({
      expiresAt: z.iso.datetime(),
      type: z.literal("confirm-delivery"),
      choices: z.array(contentWorkflowChoiceSchema).optional(),
      confirmationLabel: z.string().min(1).optional(),
      target: z
        .object({
          accountDisplayName: z.string().min(1),
          articleTitle: z.string().min(1),
          operation: z.enum(["CREATE", "UPDATE"]),
          draftLabel: z.string().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      choices: z.array(contentWorkflowChoiceSchema).min(1),
      target: z
        .object({
          accountDisplayName: z.string().trim().min(1).max(256),
          articleTitle: z.string().trim().min(1).max(64),
        })
        .strict()
        .optional(),
      type: z.literal("manage-draft"),
      warning: z.string().trim().min(1).max(300),
    })
    .strict(),
  z
    .object({
      items: z
        .array(z.object({ label: z.string().trim().min(1).max(300) }).strict())
        .min(1)
        .max(20),
      type: z.literal("confirm-knowledge-repair"),
    })
    .strict(),
  z.object({ type: z.literal("completed") }).strict(),
]);

export const contentWorkflowInputResourceSchema = z.discriminatedUnion("availability", [
  z.object({ availability: z.literal("missing") }).strict(),
  z
    .object({
      availability: z.literal("present"),
      path: z.string().trim().min(1).max(4_096),
    })
    .strict(),
]);

export const contentWorkflowResourcesSchema = z
  .object({
    inputs: z.record(z.string(), contentWorkflowInputResourceSchema),
    output: z
      .object({
        path: z.string().trim().min(1).max(4_096),
        scaffold: z.enum(["created", "existing", "not-applicable"]),
      })
      .strict(),
  })
  .strict();

export const contentWorkflowConstraintsSchema = z
  .object({
    authorMaxCharacters: z.number().int().positive().optional(),
    coverMaxBytes: z.number().int().positive().optional(),
    digestMaxCharacters: z.number().int().positive().optional(),
    inlineImageMaxBytes: z.number().int().positive().optional(),
    inlineImageMaxCount: z.number().int().positive().optional(),
    supportedImageTypes: z.array(z.enum(["image/jpeg", "image/png"])).optional(),
    titleMaxCharacters: z.number().int().positive().optional(),
  })
  .strict();

export const contentWorkflowSectionSchema = z
  .object({
    heading: z.string().trim().min(1).max(300),
    sectionId: contentWorkflowSectionIdSchema,
  })
  .strict();

export const contentWorkflowProjectSummarySchema = z
  .object({
    projectId: z.uuid(),
    title: z.string().trim().min(1).max(160),
  })
  .strict();

export const contentWorkflowProfileContextSchema = z
  .object({
    contentValuePromise: z.string().trim().min(1).max(500),
    coreValues: z.string().trim().min(1).max(500).optional(),
    creatorRole: z.string().trim().min(1).max(120),
    displayName: z.string().trim().min(1).max(120),
    penName: z.string().trim().min(1).max(120).optional(),
    pointOfView: z.string().trim().min(1).max(120).optional(),
    primaryDomains: z.array(z.string().trim().min(1).max(120)).min(1).max(5),
    redLines: z.string().trim().min(1).max(500).optional(),
    targetAudience: z.string().trim().min(1).max(500),
    titlePreferences: z.string().trim().min(1).max(500).optional(),
    visualPreferences: z.string().trim().min(1).max(500).optional(),
    writingVoice: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const CONTENT_MEMORY_KINDS = [
  "audience-change",
  "brand-context",
  "business-context",
  "expression",
  "judgment",
  "principle",
  "temporary-campaign",
  "writing-preference",
] as const;

export const contentMemoryKindSchema = z.enum(CONTENT_MEMORY_KINDS);
export const contentMemoryScopeSchema = z.enum(["global", "project"]);
export const CONTENT_MEMORY_APPLICATION_MODES = ["enforce", "guide", "suggest"] as const;
export const CONTENT_MEMORY_ACTIVE_LIMIT = 100;
export const contentMemoryApplicationModeSchema = z.enum(CONTENT_MEMORY_APPLICATION_MODES);

export const contentWorkflowMemoryContextSchema = z
  .object({
    applicationMode: contentMemoryApplicationModeSchema.default("guide"),
    content: z.string().trim().min(1).max(500),
    expiresAt: z.iso.datetime().optional(),
    id: z.uuid(),
    kind: contentMemoryKindSchema,
  })
  .strict();

export const contentWorkflowAdoptedKnowledgeSchema = z.discriminatedUnion("sourceType", [
  z
    .object({
      heading: z.string().trim().min(1).max(300).nullable(),
      knowledgeRef: z.string().regex(/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u),
      label: z.string().trim().min(1).max(300),
      snippet: z.string().trim().min(1).max(420),
      sourceType: z.literal("history-article"),
    })
    .strict(),
  z
    .object({
      attribution: z.string().trim().min(1).max(300).nullable(),
      knowledgeRef: z.string().regex(/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u),
      label: z.string().trim().min(1).max(300),
      snippet: z.string().trim().min(1).max(420),
      sourceType: z.literal("quote"),
      verbatimUse: z.enum(["original", "needs-verification", "permitted"]),
    })
    .strict(),
]);

export const contentWorkflowRecalledKnowledgeSchema = z
  .object({
    heading: z.string().trim().min(1).max(300).nullable(),
    knowledgeRef: z.string().regex(/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u),
    snippet: z.string().trim().min(1).max(420),
    sourceLabel: z.string().trim().min(1).max(255),
    title: z.string().trim().min(1).max(300),
  })
  .strict();

export const contentWorkflowContextSchema = z
  .object({
    adoptedKnowledge: z.array(contentWorkflowAdoptedKnowledgeSchema).max(20),
    knowledgeRecallStatus: z.enum(["limited", "ready"]).optional(),
    memories: z.array(contentWorkflowMemoryContextSchema).max(CONTENT_MEMORY_ACTIVE_LIMIT),
    profile: contentWorkflowProfileContextSchema.nullable(),
    recalledKnowledge: z.array(contentWorkflowRecalledKnowledgeSchema).max(12).optional(),
  })
  .strict();

export const contentArticleReviewMaterialsSchema = z
  .object({
    context: contentWorkflowContextSchema,
    resources: contentWorkflowResourcesSchema,
  })
  .strict()
  .superRefine((materials, context) => {
    for (const kind of CONTENT_STAGE_DEFINITIONS.article.inputs.optional) {
      if (materials.resources.inputs[kind] === undefined) {
        context.addIssue({
          code: "custom",
          message: "article review requires explicit availability for every named article input",
          path: ["resources", "inputs", kind],
        });
      }
    }
  });

export const contentAuthorSignalCandidateSchema = z
  .object({
    candidateId: z.string().regex(/^asc1_[a-f0-9]{32}$/u),
    knowledgeEvidence: z
      .array(
        z
          .object({
            knowledgeRef: z.string().regex(/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u),
            snippet: z.string().trim().min(1).max(420),
            title: z.string().trim().min(1).max(300),
          })
          .strict(),
      )
      .max(3),
    projectIds: z.array(z.uuid()).min(2).max(100),
    semanticStatus: z.enum(["limited", "ready"]),
    signalIds: z.array(z.uuid()).min(2).max(100),
    summaries: z.array(z.string().trim().min(1).max(500)).min(2).max(100),
  })
  .strict();

export const contentWorkflowWorkItemSchema = z
  .object({
    constraints: contentWorkflowConstraintsSchema.optional(),
    context: contentWorkflowContextSchema.optional(),
    nextAction: contentWorkflowNextActionSchema,
    resources: contentWorkflowResourcesSchema.optional(),
    sections: z.array(contentWorkflowSectionSchema).max(100).optional(),
    skill: dxcStageSkillNameSchema,
    stage: contentArtifactKindSchema,
    workItemId: contentWorkflowWorkItemIdSchema,
  })
  .strict()
  .superRefine((workItem, context) => {
    if (
      workItem.stage === "visual-plan" &&
      workItem.nextAction.type === "confirm-stage" &&
      workItem.nextAction.preview === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "visual-plan confirmation requires a local preview",
        path: ["nextAction", "preview"],
      });
    }
  });

export const contentWorkflowNextResultSchema = z
  .object({
    command: z.literal("workflow.next"),
    data: z
      .object({
        learning: z
          .object({
            authorSignals: z.enum(["disabled", "not-due", "review-due"]),
            candidate: contentAuthorSignalCandidateSchema.nullable(),
            knowledge: z.enum(["indexed", "pending", "unchanged"]),
            semantic: z.enum(["pending", "ready"]),
          })
          .strict()
          .optional(),
        project: contentWorkflowProjectSummarySchema,
        workItem: contentWorkflowWorkItemSchema,
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

function isPortableRelativePath(value: string): boolean {
  if (value.startsWith("/") || value.includes("\\") || /[:*?"<>|\0]/u.test(value)) {
    return false;
  }
  return value
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export const portableRelativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(isPortableRelativePath, "path must stay inside the project directory");

export const contentProjectArtifactPathsSchema = z
  .object({
    article: portableRelativePathSchema,
    brief: portableRelativePathSchema,
    delivery: portableRelativePathSchema,
    outline: portableRelativePathSchema,
    "quality-review": portableRelativePathSchema,
    research: portableRelativePathSchema,
    titles: portableRelativePathSchema,
    "visual-plan": portableRelativePathSchema,
  })
  .strict();

export const contentProjectManifestSchema = z
  .object({
    artifacts: contentProjectArtifactPathsSchema,
    assetsDirectory: portableRelativePathSchema,
    // Persisted 0.1.x projects may contain this field. New projects do not create checkpoints.
    checkpointsDirectory: portableRelativePathSchema.optional(),
    createdAt: z.iso.datetime(),
    projectId: z.uuid(),
    schemaVersion: z.literal("1"),
    title: z.string().trim().min(1).max(160),
    workflowId: z.literal(CONTENT_WORKFLOW_ID),
  })
  .strict();

export const contentProjectIndexEntrySchema = z
  .object({
    directory: z.string().trim().min(1).max(4_096),
    projectId: z.uuid(),
    title: z.string().trim().min(1).max(160),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const contentProjectIndexSchema = z
  .object({
    projects: z.array(contentProjectIndexEntrySchema).max(1_000),
    schemaVersion: z.literal("1"),
  })
  .strict();

export const contentProfileAnswerSchema = z
  .object({
    note: z.string().trim().max(500).optional(),
    questionId: z.string().regex(/^[a-z][a-z0-9.-]{1,63}$/u),
    selectedOptionIds: z
      .array(z.string().regex(/^[a-z][a-z0-9._-]{1,95}$/u))
      .max(8)
      .default([]),
    text: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((answer) => answer.selectedOptionIds.length > 0 || answer.text !== undefined, {
    message: "profile answer requires choices or text",
  });

export const contentConfirmationPolicySchema = z.enum([
  "guided",
  "review-every-stage",
  "auto-until-delivery",
]);

const currentProfileUserSchema = z
  .object({
    confirmationPolicy: contentConfirmationPolicySchema.default("guided"),
    contentValuePromise: z.string().trim().min(1).max(500),
    coreValues: z.string().trim().min(1).max(500).optional(),
    creatorRole: z.string().trim().min(1).max(120),
    displayName: z.string().trim().min(1).max(120),
    historyDirectory: z.string().trim().min(1).max(4_096).optional(),
    penName: z.string().trim().min(1).max(120).optional(),
    pointOfView: z.string().trim().min(1).max(120).optional(),
    primaryDomains: z.array(z.string().trim().min(1).max(120)).min(1).max(5),
    primaryPlatform: z.literal("wechat-official-account"),
    publishingCadence: z.string().trim().min(1).max(120).optional(),
    redLines: z.string().trim().min(1).max(500).optional(),
    targetAudience: z.string().trim().min(1).max(500),
    titlePreferences: z.string().trim().min(1).max(500).optional(),
    visualPreferences: z.string().trim().min(1).max(500).optional(),
    writingVoice: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

// This field is accepted only while reading persisted 0.1.x profiles. Image generation itself
// no longer needs a separate authorization policy; adopting generated images is governed by the
// current confirmationPolicy instead.
const storedProfileUserSchema = currentProfileUserSchema.extend({
  visualGenerationAuthorization: z
    .object({
      maxImagesPerRun: z.number().int().min(1).max(20),
      mode: z.literal("auto-within-limit"),
    })
    .strict()
    .optional(),
});

export const contentAuthorLearningPreferenceSchema = z
  .object({
    enabled: z.boolean(),
    enabledAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .refine((preference) => !preference.enabled || preference.enabledAt !== undefined, {
    message: "enabled author learning requires enabledAt",
    path: ["enabledAt"],
  });

export const contentProfileUserMemorySchema = storedProfileUserSchema;

export const contentProfileInputSchema = z
  .object({
    answers: z.array(contentProfileAnswerSchema).max(32).default([]),
    questionnaireVersion: z.literal(CONTENT_PROFILE_QUESTIONNAIRE_VERSION),
    user: currentProfileUserSchema,
  })
  .strict();

export const contentProfileSchema = z
  .object({
    answers: z.array(contentProfileAnswerSchema).max(32),
    authorLearning: contentAuthorLearningPreferenceSchema.optional(),
    createdAt: z.iso.datetime(),
    profileId: z.uuid(),
    questionnaireVersion: z.literal(CONTENT_PROFILE_QUESTIONNAIRE_VERSION),
    schemaVersion: z.literal("1"),
    updatedAt: z.iso.datetime(),
    user: storedProfileUserSchema,
  })
  .strict();

export const contentProfileViewSchema = currentProfileUserSchema
  .omit({ confirmationPolicy: true, historyDirectory: true, primaryPlatform: true })
  .extend({
    confirmation: z
      .object({
        label: z.enum(["关键内容节点确认", "每个内容阶段都展示并等待确认", "自动推进到交付前确认"]),
        reviewEveryStage: z.boolean(),
      })
      .strict(),
  })
  .strict();

const contentProfileResultDataSchema = z.object({ profile: contentProfileViewSchema }).strict();

export const contentProfileStatusResultSchema = z
  .object({
    command: z.literal("profile.status"),
    data: z.discriminatedUnion("configured", [
      z
        .object({
          configured: z.literal(false),
        })
        .strict(),
      contentProfileResultDataSchema.extend({ configured: z.literal(true) }).strict(),
    ]),
    ok: z.literal(true),
  })
  .strict();

export const contentProfileSessionIdSchema = z.uuid();
export const CONTENT_PROFILE_FIELDS = [
  "all",
  "confirmation-policy",
  "content-value-promise",
  "core-values",
  "creator-role",
  "display-name",
  "pen-name",
  "point-of-view",
  "primary-domains",
  "publishing-cadence",
  "red-lines",
  "target-audience",
  "title-preferences",
  "visual-preferences",
  "writing-voice",
] as const;
export const contentProfileFieldSchema = z.enum(CONTENT_PROFILE_FIELDS);
export const contentProfileQuestionSchema = z
  .object({
    choices: z
      .array(
        z
          .object({
            choiceId: z.string().regex(/^profile_[a-z0-9.-]+$/u),
            label: z.string().trim().min(1).max(120),
          })
          .strict(),
      )
      .max(12),
    inputType: z.enum(["multi-choice", "single-choice", "text"]),
    field: contentProfileFieldSchema.exclude(["all"]),
    prompt: z.string().trim().min(1).max(500),
    questionId: z.string().regex(/^[a-z][a-z0-9.-]{1,63}$/u),
  })
  .strict();

export const contentProfileSessionResultSchema = z
  .object({
    command: z.enum(["profile.answer", "profile.begin"]),
    data: z.discriminatedUnion("status", [
      z
        .object({
          profileSessionId: contentProfileSessionIdSchema,
          question: contentProfileQuestionSchema,
          status: z.literal("question"),
        })
        .strict(),
      z
        .object({
          profile: contentProfileViewSchema,
          status: z.literal("completed"),
        })
        .strict(),
    ]),
    ok: z.literal(true),
  })
  .strict();

export const contentProfileCommandSchema = z.enum([
  "profile.answer",
  "profile.begin",
  "profile.status",
]);

export const contentProfileErrorResultSchema = z
  .object({
    command: contentProfileCommandSchema,
    error: z
      .object({
        actual: z.string().trim().min(1).optional(),
        candidates: z.array(z.string().trim().min(1)).max(32).optional(),
        code: z.enum([
          "DXC_COMMAND_FAILED",
          "DXC_PROFILE_BUSY",
          "DXC_PROFILE_INPUT_INVALID",
          "DXC_PROFILE_INVALID",
          "DXC_PROFILE_IO_FAILED",
          "DXC_PROFILE_SESSION_EXPIRED",
        ]),
        expected: z.string().trim().min(1).optional(),
        field: z.string().trim().min(1).optional(),
        message: z.string().trim().min(1),
        recovery: z.string().trim().min(1),
        retryable: z.boolean(),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

const contentMemoryFieldsSchema = z
  .object({
    applicationMode: contentMemoryApplicationModeSchema.default("guide"),
    content: z.string().trim().min(1).max(500),
    expiresAt: z.iso.datetime().optional(),
    kind: contentMemoryKindSchema,
  })
  .strict();

export const contentMemoryInputSchema = contentMemoryFieldsSchema
  .extend({ scope: z.literal("global").default("global") })
  .strict()
  .refine((input) => input.kind !== "temporary-campaign" || input.expiresAt !== undefined, {
    message: "temporary campaign memory requires an expiry time",
  });

const storedContentMemoryInputSchema = contentMemoryFieldsSchema.extend({
  applicationMode: contentMemoryApplicationModeSchema.default("guide"),
  scope: contentMemoryScopeSchema,
});

export const contentMemoryRecordSchema = storedContentMemoryInputSchema.and(
  z
    .object({
      createdAt: z.iso.datetime(),
      id: z.uuid(),
      promotionSourceId: z.string().trim().min(1).max(160).optional(),
      source: z.enum(["legacy-migrated", "quote-migrated", "signal-promoted", "user-stated"]),
      status: z.enum(["active", "archived", "expired"]),
      updatedAt: z.iso.datetime(),
    })
    .strict(),
);

export const contentMemoryStoreSchema = z
  .object({
    memories: z.array(contentMemoryRecordSchema).max(CONTENT_MEMORY_ACTIVE_LIMIT),
    schemaVersion: z.literal("1"),
  })
  .strict();

export const contentMemoryViewSchema = contentMemoryFieldsSchema
  .extend({
    applicationMode: contentMemoryApplicationModeSchema,
    id: z.uuid(),
    semanticIndexed: z.boolean(),
  })
  .strict();

const contentMemoryResultDataSchema = z
  .object({
    memories: z.array(contentMemoryViewSchema),
  })
  .strict();

export const contentMemoryAddResultSchema = z
  .object({
    command: z.literal("memory.add"),
    data: contentMemoryResultDataSchema.extend({ memory: contentMemoryViewSchema }),
    ok: z.literal(true),
  })
  .strict();

export const contentMemoryArchiveResultSchema = z
  .object({
    command: z.literal("memory.archive"),
    data: contentMemoryResultDataSchema.extend({
      memory: contentMemoryViewSchema,
      outcome: z.enum(["archived", "already-archived", "already-inactive"]),
    }),
    ok: z.literal(true),
  })
  .strict();

export const contentMemoryCorrectResultSchema = z
  .object({
    command: z.literal("memory.correct"),
    data: contentMemoryResultDataSchema.extend({
      archivedMemory: contentMemoryViewSchema,
      memory: contentMemoryViewSchema,
    }),
    ok: z.literal(true),
  })
  .strict();

export const contentMemoryListResultSchema = z
  .object({
    command: z.literal("memory.list"),
    data: contentMemoryResultDataSchema,
    ok: z.literal(true),
  })
  .strict();

export const contentMemorySearchItemSchema = contentMemoryViewSchema
  .extend({
    lanes: z
      .array(z.enum(["lexical", "semantic"]))
      .min(1)
      .max(2),
  })
  .strict();

export const contentMemorySearchResultSchema = z
  .object({
    command: z.literal("memory.search"),
    data: z
      .object({
        enforced: z.array(contentMemoryViewSchema).max(CONTENT_MEMORY_ACTIVE_LIMIT),
        query: z.string().trim().min(1).max(500),
        results: z.array(contentMemorySearchItemSchema).max(20),
        semanticStatus: z.enum(["ready", "limited"]),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMemoryCommandSchema = z.enum([
  "memory.add",
  "memory.archive",
  "memory.correct",
  "memory.learning.disable",
  "memory.learning.enable",
  "memory.learning.status",
  "memory.list",
  "memory.reindex",
  "memory.search",
  "memory.signals.candidates",
  "memory.signals.discard",
  "memory.signals.list",
  "memory.signals.promote",
  "memory.signals.record",
]);

export const contentMemoryErrorResultSchema = z
  .object({
    command: contentMemoryCommandSchema,
    error: z
      .object({
        code: z.enum([
          "DXC_COMMAND_FAILED",
          "DXC_MEMORY_BUSY",
          "DXC_MEMORY_INPUT_INVALID",
          "DXC_MEMORY_INVALID",
          "DXC_MEMORY_IO_FAILED",
          "DXC_MEMORY_MODEL_FAILED",
          "DXC_MEMORY_NOT_FOUND",
        ]),
        actual: z.string().trim().min(1).optional(),
        candidates: z.array(z.string().trim().min(1)).max(32).optional(),
        expected: z.string().trim().min(1).optional(),
        field: z.string().trim().min(1).optional(),
        message: z.string().trim().min(1),
        recovery: z.string().trim().min(1),
        retryable: z.boolean(),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

export const contentProjectListItemSchema = z
  .object({
    availability: z.discriminatedUnion("available", [
      z.object({ available: z.literal(true) }).strict(),
      z
        .object({
          available: z.literal(false),
          reason: z.enum(["project-directory-missing", "project-invalid", "project-unreadable"]),
          recovery: z.literal("请用户确认项目的新位置后重新进入该项目。"),
        })
        .strict(),
    ]),
    done: z.boolean(),
    projectId: z.uuid(),
    step: contentArtifactKindSchema.nullable(),
    title: z.string().trim().min(1).max(160),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const contentProjectListResultSchema = z
  .object({
    command: z.literal("project.list"),
    data: z.object({ projects: z.array(contentProjectListItemSchema).max(1_000) }).strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentProjectRelinkResultSchema = z
  .object({
    command: z.literal("project.relink"),
    data: z
      .object({
        projectId: z.uuid(),
        title: z.string().trim().min(1).max(160),
        updatedAt: z.iso.datetime(),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentProjectCommandSchema = z.enum(["project.list", "project.relink"]);

export const contentProjectErrorResultSchema = z
  .object({
    command: contentProjectCommandSchema,
    error: z
      .object({
        actual: z.string().trim().min(1).optional(),
        candidates: z.array(z.string().trim().min(1)).max(32).optional(),
        code: z.enum([
          "DXC_COMMAND_FAILED",
          "DXC_PROJECT_BUSY",
          "DXC_PROJECT_EXISTS",
          "DXC_PROJECT_INVALID",
          "DXC_PROJECT_IO_FAILED",
          "DXC_PROJECT_NOT_FOUND",
        ]),
        expected: z.string().trim().min(1).optional(),
        field: z.string().trim().min(1).optional(),
        message: z.string().trim().min(1),
        recovery: z.string().trim().min(1),
        retryable: z.boolean(),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

export const contentWorkflowCommandSchema = z.enum([
  "workflow.advance",
  "workflow.inspect",
  "workflow.next",
  "workflow.refresh-context",
  "workflow.start",
]);

export const CONTENT_FILE_ENTRY_OPTIONS = [
  { value: "prepare-draft", label: "准备公众号草稿" },
  { value: "article", label: "修改正文" },
  { value: "titles", label: "拟定标题" },
  { value: "visual-plan", label: "制作配图" },
  { value: "quality-review", label: "审校文章" },
  { value: "research", label: "作为参考材料重新创作" },
] as const;

export const contentWorkflowInspectResultSchema = z
  .object({
    command: z.literal("workflow.inspect"),
    ok: z.literal(true),
    data: z
      .object({
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        format: z.enum(["markdown", "text", "docx"]),
        title: z.string(),
        author: z.string(),
        digest: z.string(),
        content: z.string(),
        imageCount: z.number().int().nonnegative(),
        missingFields: z.array(z.literal("author")),
        entryOptions: z.array(
          z
            .object({
              value: z.enum([
                "prepare-draft",
                "article",
                "titles",
                "visual-plan",
                "quality-review",
                "research",
              ]),
              label: z.string().min(1),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();

export type ContentWorkflowInspectResult = z.infer<typeof contentWorkflowInspectResultSchema>;

export const CONTENT_WORKFLOW_ACTIVE_OPERATIONS = [
  "workflow-operation",
  "starting-workflow",
  "advancing-stage",
  "generating-assets",
  "confirming-stage",
  "selecting-revision",
  "repairing-knowledge",
  "generating-preview",
  "delivering-draft",
  "managing-draft",
] as const;

export const contentWorkflowActiveOperationSchema = z.enum(CONTENT_WORKFLOW_ACTIVE_OPERATIONS);

export const CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_MESSAGE =
  "无法用当前项目引用进入内容工作流。";
export const CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_RECOVERY =
  "重新读取项目总览，并重新选择其中当前可继续的文章。";

export const CONTENT_WORKFLOW_LOCAL_ERROR_CODES = [
  "DXC_API_BASE_URL_INVALID",
  "DXC_API_REQUEST_FAILED",
  "DXC_API_RESPONSE_INVALID",
  "DXC_COMMAND_FAILED",
  "DXC_DEVICE_IDENTITY_INVALID",
  "DXC_DEVICE_IDENTITY_MISSING",
  "DXC_DEVICE_IDENTITY_READ_FAILED",
  "DXC_DEVICE_REFRESH_CONTEXT_MISSING",
  "DXC_DEVICE_SESSION_TOKEN_MISSING",
  "DXC_DRAFT_CONFIRMATION_REQUIRED",
  "DXC_DRAFT_DELETE_CONFIRMATION_REQUIRED",
  "DXC_DELIVERY_UNRESOLVED",
  "DXC_DRAFT_RETRY_NOT_SAFE",
  "DXC_PUBLISHING_ACCOUNT_UNAVAILABLE",
  "DXC_PUBLISHING_ARTICLE_INVALID",
  "DXC_PUBLISHING_ASSETS_DIRECTORY_INVALID",
  "DXC_PUBLISHING_AUTHOR_TOO_LONG",
  "DXC_PUBLISHING_CLOUD_PREFLIGHT_FAILED",
  "DXC_PUBLISHING_COVER_REQUIRED",
  "DXC_PUBLISHING_COVER_TOO_LARGE",
  "DXC_PUBLISHING_DIGEST_TOO_LONG",
  "DXC_PUBLISHING_INLINE_ASSETS_MISMATCH",
  "DXC_PUBLISHING_INLINE_IMAGE_TOO_LARGE",
  "DXC_PUBLISHING_INPUT_INVALID",
  "DXC_PUBLISHING_INPUT_TYPE_UNSUPPORTED",
  "DXC_PUBLISHING_IMAGE_ALPHA_LOST",
  "DXC_PUBLISHING_IMAGE_OPTIMIZATION_CONFLICT",
  "DXC_PUBLISHING_IMAGE_OPTIMIZATION_FAILED",
  "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
  "DXC_PUBLISHING_IMAGE_OPTIMIZATION_LIMIT_UNREACHABLE",
  "DXC_PUBLISHING_LOCAL_PREVIEW_ASSET_MISMATCH",
  "DXC_PUBLISHING_LOCAL_PREVIEW_OUTPUT_CONFLICT",
  "DXC_PUBLISHING_LOCAL_PREVIEW_TOO_LARGE",
  "DXC_PUBLISHING_LOCAL_PREVIEW_WRITE_FAILED",
  "DXC_PUBLISHING_PREFLIGHT_FAILED",
  "DXC_PUBLISHING_TEMPLATE_HINT_MISMATCH",
  "DXC_PUBLISHING_TITLE_TOO_LONG",
  "DXC_PUBLISHING_TOO_MANY_INLINE_IMAGES",
  "DXC_PUBLISHING_UPLOAD_URL_INVALID",
  "DXC_PUBLISHING_VISUAL_ANCHOR_INVALID",
  "DXC_PUBLISHING_VISUAL_ASSET_MISSING",
  "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
  "DXC_PUBLISHING_VISUAL_PLAN_YAML_INVALID",
  "DXC_WECHAT_NOT_CONNECTED",
  "DXC_WECHAT_SESSION_INVALID",
  "DXC_WECHAT_SESSION_SERVER_MISMATCH",
  "DXC_WORKFLOW_ARTICLE_FIELD_INVALID",
  "DXC_WORKFLOW_ARTICLE_FRONTMATTER_INVALID",
  "DXC_WORKFLOW_ARTICLE_REVIEW_BLOCKED",
  "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
  "DXC_WORKFLOW_ARTICLE_REVIEW_STALE",
  "DXC_WORKFLOW_ARTIFACT_INVALID",
  "DXC_WORKFLOW_ARTIFACT_BUSY",
  "DXC_WORKFLOW_ARTIFACT_MISSING",
  "DXC_WORKFLOW_CONFIRMATION_REQUIRED",
  "DXC_WORKFLOW_DELIVERY_REQUIRED",
  "DXC_WORKFLOW_DELIVERY_STATE_INVALID",
  "DXC_WORKFLOW_INPUT_INVALID",
  "DXC_WORKFLOW_INPUT_MISSING",
  "DXC_WORKFLOW_IO_FAILED",
  "DXC_WORKFLOW_PREVIEW_REQUIRED",
  "DXC_WORKFLOW_PROJECT_REFERENCE_INVALID",
  "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
  "DXC_WORKFLOW_STATE_INVALID",
  "DXC_WORKFLOW_STEP_INVALID",
  "DXC_WORKFLOW_TITLE_FIELD_INVALID",
  "DXC_WORKFLOW_TITLE_REQUIRED",
  "DXC_WORK_ITEM_INVALID",
] as const;

const contentWorkflowFailureBaseSchema = z.object({
  actual: z.string().trim().min(1).optional(),
  allowed: z.array(z.string().trim().min(1)).max(100).optional(),
  candidates: z.array(z.string().trim().min(1)).max(100).optional(),
  details: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])).optional(),
  errorCodes: z.array(z.string().trim().min(1)).min(1).max(100).optional(),
  expected: z.string().trim().min(1).optional(),
  field: z.string().trim().min(1).optional(),
  fields: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])).optional(),
  message: z.string().trim().min(1),
  recovery: z.string().trim().min(1),
  retryable: z.boolean(),
});

const contentWorkflowServerErrorCodeSchema = z
  .string()
  .regex(
    /^(?:ASSET|COVER|DEVICE|IDEMPOTENCY|INLINE|PUBLISHING|SNAPSHOT|WECHAT|WORKER)_[A-Z0-9_]+$/u,
  );

const contentWorkflowBusyDetailsSchema = z
  .object({
    activeOperation: contentWorkflowActiveOperationSchema,
    activeSince: z.iso.datetime(),
    invocationId: z.uuid().optional(),
  })
  .strict();

export const contentWorkflowFailureSchema = z.union([
  contentWorkflowFailureBaseSchema
    .extend({
      code: z.literal("DXC_WORK_ITEM_STALE"),
      expected: contentWorkflowWorkItemIdSchema,
      field: z.literal("workItemId"),
      retryable: z.literal(false),
    })
    .strict(),
  contentWorkflowFailureBaseSchema
    .extend({
      code: z.literal("DXC_WORKFLOW_BUSY"),
      details: contentWorkflowBusyDetailsSchema,
      reason: z.literal("active-operation"),
      retryAllowed: z.literal(false),
      retryable: z.literal(false),
    })
    .strict(),
  contentWorkflowFailureBaseSchema
    .extend({
      code: z.literal("DXC_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE"),
      field: z.literal("project"),
      message: z.literal(CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_MESSAGE),
      recovery: z.literal(CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_RECOVERY),
      retryable: z.literal(false),
    })
    .strict(),
  contentWorkflowFailureBaseSchema
    .extend({
      code: z.union([
        z.enum(CONTENT_WORKFLOW_LOCAL_ERROR_CODES),
        contentProjectErrorResultSchema.shape.error.shape.code.exclude(["DXC_PROJECT_NOT_FOUND"]),
        contentWorkflowServerErrorCodeSchema,
      ]),
    })
    .strict(),
]);

export const contentWorkflowErrorResultSchema = z
  .object({
    command: contentWorkflowCommandSchema,
    error: contentWorkflowFailureSchema,
    ok: z.literal(false),
  })
  .strict();

export type ContentArtifactKind = z.infer<typeof contentArtifactKindSchema>;
export type ContentAntiAiReviewArtifact = z.infer<typeof contentAntiAiReviewArtifactSchema>;
export type ContentAntiAiReviewContract = z.infer<typeof contentAntiAiReviewContractSchema>;
export type ContentStageSkillName = z.infer<typeof dxcStageSkillNameSchema>;
export type ContentWorkflowAssetAssignment = z.infer<typeof contentWorkflowAssetAssignmentSchema>;
export type ContentWorkflowActiveOperation = z.infer<typeof contentWorkflowActiveOperationSchema>;
export type ContentWorkflowChoice = z.infer<typeof contentWorkflowChoiceSchema>;
export type ContentWorkflowConstraints = z.infer<typeof contentWorkflowConstraintsSchema>;
export type ContentWorkflowNextAction = z.infer<typeof contentWorkflowNextActionSchema>;
export type ContentWorkflowNextResult = z.infer<typeof contentWorkflowNextResultSchema>;
export type ContentAuthorSignalCandidate = z.infer<typeof contentAuthorSignalCandidateSchema>;
export type ContentWorkflowResources = z.infer<typeof contentWorkflowResourcesSchema>;
export type ContentWorkflowSection = z.infer<typeof contentWorkflowSectionSchema>;
export type ContentWorkflowWorkItem = z.infer<typeof contentWorkflowWorkItemSchema>;
export type ContentWorkflowContext = z.infer<typeof contentWorkflowContextSchema>;
export type ContentProjectArtifactPaths = z.infer<typeof contentProjectArtifactPathsSchema>;
export type ContentProjectIndex = z.infer<typeof contentProjectIndexSchema>;
export type ContentProjectIndexEntry = z.infer<typeof contentProjectIndexEntrySchema>;
export type ContentProjectManifest = z.infer<typeof contentProjectManifestSchema>;
export type ContentConfirmationPolicy = z.infer<typeof contentConfirmationPolicySchema>;
export type ContentProfile = z.infer<typeof contentProfileSchema>;
export type ContentProfileView = z.infer<typeof contentProfileViewSchema>;
export type ContentProfileField = z.infer<typeof contentProfileFieldSchema>;
export type ContentProfileCommand = z.infer<typeof contentProfileCommandSchema>;
export type ContentProfileInput = z.infer<typeof contentProfileInputSchema>;
export type ContentProfileSessionResult = z.infer<typeof contentProfileSessionResultSchema>;
export type ContentProfileStatusResult = z.infer<typeof contentProfileStatusResultSchema>;
export type ContentProfileUserMemory = z.infer<typeof contentProfileUserMemorySchema>;
export type ContentMemoryAddResult = z.infer<typeof contentMemoryAddResultSchema>;
export type ContentMemoryArchiveResult = z.infer<typeof contentMemoryArchiveResultSchema>;
export type ContentMemoryCommand = z.infer<typeof contentMemoryCommandSchema>;
export type ContentMemoryCorrectResult = z.infer<typeof contentMemoryCorrectResultSchema>;
export type ContentMemoryInput = z.input<typeof contentMemoryInputSchema>;
export type ContentMemoryListResult = z.infer<typeof contentMemoryListResultSchema>;
export type ContentMemorySearchResult = z.infer<typeof contentMemorySearchResultSchema>;
export type ContentMemoryRecord = z.infer<typeof contentMemoryRecordSchema>;
export type ContentMemoryView = z.infer<typeof contentMemoryViewSchema>;
export type ContentMemoryStore = z.infer<typeof contentMemoryStoreSchema>;
export type ContentProjectListResult = z.infer<typeof contentProjectListResultSchema>;
export type ContentProjectRelinkResult = z.infer<typeof contentProjectRelinkResultSchema>;
export type ContentProjectCommand = z.infer<typeof contentProjectCommandSchema>;

export const contentWorkflowAdvanceResultSchema = z
  .object({
    command: z.literal("workflow.advance"),
    ok: z.literal(true),
    data: z.union([
      contentWorkflowNextResultSchema.shape.data,
      z
        .object({
          outcome: z.literal("needs-attention"),
          message: z.string().min(1),
          errorCode: z.string().optional(),
          reason: publishingDraftAttentionDiagnosticsSchema.shape.reason.optional(),
          verification: publishingDraftAttentionDiagnosticsSchema.shape.verification,
        })
        .strict(),
      z
        .object({
          outcome: z.literal("preview-required"),
          message: z.string().min(1),
          draftCreated: z.literal(false),
          previewOpened: z.boolean(),
          previewUrl: z.url().optional(),
          template: z.object({ displayName: z.string(), id: z.string() }).strict(),
          project: contentWorkflowProjectSummarySchema,
          workItem: contentWorkflowWorkItemSchema,
        })
        .strict(),
      z
        .object({
          outcome: z.literal("completed"),
          template: z
            .object({ displayName: z.string().min(1), id: wechatTemplateIdSchema })
            .strict(),
          message: z.string().min(1),
          project: contentWorkflowProjectSummarySchema,
          workItem: contentWorkflowWorkItemSchema,
        })
        .strict(),
      z
        .object({
          outcome: z.literal("draft-deleted"),
          message: z.string().min(1),
          project: contentWorkflowProjectSummarySchema,
          workItem: contentWorkflowWorkItemSchema,
        })
        .strict(),
      z.object({ outcome: z.literal("cancelled"), message: z.string().min(1) }).strict(),
    ]),
  })
  .strict();
