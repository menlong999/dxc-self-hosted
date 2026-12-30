import path from "node:path";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { updateCheckResultSchema, type UpdateCheckResult } from "@dxc/contracts";
import { z } from "zod";
import cliPackage from "../package.json" with { type: "json" };
import { readPrivateFile, withLocalWrites, writePrivateJson } from "./local-state.js";

const INTERVAL = 24 * 60 * 60 * 1_000;
const MAXIMUM_METADATA_BYTES = 64 * 1_024;
const stableVersion = z
  .string()
  .max(32)
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)
  .refine((version) => version.split(".").every((part) => Number.isSafeInteger(Number(part))));
const cacheSchema = z
  .object({
    version: z.literal(1),
    currentVersion: stableVersion,
    checkedAt: z.number().int().nonnegative(),
    latestVersion: stableVersion.nullable(),
    notifiedVersion: stableVersion.nullable(),
    notifiedAt: z.number().int().nonnegative(),
  })
  .strict();

export interface UpdateCheckDependencies {
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

async function registryVersion(fetcher: typeof globalThis.fetch): Promise<string> {
  const item = "@deployxai%2fdxc-self-hosted";
  const response = await fetcher(`https://registry.npmjs.org/${item}/latest`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error("registry unavailable");
  }
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAXIMUM_METADATA_BYTES) throw new Error("metadata too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return z
    .object({ version: stableVersion })
    .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown).version;
}

function newerThanCurrent(version: string): boolean {
  const latest = version.split(".").map(Number);
  const current = cliPackage.version.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (latest[index] !== current[index]) return latest[index]! > current[index]!;
  }
  return false;
}

export async function checkForUpdate(
  homeDirectory: string,
  dependencies: UpdateCheckDependencies = {},
): Promise<UpdateCheckResult> {
  const target = path.join(homeDirectory, ".dxc-self-hosted", "update-check.json");
  const unavailable: UpdateCheckResult = {
    command: "update.check",
    ok: true,
    data: {
      currentVersion: cliPackage.version,
      latestVersion: null,
      status: "unavailable",
      notify: false,
      cached: false,
    },
  };
  try {
    return await withLocalWrites([target], async () => {
      const now = (dependencies.now ?? Date.now)();
      let cache: z.infer<typeof cacheSchema> = {
        version: 1,
        currentVersion: cliPackage.version,
        checkedAt: 0,
        latestVersion: null,
        notifiedVersion: null,
        notifiedAt: 0,
      };
      let cached = false;
      try {
        const previous = cacheSchema.parse(
          JSON.parse(await readPrivateFile(target, 4_096)) as unknown,
        );
        if (
          previous.currentVersion === cliPackage.version &&
          previous.checkedAt <= now &&
          previous.notifiedAt <= now
        ) {
          cache = previous;
          cached = now - previous.checkedAt < INTERVAL;
        }
      } catch {
        // A disposable cache has no migration; recheck when missing or invalid.
      }
      if (!cached) {
        cache = { ...cache, checkedAt: now, latestVersion: null };
        // Reserve the interval first: unwritable storage must not cause repeated network checks.
        await writePrivateJson(target, cache);
        try {
          cache.latestVersion = await registryVersion(dependencies.fetch ?? globalThis.fetch);
        } catch {
          return unavailable;
        }
      }
      const available = cache.latestVersion !== null && newerThanCurrent(cache.latestVersion);
      const notify =
        available &&
        (cache.notifiedVersion !== cache.latestVersion || now - cache.notifiedAt >= INTERVAL);
      if (notify) {
        cache = { ...cache, notifiedVersion: cache.latestVersion, notifiedAt: now };
      }
      if (!cached || notify) await writePrivateJson(target, cache);
      return updateCheckResultSchema.parse({
        command: "update.check",
        ok: true,
        data: {
          currentVersion: cliPackage.version,
          latestVersion: cache.latestVersion,
          status: available
            ? "update-available"
            : cache.latestVersion === null
              ? "unavailable"
              : "up-to-date",
          notify,
          cached,
        },
      });
    });
  } catch {
    return unavailable;
  }
}
