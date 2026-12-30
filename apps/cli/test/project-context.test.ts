import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readPrivateFile } from "../src/local-state.js";
import { PROJECT_CONTEXT_MAXIMUM_BYTES, writeProjectContext } from "../src/project-context.js";

describe("project context byte boundary", () => {
  it.each([-1, 0, 1])(
    "checks serialized UTF-8 bytes before replacing a context: boundary %+i",
    async (delta) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-context-byte-boundary-"));
      const target = path.join(root, "context.json");
      const overhead = Buffer.byteLength(`${JSON.stringify({ content: "" }, undefined, 2)}\n`);
      const payloadBytes = PROJECT_CONTEXT_MAXIMUM_BYTES + delta - overhead;
      const content = `${"中".repeat(Math.floor(payloadBytes / 3))}${"x".repeat(payloadBytes % 3)}`;
      const value = { content };
      const serialized = `${JSON.stringify(value, undefined, 2)}\n`;
      try {
        await writeFile(target, "previous", { mode: 0o600 });
        expect(Buffer.byteLength(serialized)).toBe(PROJECT_CONTEXT_MAXIMUM_BYTES + delta);
        expect(serialized.length).toBeLessThan(PROJECT_CONTEXT_MAXIMUM_BYTES);
        if (delta > 0) {
          await expect(writeProjectContext(target, value)).rejects.toMatchObject({
            failure: "invalid",
          });
          expect(await readFile(target, "utf8")).toBe("previous");
          await writeFile(target, serialized, { mode: 0o600 });
          await expect(
            readPrivateFile(target, PROJECT_CONTEXT_MAXIMUM_BYTES),
          ).rejects.toMatchObject({ failure: "invalid" });
        } else {
          await writeProjectContext(target, value);
          expect(await readPrivateFile(target, PROJECT_CONTEXT_MAXIMUM_BYTES)).toBe(serialized);
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );
});
