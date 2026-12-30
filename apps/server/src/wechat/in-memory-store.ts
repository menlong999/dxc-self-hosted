import type { IdentityStore } from "../identity/model.js";
import { assertDeviceBindingSessionTransition } from "@dxc/workflow-state";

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
interface StoredDeviceIdentity {
  readonly deviceName: string;
  readonly id: string;
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
  readonly status: "ACTIVE" | "REVOKED";
  readonly tenantId: string;
  readonly userId: string;
}

interface StoredDeviceSession extends StoredDeviceSessionIdentity {
  readonly lastRotationId?: string;
  readonly previousRefreshTokenHash?: string;
  readonly refreshExpiresAt?: Date;
  readonly refreshTokenHash?: string;
  readonly revokedAt?: Date;
  readonly tokenHash: string;
}

interface StoredUser {
  readonly id: string;
  readonly tenantId: string;
}

function copyBindingSession(value: StoredDeviceBindingSession): StoredDeviceBindingSession {
  return {
    ...value,
    expiresAt: new Date(value.expiresAt),
  };
}

export class InMemoryWechatBindingStore implements IdentityStore {
  readonly #deviceBindingSessions = new Map<string, StoredDeviceBindingSession>();
  readonly #deviceIdentities = new Map<string, StoredDeviceIdentity>();
  readonly #deviceSessions = new Map<string, StoredDeviceSession>();
  readonly #tenants = new Set<string>();
  readonly #users = new Map<string, StoredUser>();

