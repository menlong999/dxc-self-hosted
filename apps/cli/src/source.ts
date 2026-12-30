import { createHash } from "node:crypto";
import { lookup as systemLookup } from "node:dns/promises";
import { isIP } from "node:net";

import {
  sourceFetchResultSchema,
  type SourceFetchData,
  type SourceFetchResult,
} from "@dxc/contracts";
import { XMLParser } from "fast-xml-parser";

const MAXIMUM_API_BYTES = 1024 * 1024;
const MAXIMUM_HTML_BYTES = 1024 * 1024;
const MAXIMUM_RSS_BYTES = 2 * 1024 * 1024;
const MAXIMUM_REDIRECTS = 3;
const MAXIMUM_RSS_ITEMS = 100;

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SourceLookupResult {
  readonly address: string;
  readonly family: number;
}

export type SourceLookup = (
  hostname: string,
  options: { readonly all: true; readonly verbatim: true },
) => Promise<readonly SourceLookupResult[]>;

export interface SourceCliDependencies {
  readonly fetch?: FetchLike;
  readonly lookup?: SourceLookup;
  readonly now?: () => Date;
}

interface RetrievedSource {
  readonly body: Buffer;
  readonly finalUrl: URL;
  readonly mediaType: string;
  readonly sourceUrl: URL;
}

export class SourceCliError extends Error {
  constructor(
    readonly code:
      | "DXC_SOURCE_AUTH_MISSING"
      | "DXC_SOURCE_CONTENT_INVALID"
      | "DXC_SOURCE_FETCH_FAILED"
      | "DXC_SOURCE_REDIRECT_LIMIT"
      | "DXC_SOURCE_RESPONSE_TOO_LARGE"
      | "DXC_SOURCE_URL_BLOCKED"
      | "DXC_SOURCE_URL_INVALID",
    message: string,
    readonly recovery?: string,
  ) {
    super(message);
    this.name = "SourceCliError";
  }
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function bounded(value: string, maximum: number): string {
  return value.trim().replaceAll(/\s+/gu, " ").slice(0, maximum).trim();
}

function contentHash(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function htmlDecode(value: string): string {
  return value
    .replaceAll(/&nbsp;/giu, " ")
    .replaceAll(/&amp;/giu, "&")
    .replaceAll(/&quot;/giu, '"')
    .replaceAll(/&#39;|&apos;/giu, "'")
    .replaceAll(/&lt;/giu, "<")
    .replaceAll(/&gt;/giu, ">")
    .replaceAll(/&#(\d+);/gu, (_match, digits: string) => {
      const codePoint = Number(digits);
      return Number.isSafeInteger(codePoint) ? String.fromCodePoint(codePoint) : "";
    });
}

function htmlText(value: string): string {
  return bounded(
    htmlDecode(
      value
        .replaceAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, " ")
        .replaceAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, " ")
        .replaceAll(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu, " ")
        .replaceAll(/<template\b[^>]*>[\s\S]*?<\/template\s*>/giu, " ")
        .replaceAll(/<[^>]+>/gu, " "),
    ),
    12_000,
  );
}

function isPrivateIpv4(address: string): boolean {
  const values = address.split(".").map((value) => Number(value));
  if (
    values.length !== 4 ||
    values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    return true;
  }
  const [first, second] = values as [number, number, number, number];
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19))
  );
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  return (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("::ffff:") ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  );
}

function isBlockedAddress(address: string, family: number): boolean {
  if (family === 4) {
    return isPrivateIpv4(address);
  }
  if (family === 6) {
    return isPrivateIpv6(address);
  }
  return true;
}

function parseRemoteUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SourceCliError("DXC_SOURCE_URL_INVALID", "来源地址必须是有效的 HTTP(S) URL。");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.hostname.length === 0
  ) {
    throw new SourceCliError("DXC_SOURCE_URL_INVALID", "来源地址只能是无凭据的 HTTP(S) URL。");
  }
  return parsed;
}

function optionalString(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" ? bounded(value, maximum) || undefined : undefined;
}

