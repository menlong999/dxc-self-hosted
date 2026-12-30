export type WechatFailureLogger = (fields: {
  readonly protocol: "wechat-api";
  readonly operation: string;
  readonly httpStatus?: number | undefined;
  readonly requestId?: string;
  readonly responseVerified?: false;
  readonly requestFailure?: {
    readonly phase: "request" | "response-body" | "response-verification";
    readonly code: string;
    readonly timeoutMilliseconds: number;
    readonly errors: readonly {
      readonly type: string;
      readonly code?: number | string;
      readonly message: string;
    }[];
  };
  readonly provider: Readonly<Record<string, string | number>>;
}) => void;

export function redactDiagnosticMessage(value: string, secrets: readonly string[] = []): string {
  let result = value;
  for (const secret of secrets) {
    if (secret.length >= 4) result = result.replaceAll(secret, "[REDACTED]");
  }
  return result
    .replace(
      /(Unexpected token )[^,]*(, )["'][\s\S]*?["'](.*not valid JSON)/u,
      "$1[REDACTED]$2[REDACTED]$3",
    )
    .replace(
      /\b(cookie|set-cookie|ciphertext|iv|tag|nonce|signature|sessionid|csrf)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s;,]+)/giu,
      "$1=[REDACTED]",
    )
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/gu, "[REDACTED]")
    .replace(/(?:https?|weixin):\/\/[^\s<>"']+/giu, "[REDACTED_URL]")
    .replace(/\b(?:[a-z0-9_%-]+=[^\s&;]+&)+[a-z0-9_%-]+=[^\s&;]+/giu, "[REDACTED_QUERY]")
    .replace(
      /\b((?:[a-z0-9]+[_-])*(?:token|ticket|secret|signature|password|openid|unionid|appid|mchid|mch_id|code_url|auth_code|pre_auth_code|contract_id|state))["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/giu,
      "$1=[REDACTED]",
    )
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/\bwx[a-z0-9]{16}\b/giu, "[REDACTED_APPID]")
    .replace(/\b[A-Za-z0-9_+/=-]{24,}\b/gu, "[REDACTED_VALUE]")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

function requestIdentifier(value: string | null | undefined): { requestId?: string } {
  return value && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value) ? { requestId: value } : {};
}

export function logWechatRequestFailure(
  log: WechatFailureLogger | undefined,
  input: {
    readonly url: URL;

    readonly phase: NonNullable<Parameters<WechatFailureLogger>[0]["requestFailure"]>["phase"];
    readonly code: string;
    readonly error: unknown;
    readonly timeoutMilliseconds: number;
    readonly response?: Response;
    readonly sensitiveValues?: readonly string[];
  },
): void {
  if (log === undefined) return;
  try {
    const sensitiveValues = [...input.url.searchParams.values(), ...(input.sensitiveValues ?? [])];
    const error = input.error;
    const errors = [error, ...(error instanceof Error ? [error.cause] : [])].flatMap((entry) => {
      if (!(entry instanceof Error)) return [];
      const code: unknown = "code" in entry ? entry.code : undefined;
      return [
        {
          type: /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(entry.name) ? entry.name : "Error",
          ...(typeof code === "number" ||
          (typeof code === "string" && /^[A-Z0-9_-]{1,48}$/u.test(code))
            ? { code }
            : {}),
          message: redactDiagnosticMessage(entry.message, sensitiveValues),
        },
      ];
    });
    log({
      protocol: "wechat-api",
      operation: input.url.pathname,

      httpStatus: input.response?.status,
      ...requestIdentifier(input.response?.headers.get("request-id")),
      provider: {},
      requestFailure: {
        code: input.code,
        errors,
        phase: input.phase,
        timeoutMilliseconds: input.timeoutMilliseconds,
      },
    });
  } catch {
    // Diagnostics must not change the outcome of the request.
  }
}

export function logWechatFailure(
  log: WechatFailureLogger | undefined,
  protocol: Parameters<WechatFailureLogger>[0]["protocol"],
  operation: string,
  payload: unknown,
  httpStatus?: number,
  secrets: readonly string[] = [],
  requestId?: string | null,
): void {
  if (log === undefined || typeof payload !== "object" || payload === null) return;
  const fields = payload as Record<string, unknown>;
  const provider: Record<string, string | number> = {};
  const codes = ["errcode"];
  const messages = ["errmsg"];
  if (fields["errcode"] === 0) return;
  for (const key of codes) {
    const value = fields[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) provider[key] = value;
    if (typeof value === "string" && /^[A-Z0-9_-]{1,128}$/iu.test(value)) provider[key] = value;
  }
  for (const key of messages) {
    const value = fields[key];
    if (typeof value === "string") provider[key] = redactDiagnosticMessage(value, secrets);
  }
  if (Object.keys(provider).length > 0) {
    try {
      log({
        protocol,
        operation,
        httpStatus,
        provider,
        ...requestIdentifier(requestId),
      });
    } catch {
      // Diagnostics must not affect an already received response.
    }
  }
}
