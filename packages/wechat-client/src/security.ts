import { randomBytes } from "node:crypto";
import { z } from "zod";

import { WechatClientError, type WechatClientErrorCode } from "./errors.js";
import {
  logWechatRequestFailure,
  logWechatFailure,
  type WechatFailureLogger,
} from "./diagnostics.js";
import { wechatApiErrorResponseSchema } from "./schemas.js";
export const DEFAULT_UPLOAD_TIMEOUT_MILLISECONDS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const multipartFileSchema = z
  .object({
    contentType: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u),
    fieldName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    filename: z
      .string()
      .min(1)
      .max(255)
      .refine((value) => !/[\r\n"]/u.test(value)),
  })
  .strict();

export interface WechatApiSecurityDependencies {
  readonly fetch?: typeof fetch;
  readonly onFailure?: WechatFailureLogger;
  readonly now?: () => Date;
  readonly randomBytes?: (size: number) => Buffer;
}

export interface PlainJsonPostInput<T> {
  readonly body: Readonly<Record<string, unknown>>;
  readonly responseSchema: z.ZodType<T>;
  readonly url: URL | string;
}

export interface PlainMultipartFile {
  readonly contentType: string;
  readonly data: Uint8Array;
  readonly fieldName: string;
  readonly filename: string;
}

export interface PlainMultipartPostInput<T> {
  readonly file: PlainMultipartFile;
  readonly responseSchema: z.ZodType<T>;
  readonly url: URL | string;
}

function fullUrlWithoutQuery(input: URL | string): {
  readonly requestUrl: URL;
  readonly value: string;
} {
  let requestUrl: URL;
  try {
    requestUrl = input instanceof URL ? new URL(input) : new URL(input);
  } catch {
    throw new WechatClientError("WECHAT_REQUEST_INVALID");
  }
  if (
    requestUrl.origin !== "https://api.weixin.qq.com" ||
    requestUrl.username ||
    requestUrl.password
  ) {
    throw new WechatClientError("WECHAT_REQUEST_INVALID");
  }
  requestUrl.hash = "";
  return {
    requestUrl,
    value: `${requestUrl.origin}${requestUrl.pathname}`,
  };
}

function safeJsonStringify(value: unknown): string {
  try {
    const result = JSON.stringify(value);
    if (result === undefined) {
      throw new Error("not-json");
    }
    return result;
  } catch {
    throw new WechatClientError("WECHAT_REQUEST_INVALID");
  }
}

function parseJsonObject(rawBody: Buffer): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(rawBody.toString("utf8")) as unknown;
  } catch {
    throw new WechatClientError("WECHAT_RESPONSE_INVALID");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WechatClientError("WECHAT_RESPONSE_INVALID");
  }
  return value as Readonly<Record<string, unknown>>;
}

function parseWithSchema<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new WechatClientError("WECHAT_RESPONSE_INVALID");
  }
  return result.data;
}

function multipartBody(file: PlainMultipartFile, boundary: string): Buffer {
  const metadata = multipartFileSchema.safeParse({
    contentType: file.contentType,
    fieldName: file.fieldName,
    filename: file.filename,
  });
  if (!metadata.success || file.data.byteLength === 0) {
    throw new WechatClientError("WECHAT_REQUEST_INVALID");
  }

  return Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${metadata.data.fieldName}"; filename="${metadata.data.filename}"\r\nContent-Type: ${metadata.data.contentType}\r\n\r\n`,
      "utf8",
    ),
    Buffer.from(file.data),
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  ]);
}

function uploadNetworkError(
  error: unknown,
  signal: AbortSignal,
  httpStatus?: number,
): WechatClientError {
  function classify(): WechatClientErrorCode {
    if (signal.aborted) return "WECHAT_UPLOAD_DEADLINE_EXCEEDED";
    // Node fetch wraps socket and DNS errors in TypeError.cause.
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    const code =
      typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    switch (code) {
      case "UND_ERR_CONNECT_TIMEOUT":
        return "WECHAT_UPLOAD_CONNECT_TIMEOUT";
      case "ENOTFOUND":
      case "EAI_AGAIN":
        return "WECHAT_UPLOAD_DNS_FAILED";
      case "ECONNREFUSED":
        return "WECHAT_UPLOAD_CONNECTION_REFUSED";
      case "ECONNRESET":
      case "EPIPE":
      case "UND_ERR_SOCKET":
        return "WECHAT_UPLOAD_CONNECTION_RESET";
      case "UND_ERR_HEADERS_TIMEOUT":
      case "UND_ERR_BODY_TIMEOUT":
        return "WECHAT_UPLOAD_RESPONSE_TIMEOUT";
      case "CERT_HAS_EXPIRED":
      case "ERR_TLS_CERT_ALTNAME_INVALID":
      case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      case "SELF_SIGNED_CERT_IN_CHAIN":
      case "DEPTH_ZERO_SELF_SIGNED_CERT":
        return "WECHAT_UPLOAD_TLS_FAILED";
      default:
        return httpStatus === undefined
          ? "WECHAT_NETWORK_ERROR"
          : "WECHAT_UPLOAD_RESPONSE_READ_FAILED";
    }
  }
  return new WechatClientError(classify(), httpStatus === undefined ? {} : { httpStatus });
}

function requestStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(requestStrings);
}

export class WechatApiSecurityTransport {
  readonly #plainAppId: string;
  readonly #plainTimeoutMilliseconds: number;
  readonly #fetch: typeof fetch;
  readonly #uploadTimeoutMilliseconds: number;
  readonly #randomBytes: (size: number) => Buffer;
  readonly #onFailure: WechatFailureLogger | undefined;

