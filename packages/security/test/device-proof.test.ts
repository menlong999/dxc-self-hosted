import {
  createDeviceProofMessage,
  createDeviceRefreshEnrollmentMessage,
  createDeviceSessionRefreshMessage,
  DeviceProofError,
  generateDeviceKeyPair,
  signDeviceProof,
  verifyDeviceProof,
} from "../src/index.js";
import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";

describe("device proof", () => {
  it("signs a canonical binding challenge with an Ed25519 device key", () => {
    const keyPair = generateDeviceKeyPair();
    const message = createDeviceProofMessage({
      bindingSessionId: "7a139549-e57e-4cf1-9ea2-3d5070368477",
      challenge: "a".repeat(43),
      deviceSessionTokenHash: "c".repeat(64),
      installationId: "797c884a-d9ba-4013-b8dc-581295423b75",
      publicKeyFingerprint: keyPair.publicKeyFingerprint,
    });
    const signature = signDeviceProof(keyPair.privateKeyPem, message);

    expect(verifyDeviceProof(keyPair.publicKeyPem, message, signature)).toBe(true);
    expect(verifyDeviceProof(keyPair.publicKeyPem, `${message}\ntampered=true`, signature)).toBe(
      false,
    );
  });

  it("binds refresh enrollment and rotation to the same device key", () => {
    const keyPair = generateDeviceKeyPair();
    const enrollment = createDeviceRefreshEnrollmentMessage({
      deviceId: "7a139549-e57e-4cf1-9ea2-3d5070368477",
      deviceRefreshTokenHash: "d".repeat(64),
      deviceSessionTokenHash: "c".repeat(64),
      installationId: "797c884a-d9ba-4013-b8dc-581295423b75",
      publicKeyFingerprint: keyPair.publicKeyFingerprint,
    });
    const refresh = createDeviceSessionRefreshMessage({
      currentRefreshTokenHash: "d".repeat(64),
      deviceId: "7a139549-e57e-4cf1-9ea2-3d5070368477",
      installationId: "797c884a-d9ba-4013-b8dc-581295423b75",
      nextDeviceSessionTokenHash: "e".repeat(64),
      nextRefreshTokenHash: "f".repeat(64),
      publicKeyFingerprint: keyPair.publicKeyFingerprint,
      rotationId: "a85d5101-961c-4d71-873b-2393f835baf3",
    });

    expect(
      verifyDeviceProof(
        keyPair.publicKeyPem,
        enrollment,
        signDeviceProof(keyPair.privateKeyPem, enrollment),
      ),
    ).toBe(true);
    expect(
      verifyDeviceProof(
        keyPair.publicKeyPem,
        refresh,
        signDeviceProof(keyPair.privateKeyPem, refresh),
      ),
    ).toBe(true);
    expect(refresh).toContain("rotationId=a85d5101-961c-4d71-873b-2393f835baf3");
  });

  it("rejects a non-Ed25519 public key", () => {
    expect(() =>
      createDeviceProofMessage({
        bindingSessionId: "session\ninjection",
        challenge: "a".repeat(43),
        deviceSessionTokenHash: "c".repeat(64),
        installationId: "797c884a-d9ba-4013-b8dc-581295423b75",
        publicKeyFingerprint: "b".repeat(64),
      }),
    ).toThrowError(DeviceProofError);
  });

  it("never accepts a private key or a non-Ed25519 SPKI as a device public key", () => {
    const ed25519 = generateDeviceKeyPair();
    expect(() => verifyDeviceProof(ed25519.privateKeyPem, "message", "a".repeat(64))).toThrowError(
      DeviceProofError,
    );

    const rsa = generateKeyPairSync("rsa", { modulusLength: 2_048 });
    const rsaPublicKeyPem = rsa.publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(() => verifyDeviceProof(rsaPublicKeyPem, "message", "a".repeat(64))).toThrowError(
      DeviceProofError,
    );
  });
});
