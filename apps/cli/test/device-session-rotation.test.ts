import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { deviceSessionRefreshRequestSchema } from "@dxc/contracts";
import { createDeviceProofMessage, generateDeviceKeyPair, signDeviceProof } from "@dxc/security";
import { afterEach, expect, it } from "vitest";

import { IdentityError, IdentityService } from "../../server/src/identity/service.js";
import { hashSecret } from "../../server/src/wechat/crypto.js";
import { InMemoryWechatBindingStore } from "../../server/src/wechat/in-memory-store.js";
import { runCli } from "../src/program.js";
import { WechatCli } from "../src/wechat.js";

const directories: string[] = [];
const output = { writeStdout() {}, writeStderr() {} };
const secret = () => randomBytes(32).toString("base64url");
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  let now = Date.UTC(2026, 10, 25);
  const service = new IdentityService({
    now: () => new Date(now),
    store: new InMemoryWechatBindingStore(),
  });
  const keys = generateDeviceKeyPair();
  const deviceName = "续期测试设备";
  const installationId = randomUUID();
  const deviceToken = secret();
  const deviceRefreshToken = secret();
  const binding = await service.createBindingSession({
    deviceName,
    installationId,
    publicKeyPem: keys.publicKeyPem,
  });
  const hashes = {
    deviceRefreshTokenHash: hashSecret(deviceRefreshToken),
    deviceSessionTokenHash: hashSecret(deviceToken),
  };
  const message = createDeviceProofMessage({
    ...hashes,
    bindingSessionId: binding.id,
    challenge: binding.challenge,
    installationId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
  });
  const proof = await service.proveBindingSession(binding.id, {
    ...hashes,
    challenge: binding.challenge,
    signature: signDeviceProof(keys.privateKeyPem, message),
  });
  await service.resolveAuthorizationPrincipal(
    proof.bindingToken,
    randomUUID(),
    new Date(now + 600_000),
  );
  const { deviceId } = await service.bindAuthenticatedDevice({
    bindingSessionId: binding.id,
    tenantId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
  });
  now += 2 * 86_400_000;
  const session = { apiBaseUrl: "https://example.test", deviceId, deviceToken, deviceRefreshToken };
  const rotations: string[] = [];
  const reasons: string[] = [];
  async function install(pendingRefresh?: {
    rotationId: string;
    nextDeviceToken: string;
    nextDeviceRefreshToken: string;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dxc-rotation-"));
    directories.push(dir);
    const file = path.join(dir, "wechat-session.json");
    await writeFile(file, JSON.stringify({ ...session, pendingRefresh }), { mode: 0o600 });
    await writeFile(
      path.join(dir, "device-identity.json"),
      JSON.stringify({ ...keys, deviceName, installationId }),
      { mode: 0o600 },
    );
    return {
      file,
      accounts(afterRotation?: () => Promise<void>) {
        const cli = new WechatCli({
          stateDirectory: dir,
          fetch: async (input, init) => {
            try {
              const url = input instanceof Request ? input.url : input.toString();
              if (url.endsWith("/refresh")) {
                if (typeof init?.body !== "string")
                  throw new Error("Expected JSON refresh request");
                const request = deviceSessionRefreshRequestSchema.parse(JSON.parse(init.body));
                rotations.push(request.rotationId);
                const status = await service.refreshSession(request);
                await afterRotation?.();
                return Response.json(status);
              }
              expect(url).toBe(session.apiBaseUrl + "/api/v1/wechat/accounts");
              await service.status(new Headers(init?.headers).get("authorization")?.slice(7) ?? "");
              return Response.json({ accounts: [] });
            } catch (error) {
              if (!(error instanceof IdentityError)) throw error;
              reasons.push(error.message);
              return Response.json(
                {
                  error: { code: error.code, message: "设备身份请求未通过校验", retryable: false },
                },
                { status: error.statusCode },
              );
            }
          },
        });
        return cli.accounts(output);
      },
    };
  }
  return {
    install,
    rotations,
    reasons,
    session,
    expireAccess: () => {
      now += 2 * 86_400_000;
    },
  };
}

it("converges independent clients starting with the same expired session on the accepted rotation", async () => {
  const f = await fixture();
  const first = await f.install();
  const second = await f.install();
  const results = await Promise.allSettled([first.accounts(), second.accounts()]);
  expect(f.reasons).not.toContain("Previous refresh credential reused with different rotation");
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(new Set(f.rotations).size).toBe(1);
  expect(await readFile(first.file, "utf8")).toBe(await readFile(second.file, "utf8"));
  expect(await second.accounts()).toEqual([]);
  expect(f.rotations).toHaveLength(2);
});

