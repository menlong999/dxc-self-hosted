import os from "node:os";

import cliPackage from "../package.json" with { type: "json" };

import {
  CONTENT_MEMORY_APPLICATION_MODES,
  CONTENT_MEMORY_KINDS,
  contentKnowledgeErrorResultSchema,
  contentMemoryErrorResultSchema,
  contentProfileErrorResultSchema,
  contentProjectErrorResultSchema,
  contentWorkflowErrorResultSchema,
  contentWorkflowAdvanceResultSchema,
  contentWorkflowNextResultSchema,
  wechatSetupResultSchema,
  deviceLogoutResultSchema,
  type ContentKnowledgeCommand,
  type ContentAuthorSignalAction,
  type ContentMemoryInput,
} from "@dxc/contracts";
import { Command, CommanderError } from "commander";

import { runDoctor } from "./doctor.js";
import { AuthorLearningLifecycle } from "./author-learning.js";
import { AuthorSignalsCli } from "./author-signals.js";
import type * as KnowledgeModule from "./knowledge.js";
import type { KnowledgeCli } from "./knowledge.js";
import { LocalStateError } from "./local-state.js";
import { ContentMemoryCli, ContentMemoryCliError, ProfileCli, ProfileCliError } from "./profile.js";
import { ProjectCli, ProjectCliError } from "./project.js";
import {
  SkillInstaller,
  SKILL_INSTALL_TARGETS,
  SkillInstallerError,
  resolveSkillInstallDirectory,
  type SkillInstallTarget,
  type SkillHostEnvironment,
} from "./skills.js";
import {
  WechatCli,
  WechatCliError,
  type BrowserMode,
  type WechatCliDependencies,
} from "./wechat.js";
import { WorkflowDeliveryCli } from "./workflow-delivery.js";
import { workflowBusyError, WorkflowCli, WorkflowCliError } from "./workflow.js";
import { resolveUserPath } from "./user-path.js";
import { checkForUpdate, type UpdateCheckDependencies } from "./update-check.js";

export interface CliContext {
  readonly currentDirectory: string;
  readonly homeDirectory: string;
  readonly invocationCommand?: string;
  readonly hostEnvironment?: SkillHostEnvironment;
  readonly nodeVersion: string;
  readonly setExitCode: (code: number) => void;
  readonly writeMachineFrame?: (value: string) => void;
  readonly writeStderr: (value: string) => void;
  readonly writeStdout: (value: string) => void;
  readonly wechatDependencies?: WechatCliDependencies;
  readonly updateDependencies?: UpdateCheckDependencies;
}

function processContext(): CliContext {
  return {
    currentDirectory: process.cwd(),
    homeDirectory: os.homedir(),
    hostEnvironment: {
      ...(process.env["CODEX_HOME"] ? { CODEX_HOME: process.env["CODEX_HOME"] } : {}),
      ...(process.env["CLAUDE_CONFIG_DIR"]
        ? { CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"] }
        : {}),
    },
    nodeVersion: process.version,
    setExitCode(code) {
      process.exitCode = code;
    },
    writeMachineFrame(value) {
      process.stderr.write(value);
    },
    writeStderr(value) {
      process.stderr.write(value);
    },
    writeStdout(value) {
      process.stdout.write(value);
    },
  };
}

function writeJson(context: CliContext, value: unknown): void {
  const json = JSON.stringify(value);
  context.writeStdout(`${json}\n`);
  context.writeMachineFrame?.(`DXC_RESULT ${json}\n`);
}

function articleDelivery(context: CliContext, json?: boolean) {
  return new WorkflowDeliveryCli({
    workflow: workflowCli(context),
    wechat: new WechatCli(context.wechatDependencies),
    output: json
      ? {
          writeStdout() {},
          writeStderr(value: string) {
            if (
              value.startsWith("DXC_BROWSER_EVENT ") ||
              value.startsWith('{"operation":"workflow.delivery"')
            )
              context.writeStderr(value);
          },
        }
      : context,
  });
}

function workflowCli(context: CliContext): WorkflowCli {
  return new WorkflowCli({
    currentDirectory: context.currentDirectory,
    homeDirectory: context.homeDirectory,
  });
}

function positiveInteger(value: string, name = "value"): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CommanderError(1, "DXC_OPTION_INVALID", `${name} must be a positive integer`);
  }
  return parsed;
}

function skillInstallTarget(value: string): SkillInstallTarget {
  if (!(SKILL_INSTALL_TARGETS as readonly string[]).includes(value)) {
    throw new CommanderError(
      1,
      "DXC_OPTION_INVALID",
      `target must be ${SKILL_INSTALL_TARGETS.join(", ")}`,
    );
  }
  return value as SkillInstallTarget;
}

