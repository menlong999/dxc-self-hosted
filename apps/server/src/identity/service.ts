import { randomBytes, randomUUID } from "node:crypto";

import {
  createDeviceBindingSessionRequestSchema,
  createDeviceBindingSessionResponseSchema,
  deviceSessionCredentialEnrollmentRequestSchema,
  deviceSessionRefreshRequestSchema,
  deviceSessionStatusResponseSchema,
  proveDeviceBindingSessionRequestSchema,
  proveDeviceBindingSessionResponseSchema,
  type CreateDeviceBindingSessionRequest,
  type CreateDeviceBindingSessionResponse,
  type DeviceSessionCredentialEnrollmentRequest,
  type DeviceSessionRefreshRequest,
  type DeviceSessionStatusResponse,
  type ProveDeviceBindingSessionRequest,
  type ProveDeviceBindingSessionResponse,
} from "@dxc/contracts";
import {
  createDeviceProofMessage,
  createDeviceRefreshEnrollmentMessage,
  createDeviceSessionRefreshMessage,
  DeviceProofError,
  devicePublicKeyFingerprint,
  normalizeDevicePublicKeyPem,
  verifyDeviceProof,
} from "@dxc/security";

import { hashSecret } from "../wechat/crypto.js";
import {
  IdentityStoreConflictError,
  type IdentityStore,
  type StoredDeviceBindingSession,
  type TenantContext,
} from "./model.js";

const DEVICE_BINDING_LIFETIME_MS = 10 * 60 * 1000;
const DEVICE_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEVICE_REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

function randomSecret(): string {
  return randomBytes(32).toString("base64url");
}

export class IdentityError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    reason = code,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = "IdentityError";
  }
}

export type AuthorizationPrincipal =
  | {
      readonly bindingSessionId: string;
      readonly kind: "device-binding";
    }
  | {
      readonly context: TenantContext;
      readonly kind: "device-session";
    };

export class IdentityService {
  readonly #now: () => Date;
  readonly #store: IdentityStore;

  constructor(input: { readonly now?: () => Date; readonly store: IdentityStore }) {
    this.#now = input.now ?? (() => new Date());
    this.#store = input.store;
  }

  async bindAuthenticatedDevice(input: {
    readonly loginVersion?: string;
    readonly bindingSessionId: string;
    readonly tenantId: string;
    readonly userId: string;
  }): Promise<TenantContext> {
    try {
      return await this.#store.bindAuthenticatedDeviceIdentity({
        ...(input.loginVersion ? { loginVersion: input.loginVersion } : {}),
        bindingSessionId: input.bindingSessionId,
        deviceId: randomUUID(),
        deviceRefreshExpiresAt: new Date(this.#now().getTime() + DEVICE_REFRESH_LIFETIME_MS),
        deviceSessionExpiresAt: new Date(this.#now().getTime() + DEVICE_SESSION_LIFETIME_MS),
        deviceSessionId: randomUUID(),
        now: this.#now(),
        tenantId: input.tenantId,
        userId: input.userId,
      });
    } catch (error) {
      if (error instanceof IdentityStoreConflictError) {
        throw new IdentityError(error.code, 409);
      }
      throw error;
    }
  }

