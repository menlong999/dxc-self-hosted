import { describe, expect, it } from "vitest";

import { assertPublishingDraftTransition, InvalidWorkflowTransitionError } from "../src/index.js";

describe("publishing draft workflow", () => {
  it("allows the normal publishing path", () => {
    expect(() => assertPublishingDraftTransition("QUEUED", "PREPARING")).not.toThrow();
    expect(() => assertPublishingDraftTransition("PREPARING", "UPLOADING_ASSETS")).not.toThrow();
    expect(() => assertPublishingDraftTransition("PREPARING", "CREATING_DRAFT")).not.toThrow();
    expect(() =>
      assertPublishingDraftTransition("UPLOADING_ASSETS", "CREATING_DRAFT"),
    ).not.toThrow();
    expect(() => assertPublishingDraftTransition("CREATING_DRAFT", "VERIFYING")).not.toThrow();
    expect(() => assertPublishingDraftTransition("VERIFYING", "SUCCEEDED")).not.toThrow();
  });

  it("keeps unknown external outcomes terminal until explicitly verified", () => {
    expect(() =>
      assertPublishingDraftTransition("CREATING_DRAFT", "CREATED_UNVERIFIED"),
    ).not.toThrow();
    expect(() => assertPublishingDraftTransition("CREATED_UNVERIFIED", "VERIFYING")).not.toThrow();
    expect(() => assertPublishingDraftTransition("CREATED_UNVERIFIED", "CREATING_DRAFT")).toThrow(
      InvalidWorkflowTransitionError,
    );
  });

  it("does not retry an uncertain asset upload", () => {
    expect(() =>
      assertPublishingDraftTransition("UPLOADING_ASSETS", "ASSET_UPLOAD_UNVERIFIED"),
    ).not.toThrow();
    expect(() =>
      assertPublishingDraftTransition("ASSET_UPLOAD_UNVERIFIED", "UPLOADING_ASSETS"),
    ).toThrow(InvalidWorkflowTransitionError);
  });
});
