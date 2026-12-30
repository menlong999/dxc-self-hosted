import type { DeviceBindingSessionStatus } from "@dxc/contracts";

export interface TenantContext {
  readonly deviceId: string;
  readonly deviceSessionId: string;
  readonly tenantId: string;
  readonly userId: string;
}

export interface StoredDeviceBindingSession {
  readonly authorizationSessionId?: string;
  readonly bindingTokenHash?: string;
  readonly candidateDeviceRefreshTokenHash?: string;
  readonly candidateDeviceSessionTokenHash?: string;
  readonly challengeHash: string;
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly expiresAt: Date;
  readonly id: string;
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
  readonly status: DeviceBindingSessionStatus;
  readonly tenantId?: string;
  readonly userId?: string;
}

export interface CreateDeviceBindingSessionRecord {
  readonly challengeHash: string;
  readonly deviceName: string;
  readonly expiresAt: Date;
  readonly id: string;
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
}

export interface BindAuthenticatedDeviceIdentityInput {
  readonly loginVersion?: string;
  readonly bindingSessionId: string;
  readonly deviceId: string;
  readonly deviceRefreshExpiresAt?: Date;
  readonly deviceSessionExpiresAt: Date;
  readonly deviceSessionId: string;
  readonly now: Date;
  readonly tenantId: string;
  readonly userId: string;
}

export interface StoredDeviceSessionIdentity extends TenantContext {
  readonly loginVersion?: string;
  readonly deviceName: string;
  readonly expiresAt: Date;
}

export interface StoredDeviceCredentialContext extends StoredDeviceSessionIdentity {
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
  readonly refreshExpiresAt?: Date;
}

export interface EnrollDeviceRefreshCredentialInput {
  readonly deviceSessionId: string;
  readonly refreshExpiresAt: Date;
  readonly refreshTokenHash: string;
}

export type DeviceRotationResult =
  | true
  | "Device session missing or revoked"
  | "Previous refresh credential reused with different rotation"
  | "Refresh credential no longer current";

export interface RotateDeviceSessionInput {
  readonly currentRefreshTokenHash: string;
  readonly deviceSessionExpiresAt: Date;
  readonly deviceSessionId: string;
  readonly nextDeviceSessionTokenHash: string;
  readonly nextRefreshTokenHash: string;
  readonly refreshExpiresAt: Date;
  readonly rotationId: string;
}

export class IdentityStoreConflictError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "IdentityStoreConflictError";
  }
}

export interface IdentityStore {
  bindAuthenticatedDeviceIdentity(
    input: BindAuthenticatedDeviceIdentityInput,
  ): Promise<TenantContext>;
  createDeviceBindingSession(input: CreateDeviceBindingSessionRecord): Promise<void>;
  enrollDeviceRefreshCredential(input: EnrollDeviceRefreshCredentialInput): Promise<boolean>;
  extendDeviceBindingAuthorizationRecovery(
    id: string,
    authorizationSessionId: string,
    recoveryExpiresAt: Date,
  ): Promise<boolean>;
  findDeviceBindingSessionByBindingTokenHash(
    bindingTokenHash: string,
  ): Promise<StoredDeviceBindingSession | undefined>;
  findDeviceBindingSessionById(id: string): Promise<StoredDeviceBindingSession | undefined>;
  findDeviceSessionByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceSessionIdentity | undefined>;
  findDeviceSessionById(deviceSessionId: string): Promise<StoredDeviceSessionIdentity | undefined>;
  findDeviceSessionByRefreshTokenHash(
    refreshTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined>;
  findDeviceCredentialContextByTokenHash(
    deviceSessionTokenHash: string,
  ): Promise<StoredDeviceCredentialContext | undefined>;
  markDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
    authorizationExpiresAt: Date,
    now: Date,
  ): Promise<boolean>;
  proveDeviceBindingSession(
    id: string,
    bindingTokenHash: string,
    candidateDeviceSessionTokenHash: string,
    candidateDeviceRefreshTokenHash?: string,
  ): Promise<boolean>;
  releaseDeviceBindingAuthorizationPending(
    id: string,
    authorizationSessionId: string,
  ): Promise<boolean>;
  revokeDeviceSessionById(deviceSessionId: string, revokedAt: Date): Promise<boolean>;
  revokeDeviceSession(deviceSessionTokenHash: string, revokedAt: Date): Promise<boolean>;
  rotateDeviceSession(input: RotateDeviceSessionInput): Promise<DeviceRotationResult>;
}
