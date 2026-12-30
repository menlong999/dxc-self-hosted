import { describe, expect, it } from "vitest";

import {
  WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT,
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  createPublishingApprovalRequestSchema,
  publishingCropCoordinatesSchema,
  wechatAuthorDisplayCharacters,
  wechatAuthorFits,
  wechatAuthorWidthUnits,
} from "../src/publishing.js";

describe("publishing approval binding", () => {
  it("requires the exact viewed template selection", () => {
    const base = {
      accountId: "c75e7247-650c-4854-8be4-343c46121c35",
      confirmed: true,
      snapshotHash: "a".repeat(64),
    } as const;
    expect(createPublishingApprovalRequestSchema.safeParse(base).success).toBe(false);
    expect(
      createPublishingApprovalRequestSchema.safeParse({
        ...base,
        selectedSnapshotHash: "b".repeat(64),
        selectedSnapshotId: "9b8f4e57-3b72-4f92-a541-d0c1f5e89a67",
        selectionRevision: 1,
        templateId: "wechat-morandi-forest@1",
      }).success,
    ).toBe(true);
  });
});

describe("WeChat author display width", () => {
  it("matches the public-account editor counter for ASCII text", () => {
    expect(wechatAuthorWidthUnits("Adrop")).toBe(5);
    expect(wechatAuthorDisplayCharacters("Adrop")).toBe(3);
    expect(WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT).toBe(8);
    expect(WECHAT_AUTHOR_WIDTH_UNIT_LIMIT).toBe(16);
  });

  it("accepts eight Han characters and rejects nine", () => {
    expect(wechatAuthorFits("八个汉字署名呀好")).toBe(true);
    expect(wechatAuthorDisplayCharacters("八个汉字署名呀好")).toBe(8);
    expect(wechatAuthorFits("九个汉字署名呀真好")).toBe(false);
    expect(wechatAuthorDisplayCharacters("九个汉字署名呀真好")).toBe(9);
  });

  it("accepts sixteen ASCII characters and rejects seventeen", () => {
    expect(wechatAuthorFits("1234567890abcdef")).toBe(true);
    expect(wechatAuthorFits("1234567890abcdefg")).toBe(false);
  });
});

describe("publishing cover crop coordinates", () => {
  it("accepts normalized positive rectangles and rejects malformed or empty crops", () => {
    expect(publishingCropCoordinatesSchema.safeParse("0.287234_0_0.712766_1").success).toBe(true);
    expect(publishingCropCoordinatesSchema.safeParse("0_0_1_1").success).toBe(true);
    expect(publishingCropCoordinatesSchema.safeParse("0.5_0_0.5_1").success).toBe(false);
    expect(publishingCropCoordinatesSchema.safeParse("-0.1_0_0.3_1").success).toBe(false);
  });
});
