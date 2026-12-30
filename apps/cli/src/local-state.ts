import { randomUUID } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename } from "node:fs/promises";
import path from "node:path";

export type LocalStateFailure = "busy" | "invalid" | "io" | "missing";

export interface LocalStateContention {
  readonly activeOperation?: string;
  readonly activeSince: string;
  readonly invocationId?: string;
}

export class LocalStateError extends Error {
  constructor(
    readonly failure: LocalStateFailure,
    readonly contention?: LocalStateContention,
    readonly permissionDenied = false,
    readonly ioCode?: string,
  ) {
    super(failure);
    this.name = "LocalStateError";
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

export function localIoErrorCode(error: unknown): string | undefined {
  const code = error instanceof LocalStateError ? error.ioCode : errorCode(error);
  return code !== undefined &&
    [
      "EACCES",
      "EPERM",
      "EROFS",
      "ENOSPC",
      "EIO",
      "ENOENT",
      "ENOTDIR",
      "EEXIST",
      "ELOOP",
      "CODEBUDDY_BROKER_DENY",
      "CODEBUDDY_BROKER_OUTCOME_UNKNOWN",
      "CODEBUDDY_BROKER_TIMEOUT",
      "CODEBUDDY_BROKER_QUEUE_TIMEOUT",
      "CODEBUDDY_BROKER_QUEUE_FULL",
      "CODEBUDDY_BROKER_QUEUE_EVICTED",
    ].includes(code)
    ? code
    : undefined;
}

export function localPermissionDenied(error: unknown): boolean {
  return (
    (error instanceof LocalStateError && error.permissionDenied) ||
    ["EACCES", "EPERM", "EROFS", "CODEBUDDY_BROKER_DENY"].includes(localIoErrorCode(error) ?? "")
  );
}

function localIoError(error: unknown): LocalStateError {
  return new LocalStateError(
    "io",
    undefined,
    localPermissionDenied(error),
    localIoErrorCode(error),
  );
}

function ownedByCurrentUser(userId: number | undefined, ownerId: number): boolean {
  return userId === undefined || userId === ownerId;
}

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o700, recursive: true });
    const metadata = await lstat(directory);
    const userId = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      !ownedByCurrentUser(userId, metadata.uid)
    ) {
      throw new LocalStateError("invalid");
    }
    await chmod(directory, 0o700);
  } catch (error) {
    if (error instanceof LocalStateError) {
      throw error;
    }
    if (errorCode(error) === "ELOOP") {
      throw new LocalStateError("invalid");
    }
    throw localIoError(error);
  }
}

export async function ensurePrivateRegularFile(target: string): Promise<void> {
  await ensurePrivateDirectory(path.dirname(target));
  let handle;
  try {
    handle = await open(
      target,
      fileConstants.O_CREAT | fileConstants.O_RDWR | fileConstants.O_NOFOLLOW,
      0o600,
    );
    const metadata = await handle.stat();
    const userId = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!metadata.isFile() || !ownedByCurrentUser(userId, metadata.uid)) {
      throw new LocalStateError("invalid");
    }
    await handle.chmod(0o600);
  } catch (error) {
    if (error instanceof LocalStateError) {
      throw error;
    }
    if (errorCode(error) === "ELOOP") {
      throw new LocalStateError("invalid");
    }
    throw localIoError(error);
  } finally {
    await handle?.close();
  }
}

export async function readPrivateFile(target: string, maximumBytes: number): Promise<string> {
  const contents = await readPrivateBuffer(target, maximumBytes);
  return contents.toString("utf8");
}

export async function readPrivateBuffer(target: string, maximumBytes: number): Promise<Buffer> {
  let handle;
  try {
    handle = await open(target, fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new LocalStateError("missing");
    }
    if (errorCode(error) === "ELOOP") {
      throw new LocalStateError("invalid");
    }
    throw localIoError(error);
  }

  try {
    const metadata = await handle.stat();
    const userId = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !metadata.isFile() ||
      !ownedByCurrentUser(userId, metadata.uid) ||
      metadata.size > maximumBytes
    ) {
      throw new LocalStateError("invalid");
    }
    if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
      // Some hosts ignore the creation mode; repair the already verified file, not its path.
      await handle.chmod(0o600);
      if (((await handle.stat()).mode & 0o077) !== 0) {
        throw new LocalStateError("io", undefined, true);
      }
    }
    return await handle.readFile();
  } catch (error) {
    if (error instanceof LocalStateError) {
      throw error;
    }
    throw localIoError(error);
  } finally {
    await handle.close();
  }
}

export async function writePrivateJson(target: string, value: unknown): Promise<void> {
  await writePrivateBuffer(target, Buffer.from(`${JSON.stringify(value, undefined, 2)}\n`, "utf8"));
}

export async function writePrivateBuffer(target: string, value: Uint8Array): Promise<void> {
  const directory = path.dirname(target);
  await ensurePrivateDirectory(directory);
  const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  let handle;
  let committed = false;
  let outcomeUnknown = false;

  try {
    handle = await open(
      temporary,
      fileConstants.O_CREAT |
        fileConstants.O_EXCL |
        fileConstants.O_WRONLY |
        fileConstants.O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(value);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, target);
    committed = true;
  } catch (error) {
    outcomeUnknown = localIoErrorCode(error) === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN";
    throw error instanceof LocalStateError ? error : localIoError(error);
  } finally {
    await handle?.close();
    if (!committed && !outcomeUnknown) {
      await rename(temporary, `${target}.aborted`).catch(() => undefined);
    }
  }
}

export interface LocalWriteOptions {
  readonly activeOperation?: string;
  readonly failFastOnBusy?: boolean;
}

interface ActiveWrite {
  readonly context: LocalStateContention;
  readonly completed: Promise<void>;
}

const activeWrites = new Map<string, ActiveWrite>();

/** Serializes writes within this process. Callers must not run competing CLI processes. */
export async function withLocalWrites<T>(
  targets: readonly string[],
  action: () => Promise<T>,
  options?: LocalWriteOptions,
): Promise<T> {
  if (
    options?.activeOperation !== undefined &&
    !/^[a-z][a-z0-9-]{0,63}$/u.test(options.activeOperation)
  ) {
    throw new LocalStateError("invalid");
  }
  const keys = [...new Set(targets.map((target) => path.resolve(target)))];
  let conflicting: ActiveWrite | undefined;
  while ((conflicting = keys.map((key) => activeWrites.get(key)).find(Boolean)) !== undefined) {
    if (options?.failFastOnBusy === true) {
      throw new LocalStateError("busy", conflicting.context);
    }
    await conflicting.completed;
  }
  let release!: () => void;
  const owner: ActiveWrite = {
    context: {
      ...(options?.activeOperation === undefined
        ? {}
        : { activeOperation: options.activeOperation }),
      activeSince: new Date().toISOString(),
      invocationId: randomUUID(),
    },
    completed: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  // Reserve every target before yielding, so overlapping sets cannot deadlock.
  for (const key of keys) activeWrites.set(key, owner);
  try {
    for (const directory of new Set(keys.map((key) => path.dirname(key)))) {
      await ensurePrivateDirectory(directory);
    }
    return await action();
  } finally {
    for (const key of keys) activeWrites.delete(key);
    release();
  }
}