function browserMode(value: string): BrowserMode {
  if (value !== "agent" && value !== "system") {
    throw new CommanderError(1, "DXC_OPTION_INVALID", "browser must be agent or system");
  }
  return value;
}

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function localStateActionError(command: string): {
  readonly code: string;
  readonly message: string;
  readonly recovery: string;
  readonly retryable: false;
} {
  if (command.startsWith("profile.")) {
    return {
      code: "DXC_PROFILE_IO_FAILED",
      message: "无法写入本地画像状态。",
      recovery: "请授予当前用户目录写权限后重新执行同一画像动作。",
      retryable: false,
    };
  }
  if (command.startsWith("memory.")) {
    return {
      code: "DXC_MEMORY_IO_FAILED",
      message: "无法写入本地记忆状态。",
      recovery: "请授予当前用户目录写权限后重新执行同一记忆动作。",
      retryable: false,
    };
  }
  if (command.startsWith("knowledge.")) {
    return {
      code: "DXC_KNOWLEDGE_IO_FAILED",
      message: "无法写入本地知识状态。",
      recovery: "请授予当前用户目录写权限后重新执行同一知识动作。",
      retryable: false,
    };
  }
  if (command.startsWith("project.")) {
    return {
      code: "DXC_PROJECT_IO_FAILED",
      message: "无法写入本地项目状态。",
      recovery: "请授予当前用户目录写权限后重新执行同一项目动作。",
      retryable: false,
    };
  }
  return {
    code: "DXC_WORKFLOW_IO_FAILED",
    message: "无法写入本地工作流状态。",
    recovery: "请授予当前项目或用户目录写权限后重新执行同一工作流动作。",
    retryable: false,
  };
}

function actionError(
  error: unknown,
  command: string,
): {
  readonly actual?: string;
  readonly allowed?: readonly string[];
  readonly candidates?: readonly string[];
  readonly code: string;
  readonly details?: unknown;
  readonly errorCodes?: readonly string[];
  readonly expected?: string;
  readonly field?: string;
  readonly fields?: Readonly<Record<string, boolean | number | string>>;
  readonly message: string;
  readonly reason?: string;
  readonly recovery: string;
  readonly retryAllowed?: boolean;
  readonly retryable: boolean;
} {
  if (error instanceof LocalStateError) {
    if (error.failure === "busy" && command.startsWith("workflow.")) {
      return actionError(workflowBusyError(error), command);
    }
    const result = localStateActionError(command);
    return {
      ...result,
      actual:
        error.ioCode ?? (error.permissionDenied ? "permission-denied" : "local-state-unavailable"),
      recovery:
        error.ioCode === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"
          ? "宿主文件操作结果未知。请停止写入并报告此错误；先只读核实当前状态，不自动重试或更换保存位置。"
          : error.permissionDenied
            ? "当前执行环境拒绝访问本地状态目录。请通过宿主权限机制授权该目录；自然语言同意或工作目录 doctor 通过不代表沙箱权限已经改变。执行环境确实获准后，再明确要求继续原动作；不要修改全局安全配置、放宽目录权限或搬迁文章。"
            : "本地状态读写未完成，原因尚未确定。请先检查目标目录和当前执行环境；查明并解决后再明确要求继续原动作，不自动重试。",
    };
  }
  if (error instanceof WechatCliError) {
    const fields = error.fields ?? {};
    const details: Record<string, boolean | number | string> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (
        ![
          "actual",
          "allowed",
          "candidates",
          "errorCodes",
          "expected",
          "field",
          "recovery",
          "retryable",
        ].includes(key) &&
        !Array.isArray(value)
      ) {
        details[key] = value as boolean | number | string;
      }
    }
    const actual = typeof fields["actual"] === "string" ? fields["actual"] : undefined;
    const allowed = Array.isArray(fields["allowed"]) ? fields["allowed"] : undefined;
    const candidates = Array.isArray(fields["candidates"]) ? fields["candidates"] : undefined;
    const errorCodes = Array.isArray(fields["errorCodes"]) ? fields["errorCodes"] : undefined;
    const expected = typeof fields["expected"] === "string" ? fields["expected"] : undefined;
    const field = typeof fields["field"] === "string" ? fields["field"] : undefined;
    return {
      ...(actual === undefined ? {} : { actual }),
      ...(allowed === undefined ? {} : { allowed }),
      ...(candidates === undefined ? {} : { candidates }),
      code: error.code,
      ...(Object.keys(details).length === 0 ? {} : { details }),
      ...(errorCodes === undefined ? {} : { errorCodes }),
      ...(expected === undefined ? {} : { expected }),
      ...(field === undefined ? {} : { field }),
      message: error.guidance ?? error.code,
      recovery:
        typeof fields["recovery"] === "string"
          ? String(fields["recovery"])
          : (error.guidance ?? "请按错误提示恢复后重试。"),
      retryable: typeof fields["retryable"] === "boolean" ? fields["retryable"] : error.retryable,
    };
  }
  if (
    error instanceof WorkflowCliError ||
    error instanceof ProjectCliError ||
    error instanceof ProfileCliError ||
    error instanceof ContentMemoryCliError ||
    error instanceof SkillInstallerError
  ) {
    const fields =
      "fields" in error && typeof error.fields === "object" && error.fields !== null
        ? error.fields
        : undefined;
    return {
      ...(fields === undefined ? {} : fields),
      code: error.code,
      ...(error instanceof WorkflowCliError && error.details !== undefined
        ? { details: error.details }
        : {}),
      message: error.message,
      recovery:
        fields !== undefined && "recovery" in fields
          ? String(fields.recovery)
          : "请按当前 Skill 的恢复动作重试。",
      retryable: fields !== undefined && "retryable" in fields ? fields.retryable === true : false,
    };
  }
  if (error instanceof Error && error.name === "KnowledgeCliError" && "code" in error) {
    const fields =
      "fields" in error && typeof error.fields === "object" && error.fields !== null
        ? error.fields
        : undefined;
    return {
      ...(fields === undefined ? {} : fields),
      code: String(error.code),
      ...("details" in error && error.details !== undefined ? { details: error.details } : {}),
      message: error.message,
      recovery:
        fields !== undefined && "recovery" in fields
          ? String(fields.recovery)
          : "请按当前 Skill 的恢复动作重试。",
      retryable: fields !== undefined && "retryable" in fields ? fields.retryable === true : false,
    };
  }
  return {
    code: "DXC_COMMAND_FAILED",
    message: "DxC 无法完成当前操作。",
    recovery: "请保留当前输入并报告稳定错误码；只有用户明确要求时才能再次执行。",
    retryable: false,
  };
}

