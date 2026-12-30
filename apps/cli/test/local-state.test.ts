import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import * as filesystem from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

import {
  LocalStateError,
  readPrivateFile,
  withLocalWrites,
  writePrivateBuffer,
} from "../src/local-state.js";

vi.mock("node:fs/promises", { spy: true });

describe("private local-state writes", () => {
  it("does not repair or read a symlink target or an oversized file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-state-repair-boundary-"));
    const target = path.join(root, "outside.json");
    try {
      await writeFile(target, "private", { mode: 0o644 });
      await filesystem.symlink(target, path.join(root, "state.json"));
      await expect(readPrivateFile(path.join(root, "state.json"), 100)).rejects.toMatchObject({
        failure: "invalid",
      });
      await expect(readPrivateFile(target, 1)).rejects.toMatchObject({ failure: "invalid" });
      if (process.platform !== "win32")
        expect((await filesystem.stat(target)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "repairs host-created permissions before reading owned state",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-state-mode-"));
      const target = path.join(root, "state.json");
      try {
        await writeFile(target, "saved", { mode: 0o644 });
        await expect(readPrivateFile(target, 100)).resolves.toBe("saved");
        expect((await filesystem.stat(target)).mode & 0o777).toBe(0o600);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    "EPERM",
    "EACCES",
    "EROFS",
    "EIO",
    "CODEBUDDY_BROKER_DENY",
    "CODEBUDDY_BROKER_OUTCOME_UNKNOWN",
  ])("stops before the action when the target state directory rejects access: %s", async (code) => {
    const mkdir = vi
      .spyOn(filesystem, "mkdir")
      .mockRejectedValueOnce(Object.assign(new Error("private path must not escape"), { code }));
    const action = vi.fn();
    try {
      await expect(
        withLocalWrites(["/fixture/article/.dxc/workflow.json"], action),
      ).rejects.toMatchObject({
        failure: "io",
        ioCode: code,
        permissionDenied: !["EIO", "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"].includes(code),
      });
      expect(action).not.toHaveBeenCalled();
    } finally {
      mkdir.mockRestore();
    }
  });

  it("does not create disk lock files during repeated writes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-released-lock-"));
    const target = path.join(root, "state.json");
    try {
      for (let index = 0; index < 20; index += 1) {
        await withLocalWrites([target], async () => {
          await writePrivateBuffer(target, Buffer.from(String(index), "utf8"));
        });
      }

      expect(await readFile(target, "utf8")).toBe("19");
      const entries = (await readdir(root)).sort();
      expect(entries).toEqual(["state.json"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("fails fast with safe active-operation context for a live owner", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-active-operation-lock-"));
    const target = path.join(root, "state.json");
    let reportEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      reportEntered = resolve;
    });
    let releaseHolder!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holder = withLocalWrites(
      [target],
      async () => {
        reportEntered();
        await hold;
      },
      { activeOperation: "generating-preview", failFastOnBusy: true },
    );
    try {
      await entered;
      const startedAt = Date.now();
      let failure: unknown;
      try {
        await withLocalWrites([target], () => Promise.resolve(undefined), {
          activeOperation: "advancing-stage",
          failFastOnBusy: true,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(LocalStateError);
      if (!(failure instanceof LocalStateError)) {
        throw new Error("expected local state contention");
      }
      expect(failure.failure).toBe("busy");
      expect(failure.contention?.activeOperation).toBe("generating-preview");
      expect(typeof failure.contention?.activeSince).toBe("string");
      expect(typeof failure.contention?.invocationId).toBe("string");
      expect(Date.now() - startedAt).toBeLessThan(500);
    } finally {
      releaseHolder();
      await holder;
      await rm(root, { force: true, recursive: true });
    }
  });

  it("leaves old disk locks untouched and creates no lock while an action runs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-old-lock-"));
    const target = path.join(root, "state.json");
    const oldLock = path.join(root, ".state.json.lock");
    try {
      await writeFile(oldLock, "old lock", { mode: 0o600 });
      await withLocalWrites([target], async () => {
        expect(await readdir(root)).toEqual([".state.json.lock"]);
        await writePrivateBuffer(target, Buffer.from("saved"));
      });
      expect(await readFile(oldLock, "utf8")).toBe("old lock");
      expect((await readdir(root)).sort()).toEqual([".state.json.lock", "state.json"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes overlapping target sets without lost updates or deadlocks", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-local-writes-"));
    const a = path.join(root, "a.json");
    const b = path.join(root, "b.json");
    try {
      await writePrivateBuffer(a, Buffer.from("0"));
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          withLocalWrites(index % 2 === 0 ? [a, b, a] : [b, a], async () => {
            const count = Number(await readFile(a, "utf8"));
            await writePrivateBuffer(a, Buffer.from(String(count + 1)));
          }),
        ),
      );
      expect(await readFile(a, "utf8")).toBe("20");
      expect(await readdir(root)).toEqual(["a.json"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("releases all targets when the action fails and lets unrelated actions run", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-local-failure-"));
    const a = path.join(root, "a.json");
    const b = path.join(root, "b.json");
    try {
      await expect(
        withLocalWrites([a], async () => {
          await withLocalWrites([b], async () => {
            await writePrivateBuffer(b, Buffer.from("independent"));
          });
          throw new Error("action failed");
        }),
      ).rejects.toThrow("action failed");
      await withLocalWrites(
        [a, b],
        async () => {
          await writePrivateBuffer(a, Buffer.from("recovered"));
        },
        { failFastOnBusy: true },
      );
      expect((await readdir(root)).sort()).toEqual(["a.json", "b.json"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects unsafe operation metadata before invoking the action", async () => {
    const action = vi.fn();
    await expect(
      withLocalWrites([], action, { activeOperation: "private/path" }),
    ).rejects.toMatchObject({ failure: "invalid" });
    expect(action).not.toHaveBeenCalled();
  });

  it.each(["EPERM", "CODEBUDDY_BROKER_DENY", "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"])(
    "preserves committed contents when an atomic replacement fails: %s",
    async (code) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-atomic-save-"));
      const target = path.join(root, "state.json");
      try {
        await writePrivateBuffer(target, Buffer.from("previous"));
        const rename = vi
          .spyOn(filesystem, "rename")
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("denied"), { code }));
        try {
          await expect(writePrivateBuffer(target, Buffer.from("next"))).rejects.toMatchObject({
            failure: "io",
            ioCode: code,
            permissionDenied: code !== "CODEBUDDY_BROKER_OUTCOME_UNKNOWN",
          });
          expect(rename).toHaveBeenCalledTimes(code === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN" ? 1 : 2);
        } finally {
          rename.mockRestore();
        }
        expect(await readFile(target, "utf8")).toBe("previous");
        if (code === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN") {
          const temporary = (await readdir(root)).find((name) => name.endsWith(".tmp"));
          expect(temporary).toBeDefined();
          expect(await readFile(path.join(root, temporary!), "utf8")).toBe("next");
        } else {
          expect(await readFile(`${target}.aborted`, "utf8")).toBe("next");
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );
});
