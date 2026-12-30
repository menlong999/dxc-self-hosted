export class InvalidWorkflowTransitionError extends Error {
  constructor(
    readonly workflow: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`Invalid ${workflow} transition: ${from} -> ${to}`);
    this.name = "InvalidWorkflowTransitionError";
  }
}

export const DEVICE_BINDING_SESSION_STATUSES = Object.freeze([
  "CREATED",
  "PROVED",
  "AUTHORIZATION_PENDING",
  "BOUND",
  "EXPIRED",
  "FAILED",
] as const);

export type DeviceBindingSessionStatus = (typeof DEVICE_BINDING_SESSION_STATUSES)[number];

const DEVICE_BINDING_SESSION_TRANSITIONS = {
  AUTHORIZATION_PENDING: ["BOUND", "EXPIRED", "FAILED"],
  BOUND: [],
  CREATED: ["PROVED", "EXPIRED", "FAILED"],
  EXPIRED: [],
  FAILED: [],
  PROVED: ["AUTHORIZATION_PENDING", "EXPIRED", "FAILED"],
} as const satisfies Readonly<
  Record<DeviceBindingSessionStatus, readonly DeviceBindingSessionStatus[]>
>;

export function assertDeviceBindingSessionTransition(
  from: DeviceBindingSessionStatus,
  to: DeviceBindingSessionStatus,
): void {
  const allowed: readonly DeviceBindingSessionStatus[] = DEVICE_BINDING_SESSION_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new InvalidWorkflowTransitionError("device-binding-session", from, to);
  }
}

export const PUBLISHING_DRAFT_STATUSES = Object.freeze([
  "QUEUED",
  "PREPARING",
  "UPLOADING_ASSETS",
  "ASSET_UPLOAD_UNVERIFIED",
  "CREATING_DRAFT",
  "VERIFYING",
  "SUCCEEDED",
  "CREATED_UNVERIFIED",
  "FAILED",
] as const);

export type PublishingDraftStatus = (typeof PUBLISHING_DRAFT_STATUSES)[number];

const PUBLISHING_DRAFT_TRANSITIONS = {
  ASSET_UPLOAD_UNVERIFIED: [],
  CREATED_UNVERIFIED: ["VERIFYING"],
  CREATING_DRAFT: ["VERIFYING", "CREATED_UNVERIFIED", "FAILED"],
  FAILED: [],
  PREPARING: ["UPLOADING_ASSETS", "CREATING_DRAFT", "FAILED"],
  QUEUED: ["PREPARING"],
  SUCCEEDED: [],
  UPLOADING_ASSETS: ["ASSET_UPLOAD_UNVERIFIED", "CREATING_DRAFT", "FAILED"],
  VERIFYING: ["SUCCEEDED", "CREATED_UNVERIFIED", "FAILED"],
} as const satisfies Readonly<Record<PublishingDraftStatus, readonly PublishingDraftStatus[]>>;

export function assertPublishingDraftTransition(
  from: PublishingDraftStatus,
  to: PublishingDraftStatus,
): void {
  const allowed: readonly PublishingDraftStatus[] = PUBLISHING_DRAFT_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new InvalidWorkflowTransitionError("publishing-draft", from, to);
  }
}