function normalizedRecovery<T extends ReturnType<typeof actionError>>(failure: T): T {
  if (
    failure.retryable ||
    (!failure.recovery.includes("重试") && !failure.recovery.includes("重新执行"))
  ) {
    return failure;
  }
  const normalized = failure.recovery
    .replaceAll("重试", "再次执行")
    .replaceAll("重新执行", "再次执行")
    .replace(/[。；;]\s*$/u, "");
  const recovery = `${normalized}；只有用户明确要求时才能再次执行。`;
  return { ...failure, recovery };
}

async function runAction(
  context: CliContext,
  json: boolean,
  action: () => Promise<unknown>,
): Promise<void> {
  try {
    const command = context.invocationCommand ?? "unknown";
    const result = await action();
    const advance =
      command === "workflow.advance" ? contentWorkflowAdvanceResultSchema.parse(result) : undefined;
    if (command === "workflow.start" || command === "workflow.next")
      contentWorkflowNextResultSchema.parse(result);
    if (json && result !== undefined) {
      writeJson(context, result);
    } else if (!json && result !== undefined) {
      if (advance) {
        context.writeStderr(
          "message" in advance.data
            ? advance.data.message + "\n"
            : "已返回当前文章的下一工作项。\n",
        );
      } else context.writeStderr("操作已完成。\n");
    }
  } catch (error) {
    const failure = normalizedRecovery(actionError(error, context.invocationCommand ?? "unknown"));
    if (json) {
      const result = {
        command: context.invocationCommand ?? "unknown",
        error: failure,
        ok: false,
      };
      if (context.invocationCommand?.startsWith("profile.")) {
        contentProfileErrorResultSchema.parse(result);
      } else if (context.invocationCommand?.startsWith("memory.")) {
        contentMemoryErrorResultSchema.parse(result);
      } else if (context.invocationCommand?.startsWith("knowledge.")) {
        contentKnowledgeErrorResultSchema.parse(result);
      } else if (context.invocationCommand?.startsWith("project.")) {
        contentProjectErrorResultSchema.parse(result);
      } else if (context.invocationCommand?.startsWith("workflow.")) {
        contentWorkflowErrorResultSchema.parse(result);
      }
      writeJson(context, result);
    } else {
      context.writeStderr(`${failure.code}: ${failure.message}\n`);
    }
    context.setExitCode(1);
  }
}

async function loadKnowledgeModule(): Promise<typeof KnowledgeModule> {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning: string | Error, ...arguments_: unknown[]) => {
    if (String(warning) !== "SQLite is an experimental feature and might change at any time") {
      Reflect.apply(emitWarning, process, [warning, ...arguments_]);
    }
  };
  try {
    return await import("./knowledge.js");
  } finally {
    process.emitWarning = emitWarning;
  }
}

async function withKnowledge(
  context: CliContext,
  command: ContentKnowledgeCommand,
  json: boolean,
  action: (knowledge: KnowledgeCli) => Promise<unknown>,
): Promise<void> {
  const module = await loadKnowledgeModule();
  await runAction(context, json, async () => {
    const result = await action(
      new module.KnowledgeCli({
        currentDirectory: context.currentDirectory,
        homeDirectory: context.homeDirectory,
        writeStderr: json ? () => undefined : context.writeStderr,
      }),
    );
    if (!json) {
      context.writeStderr(`${command} ok\n`);
    }
    return result;
  });
}