function parsePublishedAt(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function itemLink(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  const object = objectValue(value);
  return object === undefined ? undefined : optionalString(object["@_href"], 2_000);
}

function parseFeedItems(
  source: string,
  limit: number,
  baseUrl: URL,
): SourceFetchData & { readonly kind: "rss" } {
  let document: Record<string, unknown>;
  try {
    const parsed: unknown = new XMLParser({
      attributeNamePrefix: "@_",
      ignoreAttributes: false,
      parseTagValue: true,
      processEntities: false,
      trimValues: true,
    }).parse(source);
    document = objectValue(parsed) ?? {};
  } catch {
    throw new SourceCliError("DXC_SOURCE_CONTENT_INVALID", "RSS/Atom 内容无法解析。");
  }

  const rssChannel = objectValue(objectValue(document["rss"])?.["channel"]);
  const atomFeed = objectValue(document["feed"]);
  const rawItems =
    rssChannel === undefined ? asArray(atomFeed?.["entry"]) : asArray(rssChannel["item"]);
  if (rawItems.length === 0) {
    throw new SourceCliError("DXC_SOURCE_CONTENT_INVALID", "来源没有可识别的 RSS/Atom 条目。");
  }

  const items = rawItems.slice(0, limit).map((rawItem, index) => {
    const item = objectValue(rawItem) ?? {};
    const title = optionalString(item["title"], 500) ?? "无标题";
    const url = itemLink(item["link"]);
    const summary =
      optionalString(item["description"], 2_000) ??
      optionalString(item["summary"], 2_000) ??
      optionalString(item["content"], 2_000);
    const identifier =
      optionalString(item["guid"], 256) ??
      optionalString(item["id"], 256) ??
      url ??
      contentHash(Buffer.from(`${title}:${index}`, "utf8"));
    let parsedUrl: string | undefined;
    if (url !== undefined) {
      try {
        parsedUrl = parseRemoteUrl(new URL(url, baseUrl).toString()).toString();
      } catch {
        parsedUrl = undefined;
      }
    }
    return {
      id: identifier,
      ...(parsePublishedAt(item["pubDate"]) === undefined &&
      parsePublishedAt(item["updated"]) === undefined
        ? {}
        : { publishedAt: parsePublishedAt(item["pubDate"]) ?? parsePublishedAt(item["updated"]) }),
      ...(summary === undefined ? {} : { summary: htmlText(summary) || summary }),
      title: htmlText(title) || title,
      ...(parsedUrl === undefined ? {} : { url: parsedUrl }),
    };
  });

  return {
    capture: {
      capturedAt: "",
      contentHash: "",
      dataTransit: "local-only",
      executionLocation: "local-device",
      extractor: "rss-atom@1",
      finalUrl: "https://placeholder.invalid/",
      mediaType: "application/xml",
      sourceUrl: "https://placeholder.invalid/",
    },
    items,
    kind: "rss",
  };
}

function parseCanonicalUrl(source: string, finalUrl: URL): string | undefined {
  const match =
    /<link\b[^>]*\brel\s*=\s*["']?canonical["']?[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/iu.exec(
      source,
    );
  if (match?.[1] === undefined) {
    return undefined;
  }
  try {
    const canonical = parseRemoteUrl(new URL(htmlDecode(match[1]), finalUrl).toString());
    return canonical.origin === finalUrl.origin ? canonical.toString() : undefined;
  } catch {
    return undefined;
  }
}

function parseHtmlDocument(
  source: string,
  finalUrl: URL,
): SourceFetchData & { readonly kind: "html" } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(source);
  const title = titleMatch?.[1] === undefined ? "未命名公开页面" : htmlText(titleMatch[1]);
  const excerpt = htmlText(source);
  if (excerpt.length === 0) {
    throw new SourceCliError("DXC_SOURCE_CONTENT_INVALID", "公开页面没有可提取的文本内容。");
  }
  const canonicalUrl = parseCanonicalUrl(source, finalUrl);
  return {
    capture: {
      capturedAt: "",
      contentHash: "",
      dataTransit: "local-only",
      executionLocation: "local-device",
      extractor: "public-html@1",
      finalUrl: "https://placeholder.invalid/",
      mediaType: "text/html",
      sourceUrl: "https://placeholder.invalid/",
    },
    document: {
      ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
      excerpt,
      title: title || "未命名公开页面",
    },
    kind: "html",
  };
}

