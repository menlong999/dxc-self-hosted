import {
  assertDeviceBindingSessionTransition,
  InvalidWorkflowTransitionError,
} from "../src/index.js";
import { describe, expect, it } from "vitest";

describe("device binding workflow", () => {
  it("allows proof, authorization and binding in order", () => {
    expect(() => assertDeviceBindingSessionTransition("CREATED", "PROVED")).not.toThrow();
    expect(() =>
      assertDeviceBindingSessionTransition("PROVED", "AUTHORIZATION_PENDING"),
    ).not.toThrow();
    expect(() =>
      assertDeviceBindingSessionTransition("AUTHORIZATION_PENDING", "BOUND"),
    ).not.toThrow();
  });

  it("rejects binding a device before its proof", () => {
    expect(() => assertDeviceBindingSessionTransition("CREATED", "BOUND")).toThrowError(
      InvalidWorkflowTransitionError,
    );
  });
});