it("resumes a saved legacy proposal after the successful response is lost", async () => {
  const f = await fixture();
  const pending = {
    rotationId: randomUUID(),
    nextDeviceToken: secret(),
    nextDeviceRefreshToken: secret(),
  };
  const local = await f.install(pending);
  await expect(local.accounts(() => Promise.reject(new Error("connection lost")))).rejects.toThrow(
    "connection lost",
  );
  await expect(local.accounts()).resolves.toEqual([]);
  expect(f.rotations).toEqual([pending.rotationId, pending.rotationId]);
  expect(JSON.parse(await readFile(local.file, "utf8"))).toEqual({
    ...f.session,
    deviceToken: pending.nextDeviceToken,
    deviceRefreshToken: pending.nextDeviceRefreshToken,
  });
});

it("preserves a logout completed while refresh was in flight", async () => {
  const f = await fixture();
  const local = await f.install();
  await expect(local.accounts(() => rm(local.file))).rejects.toMatchObject({
    code: "DXC_WECHAT_NOT_CONNECTED",
  });
  await expect(readFile(local.file)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves a replacement login on the same device after a delayed refresh response", async () => {
  const f = await fixture();
  const local = await f.install();
  const replacement = { ...f.session, deviceToken: secret(), deviceRefreshToken: secret() };
  await expect(
    local.accounts(() => writeFile(local.file, JSON.stringify(replacement))),
  ).rejects.toMatchObject({ code: "DEVICE_SESSION_UNAUTHORIZED" });
  expect(JSON.parse(await readFile(local.file, "utf8"))).toEqual(replacement);
});

it("provides a personal login recovery action for an already stranded legacy proposal", async () => {
  const f = await fixture();
  const accepted = await f.install();
  await accepted.accounts();
  const stranded = await f.install({
    rotationId: randomUUID(),
    nextDeviceToken: secret(),
    nextDeviceRefreshToken: secret(),
  });
  await expect(stranded.accounts()).rejects.toMatchObject({
    code: "DEVICE_REFRESH_CONFLICT",
    fields: {
      httpStatus: 409,
      recovery: "请执行 dxc-self-hosted setup，使用新的实例配对码连接设备。",
    },
  });
  expect(f.reasons).toContain("Previous refresh credential reused with different rotation");
  expect(f.rotations).toHaveLength(2);
});

it("recovers a lost response from disk and starts a different rotation on the next expiry", async () => {
  const f = await fixture();
  const local = await f.install();
  await expect(local.accounts(() => Promise.reject(new Error("response lost")))).rejects.toThrow(
    "response lost",
  );
  await expect(local.accounts()).resolves.toEqual([]);
  expect(f.rotations[0]).toBe(f.rotations[1]);
  f.expireAccess();
  await expect(local.accounts()).resolves.toEqual([]);
  expect(f.rotations).toHaveLength(3);
  expect(f.rotations[2]).not.toBe(f.rotations[1]);
});

it("keeps one usable session file across overlapping commands in the same directory", async () => {
  const f = await fixture();
  const local = await f.install();
  await expect(
    Promise.all([local.accounts(), local.accounts(), local.accounts()]),
  ).resolves.toEqual([[], [], []]);
  expect(new Set(f.rotations).size).toBe(1);
  await expect(local.accounts()).resolves.toEqual([]);
  expect(f.reasons).not.toContain("Previous refresh credential reused with different rotation");
});

it("reports a successful device status once in JSON and once in the matching machine frame", async () => {
  const f = await fixture();
  const local = await f.install();
  const result = { stdout: "", frame: "", exit: 0 };
  await runCli(["node", "dxc", "auth", "status", "--json"], {
    currentDirectory: path.dirname(local.file),
    homeDirectory: path.dirname(local.file),
    nodeVersion: process.version,
    wechatDependencies: {
      stateDirectory: path.dirname(local.file),
      fetch: () =>
        Promise.resolve(
          Response.json({
            identity: {
              deviceId: f.session.deviceId,
              deviceName: "测试设备",
              tenantId: randomUUID(),
              userId: randomUUID(),
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          }),
        ),
    },
    writeStdout: (s) => {
      result.stdout += s;
    },
    writeStderr() {},
    writeMachineFrame: (s) => {
      result.frame += s;
    },
    setExitCode: (n) => {
      result.exit = n;
    },
  });
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    identity: { deviceId: f.session.deviceId },
  });
  expect(result.frame).toBe("DXC_RESULT " + result.stdout);
});