function parseHeaderEnvironment(
  values: readonly string[],
): readonly { readonly header: string; readonly environment: string }[] {
  return values.map((value) => {
    const [header, environment, ...rest] = value.split("=");
    if (
      header === undefined ||
      environment === undefined ||
      rest.length > 0 ||
      !/^[A-Za-z0-9-]+$/u.test(header) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(environment)
    ) {
      throw new SourceCliError(
        "DXC_SOURCE_CONTENT_INVALID",
        "--header-env 必须使用 Header=ENVIRONMENT 的形式。",
      );
    }
    return { header, environment };
  });
}

async function readBody(response: Response, maximumBytes: number): Promise<Buffer> {
  if (response.body === null) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        return Buffer.concat(chunks);
      }
      total += chunk.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new SourceCliError(
          "DXC_SOURCE_RESPONSE_TOO_LARGE",
          `来源响应超过 ${maximumBytes} 字节上限。`,
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
}

export class SourceCli {
  readonly #fetch: FetchLike;
  readonly #lookup: SourceLookup;
  readonly #now: () => Date;

  constructor(dependencies: SourceCliDependencies = {}) {
    this.#fetch = dependencies.fetch ?? fetch;
    this.#lookup = dependencies.lookup ?? systemLookup;
    this.#now = dependencies.now ?? (() => new Date());
  }

