import type { IdentityStore } from "../identity/model.js";
import { assertDeviceBindingSessionTransition } from "@dxc/workflow-state";
import { type Collection, type Db, type Document, MongoClient } from "mongodb";
import { z } from "zod";

import {
  IdentityStoreConflictError,
  type BindAuthenticatedDeviceIdentityInput,
  type CreateDeviceBindingSessionRecord,
  type EnrollDeviceRefreshCredentialInput,
  type DeviceRotationResult,
  type RotateDeviceSessionInput,
  type StoredDeviceBindingSession,
  type StoredDeviceCredentialContext,
  type StoredDeviceSessionIdentity,
  type TenantContext,
} from "../identity/model.js";
const deviceBindingAllocationSchema = z
  .object({
    loginVersion: z.uuid().optional(),
    authorizerAppId: z.string().min(1).optional(),
    bindingSessionId: z.uuid().optional(),
    claimedAt: z.date(),
    deviceId: z.uuid(),
    deviceRefreshExpiresAt: z.date().optional(),
    deviceSessionExpiresAt: z.date(),
    deviceSessionId: z.uuid(),
    tenantId: z.uuid(),
    userId: z.uuid(),
  })
  .strict();

const deviceBindingSessionDocumentSchema = z
  .object({
    _id: z.uuid(),
    authorizationSessionId: z.uuid().optional(),
    bindingTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    candidateDeviceSessionTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    candidateDeviceRefreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    challengeHash: z.string().regex(/^[a-f0-9]{64}$/u),
    cleanupAt: z.date().optional(),
    deviceBindingAllocation: deviceBindingAllocationSchema.optional(),
    deviceId: z.uuid().optional(),
    deviceSessionId: z.uuid().optional(),
    deviceName: z.string().min(1).max(80),
    expiresAt: z.date(),
    installationId: z.uuid(),
    publicKeyFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    publicKeyPem: z.string().min(80).max(2_048),
    status: z.enum(["CREATED", "PROVED", "AUTHORIZATION_PENDING", "BOUND", "EXPIRED", "FAILED"]),
    tenantId: z.uuid().optional(),
    userId: z.uuid().optional(),
  })
  .strict();

const deviceIdentityDocumentSchema = z
  .object({
    _id: z.uuid(),
    createdAt: z.date(),
    deviceName: z.string().min(1).max(80),
    installationId: z.uuid(),
    lastSeenAt: z.date(),
    publicKeyFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    publicKeyPem: z.string().min(80).max(2_048),
    status: z.enum(["ACTIVE", "REVOKED"]),
    tenantId: z.uuid(),
    userId: z.uuid(),
  })
  .strict();

const deviceSessionDocumentSchema = z
  .object({
    loginVersion: z.uuid().optional(),
    _id: z.uuid(),
    cleanupAt: z.date().optional(),
    createdAt: z.date(),
    deviceId: z.uuid(),
    deviceName: z.string().min(1).max(80),
    expiresAt: z.date(),
    lastRotationId: z.uuid().optional(),
    previousRefreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    refreshExpiresAt: z.date().optional(),
    refreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    revokedAt: z.date().optional(),
    tenantId: z.uuid(),
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    userId: z.uuid(),
  })
  .strict();

interface StringIdDocument extends Document {
  readonly _id: string;
}

interface MongoWechatCollections {
  readonly deviceBindingSessions: Collection<StringIdDocument>;
  readonly deviceIdentities: Collection<StringIdDocument>;
  readonly deviceSessions: Collection<StringIdDocument>;
  readonly tenants: Collection<StringIdDocument>;
  readonly users: Collection<StringIdDocument>;
}

