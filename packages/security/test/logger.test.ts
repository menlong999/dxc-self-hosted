import { describe, expect, it } from "vitest";

import { createLogger, REDACTED_VALUE, sanitizeLogString } from "../src/index.js";

describe("structured log redaction", () => {
  it("redacts sensitive fields and sensitive value patterns", () => {
    const messages: string[] = [];
    const logger = createLogger({
      destination: {
        write(message: string) {
          messages.push(message);
        },
      },
      level: "info",
      name: "redaction-test",
    });

    logger.info(
      {
        articleBody: "private article body",
        authorization: "Bearer field-secret",
        nested: {
          apiAesKeyBase64: "api-aes-key-secret",
          authorizationCode: "authorization-code-secret",
          componentVerifyTicket: "component-ticket-secret",
          refreshToken: "nested-refresh-secret",
          rsaPrivateKeyPem: "private-key-secret",
          safe: "kept",
          signature: "device-proof-signature",
        },
        remote: "mongodb://dxc-user:mongodb-password@127.0.0.1:27017/dxc",
      },
      "token=message-secret from /Users/example/private/article.md",
    );

    const output = messages.join("");
    expect(output).toContain(REDACTED_VALUE);
    expect(output).toContain("kept");
    expect(output).not.toContain("private article body");
    expect(output).not.toContain("field-secret");
    expect(output).not.toContain("api-aes-key-secret");
    expect(output).not.toContain("nested-refresh-secret");
    expect(output).not.toContain("authorization-code-secret");
    expect(output).not.toContain("component-ticket-secret");
    expect(output).not.toContain("mongodb-password");
    expect(output).not.toContain("private-key-secret");
    expect(output).not.toContain("device-proof-signature");
    expect(output).not.toContain("message-secret");
    expect(output).not.toContain("/Users/example/private/article.md");
  });

  it("removes bearer values, pre-signed URLs, and local paths from strings", () => {
    const unsafe =
      "Bearer bearer-secret https://storage.invalid/a?X-Amz-Signature=url-secret C:\\Users\\example\\article.md /authorize/wechat/callback?state=callback-state&auth_code=authorization-code";
    const sanitized = sanitizeLogString(unsafe);

    expect(sanitized).not.toContain("bearer-secret");
    expect(sanitized).not.toContain("url-secret");
    expect(sanitized).not.toContain("C:\\Users\\example\\article.md");
    expect(sanitized).not.toContain("callback-state");
    expect(sanitized).not.toContain("authorization-code");
  });

  it("handles circular structured values without throwing", () => {
    const messages: string[] = [];
    const logger = createLogger({
      destination: {
        write(message: string) {
          messages.push(message);
        },
      },
      level: "info",
      name: "circular-test",
    });
    const circular: unknown[] = [];
    circular.push(circular);

    expect(() => logger.info({ circular }, "Circular value")).not.toThrow();
    expect(messages.join("")).toContain("[CIRCULAR]");
  });
});