  constructor() {
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const id = "00000000-0000-4000-8000-000000000002";
    this.#tenants.add(tenantId);
    this.#users.set(id, { id, tenantId });
  }
  bindAuthenticatedDeviceIdentity(
    input: BindAuthenticatedDeviceIdentityInput,
  ): Promise<TenantContext> {
    const binding = this.#deviceBindingSessions.get(input.bindingSessionId);
    if (binding === undefined) {
      throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_NOT_FOUND");
    }
    if (binding.status === "BOUND") {
      if (
        binding.deviceId === undefined ||
        binding.tenantId !== input.tenantId ||
        binding.userId !== input.userId
      ) {
        throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
      }
      const session = [...this.#deviceSessions.values()].find(
        (value) =>
          value.deviceId === binding.deviceId &&
          value.tokenHash === binding.candidateDeviceSessionTokenHash &&
          value.revokedAt === undefined,
      );
      if (session === undefined) {
        throw new IdentityStoreConflictError("DEVICE_SESSION_CONFLICT");
      }
      return Promise.resolve({
        deviceId: binding.deviceId,
        deviceSessionId: session.deviceSessionId,
        tenantId: input.tenantId,
        userId: input.userId,
      });
    }
    if (
      binding.status !== "AUTHORIZATION_PENDING" ||
      binding.expiresAt.getTime() <= input.now.getTime() ||
      binding.candidateDeviceSessionTokenHash === undefined
    ) {
      throw new IdentityStoreConflictError("DEVICE_BINDING_SESSION_CONFLICT");
    }
    const user = this.#users.get(input.userId);
    if (user?.tenantId !== input.tenantId || !this.#tenants.has(input.tenantId)) {
      throw new IdentityStoreConflictError("DEVICE_OWNER_NOT_FOUND");
    }
    const existingDevice = [...this.#deviceIdentities.values()].find(
      (value) =>
        value.publicKeyFingerprint === binding.publicKeyFingerprint ||
        (value.tenantId === input.tenantId && value.installationId === binding.installationId),
    );
    if (
      existingDevice !== undefined &&
      (existingDevice.status !== "ACTIVE" ||
        existingDevice.tenantId !== input.tenantId ||
        existingDevice.userId !== input.userId ||
        existingDevice.publicKeyFingerprint !== binding.publicKeyFingerprint)
    ) {
      throw new IdentityStoreConflictError("DEVICE_IDENTITY_TENANT_CONFLICT");
    }
    const deviceId = existingDevice?.id ?? input.deviceId;
    this.#deviceIdentities.set(deviceId, {
      deviceName: binding.deviceName,
      id: deviceId,
      installationId: binding.installationId,
      publicKeyFingerprint: binding.publicKeyFingerprint,
      publicKeyPem: binding.publicKeyPem,
      status: "ACTIVE",
      tenantId: input.tenantId,
      userId: input.userId,
    });
    this.#deviceSessions.set(input.deviceSessionId, {
      ...(input.loginVersion ? { loginVersion: input.loginVersion } : {}),
      deviceId,
      deviceName: binding.deviceName,
      deviceSessionId: input.deviceSessionId,
      expiresAt: new Date(input.deviceSessionExpiresAt),
      ...(binding.candidateDeviceRefreshTokenHash === undefined ||
      input.deviceRefreshExpiresAt === undefined
        ? {}
        : {
            refreshExpiresAt: new Date(input.deviceRefreshExpiresAt),
            refreshTokenHash: binding.candidateDeviceRefreshTokenHash,
          }),
      tenantId: input.tenantId,
      tokenHash: binding.candidateDeviceSessionTokenHash,
      userId: input.userId,
    });
    assertDeviceBindingSessionTransition(binding.status, "BOUND");
    this.#deviceBindingSessions.set(binding.id, {
      ...binding,
      deviceId,
      status: "BOUND",
      tenantId: input.tenantId,
      userId: input.userId,
    });
    return Promise.resolve({
      deviceId,
      deviceSessionId: input.deviceSessionId,
      tenantId: input.tenantId,
      userId: input.userId,
    });
  }

  createDeviceBindingSession(input: CreateDeviceBindingSessionRecord): Promise<void> {
    this.#deviceBindingSessions.set(input.id, {
      ...input,
      status: "CREATED",
    });
    return Promise.resolve();
  }

  enrollDeviceRefreshCredential(input: EnrollDeviceRefreshCredentialInput): Promise<boolean> {
    const session = this.#deviceSessions.get(input.deviceSessionId);
    if (session === undefined || session.revokedAt !== undefined) {
      return Promise.resolve(false);
    }
    if (
      session.refreshTokenHash !== undefined &&
      session.refreshTokenHash !== input.refreshTokenHash
    ) {
      return Promise.resolve(false);
    }
    this.#deviceSessions.set(input.deviceSessionId, {
      ...session,
      refreshExpiresAt: new Date(input.refreshExpiresAt),
      refreshTokenHash: input.refreshTokenHash,
    });
    return Promise.resolve(true);
  }

  findDeviceBindingSessionByBindingTokenHash(
    bindingTokenHash: string,
  ): Promise<StoredDeviceBindingSession | undefined> {
    const value = [...this.#deviceBindingSessions.values()].find(
      (session) => session.bindingTokenHash === bindingTokenHash,
    );
    return Promise.resolve(value === undefined ? undefined : copyBindingSession(value));
  }

  findDeviceBindingSessionById(id: string): Promise<StoredDeviceBindingSession | undefined> {
    const value = this.#deviceBindingSessions.get(id);
    return Promise.resolve(value === undefined ? undefined : copyBindingSession(value));
  }

  findDeviceSessionByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceSessionIdentity | undefined> {
    const value = [...this.#deviceSessions.values()].find(
      (session) => session.tokenHash === deviceSessionTokenHash && session.revokedAt === undefined,
    );
    if (value === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      ...(value.loginVersion ? { loginVersion: value.loginVersion } : {}),
      deviceId: value.deviceId,
      deviceName: value.deviceName,
      deviceSessionId: value.deviceSessionId,
      expiresAt: new Date(value.expiresAt),
      tenantId: value.tenantId,
      userId: value.userId,
    });
  }

  findDeviceCredentialContextByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined> {
    const session = [...this.#deviceSessions.values()].find(
      (value) => value.tokenHash === deviceSessionTokenHash && value.revokedAt === undefined,
    );
    return Promise.resolve(
      session === undefined ? undefined : this.#deviceCredentialContext(session),
    );
  }

  findDeviceSessionByRefreshTokenHash(
    refreshTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined> {
    const session = [...this.#deviceSessions.values()].find(
      (value) =>
        value.revokedAt === undefined &&
        (value.refreshTokenHash === refreshTokenHash ||
          value.previousRefreshTokenHash === refreshTokenHash),
    );
    return Promise.resolve(
      session === undefined ? undefined : this.#deviceCredentialContext(session),
    );
  }

  findDeviceSessionById(deviceSessionId: string): Promise<StoredDeviceSessionIdentity | undefined> {
    const value = this.#deviceSessions.get(deviceSessionId);
    if (value === undefined || value.revokedAt !== undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      ...(value.loginVersion ? { loginVersion: value.loginVersion } : {}),
      deviceId: value.deviceId,
      deviceName: value.deviceName,
      deviceSessionId: value.deviceSessionId,
      expiresAt: new Date(value.expiresAt),
      tenantId: value.tenantId,
      userId: value.userId,
    });
  }

  markDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
    authorizationExpiresAt: Date,
    now: Date,
  ): Promise<boolean> {
    const value = this.#deviceBindingSessions.get(id);
    if (
      value === undefined ||
      value.status !== "PROVED" ||
      value.expiresAt.getTime() <= now.getTime()
    ) {
      return Promise.resolve(false);
    }
    assertDeviceBindingSessionTransition(value.status, "AUTHORIZATION_PENDING");
    this.#deviceBindingSessions.set(id, {
      ...value,
      authorizationSessionId,
      expiresAt:
        value.expiresAt.getTime() >= authorizationExpiresAt.getTime()
          ? value.expiresAt
          : new Date(authorizationExpiresAt),
      status: "AUTHORIZATION_PENDING",
    });
    return Promise.resolve(true);
  }

  extendDeviceBindingAuthorizationRecovery(
    id: string,
    authorizationSessionId: string,
    recoveryExpiresAt: Date,
  ): Promise<boolean> {
    const value = this.#deviceBindingSessions.get(id);
    if (
      value === undefined ||
      value.authorizationSessionId !== authorizationSessionId ||
      (value.status !== "AUTHORIZATION_PENDING" && value.status !== "BOUND")
    ) {
      return Promise.resolve(false);
    }
    this.#deviceBindingSessions.set(id, {
      ...value,
      expiresAt:
        value.expiresAt.getTime() >= recoveryExpiresAt.getTime()
          ? value.expiresAt
          : new Date(recoveryExpiresAt),
    });
    return Promise.resolve(true);
  }

  proveDeviceBindingSession(
    id: string,
    bindingTokenHash: string,
    candidateDeviceSessionTokenHash: string,
    candidateDeviceRefreshTokenHash?: string,
  ): Promise<boolean> {
    const value = this.#deviceBindingSessions.get(id);
    if (value === undefined || value.status !== "CREATED") {
      return Promise.resolve(false);
    }
    assertDeviceBindingSessionTransition(value.status, "PROVED");
    this.#deviceBindingSessions.set(id, {
      ...value,
      bindingTokenHash,
      ...(candidateDeviceRefreshTokenHash === undefined ? {} : { candidateDeviceRefreshTokenHash }),
      candidateDeviceSessionTokenHash,
      status: "PROVED",
    });
    return Promise.resolve(true);
  }

  releaseDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
  ): Promise<boolean> {
    const value = this.#deviceBindingSessions.get(id);
    if (
      value === undefined ||
      value.status !== "AUTHORIZATION_PENDING" ||
      value.authorizationSessionId !== authorizationSessionId
    ) {
      return Promise.resolve(false);
    }
    const { authorizationSessionId: ignored, ...released } = value;
    void ignored;
    this.#deviceBindingSessions.set(id, {
      ...released,
      status: "PROVED",
    });
    return Promise.resolve(true);
  }

  revokeDeviceSession(deviceSessionTokenHash: string, revokedAt: Date): Promise<boolean> {
    const entry = [...this.#deviceSessions.entries()].find(
      ([, session]) =>
        session.tokenHash === deviceSessionTokenHash && session.revokedAt === undefined,
    );
    if (entry === undefined) {
      return Promise.resolve(false);
    }
    const [id, session] = entry;
    this.#deviceSessions.set(id, {
      ...session,
      revokedAt: new Date(revokedAt),
    });
    return Promise.resolve(true);
  }

  revokeDeviceSessionById(deviceSessionId: string, revokedAt: Date): Promise<boolean> {
    const session = this.#deviceSessions.get(deviceSessionId);
    if (session === undefined || session.revokedAt !== undefined) {
      return Promise.resolve(false);
    }
    this.#deviceSessions.set(deviceSessionId, {
      ...session,
      revokedAt: new Date(revokedAt),
    });
    return Promise.resolve(true);
  }

  rotateDeviceSession(input: RotateDeviceSessionInput): Promise<DeviceRotationResult> {
    const session = this.#deviceSessions.get(input.deviceSessionId);
    if (session === undefined || session.revokedAt !== undefined) {
      return Promise.resolve("Device session missing or revoked");
    }
    if (
      session.previousRefreshTokenHash === input.currentRefreshTokenHash &&
      session.lastRotationId === input.rotationId &&
      session.tokenHash === input.nextDeviceSessionTokenHash &&
      session.refreshTokenHash === input.nextRefreshTokenHash
    ) {
      return Promise.resolve(true);
    }
    if (session.refreshTokenHash !== input.currentRefreshTokenHash) {
      return Promise.resolve(
        session.previousRefreshTokenHash === input.currentRefreshTokenHash
          ? "Previous refresh credential reused with different rotation"
          : "Refresh credential no longer current",
      );
    }
    this.#deviceSessions.set(input.deviceSessionId, {
      ...session,
      expiresAt: new Date(input.deviceSessionExpiresAt),
      lastRotationId: input.rotationId,
      previousRefreshTokenHash: input.currentRefreshTokenHash,
      refreshExpiresAt: new Date(input.refreshExpiresAt),
      refreshTokenHash: input.nextRefreshTokenHash,
      tokenHash: input.nextDeviceSessionTokenHash,
    });
    return Promise.resolve(true);
  }

  #deviceCredentialContext(session: StoredDeviceSession): StoredDeviceCredentialContext {
    const device = this.#deviceIdentities.get(session.deviceId);
    if (device === undefined || device.status !== "ACTIVE") {
      throw new Error("DEVICE_SESSION_IDENTITY_CORRUPTED");
    }
    return {
      ...(session.loginVersion ? { loginVersion: session.loginVersion } : {}),
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      deviceSessionId: session.deviceSessionId,
      expiresAt: new Date(session.expiresAt),
      installationId: device.installationId,
      publicKeyFingerprint: device.publicKeyFingerprint,
      publicKeyPem: device.publicKeyPem,
      ...(session.refreshExpiresAt === undefined
        ? {}
        : { refreshExpiresAt: new Date(session.refreshExpiresAt) }),
      tenantId: session.tenantId,
      userId: session.userId,
    };
  }
}
