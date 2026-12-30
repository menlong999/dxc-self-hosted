import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  FileSystemObjectStorage,
  InMemoryObjectStorage,
  ObjectStorageError,
} from "../src/index.js";

describe("object storage adapters", () => {
  it("rejects a filesystem root directory", () => {
    expect(() => new FileSystemObjectStorage("/")).toThrowError("OBJECT_STORAGE_DIRECTORY_INVALID");
  });

  it("keeps in-memory objects immutable across reads", async () => {
    const storage = new InMemoryObjectStorage();
    const bytes = Uint8Array.from([1, 2, 3]);
    await storage.putObject({
      bytes,
      contentType: "application/octet-stream",
      key: "tenants/test/articles/example/source.md",
    });
    bytes[0] = 9;
    const first = await storage.getObject("tenants/test/articles/example/source.md");
    expect(first?.bytes).toEqual(Uint8Array.from([1, 2, 3]));
    if (first !== undefined) {
      first.bytes[1] = 8;
    }
    await expect(
      storage.getObject("tenants/test/articles/example/source.md"),
    ).resolves.toMatchObject({
      bytes: Uint8Array.from([1, 2, 3]),
      contentType: "application/octet-stream",
    });
  });

  it("writes private filesystem objects and rejects traversal keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-object-storage-"));
    const storage = new FileSystemObjectStorage(root);
    try {
      await storage.putObject({
        bytes: Buffer.from("private article"),
        contentType: "text/markdown",
        key: "tenants/test/articles/example/source.md",
      });
      const target = path.join(root, "tenants/test/articles/example/source.md");
      if (process.platform !== "win32") {
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      }
      await expect(
        storage.getObject("tenants/test/articles/example/source.md"),
      ).resolves.toMatchObject({
        bytes: Buffer.from("private article"),
        contentType: "text/markdown",
      });
      await expect(
        storage.putObject({
          bytes: Buffer.from("unsafe"),
          contentType: "text/plain",
          key: "../outside",
        }),
      ).rejects.toBeInstanceOf(ObjectStorageError);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
