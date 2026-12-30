import { mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareArticleImport } from "../src/article-import.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  return { ...original, open: vi.fn(original.open) };
});

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(open).mockReset();
  vi.mocked(open).mockImplementation(
    (await vi.importActual<typeof FsPromises>("node:fs/promises")).open,
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "dxc-import-identity-")));
  roots.push(directory);
  const source = path.join(directory, "Article.md");
  await writeFile(source, "# Identity fixture\n\nUnchanged content.\n");
  return {
    directory,
    source,
    run: () =>
      prepareArticleImport({ source, currentDirectory: directory, homeDirectory: directory }),
    original: await vi.importActual<typeof FsPromises>("node:fs/promises"),
  };
}

it("rejects a path replaced with a different file even when bytes are identical", async () => {
  const f = await fixture();
  vi.mocked(open)
    .mockImplementationOnce(f.original.open)
    .mockImplementationOnce(async (...args) => {
      await rename(f.source, path.join(f.directory, "Original.md"));
      await writeFile(f.source, "# Identity fixture\n\nUnchanged content.\n");
      return f.original.open(...args);
    });
  await expect(f.run()).rejects.toHaveProperty("actual", "file.changed-during-read");
});

it("keeps the volume identity check when comparing file handles", async () => {
  const f = await fixture();
  vi.mocked(open)
    .mockImplementationOnce(f.original.open)
    .mockImplementationOnce(async (...args) => {
      const handle = await f.original.open(...args);
      const metadata = await handle.stat({ bigint: true });
      metadata.dev += 1n;
      vi.spyOn(handle, "stat").mockResolvedValue(metadata);
      return handle;
    });
  await expect(f.run()).rejects.toHaveProperty("actual", "file.changed-during-read");
});

it.skipIf(process.platform !== "win32")(
  "accepts native Windows casing while preserving the canonical path identity",
  async () => {
    const f = await fixture();
    await expect(
      prepareArticleImport({
        source: path.join(f.directory, "article.md"),
        currentDirectory: f.directory,
        homeDirectory: f.directory,
      }),
    ).resolves.toMatchObject({ format: "markdown" });
  },
);
