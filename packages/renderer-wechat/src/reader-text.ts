import type { Marked, Token, Tokens } from "marked";

// Marked concatenates callback results, including undefined, into one array.
// Discard results one block at a time so a long article never copies all preceding blocks.
export function visitArticleBlocks(
  marked: Marked,
  tokens: readonly Token[],
  visit: (token: Token) => void,
): void {
  for (const block of tokens) void marked.walkTokens([block], visit);
}

const MANUAL_REFERENCE_HEADINGS = new Set(["官方资料", "参考资料", "参考链接"]);
const GENERATED_HTML_ENTITY = /&(?:amp|apos|gt|lt|nbsp|quot|#39);/gu;
const GENERATED_HTML_ENTITIES = new Map<string, string>([
  ["&amp;", "&"],
  ["&apos;", "'"],
  ["&gt;", ">"],
  ["&lt;", "<"],
  ["&nbsp;", "\u00a0"],
  ["&quot;", '"'],
  ["&#39;", "'"],
]);

function tokenProperty(token: Token, property: string): unknown {
  return (token as Readonly<Record<string, unknown>>)[property];
}

export function isWechatHeadingToken(token: Token): token is Tokens.Heading {
  return (
    token.type === "heading" &&
    typeof tokenProperty(token, "depth") === "number" &&
    Array.isArray(tokenProperty(token, "tokens"))
  );
}

export function isExternalHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function plainWechatTokenText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if ("tokens" in token && Array.isArray(token.tokens)) {
        return plainWechatTokenText(token.tokens);
      }
      return "text" in token && typeof token.text === "string" ? token.text : "";
    })
    .join("")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

export function stripObsidianCalloutMarkers(markdown: string): string {
  return markdown.replace(/^>\s*\[![^\]]+\][-+]?\s?[^\n]*$/gmu, ">");
}

export function withoutManualWechatReferences(tokens: readonly Token[]): Token[] {
  const referenceIndex = tokens.findIndex(
    (token) =>
      isWechatHeadingToken(token) &&
      token.depth === 2 &&
      MANUAL_REFERENCE_HEADINGS.has(plainWechatTokenText(token.tokens)),
  );
  return referenceIndex < 0 ? [...tokens] : tokens.slice(0, referenceIndex);
}

export function hasManualWechatReferences(tokens: readonly Token[]): boolean {
  return withoutManualWechatReferences(tokens).length !== tokens.length;
}

function decodeGeneratedHtmlOnce(value: string): string {
  return value.replace(
    GENERATED_HTML_ENTITY,
    (entity) => GENERATED_HTML_ENTITIES.get(entity) ?? entity,
  );
}

/** Extracts browser-visible text from HTML produced by the trusted WeChat renderer. */
export function readerVisibleTextFromWechatHtml(html: string): string {
  const withImageAltText = html.replace(/<img\b(?<attributes>[^>]*)>/giu, (_image, attributes) => {
    if (typeof attributes !== "string") {
      return "";
    }
    const alt = /\balt="(?<value>[^"]*)"/iu.exec(attributes)?.groups?.["value"];
    return alt ?? "";
  });
  const withoutTags = withImageAltText.replace(/<[^>]*>/gu, "\n");
  return decodeGeneratedHtmlOnce(withoutTags);
}
