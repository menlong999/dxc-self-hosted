import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
const MAXIMUM_OBJECT_BYTES = 8 * 1024 * 1024;
const OBJECT_KEY_PATTERN = /^(?:[a-z0-9][a-z0-9._-]{0,95})(?:\/[a-z0-9][a-z0-9._-]{0,95}){0,7}$/u;

export interface StoredObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface ObjectStorage {
  createSignedGetUrl(key: string, expiresInSeconds: number): Promise<string>;
  deleteObject(key: string): Promise<void>;
  getObject(key: string, maximumBytes?: number): Promise<StoredObject | undefined>;
  headObject(
    key: string,
  ): Promise<{ readonly contentType: string; readonly size: number } | undefined>;
  putObject(input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly key: string;
  }): Promise<void>;
}

export type ObjectStorageFactoryConfig =
  | {
      readonly mode: "disabled";
    }
  | {
      readonly directory: string;
      readonly mode: "filesystem";
      readonly shared?: boolean;
    };
export class ObjectStorageError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ObjectStorageError";
  }
}

function checkedKey(key: string): string {
  if (!OBJECT_KEY_PATTERN.test(key)) {
    throw new ObjectStorageError("OBJECT_STORAGE_KEY_INVALID");
  }
  return key;
}

function checkedBytes(bytes: Uint8Array, maximumBytes = MAXIMUM_OBJECT_BYTES): Uint8Array {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
    throw new ObjectStorageError("OBJECT_STORAGE_SIZE_INVALID");
  }
  return bytes;
}

function checkedMaximumBytes(maximumBytes: number): number {
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes <= 0 ||
    maximumBytes > MAXIMUM_OBJECT_BYTES
  ) {
    throw new ObjectStorageError("OBJECT_STORAGE_SIZE_INVALID");
  }
  return maximumBytes;
}

export function createObjectStorage(config: ObjectStorageFactoryConfig): ObjectStorage | undefined {
  if (config.mode === "disabled") {
    return undefined;
  }
  if (config.mode === "filesystem") {
    return new FileSystemObjectStorage(config.directory, config.shared);
  }
  throw new ObjectStorageError("DXC_OBJECT_STORAGE_REQUIRED");
}
function metadataKey(key: string): string {
  return `.metadata/${key}.content-type`;
}

export class InMemoryObjectStorage implements ObjectStorage {
  readonly #objects = new Map<string, StoredObject>();

  createSignedGetUrl(key: string, expiresInSeconds: number): Promise<string> {
    checkedKey(key);
    if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
      throw new ObjectStorageError("OBJECT_STORAGE_EXPIRY_INVALID");
    }
    return Promise.resolve(`https://object-storage.invalid/${encodeURIComponent(key)}`);
  }

  deleteObject(key: string): Promise<void> {
    this.#objects.delete(checkedKey(key));
    return Promise.resolve();
  }

  getObject(key: string, maximumBytes = MAXIMUM_OBJECT_BYTES): Promise<StoredObject | undefined> {
    const value = this.#objects.get(checkedKey(key));
    if (value === undefined) {
      return Promise.resolve(undefined);
    }
    checkedMaximumBytes(maximumBytes);
    if (value.bytes.byteLength > maximumBytes) {
      throw new ObjectStorageError("OBJECT_STORAGE_SIZE_INVALID");
    }
    return Promise.resolve({
      bytes: Uint8Array.from(value.bytes),
      contentType: value.contentType,
    });
  }

  headObject(
    key: string,
  ): Promise<{ readonly contentType: string; readonly size: number } | undefined> {
    const value = this.#objects.get(checkedKey(key));
    return Promise.resolve(
      value === undefined
        ? undefined
        : {
            contentType: value.contentType,
            size: value.bytes.byteLength,
          },
    );
  }

  putObject(input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly key: string;
  }): Promise<void> {
    this.#objects.set(checkedKey(input.key), {
      bytes: Uint8Array.from(checkedBytes(input.bytes)),
      contentType: input.contentType,
    });
    return Promise.resolve();
  }
}

export class FileSystemObjectStorage implements ObjectStorage {
  readonly #root: string;

  readonly #shared: boolean;
  constructor(root: string, shared = false) {
    this.#shared = shared;
    if (!path.isAbsolute(root)) {
      throw new ObjectStorageError("OBJECT_STORAGE_DIRECTORY_INVALID");
    }
    this.#root = path.resolve(root);
    if (this.#root === path.parse(this.#root).root) {
      throw new ObjectStorageError("OBJECT_STORAGE_DIRECTORY_INVALID");
    }
  }

  createSignedGetUrl(): Promise<string> {
    throw new ObjectStorageError("OBJECT_STORAGE_SIGNED_URL_UNAVAILABLE");
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.#path(checkedKey(key));
    const metadata = this.#path(metadataKey(key));
    await Promise.all([
      unlink(target).catch((error: unknown) => {
        if (!isMissing(error)) {
          throw error;
        }
      }),
      unlink(metadata).catch((error: unknown) => {
        if (!isMissing(error)) {
          throw error;
        }
      }),
    ]);
  }

  async getObject(
    key: string,
    maximumBytes = MAXIMUM_OBJECT_BYTES,
  ): Promise<StoredObject | undefined> {
    const checked = checkedKey(key);
    const target = this.#path(checked);
    const limit = checkedMaximumBytes(maximumBytes);
    let handle;
    try {
      handle = await open(target, "r");
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size <= 0 || metadata.size > limit) {
        throw new ObjectStorageError("OBJECT_STORAGE_SIZE_INVALID");
      }
      const bytes = await handle.readFile();
      const contentTypeObject = await this.#readContentType(checked);
      return {
        bytes,
        contentType: contentTypeObject,
      };
    } finally {
      await handle.close();
    }
  }

  async headObject(
    key: string,
  ): Promise<{ readonly contentType: string; readonly size: number } | undefined> {
    const checked = checkedKey(key);
    try {
      const metadata = await stat(this.#path(checked));
      if (!metadata.isFile() || metadata.size <= 0 || metadata.size > MAXIMUM_OBJECT_BYTES) {
        throw new ObjectStorageError("OBJECT_STORAGE_SIZE_INVALID");
      }
      return {
        contentType: await this.#readContentType(checked),
        size: metadata.size,
      };
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async putObject(input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly key: string;
  }): Promise<void> {
    const checked = checkedKey(input.key);
    checkedBytes(input.bytes);
    await this.#atomicWrite(this.#path(checked), input.bytes);
    await this.#atomicWrite(
      this.#path(metadataKey(checked)),
      Buffer.from(input.contentType, "utf8"),
    );
  }

  async #atomicWrite(target: string, bytes: Uint8Array): Promise<void> {
    await mkdir(path.dirname(target), { mode: this.#shared ? 0o750 : 0o700, recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
      await chmod(target, this.#shared ? 0o640 : 0o600);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  #path(key: string): string {
    const target = path.resolve(this.#root, key);
    if (!target.startsWith(`${this.#root}${path.sep}`)) {
      throw new ObjectStorageError("OBJECT_STORAGE_KEY_INVALID");
    }
    return target;
  }

  async #readContentType(key: string): Promise<string> {
    const handle = await open(this.#path(metadataKey(key)), "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size <= 0 || metadata.size > 256) {
        throw new ObjectStorageError("OBJECT_STORAGE_METADATA_INVALID");
      }
      return (await handle.readFile("utf8")).trim();
    } finally {
      await handle.close();
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