function toStoredDeviceBindingSession(
  value: z.infer<typeof deviceBindingSessionDocumentSchema>,
): StoredDeviceBindingSession {
  return {
    ...(value.authorizationSessionId === undefined
      ? {}
      : { authorizationSessionId: value.authorizationSessionId }),
    ...(value.bindingTokenHash === undefined ? {} : { bindingTokenHash: value.bindingTokenHash }),
    ...(value.candidateDeviceRefreshTokenHash === undefined
      ? {}
      : { candidateDeviceRefreshTokenHash: value.candidateDeviceRefreshTokenHash }),
    ...(value.candidateDeviceSessionTokenHash === undefined
      ? {}
      : { candidateDeviceSessionTokenHash: value.candidateDeviceSessionTokenHash }),
    challengeHash: value.challengeHash,
    ...(value.deviceId === undefined ? {} : { deviceId: value.deviceId }),
    deviceName: value.deviceName,
    expiresAt: value.expiresAt,
    id: value._id,
    installationId: value.installationId,
    publicKeyFingerprint: value.publicKeyFingerprint,
    publicKeyPem: value.publicKeyPem,
    status: value.status,
    ...(value.tenantId === undefined ? {} : { tenantId: value.tenantId }),
    ...(value.userId === undefined ? {} : { userId: value.userId }),
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11_000;
}

function isMongoErrorCode(error: unknown, code: number): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

const indexMetadataSchema = z
  .object({
    collation: z.unknown().optional(),
    expireAfterSeconds: z.number().optional(),
    hidden: z.boolean().optional(),
    key: z.record(z.string(), z.unknown()),
    name: z.string(),
    partialFilterExpression: z.unknown().optional(),
    sparse: z.boolean().optional(),
    unique: z.boolean().optional(),
  })
  .passthrough();

type IndexMetadata = z.infer<typeof indexMetadataSchema>;

function isExactAscendingIndex(index: IndexMetadata, field: string): boolean {
  const { key } = index;
  return Object.keys(key).length === 1 && field in key && key[field] === 1;
}

function hasCustomIndexOptions(index: IndexMetadata): boolean {
  return (
    index.partialFilterExpression !== undefined ||
    index.sparse === true ||
    index.collation !== undefined ||
    index.hidden === true
  );
}

export class MongoWechatBindingStore implements IdentityStore {
  readonly #client: MongoClient;
  readonly #collections: MongoWechatCollections;

  private constructor(client: MongoClient, database: Db) {
    this.#client = client;
    this.#collections = {
      deviceBindingSessions: database.collection<StringIdDocument>("device_binding_sessions"),
      deviceIdentities: database.collection<StringIdDocument>("device_identities"),
      deviceSessions: database.collection<StringIdDocument>("device_sessions"),
      tenants: database.collection<StringIdDocument>("tenants"),
      users: database.collection<StringIdDocument>("users"),
    };
  }

  static async connect(uri: string, databaseName: string): Promise<MongoWechatBindingStore> {
    const client = new MongoClient(uri, {
      appName: "dxc-server",
      serverSelectionTimeoutMS: 5_000,
    });
    try {
      await client.connect();
      const database = client.db(databaseName);
      await database.command({ ping: 1 });
      const store = new MongoWechatBindingStore(client, database);
      await store.ensureIndexes();
      return store;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async bindAuthenticatedDeviceIdentity(
    input: BindAuthenticatedDeviceIdentityInput,
  ): Promise<TenantContext> {
    const bindingDocument = await this.#collections.deviceBindingSessions.findOne({
      _id: input.bindingSessionId,
    });
    if (bindingDocument === null) {
      throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_NOT_FOUND");
    }
    const binding = deviceBindingSessionDocumentSchema.parse(bindingDocument);
    if (binding.status === "BOUND") {
      if (
        binding.candidateDeviceSessionTokenHash === undefined ||
        binding.deviceId === undefined ||
        binding.tenantId !== input.tenantId ||
        binding.userId !== input.userId
      ) {
        throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
      }
      const sessionDocument = await this.#collections.deviceSessions.findOne({
        deviceId: binding.deviceId,
        revokedAt: { $exists: false },
        tokenHash: binding.candidateDeviceSessionTokenHash,
      });
      if (sessionDocument === null) {
        throw new IdentityStoreConflictError("DEVICE_SESSION_CONFLICT");
      }
      return {
        deviceId: binding.deviceId,
        deviceSessionId: deviceSessionDocumentSchema.parse(sessionDocument)._id,
        tenantId: input.tenantId,
        userId: input.userId,
      };
    }
    if (
      binding.status !== "AUTHORIZATION_PENDING" ||
      binding.expiresAt.getTime() <= input.now.getTime() ||
      binding.candidateDeviceSessionTokenHash === undefined
    ) {
      throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
    }
    if (binding.deviceBindingAllocation !== undefined) {
      if (
        binding.deviceBindingAllocation.tenantId !== input.tenantId ||
        binding.deviceBindingAllocation.userId !== input.userId
      ) {
        throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
      }
      return this.#resumeDeviceBinding(binding, binding.deviceBindingAllocation);
    }

    const [tenant, user, fingerprintDevice, installationDevice] = await Promise.all([
      this.#collections.tenants.findOne({ _id: input.tenantId, status: "ACTIVE" }),
      this.#collections.users.findOne({
        _id: input.userId,
        role: "OWNER",
        status: "ACTIVE",
        tenantId: input.tenantId,
      }),
      this.#collections.deviceIdentities.findOne({
        publicKeyFingerprint: binding.publicKeyFingerprint,
      }),
      this.#collections.deviceIdentities.findOne({
        installationId: binding.installationId,
        tenantId: input.tenantId,
      }),
    ]);
    if (tenant === null || user === null) {
      throw new IdentityStoreConflictError("DEVICE_OWNER_NOT_FOUND");
    }
    if (
      fingerprintDevice !== null &&
      installationDevice !== null &&
      fingerprintDevice["_id"] !== installationDevice["_id"]
    ) {
      throw new IdentityStoreConflictError("DEVICE_IDENTITY_TENANT_CONFLICT");
    }
    const existingDocument = fingerprintDevice ?? installationDevice;
    const existing =
      existingDocument === null || existingDocument === undefined
        ? undefined
        : deviceIdentityDocumentSchema.parse(existingDocument);
    if (
      existing !== undefined &&
      (existing.status !== "ACTIVE" ||
        existing.tenantId !== input.tenantId ||
        existing.userId !== input.userId ||
        existing.publicKeyFingerprint !== binding.publicKeyFingerprint ||
        existing.installationId !== binding.installationId)
    ) {
      throw new IdentityStoreConflictError("DEVICE_IDENTITY_TENANT_CONFLICT");
    }
    const allocation = deviceBindingAllocationSchema.parse({
      ...(input.loginVersion ? { loginVersion: input.loginVersion } : {}),
      claimedAt: input.now,
      deviceId: existing?._id ?? input.deviceId,
      ...(input.deviceRefreshExpiresAt === undefined
        ? {}
        : { deviceRefreshExpiresAt: input.deviceRefreshExpiresAt }),
      deviceSessionExpiresAt: input.deviceSessionExpiresAt,
      deviceSessionId: input.deviceSessionId,
      tenantId: input.tenantId,
      userId: input.userId,
    });
    const claim = await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: binding._id,
        deviceBindingAllocation: { $exists: false },
        expiresAt: { $gt: input.now },
        status: "AUTHORIZATION_PENDING",
      },
      {
        $set: {
          cleanupAt: new Date(input.now.getTime() + 24 * 60 * 60 * 1000),
          deviceBindingAllocation: allocation,
        },
      },
    );
    if (claim.modifiedCount !== 1) {
      const settledDocument = await this.#collections.deviceBindingSessions.findOne({
        _id: binding._id,
      });
      if (settledDocument !== null) {
        const settled = deviceBindingSessionDocumentSchema.parse(settledDocument);
        if (
          settled.status === "BOUND" &&
          settled.deviceId !== undefined &&
          settled.deviceSessionId !== undefined &&
          settled.tenantId === input.tenantId &&
          settled.userId === input.userId
        ) {
          return {
            deviceId: settled.deviceId,
            deviceSessionId: settled.deviceSessionId,
            tenantId: input.tenantId,
            userId: input.userId,
          };
        }
        if (
          settled.status === "AUTHORIZATION_PENDING" &&
          settled.deviceBindingAllocation?.tenantId === input.tenantId &&
          settled.deviceBindingAllocation.userId === input.userId
        ) {
          return this.#resumeDeviceBinding(settled, settled.deviceBindingAllocation);
        }
      }
      throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
    }
    return this.#resumeDeviceBinding(
      deviceBindingSessionDocumentSchema.parse({
        ...binding,
        deviceBindingAllocation: allocation,
      }),
      allocation,
    );
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async createDeviceBindingSession(input: CreateDeviceBindingSessionRecord): Promise<void> {
    await this.#collections.deviceBindingSessions.insertOne({
      _id: input.id,
      challengeHash: input.challengeHash,
      cleanupAt: input.expiresAt,
      deviceName: input.deviceName,
      expiresAt: input.expiresAt,
      installationId: input.installationId,
      publicKeyFingerprint: input.publicKeyFingerprint,
      publicKeyPem: input.publicKeyPem,
      status: "CREATED",
    });
  }

  async enrollDeviceRefreshCredential(input: EnrollDeviceRefreshCredentialInput): Promise<boolean> {
    const result = await this.#collections.deviceSessions.updateOne(
      {
        _id: input.deviceSessionId,
        $or: [
          { refreshTokenHash: { $exists: false } },
          { refreshTokenHash: input.refreshTokenHash },
        ],
        revokedAt: { $exists: false },
      },
      {
        $set: {
          cleanupAt: input.refreshExpiresAt,
          refreshExpiresAt: input.refreshExpiresAt,
          refreshTokenHash: input.refreshTokenHash,
        },
      },
    );
    return result.matchedCount === 1;
  }

  async ensureIndexes(): Promise<void> {
    await this.#migrateDeviceIdentityIndexes();
    await this.#migrateDeviceSessionIndexes();
    await this.#collections.deviceSessions.updateMany(
      {
        cleanupAt: { $exists: false },
        expiresAt: { $type: "date" },
      },
      [
        {
          $set: {
            cleanupAt: { $ifNull: ["$refreshExpiresAt", "$expiresAt"] },
          },
        },
      ],
    );
    await Promise.all([
      this.#collections.deviceBindingSessions.createIndex(
        { bindingTokenHash: 1 },
        {
          partialFilterExpression: { bindingTokenHash: { $type: "string" } },
          unique: true,
        },
      ),
      this.#collections.deviceBindingSessions.createIndex(
        { cleanupAt: 1 },
        { expireAfterSeconds: 0 },
      ),
      this.#collections.deviceIdentities.createIndex({ publicKeyFingerprint: 1 }, { unique: true }),
      this.#collections.deviceIdentities.createIndex({ tenantId: 1, status: 1 }),
      this.#collections.deviceIdentities.createIndex(
        { tenantId: 1, installationId: 1 },
        { unique: true },
      ),
      this.#collections.deviceSessions.createIndex({ tokenHash: 1 }, { unique: true }),
      this.#collections.deviceSessions.createIndex(
        { refreshTokenHash: 1 },
        {
          partialFilterExpression: { refreshTokenHash: { $type: "string" } },
          unique: true,
        },
      ),
      this.#collections.deviceSessions.createIndex({ cleanupAt: 1 }, { expireAfterSeconds: 0 }),
      this.#collections.users.createIndex({ tenantId: 1, role: 1 }, { unique: true }),
    ]);
  }

  async #migrateDeviceIdentityIndexes(): Promise<void> {
    let rawIndexes: readonly unknown[];
    try {
      rawIndexes = await this.#collections.deviceIdentities.listIndexes().toArray();
    } catch (error) {
      if (isMongoErrorCode(error, 26)) {
        return;
      }
      throw error;
    }
    const indexes = z.array(indexMetadataSchema).parse(rawIndexes);
    for (const index of indexes) {
      const partial = index.partialFilterExpression;
      const exactActivePartial =
        typeof partial === "object" &&
        partial !== null &&
        !Array.isArray(partial) &&
        Object.keys(partial).length === 1 &&
        "status" in partial &&
        partial.status === "ACTIVE";
      const legacyUniqueTenantIndex =
        index.name === "tenantId_1" &&
        isExactAscendingIndex(index, "tenantId") &&
        index.unique === true &&
        index.expireAfterSeconds === undefined &&
        exactActivePartial &&
        index.sparse !== true &&
        index.collation === undefined &&
        index.hidden !== true;
      if (!legacyUniqueTenantIndex) {
        continue;
      }
      try {
        await this.#collections.deviceIdentities.dropIndex(index.name);
      } catch (error) {
        if (!isMongoErrorCode(error, 27)) {
          throw error;
        }
      }
    }
  }

  async #migrateDeviceSessionIndexes(): Promise<void> {
    let rawIndexes: readonly unknown[];
    try {
      rawIndexes = await this.#collections.deviceSessions.listIndexes().toArray();
    } catch (error) {
      if (isMongoErrorCode(error, 26)) {
        return;
      }
      throw error;
    }
    const indexes = z.array(indexMetadataSchema).parse(rawIndexes);
    for (const index of indexes) {
      const legacyExpiresAtTtlIndex =
        index.name === "expiresAt_1" &&
        isExactAscendingIndex(index, "expiresAt") &&
        index.unique !== true &&
        index.expireAfterSeconds === 0 &&
        !hasCustomIndexOptions(index);
      if (!legacyExpiresAtTtlIndex) {
        continue;
      }
      try {
        await this.#collections.deviceSessions.dropIndex(index.name);
      } catch (error) {
        if (!isMongoErrorCode(error, 27)) {
          throw error;
        }
      }
    }
  }

  async findDeviceBindingSessionByBindingTokenHash(
    bindingTokenHash: string,
  ): Promise<StoredDeviceBindingSession | undefined> {
    const document = await this.#collections.deviceBindingSessions.findOne({
      bindingTokenHash,
    });
    return document === null
      ? undefined
      : toStoredDeviceBindingSession(deviceBindingSessionDocumentSchema.parse(document));
  }

  async findDeviceBindingSessionById(id: string): Promise<StoredDeviceBindingSession | undefined> {
    const document = await this.#collections.deviceBindingSessions.findOne({ _id: id });
    return document === null
      ? undefined
      : toStoredDeviceBindingSession(deviceBindingSessionDocumentSchema.parse(document));
  }

  async findDeviceSessionByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceSessionIdentity | undefined> {
    const document = await this.#collections.deviceSessions.findOne({
      revokedAt: { $exists: false },
      tokenHash: deviceSessionTokenHash,
    });
    if (document === null) {
      return undefined;
    }
    const parsed = deviceSessionDocumentSchema.parse(document);
    return {
      ...(parsed.loginVersion ? { loginVersion: parsed.loginVersion } : {}),
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      deviceSessionId: parsed._id,
      expiresAt: parsed.expiresAt,
      tenantId: parsed.tenantId,
      userId: parsed.userId,
    };
  }

  async findDeviceCredentialContextByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined> {
    return this.#findDeviceCredentialContext({ tokenHash: deviceSessionTokenHash });
  }

  async findDeviceSessionByRefreshTokenHash(
    refreshTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined> {
    return this.#findDeviceCredentialContext({
      $or: [
        { refreshTokenHash },
        {
          lastRotationId: { $type: "string" },
          previousRefreshTokenHash: refreshTokenHash,
        },
      ],
    });
  }

  async findDeviceSessionById(
    deviceSessionId: string,
  ): Promise<StoredDeviceSessionIdentity | undefined> {
    const document = await this.#collections.deviceSessions.findOne({
      _id: deviceSessionId,
      revokedAt: { $exists: false },
    });
    if (document === null) {
      return undefined;
    }
    const parsed = deviceSessionDocumentSchema.parse(document);
    return {
      ...(parsed.loginVersion ? { loginVersion: parsed.loginVersion } : {}),
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      deviceSessionId: parsed._id,
      expiresAt: parsed.expiresAt,
      tenantId: parsed.tenantId,
      userId: parsed.userId,
    };
  }

  async markDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
    authorizationExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    assertDeviceBindingSessionTransition("PROVED", "AUTHORIZATION_PENDING");
    const result = await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: id,
        expiresAt: { $gt: now },
        status: "PROVED",
      },
      {
        $set: {
          authorizationSessionId,
          status: "AUTHORIZATION_PENDING",
        },
        $max: {
          cleanupAt: authorizationExpiresAt,
          expiresAt: authorizationExpiresAt,
        },
      },
    );
    return result.modifiedCount === 1;
  }

  async extendDeviceBindingAuthorizationRecovery(
    id: string,
    authorizationSessionId: string,
    recoveryExpiresAt: Date,
  ): Promise<boolean> {
    const result = await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: id,
        authorizationSessionId,
        status: { $in: ["AUTHORIZATION_PENDING", "BOUND"] },
      },
      {
        $max: {
          cleanupAt: recoveryExpiresAt,
          expiresAt: recoveryExpiresAt,
        },
      },
    );
    return result.matchedCount === 1;
  }

  async proveDeviceBindingSession(
    id: string,
    bindingTokenHash: string,
    candidateDeviceSessionTokenHash: string,
    candidateDeviceRefreshTokenHash?: string,
  ): Promise<boolean> {
    const document = await this.#collections.deviceBindingSessions.findOne({ _id: id });
    if (document === null) {
      return false;
    }
    const current = deviceBindingSessionDocumentSchema.parse(document);
    if (current.status !== "CREATED") {
      return false;
    }
    assertDeviceBindingSessionTransition(current.status, "PROVED");
    const result = await this.#collections.deviceBindingSessions.updateOne(
      { _id: id, status: current.status },
      {
        $set: {
          bindingTokenHash,
          ...(candidateDeviceRefreshTokenHash === undefined
            ? {}
            : { candidateDeviceRefreshTokenHash }),
          candidateDeviceSessionTokenHash,
          status: "PROVED",
        },
      },
    );
    return result.modifiedCount === 1;
  }

  async releaseDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
  ): Promise<boolean> {
    const result = await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: id,
        authorizationSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        $set: { status: "PROVED" },
        $unset: { authorizationSessionId: "" },
      },
    );
    return result.modifiedCount === 1;
  }

  async revokeDeviceSession(deviceSessionTokenHash: string, revokedAt: Date): Promise<boolean> {
    const result = await this.#collections.deviceSessions.updateOne(
      {
        revokedAt: { $exists: false },
        tokenHash: deviceSessionTokenHash,
      },
      {
        $set: { revokedAt },
      },
    );
    return result.modifiedCount === 1;
  }

  async revokeDeviceSessionById(deviceSessionId: string, revokedAt: Date): Promise<boolean> {
    const result = await this.#collections.deviceSessions.updateOne(
      {
        _id: deviceSessionId,
        revokedAt: { $exists: false },
      },
      {
        $set: { revokedAt },
      },
    );
    return result.modifiedCount === 1;
  }

  async rotateDeviceSession(input: RotateDeviceSessionInput): Promise<DeviceRotationResult> {
    const result = await this.#collections.deviceSessions.updateOne(
      {
        _id: input.deviceSessionId,
        refreshTokenHash: input.currentRefreshTokenHash,
        revokedAt: { $exists: false },
      },
      {
        $set: {
          cleanupAt: input.refreshExpiresAt,
          expiresAt: input.deviceSessionExpiresAt,
          lastRotationId: input.rotationId,
          previousRefreshTokenHash: input.currentRefreshTokenHash,
          refreshExpiresAt: input.refreshExpiresAt,
          refreshTokenHash: input.nextRefreshTokenHash,
          tokenHash: input.nextDeviceSessionTokenHash,
        },
      },
    );
    if (result.modifiedCount === 1) {
      return true;
    }
    const current = await this.#collections.deviceSessions.findOne(
      { _id: input.deviceSessionId, revokedAt: { $exists: false } },
      {
        projection: {
          lastRotationId: 1,
          previousRefreshTokenHash: 1,
          refreshTokenHash: 1,
          tokenHash: 1,
        },
      },
    );
    if (current === null) return "Device session missing or revoked";
    if (current["previousRefreshTokenHash"] !== input.currentRefreshTokenHash)
      return "Refresh credential no longer current";
    if (
      current["lastRotationId"] === input.rotationId &&
      current["refreshTokenHash"] === input.nextRefreshTokenHash &&
      current["tokenHash"] === input.nextDeviceSessionTokenHash
    )
      return true;
    return "Previous refresh credential reused with different rotation";
  }

  async #findDeviceCredentialContext(
    sessionFilter: Readonly<Record<string, unknown>>,
  ): Promise<StoredDeviceCredentialContext | undefined> {
    const document = await this.#collections.deviceSessions.findOne({
      ...sessionFilter,
      revokedAt: { $exists: false },
    });
    if (document === null) {
      return undefined;
    }
    const session = deviceSessionDocumentSchema.parse(document);
    const deviceDocument = await this.#collections.deviceIdentities.findOne({
      _id: session.deviceId,
      status: "ACTIVE",
      tenantId: session.tenantId,
      userId: session.userId,
    });
    if (deviceDocument === null) {
      throw new Error("DEVICE_SESSION_IDENTITY_CORRUPTED");
    }
    const device = deviceIdentityDocumentSchema.parse(deviceDocument);
    return {
      ...(session.loginVersion ? { loginVersion: session.loginVersion } : {}),
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      deviceSessionId: session._id,
      expiresAt: session.expiresAt,
      installationId: device.installationId,
      publicKeyFingerprint: device.publicKeyFingerprint,
      publicKeyPem: device.publicKeyPem,
      ...(session.refreshExpiresAt === undefined
        ? {}
        : { refreshExpiresAt: session.refreshExpiresAt }),
      tenantId: session.tenantId,
      userId: session.userId,
    };
  }

  async #resumeDeviceBinding(
    binding: z.infer<typeof deviceBindingSessionDocumentSchema>,
    allocation: z.infer<typeof deviceBindingAllocationSchema>,
  ): Promise<TenantContext> {
    if (binding.candidateDeviceSessionTokenHash === undefined) {
      throw new Error("DEVICE_BINDING_SESSION_CANDIDATE_TOKEN_MISSING");
    }
    const existingTokenSession = await this.#collections.deviceSessions.findOne({
      tokenHash: binding.candidateDeviceSessionTokenHash,
    });
    if (
      existingTokenSession !== null &&
      (existingTokenSession["_id"] !== allocation.deviceSessionId ||
        existingTokenSession["deviceId"] !== allocation.deviceId ||
        existingTokenSession["tenantId"] !== allocation.tenantId ||
        existingTokenSession["userId"] !== allocation.userId)
    ) {
      await this.#cleanupOwnedIdentityAllocation(allocation);
      await this.#failDeviceBindingAllocation(binding._id, allocation.deviceSessionId);
      throw new IdentityStoreConflictError("DEVICE_SESSION_CONFLICT");
    }

    try {
      await this.#collections.deviceIdentities.updateOne(
        {
          _id: allocation.deviceId,
          publicKeyFingerprint: binding.publicKeyFingerprint,
          tenantId: allocation.tenantId,
        },
        {
          $set: {
            deviceName: binding.deviceName,
            installationId: binding.installationId,
            lastSeenAt: allocation.claimedAt,
            publicKeyPem: binding.publicKeyPem,
            status: "ACTIVE",
            userId: allocation.userId,
          },
          $setOnInsert: {
            _id: allocation.deviceId,
            createdAt: allocation.claimedAt,
            publicKeyFingerprint: binding.publicKeyFingerprint,
            tenantId: allocation.tenantId,
          },
        },
        { upsert: true },
      );
      await this.#collections.tenants.updateOne(
        { _id: allocation.tenantId },
        {
          $setOnInsert: {
            _id: allocation.tenantId,
            createdAt: allocation.claimedAt,
            name: "我的内容空间",
            status: "ACTIVE",
          },
        },
        { upsert: true },
      );
      await this.#collections.users.updateOne(
        { _id: allocation.userId, tenantId: allocation.tenantId },
        {
          $setOnInsert: {
            _id: allocation.userId,
            createdAt: allocation.claimedAt,
            role: "OWNER",
            status: "ACTIVE",
            tenantId: allocation.tenantId,
          },
        },
        { upsert: true },
      );
      await this.#collections.deviceSessions.updateOne(
        {
          _id: allocation.deviceSessionId,
          deviceId: allocation.deviceId,
          tenantId: allocation.tenantId,
          tokenHash: binding.candidateDeviceSessionTokenHash,
          userId: allocation.userId,
        },
        {
          $setOnInsert: {
            _id: allocation.deviceSessionId,
            cleanupAt:
              binding.candidateDeviceRefreshTokenHash === undefined ||
              allocation.deviceRefreshExpiresAt === undefined
                ? allocation.deviceSessionExpiresAt
                : allocation.deviceRefreshExpiresAt,
            createdAt: allocation.claimedAt,
            ...(allocation.loginVersion ? { loginVersion: allocation.loginVersion } : {}),
            deviceId: allocation.deviceId,
            deviceName: binding.deviceName,
            expiresAt: allocation.deviceSessionExpiresAt,
            ...(binding.candidateDeviceRefreshTokenHash === undefined ||
            allocation.deviceRefreshExpiresAt === undefined
              ? {}
              : {
                  refreshExpiresAt: allocation.deviceRefreshExpiresAt,
                  refreshTokenHash: binding.candidateDeviceRefreshTokenHash,
                }),
            tenantId: allocation.tenantId,
            tokenHash: binding.candidateDeviceSessionTokenHash,
            userId: allocation.userId,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      const [tenantDevice, owner, deviceSession] = await Promise.all([
        this.#collections.deviceIdentities.findOne({
          _id: allocation.deviceId,
        }),
        this.#collections.users.findOne({
          role: "OWNER",
          status: "ACTIVE",
          tenantId: allocation.tenantId,
        }),
        this.#collections.deviceSessions.findOne({
          $or: [
            { _id: allocation.deviceSessionId },
            { tokenHash: binding.candidateDeviceSessionTokenHash },
          ],
        }),
      ]);
      const deviceMatches =
        tenantDevice?.["_id"] === allocation.deviceId &&
        tenantDevice["publicKeyFingerprint"] === binding.publicKeyFingerprint &&
        tenantDevice["tenantId"] === allocation.tenantId &&
        tenantDevice["userId"] === allocation.userId;
      const ownerMatches = owner === null || owner["_id"] === allocation.userId;
      const sessionMatches =
        deviceSession === null ||
        (deviceSession["_id"] === allocation.deviceSessionId &&
          deviceSession["deviceId"] === allocation.deviceId &&
          deviceSession["tenantId"] === allocation.tenantId &&
          deviceSession["tokenHash"] === binding.candidateDeviceSessionTokenHash &&
          deviceSession["userId"] === allocation.userId);
      if (deviceMatches && ownerMatches && sessionMatches) {
        return this.#resumeDeviceBinding(binding, allocation);
      }
      if (deviceSession !== null && !sessionMatches) {
        await this.#cleanupOwnedIdentityAllocation(allocation);
        await this.#failDeviceBindingAllocation(binding._id, allocation.deviceSessionId);
        throw new IdentityStoreConflictError("DEVICE_SESSION_CONFLICT");
      }
      throw new IdentityStoreConflictError(
        tenantDevice === null || deviceMatches
          ? "DEVICE_IDENTITY_TENANT_CONFLICT"
          : "DEVICE_OWNER_APPROVAL_REQUIRED",
      );
    }

    assertDeviceBindingSessionTransition("AUTHORIZATION_PENDING", "BOUND");
    const settled = await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: binding._id,
        "deviceBindingAllocation.deviceSessionId": allocation.deviceSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        $set: {
          deviceId: allocation.deviceId,
          deviceSessionId: allocation.deviceSessionId,
          status: "BOUND",
          tenantId: allocation.tenantId,
          userId: allocation.userId,
        },
        $unset: { deviceBindingAllocation: "" },
      },
    );
    if (settled.modifiedCount !== 1) {
      const winner = await this.#collections.deviceBindingSessions.findOne({
        _id: binding._id,
        deviceId: allocation.deviceId,
        deviceSessionId: allocation.deviceSessionId,
        status: "BOUND",
        tenantId: allocation.tenantId,
        userId: allocation.userId,
      });
      if (winner === null) {
        throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
      }
    }
    return {
      deviceId: allocation.deviceId,
      deviceSessionId: allocation.deviceSessionId,
      tenantId: allocation.tenantId,
      userId: allocation.userId,
    };
  }

  async #failDeviceBindingAllocation(
    bindingSessionId: string,
    deviceSessionId: string,
  ): Promise<void> {
    await this.#collections.deviceBindingSessions.updateOne(
      {
        _id: bindingSessionId,
        "deviceBindingAllocation.deviceSessionId": deviceSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        $set: { status: "FAILED" },
        $unset: { deviceBindingAllocation: "" },
      },
    );
  }

  async #cleanupOwnedIdentityAllocation(
    allocation: z.infer<typeof deviceBindingAllocationSchema>,
  ): Promise<void> {
    await Promise.all([
      this.#collections.users.deleteOne({
        _id: allocation.userId,
        createdAt: allocation.claimedAt,
        tenantId: allocation.tenantId,
      }),
      this.#collections.tenants.deleteOne({
        _id: allocation.tenantId,
        createdAt: allocation.claimedAt,
      }),
      this.#collections.deviceIdentities.deleteOne({
        _id: allocation.deviceId,
        createdAt: allocation.claimedAt,
        tenantId: allocation.tenantId,
      }),
    ]);
  }
}
