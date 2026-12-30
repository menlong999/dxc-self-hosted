import { wechatUploadFailureCodeSchema } from "@dxc/contracts";

export const WECHAT_CLIENT_ERROR_CODES = Object.freeze([
  "WECHAT_API_REJECTED",
  "WECHAT_DRAFT_OUTCOME_UNKNOWN",
  "WECHAT_NETWORK_ERROR",
  ...wechatUploadFailureCodeSchema.options,
  "WECHAT_REQUEST_INVALID",
  "WECHAT_RESPONSE_APP_ID_MISMATCH",
  "WECHAT_RESPONSE_APP_ID_MISSING",
  "WECHAT_RESPONSE_DECRYPT_FAILED",
  "WECHAT_RESPONSE_INVALID",
  "WECHAT_RESPONSE_SECURITY_FIELDS_INVALID",
  "WECHAT_RESPONSE_SERIAL_MISSING",
  "WECHAT_RESPONSE_SERIAL_UNTRUSTED",
  "WECHAT_RESPONSE_SIGNATURE_INVALID",
  "WECHAT_RESPONSE_SIGNATURE_MISSING",
  "WECHAT_RESPONSE_TIMESTAMP_EXPIRED",
  "WECHAT_RESPONSE_TIMESTAMP_INVALID",
  "WECHAT_RESPONSE_TIMESTAMP_MISSING",
  "WECHAT_SECURITY_CONFIG_INVALID",
] as const);

export type WechatClientErrorCode = (typeof WECHAT_CLIENT_ERROR_CODES)[number];

export interface WechatClientErrorOptions {
  readonly httpStatus?: number;
  readonly outcomeUnknown?: boolean;
  readonly retryable?: boolean;
  readonly wechatErrorCode?: number;
}

/**
 * A deliberately context-free error. Its message is always the stable code so
 * payloads, URLs, tokens, and cryptographic material cannot escape through an
 * exception string.
 */
export class WechatClientError extends Error {
  readonly code: WechatClientErrorCode;
  readonly httpStatus: number | undefined;
  readonly outcomeUnknown: boolean;
  readonly retryable: boolean;
  readonly wechatErrorCode: number | undefined;

  constructor(code: WechatClientErrorCode, options: WechatClientErrorOptions = {}) {
    super(code);
    this.name = "WechatClientError";
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.outcomeUnknown = options.outcomeUnknown ?? false;
    this.retryable = options.retryable ?? false;
    this.wechatErrorCode = options.wechatErrorCode;
  }
}

export function asSideEffectOutcomeUnknown(error: unknown): WechatClientError {
  if (error instanceof WechatClientError) {
    if (
      error.code === "WECHAT_API_REJECTED" &&
      error.wechatErrorCode !== undefined &&
      error.wechatErrorCode >= 0
    ) {
      return error;
    }
    return new WechatClientError(error.code, {
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
      outcomeUnknown: true,
      retryable: false,
      ...(error.wechatErrorCode === undefined ? {} : { wechatErrorCode: error.wechatErrorCode }),
    });
  }

  return new WechatClientError("WECHAT_DRAFT_OUTCOME_UNKNOWN", {
    outcomeUnknown: true,
    retryable: false,
  });
}
