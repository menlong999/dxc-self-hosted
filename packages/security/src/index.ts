import pino, {
  type DestinationStream,
  type LevelWithSilent,
  type Logger,
  type LoggerOptions,
} from "pino";

export {
  createDeviceProofMessage,
  createDeviceRefreshEnrollmentMessage,
  createDeviceSessionRefreshMessage,
  DeviceProofError,
  devicePublicKeyFingerprint,
  generateDeviceKeyPair,
  normalizeDevicePublicKeyPem,
  signDeviceProof,
  verifyDeviceProof,
  type DeviceProofMessageInput,
  type DeviceRefreshEnrollmentMessageInput,
  type DeviceSessionRefreshMessageInput,
  type GeneratedDeviceKeyPair,
} from "./device-proof.js";

export const REDACTED_VALUE = "[REDACTED]";

export const LOG_REDACTION_PATHS = Object.freeze([
  "authorization",
  "cookie",
  "password",
  "token",
  "headers.authorization",
  "headers.cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  "req.url",
  "res.headers.set-cookie",
  "url",
]);

const SENSITIVE_KEY_NAMES = new Set([
  "accesstoken",
  "aeskey",
  "aeskeybase64",
  "agentconversation",
  "appid",
  "appsecret",
  "articlebody",
  "authorization",
  "authorizationcode",
  "authorizerappid",
  "callbackbody",
  "componentappid",
  "componentverifyticket",
  "content",
  "cookie",
  "credential",
  "digest",
  "encodingaeskey",
  "localpath",
  "markdown",
  "mongodburi",
  "msgsignature",
  "nonce",
  "password",
  "paymentbody",
  "preauthcode",
  "presignedurl",
  "privatekey",
  "privatekeypem",
  "refreshtoken",
  "secret",
  "signature",
  "signedurl",
  "state",
  "summary",
  "symmetrickey",
  "symmetrickeybase64",
  "token",
]);

function normalizedKey(key: string): string {
  return key.replaceAll(/[-_.]/gu, "").toLowerCase();
}

function shouldRedactKey(key: string): boolean {
  const normalized = normalizedKey(key);

  return (
    SENSITIVE_KEY_NAMES.has(normalized) ||
    normalized.endsWith("aeskey") ||
    normalized.endsWith("aeskeybase64") ||
    normalized.endsWith("password") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("privatekeypem") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("symmetrickey") ||
    normalized.endsWith("symmetrickeybase64") ||
    normalized.endsWith("token")
  );
}

export function sanitizeLogString(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/giu,
      REDACTED_VALUE,
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, `Bearer ${REDACTED_VALUE}`)
    .replace(/(mongodb(?:\+srv)?:\/\/)[^:\s/@]+:[^@\s/]+@/giu, `$1${REDACTED_VALUE}@`)
    .replace(
      /\bhttps?:\/\/[^\s"'<>]*(?:X-Amz-Signature|X-Goog-Signature|Signature)=[^\s"'<>]*/giu,
      "[REDACTED_URL]",
    )
    .replace(
      /\b(token|secret|password|api[_-]?key|authorization)=([^\s,;]+)/giu,
      `$1=${REDACTED_VALUE}`,
    )
    .replace(
      /\b(auth_code|authorization_code|component_access_token|component_verify_ticket|msg_signature|nonce|pre_auth_code|state)=([^&\s,;]+)/giu,
      `$1=${REDACTED_VALUE}`,
    )
    .replace(/\/(?:Users|home)\/[^\s"',)]+/gu, "[LOCAL_PATH]")
    .replace(/\b[A-Za-z]:\\(?:Users\\)?[^\s"',)]+/gu, "[LOCAL_PATH]");
}

export function sanitizeLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return sanitizeLogString(value);
  }

  if (
    value === null ||
    typeof value === "undefined" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return value;
  }

  if (value instanceof Error) {
    return {
      type: value.name,
      message: sanitizeLogString(value.message),
      ...(value.stack === undefined ? {} : { stack: sanitizeLogString(value.stack) }),
    };
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return `[BINARY:${value.byteLength}]`;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[CIRCULAR]";
    }
    seen.add(value);
    const sanitized = value.map((item) => sanitizeLogValue(item, seen));
    seen.delete(value);
    return sanitized;
  }

  if (typeof value !== "object") {
    return REDACTED_VALUE;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }

  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    sanitized[key] = shouldRedactKey(key) ? REDACTED_VALUE : sanitizeLogValue(entry, seen);
  }

  seen.delete(value);
  return sanitized;
}

export interface CreateLoggerOptions {
  readonly destination?: DestinationStream;
  readonly level: LevelWithSilent;
  readonly name: string;
}

export type DxcLogger = Logger;

export function createLogger(options: CreateLoggerOptions): Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level,
    name: options.name,
    redact: {
      censor: REDACTED_VALUE,
      paths: [...LOG_REDACTION_PATHS],
    },
    hooks: {
      logMethod(arguments_, method) {
        const sanitizedArguments = arguments_.map((argument) => sanitizeLogValue(argument)) as [
          unknown,
          string?,
          ...unknown[],
        ];
        method.apply(this, sanitizedArguments);
      },
    },
  };

  return options.destination === undefined
    ? pino(loggerOptions)
    : pino(loggerOptions, options.destination);
}