  async fetchRss(url: string, limit: number): Promise<SourceFetchResult> {
    const source = await this.#retrieve(url, MAXIMUM_RSS_BYTES, {
      Accept:
        "application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
    });
    const data = parseFeedItems(
      source.body.toString("utf8"),
      Math.min(limit, MAXIMUM_RSS_ITEMS),
      source.finalUrl,
    );
    return this.#result(data, source);
  }

  async fetchApi(input: {
    readonly bearerEnvironment?: string;
    readonly headerEnvironments: readonly string[];
    readonly url: string;
  }): Promise<SourceFetchResult> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (input.bearerEnvironment !== undefined) {
      const token = process.env[input.bearerEnvironment];
      if (token === undefined || token.length === 0) {
        throw new SourceCliError(
          "DXC_SOURCE_AUTH_MISSING",
          `环境变量 ${input.bearerEnvironment} 未设置，无法读取 API。`,
        );
      }
      headers["Authorization"] = `Bearer ${token}`;
    }
    for (const binding of parseHeaderEnvironment(input.headerEnvironments)) {
      const value = process.env[binding.environment];
      if (value === undefined || value.length === 0) {
        throw new SourceCliError(
          "DXC_SOURCE_AUTH_MISSING",
          `环境变量 ${binding.environment} 未设置，无法读取 API。`,
        );
      }
      headers[binding.header] = value;
    }

    const source = await this.#retrieve(input.url, MAXIMUM_API_BYTES, headers);
    let payload: unknown;
    try {
      payload = JSON.parse(source.body.toString("utf8")) as unknown;
    } catch {
      throw new SourceCliError("DXC_SOURCE_CONTENT_INVALID", "HTTP API 没有返回有效 JSON。");
    }
    return this.#result(
      {
        capture: this.#capture(source, "http-api@1"),
        kind: "api",
        payload,
      },
      source,
    );
  }

  async fetchHtml(url: string): Promise<SourceFetchResult> {
    const source = await this.#retrieve(url, MAXIMUM_HTML_BYTES, {
      Accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
    });
    if (source.mediaType !== "text/html" && source.mediaType !== "application/xhtml+xml") {
      throw new SourceCliError("DXC_SOURCE_CONTENT_INVALID", "公开页面没有返回 HTML 内容。");
    }
    const data = parseHtmlDocument(source.body.toString("utf8"), source.finalUrl);
    return this.#result(data, source);
  }

  #capture(source: RetrievedSource, extractor: string): SourceFetchData["capture"] {
    return {
      capturedAt: this.#now().toISOString(),
      contentHash: contentHash(source.body),
      dataTransit: "local-only",
      executionLocation: "local-device",
      extractor,
      finalUrl: source.finalUrl.toString(),
      mediaType: source.mediaType || "application/octet-stream",
      sourceUrl: source.sourceUrl.toString(),
    };
  }

  #result(data: SourceFetchData, source: RetrievedSource): SourceFetchResult {
    const extractor =
      data.kind === "rss" ? "rss-atom@1" : data.kind === "api" ? "http-api@1" : "public-html@1";
    return sourceFetchResultSchema.parse({
      command: "source.fetch",
      data: { ...data, capture: this.#capture(source, extractor) },
      ok: true,
    });
  }

  async #assertPublicRemote(url: URL): Promise<void> {
    if (url.hostname.toLowerCase() === "localhost") {
      throw new SourceCliError(
        "DXC_SOURCE_URL_BLOCKED",
        `来源域名 ${url.hostname} 指向本机，已在请求前阻断。`,
        "不要绕过本机、私网或云元数据保护；若这是公开资料，请确认最终 HTTPS URL 和重定向目标，或由宿主受控浏览器读取后作为有来源记录的本地材料继续。",
      );
    }
    const literalAddress = url.hostname.replaceAll(/^\[|\]$/gu, "");
    const literalFamily = isIP(literalAddress);
    if (literalFamily !== 0 && isBlockedAddress(literalAddress, literalFamily)) {
      throw new SourceCliError(
        "DXC_SOURCE_URL_BLOCKED",
        `来源域名 ${url.hostname} 使用本机、私网或云元数据地址，已在请求前阻断。`,
        "不要绕过本机、私网或云元数据保护；若这是公开资料，请改用其公开 HTTPS 域名，或由宿主受控浏览器读取后作为有来源记录的本地材料继续。",
      );
    }
    const addresses = await this.#lookup(url.hostname, { all: true, verbatim: true }).catch(() => {
      throw new SourceCliError("DXC_SOURCE_FETCH_FAILED", "无法解析来源域名。");
    });
    if (
      addresses.length === 0 ||
      addresses.some((address) => isBlockedAddress(address.address, address.family))
    ) {
      throw new SourceCliError(
        "DXC_SOURCE_URL_BLOCKED",
        `来源域名 ${url.hostname} 的 DNS 结果包含本机、私网或云元数据地址，已在请求前阻断。`,
        "先核对该域名的公开 DNS 和重定向链；不要强制跳过校验。若宿主网络使用私有代理解析，请由受控浏览器读取并把有界内容作为有来源记录的本地材料继续。",
      );
    }
  }

  async #retrieve(
    sourceUrl: string,
    maximumBytes: number,
    headers: Record<string, string>,
  ): Promise<RetrievedSource> {
    const originalUrl = parseRemoteUrl(sourceUrl);
    let currentUrl = originalUrl;
    for (let redirectCount = 0; redirectCount <= MAXIMUM_REDIRECTS; redirectCount += 1) {
      await this.#assertPublicRemote(currentUrl);
      let response: Response;
      try {
        response = await this.#fetch(currentUrl, {
          headers: {
            ...headers,
            "User-Agent": "DxC-LocalResearch/0.1 (+https://deployx.ai)",
          },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        if (error instanceof SourceCliError) {
          throw error;
        }
        throw new SourceCliError("DXC_SOURCE_FETCH_FAILED", "来源请求失败，请稍后重试。");
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location === null) {
          throw new SourceCliError("DXC_SOURCE_FETCH_FAILED", "来源重定向没有提供目标地址。");
        }
        if (redirectCount === MAXIMUM_REDIRECTS) {
          throw new SourceCliError("DXC_SOURCE_REDIRECT_LIMIT", "来源重定向次数超过上限。");
        }
        currentUrl = parseRemoteUrl(new URL(location, currentUrl).toString());
        continue;
      }
      if (!response.ok) {
        throw new SourceCliError(
          "DXC_SOURCE_FETCH_FAILED",
          `来源请求失败，HTTP 状态为 ${response.status}。`,
        );
      }
      return {
        body: await readBody(response, maximumBytes),
        finalUrl: currentUrl,
        mediaType:
          response.headers.get("content-type")?.split(";")[0]?.trim() ?? "application/octet-stream",
        sourceUrl: originalUrl,
      };
    }
    throw new SourceCliError("DXC_SOURCE_REDIRECT_LIMIT", "来源重定向次数超过上限。");
  }
}
