import { createHash, randomUUID } from "node:crypto";
import {
  articleWechatTargetSchema,
  canWriteWechatDraft,
  wechatAccountLabel,
  type ArticleWechatTarget,
} from "@dxc/contracts";
import type { WechatCli, WechatCliOutput } from "./wechat.js";
import { WechatCliError } from "./wechat-error.js";
import { WorkflowCliError } from "./workflow.js";

export function deliveryChoice(work: string, ...facts: unknown[]): string {
  const payload = Buffer.concat([
    Buffer.from([3]),
    createHash("sha256")
      .update(JSON.stringify([work, ...facts]))
      .digest(),
  ]).toString("base64url");
  return `choice2_${payload}.${createHash("sha256").update(payload).digest("hex").slice(0, 32)}`;
}

export function rejectChoice(choice: string, work: string): never {
  const payload = /^choice2_([A-Za-z0-9_-]{44})\.([a-f0-9]{32})$/u.exec(choice);
  if (
    !payload ||
    !payload[1] ||
    Buffer.from(payload[1], "base64url")[0] !== 3 ||
    createHash("sha256").update(payload[1]).digest("hex").slice(0, 32) !== payload[2]
  ) {
    throw new WorkflowCliError("DXC_WORK_ITEM_INVALID", "当前选择无效。", undefined, {
      field: "choiceId",
      recovery: "停止当前回合，不执行其他动作。",
      retryable: false,
    });
  }
  throw new WorkflowCliError(
    "DXC_WORK_ITEM_STALE",
    "公众号、授权或草稿目标已变化，未执行旧操作。",
    undefined,
    {
      expected: work,
      field: "workItemId",
      recovery: "请重新核对当前文章的目标。",
      retryable: false,
    },
  );
}

function unavailable(reason: string, message: string, recovery: string): never {
  throw new WechatCliError("DXC_PUBLISHING_ACCOUNT_UNAVAILABLE", message, false, {
    reason,
    recovery,
  });
}

export function checkDistinct(targets: readonly ArticleWechatTarget[]) {
  if (new Set(targets.map(wechatAccountLabel)).size !== targets.length)
    unavailable("ambiguous", "存在名称和类型均无法区分的公众号。", "请先核实并区分同名公众号。");
}

export function assertTarget(current: readonly ArticleWechatTarget[], target: ArticleWechatTarget) {
  if (
    !current.some(
      (a) =>
        a.accountId === target.accountId &&
        a.bindingVersion === target.bindingVersion &&
        a.context === target.context &&
        a.displayName === target.displayName &&
        a.accountType === target.accountType,
    )
  ) {
    unavailable(
      "changed",
      "本篇选定的公众号已不可写，或登录、授权、名称发生变化。未改用其他公众号。",
      "请核对当前绑定，重新明确本篇目标。",
    );
  }
}
export async function deliveryTargets(
  wechat: WechatCli,
  output: WechatCliOutput,
  name?: string,
): Promise<ArticleWechatTarget[]> {
  const accounts = await wechat.accounts(output, false, undefined, true);
  const matches = accounts.filter((a) => name === undefined || a.displayName === name);
  if (!matches.length) {
    if (name !== undefined)
      unavailable(
        "no-match",
        "当前账号没有与所给原名完全匹配的公众号。",
        "请核对当前账号的绑定和公众号原名。",
      );
    unavailable("empty", "当前实例没有可用的公众号。", "请检查当前实例的公众号配置。");
  }
  const writable = matches.filter(canWriteWechatDraft).map((a) =>
    articleWechatTargetSchema.parse({
      accountId: a.id,
      bindingVersion: a.bindingVersion,
      context: a.context,
      displayName: a.displayName,
      accountType: a.accountType,
    }),
  );
  if (!writable.length) {
    const stopped = matches.every((a) => a.status === "REVOKED");
    unavailable(
      stopped ? "stopped" : "permission",
      stopped ? "公众号已停用，仍绑定当前账号。" : "当前绑定没有可用的草稿写入权限。",
      "请由管理员核对并重新授权目标公众号。",
    );
  }
  if (name !== undefined || writable.length > 1) checkDistinct(writable);
  return writable;
}

export async function namedDeliveryTargets(wechat: WechatCli, name: string) {
  const silent = { writeStderr() {}, writeStdout() {} };
  const targets = await deliveryTargets(wechat, silent, name);
  // Homonyms remain an explicit, bounded choice before preview.
  if (targets.length !== 1) return targets;
  const work = randomUUID();
  const selected = deliveryChoice(work, "account", targets[0]);
  const checked = await deliveryTargets(wechat, silent, name);
  if (checked.length !== 1 || deliveryChoice(work, "account", checked[0]) !== selected)
    unavailable("changed", "选择期间公众号授权发生变化。", "请核对当前绑定后重新指定本篇公众号。");
  return checked;
}
