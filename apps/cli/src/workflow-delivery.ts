import { randomUUID, createHash } from "node:crypto";
import path from "node:path";

import type {
  contentWorkflowAdvanceResultSchema,
  ContentWorkflowActiveOperation,
  ContentWorkflowNextResult,
  ContentWorkflowWorkItem,
  PublishingDraftAttentionDiagnostics,
  PublishingDraftIntentResponse,
  WechatTemplateId,
  ArticleWechatTarget,
  PublishingDeliveryScope,
  ContentWorkflowChoice,
} from "@dxc/contracts";
import { z } from "zod";
import { getWechatTemplate } from "@dxc/renderer-wechat";
import { sanitizeLogString } from "@dxc/security";
import {
  namedDeliveryTargets,
  assertTarget,
  deliveryChoice,
  deliveryTargets,
  rejectChoice,
} from "./delivery-target.js";
import {
  articleWechatTargetSchema,
  publishingDeliveryScopeSchema,
  draftSelectionIdentity,
  verifiedDraftContent,
  sameDeliveryScope,
  wechatAccountLabel,
  wechatTemplateIdSchema,
} from "@dxc/contracts";

import {
  LocalStateError,
  readPrivateFile,
  withLocalWrites,
  writePrivateJson,
} from "./local-state.js";
import {
  WechatCliError,
  type BrowserMode,
  type WechatCli,
  type WechatCliOutput,
} from "./wechat.js";
import {
  workflowBusyError,
  WorkflowCliError,
  type WorkflowCli,
  type WorkflowDeliveryInputs,
} from "./workflow.js";

