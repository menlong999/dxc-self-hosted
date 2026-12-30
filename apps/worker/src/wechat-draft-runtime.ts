import { readFile, writeFile } from "node:fs/promises";

import { loadSelfHostConfig, type EnvironmentSource } from "@dxc/config";
import { createObjectStorage } from "@dxc/object-storage";
import { createLogger } from "@dxc/security";
import {
  DEFAULT_UPLOAD_TIMEOUT_MILLISECONDS,
  WechatApiClient,
  WechatClientError,
} from "@dxc/wechat-client";

import { SecureWechatDraftApi, WechatDraftApiError } from "./wechat-draft-api.js";
import { WechatPublishingStore } from "./wechat-draft-store.js";
import { WechatPublishingEngine } from "./wechat-publishing-engine.js";

const IDLE_POLL_MILLISECONDS = 2_000;
const ABANDONED_AFTER_MILLISECONDS = 2 * 60 * 1000;
const RECOVERY_INTERVAL_MILLISECONDS = 30_000;
function waitForDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function directProvider(
  config: ReturnType<typeof loadSelfHostConfig>,
  appSecretFile: string | undefined,
  onFailure: NonNullable<ConstructorParameters<typeof WechatApiClient>[0]["onFailure"]>,
  fetcher?: typeof fetch,
) {
  if (appSecretFile === undefined) throw new Error("DXC_WECHAT_APP_SECRET_FILE_REQUIRED");
  const appSecret = (await readFile(appSecretFile, "utf8")).trim();
  if (!/^[A-Za-z0-9]{32}$/u.test(appSecret)) throw new Error("DXC_WECHAT_APP_SECRET_INVALID");
  const client = new WechatApiClient({
    directAppId: config.appId,
    onFailure,
    ...(fetcher === undefined ? {} : { fetch: fetcher }),
  });
  let cached: { value: string; refreshAt: number } | undefined;

  return {
    client,
    async getAccessToken() {
      if (cached !== undefined && Date.now() < cached.refreshAt) return cached.value;
      try {
        const token = await client.getStableAccessToken(appSecret);
        cached = {
          value: token.accessToken,
          refreshAt: Date.now() + Math.max(0, token.expiresIn - 120) * 1_000,
        };
        return cached.value;
      } catch (error) {
        if (!(error instanceof WechatClientError)) throw error;
        throw new WechatDraftApiError(error.code, false, error.wechatErrorCode, error.httpStatus);
      }
    },
  };
}

export async function runWechatDraftWorker(
  signal: AbortSignal,
  environment: EnvironmentSource = process.env,
  fetcher?: typeof fetch,
): Promise<void> {
  const config = loadSelfHostConfig(environment);
  const logger = createLogger({
    level: config.logLevel,
    name: "dxc-wechat-draft-worker",
  });
  const onFailure: NonNullable<ConstructorParameters<typeof WechatApiClient>[0]["onFailure"]> = (
    fields,
  ) => logger.warn({ ...fields, event: "wechat.provider.rejected" }, "微信接口返回错误");
  const provider = await directProvider(
    config,
    environment["DXC_WECHAT_APP_SECRET_FILE"],
    onFailure,
    fetcher,
  );
  const objects = createObjectStorage(config.objectStorage);
  if (objects === undefined) throw new Error("DXC_OBJECT_STORAGE_REQUIRED");
  const store = await WechatPublishingStore.connect(config.mongodb.uri, config.mongodb.database, {
    accountId: config.accountId,
    appId: config.appId,
    tenantId: config.tenantId,
  });
  const publishingEngine = new WechatPublishingEngine({
    api: new SecureWechatDraftApi({ client: provider.client }),
    objects,
    options: {
      getAccessToken: () => provider.getAccessToken(),
      onFailure(result) {
        logger.warn({ ...result, event: "wechat_draft_worker.failure" }, "WeChat draft job failed");
      },
      onUpload(result) {
        const details = {
          ...result,
          event: "wechat_draft_worker.asset_upload",
          timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MILLISECONDS,
        };
        if (result.result === "failed" || result.result === "unknown") {
          logger.warn(details, "WeChat image upload did not return a receipt");
        } else {
          logger.info(details, "WeChat image upload");
        }
      },
      onVerification(result) {
        const details = {
          ...result.verification,
          event: "wechat_draft_worker.readback_verification",
          intentId: result.intentId,
          status: result.status,
        };
        if (result.status === "SUCCEEDED") {
          logger.info(details, "WeChat draft read-back matched");
        } else {
          logger.warn(details, "WeChat draft read-back requires attention");
        }
      },
    },
    store,
  });

  let lastRecoveryAt = 0;
  let lastHeartbeat = 0;
  const healthFile = environment["DXC_WORKER_HEALTH_FILE"];
  logger.info(
    { environment: "self-hosted", event: "wechat_draft_worker.ready" },
    "WeChat draft worker is ready",
  );

  try {
    while (!signal.aborted) {
      const now = new Date();
      if (now.getTime() - lastRecoveryAt >= RECOVERY_INTERVAL_MILLISECONDS) {
        const publishingRecovered = await store.recoverAbandonedPublishing(
          new Date(now.getTime() - ABANDONED_AFTER_MILLISECONDS),
          now,
        );
        lastRecoveryAt = now.getTime();
        if (publishingRecovered > 0) {
          logger.warn(
            {
              event: "wechat_draft_worker.abandoned_recovered",
              publishingRecovered,
            },
            "Recovered abandoned WeChat draft jobs",
          );
        }
      }

      try {
        const status = await publishingEngine.processNext();
        if (healthFile && Date.now() - lastHeartbeat >= 5000) {
          await writeFile(healthFile, "ready", { mode: 0o600 });
          lastHeartbeat = Date.now();
        }
        if (status === undefined) {
          await waitForDelay(IDLE_POLL_MILLISECONDS, signal);
        } else if (status === "ASSET_UPLOAD_UNVERIFIED" || status === "CREATED_UNVERIFIED") {
          logger.warn(
            { event: "wechat_draft_worker.job_completed", status },
            "WeChat draft result requires manual verification",
          );
        } else {
          logger.info(
            { event: "wechat_draft_worker.job_completed", status },
            "WeChat draft job completed",
          );
        }
      } catch (error) {
        logger.error(
          { error, event: "wechat_draft_worker.iteration_failed" },
          "WeChat draft worker iteration failed",
        );
        await waitForDelay(IDLE_POLL_MILLISECONDS, signal);
      }
    }
  } finally {
    await store.close();
    logger.info({ event: "wechat_draft_worker.stopped" }, "WeChat draft worker stopped");
  }
}
