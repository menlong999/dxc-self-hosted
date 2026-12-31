import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MongoClient } from "mongodb";
import { describe, expect, it } from "vitest";

import { WechatCli } from "../../cli/src/wechat.js";
import { runWechatDraftWorker } from "../../worker/src/wechat-draft-runtime.js";
import { createSelfHostServer } from "../src/self-host-runtime.js";

const mongo = process.env["DXC_SELF_HOST_TEST_MONGODB_URI"];
if (mongo && !/^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/?$/u.test(mongo))
  throw new Error("Only a local temporary test MongoDB is allowed");
const baseUrl = "http://127.0.0.1:8787";
const pairingCode = randomBytes(32).toString("hex");
const output = { writeStderr() {}, writeStdout() {} };

describe.skipIf(!mongo)("自托管工作流", () => {
  it("首次配对、预览、草稿确认、直连素材写入和草稿回读", async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "dxc-self-host-test-"));
    const pairingFile = path.join(temporary, "pairing");
    const appSecretFile = path.join(temporary, "app-secret");
    const screenshot = path.join(temporary, "cover.png");
    const inline = path.join(temporary, "figure.png");
    const article = path.join(temporary, "article.md");
    await Promise.all([
      writeFile(pairingFile, pairingCode),
      writeFile(appSecretFile, "a".repeat(32)),
      copyFile(new URL("./fixtures/self-host-cover.png", import.meta.url), screenshot),
      copyFile(path.resolve("assets/logo/DeployX-Content-DxC-icon-v5-108.png"), inline),
      writeFile(
        article,
        [
          "---",
          "title: 验收草稿",
          "author: 测试",
          "digest: 这是用于验收的一段导语。",
          "---",
          "",
          "# 验收草稿",
          "",
          "正文示例。",
          "",
          "![正文示意](figure.png)",
          "",
        ].join("\n"),
      ),
    ]);
    const environment = {
      DXC_ASSET_DIRECTORY: path.join(temporary, "assets"),
      DXC_LOG_LEVEL: "silent",
      DXC_MONGODB_DATABASE: `dxc_self_hosted_${randomBytes(8).toString("hex")}`,
      DXC_MONGODB_URI: mongo!,
      DXC_PAIRING_CODE_FILE: pairingFile,
      DXC_PUBLIC_BASE_URL: baseUrl,
      DXC_WECHAT_APP_ID: "wx0000000000000000",
      DXC_WECHAT_APP_SECRET_FILE: appSecretFile,
    };
    const { server } = await createSelfHostServer(environment);
    const stop = new AbortController();
    let worker: Promise<void> | undefined;

    try {
      const fetchLocal: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        expect(new URL(request.url).origin).toBe(baseUrl);
        const result = await server.inject({
          headers: Object.fromEntries(request.headers),
          method: request.method as "GET" | "POST" | "PUT" | "DELETE",
          ...(request.body === null ? {} : { payload: Buffer.from(await request.arrayBuffer()) }),
          url: new URL(request.url).pathname + new URL(request.url).search,
        });
        const headers = new Headers();
        for (const [key, value] of Object.entries(result.headers)) {
          if (typeof value === "string") headers.set(key, value);
        }
        return new Response(result.statusCode === 204 ? null : result.rawPayload, {
          headers,
          status: result.statusCode,
        });
      };
      const client = new WechatCli({
        fetch: fetchLocal,

        stateDirectory: path.join(temporary, "cli"),
        async openExternal(url) {
          const parsed = new URL(url);
          if (parsed.pathname.startsWith("/self-host/pair/")) {
            const submit = () =>
              fetchLocal(url, {
                body: new URLSearchParams({ code: pairingCode }),
                headers: { origin: baseUrl },
                method: "POST",
              });
            expect(
              (
                await fetchLocal(url, {
                  body: new URLSearchParams({ code: pairingCode }),
                  headers: { origin: "https://other.example" },
                  method: "POST",
                })
              ).status,
            ).toBe(400);
            expect(
              (
                await fetchLocal(url, {
                  body: new URLSearchParams({ code: "0".repeat(64) }),
                  headers: { origin: baseUrl },
                  method: "POST",
                })
              ).status,
            ).toBe(403);
            const approved = await submit();
            expect(approved.status).toBe(200);
            expect(approved.headers.get("content-type")).toContain("text/html");
            expect(approved.headers.get("referrer-policy")).toBe("no-referrer");
            expect(approved.headers.get("cache-control")).toBe("no-store");
            expect(approved.headers.get("content-security-policy")).toContain("default-src 'none'");
            const html = await approved.text();
            expect(html).toContain("WorkBuddy");
            expect(html).toContain("国内 IPIP");
            expect(html).not.toContain("docker compose");
            expect(html).toContain('href="https://developers.weixin.qq.com/platform/"');
            expect(html).toContain("IP 白名单");
            expect(html).not.toContain(pairingCode);
            expect(html).not.toContain(parsed.pathname);
            expect(html).not.toContain("<script");
            expect(html).not.toContain("<form");
            expect((await submit()).status).toBe(410);
          }
          return true;
        },
      });

      await client.setup({ noOpen: false, server: baseUrl, timeoutSeconds: 5 }, output);
      await expect(
        createSelfHostServer({ ...environment, DXC_WECHAT_APP_ID: "wx1111111111111111" }),
      ).rejects.toThrow("DXC_SELF_HOST_ACCOUNT_MISMATCH");
      const wrongWorker = runWechatDraftWorker(
        AbortSignal.abort(),
        { ...environment, DXC_WECHAT_APP_ID: "wx1111111111111111" },
        () => Promise.reject(new Error("must not call WeChat")),
      );
      await expect(wrongWorker).rejects.toThrow("DXC_SELF_HOST_ACCOUNT_MISMATCH");
      const second = new WechatCli({
        fetch: fetchLocal,
        stateDirectory: path.join(temporary, "second"),
        async openExternal(url) {
          const result = await fetchLocal(url, {
            body: new URLSearchParams({ code: pairingCode }),
            headers: { origin: baseUrl },
            method: "POST",
          });
          expect(result.status).toBe(409);
          throw new Error("replay rejected");
        },
      });
      await expect(
        second.setup({ server: baseUrl, noOpen: false, timeoutSeconds: 5 }, output),
      ).rejects.toThrow("replay rejected");
      const account = (await client.accounts(output, false, undefined, true))[0]!;
      expect(account.bindingVersion).toBe(account.id);
      expect(account.context).toBeTruthy();
      const delivery = {
        projectId: randomUUID(),
        roundId: randomUUID(),
        operation: "CREATE",
      } as const;
      expect(account.accountType).toBe("公众号直连");

      const preview = await client.previewDraft(
        {
          accountId: account.id,
          delivery,
          bindingVersion: account.bindingVersion!,
          loginContext: account.context!,
          articleFile: article,
          browserMode: "system",
          coverFile: screenshot,
        },
        output,
      );
      const confirmation = {
        accountId: account.id,
        delivery,
        loginContext: account.context!,
        confirmed: true,
        idempotencyKey: "self-host-integration-test",
        selectedSnapshotId: preview.snapshot.id,
        selectedSnapshotHash: preview.snapshot.snapshotHash,
        selectionRevision: 1,
        snapshotHash: preview.snapshot.snapshotHash,
        snapshotId: preview.snapshot.id,
        templateId: preview.snapshot.templateId,
      } as const;
      await expect(client.createDraft(confirmation, output)).rejects.toThrow();
      expect((await fetchLocal(preview.preview.url)).status).toBe(200);
      const viewed = await client.draftPreviewStatus(
        { snapshotHash: preview.snapshot.snapshotHash, snapshotId: preview.snapshot.id },
        output,
      );
      await expect(
        client.createDraft({ ...confirmation, loginContext: "0".repeat(64) }, output),
      ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
      const intent = await client.createDraft(
        { ...confirmation, selectionRevision: viewed.selectionRevision },
        output,
      );
      const repeated = await client.createDraft(
        { ...confirmation, selectionRevision: viewed.selectionRevision },
        output,
      );
      expect(repeated.intent.id).toBe(intent.intent.id);

      const operations: string[] = [];
      let saved: Record<string, string> | undefined;
      const fakeWechat: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        operations.push(url.pathname);
        switch (url.pathname) {
          case "/cgi-bin/stable_token":
            expect(await request.json()).toMatchObject({
              force_refresh: false,
              grant_type: "client_credential",
            });
            return Response.json({ access_token: "fixture-access-token", expires_in: 7200 });
          case "/cgi-bin/material/add_material":
            expect((await request.formData()).get("media")).toBeInstanceOf(Blob);
            return Response.json({ media_id: "fixture-cover", url: "https://mmbiz.qpic.cn/cover" });
          case "/cgi-bin/media/uploadimg":
            expect((await request.formData()).get("media")).toBeInstanceOf(Blob);
            return Response.json({ url: "https://mmbiz.qpic.cn/fixture/body/0" });
          case "/cgi-bin/draft/add": {
            const body = (await request.json()) as { articles: Array<Record<string, string>> };
            saved = body.articles[0];
            expect(saved?.["content"]).toContain("https://mmbiz.qpic.cn/fixture/body/0");
            return Response.json({ media_id: "fixture-draft" });
          }
          case "/cgi-bin/draft/get":
            expect(await request.json()).toEqual({ media_id: "fixture-draft" });
            return Response.json({ news_item: [saved] });
          default:
            throw new Error("unexpected provider endpoint");
        }
      };
      worker = runWechatDraftWorker(stop.signal, environment, fakeWechat);
      await expect
        .poll(
          async () => {
            const status = await client.publishingDraftStatus(intent.intent.id, output);
            return status.intent.status;
          },
          { timeout: 10_000 },
        )
        .toBe("SUCCEEDED");
      expect((await client.publishingDraftStatus(intent.intent.id, output)).intent.mediaId).toBe(
        "fixture-draft",
      );
      expect(operations).toEqual([
        "/cgi-bin/stable_token",
        "/cgi-bin/material/add_material",
        "/cgi-bin/media/uploadimg",
        "/cgi-bin/draft/add",
        "/cgi-bin/draft/get",
      ]);
    } finally {
      stop.abort();
      try {
        await worker;
      } finally {
        await server.close();
        const database = new MongoClient(mongo!);
        try {
          await database.db(environment.DXC_MONGODB_DATABASE).dropDatabase();
        } finally {
          await database.close();
        }
        await rm(temporary, { recursive: true, force: true });
      }
    }
  }, 20_000);
});