const DELIVERY_STATE_FILE = ".dxc/delivery.json";
const PROJECT_CONTEXT_FILE = ".dxc/context.json";
const WORKFLOW_STATE_FILE = ".dxc/workflow.json";
const DELIVERY_STATE_MAXIMUM_BYTES = 2 * 1024 * 1024;
const MAXIMUM_POLL_ATTEMPTS = 150;
const AGENT_PREVIEW_POLL_ATTEMPTS = 30;
const AGENT_PREVIEW_POLL_INTERVAL_MS = 500;
const receiptSchema = z
  .object({
    intentId: z.uuid(),
    accountId: z.uuid(),
    title: z.string().min(1),
    createdAt: z.iso.datetime(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/u),
    number: z.number().int().positive(),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;
const pendingSchema = z
  .object({
    key: z.string().min(1),
    delivery: publishingDeliveryScopeSchema.optional(),
    accountId: z.uuid(),
    snapshotHash: z.string(),
    bindingVersion: z.uuid().optional(),
  })
  .strict();
type Pending = z.infer<typeof pendingSchema>;
type DraftOption = {
  choice: ContentWorkflowChoice;
  target: ArticleWechatTarget;
  operation: "CREATE" | "UPDATE" | "DELETE";
  receipt?: Receipt;
};
function draftLabel(r: Receipt) {
  return `《${r.title}》第 ${r.number} 份（记录时间 ${r.createdAt.replace("T", " ").replace("Z", " UTC")}）`;
}
function draftOptions(
  work: string,
  accounts: ArticleWechatTarget[],
  receipts: Receipt[],
  includeDelete: boolean,
): DraftOption[] {
  const options: DraftOption[] = [];
  work = deliveryChoice(work, "drafts", receipts);
  for (const target of accounts) {
    const name = wechatAccountLabel(target);
    for (const r of receipts.filter((r) => r.accountId === target.accountId)) {
      if (includeDelete)
        options.push({
          target,
          receipt: r,
          operation: "DELETE",
          choice: {
            choiceId: deliveryChoice(work, "DELETE", target, r),
            label: `删除${name}的${draftLabel(r)}（不可恢复）`,
            requiresConfirmation: true,
          },
        });
      options.push({
        target,
        receipt: r,
        operation: "UPDATE",
        choice: {
          choiceId: deliveryChoice(work, "UPDATE", target, r),
          label: `覆盖${name}的${draftLabel(r)}`,
        },
      });
    }
    options.push({
      target,
      operation: "CREATE",
      choice: {
        choiceId: deliveryChoice(work, "CREATE", target),
        label: includeDelete || receipts.length ? `为${name}另建一份草稿` : name,
      },
    });
  }
  return options;
}
function unresolved(message = "原草稿操作尚未核实，未发起新的写入。"): never {
  throw new WechatCliError("DXC_DELIVERY_UNRESOLVED", message, false, {
    recovery: "请保留当前文章，只核对原草稿操作，不要重复提交。",
  });
}
function verifiedReceipt(
  result: PublishingDraftIntentResponse,
  diagnostics: PublishingDraftAttentionDiagnostics,
) {
  return (
    result.intent.status === "SUCCEEDED" &&
    result.intent.progress.terminal &&
    result.intent.mediaId &&
    result.intent.operation !== "DELETE" &&
    diagnostics.intentId === result.intent.id &&
    diagnostics.status === "SUCCEEDED" &&
    completedVerification(diagnostics.verification)
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function selectedDraftIdempotencyKey(
  projectId: string,
  rootSnapshotHash: string,
  selectedSnapshotHash: string,
  selectionRevision: number,
  operation: "CREATE" | "UPDATE" = "CREATE",
  targetIntentId?: string,
): string {
  const selectionDigest = sha256(
    draftSelectionIdentity(
      rootSnapshotHash,
      selectedSnapshotHash,
      selectionRevision,
      operation,
      targetIntentId,
    ),
  );
  return `dxc:${projectId}:${selectionDigest}`;
}

const deletionSchema = z
  .object({ receipt: receiptSchema, target: articleWechatTargetSchema, roundId: z.uuid() })
  .strict();
interface DeliveryState {
  readonly deletion?: z.infer<typeof deletionSchema>;
  readonly target?: ArticleWechatTarget;
  readonly delivery?: PublishingDeliveryScope;
  readonly receipts?: Receipt[];
  readonly pending?: Pending;
  readonly lastNumber?: number;
  readonly articleTitle?: string;
  readonly bindingStale?: true;
  readonly accountId: string;
  readonly confirmedTemplateId?: WechatTemplateId;
  readonly idempotencyKey: string;
  readonly intentId?: string;
  readonly operation?: "CREATE" | "UPDATE";
  readonly previewExpiresAt: string;
  readonly previewWorkItemId?: string;
  readonly projectId: string;
  readonly retryAttempt: number;
  readonly rootSnapshotHash: string;
  readonly rootSnapshotId: string;
  readonly selectedSnapshotHash?: string;
  readonly selectedSnapshotId?: string;
  readonly selectionRevision?: number;
  readonly templateId?: WechatTemplateId;
  readonly templateName?: string;
  readonly preflightOk?: boolean;
  readonly targetIntentId?: string;
  readonly version: 1 | 2;
}

interface SelectedDeliveryState extends DeliveryState {
  readonly selectedSnapshotHash: string;
  readonly selectedSnapshotId: string;
  readonly selectionRevision: number;
  readonly templateId: WechatTemplateId;
  readonly templateName: string;
  readonly version: 2;
}

export type WorkflowPreviewResult = {
  readonly command: "workflow.preview";
  readonly data: {
    readonly errorCode?: string;
    readonly project: { readonly projectId: string; readonly title: string };
    readonly status:
      | "account-selection-required"
      | "needs-attention"
      | "operation-selection-required"
      | "ready"
      | "recovered";
    readonly expiresAt?: string;
    readonly message?: string;
    readonly previewOpened?: boolean;
    readonly previewUrl?: string;
    readonly reason?: PublishingDraftAttentionDiagnostics["reason"];
    readonly template?: { readonly displayName: string; readonly id: WechatTemplateId };
    readonly workItem: ContentWorkflowWorkItem;
  };
  readonly ok: true;
};

export type WorkflowDeliverResult = {
  readonly command: "workflow.deliver";
  readonly data:
    | {
        readonly expiresAt: string;
        readonly draftCreated: false;
        readonly message: string;
        readonly previewOpened: boolean;
        readonly previewUrl?: string;
        readonly project: { readonly projectId: string; readonly title: string };
        readonly status: "preview-required";
        readonly template: {
          readonly displayName: string;
          readonly id: string;
          readonly selectionRevision: number;
        };
        readonly workItem: ContentWorkflowWorkItem;
      }
    | {
        readonly project: { readonly projectId: string; readonly title: string };
        readonly status: "completed";
        readonly message: string;
        readonly template: { readonly id: WechatTemplateId; readonly selectionRevision: number };
        readonly verification: NonNullable<PublishingDraftAttentionDiagnostics["verification"]>;
        readonly workItem: ContentWorkflowWorkItem;
      }
    | {
        readonly errorCode?: string;
        readonly intentId: string;
        readonly message: string;
        readonly reason: PublishingDraftAttentionDiagnostics["reason"];
        readonly status: "needs-attention";
        readonly template: { readonly id: string; readonly selectionRevision: number };
        readonly verification?: PublishingDraftIntentResponse["intent"]["verification"];
        readonly verificationDetails?: PublishingDraftAttentionDiagnostics["verification"];
      };
  readonly ok: true;
};

export type WorkflowAdvanceResult = z.infer<typeof contentWorkflowAdvanceResultSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deliveryState(value: unknown): DeliveryState | undefined {
  if (!isRecord(value) || (value["version"] !== 1 && value["version"] !== 2)) {
    return undefined;
  }
  const required = [
    "accountId",
    "idempotencyKey",
    "previewExpiresAt",
    "projectId",
    "rootSnapshotHash",
    "rootSnapshotId",
  ] as const;
  if (required.some((field) => typeof value[field] !== "string")) {
    return undefined;
  }
  if (!Number.isInteger(value["retryAttempt"]) || Number(value["retryAttempt"]) < 0) {
    return undefined;
  }
  if (value["intentId"] !== undefined && typeof value["intentId"] !== "string") {
    return undefined;
  }
  if (
    value["operation"] !== undefined &&
    value["operation"] !== "CREATE" &&
    value["operation"] !== "UPDATE"
  ) {
    return undefined;
  }
  if (value["targetIntentId"] !== undefined && typeof value["targetIntentId"] !== "string") {
    return undefined;
  }
  if (value["bindingStale"] !== undefined && value["bindingStale"] !== true) return undefined;
  if (value["previewWorkItemId"] !== undefined && typeof value["previewWorkItemId"] !== "string") {
    return undefined;
  }
  if (value["templateName"] !== undefined && typeof value["templateName"] !== "string") {
    return undefined;
  }
  if (
    value["confirmedTemplateId"] !== undefined &&
    !wechatTemplateIdSchema.safeParse(value["confirmedTemplateId"]).success
  ) {
    return undefined;
  }
  if (
    value["version"] === 2 &&
    (typeof value["selectedSnapshotHash"] !== "string" ||
      typeof value["selectedSnapshotId"] !== "string" ||
      !Number.isInteger(value["selectionRevision"]) ||
      !wechatTemplateIdSchema.safeParse(value["templateId"]).success)
  ) {
    return undefined;
  }
  const extra = z
    .object({
      target: articleWechatTargetSchema.optional(),
      delivery: publishingDeliveryScopeSchema.optional(),
      receipts: receiptSchema.array().optional(),
      deletion: deletionSchema.optional(),
      preflightOk: z.boolean().optional(),
      pending: pendingSchema.optional(),
      lastNumber: z.number().int().nonnegative().optional(),
      articleTitle: z.string().min(1).optional(),
    })
    .safeParse(value);
  if (!extra.success) return undefined;
  const { target, delivery, receipts, pending } = extra.data;
  if (
    delivery &&
    (!target ||
      delivery.projectId !== value["projectId"] ||
      target.accountId !== value["accountId"] ||
      delivery.operation !== value["operation"] ||
      (delivery.operation === "CREATE" ? undefined : delivery.targetIntentId) !==
        value["targetIntentId"])
  )
    return undefined;
  if (pending?.delivery && pending.delivery.projectId !== value["projectId"]) return undefined;
  if (
    receipts &&
    (new Set(receipts.map((r) => r.intentId)).size !== receipts.length ||
      new Set(receipts.map((r) => r.number)).size !== receipts.length)
  )
    return undefined;
  return value as unknown as DeliveryState;
}

function selectedState(
  state: DeliveryState,
  preview: {
    readonly selectedSnapshotHash: string;
    readonly selectedSnapshotId: string;
    readonly selectionRevision: number;
    readonly templateId: WechatTemplateId;
    readonly templateName?: string | undefined;
    readonly preflightOk?: boolean | undefined;
  },
): SelectedDeliveryState {
  return {
    ...state,
    idempotencyKey: selectedDraftIdempotencyKey(
      state.projectId,
      state.rootSnapshotHash,
      preview.selectedSnapshotHash,
      preview.selectionRevision,
      state.operation ?? "CREATE",
      state.targetIntentId,
    ),
    selectedSnapshotHash: preview.selectedSnapshotHash,
    selectedSnapshotId: preview.selectedSnapshotId,
    selectionRevision: preview.selectionRevision,
    templateId: preview.templateId,
    templateName: preview.templateName ?? preview.templateId,
    ...(preview.preflightOk === undefined ? {} : { preflightOk: preview.preflightOk }),
    version: 2,
  };
}

function isSelectedDeliveryState(state: DeliveryState): state is SelectedDeliveryState {
  return (
    state.version === 2 &&
    state.selectedSnapshotHash !== undefined &&
    state.selectedSnapshotId !== undefined &&
    state.selectionRevision !== undefined &&
    state.templateId !== undefined
  );
}

function deliveryBindingFingerprint(state: SelectedDeliveryState): string {
  return sha256(
    JSON.stringify({
      accountId: state.accountId,
      target: state.target,
      delivery: state.delivery,
      operation: state.operation ?? "CREATE",
      projectId: state.projectId,
      rootSnapshotHash: state.rootSnapshotHash,
      rootSnapshotId: state.rootSnapshotId,
      selectedSnapshotHash: state.selectedSnapshotHash,
      selectedSnapshotId: state.selectedSnapshotId,
      selectionRevision: state.selectionRevision,
      templateId: state.templateId,
      targetIntentId: state.targetIntentId ?? null,
    }),
  );
}

function completedVerification(
  verification: PublishingDraftAttentionDiagnostics["verification"],
): verification is NonNullable<PublishingDraftAttentionDiagnostics["verification"]> {
  return verifiedDraftContent(verification);
}

export class WorkflowDeliveryCli {
  readonly #log: (line: string) => void;
  #report(stage: string, error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    this.#log(
      JSON.stringify({
        operation: "workflow.delivery",
        stage,
        correlationId:
          error instanceof WechatCliError
            ? (error.fields?.["correlationId"] ?? randomUUID())
            : randomUUID(),
        reason: error instanceof WechatCliError ? error.fields?.["reason"] : undefined,
        errorType: error instanceof Error ? error.name : typeof error,
        code:
          error instanceof LocalStateError
            ? error.ioCode
            : error instanceof Error && "code" in error
              ? error.code
              : undefined,
        causeCode: cause instanceof Error && "code" in cause ? cause.code : undefined,
        message:
          error instanceof SyntaxError
            ? "Invalid private JSON"
            : error instanceof z.ZodError
              ? error.issues.map((i) => i.code)
              : error instanceof Error
                ? sanitizeLogString(error.message)
                : "unknown",
      }) + "\n",
    );
  }
  readonly #output: WechatCliOutput;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #wechat: WechatCli;
  readonly #workflow: WorkflowCli;

  constructor(input: {
    readonly output: WechatCliOutput;
    readonly sleep?: (milliseconds: number) => Promise<void>;
    readonly wechat: WechatCli;
    readonly workflow: WorkflowCli;
  }) {
    this.#log = input.output.writeStderr;
    this.#output = { writeStderr: input.output.writeStderr, writeStdout: () => undefined };
    this.#sleep =
      input.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#wechat = input.wechat;
    this.#workflow = input.workflow;
  }

  async #entryTargets(projectId?: string, account?: string, rewind = false) {
    try {
      return await this.#resolveTargets(projectId, account, rewind);
    } catch (error) {
      this.#report("resolve-article-account", error);
      throw error;
    }
  }

  async #resolveTargets(projectId?: string, account?: string, rewind = false) {
    if (projectId) {
      const article = await this.#workflow.articleContext(projectId);
      const current = await this.#readStateIfPresent(article.directory);
      // A lost submit response must be reconciled before changing the cursor.
      if (current && (rewind || account !== undefined)) {
        if (current.projectId !== projectId) return unresolved();
        const state = await this.#recover(article.directory, current);
        if (state.intentId) {
          const result = await this.#wechat.publishingDraftStatus(state.intentId, this.#output);
          const i = result.intent;
          if (
            i.id !== state.intentId ||
            !i.progress.terminal ||
            (i.delivery && i.delivery.projectId !== projectId)
          )
            return unresolved();
          if (i.operation === "DELETE") {
            if (
              i.status !== "SUCCEEDED" ||
              state.receipts?.some((r) => r.intentId === i.targetIntentId)
            )
              return unresolved();
          } else {
            const diagnostics = await this.#diagnostics(result);
            const safeRevision =
              i.status === "FAILED" &&
              diagnostics.reason.draftEffect === "not-created" &&
              diagnostics.reason.recoveryKind === "revise-input";
            if (!safeRevision && !verifiedReceipt(result, diagnostics)) return unresolved();
          }
        }
      }
      if (account === undefined && article.targets && !current?.intentId && !current?.pending) {
        const live = await deliveryTargets(this.#wechat, this.#output);
        for (const selected of article.targets) assertTarget(live, selected);
      }
      if (account !== undefined) {
        const targets = await namedDeliveryTargets(this.#wechat, account);
        if (
          !rewind &&
          !article.targets &&
          targets.length === 1 &&
          current?.target &&
          JSON.stringify(targets[0]) === JSON.stringify(current.target)
        )
          return {};
        return { targets };
      }
    }
    return account === undefined
      ? {}
      : { targets: await namedDeliveryTargets(this.#wechat, account) };
  }

  async #current(result: ContentWorkflowNextResult): Promise<ContentWorkflowNextResult> {
    const { workItemId, nextAction } = result.data.workItem;
    if (nextAction.type !== "completed") return this.#workflow.next({ workItemId });
    const { data } = await this.#manageCompletedDraft({ workItemId, confirmed: false });
    if (!("workItem" in data)) return unresolved();
    return { ...result, data: { ...result.data, workItem: data.workItem } };
  }

  async start(
    options: Omit<Parameters<WorkflowCli["start"]>[0], "targets"> & { account?: string },
  ) {
    const { account, ...input } = options;
    this.#workflow.validateProjectInput(input);
    if (input.projectId && input.from === undefined)
      return this.next({
        projectId: input.projectId,
        ...(account === undefined ? {} : { account }),
      });
    const target = await this.#entryTargets(input.projectId, account, true);
    return this.#current(await this.#workflow.start({ ...input, ...target }));
  }

  async next(options: { projectId: string; account?: string }) {
    const target = await this.#entryTargets(options.projectId, options.account);
    return this.#current(await this.#workflow.next({ projectId: options.projectId, ...target }));
  }

  async #enrichNextStage(result: ContentWorkflowNextResult): Promise<ContentWorkflowNextResult> {
    if (
      result.data.workItem.nextAction.type === "run-stage" &&
      result.data.workItem.resources === undefined
    ) {
      return this.#workflow.next({ workItemId: result.data.workItem.workItemId });
    }
    return result;
  }

  #advanceResult(
    result: ContentWorkflowNextResult | WorkflowPreviewResult | WorkflowDeliverResult,
  ): WorkflowAdvanceResult {
    if (result.command === "workflow.next") {
      return { command: "workflow.advance", data: result.data, ok: true };
    }
    if (result.command === "workflow.preview") {
      if (result.data.status === "needs-attention") {
        return {
          command: "workflow.advance",
          data: {
            ...(result.data.errorCode === undefined ? {} : { errorCode: result.data.errorCode }),
            message: result.data.message ?? "已有微信草稿操作尚未解决，交付尚未完成。",
            outcome: "needs-attention",
            ...(result.data.reason === undefined ? {} : { reason: result.data.reason }),
          },
          ok: true,
        };
      }
      if (result.data.status === "recovered") {
        return this.#completedResult(result.data);
      }
      if (result.data.status === "ready") {
        return {
          command: "workflow.advance",
          data: {
            draftCreated: false,
            message: result.data.message ?? "最终不可变预览已生成；实际查看后请明确确认。",
            outcome: "preview-required",
            previewOpened: result.data.previewOpened === true,
            ...(result.data.previewUrl === undefined ? {} : { previewUrl: result.data.previewUrl }),
            project: result.data.project,
            template: result.data.template ?? { displayName: "最终模板", id: "unknown" },
            workItem: result.data.workItem,
          },
          ok: true,
        };
      }
      return {
        command: "workflow.advance",
        data: { project: result.data.project, workItem: result.data.workItem },
        ok: true,
      };
    }
    switch (result.data.status) {
      case "preview-required":
        return {
          command: "workflow.advance",
          data: {
            draftCreated: false,
            message: result.data.message,
            outcome: "preview-required",
            previewOpened: result.data.previewOpened,
            ...(result.data.previewUrl === undefined ? {} : { previewUrl: result.data.previewUrl }),
            project: result.data.project,
            template: {
              displayName: result.data.template.displayName,
              id: result.data.template.id,
            },
            workItem: result.data.workItem,
          },
          ok: true,
        };
      case "completed":
        return this.#completedResult(result.data);
      case "needs-attention":
        return {
          command: "workflow.advance",
          data: {
            ...(result.data.errorCode === undefined ? {} : { errorCode: result.data.errorCode }),
            message: result.data.message,
            outcome: "needs-attention",
            reason: result.data.reason,
            ...(result.data.verificationDetails === undefined
              ? {}
              : { verification: result.data.verificationDetails }),
          },
          ok: true,
        };
    }
  }

  #completedResult({
    project,
    workItem,
    message,
    template,
  }:
    | WorkflowPreviewResult["data"]
    | Extract<WorkflowDeliverResult["data"], { status: "completed" }>): WorkflowAdvanceResult {
    if (!template || !message) return unresolved();
    const { id } = template;
    const displayName = getWechatTemplate(id).name;
    return {
      command: "workflow.advance",
      ok: true,
      data: {
        outcome: "completed",
        message: `${message}最终排版为「${displayName}」。`,
        template: { id, displayName },
        project,
        workItem,
      },
    };
  }

  async advance(options: {
    readonly browserMode?: BrowserMode;
    readonly choiceId?: string;
    readonly confirmed: boolean;
    readonly workItemId: string;
  }): Promise<WorkflowAdvanceResult> {
    try {
      const result = await this.#advanceCurrent(options);
      if ("outcome" in result.data && result.data.outcome === "preview-required") {
        const { workItem, previewOpened } = result.data;
        const inputs = await this.#workflow.deliveryInputs(workItem.workItemId);
        const state = await this.#readState(inputs.projectDirectory);
        if (state.target) {
          const accounts = await deliveryTargets(this.#wechat, this.#output);
          assertTarget(accounts, state.target);
          const targetName = wechatAccountLabel(state.target);
          const old = state.receipts?.find((r) => r.intentId === state.targetIntentId);
          const operation = state.operation ?? "CREATE";
          const action =
            operation === "CREATE" ? "创建草稿" : `覆盖${old ? draftLabel(old) : "原稿"}`;
          if (workItem.nextAction.type !== "confirm-delivery") return unresolved();
          const choices = this.#previewChoices(workItem.workItemId, state.target, accounts);
          result.data.message = `${targetName} · 《${inputs.title}》 · ${action}。${result.data.message}`;
          result.data.workItem = {
            ...workItem,
            nextAction: {
              ...workItem.nextAction,
              target: {
                accountDisplayName: targetName,
                articleTitle: inputs.title,
                operation,
                ...(old ? { draftLabel: draftLabel(old) } : {}),
              },
              ...(previewOpened && state.preflightOk !== false
                ? { confirmationLabel: "确认" + action }
                : {}),
              choices,
            },
          };
        }
      }
      return result;
    } catch (error) {
      this.#report("advance", error);
      if (
        error instanceof WorkflowCliError &&
        error.code === "DXC_WORK_ITEM_STALE" &&
        options.choiceId === undefined &&
        (!options.confirmed || this.#workflow.currentAction(options.workItemId) === "confirm-stage")
      ) {
        const expected = error.fields?.["expected"];
        if (typeof expected === "string") {
          return this.#advanceResult(
            await this.#current(await this.#workflow.next({ workItemId: expected })),
          );
        }
      }
      if (
        error instanceof WorkflowCliError &&
        error.code === "DXC_WORKFLOW_QUOTE_USAGE_INVALID" &&
        error.fields?.["actual"] === "do-not-use-verbatim" &&
        options.confirmed === false &&
        options.choiceId === undefined
      ) {
        return this.#advanceResult(
          await this.#enrichNextStage(
            await this.#workflow.repairForbiddenKnowledge(options.workItemId, false),
          ),
        );
      }
      throw error;
    }
  }

  async #advanceCurrent(options: {
    readonly browserMode?: BrowserMode;
    readonly choiceId?: string;
    readonly confirmed: boolean;
    readonly workItemId: string;
  }): Promise<WorkflowAdvanceResult> {
    const action = this.#workflow.currentAction(options.workItemId);
    if (
      options.choiceId !== undefined &&
      action !== "preview" &&
      action !== "select-choice" &&
      action !== "select-revision" &&
      action !== "confirm-delivery" &&
      action !== "manage-draft" &&
      action !== "completed"
    ) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_INPUT_INVALID",
        "当前工作项不接受选择；只能原样传递当前公众号候选返回的 choiceId。",
      );
    }

    switch (action) {
      case "run-stage":
      case "review-article":
      case "generate-assets":
      case "confirm-stage":
        return this.#advanceResult(
          await this.#enrichNextStage(
            await this.#workflow.complete(options.workItemId, options.confirmed),
          ),
        );
      case "preview":
      case "select-choice":
        if (options.confirmed) {
          throw new WorkflowCliError(
            "DXC_WORKFLOW_CONFIRMATION_REQUIRED",
            "当前工作项需要先生成并查看最终预览，不能提前确认交付。",
          );
        }
        return this.#advanceResult(
          await this.preview({
            ...(options.browserMode === undefined ? {} : { browserMode: options.browserMode }),
            ...(options.choiceId === undefined ? {} : { choiceId: options.choiceId }),
            workItemId: options.workItemId,
          }),
        );
      case "confirm-delivery":
        if (options.choiceId !== undefined)
          return this.#changePreview({ ...options, choiceId: options.choiceId });
        return this.#advanceResult(
          options.confirmed
            ? await this.deliver({
                ...(options.browserMode === undefined ? {} : { browserMode: options.browserMode }),
                confirmed: true,
                workItemId: options.workItemId,
              })
            : await this.reopenPreview({
                ...(options.browserMode === undefined ? {} : { browserMode: options.browserMode }),
                workItemId: options.workItemId,
              }),
        );
      case "confirm-knowledge-repair":
        return this.#advanceResult(
          await this.#enrichNextStage(
            await this.#workflow.repairForbiddenKnowledge(options.workItemId, options.confirmed),
          ),
        );
      case "select-revision":
        if (options.confirmed || options.choiceId === undefined) {
          throw new WorkflowCliError(
            "DXC_WORKFLOW_INPUT_INVALID",
            "当前审校需要原样传递一个返修 choiceId，且不接受确认参数。",
          );
        }
        return this.#advanceResult(
          await this.#enrichNextStage(
            await this.#workflow.revise(options.workItemId, options.choiceId),
          ),
        );
      case "manage-draft":
      case "completed":
        return this.#manageCompletedDraft(options);
    }
  }

  #previewChoices(work: string, current: ArticleWechatTarget, accounts: ArticleWechatTarget[]) {
    return [
      ...accounts
        .filter((a) => a.accountId !== current.accountId)
        .map((a) => ({
          choiceId: deliveryChoice(work, "switch", current, a),
          label: `更换公众号，改为给${wechatAccountLabel(a)}新建草稿`,
        })),
      { choiceId: deliveryChoice(work, "revise", current), label: "修改文章" },
      { choiceId: deliveryChoice(work, "cancel", current), label: "取消本次交付" },
    ];
  }

  async #changePreview(options: {
    browserMode?: BrowserMode;
    choiceId: string;
    confirmed: boolean;
    workItemId: string;
  }): Promise<WorkflowAdvanceResult> {
    if (options.confirmed)
      throw new WorkflowCliError(
        "DXC_WORKFLOW_INPUT_INVALID",
        "更换公众号、修改或取消不能同时确认写入。",
      );
    const work = options.workItemId;
    const { projectDirectory: dir } = await this.#workflow.deliveryInputs(work);
    return this.#withDeliveryLock(dir, "generating-preview", async () => {
      const state = await this.#readState(dir);
      if (state.pending || state.intentId) return unresolved();
      if (!isSelectedDeliveryState(state) || !state.target)
        return rejectChoice(options.choiceId, work);
      const resolved = await this.#workflow.resolveDeliveryConfirmation(
        work,
        deliveryBindingFingerprint(state),
        state.accountId,
      );
      if (resolved.confirmationChangeReason || resolved.project.projectId !== state.projectId)
        return rejectChoice(options.choiceId, work);
      const current = state.target;
      if (
        options.choiceId === deliveryChoice(work, "cancel", current) ||
        options.choiceId === deliveryChoice(work, "revise", current)
      ) {
        const cancel = options.choiceId === deliveryChoice(work, "cancel", current);
        const next = await this.#workflow.redirectDelivery(
          work,
          cancel ? (state.receipts?.length ? "manage" : "cancel") : "revise",
          current,
        );
        return cancel
          ? {
              command: "workflow.advance",
              ok: true,
              data: { outcome: "cancelled", message: "已取消本次交付，保留文章和已有草稿。" },
            }
          : this.#advanceResult(next);
      }
      const accounts = await deliveryTargets(this.#wechat, this.#output);
      assertTarget(accounts, current);
      const target = accounts.find(
        (a) =>
          a.accountId !== current.accountId &&
          deliveryChoice(work, "switch", current, a) === options.choiceId,
      );
      if (!target) return rejectChoice(options.choiceId, work);
      const selected = await this.#selectState(dir, state);
      return this.#restartPreview(
        work,
        target,
        options.browserMode,
        undefined,
        selected.templateId,
      );
    });
  }

  async #restartPreview(
    work: string,
    target: ArticleWechatTarget,
    browserMode?: BrowserMode,
    receipt?: Receipt,
    template?: WechatTemplateId,
  ): Promise<WorkflowAdvanceResult> {
    const next = await this.#workflow.redirectDelivery(work, "preview", target);
    if (next.data.workItem.nextAction.type !== "preview") return this.#advanceResult(next);
    const workItemId = next.data.workItem.workItemId;
    return this.#advanceResult(
      await this.#previewLocked(
        { workItemId, ...(browserMode ? { browserMode } : {}) },
        await this.#workflow.deliveryInputs(workItemId),
        { target, ...(receipt ? { receipt } : {}), ...(template ? { template } : {}) },
      ),
    );
  }

  async #recover(dir: string, state: DeliveryState) {
    if (!state.pending) return state;
    try {
      const result = await this.#wechat.publishingDraftByKey(state.pending.key);
      return await this.#recordIntent(dir, state, result);
    } catch (error) {
      this.#report("lookup-submitted", error);
      return unresolved("原草稿请求的结果尚未查到，未重新提交。");
    }
  }

  async #recordIntent(dir: string, state: DeliveryState, result: PublishingDraftIntentResponse) {
    const pending = state.pending;
    if (
      !pending ||
      result.intent.accountId !== pending.accountId ||
      (pending.delivery &&
        (!sameDeliveryScope(result.intent.delivery, pending.delivery) ||
          result.intent.bindingVersion !== pending.bindingVersion ||
          result.intent.snapshotHash !== pending.snapshotHash ||
          result.intent.operation !== pending.delivery.operation ||
          result.intent.targetIntentId !==
            (pending.delivery.operation === "CREATE"
              ? undefined
              : pending.delivery.targetIntentId)))
    )
      return unresolved("草稿回执与请求不一致，结果待核验。");
    const next = {
      ...state,
      intentId: result.intent.id,
      ...(result.intent.operation !== "DELETE" && state.templateId
        ? { confirmedTemplateId: state.templateId }
        : {}),
    };
    const { pending: submitted, ...saved } = next;
    void submitted;
    await this.#writeState(dir, saved);
    return saved;
  }

  async #checkReceipt(r: Receipt, projectId: string) {
    const result = await this.#wechat.publishingDraftStatus(r.intentId, this.#output);
    const i = result.intent;
    const diagnostics = await this.#diagnostics(result);
    if (
      i.id !== r.intentId ||
      i.accountId !== r.accountId ||
      i.snapshotHash !== r.snapshotHash ||
      (i.delivery && i.delivery.projectId !== projectId) ||
      i.createdAt !== r.createdAt ||
      (diagnostics.articleTitle && diagnostics.articleTitle !== r.title) ||
      !verifiedReceipt(result, diagnostics)
    )
      return unresolved("所选草稿回执无法核实，未执行操作。");
  }

  async #remember(
    dir: string,
    state: DeliveryState,
    result: PublishingDraftIntentResponse,
    diagnostics: PublishingDraftAttentionDiagnostics,
    title: string,
  ) {
    const i = result.intent;
    if (
      i.id !== state.intentId ||
      i.accountId !== state.accountId ||
      (!state.delivery &&
        (i.delivery ||
          (state.selectedSnapshotHash && state.selectedSnapshotHash !== i.snapshotHash))) ||
      !verifiedReceipt(result, diagnostics) ||
      (state.delivery &&
        (!sameDeliveryScope(i.delivery, state.delivery) ||
          i.snapshotHash !== state.selectedSnapshotHash ||
          i.bindingVersion !== state.target?.bindingVersion ||
          i.operation !== state.delivery.operation ||
          i.targetIntentId !== state.targetIntentId))
    )
      return unresolved();
    const receipts = state.receipts ?? [];
    const existing = receipts.find((r) => r.intentId === i.id);
    if (existing) {
      if (
        (diagnostics.articleTitle && diagnostics.articleTitle !== existing.title) ||
        existing.accountId !== i.accountId ||
        existing.snapshotHash !== i.snapshotHash ||
        existing.createdAt !== i.createdAt
      )
        return unresolved();
      return state;
    }
    const old = receipts.find((r) => r.intentId === i.targetIntentId);
    if (state.delivery?.operation === "UPDATE" && (!old || old.accountId !== i.accountId))
      return unresolved();
    const number = old?.number ?? (state.lastNumber ?? 0) + 1;
    const receipt: Receipt = {
      intentId: i.id,
      accountId: i.accountId,
      title: diagnostics.articleTitle ?? state.articleTitle ?? title,
      createdAt: i.createdAt,
      snapshotHash: i.snapshotHash,
      number,
    };
    const saved = {
      ...state,
      lastNumber: Math.max(state.lastNumber ?? 0, number),
      receipts: [...receipts.filter((r) => r.intentId !== i.targetIntentId), receipt],
    };
    await this.#writeState(dir, saved);
    return saved;
  }

  async #managementWorkItem(
    workItemId: string,
    state: DeliveryState,
    articleTitle: string,
  ): Promise<ContentWorkflowWorkItem> {
    const accounts = await deliveryTargets(this.#wechat, this.#output);
    const options = draftOptions(workItemId, accounts, state.receipts ?? [], true);
    const first = options.find((o) => o.operation === "DELETE");
    return {
      workItemId,
      stage: "delivery",
      skill: "dxc-wechat-publisher",
      nextAction: {
        type: "manage-draft",
        choices: options.map((o) => o.choice),
        ...(options.filter((o) => o.operation === "DELETE").length === 1 && first?.receipt
          ? {
              target: {
                accountDisplayName: first.target.displayName,
                articleTitle: first.receipt.title ?? articleTitle,
              },
            }
          : {}),
        warning: "删除仅作用于所选公众号的指定草稿，且不可恢复。核对公众号、标题和份次后独立确认。",
      },
    };
  }

  async #manageCompletedDraft(options: {
    browserMode?: BrowserMode;
    choiceId?: string;
    confirmed: boolean;
    workItemId: string;
  }): Promise<WorkflowAdvanceResult> {
    const work = options.workItemId;
    const inputs = await this.#workflow.completedDeliveryInputs(work);
    const dir = inputs.projectDirectory;
    return this.#withDeliveryLock(dir, "managing-draft", async () => {
      await this.#workflow.completedDeliveryInputs(work);
      let state = await this.#readState(dir);
      if (state.projectId !== inputs.project.projectId) return unresolved();
      state = await this.#recover(dir, state);
      if (!state.intentId) {
        if (!state.receipts?.length) return unresolved();
        for (const receipt of state.receipts) await this.#checkReceipt(receipt, state.projectId);
      } else {
        const result = await this.#wechat.publishingDraftStatus(state.intentId, this.#output);
        const i = result.intent;
        if (i.id !== state.intentId || (i.delivery && i.delivery.projectId !== state.projectId))
          return unresolved();
        if (i.status !== "SUCCEEDED" || !i.progress.terminal) return this.#attention(result);
        if (i.operation === "DELETE") {
          const wasPending = state.receipts?.some((r) => r.intentId === i.targetIntentId);
          if (wasPending || !state.receipts?.length)
            return this.#deletedResult(work, dir, state, result);
        } else {
          const diagnostics = await this.#diagnostics(result);
          if (!verifiedReceipt(result, diagnostics)) return this.#attention(result);
          state = await this.#remember(dir, state, result, diagnostics, inputs.articleTitle);
        }
      }
      if (!options.choiceId) {
        if (options.confirmed)
          throw new WorkflowCliError("DXC_WORKFLOW_INPUT_INVALID", "请先选定一份草稿。");
        return {
          command: "workflow.advance",
          ok: true,
          data: {
            project: inputs.project,
            workItem: await this.#managementWorkItem(work, state, inputs.articleTitle),
          },
        };
      }
      const accounts = await deliveryTargets(this.#wechat, this.#output);
      const choice = draftOptions(work, accounts, state.receipts ?? [], true).find(
        (o) => o.choice.choiceId === options.choiceId,
      );
      if (!choice) return rejectChoice(options.choiceId, work);
      if (choice.operation !== "DELETE") {
        if (options.confirmed)
          throw new WorkflowCliError(
            "DXC_WORKFLOW_INPUT_INVALID",
            "选定目标后仍需查看预览，不能同时确认写入。",
          );
        if (choice.receipt) await this.#checkReceipt(choice.receipt, state.projectId);
        return this.#restartPreview(work, choice.target, options.browserMode, choice.receipt);
      }
      if (!options.confirmed)
        throw new WechatCliError(
          "DXC_DRAFT_DELETE_CONFIRMATION_REQUIRED",
          "删除不可恢复，请先核对具体公众号和草稿并独立确认。",
        );
      const receipt = choice.receipt!;
      await this.#workflow.completedDeliveryInputs(work);
      await this.#checkReceipt(receipt, state.projectId);
      const delivery: PublishingDeliveryScope = {
        operation: "DELETE",
        projectId: state.projectId,
        roundId: randomUUID(),
        targetIntentId: receipt.intentId,
      };
      const key = `dxc:delete:${receipt.intentId}:${choice.target.bindingVersion}`;
      state = {
        ...state,
        deletion: { target: choice.target, receipt, roundId: delivery.roundId },
        pending: {
          key,
          delivery,
          accountId: choice.target.accountId,
          bindingVersion: choice.target.bindingVersion,
          snapshotHash: receipt.snapshotHash,
        },
      };
      await this.#writeState(dir, state);
      let submitted;
      try {
        submitted = await this.#wechat.deleteDraft(
          {
            delivery,
            loginContext: choice.target.context,
            confirmed: true,
            deleteBindingVersion: choice.target.bindingVersion,
            idempotencyKey: key,
            targetIntentId: receipt.intentId,
          },
          this.#output,
        );
      } catch (error) {
        this.#report("delete-submit", error);
        return unresolved("删除结果待核验，请勿再次删除。");
      }
      state = await this.#recordIntent(dir, state, submitted);
      const terminal = await this.#terminal(submitted);
      return terminal.intent.status === "SUCCEEDED" && terminal.intent.progress.terminal
        ? this.#deletedResult(work, dir, state, terminal)
        : this.#attention(terminal);
    });
  }

  async #attention(result: PublishingDraftIntentResponse): Promise<WorkflowAdvanceResult> {
    const diagnostics = await this.#diagnostics(result);
    return {
      command: "workflow.advance",
      ok: true,
      data: {
        outcome: "needs-attention",
        message:
          result.intent.status === "SUCCEEDED"
            ? "草稿回读尚未核实，请勿重复提交。"
            : diagnostics.reason.message,
        reason: diagnostics.reason,
      },
    };
  }

  async #deletedResult(
    work: string,
    dir: string,
    state: DeliveryState,
    result: PublishingDraftIntentResponse,
  ): Promise<WorkflowAdvanceResult> {
    const i = result.intent;
    if (
      i.id !== state.intentId ||
      !i.targetIntentId ||
      i.operation !== "DELETE" ||
      i.status !== "SUCCEEDED" ||
      !i.progress.terminal
    )
      return unresolved();
    const active = state.receipts?.find((r) => r.intentId === i.targetIntentId);
    const deleted = active ?? state.deletion?.receipt;
    const target = state.deletion?.target;
    if (
      state.deletion &&
      (state.deletion.receipt.intentId !== i.targetIntentId ||
        state.deletion.target.accountId !== i.accountId ||
        (i.delivery &&
          (i.delivery.roundId !== state.deletion.roundId ||
            i.bindingVersion !== state.deletion.target.bindingVersion)))
    )
      return unresolved();
    if (deleted && (deleted.accountId !== i.accountId || deleted.snapshotHash !== i.snapshotHash))
      return unresolved();
    const remaining = state.receipts?.filter((r) => r.intentId !== i.targetIntentId) ?? [];
    const saved = { ...state, receipts: remaining };
    if (active) await this.#writeState(dir, saved);
    const revision = await this.#workflow.completedRevision(work);
    return {
      command: "workflow.advance",
      ok: true,
      data: {
        message:
          deleted && target
            ? `${wechatAccountLabel(target)}的${draftLabel(deleted)}已经删除，删除不可恢复。`
            : "目标微信公众号草稿已经删除，删除不可恢复。",
        outcome: "draft-deleted",
        project: revision.data.project,
        workItem: remaining.length
          ? await this.#managementWorkItem(work, saved, revision.data.project.title)
          : revision.data.workItem,
      },
    };
  }

  async #readStateIfPresent(projectDirectory: string): Promise<DeliveryState | undefined> {
    try {
      const source = await readPrivateFile(
        path.join(projectDirectory, DELIVERY_STATE_FILE),
        DELIVERY_STATE_MAXIMUM_BYTES,
      );
      const state = deliveryState(JSON.parse(source) as unknown);
      if (state !== undefined) {
        return state;
      }
    } catch (error) {
      if (error instanceof LocalStateError && error.failure === "missing") {
        return undefined;
      }
      this.#report("read-state", error);
    }
    throw new WorkflowCliError(
      "DXC_WORKFLOW_DELIVERY_STATE_INVALID",
      "本地交付状态无法读取；未创建新的微信草稿。",
    );
  }

  async #readState(projectDirectory: string): Promise<DeliveryState> {
    const state = await this.#readStateIfPresent(projectDirectory);
    if (state !== undefined) {
      return state;
    }
    throw new WorkflowCliError(
      "DXC_WORKFLOW_PREVIEW_REQUIRED",
      "请先生成并查看当前文章的微信预览。",
    );
  }

  async #writeState(projectDirectory: string, state: DeliveryState): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(state)) > DELIVERY_STATE_MAXIMUM_BYTES - 1024)
      unresolved("本篇交付记录已达容量上限，已停止写入。");
    await writePrivateJson(path.join(projectDirectory, DELIVERY_STATE_FILE), state);
  }

  async #selectState(
    projectDirectory: string,
    state: DeliveryState,
  ): Promise<SelectedDeliveryState> {
    const preview = await this.#wechat.draftPreviewStatus(
      { snapshotHash: state.rootSnapshotHash, snapshotId: state.rootSnapshotId },
      this.#output,
    );
    const selected = selectedState(state, preview);
    await this.#writeState(projectDirectory, selected);
    return selected;
  }

  async #settleAgentPreview(
    projectDirectory: string,
    state: DeliveryState,
  ): Promise<{
    readonly previewOpened: boolean;
    readonly previewUrl?: string;
    readonly state: SelectedDeliveryState;
  }> {
    const silentOutput: WechatCliOutput = { writeStderr() {}, writeStdout() {} };
    let current = state;
    for (let attempt = 0; attempt < AGENT_PREVIEW_POLL_ATTEMPTS; attempt += 1) {
      const preview = await this.#wechat.draftPreviewStatus(
        { snapshotHash: current.rootSnapshotHash, snapshotId: current.rootSnapshotId },
        silentOutput,
      );
      const selected = selectedState(current, preview);
      await this.#writeState(projectDirectory, selected);
      if (preview.viewed) {
        return { previewOpened: true, state: selected };
      }
      current = selected;
      await this.#sleep(AGENT_PREVIEW_POLL_INTERVAL_MS);
    }
    const finalAgentPreview = await this.#wechat.draftPreviewStatus(
      { snapshotHash: current.rootSnapshotHash, snapshotId: current.rootSnapshotId },
      silentOutput,
    );
    const finalAgentState = selectedState(current, finalAgentPreview);
    await this.#writeState(projectDirectory, finalAgentState);
    if (finalAgentPreview.viewed) {
      return { previewOpened: true, state: finalAgentState };
    }
    current = finalAgentState;
    const refreshed = await this.#wechat.refreshDraftPreview(
      {
        browserMode: "system",
        snapshotHash: current.rootSnapshotHash,
        snapshotId: current.rootSnapshotId,
      },
      this.#output,
    );
    const refreshedState = { ...current, previewExpiresAt: refreshed.expiresAt };
    const preview = await this.#wechat.draftPreviewStatus(
      { snapshotHash: current.rootSnapshotHash, snapshotId: current.rootSnapshotId },
      silentOutput,
    );
    const selected = selectedState(refreshedState, preview);
    await this.#writeState(projectDirectory, selected);
    return {
      previewOpened: preview.viewed,
      ...(preview.viewed ? {} : { previewUrl: refreshed.url }),
      state: selected,
    };
  }

  async preview(options: {
    readonly browserMode?: BrowserMode;
    readonly choiceId?: string;
    readonly workItemId: string;
  }): Promise<WorkflowPreviewResult> {
    const unresolvedInputs = await this.#workflow.deliveryInputs(options.workItemId);
    return this.#withDeliveryLock(
      unresolvedInputs.projectDirectory,
      "generating-preview",
      async () => {
        const inputs = await this.#workflow.deliveryInputs(options.workItemId);
        return this.#previewLocked(options, inputs);
      },
    );
  }

  async #withDeliveryLock<T>(
    projectDirectory: string,
    activeOperation: ContentWorkflowActiveOperation,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await withLocalWrites(
        [
          path.join(projectDirectory, DELIVERY_STATE_FILE),
          path.join(projectDirectory, PROJECT_CONTEXT_FILE),
          path.join(projectDirectory, WORKFLOW_STATE_FILE),
        ],
        action,
        { activeOperation, failFastOnBusy: true },
      );
    } catch (error) {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw workflowBusyError(error);
      }
      throw error;
    }
  }

  async #stale(projectId: string, message: string): Promise<never> {
    const expected = (await this.#workflow.next({ projectId })).data.workItem.workItemId;
    throw new WorkflowCliError(
      "DXC_WORK_ITEM_STALE",
      message,
      { workItemId: expected },
      {
        expected,
        field: "workItemId",
        recovery: "丢弃过期 ID，原样使用 expected 返回的当前 workItemId 重新生成预览。",
        retryable: false,
      },
    );
  }

  async #previewLocked(
    options: {
      readonly browserMode?: BrowserMode;
      readonly choiceId?: string;
      readonly workItemId: string;
    },
    inputs: WorkflowDeliveryInputs,
    requested?: { target: ArticleWechatTarget; receipt?: Receipt; template?: WechatTemplateId },
  ): Promise<WorkflowPreviewResult> {
    const work = options.workItemId;
    const dir = inputs.projectDirectory;
    let existingState = await this.#readStateIfPresent(dir);
    if (existingState && existingState.projectId !== inputs.project.projectId)
      return unresolved("交付记录与当前文章不一致。");
    if (existingState?.pending) existingState = await this.#recover(dir, existingState);
    let confirmedTemplateId = existingState?.confirmedTemplateId;
    const sameRound = existingState?.previewWorkItemId === work;
    let targetIntentId = requested?.receipt?.intentId;
    let pinned = requested?.target;
    if (existingState?.intentId) {
      const previous = await this.#wechat.publishingDraftStatus(
        existingState.intentId,
        this.#output,
      );
      const i = previous.intent;
      if (
        i.id !== existingState.intentId ||
        (i.delivery && i.delivery.projectId !== inputs.project.projectId)
      )
        return unresolved();
      const deleted = i.operation === "DELETE" && i.status === "SUCCEEDED" && i.progress.terminal;
      const diagnostics = deleted ? undefined : await this.#diagnostics(previous);
      const previousCompleted = !!(diagnostics && verifiedReceipt(previous, diagnostics));
      const revisable =
        !sameRound &&
        i.status === "FAILED" &&
        i.progress.terminal &&
        diagnostics?.reason.draftEffect === "not-created" &&
        diagnostics.reason.recoveryKind === "revise-input";
      if (!deleted && !revisable && !previousCompleted) {
        if (!isSelectedDeliveryState(existingState)) await this.#selectState(dir, existingState);
        return {
          command: "workflow.preview",
          ok: true,
          data: {
            project: inputs.project,
            workItem: {
              workItemId: work,
              skill: "dxc-wechat-publisher",
              stage: "delivery",
              nextAction: { type: "preview" },
            },
            status: "needs-attention",
            message:
              i.status === "SUCCEEDED"
                ? "原稿回读未全部通过，请先核对原操作。"
                : (diagnostics?.reason.message ?? "原稿尚未核实，不重复写入。"),
            ...(diagnostics ? { reason: diagnostics.reason } : {}),
            ...(i.errorCode ? { errorCode: i.errorCode } : {}),
          },
        };
      }
      if (deleted) {
        if (!i.targetIntentId) return unresolved();
        existingState = {
          ...existingState,
          receipts: existingState.receipts?.filter((r) => r.intentId !== i.targetIntentId) ?? [],
        };
      }
      if (previousCompleted && diagnostics) {
        if (
          !confirmedTemplateId &&
          existingState.templateId &&
          existingState.selectedSnapshotHash === i.snapshotHash
        ) {
          confirmedTemplateId = existingState.templateId;
          existingState = { ...existingState, confirmedTemplateId };
          await this.#writeState(dir, existingState);
        }
        existingState = await this.#remember(
          dir,
          existingState,
          previous,
          diagnostics,
          inputs.title,
        );
        if (sameRound && isSelectedDeliveryState(existingState) && i.mediaId) {
          const fingerprint = deliveryBindingFingerprint(existingState);
          const confirm = await this.#workflow.issueDeliveryConfirmation(
            work,
            fingerprint,
            existingState.previewExpiresAt,
            existingState.accountId,
          );
          const completed = await this.#workflow.completeDelivery(
            confirm.data.workItem.workItemId,
            fingerprint,
            { intentId: i.id, mediaId: i.mediaId },
          );
          return {
            command: "workflow.preview",
            ok: true,
            data: {
              status: "recovered",
              message: "原微信草稿已完成并通过回读核验，未再次写入。",
              template: {
                id: existingState.templateId,
                displayName: getWechatTemplate(existingState.templateId).name,
              },
              project: inputs.project,
              workItem: await this.#managementWorkItem(
                completed.data.workItem.workItemId,
                existingState,
                inputs.title,
              ),
            },
          };
        }
        if (!existingState.previewWorkItemId && !existingState.receipts?.length)
          return unresolved();
      }
      if (revisable && !requested && !inputs.targets) {
        pinned = existingState.target;
        targetIntentId = existingState.targetIntentId;
      }
    }
    const accounts = await deliveryTargets(this.#wechat, this.#output);
    if (!requested && sameRound && existingState && !existingState.intentId) {
      if (options.choiceId) return rejectChoice(options.choiceId, work);
      if (existingState.bindingStale) return unresolved("原授权已变更，请重新指定本篇公众号。");
      pinned =
        existingState.target ?? accounts.find((a) => a.accountId === existingState?.accountId);
      if (!pinned)
        throw new WechatCliError("WECHAT_BINDING_STALE", "原公众号已不可用，请重新明确选择。");
      targetIntentId = existingState.targetIntentId;
    }
    if (
      !requested &&
      !sameRound &&
      !inputs.targets &&
      existingState?.target &&
      !existingState.intentId
    ) {
      pinned = existingState.target;
    }
    if (pinned) assertTarget(accounts, pinned);
    if (inputs.targets && !requested)
      for (const candidate of inputs.targets) assertTarget(accounts, candidate);
    const eligible = pinned ? [pinned] : (inputs.targets ?? accounts);
    const receipts = existingState?.receipts ?? [];
    const askOperation =
      !requested &&
      !pinned &&
      receipts.length > 0 &&
      (!inputs.targets ||
        (existingState?.accountId === eligible[0]?.accountId &&
          eligible.length === 1 &&
          receipts.some((r) => r.accountId === eligible[0]?.accountId)));
    const candidates = draftOptions(work, eligible, askOperation ? receipts : [], false);
    let target = pinned;
    if (options.choiceId !== undefined) {
      const selected = candidates.find((c) => c.choice.choiceId === options.choiceId);
      if (!selected || pinned || (!askOperation && eligible.length === 1 && !inputs.targets))
        return rejectChoice(options.choiceId, work);
      target = selected.target;
      targetIntentId = selected.receipt?.intentId;
    } else if (!target) {
      if (askOperation || eligible.length > 1) {
        return {
          command: "workflow.preview",
          ok: true,
          data: {
            project: inputs.project,
            status: askOperation ? "operation-selection-required" : "account-selection-required",
            workItem: {
              workItemId: work,
              stage: "delivery",
              skill: "dxc-wechat-publisher",
              nextAction: {
                type: "select-choice",
                purpose: askOperation ? "wechat-delivery-operation" : "wechat-account",
                choices: candidates.map((c) => c.choice),
              },
            },
          },
        };
      }
      target = eligible[0]!;
    }
    const account = { ...target, id: target.accountId };
    const deliveryOperation = targetIntentId ? "UPDATE" : "CREATE";
    if (targetIntentId) {
      const receipt = receipts.find(
        (r) => r.intentId === targetIntentId && r.accountId === account.id,
      );
      if (!receipt) return unresolved();
      await this.#checkReceipt(receipt, inputs.project.projectId);
    }
    if (
      existingState?.projectId === inputs.project.projectId &&
      existingState.intentId === undefined &&
      existingState.previewWorkItemId === options.workItemId &&
      !existingState.bindingStale &&
      existingState.accountId === account.id
    ) {
      const selected = await this.#selectState(inputs.projectDirectory, existingState);
      const browserMode = options.browserMode ?? "agent";
      const refreshed = await this.#wechat.refreshDraftPreview(
        {
          browserMode,
          snapshotHash: selected.rootSnapshotHash,
          snapshotId: selected.rootSnapshotId,
        },
        this.#output,
      );
      let refreshedState = { ...selected, previewExpiresAt: refreshed.expiresAt };
      await this.#writeState(inputs.projectDirectory, refreshedState);
      let previewOpened: boolean;
      let previewUrl: string | undefined;
      if (browserMode === "agent") {
        const settled = await this.#settleAgentPreview(inputs.projectDirectory, refreshedState);
        refreshedState = settled.state;
        previewOpened = settled.previewOpened;
        previewUrl = settled.previewUrl;
      } else {
        const status = await this.#wechat.draftPreviewStatus(
          {
            snapshotHash: refreshedState.rootSnapshotHash,
            snapshotId: refreshedState.rootSnapshotId,
          },
          this.#output,
        );
        refreshedState = selectedState(refreshedState, status);
        await this.#writeState(inputs.projectDirectory, refreshedState);
        previewOpened = status.viewed;
        previewUrl = status.viewed ? undefined : refreshed.url;
      }
      const confirmation = await this.#workflow.issueDeliveryConfirmation(
        options.workItemId,
        deliveryBindingFingerprint(refreshedState),
        refreshedState.previewExpiresAt,
        refreshedState.accountId,
      );
      return {
        command: "workflow.preview",
        data: {
          ...confirmation.data,
          expiresAt: refreshedState.previewExpiresAt,
          message: previewOpened
            ? "最终不可变预览已经实际打开；请先核对页面容量提示，若超限则选择较轻模板或由作者决定精简内容。预检通过后，再核对公众号、模板、标题、正文和全部素材并明确确认。"
            : "系统尚未记录最终预览已打开；请使用返回的短时链接查看后再确认。",
          previewOpened,
          ...(previewUrl === undefined ? {} : { previewUrl }),
          status: "ready",
          template: { displayName: refreshedState.templateName, id: refreshedState.templateId },
        },
        ok: true,
      };
    }

    const snapshotInputs = await this.#workflow.deliveryInputs(options.workItemId);
    const browserMode = options.browserMode ?? "agent";
    const round = { projectId: inputs.project.projectId, roundId: randomUUID() };
    const delivery: PublishingDeliveryScope = targetIntentId
      ? { ...round, operation: "UPDATE", targetIntentId }
      : { ...round, operation: "CREATE" };
    const templateId = requested?.template ?? confirmedTemplateId;
    const preview = await this.#wechat.previewDraft(
      {
        delivery,
        loginContext: account.context,
        bindingVersion: account.bindingVersion,
        accountId: account.id,
        articleFile: snapshotInputs.articleFile,
        articleSha256: snapshotInputs.articleSha256,
        articleSource: snapshotInputs.articleSource,
        assetsDirectory: snapshotInputs.assetsDirectory,
        browserMode,
        coverFile: "auto",
        ...(templateId === undefined ? {} : { templateId }),
        title: snapshotInputs.title,
        visualPlanFile: snapshotInputs.visualPlanFile,
        visualPlanSha256: snapshotInputs.visualPlanSha256,
        visualPlanSource: snapshotInputs.visualPlanSource,
      },
      this.#output,
    );
    const initialState: DeliveryState = {
      target,
      delivery,
      articleTitle: inputs.title,
      receipts,
      lastNumber: existingState?.lastNumber ?? 0,
      accountId: account.id,
      ...(confirmedTemplateId === undefined ? {} : { confirmedTemplateId }),
      idempotencyKey: `dxc:${inputs.project.projectId}:${preview.snapshot.snapshotHash}`,
      operation: deliveryOperation,
      previewExpiresAt: preview.preview.expiresAt,
      previewWorkItemId: options.workItemId,
      projectId: inputs.project.projectId,
      retryAttempt: 0,
      rootSnapshotHash: preview.snapshot.snapshotHash,
      rootSnapshotId: preview.snapshot.id,
      ...(targetIntentId === undefined ? {} : { targetIntentId }),
      version: 1,
    };
    await this.#writeState(inputs.projectDirectory, initialState);
    let state: SelectedDeliveryState;
    let previewOpened: boolean;
    let previewUrl: string | undefined;
    if (browserMode === "agent") {
      const settled = await this.#settleAgentPreview(inputs.projectDirectory, initialState);
      state = settled.state;
      previewOpened = settled.previewOpened;
      previewUrl = settled.previewUrl;
    } else {
      const status = await this.#wechat.draftPreviewStatus(
        { snapshotHash: initialState.rootSnapshotHash, snapshotId: initialState.rootSnapshotId },
        this.#output,
      );
      state = selectedState(initialState, status);
      await this.#writeState(inputs.projectDirectory, state);
      previewOpened = status.viewed;
      previewUrl = status.viewed ? undefined : preview.preview.url;
    }
    const confirmation = await this.#workflow.issueDeliveryConfirmation(
      options.workItemId,
      deliveryBindingFingerprint(state),
      state.previewExpiresAt,
      state.accountId,
    );
    return {
      command: "workflow.preview",
      data: {
        ...confirmation.data,
        expiresAt: state.previewExpiresAt,
        message: previewOpened
          ? "最终不可变预览已经实际打开；请先核对页面容量提示，若超限则选择较轻模板或由作者决定精简内容。预检通过后，再核对公众号、模板、标题、正文和全部素材并明确确认。"
          : "系统尚未记录最终预览已打开；请使用返回的短时链接查看后再确认。",
        previewOpened,
        ...(previewUrl === undefined ? {} : { previewUrl }),
        status: "ready",
        template: { displayName: state.templateName, id: state.templateId },
      },
      ok: true,
    };
  }

  async #terminal(initial: PublishingDraftIntentResponse): Promise<PublishingDraftIntentResponse> {
    let current = initial;
    for (let attempt = 0; attempt < MAXIMUM_POLL_ATTEMPTS; attempt += 1) {
      if (current.intent.progress.terminal) {
        return current;
      }
      await this.#sleep(Math.max(1, current.intent.progress.pollAfterSeconds ?? 2) * 1_000);
      current = await this.#wechat.publishingDraftStatus(current.intent.id, this.#output);
      const i = current.intent;
      const original = initial.intent;
      if (
        i.id !== original.id ||
        i.accountId !== original.accountId ||
        i.bindingVersion !== original.bindingVersion ||
        i.operation !== original.operation ||
        i.targetIntentId !== original.targetIntentId ||
        i.snapshotHash !== original.snapshotHash ||
        !sameDeliveryScope(i.delivery, original.delivery)
      )
        return unresolved("回读与原草稿操作不一致，未继续写入。");
    }
    return current;
  }

  async #diagnostics(
    result: PublishingDraftIntentResponse,
  ): Promise<PublishingDraftAttentionDiagnostics> {
    try {
      return await this.#wechat.publishingDraftDiagnostics(result.intent.id, this.#output);
    } catch (error) {
      this.#report("diagnostics", error);
      return {
        ...(result.intent.errorCode === undefined ? {} : { errorCode: result.intent.errorCode }),
        intentId: result.intent.id,
        reason: {
          draftEffect:
            result.intent.status === "SUCCEEDED" || result.intent.status === "VERIFYING"
              ? "exists"
              : result.intent.status === "CREATING_DRAFT" ||
                  result.intent.status === "CREATED_UNVERIFIED"
                ? "may-exist"
                : "not-created",
          message: result.intent.progress.message,
          nextAction: result.intent.progress.nextAction,
          phase: "unknown",
          recoveryKind: "stop",
          retryAllowed: false,
        },
        status: result.intent.status,
        ...(result.intent.verification === undefined
          ? {}
          : {
              verification: {
                ...result.intent.verification,
                coverMatched: null,
                imageMismatches: [],
              },
            }),
      };
    }
  }

  async deliver(options: {
    readonly browserMode?: BrowserMode;
    readonly confirmed: boolean;
    readonly workItemId: string;
  }): Promise<WorkflowDeliverResult> {
    if (!options.confirmed) {
      throw new WechatCliError(
        "DXC_DRAFT_CONFIRMATION_REQUIRED",
        "请先查看微信预览并明确确认创建草稿。",
      );
    }
    const unresolvedInputs = await this.#workflow.deliveryInputs(options.workItemId);
    return this.#withDeliveryLock(unresolvedInputs.projectDirectory, "delivering-draft", () =>
      this.#deliverLocked(options, unresolvedInputs),
    );
  }

  async reopenPreview(options: {
    readonly browserMode?: BrowserMode;
    readonly workItemId: string;
  }): Promise<WorkflowPreviewResult> {
    const inputs = await this.#workflow.deliveryInputs(options.workItemId);
    const state = await this.#readState(inputs.projectDirectory);
    if (state.projectId !== inputs.project.projectId || state.previewWorkItemId === undefined) {
      return this.#stale(inputs.project.projectId, "预览恢复句柄已经失效；请使用当前工作项继续。");
    }
    return this.preview({
      ...(options.browserMode === undefined ? {} : { browserMode: options.browserMode }),
      workItemId: state.previewWorkItemId,
    });
  }

  async #deliverLocked(
    options: {
      readonly browserMode?: BrowserMode;
      readonly confirmed: boolean;
      readonly workItemId: string;
    },
    unresolvedInputs: WorkflowDeliveryInputs,
  ): Promise<WorkflowDeliverResult> {
    const storedState = await this.#recover(
      unresolvedInputs.projectDirectory,
      await this.#readState(unresolvedInputs.projectDirectory),
    );
    if (storedState.delivery && storedState.intentId) {
      const original = await this.#wechat.publishingDraftStatus(storedState.intentId, this.#output);
      if (
        original.intent.id !== storedState.intentId ||
        !sameDeliveryScope(original.intent.delivery, storedState.delivery) ||
        !verifiedReceipt(original, await this.#diagnostics(original))
      )
        return unresolved();
    }
    const previous = isSelectedDeliveryState(storedState)
      ? { ...storedState, templateName: storedState.templateName ?? storedState.templateId }
      : await this.#selectState(unresolvedInputs.projectDirectory, storedState);
    const bindingFingerprint = deliveryBindingFingerprint(previous);
    const inputs = await this.#workflow.resolveDeliveryConfirmation(
      options.workItemId,
      bindingFingerprint,
      previous.accountId,
    );
    if (previous.projectId !== inputs.project.projectId) {
      return this.#stale(inputs.project.projectId, "预览不属于当前文章；请重新生成微信预览。");
    }
    if (previous.target && !previous.intentId) {
      assertTarget(await deliveryTargets(this.#wechat, this.#output), previous.target);
      if (previous.targetIntentId) {
        const target = previous.receipts?.find(
          (r) => r.intentId === previous.targetIntentId && r.accountId === previous.accountId,
        );
        if (!target) return unresolved();
        await this.#checkReceipt(target, previous.projectId);
      }
    }
    const preview = await this.#wechat.draftPreviewStatus(
      { snapshotHash: previous.rootSnapshotHash, snapshotId: previous.rootSnapshotId },
      this.#output,
    );
    let state = selectedState(previous, preview);
    const selectionChanged = deliveryBindingFingerprint(state) !== bindingFingerprint;
    let effectiveBindingFingerprint = bindingFingerprint;
    let effectiveWorkItemId = options.workItemId;
    let previewOpened = preview.viewed;
    let previewUrl: string | undefined;
    if (selectionChanged) {
      await this.#writeState(inputs.projectDirectory, state);
    }
    if (
      inputs.confirmationChangeReason === "account" ||
      !preview.viewed ||
      preview.preflightOk === false
    ) {
      await this.#writeState(inputs.projectDirectory, state);
      const browserMode = options.browserMode ?? "agent";
      let expiresAt = state.previewExpiresAt;
      if (!preview.viewed) {
        const refreshed = await this.#wechat.refreshDraftPreview(
          {
            browserMode,
            snapshotHash: state.rootSnapshotHash,
            snapshotId: state.rootSnapshotId,
          },
          this.#output,
        );
        expiresAt = refreshed.expiresAt;
        state = { ...state, previewExpiresAt: expiresAt };
        await this.#writeState(inputs.projectDirectory, state);
        if (browserMode === "agent") {
          const settled = await this.#settleAgentPreview(inputs.projectDirectory, state);
          state = settled.state;
          previewOpened = settled.previewOpened;
          previewUrl = settled.previewUrl;
          expiresAt = state.previewExpiresAt;
        } else if (!preview.viewed) {
          previewUrl = refreshed.url;
        }
      }
      const confirmation = await this.#workflow.issueDeliveryConfirmation(
        (await this.#workflow.next({ projectId: state.projectId })).data.workItem.workItemId,
        deliveryBindingFingerprint(state),
        expiresAt,
        state.accountId,
      );
      const message =
        preview.preflightOk === false
          ? "当前排版超出微信限制，请在预览中更换模板或修改文章。"
          : inputs.confirmationChangeReason === "account"
            ? previewOpened
              ? "已切换公众号，旧预览确认失效。新预览已打开，请重新确认。"
              : "已切换公众号，旧预览确认失效。正在打开新预览；查看后请重新确认。"
            : state.templateId !== previous.templateId
              ? previewOpened
                ? "已切换模板，旧预览确认失效。新预览已打开，请重新确认。"
                : "已切换模板，旧预览确认失效。正在打开新预览；查看后请重新确认。"
              : previewOpened
                ? "最终预览选择已经变化，旧确认失效。新预览已打开，请重新确认。"
                : "最终预览尚未成功打开。正在打开新预览；查看后请重新确认。";
      return {
        command: "workflow.deliver",
        data: {
          draftCreated: false,
          expiresAt,
          message,
          previewOpened,
          ...(previewUrl === undefined ? {} : { previewUrl }),
          project: inputs.project,
          status: "preview-required",
          template: {
            displayName: state.templateName,
            id: state.templateId,
            selectionRevision: state.selectionRevision,
          },
          workItem: confirmation.data.workItem,
        },
        ok: true,
      };
    }
    if (selectionChanged) {
      const confirmation = await this.#workflow.issueDeliveryConfirmation(
        (await this.#workflow.next({ projectId: state.projectId })).data.workItem.workItemId,
        deliveryBindingFingerprint(state),
        state.previewExpiresAt,
        state.accountId,
      );
      effectiveBindingFingerprint = deliveryBindingFingerprint(state);
      effectiveWorkItemId = confirmation.data.workItem.workItemId;
    }
    const template = {
      displayName: state.templateName,
      id: state.templateId,
      selectionRevision: state.selectionRevision,
    };

    let result: PublishingDraftIntentResponse;
    const alreadySubmitted = !!state.intentId;
    let attemptStarted = false;
    try {
      if (state.intentId) {
        result = await this.#wechat.publishingDraftStatus(state.intentId, this.#output);
        if (result.intent.id !== state.intentId) return unresolved();
      } else {
        const pending: Pending = {
          key: state.idempotencyKey,
          accountId: state.accountId,
          snapshotHash: state.selectedSnapshotHash,
          ...(state.delivery
            ? { delivery: state.delivery, bindingVersion: state.target?.bindingVersion }
            : {}),
        };
        const submitting = { ...state, pending };
        const request = {
          beforeSubmit: async () => {
            await this.#writeState(inputs.projectDirectory, submitting);
            attemptStarted = true;
          },
          ...(state.delivery
            ? { delivery: state.delivery, loginContext: state.target!.context }
            : {}),
          accountId: state.accountId,
          confirmed: true,
          idempotencyKey: state.idempotencyKey,
          selectedSnapshotHash: state.selectedSnapshotHash,
          selectedSnapshotId: state.selectedSnapshotId,
          selectionRevision: state.selectionRevision,
          snapshotHash: state.rootSnapshotHash,
          snapshotId: state.rootSnapshotId,
          templateId: state.templateId,
        };
        result =
          state.operation === "UPDATE" && state.targetIntentId
            ? await this.#wechat.updateDraft(
                { ...request, targetIntentId: state.targetIntentId },
                this.#output,
              )
            : await this.#wechat.createDraft(request, this.#output);
        const recorded = await this.#recordIntent(inputs.projectDirectory, submitting, result);
        if (!isSelectedDeliveryState(recorded)) return unresolved();
        state = recorded;
        result = await this.#terminal(result);
      }
    } catch (error) {
      if (
        error instanceof WechatCliError &&
        ["WECHAT_BINDING_STALE", "PUBLISHING_ACCOUNT_UNAVAILABLE"].includes(error.code) &&
        !state.intentId
      ) {
        await this.#writeState(inputs.projectDirectory, { ...state, bindingStale: true });
        return this.#stale(
          inputs.project.projectId,
          "原公众号已停用或重新授权，请核对该号并重新查看预览。",
        );
      }
      if (
        error instanceof WechatCliError &&
        (error.code === "PUBLISHING_APPROVAL_STALE" || error.code === "PUBLISHING_PREVIEW_REQUIRED")
      ) {
        this.#report("approval-race", error);
        return this.#recoverApprovalRace(inputs, state, options.browserMode ?? "agent");
      }
      this.#report("submit-or-read", error);
      if (
        !alreadySubmitted &&
        attemptStarted &&
        !(error instanceof WechatCliError && error.code === "DXC_DELIVERY_UNRESOLVED")
      )
        return unresolved();
      throw error;
    }
    state = {
      ...state,
      confirmedTemplateId: state.templateId,
      intentId: result.intent.id,
    };
    await this.#writeState(inputs.projectDirectory, state);

    let diagnostics =
      result.intent.status === "FAILED" ? await this.#diagnostics(result) : undefined;
    if (
      result.intent.status === "FAILED" &&
      !state.delivery &&
      state.retryAttempt === 0 &&
      diagnostics?.reason.retryAllowed === true
    ) {
      const key = `dxc:retry:${result.intent.id}:1`;
      const submitting = {
        ...state,
        retryAttempt: 1,
        pending: {
          key,
          accountId: state.accountId,
          snapshotHash: state.selectedSnapshotHash,
          ...(state.delivery
            ? { delivery: state.delivery, bindingVersion: state.target?.bindingVersion }
            : {}),
        },
      };
      await this.#writeState(inputs.projectDirectory, submitting);
      result = await this.#wechat.retryFailedDraft(
        { idempotencyKey: key, previousIntentId: result.intent.id },
        this.#output,
      );
      const recorded = await this.#recordIntent(inputs.projectDirectory, submitting, result);
      if (!isSelectedDeliveryState(recorded)) return unresolved();
      state = recorded;
      result = await this.#terminal(result);
      diagnostics = undefined;
    }

    if (
      !state.delivery &&
      result.intent.status === "CREATED_UNVERIFIED" &&
      result.intent.errorCode !== "WECHAT_BINDING_STALE" &&
      result.intent.mediaId !== undefined
    ) {
      try {
        result = await this.#terminal(
          await this.#wechat.reverifyDraft(result.intent.id, this.#output),
        );
        diagnostics = undefined;
      } catch (error) {
        this.#report("readback", error);
        // The original external effect may exist. Keep the intent and only return diagnostics.
      }
    }

    if (result.intent.status === "SUCCEEDED" && result.intent.mediaId !== undefined) {
      const completedDiagnostics = await this.#diagnostics(result);
      if (
        verifiedReceipt(result, completedDiagnostics) &&
        completedVerification(completedDiagnostics.verification)
      ) {
        const recorded = await this.#remember(
          inputs.projectDirectory,
          state,
          result,
          completedDiagnostics,
          inputs.title,
        );
        if (!isSelectedDeliveryState(recorded)) return unresolved();
        state = recorded;
        const completed = await this.#workflow.completeDelivery(
          effectiveWorkItemId,
          effectiveBindingFingerprint,
          {
            intentId: result.intent.id,
            mediaId: result.intent.mediaId,
          },
        );
        return {
          command: "workflow.deliver",
          data: {
            project: inputs.project,
            status: "completed",
            message: `${state.target ? wechatAccountLabel(state.target) : "目标公众号"}《${inputs.title}》草稿已${state.operation === "UPDATE" ? "覆盖" : "创建"}并通过回读核验。`,
            template,
            verification: completedDiagnostics.verification,
            workItem: await this.#managementWorkItem(
              completed.data.workItem.workItemId,
              state,
              inputs.title,
            ),
          },
          ok: true,
        };
      }
      diagnostics = {
        ...completedDiagnostics,
        reason: {
          draftEffect: "exists",
          message: "草稿已创建，但五字段或图片身份回读尚未全部通过。",
          nextAction: "保留原 intent，只读核验后继续。",
          phase: "draft-readback",
          recoveryKind: "reverify",
          retryAllowed: false,
        },
      };
    }
    diagnostics ??= await this.#diagnostics(result);
    return {
      command: "workflow.deliver",
      data: {
        ...(result.intent.errorCode === undefined ? {} : { errorCode: result.intent.errorCode }),
        intentId: result.intent.id,
        message: diagnostics.reason.message,
        reason: diagnostics.reason,
        status: "needs-attention",
        template,
        ...(result.intent.verification === undefined
          ? {}
          : { verification: result.intent.verification }),
        ...(diagnostics.verification === undefined
          ? {}
          : { verificationDetails: diagnostics.verification }),
      },
      ok: true,
    };
  }

  async #recoverApprovalRace(
    inputs: WorkflowDeliveryInputs,
    previous: SelectedDeliveryState,
    browserMode: BrowserMode,
  ): Promise<WorkflowDeliverResult> {
    const preview = await this.#wechat.draftPreviewStatus(
      { snapshotHash: previous.rootSnapshotHash, snapshotId: previous.rootSnapshotId },
      this.#output,
    );
    let state = selectedState(previous, preview);
    let expiresAt = state.previewExpiresAt;
    let previewOpened = preview.viewed;
    let previewUrl: string | undefined;
    await this.#writeState(inputs.projectDirectory, state);
    if (!preview.viewed) {
      const refreshed = await this.#wechat.refreshDraftPreview(
        {
          browserMode,
          snapshotHash: state.rootSnapshotHash,
          snapshotId: state.rootSnapshotId,
        },
        this.#output,
      );
      expiresAt = refreshed.expiresAt;
      state = { ...state, previewExpiresAt: expiresAt };
      await this.#writeState(inputs.projectDirectory, state);
      if (browserMode === "agent") {
        const settled = await this.#settleAgentPreview(inputs.projectDirectory, state);
        state = settled.state;
        previewOpened = settled.previewOpened;
        previewUrl = settled.previewUrl;
        expiresAt = state.previewExpiresAt;
      } else {
        previewUrl = refreshed.url;
      }
    }
    const confirmation = await this.#workflow.issueDeliveryConfirmation(
      (await this.#workflow.next({ projectId: state.projectId })).data.workItem.workItemId,
      deliveryBindingFingerprint(state),
      expiresAt,
      state.accountId,
    );
    return {
      command: "workflow.deliver",
      data: {
        draftCreated: false,
        expiresAt,
        message: previewOpened
          ? "确认期间最终模板发生了变化，草稿尚未创建；请按当前已打开的预览重新确认。"
          : "确认期间最终模板发生了变化，草稿尚未创建；请查看新预览后重新确认。",
        previewOpened,
        ...(previewUrl === undefined ? {} : { previewUrl }),
        project: inputs.project,
        status: "preview-required",
        template: {
          displayName: state.templateName,
          id: state.templateId,
          selectionRevision: state.selectionRevision,
        },
        workItem: confirmation.data.workItem,
      },
      ok: true,
    };
  }
}