function createProgram(context: CliContext): Command {
  const program = new Command();
  program
    .name("dxc-self-hosted")
    .description("DeployX 内容工作台 CLI")
    .version(cliPackage.version)
    .exitOverride()
    .configureOutput({
      writeErr: context.writeStderr,
      writeOut: context.writeStderr,
    });

  program
    .command("version")
    .description("显示 CLI 版本")
    .option("--json", "输出 JSON")
    .action((options: { readonly json?: boolean }) => {
      const result = {
        command: "version",
        data: {
          cliVersion: cliPackage.version,
          nodeVersion: context.nodeVersion,
        },
        ok: true,
      };
      if (options.json === true) {
        writeJson(context, result);
      } else {
        context.writeStderr(`DxC CLI ${cliPackage.version}\n`);
      }
    });

  program
    .command("update")
    .description("自行安装的 DxC 版本检查")
    .command("check")
    .description("检查 npmjs 最新版本，不自动升级")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, async () => {
        const result = await checkForUpdate(context.homeDirectory, context.updateDependencies);
        if (options.json !== true) {
          context.writeStderr(
            result.data.notify
              ? `DxC 有新版本 ${result.data.latestVersion}，当前为 ${result.data.currentVersion}。可让助手更新 DxC。\n`
              : result.data.status === "unavailable"
                ? "暂时无法检查更新。\n"
                : "当前没有新的更新提醒。\n",
          );
          return undefined;
        }
        return result;
      }),
    );

  program
    .command("doctor")
    .description("检查本地运行环境")
    .option(
      `--target <${SKILL_INSTALL_TARGETS.join("|")}>`,
      "核验明确宿主的官方 Skill",
      skillInstallTarget,
    )
    .option("--directory <path>", "核验明确选择的 Skill 目录")
    .option("--runtime-only", "仅检查运行时，不代表已接入宿主")
    .option("--state-directory <path>", "在已选且已存在的状态目录验证写入与原子重命名")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly directory?: string;
        readonly json?: boolean;
        readonly target?: SkillInstallTarget;
        readonly runtimeOnly?: boolean;
        readonly stateDirectory?: string;
      }) =>
        runAction(context, options.json === true, async () => {
          const skillDirectory = resolveSkillInstallDirectory({
            currentDirectory: context.currentDirectory,
            ...(options.directory === undefined ? {} : { directory: options.directory }),
            homeDirectory: context.homeDirectory,
            ...(context.hostEnvironment === undefined
              ? {}
              : { hostEnvironment: context.hostEnvironment }),
            ...(options.target === undefined ? {} : { target: options.target }),
          });
          const result = await runDoctor({
            currentDirectory: context.currentDirectory,
            nodeVersion: context.nodeVersion,
            ...(skillDirectory === undefined ? {} : { skillDirectory }),
            runtimeOnly: options.runtimeOnly === true,
            ...(options.stateDirectory === undefined
              ? {}
              : {
                  stateDirectory: resolveUserPath({
                    currentDirectory: context.currentDirectory,
                    homeDirectory: context.homeDirectory,
                    input: options.stateDirectory,
                  }),
                }),
          });
          if (options.json !== true) {
            for (const check of result.data.checks) {
              context.writeStderr(
                `${check.status.toUpperCase()} ${check.name}: ${check.message}\n`,
              );
            }
          }
          if (!result.ok) {
            context.setExitCode(1);
          }
          return options.json === true ? result : undefined;
        }),
    );

  program
    .command("setup")
    .description("连接自托管实例并检查当前设备")
    .option("--no-open", "不打开系统浏览器")
    .option("--json", "输出初始化结果 JSON")
    .option("--server <url>", "自托管实例地址")
    .option("--timeout <seconds>", "等待设备配对的秒数", "900")
    .action(
      async (options: {
        readonly json?: boolean;
        readonly open?: boolean;
        readonly server?: string;
        readonly timeout: string;
      }) =>
        runAction(context, options.json === true, async () => {
          await new WechatCli(context.wechatDependencies).setup(
            {
              noOpen: options.open === false,
              ...(options.server === undefined ? {} : { server: options.server }),
              timeoutSeconds: positiveInteger(options.timeout, "timeout"),
            },
            options.json === true
              ? { writeStderr: context.writeStderr, writeStdout: context.writeStderr }
              : context,
          );
          return options.json === true
            ? wechatSetupResultSchema.parse({
                command: "setup",
                ok: true,
                data: { status: "ready" },
              })
            : undefined;
        }),
    );

  const workflow = program
    .command("workflow")
    .description("创建、继续和交付文章")
    .addHelpCommand(false);
  workflow
    .command("inspect")
    .description("只读检查文章文件及可用入口")
    .requiredOption("--source <file>", "用户选择的 Markdown、txt 或 docx 文件")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly source: string; readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        workflowCli(context).inspect({ source: options.source }),
      ),
    );
  workflow
    .command("start")
    .description("创建或重新进入一篇文章")
    .option("--title <title>", "新项目的文章主题")
    .option("--directory <path>", "自定义项目目录")
    .option("--from <stage>", "从指定内容阶段进入")
    .option("--project <uuid>", "已有项目 ID")
    .option("--source <file>", "采用用户选择的现成文章")
    .option("--source-sha256 <hash>", "当前文件检查返回的来源指纹")
    .option("--author <author>", "用户明确的作者署名")
    .option("--digest <digest>", "采用的文章摘要")
    .option("--account <name>", "本篇明确指定的公众号完整原名")
    .option("--prepare-draft", "保留现有正文和标题，准备最终草稿预览")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly source?: string;
        readonly sourceSha256?: string;
        readonly author?: string;
        readonly digest?: string;
        readonly prepareDraft?: boolean;
        readonly account?: string;
        readonly directory?: string;
        readonly from?: string;
        readonly json?: boolean;
        readonly project?: string;
        readonly title?: string;
      }) => {
        return runAction(context, options.json === true, () =>
          articleDelivery(context, options.json).start({
            ...(options.account === undefined ? {} : { account: options.account }),
            ...(options.source === undefined ? {} : { source: options.source }),
            ...(options.sourceSha256 === undefined ? {} : { sourceSha256: options.sourceSha256 }),
            ...(options.author === undefined ? {} : { author: options.author }),
            ...(options.digest === undefined ? {} : { digest: options.digest }),
            ...(options.prepareDraft === undefined ? {} : { prepareDraft: options.prepareDraft }),
            ...(options.directory === undefined ? {} : { directory: options.directory }),
            ...(options.from === undefined ? {} : { from: options.from }),
            ...(options.project === undefined ? {} : { projectId: options.project }),
            ...(options.title === undefined ? {} : { title: options.title }),
          }),
        );
      },
    );

  workflow
    .command("next")
    .description("恢复已选择项目并返回当前工作项")
    .option("--account <name>", "本篇明确指定的公众号完整原名")
    .requiredOption("--project <uuid>", "项目 ID")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly json?: boolean;
        readonly project: string;
        readonly account?: string;
      }) => {
        return runAction(context, options.json === true, () =>
          articleDelivery(context, options.json).next({
            projectId: options.project,
            ...(options.account === undefined ? {} : { account: options.account }),
          }),
        );
      },
    );

  workflow
    .command("advance")
    .description("按当前工作项向前推进一个领域动作")
    .requiredOption("--work-item <id>", "当前工作项 ID")
    .option("--choice <id>", "当前受控选择返回的 choiceId")
    .option("--confirm", "确认采用当前产物或执行当前副作用")
    .option("--browser <agent|system>", "预览承载面", browserMode, "agent")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly browser: BrowserMode;
        readonly choice?: string;
        readonly confirm?: boolean;
        readonly json?: boolean;
        readonly workItem: string;
      }) => {
        return runAction(context, options.json === true, () =>
          articleDelivery(context, options.json).advance({
            browserMode: options.browser,
            ...(options.choice === undefined ? {} : { choiceId: options.choice }),
            confirmed: options.confirm === true,
            workItemId: options.workItem,
          }),
        );
      },
    );
  workflow
    .command("refresh-context")
    .description("明确刷新项目作者上下文并从研究阶段重新校验")
    .requiredOption("--project <uuid>", "项目 ID")
    .requiredOption("--confirm", "确认保留产物并从研究阶段重新校验")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly confirm: boolean;
        readonly json?: boolean;
        readonly project: string;
      }) =>
        runAction(context, options.json === true, () =>
          workflowCli(context).refreshAuthorContext(options.project, options.confirm),
        ),
    );

  const project = program.command("project").description("查看本机内容项目");
  project
    .command("list")
    .description("列出本机已登记的内容项目")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new WorkflowCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).listProjects(),
      ),
    );
  project
    .command("relink")
    .description("把不可用项目重新关联到用户明确选择的位置")
    .requiredOption("--project <uuid>", "项目 ID")
    .requiredOption("--directory <path>", "用户明确选择的新项目目录")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly directory: string;
        readonly json?: boolean;
        readonly project: string;
      }) =>
        runAction(context, options.json === true, () =>
          new ProjectCli({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).relink(options.project, options.directory),
        ),
    );

  const skills = program.command("skills").description("安装 DxC 官方 Skills");
  skills
    .command("install")
    .description("安装 14 个官方 Skill")
    .option(
      `--target <${SKILL_INSTALL_TARGETS.join("|")}>`,
      "明确选择宿主 Skill 目录",
      skillInstallTarget,
    )
    .option("--directory <path>", "自定义安装目录")
    .option("--force", "替换同名 DxC Skill")
    .option("--upgrade", "只升级未修改的官方 Skill，保留用户修改")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly directory?: string;
        readonly force?: boolean;
        readonly upgrade?: boolean;
        readonly json?: boolean;
        readonly target?: SkillInstallTarget;
      }) =>
        runAction(context, options.json === true, async () => {
          const result = await new SkillInstaller(
            context.homeDirectory,
            context.currentDirectory,
            undefined,
            context.hostEnvironment,
          ).install({
            ...(options.directory === undefined ? {} : { directory: options.directory }),
            force: options.force === true,
            upgrade: options.upgrade === true,
            ...(options.target === undefined ? {} : { target: options.target }),
          });
          if (options.json !== true) {
            context.writeStderr(`已安装 ${result.installed.length} 个 DxC Skill。\n`);
          }
          return { command: "skills.install", data: result, ok: true };
        }),
    );

  const profile = program.command("profile").description("管理本地创作画像");
  profile
    .command("begin")
    .description("开始画像问答")
    .option("--field <field>", "all 或 Skill 声明的单个画像字段；省略时为 all", "all")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly field: string; readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ProfileCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).begin(options.field),
      ),
    );
  profile
    .command("answer")
    .description("回答当前画像问题")
    .requiredOption("--session <uuid>", "画像会话 ID")
    .option("--choice <id>", "选择项 choiceId，可重复", collectValues, [])
    .option("--text <value>", "文本答案")
    .option("--note <value>", "补充说明")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly choice: string[];
        readonly json?: boolean;
        readonly note?: string;
        readonly session: string;
        readonly text?: string;
      }) =>
        runAction(context, options.json === true, () =>
          new ProfileCli({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).answer(options.session, {
            choices: options.choice,
            ...(options.note === undefined ? {} : { note: options.note }),
            ...(options.text === undefined ? {} : { text: options.text }),
          }),
        ),
    );
  profile
    .command("status")
    .description("查看创作画像")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ProfileCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).status(),
      ),
    );
  const memory = program.command("memory").description("管理本地内容记忆");
  memory
    .command("add")
    .description("保存一条用户确认的内容记忆")
    .requiredOption("--content <text>", "记忆正文")
    .requiredOption("--kind <kind>", `记忆领域类型：${CONTENT_MEMORY_KINDS.join(" / ")}`)
    .option("--mode <mode>", `使用模式：${CONTENT_MEMORY_APPLICATION_MODES.join(" / ")}`)
    .option("--expires-at <datetime>", "过期时间")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly content: string;
        readonly expiresAt?: string;
        readonly json?: boolean;
        readonly kind: ContentMemoryInput["kind"];
        readonly mode?: NonNullable<ContentMemoryInput["applicationMode"]>;
      }) =>
        runAction(context, options.json === true, () =>
          new ContentMemoryCli({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).add({
            content: options.content,
            ...(options.mode === undefined ? {} : { applicationMode: options.mode }),
            ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
            kind: options.kind,
            scope: "global",
          }),
        ),
    );
  memory
    .command("list")
    .description("查看内容记忆")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ContentMemoryCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).list(),
      ),
    );
  memory
    .command("search")
    .description("按主题召回创作记忆")
    .argument("<query>", "当前创作主题或目标")
    .option("--limit <number>", "最多返回条数", (value) => Number(value), 8)
    .option("--json", "输出 JSON")
    .action(async (query: string, options: { readonly json?: boolean; readonly limit: number }) =>
      runAction(context, options.json === true, () =>
        new ContentMemoryCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).search(query, options.limit),
      ),
    );
  memory
    .command("correct")
    .description("原子更正一条内容记忆")
    .requiredOption("--memory <uuid>", "被更正的记忆 ID")
    .option("--content <text>", "更正后的正文")
    .option("--kind <kind>", `记忆领域类型：${CONTENT_MEMORY_KINDS.join(" / ")}`)
    .option("--mode <mode>", `使用模式：${CONTENT_MEMORY_APPLICATION_MODES.join(" / ")}`)
    .option("--expires-at <datetime>", "过期时间")
    .option("--clear-expiry", "清除原有过期时间")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly clearExpiry?: boolean;
        readonly content?: string;
        readonly expiresAt?: string;
        readonly json?: boolean;
        readonly kind?: ContentMemoryInput["kind"];
        readonly memory: string;
        readonly mode?: NonNullable<ContentMemoryInput["applicationMode"]>;
      }) =>
        runAction(context, options.json === true, () =>
          new ContentMemoryCli({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).correct(
            options.memory,
            {
              ...(options.content === undefined ? {} : { content: options.content }),
              ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
              ...(options.kind === undefined ? {} : { kind: options.kind }),
              ...(options.mode === undefined ? {} : { applicationMode: options.mode }),
            },
            options.clearExpiry === true,
          ),
        ),
    );
  memory
    .command("archive")
    .description("归档一条内容记忆")
    .requiredOption("--memory <uuid>", "记忆 ID")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean; readonly memory: string }) =>
      runAction(context, options.json === true, () =>
        new ContentMemoryCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).archive(options.memory),
      ),
    );

  const learning = memory.command("learning").description("管理本地长期学习状态");
  learning
    .command("status")
    .description("查看长期学习是否已启用")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ProfileCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).learningStatus(),
      ),
    );
  learning
    .command("enable")
    .description("在用户确认本地保存说明后启用长期学习")
    .requiredOption("--confirm-local-only", "确认作者资料只保存在本机")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly confirmLocalOnly: boolean; readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ProfileCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).setLearning(true, options.confirmLocalOnly),
      ),
    );
  learning
    .command("disable")
    .description("关闭自动作者信号记录和规律发现")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ProfileCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).setLearning(false),
      ),
    );
  memory
    .command("reindex")
    .description("补齐仍有效创作记忆的本地向量索引")
    .option("--prepare-model", "允许准备本地语义模型")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean; readonly prepareModel?: boolean }) =>
      runAction(context, options.json === true, () =>
        new ContentMemoryCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).reindex(options.prepareModel === true),
      ),
    );

  const signals = memory.command("signals").description("管理尚未生效的作者信号");
  signals
    .command("record")
    .description("记录一条用户来源的待确认作者信号")
    .requiredOption("--project <uuid>", "来源项目 ID")
    .requiredOption("--action <action>", "user-choice / user-edit / user-feedback / user-rejection")
    .requiredOption("--summary <text>", "最小证据摘要")
    .option("--automatic", "只在长期学习已启用时记录")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly action: ContentAuthorSignalAction;
        readonly automatic?: boolean;
        readonly json?: boolean;
        readonly project: string;
        readonly summary: string;
      }) =>
        runAction(context, options.json === true, () =>
          new AuthorSignalsCli({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).record({
            action: options.action,
            automatic: options.automatic === true,
            projectId: options.project,
            summary: options.summary,
          }),
        ),
    );
  signals
    .command("candidates")
    .description("发现一个跨项目稳定规律证据候选")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new AuthorSignalsCli({
          currentDirectory: context.currentDirectory,
          homeDirectory: context.homeDirectory,
        }).candidates(),
      ),
    );
  signals
    .command("list")
    .description("查看尚未生效的作者信号")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, () =>
        new AuthorSignalsCli({ homeDirectory: context.homeDirectory }).list(),
      ),
    );
  signals
    .command("discard")
    .description("丢弃用户已拒绝的作者信号")
    .requiredOption("--signal <uuid>", "作者信号 ID，可重复", collectValues, [])
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean; readonly signal: string[] }) =>
      runAction(context, options.json === true, () =>
        new AuthorSignalsCli({ homeDirectory: context.homeDirectory }).discard(options.signal),
      ),
    );
  signals
    .command("promote")
    .description("把用户确认的稳定信号升级为创作画像或创作记忆")
    .requiredOption("--signal <uuid>", "作者信号 ID，可重复", collectValues, [])
    .requiredOption("--target <target>", "profile / memory")
    .requiredOption("--content <text>", "用户确认后的生效内容")
    .option("--field <field>", "画像字段")
    .option("--kind <kind>", `记忆领域类型：${CONTENT_MEMORY_KINDS.join(" / ")}`)
    .option("--mode <mode>", `使用模式：${CONTENT_MEMORY_APPLICATION_MODES.join(" / ")}`)
    .option("--expires-at <datetime>", "过期时间")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly content: string;
        readonly expiresAt?: string;
        readonly field?: string;
        readonly json?: boolean;
        readonly kind?: ContentMemoryInput["kind"];
        readonly mode?: NonNullable<ContentMemoryInput["applicationMode"]>;
        readonly signal: string[];
        readonly target: string;
      }) =>
        runAction(context, options.json === true, () => {
          const cli = new AuthorSignalsCli({ homeDirectory: context.homeDirectory });
          if (options.target === "profile") {
            return cli.promote({
              content: options.content,
              field: options.field as "writing-voice",
              signalIds: options.signal,
              target: "profile",
            });
          }
          if (options.target === "memory") {
            return cli.promote({
              applicationMode: options.mode as "guide",
              content: options.content,
              ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
              kind: options.kind as "writing-preference",
              signalIds: options.signal,
              target: "memory",
            });
          }
          throw new ContentMemoryCliError("DXC_MEMORY_INPUT_INVALID", "作者信号升级目标无效。", {
            candidates: ["profile", "memory"],
            field: "target",
            recovery: "请按用户确认的升级目标重试。",
          });
        }),
    );

  const knowledge = program.command("knowledge").description("管理本地历史文章和金句");
  knowledge
    .command("status")
    .description("查看知识库状态")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      withKnowledge(context, "knowledge.status", options.json === true, (cli) => cli.status()),
    );
  knowledge
    .command("reindex")
    .description("从已登记完成项目补齐知识库向量索引")
    .requiredOption("--project <uuid>", "已登记项目 ID")
    .option("--prepare-model", "允许准备本地语义模型")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly json?: boolean;
        readonly prepareModel?: boolean;
        readonly project: string;
      }) =>
        runAction(context, options.json === true, () =>
          new AuthorLearningLifecycle({
            currentDirectory: context.currentDirectory,
            homeDirectory: context.homeDirectory,
          }).reindexCompletedProject(options.project, options.prepareModel === true),
        ),
    );
  knowledge
    .command("import")
    .description("导入用户明确选择的文章")
    .requiredOption("--source <path>", "用户明确选择的单文件或目录")
    .option("--lexical-only", "只建立关键词索引")
    .option("--choice <id>", "模型不可用时 CLI 返回的 choiceId")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly choice?: string;
        readonly json?: boolean;
        readonly lexicalOnly?: boolean;
        readonly source: string;
      }) =>
        withKnowledge(context, "knowledge.import", options.json === true, (cli) =>
          cli.importSource(options.source, options.lexicalOnly === true, options.choice),
        ),
    );
  knowledge
    .command("search")
    .description("检索历史文章和金句")
    .argument("<query>", "检索目标")
    .option("--mode <mode>", "hybrid / lexical / semantic", "hybrid")
    .option("--source <source>", "all / history / quotes", "all")
    .option("--limit <count>", "最多返回条数", "8")
    .option("--choice <id>", "模型不可用时 CLI 返回的 choiceId")
    .option("--json", "输出 JSON")
    .action(
      async (
        query: string,
        options: {
          readonly choice?: string;
          readonly json?: boolean;
          readonly limit: string;
          readonly mode: string;
          readonly source: string;
        },
      ) =>
        withKnowledge(context, "knowledge.search", options.json === true, (cli) =>
          cli.search(
            query,
            options.mode,
            positiveInteger(options.limit, "limit"),
            options.choice,
            options.source,
          ),
        ),
    );
  knowledge
    .command("adopt")
    .description("把用户选中的历史片段或金句固定到当前项目")
    .requiredOption("--project <uuid>", "目标项目 ID")
    .requiredOption("--item <knowledge-ref>", "knowledge search 返回的 knowledgeRef")
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly item: string;
        readonly json?: boolean;
        readonly project: string;
      }) =>
        withKnowledge(context, "knowledge.adopt", options.json === true, (cli) =>
          cli.adopt(options.project, options.item),
        ),
    );
  knowledge
    .command("remove")
    .description("删除一篇本地历史文章")
    .argument("<knowledge-ref>", "knowledge search 返回的历史文章 knowledgeRef")
    .option("--json", "输出 JSON")
    .action(async (knowledgeRef: string, options: { readonly json?: boolean }) =>
      withKnowledge(context, "knowledge.remove", options.json === true, (cli) =>
        cli.remove(knowledgeRef),
      ),
    );

  const quotes = knowledge.command("quotes").description("管理本地金句");
  quotes
    .command("status")
    .description("查看金句库状态")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      withKnowledge(context, "knowledge.quotes.status", options.json === true, (cli) =>
        cli.quoteStatus(),
      ),
    );
  quotes
    .command("list")
    .description("列出金句")
    .option("--json", "输出 JSON")
    .action(async (options: { readonly json?: boolean }) =>
      withKnowledge(context, "knowledge.quotes.list", options.json === true, (cli) =>
        cli.listQuotes(),
      ),
    );
  quotes
    .command("add")
    .description("新增金句")
    .requiredOption("--text <text>", "金句正文")
    .option("--tag <tag>", "标签，可重复", collectValues, [])
    .option("--source <source>", "来源")
    .option("--attribution <attribution>", "署名")
    .option("--origin <origin>", "original / third-party")
    .option(
      "--verbatim-use <value>",
      "original / needs-verification / permitted / do-not-use-verbatim",
    )
    .option("--json", "输出 JSON")
    .action(
      async (options: {
        readonly attribution?: string;
        readonly json?: boolean;
        readonly origin?: "original" | "third-party";
        readonly source?: string;
        readonly tag: string[];
        readonly text: string;
        readonly verbatimUse?:
          "original" | "needs-verification" | "permitted" | "do-not-use-verbatim";
      }) =>
        withKnowledge(context, "knowledge.quotes.add", options.json === true, (cli) =>
          cli.addQuote({
            ...(options.attribution === undefined ? {} : { attribution: options.attribution }),
            ...(options.origin === undefined ? {} : { origin: options.origin }),
            ...(options.source === undefined ? {} : { source: options.source }),
            tags: options.tag,
            text: options.text,
            ...(options.verbatimUse === undefined ? {} : { verbatimUse: options.verbatimUse }),
          }),
        ),
    );
  quotes
    .command("update")
    .description("更新金句")
    .argument("<quote-id>", "金句 ID")
    .option("--text <text>", "正文")
    .option("--tag <tag>", "替换全部标签，可重复", collectValues)
    .option("--source <source>", "来源")
    .option("--attribution <attribution>", "署名")
    .option("--origin <origin>", "original / third-party")
    .option(
      "--verbatim-use <value>",
      "original / needs-verification / permitted / do-not-use-verbatim",
    )
    .option("--json", "输出 JSON")
    .action(
      async (
        quoteId: string,
        options: {
          readonly attribution?: string;
          readonly json?: boolean;
          readonly origin?: "original" | "third-party";
          readonly source?: string;
          readonly tag?: string[];
          readonly text?: string;
          readonly verbatimUse?:
            "original" | "needs-verification" | "permitted" | "do-not-use-verbatim";
        },
      ) =>
        withKnowledge(context, "knowledge.quotes.update", options.json === true, (cli) =>
          cli.updateQuote(quoteId, {
            ...(options.attribution === undefined ? {} : { attribution: options.attribution }),
            ...(options.origin === undefined ? {} : { origin: options.origin }),
            ...(options.source === undefined ? {} : { source: options.source }),
            ...(options.tag === undefined ? {} : { tags: options.tag }),
            ...(options.text === undefined ? {} : { text: options.text }),
            ...(options.verbatimUse === undefined ? {} : { verbatimUse: options.verbatimUse }),
          }),
        ),
    );
  quotes
    .command("archive")
    .description("归档金句")
    .argument("<quote-id>", "金句 ID")
    .option("--json", "输出 JSON")
    .action(async (quoteId: string, options: { readonly json?: boolean }) =>
      withKnowledge(context, "knowledge.quotes.archive", options.json === true, (cli) =>
        cli.archiveQuote(quoteId),
      ),
    );
  const auth = program.command("auth").description("管理当前设备登录");
  auth
    .command("status")
    .description("查看当前设备登录状态")
    .option("--json", "输出 JSON")
    .action((options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, async () => {
        const status = await new WechatCli(context.wechatDependencies).status();
        if (options.json) return status;
        context.writeStdout("当前设备已连接。\n");
      }),
    );
  auth
    .command("logout")
    .description("退出当前设备")
    .option("--json", "输出 JSON")
    .action((options: { readonly json?: boolean }) =>
      runAction(context, options.json === true, async () => {
        await new WechatCli(context.wechatDependencies).logout(
          options.json
            ? { writeStdout: context.writeStderr, writeStderr: context.writeStderr }
            : context,
        );
        return options.json
          ? deviceLogoutResultSchema.parse({
              command: "auth.logout",
              ok: true,
              data: { status: "disconnected" },
            })
          : undefined;
      }),
    );

  return program;
}

