import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;

export interface DeviceProofMessageInput {
  readonly bindingSessionId: string;
  readonly challenge: string;
  readonly deviceRefreshTokenHash?: string;
  readonly deviceSessionTokenHash: string;
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
}

export interface DeviceRefreshEnrollmentMessageInput {
  readonly deviceId: string;
  readonly deviceRefreshTokenHash: string;
  readonly deviceSessionTokenHash: string;
  readonly installationId: string;
  readonly publicKeyFingerprint: string;
}

export interface DeviceSessionRefreshMessageInput {
  readonly currentRefreshTokenHash: string;
  readonly deviceId: string;
  readonly installationId: string;
  readonly nextDeviceSessionTokenHash: string;
  readonly nextRefreshTokenHash: string;
  readonly publicKeyFingerprint: string;
  readonly rotationId: string;
}

export interface GeneratedDeviceKeyPair {
  readonly privateKeyPem: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
}

export class DeviceProofError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DeviceProofError";
  }
}

function publicKey(input: string) {
  if (
    !input.startsWith("-----BEGIN PUBLIC KEY-----\n") ||
    !input.endsWith("-----END PUBLIC KEY-----\n") ||
    input.includes("PRIVATE KEY")
  ) {
    throw new DeviceProofError("DEVICE_PUBLIC_KEY_FORMAT_INVALID");
  }
  let key;
  try {
    key = createPublicKey(input);
  } catch {
    throw new DeviceProofError("DEVICE_PUBLIC_KEY_INVALID");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new DeviceProofError("DEVICE_PUBLIC_KEY_ALGORITHM_INVALID");
  }
  const canonical = key.export({ format: "pem", type: "spki" }).toString();
  if (input !== canonical) {
    throw new DeviceProofError("DEVICE_PUBLIC_KEY_FORMAT_INVALID");
  }
  return key;
}

export function normalizeDevicePublicKeyPem(publicKeyPem: string): string {
  return publicKey(publicKeyPem).export({ format: "pem", type: "spki" }).toString();
}

export function devicePublicKeyFingerprint(publicKeyPem: string): string {
  const key = publicKey(publicKeyPem);
  return createHash("sha256")
    .update(key.export({ format: "der", type: "spki" }))
    .digest("hex");
}

export function createDeviceProofMessage(input: DeviceProofMessageInput): string {
  if (
    input.bindingSessionId.includes("\n") ||
    input.installationId.includes("\n") ||
    !BASE64URL_PATTERN.test(input.challenge) ||
    (input.deviceRefreshTokenHash !== undefined &&
      !/^[a-f0-9]{64}$/u.test(input.deviceRefreshTokenHash)) ||
    !/^[a-f0-9]{64}$/u.test(input.deviceSessionTokenHash) ||
    !/^[a-f0-9]{64}$/u.test(input.publicKeyFingerprint)
  ) {
    throw new DeviceProofError("DEVICE_PROOF_INPUT_INVALID");
  }
  if (input.deviceRefreshTokenHash !== undefined) {
    return [
      "dxc-device-binding-proof@2",
      `bindingSessionId=${input.bindingSessionId}`,
      `installationId=${input.installationId}`,
      `publicKeyFingerprint=${input.publicKeyFingerprint}`,
      `challenge=${input.challenge}`,
      `deviceSessionTokenHash=${input.deviceSessionTokenHash}`,
      `deviceRefreshTokenHash=${input.deviceRefreshTokenHash}`,
    ].join("\n");
  }
  return [
    "dxc-device-binding-proof@1",
    `bindingSessionId=${input.bindingSessionId}`,
    `installationId=${input.installationId}`,
    `publicKeyFingerprint=${input.publicKeyFingerprint}`,
    `challenge=${input.challenge}`,
    `deviceSessionTokenHash=${input.deviceSessionTokenHash}`,
  ].join("\n");
}

function validIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !value.includes("\n");
}

function validSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

export function createDeviceRefreshEnrollmentMessage(
  input: DeviceRefreshEnrollmentMessageInput,
): string {
  if (
    !validIdentifier(input.deviceId) ||
    !validIdentifier(input.installationId) ||
    !validSha256(input.publicKeyFingerprint) ||
    !validSha256(input.deviceSessionTokenHash) ||
    !validSha256(input.deviceRefreshTokenHash)
  ) {
    throw new DeviceProofError("DEVICE_REFRESH_ENROLLMENT_INPUT_INVALID");
  }
  return [
    "dxc-device-refresh-enrollment@1",
    `deviceId=${input.deviceId}`,
    `installationId=${input.installationId}`,
    `publicKeyFingerprint=${input.publicKeyFingerprint}`,
    `deviceSessionTokenHash=${input.deviceSessionTokenHash}`,
    `deviceRefreshTokenHash=${input.deviceRefreshTokenHash}`,
  ].join("\n");
}

export function createDeviceSessionRefreshMessage(input: DeviceSessionRefreshMessageInput): string {
  if (
    !validIdentifier(input.deviceId) ||
    !validIdentifier(input.installationId) ||
    !validIdentifier(input.rotationId) ||
    !validSha256(input.publicKeyFingerprint) ||
    !validSha256(input.currentRefreshTokenHash) ||
    !validSha256(input.nextDeviceSessionTokenHash) ||
    !validSha256(input.nextRefreshTokenHash)
  ) {
    throw new DeviceProofError("DEVICE_SESSION_REFRESH_INPUT_INVALID");
  }
  return [
    "dxc-device-session-refresh@1",
    `deviceId=${input.deviceId}`,
    `installationId=${input.installationId}`,
    `publicKeyFingerprint=${input.publicKeyFingerprint}`,
    `rotationId=${input.rotationId}`,
    `currentRefreshTokenHash=${input.currentRefreshTokenHash}`,
    `nextDeviceSessionTokenHash=${input.nextDeviceSessionTokenHash}`,
    `nextRefreshTokenHash=${input.nextRefreshTokenHash}`,
  ].join("\n");
}

export function generateDeviceKeyPair(): GeneratedDeviceKeyPair {
  const pair = generateKeyPairSync("ed25519");
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  return {
    privateKeyPem,
    publicKeyFingerprint: devicePublicKeyFingerprint(publicKeyPem),
    publicKeyPem,
  };
}

export function signDeviceProof(privateKeyPem: string, message: string): string {
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw new DeviceProofError("DEVICE_PRIVATE_KEY_INVALID");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new DeviceProofError("DEVICE_PRIVATE_KEY_ALGORITHM_INVALID");
  }
  return sign(null, Buffer.from(message, "utf8"), key).toString("base64url");
}

export function verifyDeviceProof(
  publicKeyPem: string,
  message: string,
  signatureBase64Url: string,
): boolean {
  if (!BASE64URL_PATTERN.test(signatureBase64Url)) {
    return false;
  }
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64Url, "base64url");
  } catch {
    return false;
  }
  return verify(null, Buffer.from(message, "utf8"), publicKey(publicKeyPem), signature);
}
