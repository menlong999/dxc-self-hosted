import type { IdentityStore } from "../identity/model.js";
import { assertDeviceBindingSessionTransition } from "@dxc/workflow-state";
import type { InstanceDatabase } from "@dxc/instance-store";
import { timestamp, isDuplicateKeyError, absent, present, after } from "@dxc/instance-store";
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
    claimedAt: timestamp,
    deviceId: z.uuid(),
    deviceRefreshExpiresAt: timestamp.optional(),
    deviceSessionExpiresAt: timestamp,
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
    cleanupAt: timestamp.optional(),
    deviceBindingAllocation: deviceBindingAllocationSchema.optional(),
    deviceId: z.uuid().optional(),
    deviceSessionId: z.uuid().optional(),
    deviceName: z.string().min(1).max(80),
    expiresAt: timestamp,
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
    createdAt: timestamp,
    deviceName: z.string().min(1).max(80),
    installationId: z.uuid(),
    lastSeenAt: timestamp,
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
    cleanupAt: timestamp.optional(),
    createdAt: timestamp,
    deviceId: z.uuid(),
    deviceName: z.string().min(1).max(80),
    expiresAt: timestamp,
    lastRotationId: z.uuid().optional(),
    previousRefreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    refreshExpiresAt: timestamp.optional(),
    refreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    revokedAt: timestamp.optional(),
    tenantId: z.uuid(),
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    userId: z.uuid(),
  })
  .strict();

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