  constructor(
    config: { readonly directAppId: string },
    dependencies: WechatApiSecurityDependencies = {},
  ) {
    this.#plainAppId = config.directAppId;
    this.#plainTimeoutMilliseconds = 10_000;
    this.#uploadTimeoutMilliseconds = DEFAULT_UPLOAD_TIMEOUT_MILLISECONDS;
    this.#fetch = dependencies.fetch ?? fetch;
    this.#randomBytes = dependencies.randomBytes ?? randomBytes;
    this.#onFailure = dependencies.onFailure;
  }
  get appId(): string {
    return this.#plainAppId;
  }

  async postPlainJson<T>(input: PlainJsonPostInput<T>): Promise<T> {
    const { requestUrl } = fullUrlWithoutQuery(input.url);
    const rawBody = Buffer.from(safeJsonStringify(input.body), "utf8");
    let response: Response;
    try {
      response = await this.#fetch(requestUrl, {
        body: rawBody,
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.#plainTimeoutMilliseconds),
      });
    } catch (error) {
      logWechatRequestFailure(this.#onFailure, {
        url: requestUrl,
        phase: "request",
        code: "WECHAT_NETWORK_ERROR",
        timeoutMilliseconds: this.#plainTimeoutMilliseconds,
        error,
        sensitiveValues: requestStrings(input.body),
      });
      throw new WechatClientError("WECHAT_NETWORK_ERROR", {
        retryable: true,
      });
    }
    const decoded = parseJsonObject(await this.#readBody(response, requestUrl));
    this.#logFailure(requestUrl, decoded, response, input.body);
    const providerCode = decoded["errcode"];
    if (typeof providerCode === "number" && Number.isInteger(providerCode) && providerCode !== 0) {
      throw new WechatClientError("WECHAT_API_REJECTED", {
        httpStatus: response.status,
        wechatErrorCode: providerCode,
      });
    }
    if (!response.ok)
      throw new WechatClientError("WECHAT_RESPONSE_INVALID", { httpStatus: response.status });
    return parseWithSchema(input.responseSchema, decoded);
  }

  async postPlainMultipart<T>(input: PlainMultipartPostInput<T>): Promise<T> {
    const { requestUrl } = fullUrlWithoutQuery(input.url);
    const boundary = `dxc-${this.#randomBytes(18).toString("hex")}`;
    const rawBody = multipartBody(input.file, boundary);
    const signal = AbortSignal.timeout(this.#uploadTimeoutMilliseconds);
    let response: Response;
    try {
      response = await this.#fetch(requestUrl, {
        body: rawBody,
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        method: "POST",
        redirect: "error",
        signal,
      });
    } catch (error) {
      const failure = uploadNetworkError(error, signal);
      logWechatRequestFailure(this.#onFailure, {
        url: requestUrl,
        phase: "request",
        code: failure.code,
        timeoutMilliseconds: this.#uploadTimeoutMilliseconds,
        error,
        sensitiveValues: [input.file.filename],
      });
      throw failure;
    }
    const body = await this.#readBody(response, requestUrl, signal);
    const httpStatus = response.status;
    try {
      const decoded = parseJsonObject(body);
      this.#logFailure(requestUrl, decoded, response);
      const rejection = wechatApiErrorResponseSchema.safeParse(decoded);
      if (rejection.success && rejection.data.errcode !== 0) {
        throw new WechatClientError("WECHAT_API_REJECTED", {
          httpStatus,
          wechatErrorCode: rejection.data.errcode,
        });
      }
      if (response.ok) return parseWithSchema(input.responseSchema, decoded);
    } catch (error) {
      if (error instanceof WechatClientError && error.code === "WECHAT_API_REJECTED") throw error;
      if (response.ok) throw new WechatClientError("WECHAT_RESPONSE_INVALID", { httpStatus });
    }
    throw new WechatClientError("WECHAT_UPLOAD_HTTP_ERROR", { httpStatus });
  }

  #logFailure(
    url: URL,
    payload: unknown,
    response: Response,
    requestBody: Readonly<Record<string, unknown>> = {},
  ): void {
    if (this.#onFailure === undefined) return;
    logWechatFailure(
      this.#onFailure,
      "wechat-api",
      url.pathname,
      payload,
      response.status,
      [this.#plainAppId, ...url.searchParams.values(), ...requestStrings(requestBody)],
      response.headers.get("request-id"),
    );
  }

  async #readBody(
    response: Response,
    requestUrl: URL,
    uploadSignal?: AbortSignal,
  ): Promise<Buffer> {
    let rawBody: Buffer;
    try {
      rawBody = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const failure =
        uploadSignal === undefined
          ? new WechatClientError("WECHAT_RESPONSE_INVALID")
          : uploadNetworkError(error, uploadSignal, response.status);
      logWechatRequestFailure(this.#onFailure, {
        url: requestUrl,
        phase: "response-body",
        code: failure.code,
        timeoutMilliseconds:
          uploadSignal === undefined
            ? this.#plainTimeoutMilliseconds
            : this.#uploadTimeoutMilliseconds,
        error,
        response,
      });
      throw failure;
    }
    if (rawBody.byteLength > MAX_RESPONSE_BYTES) {
      throw new WechatClientError("WECHAT_RESPONSE_INVALID");
    }
    return rawBody;
  }
}
