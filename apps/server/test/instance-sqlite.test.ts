import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect } from "vitest";
import { InstanceDatabase, isDuplicateKeyError } from "@dxc/instance-store";
import { loadSelfHostConfig } from "@dxc/config";
import { WechatPublishingStore } from "../../worker/src/wechat-draft-store.js";
import { createSelfHostServer } from "../src/self-host-runtime.js";

const resources: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dxc-single-"));
  resources.push(dir);
  const env = {
    DXC_ASSET_DIRECTORY: join(dir, "assets"),
    DXC_LOG_LEVEL: "silent",
    DXC_PUBLIC_BASE_URL: "http://127.0.0.1:8787",
    DXC_WECHAT_APP_ID: "wx0000000000000000",
    DXC_SQLITE_FILE: join(dir, "instance.sqlite"),
  };
  return { env, config: loadSelfHostConfig(env) };
}
afterEach(() => {
  for (const dir of resources.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("SQLite instance boundary", () => {
  it("persists the owner across restart and rejects a different account from either process", async () => {
    const { env, config } = fixture();
    const first = await createSelfHostServer(env);
    await first.server.close();
    const other = { ...env, DXC_WECHAT_APP_ID: "wx1111111111111111" };
    await expect(createSelfHostServer(other)).rejects.toThrow("ACCOUNT_MISMATCH");
    await expect(
      WechatPublishingStore.connect(config.sqliteFile, loadSelfHostConfig(other)),
    ).rejects.toThrow("ACCOUNT_MISMATCH");
    const again = await createSelfHostServer(env);
    await again.server.close();
  });
  it("does not initialize a newer schema or open a missing file from the worker", async () => {
    const { config } = fixture();
    await expect(WechatPublishingStore.connect(config.sqliteFile, config)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const db = new DatabaseSync(config.sqliteFile);
    db.exec("PRAGMA user_version=90");
    db.close();
    expect(() => new InstanceDatabase(config.sqliteFile)).toThrow("UNSUPPORTED_INSTANCE_SCHEMA");
  });
  it("permits a single claimant, never resends an unknown draft, and preserves tenant scope", async () => {
    const { env, config } = fixture();
    const server = await createSelfHostServer(env);
    await server.server.close();
    const db = new InstanceDatabase(config.sqliteFile);
    const a = await WechatPublishingStore.connect(config.sqliteFile, config);
    const b = await WechatPublishingStore.connect(config.sqliteFile, config);
    try {
      const now = new Date();
      const record = {
        _id: randomUUID(),
        tenantId: config.tenantId,
        accountId: config.accountId,
        approvalId: randomUUID(),
        userId: config.userId,
        createdAt: now,
        updatedAt: now,
        idempotencyKeyHash: "a".repeat(64),
        requestHash: "b".repeat(64),
        snapshotHash: "c".repeat(64),
        snapshotId: randomUUID(),
        operation: "CREATE",
        status: "QUEUED",
      };
      const intents = db.table("wechat_draft_intents");
      await intents.insert(record);
      const claimed = await Promise.all([a.claimNextPublishing(now), b.claimNextPublishing(now)]);
      expect(claimed.filter(Boolean)).toHaveLength(1);
      expect(await b.getPublishingIntent(randomUUID(), record._id)).toBeUndefined();
      await intents.change({ _id: record._id }, { set: { status: "CREATING_DRAFT" } });
      expect(await a.recoverAbandonedPublishing(now, now)).toBe(1);
      expect((await b.getPublishingIntent(config.tenantId, record._id))?.status).toBe(
        "CREATED_UNVERIFIED",
      );
      expect(await b.claimNextPublishing(now)).toBeUndefined();
      expect(await a.recoverAbandonedPublishing(now, now)).toBe(0);
      let duplicate = false;
      try {
        await intents.insert({ ...record, _id: randomUUID() });
      } catch (error) {
        duplicate = isDuplicateKeyError(error);
      }
      expect(duplicate).toBe(true);
      expect(await intents.list({ tenantId: config.tenantId })).toHaveLength(1);
    } finally {
      await a.close();
      await b.close();
      db.close();
    }
  });
  it("does not transfer a used pairing receipt and expires temporary state only", async () => {
    const { config } = fixture();
    const db = new InstanceDatabase(config.sqliteFile);
    const second = new InstanceDatabase(config.sqliteFile, { existing: true });
    const key = { _id: "consumed" };
    try {
      await db
        .table("self_host_pairing_receipts")
        .change(key, { create: { ...key, bindingId: "first" } });
      await db.table("device_sessions").insert({ _id: "expired", cleanupAt: new Date(0) });
      await db.table("device_sessions").insert({ _id: "active", cleanupAt: new Date(10000) });
      db.cleanup(new Date(50));
      expect(await second.table("device_sessions").get({ _id: "expired" })).toBeNull();
      expect(await second.table("device_sessions").get({ _id: "active" })).toBeTruthy();
      expect(
        await second
          .table("self_host_pairing_receipts")
          .change(key, { create: { ...key, bindingId: "second" } }),
      ).toMatchObject({ bindingId: "first" });
    } finally {
      db.close();
      second.close();
    }
  });
});
