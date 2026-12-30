import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { contentProfileSchema, contentProfileStatusResultSchema } from "@dxc/contracts";
import { describe, expect, it } from "vitest";

import { ContentMemoryCli, ProfileCli } from "../src/profile.js";

type ProfileConfirmationChoice =
  | "profile_confirmation.auto-until-delivery"
  | "profile_confirmation.guided"
  | "profile_confirmation.review-every-stage";

async function completeProfileSession(
  cli: ProfileCli,
  confirmationPolicy: ProfileConfirmationChoice = "profile_confirmation.guided",
) {
  const begun = await cli.begin();
  if (begun.data.status !== "question") {
    throw new Error("profile begin did not return a question");
  }
  const sessionId = begun.data.profileSessionId;
  await cli.answer(sessionId, { choices: ["profile_creator.expert"] });
  await cli.answer(sessionId, { choices: [], text: "DxC 作者" });
  await cli.answer(sessionId, {
    choices: ["profile_domain.technology", "profile_domain.business"],
  });
  await cli.answer(sessionId, { choices: ["profile_audience.problem-aware"] });
  await cli.answer(sessionId, { choices: ["profile_value.action"] });
  return cli.answer(sessionId, { choices: [confirmationPolicy] });
}

describe("dxc profile CLI", () => {
  it("reads an existing profile and preserves stable identity and optional fields through a session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-existing-"));
    const homeDirectory = path.join(root, "home");
    const stateDirectory = path.join(homeDirectory, ".dxc-self-hosted");
    const target = path.join(stateDirectory, "content-profile.json");
    await mkdir(stateDirectory, { mode: 0o700, recursive: true });
    const existing = contentProfileSchema.parse({
      answers: [
        {
          questionId: "content.goal",
          selectedOptionIds: ["grow-audience"],
        },
      ],
      createdAt: "2026-07-26T01:02:03.000Z",
      profileId: "774765a3-07c1-4c2a-b142-b2b34e86688e",
      questionnaireVersion: "dxc-onboarding@1",
      schemaVersion: "1",
      updatedAt: "2026-07-26T01:02:03.000Z",
      user: {
        confirmationPolicy: "guided",
        contentValuePromise: "每篇文章给出一个可执行的行动建议",
        coreValues: "真实、克制、站在普通人一边",
        creatorRole: "职场成长博主",
        displayName: "饭大",
        historyDirectory: "D:/Writing/历史文章",
        penName: "饭大先生",
        pointOfView: "第二人称“你”",
        primaryDomains: ["职场", "个人成长"],
        primaryPlatform: "wechat-official-account",
        publishingCadence: "每周三篇",
        redLines: "性别对立、地域歧视和虚假鸡汤",
        targetAudience: "25–35 岁一二线职场人",
        titlePreferences: "共鸣和争议，但不夸大承诺",
        visualGenerationAuthorization: { maxImagesPerRun: 4, mode: "auto-within-limit" },
        visualPreferences: "极简文字海报，莫兰迪配色",
        writingVoice: "犀利但不刻薄，短段落",
      },
    });
    await writeFile(target, `${JSON.stringify(existing)}\n`, { mode: 0o600 });
    await chmod(target, 0o600);
    const cli = new ProfileCli({
      currentDirectory: root,
      homeDirectory,
      now: () => new Date("2026-08-14T01:02:03.000Z"),
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });

    try {
      const before = contentProfileStatusResultSchema.parse(await cli.status());
      expect(before.data.configured).toBe(true);
      await expect(cli.workflowContext()).resolves.toMatchObject({
        profile: { displayName: "饭大", penName: "饭大先生" },
      });

      const completed = await completeProfileSession(
        cli,
        "profile_confirmation.review-every-stage",
      );
      expect(completed.data).toMatchObject({
        profile: {
          confirmation: {
            label: "每个内容阶段都展示并等待确认",
            reviewEveryStage: true,
          },
          penName: "饭大先生",
        },
        status: "completed",
      });
      expect(JSON.stringify(completed.data)).not.toMatch(
        /answers|profileId|confirmationPolicy|profilePath|userMemoryPath/u,
      );
      if (completed.data.status === "completed") {
        expect(completed.data.profile).not.toHaveProperty("visualGenerationAuthorization");
      }
      const persisted = contentProfileSchema.parse(JSON.parse(await readFile(target, "utf8")));
      expect(persisted).toMatchObject({
        createdAt: existing.createdAt,
        profileId: existing.profileId,
        user: {
          confirmationPolicy: "review-every-stage",
          historyDirectory: "D:/Writing/历史文章",
          penName: "饭大先生",
        },
      });
      expect(persisted.user).not.toHaveProperty("visualGenerationAuthorization");

      const userMemory = path.join(stateDirectory, "USER.md");
      if (process.platform !== "win32") {
        expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
        expect((await stat(target)).mode & 0o777).toBe(0o600);
        expect((await stat(userMemory)).mode & 0o777).toBe(0o600);
      }
      expect(await readFile(userMemory, "utf8")).toContain("已授权目录：D:/Writing/历史文章");
      expect(await readFile(userMemory, "utf8")).toContain("每个内容阶段都确认");
      expect(await readFile(userMemory, "utf8")).toContain("图片生成前不单独申请授权");
      expect(await readFile(userMemory, "utf8")).toContain("最终预览并明确确认一次");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports an unconfigured profile without creating local state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-unconfigured-"));
    try {
      const result = await new ProfileCli({
        currentDirectory: root,
        homeDirectory: root,
      }).status();
      expect(result.data).toEqual({ configured: false });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not overwrite an invalid existing profile through a session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-invalid-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    const target = path.join(stateDirectory, "content-profile.json");
    await mkdir(stateDirectory, { mode: 0o700, recursive: true });
    await writeFile(target, '{"schemaVersion":"1"}\n', { mode: 0o600 });
    await chmod(target, 0o600);
    const cli = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });

    try {
      await expect(completeProfileSession(cli)).rejects.toMatchObject({
        code: "DXC_PROFILE_INVALID",
      });
      expect(await readFile(target, "utf8")).toBe('{"schemaVersion":"1"}\n');
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("creates a profile through an opaque session and projects active memories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-memory-"));
    const homeDirectory = path.join(root, "home");
    const profileIds = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    const now = () => new Date("2026-08-14T01:02:03.000Z");
    const profileCli = new ProfileCli({
      currentDirectory: root,
      homeDirectory,
      now,
      randomUUID: () => profileIds.shift() ?? "22222222-2222-4222-8222-222222222222",
    });

    try {
      const completed = await completeProfileSession(
        profileCli,
        "profile_confirmation.auto-until-delivery",
      );
      expect(completed.data).toMatchObject({
        profile: {
          confirmation: {
            label: "自动推进到交付前确认",
            reviewEveryStage: false,
          },
        },
        status: "completed",
      });
      expect(
        contentProfileSchema.parse(
          JSON.parse(
            await readFile(
              path.join(homeDirectory, ".dxc-self-hosted", "content-profile.json"),
              "utf8",
            ),
          ),
        ),
      ).toMatchObject({
        profileId: "22222222-2222-4222-8222-222222222222",
        user: { confirmationPolicy: "auto-until-delivery" },
      });
      const sessionPath = path.join(
        homeDirectory,
        ".dxc",
        "profile-sessions",
        "11111111-1111-4111-8111-111111111111.json",
      );
      await expect(readFile(sessionPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await readFile(path.join(homeDirectory, ".dxc-self-hosted", "USER.md"), "utf8"),
      ).toContain("内容阶段自动推进，只在最终微信预览后确认");

      const memoryIds = [
        "c1f25078-aa48-4c2c-9cf8-35a04ef896b3",
        "9b144b50-24d0-4be2-b587-74329d8a35bb",
        "99999999-9999-4999-8999-999999999998",
      ];
      const memoryCli = new ContentMemoryCli({
        currentDirectory: root,
        homeDirectory,
        now,
        randomUUID: () => memoryIds.shift() ?? "9b144b50-24d0-4be2-b587-74329d8a35bb",
      });
      const added = await memoryCli.add({
        content: "八月主推面向餐饮老板的增长训练营。",
        expiresAt: "2026-08-31T15:59:59.000Z",
        kind: "temporary-campaign",
        scope: "global",
      });
      expect(JSON.stringify(added.data)).not.toMatch(/memoryPath|scope|source|status/u);
      expect(
        await readFile(path.join(homeDirectory, ".dxc-self-hosted", "USER.md"), "utf8"),
      ).toContain("面向餐饮老板的增长训练营");

      const corrected = await memoryCli.correct(added.data.memory.id, {
        content: "八月主推面向零售老板的增长训练营。",
        expiresAt: "2026-08-31T15:59:59.000Z",
        kind: "temporary-campaign",
      });
      expect(corrected.data.archivedMemory.id).toBe(added.data.memory.id);
      expect((await memoryCli.list()).data.memories).toMatchObject([
        { content: "八月主推面向零售老板的增长训练营。" },
      ]);
      const longTerm = await memoryCli.correct(
        corrected.data.memory.id,
        { kind: "business-context" },
        true,
      );
      expect(longTerm.data.memory).not.toHaveProperty("expiresAt");
      await expect(memoryCli.archive(longTerm.data.memory.id)).resolves.toMatchObject({
        data: { outcome: "archived" },
        ok: true,
      });
      await expect(memoryCli.archive(longTerm.data.memory.id)).resolves.toMatchObject({
        data: { outcome: "already-archived" },
        ok: true,
      });
      const expired = await memoryCli.add({
        content: "已经结束的七月活动。",
        expiresAt: "2026-07-31T15:59:59.000Z",
        kind: "temporary-campaign",
        scope: "global",
      });
      await expect(memoryCli.archive(expired.data.memory.id)).resolves.toMatchObject({
        data: { outcome: "already-inactive" },
        ok: true,
      });
      await expect(memoryCli.archive("99999999-9999-4999-8999-999999999999")).rejects.toMatchObject(
        { code: "DXC_MEMORY_NOT_FOUND" },
      );
      expect((await memoryCli.list()).data.memories).toHaveLength(0);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not leave a half correction when the replacement record is invalid", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-correct-"));
    const originalId = "c1f25078-aa48-4c2c-9cf8-35a04ef896b3";
    const ids = [originalId, "invalid-replacement-id"];
    const memoryCli = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      now: () => new Date("2026-08-14T00:00:00.000Z"),
      randomUUID: () => ids.shift() ?? "invalid-replacement-id",
    });
    try {
      await memoryCli.add({
        content: "原始记忆必须继续有效。",
        kind: "writing-preference",
        scope: "global",
      });
      await expect(
        memoryCli.correct(originalId, {
          content: "这个替换记录不得半写入。",
          kind: "writing-preference",
        }),
      ).rejects.toBeDefined();

      expect((await memoryCli.list()).data.memories).toEqual([
        expect.objectContaining({
          content: "原始记忆必须继续有效。",
          id: originalId,
        }),
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("updates one profile field without replaying the full questionnaire and persists answers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-field-"));
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
    ];
    const cli = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => ids.shift()!,
    });
    try {
      const created = await completeProfileSession(cli);
      expect(created.data.status).toBe("completed");
      expect(
        contentProfileSchema.parse(
          JSON.parse(
            await readFile(path.join(root, ".dxc-self-hosted", "content-profile.json"), "utf8"),
          ),
        ).answers,
      ).toHaveLength(6);

      const confirmation = await cli.begin("confirmation-policy");
      expect(confirmation.data).toMatchObject({
        question: { field: "confirmation-policy" },
        status: "question",
      });
      if (confirmation.data.status !== "question") {
        throw new Error("missing confirmation question");
      }
      const updated = await cli.answer(confirmation.data.profileSessionId, {
        choices: ["profile_confirmation.review-every-stage"],
      });
      expect(updated.data).toMatchObject({
        profile: { confirmation: { reviewEveryStage: true } },
        status: "completed",
      });

      const voice = await cli.begin("writing-voice");
      if (voice.data.status !== "question") {
        throw new Error("missing writing voice question");
      }
      const voiced = await cli.answer(voice.data.profileSessionId, {
        choices: [],
        text: "直接、具体、不过度煽情",
      });
      expect(voiced.data).toMatchObject({
        profile: {
          confirmation: { reviewEveryStage: true },
          writingVoice: "直接、具体、不过度煽情",
        },
        status: "completed",
      });
      expect(
        contentProfileSchema.parse(
          JSON.parse(
            await readFile(path.join(root, ".dxc-self-hosted", "content-profile.json"), "utf8"),
          ),
        ).answers,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ questionId: "writing-voice", text: "直接、具体、不过度煽情" }),
        ]),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("expires abandoned profile sessions and removes their private state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-expired-"));
    let now = new Date("2026-08-14T00:00:00.000Z");
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const cli = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      now: () => now,
      randomUUID: () => sessionId,
    });
    try {
      await cli.begin();
      now = new Date("2026-08-15T00:00:01.000Z");
      await expect(
        cli.answer(sessionId, { choices: ["profile_creator.expert"] }),
      ).rejects.toMatchObject({ code: "DXC_PROFILE_SESSION_EXPIRED" });
      await expect(
        readFile(path.join(root, ".dxc-self-hosted", "profile-sessions", `${sessionId}.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes concurrent memory writes without losing records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-concurrent-"));
    let sequence = 0;
    const cli = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, "0")}`,
    });
    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          cli.add({
            content: `并发记忆 ${index}`,
            kind: "business-context",
            scope: "global",
          }),
        ),
      );
      expect((await cli.list()).data.memories).toHaveLength(20);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reconciles the derived user view when a duplicate memory is retried", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-derived-retry-"));
    const profile = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    const memory = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "22222222-2222-4222-8222-222222222222",
    });
    try {
      await completeProfileSession(profile);
      const userView = path.join(root, ".dxc-self-hosted", "USER.md");
      await rm(userView);
      await mkdir(userView);
      await expect(
        memory.add({
          content: "需要最终收敛的记忆。",
          kind: "writing-preference",
          scope: "global",
        }),
      ).resolves.toMatchObject({ ok: true });
      await rm(userView, { recursive: true });
      await expect(
        memory.add({
          content: "需要最终收敛的记忆。",
          kind: "writing-preference",
          scope: "global",
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(readFile(userView, "utf8")).resolves.toContain("需要最终收敛的记忆");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps reads side-effect free and refreshes projections on the next domain write", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-derived-reconcile-"));
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
    ];
    const profile = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => ids.shift() ?? "66666666-6666-4666-8666-666666666666",
    });
    const memory = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => ids.shift() ?? "66666666-6666-4666-8666-666666666666",
    });
    const userView = path.join(root, ".dxc-self-hosted", "USER.md");
    try {
      await mkdir(userView, { recursive: true });
      await completeProfileSession(profile);
      await rm(userView, { recursive: true });
      await profile.status();
      await expect(readFile(userView, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const profileWrite = await profile.begin("writing-voice");
      if (profileWrite.data.status !== "question") {
        throw new Error("missing profile write question");
      }
      await profile.answer(profileWrite.data.profileSessionId, {
        choices: [],
        text: "读操作不刷新投影",
      });
      await expect(readFile(userView, "utf8")).resolves.toContain("DxC 作者");

      const first = await memory.add({
        content: "需要更正的长期事实。",
        kind: "business-context",
        scope: "global",
      });
      const second = await memory.add({
        content: "需要归档的长期事实。",
        kind: "business-context",
        scope: "global",
      });
      await rm(userView);
      await mkdir(userView);
      await memory.correct(first.data.memory.id, { content: "已经更正的长期事实。" });
      await memory.archive(second.data.memory.id);
      await rm(userView, { recursive: true });
      await memory.list();
      await expect(readFile(userView, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await memory.add({
        content: "写操作负责刷新用户投影。",
        kind: "writing-preference",
        scope: "global",
      });
      const projection = await readFile(userView, "utf8");
      expect(projection).toContain("已经更正的长期事实");
      expect(projection).not.toContain("需要归档的长期事实");
      expect(projection).toContain("写操作负责刷新用户投影");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("allows a new active memory after another memory is archived", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-capacity-"));
    let sequence = 0;
    const memory = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, "0")}`,
    });
    try {
      const records: Array<Awaited<ReturnType<ContentMemoryCli["add"]>>> = [];
      for (let index = 0; index < 100; index += 1) {
        records.push(
          await memory.add({
            content: `容量记忆 ${index}`,
            kind: "business-context",
            scope: "global",
          }),
        );
      }
      await memory.archive(records[0]!.data.memory.id);
      await expect(
        memory.add({ content: "归档后可继续保存。", kind: "business-context", scope: "global" }),
      ).resolves.toMatchObject({ ok: true });
      const database = new DatabaseSync(
        path.join(root, ".dxc-self-hosted", "content-memory.sqlite"),
        {
          readOnly: true,
        },
      );
      try {
        const active = database
          .prepare("SELECT memory_id FROM memory_entries WHERE status = 'active'")
          .all() as Array<{ memory_id: string }>;
        expect(active).toHaveLength(100);
        expect(active.some((record) => record.memory_id === records[0]!.data.memory.id)).toBe(
          false,
        );
      } finally {
        database.close();
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 20_000);

  it("rejects a local profile symlink instead of following it", async () => {
    if (process.platform === "win32") {
      return;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-symlink-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    const outside = path.join(root, "outside.json");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(outside, "{}");
    await chmod(outside, 0o600);
    await symlink(outside, path.join(stateDirectory, "content-profile.json"));

    try {
      await expect(
        new ProfileCli({
          currentDirectory: root,
          homeDirectory: root,
        }).status(),
      ).rejects.toMatchObject({ code: "DXC_PROFILE_INVALID" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