export class SqliteWechatBindingStore implements IdentityStore {
  readonly #tables;
  constructor(database: InstanceDatabase) {
    this.#tables = {
      deviceBindingSessions: database.table("device_binding_sessions"),
      deviceIdentities: database.table("device_identities"),
      deviceSessions: database.table("device_sessions"),
      tenants: database.table("tenants"),
      users: database.table("users"),
    };
  }

  async bindAuthenticatedDeviceIdentity(
    input: BindAuthenticatedDeviceIdentityInput,
  ): Promise<TenantContext> {
    const bindingDocument = await this.#tables.deviceBindingSessions.get({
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
      const sessionDocument = await this.#tables.deviceSessions.get({
        deviceId: binding.deviceId,
        revokedAt: absent,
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
      this.#tables.tenants.get({ _id: input.tenantId, status: "ACTIVE" }),
      this.#tables.users.get({
        _id: input.userId,
        role: "OWNER",
        status: "ACTIVE",
        tenantId: input.tenantId,
      }),
      this.#tables.deviceIdentities.get({
        publicKeyFingerprint: binding.publicKeyFingerprint,
      }),
      this.#tables.deviceIdentities.get({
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
    const claim = await this.#tables.deviceBindingSessions.change(
      {
        _id: binding._id,
        deviceBindingAllocation: absent,
        expiresAt: after(input.now),
        status: "AUTHORIZATION_PENDING",
      },
      {
        set: {
          cleanupAt: new Date(input.now.getTime() + 24 * 60 * 60 * 1000),
          deviceBindingAllocation: allocation,
        },
      },
    );
    if (claim === null) {
      const settledDocument = await this.#tables.deviceBindingSessions.get({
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

  async createDeviceBindingSession(input: CreateDeviceBindingSessionRecord): Promise<void> {
    await this.#tables.deviceBindingSessions.insert({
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
    const result = await this.#tables.deviceSessions.change(
      {
        _id: input.deviceSessionId,
        anyOf: [{ refreshTokenHash: absent }, { refreshTokenHash: input.refreshTokenHash }],
        revokedAt: absent,
      },
      {
        set: {
          cleanupAt: input.refreshExpiresAt,
          refreshExpiresAt: input.refreshExpiresAt,
          refreshTokenHash: input.refreshTokenHash,
        },
      },
    );
    return result !== null;
  }

  async findDeviceBindingSessionByBindingTokenHash(
    bindingTokenHash: string,
  ): Promise<StoredDeviceBindingSession | undefined> {
    const document = await this.#tables.deviceBindingSessions.get({
      bindingTokenHash,
    });
    return document === null
      ? undefined
      : toStoredDeviceBindingSession(deviceBindingSessionDocumentSchema.parse(document));
  }

  async findDeviceBindingSessionById(id: string): Promise<StoredDeviceBindingSession | undefined> {
    const document = await this.#tables.deviceBindingSessions.get({ _id: id });
    return document === null
      ? undefined
      : toStoredDeviceBindingSession(deviceBindingSessionDocumentSchema.parse(document));
  }

  async findDeviceSessionByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceSessionIdentity | undefined> {
    const document = await this.#tables.deviceSessions.get({
      revokedAt: absent,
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
      anyOf: [
        { refreshTokenHash },
        {
          lastRotationId: present,
          previousRefreshTokenHash: refreshTokenHash,
        },
      ],
    });
  }

  async findDeviceSessionById(
    deviceSessionId: string,
  ): Promise<StoredDeviceSessionIdentity | undefined> {
    const document = await this.#tables.deviceSessions.get({
      _id: deviceSessionId,
      revokedAt: absent,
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
    const result = await this.#tables.deviceBindingSessions.change(
      {
        _id: id,
        expiresAt: after(now),
        status: "PROVED",
      },
      {
        set: {
          authorizationSessionId,
          status: "AUTHORIZATION_PENDING",
        },
        extend: {
          cleanupAt: authorizationExpiresAt,
          expiresAt: authorizationExpiresAt,
        },
      },
    );
    return result !== null;
  }

  async extendDeviceBindingAuthorizationRecovery(
    id: string,
    authorizationSessionId: string,
    recoveryExpiresAt: Date,
  ): Promise<boolean> {
    const result = await this.#tables.deviceBindingSessions.change(
      {
        _id: id,
        authorizationSessionId,
        status: ["AUTHORIZATION_PENDING", "BOUND"],
      },
      {
        extend: {
          cleanupAt: recoveryExpiresAt,
          expiresAt: recoveryExpiresAt,
        },
      },
    );
    return result !== null;
  }

  async proveDeviceBindingSession(
    id: string,
    bindingTokenHash: string,
    candidateDeviceSessionTokenHash: string,
    candidateDeviceRefreshTokenHash?: string,
  ): Promise<boolean> {
    const document = await this.#tables.deviceBindingSessions.get({ _id: id });
    if (document === null) {
      return false;
    }
    const current = deviceBindingSessionDocumentSchema.parse(document);
    if (current.status !== "CREATED") {
      return false;
    }
    assertDeviceBindingSessionTransition(current.status, "PROVED");
    const result = await this.#tables.deviceBindingSessions.change(
      { _id: id, status: current.status },
      {
        set: {
          bindingTokenHash,
          ...(candidateDeviceRefreshTokenHash === undefined
            ? {}
            : { candidateDeviceRefreshTokenHash }),
          candidateDeviceSessionTokenHash,
          status: "PROVED",
        },
      },
    );
    return result !== null;
  }

  async releaseDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
  ): Promise<boolean> {
    const result = await this.#tables.deviceBindingSessions.change(
      {
        _id: id,
        authorizationSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        set: { status: "PROVED" },
        remove: { authorizationSessionId: "" },
      },
    );
    return result !== null;
  }

  async revokeDeviceSession(deviceSessionTokenHash: string, revokedAt: Date): Promise<boolean> {
    const result = await this.#tables.deviceSessions.change(
      {
        revokedAt: absent,
        tokenHash: deviceSessionTokenHash,
      },
      {
        set: { revokedAt },
      },
    );
    return result !== null;
  }

  async revokeDeviceSessionById(deviceSessionId: string, revokedAt: Date): Promise<boolean> {
    const result = await this.#tables.deviceSessions.change(
      {
        _id: deviceSessionId,
        revokedAt: absent,
      },
      {
        set: { revokedAt },
      },
    );
    return result !== null;
  }

  async rotateDeviceSession(input: RotateDeviceSessionInput): Promise<DeviceRotationResult> {
    const result = await this.#tables.deviceSessions.change(
      {
        _id: input.deviceSessionId,
        refreshTokenHash: input.currentRefreshTokenHash,
        revokedAt: absent,
      },
      {
        set: {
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
    if (result !== null) {
      return true;
    }
    const current = await this.#tables.deviceSessions.get({
      _id: input.deviceSessionId,
      revokedAt: absent,
    });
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
    const document = await this.#tables.deviceSessions.get({
      ...sessionFilter,
      revokedAt: absent,
    });
    if (document === null) {
      return undefined;
    }
    const session = deviceSessionDocumentSchema.parse(document);
    const deviceDocument = await this.#tables.deviceIdentities.get({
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
    const existingTokenSession = await this.#tables.deviceSessions.get({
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
      await this.#tables.deviceIdentities.change(
        {
          _id: allocation.deviceId,
          publicKeyFingerprint: binding.publicKeyFingerprint,
          tenantId: allocation.tenantId,
        },
        {
          set: {
            deviceName: binding.deviceName,
            installationId: binding.installationId,
            lastSeenAt: allocation.claimedAt,
            publicKeyPem: binding.publicKeyPem,
            status: "ACTIVE",
            userId: allocation.userId,
          },
          create: {
            _id: allocation.deviceId,
            createdAt: allocation.claimedAt,
            publicKeyFingerprint: binding.publicKeyFingerprint,
            tenantId: allocation.tenantId,
          },
        },
      );
      await this.#tables.tenants.change(
        { _id: allocation.tenantId },
        {
          create: {
            _id: allocation.tenantId,
            createdAt: allocation.claimedAt,
            name: "我的内容空间",
            status: "ACTIVE",
          },
        },
      );
      await this.#tables.users.change(
        { _id: allocation.userId, tenantId: allocation.tenantId },
        {
          create: {
            _id: allocation.userId,
            createdAt: allocation.claimedAt,
            role: "OWNER",
            status: "ACTIVE",
            tenantId: allocation.tenantId,
          },
        },
      );
      await this.#tables.deviceSessions.change(
        {
          _id: allocation.deviceSessionId,
          deviceId: allocation.deviceId,
          tenantId: allocation.tenantId,
          tokenHash: binding.candidateDeviceSessionTokenHash,
          userId: allocation.userId,
        },
        {
          create: {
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
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      const [tenantDevice, owner, deviceSession] = await Promise.all([
        this.#tables.deviceIdentities.get({
          _id: allocation.deviceId,
        }),
        this.#tables.users.get({
          role: "OWNER",
          status: "ACTIVE",
          tenantId: allocation.tenantId,
        }),
        this.#tables.deviceSessions.get({
          anyOf: [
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
    const settled = await this.#tables.deviceBindingSessions.change(
      {
        _id: binding._id,
        "deviceBindingAllocation.deviceSessionId": allocation.deviceSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        set: {
          deviceId: allocation.deviceId,
          deviceSessionId: allocation.deviceSessionId,
          status: "BOUND",
          tenantId: allocation.tenantId,
          userId: allocation.userId,
        },
        remove: { deviceBindingAllocation: "" },
      },
    );
    if (settled === null) {
      const winner = await this.#tables.deviceBindingSessions.get({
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
    await this.#tables.deviceBindingSessions.change(
      {
        _id: bindingSessionId,
        "deviceBindingAllocation.deviceSessionId": deviceSessionId,
        status: "AUTHORIZATION_PENDING",
      },
      {
        set: { status: "FAILED" },
        remove: { deviceBindingAllocation: "" },
      },
    );
  }

  async #cleanupOwnedIdentityAllocation(
    allocation: z.infer<typeof deviceBindingAllocationSchema>,
  ): Promise<void> {
    await Promise.all([
      this.#tables.users.delete({
        _id: allocation.userId,
        createdAt: allocation.claimedAt,
        tenantId: allocation.tenantId,
      }),
      this.#tables.tenants.delete({
        _id: allocation.tenantId,
        createdAt: allocation.claimedAt,
      }),
      this.#tables.deviceIdentities.delete({
        _id: allocation.deviceId,
        createdAt: allocation.claimedAt,
        tenantId: allocation.tenantId,
      }),
    ]);
  }
}