  async createBindingSession(
    input: CreateDeviceBindingSessionRequest,
  ): Promise<CreateDeviceBindingSessionResponse> {
    const parsed = createDeviceBindingSessionRequestSchema.parse(input);
    let publicKeyFingerprint: string;
    let publicKeyPem: string;
    try {
      publicKeyPem = normalizeDevicePublicKeyPem(parsed.publicKeyPem);
      publicKeyFingerprint = devicePublicKeyFingerprint(publicKeyPem);
    } catch (error) {
      if (error instanceof DeviceProofError) {
        throw new IdentityError(error.code, 400);
      }
      throw error;
    }
    const id = randomUUID();
    const challenge = randomSecret();
    const expiresAt = new Date(this.#now().getTime() + DEVICE_BINDING_LIFETIME_MS);
    await this.#store.createDeviceBindingSession({
      challengeHash: hashSecret(challenge),
      deviceName: parsed.deviceName,
      expiresAt,
      id,
      installationId: parsed.installationId,
      publicKeyFingerprint,
      publicKeyPem,
    });
    return createDeviceBindingSessionResponseSchema.parse({
      challenge,
      expiresAt: expiresAt.toISOString(),
      id,
    });
  }

  async proveBindingSession(
    id: string,
    input: ProveDeviceBindingSessionRequest,
  ): Promise<ProveDeviceBindingSessionResponse> {
    const parsed = proveDeviceBindingSessionRequestSchema.parse(input);
    const session = await this.#activeBindingSession(id, "CREATED");
    if (session.challengeHash !== hashSecret(parsed.challenge)) {
      throw new IdentityError("DEVICE_BINDING_CHALLENGE_INVALID", 400);
    }
    const message = createDeviceProofMessage({
      bindingSessionId: session.id,
      challenge: parsed.challenge,
      ...(parsed.deviceRefreshTokenHash === undefined
        ? {}
        : { deviceRefreshTokenHash: parsed.deviceRefreshTokenHash }),
      deviceSessionTokenHash: parsed.deviceSessionTokenHash,
      installationId: session.installationId,
      publicKeyFingerprint: session.publicKeyFingerprint,
    });
    if (!verifyDeviceProof(session.publicKeyPem, message, parsed.signature)) {
      throw new IdentityError("DEVICE_BINDING_PROOF_INVALID", 400);
    }
    const bindingToken = randomSecret();
    const proved = await this.#store.proveDeviceBindingSession(
      session.id,
      hashSecret(bindingToken),
      parsed.deviceSessionTokenHash,
      parsed.deviceRefreshTokenHash,
    );
    if (!proved) {
      throw new IdentityError("DEVICE_BINDING_SESSION_CONFLICT", 409);
    }
    return proveDeviceBindingSessionResponseSchema.parse({
      bindingToken,
      expiresAt: session.expiresAt.toISOString(),
      id: session.id,
      status: "PROVED",
    });
  }

  async resolveAuthorizationPrincipal(
    token: string,
    authorizationSessionId: string,
    authorizationExpiresAt: Date,
  ): Promise<AuthorizationPrincipal> {
    const tokenHash = hashSecret(token);
    const binding = await this.#store.findDeviceBindingSessionByBindingTokenHash(tokenHash);
    if (
      binding === undefined ||
      binding.status !== "PROVED" ||
      binding.expiresAt.getTime() <= this.#now().getTime()
    ) {
      throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
    }
    const marked = await this.#store.markDeviceBindingAuthorizationPending(
      binding.id,
      authorizationSessionId,
      authorizationExpiresAt,
      this.#now(),
    );
    if (!marked) {
      throw new IdentityError("DEVICE_BINDING_SESSION_CONFLICT", 409);
    }
    return {
      bindingSessionId: binding.id,
      kind: "device-binding",
    };
  }

  async #activeDeviceSession(token: string) {
    const identity = await this.#store.findDeviceSessionByTokenHash(hashSecret(token));
    if (!identity)
      throw new IdentityError(
        "DEVICE_SESSION_UNAUTHORIZED",
        401,
        "No matching device access credential",
      );
    if (identity.expiresAt <= this.#now())
      throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401, "Device session expired");
    return identity;
  }

  async resolveDeviceSession(token: string): Promise<TenantContext> {
    const identity = await this.#activeDeviceSession(token);
    return {
      deviceId: identity.deviceId,
      deviceSessionId: identity.deviceSessionId,
      tenantId: identity.tenantId,
      userId: identity.userId,
    };
  }

  async status(token: string): Promise<DeviceSessionStatusResponse> {
    return this.#statusResponse(await this.#activeDeviceSession(token));
  }

  async enrollRefreshCredential(
    token: string,
    input: DeviceSessionCredentialEnrollmentRequest,
  ): Promise<DeviceSessionStatusResponse> {
    const parsed = deviceSessionCredentialEnrollmentRequestSchema.parse(input);
    const tokenHash = hashSecret(token);
    const identity = await this.#store.findDeviceCredentialContextByTokenHash(tokenHash);
    if (identity === undefined || identity.expiresAt.getTime() <= this.#now().getTime()) {
      throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
    }
    const message = createDeviceRefreshEnrollmentMessage({
      deviceId: identity.deviceId,
      deviceRefreshTokenHash: parsed.refreshTokenHash,
      deviceSessionTokenHash: tokenHash,
      installationId: identity.installationId,
      publicKeyFingerprint: identity.publicKeyFingerprint,
    });
    if (!verifyDeviceProof(identity.publicKeyPem, message, parsed.signature)) {
      throw new IdentityError("DEVICE_REFRESH_PROOF_INVALID", 400);
    }
    const enrolled = await this.#store.enrollDeviceRefreshCredential({
      deviceSessionId: identity.deviceSessionId,
      refreshExpiresAt: new Date(this.#now().getTime() + DEVICE_REFRESH_LIFETIME_MS),
      refreshTokenHash: parsed.refreshTokenHash,
    });
    if (!enrolled) {
      throw new IdentityError("DEVICE_REFRESH_CONFLICT", 409);
    }
    return this.#statusResponse({
      ...identity,
    });
  }

  async refreshSession(input: DeviceSessionRefreshRequest): Promise<DeviceSessionStatusResponse> {
    const parsed = deviceSessionRefreshRequestSchema.parse(input);
    const currentRefreshTokenHash = hashSecret(parsed.refreshToken);
    const identity = await this.#store.findDeviceSessionByRefreshTokenHash(currentRefreshTokenHash);
    if (!identity)
      throw new IdentityError("DEVICE_REFRESH_UNAUTHORIZED", 401, "No matching refresh credential");
    if (!identity.refreshExpiresAt || identity.refreshExpiresAt <= this.#now())
      throw new IdentityError(
        "DEVICE_REFRESH_UNAUTHORIZED",
        401,
        "Refresh credential expired or unavailable",
      );
    const message = createDeviceSessionRefreshMessage({
      currentRefreshTokenHash,
      deviceId: identity.deviceId,
      installationId: identity.installationId,
      nextDeviceSessionTokenHash: parsed.nextDeviceSessionTokenHash,
      nextRefreshTokenHash: parsed.nextRefreshTokenHash,
      publicKeyFingerprint: identity.publicKeyFingerprint,
      rotationId: parsed.rotationId,
    });
    if (!verifyDeviceProof(identity.publicKeyPem, message, parsed.signature)) {
      throw new IdentityError("DEVICE_REFRESH_PROOF_INVALID", 400);
    }
    const deviceSessionExpiresAt = new Date(this.#now().getTime() + DEVICE_SESSION_LIFETIME_MS);
    const refreshExpiresAt = new Date(this.#now().getTime() + DEVICE_REFRESH_LIFETIME_MS);
    const rotated = await this.#store.rotateDeviceSession({
      currentRefreshTokenHash,
      deviceSessionExpiresAt,
      deviceSessionId: identity.deviceSessionId,
      nextDeviceSessionTokenHash: parsed.nextDeviceSessionTokenHash,
      nextRefreshTokenHash: parsed.nextRefreshTokenHash,
      refreshExpiresAt,
      rotationId: parsed.rotationId,
    });
    if (rotated !== true) {
      throw new IdentityError("DEVICE_REFRESH_CONFLICT", 409, rotated);
    }
    return this.#statusResponse({
      ...identity,
      expiresAt: deviceSessionExpiresAt,
    });
  }

  async logout(token: string): Promise<void> {
    const revoked = await this.#store.revokeDeviceSession(hashSecret(token), this.#now());
    if (!revoked) {
      throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
    }
  }

  async #activeBindingSession(
    id: string,
    expectedStatus: StoredDeviceBindingSession["status"],
  ): Promise<StoredDeviceBindingSession> {
    const session = await this.#store.findDeviceBindingSessionById(id);
    if (session === undefined) {
      throw new IdentityError("DEVICE_BINDING_SESSION_NOT_FOUND", 404);
    }
    if (session.expiresAt.getTime() <= this.#now().getTime()) {
      throw new IdentityError("DEVICE_BINDING_SESSION_EXPIRED", 410);
    }
    if (session.status !== expectedStatus) {
      throw new IdentityError("DEVICE_BINDING_SESSION_CONFLICT", 409);
    }
    return session;
  }

  #statusResponse(identity: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly expiresAt: Date;
    readonly tenantId: string;
    readonly userId: string;
  }): DeviceSessionStatusResponse {
    return deviceSessionStatusResponseSchema.parse({
      identity: {
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        expiresAt: identity.expiresAt.toISOString(),
        tenantId: identity.tenantId,
        userId: identity.userId,
      },
    });
  }
}