export async function runCli(
  arguments_: readonly string[],
  context: CliContext = processContext(),
): Promise<void> {
  const topLevel = arguments_[2];
  const secondLevel = arguments_[3];
  const thirdLevel = arguments_[4];
  const hasThirdLevelCommand = topLevel === "knowledge" && secondLevel === "quotes";
  const invocationCommand =
    topLevel === undefined
      ? "unknown"
      : hasThirdLevelCommand && thirdLevel !== undefined && !thirdLevel.startsWith("-")
        ? `${topLevel}.${secondLevel}.${thirdLevel}`
        : secondLevel === undefined || secondLevel.startsWith("-")
          ? topLevel
          : `${topLevel}.${secondLevel}`;
  const actionContext: CliContext = { ...context, invocationCommand };
  const program = createProgram(actionContext);
  try {
    await program.parseAsync([...arguments_]);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (arguments_.includes("--json")) {
        writeJson(context, {
          command: invocationCommand,
          error: {
            code: error.code || "DXC_CLI_OPTIONS_INVALID",
            message: error.message,
            recovery: "请只使用对应 Skill 声明的命令和参数。",
            retryable: false,
          },
          ok: false,
        });
      }
      context.setExitCode(error.exitCode);
      return;
    }
    if (arguments_.includes("--json")) {
      writeJson(context, {
        command: invocationCommand,
        error: {
          code: "DXC_COMMAND_FAILED",
          details: {
            errorType: error instanceof Error ? error.name : typeof error,
          },
          message: "DxC 未能生成受控的结构化结果。",
          recovery: "请保留当前输入并报告此错误；当前操作不得自动重试。",
          retryable: false,
        },
        ok: false,
      });
      context.setExitCode(1);
      return;
    }
    context.writeStderr("DXC_CLI_FAILED\n");
    context.setExitCode(1);
  }
}
