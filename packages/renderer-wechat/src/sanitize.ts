import sanitizeHtml from "sanitize-html";

const SAFE_STYLE_VALUE = /^(?!.*(?:expression|javascript|url\s*\())[-#(),.%\w\s]+$/iu;

const ALLOWED_STYLE_PROPERTIES = [
  "background",
  "border",
  "border-bottom",
  "border-left",
  "border-radius",
  "border-top",
  "box-shadow",
  "color",
  "display",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "height",
  "letter-spacing",
  "line-height",
  "margin",
  "max-width",
  "padding",
  "padding-left",
  "padding-bottom",
  "text-align",
  "text-decoration",
  "word-break",
] as const;

const allowedStyles = Object.fromEntries(
  ALLOWED_STYLE_PROPERTIES.map((property) => [property, [SAFE_STYLE_VALUE]]),
);

const ALLOWED_TAGS = [
  "section",
  "h1",
  "h2",
  "h3",
  "h4",
  "p",
  "blockquote",
  "ul",
  "ol",
  "li",
  "img",
  "strong",
  "span",
  "code",
  "br",
] as const;

const OUTGOING_ALLOWED_ATTRIBUTES = {
  "*": ["style"],
  img: ["src", "alt", "style"],
};

const READBACK_ALLOWED_ATTRIBUTES = {
  "*": ["style"],
  img: ["src", "data-src", "alt", "style"],
};

const BLOCK_LEVEL_TAGS = new Set([
  "section",
  "h1",
  "h2",
  "h3",
  "h4",
  "p",
  "blockquote",
  "ul",
  "ol",
  "li",
]);

const STYLE_SHORTHAND_COMPONENTS = new Map<string, ReadonlySet<string>>([
  ["border", new Set(["border-bottom", "border-left", "border-top"])],
  ["padding", new Set(["padding-bottom", "padding-left"])],
]);

export function sanitizeWechatHtml(value: string): string {
  return sanitizeHtml(value, {
    allowedTags: [...ALLOWED_TAGS],
    allowedAttributes: OUTGOING_ALLOWED_ATTRIBUTES,
    allowedSchemes: [],
    allowProtocolRelative: false,
    allowedStyles: {
      "*": allowedStyles,
    },
    disallowedTagsMode: "discard",
    enforceHtmlBoundary: true,
    parseStyleAttributes: true,
  });
}

function canonicalizeReadbackTag(
  tagName: string,
  attributes: Record<string, string>,
  imageSource: (value: string) => string = canonicalImageSource,
): { readonly attribs: Record<string, string>; readonly tagName: string } {
  const normalized = { ...attributes };
  if (tagName.toLowerCase() === "img" && normalized["data-src"] !== undefined) {
    normalized["src"] = normalized["data-src"];
    delete normalized["data-src"];
  }
  if (tagName.toLowerCase() === "img" && normalized["src"] !== undefined) {
    normalized["src"] = imageSource(normalized["src"]);
  }
  return {
    attribs: Object.fromEntries(
      Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right)),
    ),
    tagName,
  };
}

function canonicalImageSource(value: string): string {
  try {
    const url = new URL(value.replaceAll("&amp;", "&"));
    const identity = stableTencentWechatImageIdentity(url);
    if (identity !== undefined) {
      return `https://${identity}`;
    }
    url.hash = "";
    url.search = "";
    return url.toString();
  } catch {
    return value.trim();
  }
}

interface TencentWechatImageReference {
  readonly host: string;
  readonly namespace: string;
  readonly token: string;
}

function tencentWechatImageReference(url: URL): TencentWechatImageReference | undefined {
  const host = url.hostname.toLowerCase();
  if (host !== "mmbiz.qpic.cn") {
    return undefined;
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  const [namespace, token] = segments;
  if (segments.length !== 3 || namespace === undefined || token === undefined) {
    return undefined;
  }
  return { host, namespace: namespace.toLowerCase(), token };
}

/**
 * WeChat can change the region/format namespace and rendition while preserving
 * the underlying inline-image token. Only the exact host and token identify the asset.
 */
function stableTencentWechatImageIdentity(url: URL): string | undefined {
  const reference = tencentWechatImageReference(url);
  return reference === undefined ? undefined : `${reference.host}/${reference.token}`;
}

function legacyTencentWechatImageIdentity(url: URL): string | undefined {
  const reference = tencentWechatImageReference(url);
  return reference === undefined
    ? undefined
    : `${reference.host}/${reference.namespace}/${reference.token}`;
}

function legacyTencentOriginalImageSource(value: string): string {
  try {
    const url = new URL(value.replaceAll("&amp;", "&"));
    const identity = legacyTencentWechatImageIdentity(url);
    if (identity !== undefined) {
      return `http://${identity}/0`;
    }
    url.hash = "";
    url.search = "";
    return url.toString();
  } catch {
    return value.trim();
  }
}

function canonicalStyle(value: string): string {
  const declarations = value
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.length > 0)
    .map((declaration) => {
      const separator = declaration.indexOf(":");
      if (separator < 1) {
        return { canonical: declaration, property: undefined };
      }
      const property = declaration.slice(0, separator).trim().toLowerCase();
      const styleValue = declaration
        .slice(separator + 1)
        .trim()
        .replaceAll(/\s+/gu, " ");
      return { canonical: `${property}:${styleValue}`, property };
    });
  const properties = declarations
    .map((declaration) => declaration.property)
    .filter((property): property is string => property !== undefined);
  const propertySet = new Set(properties);
  const hasDuplicate = propertySet.size !== properties.length;
  const hasShorthandConflict = [...STYLE_SHORTHAND_COMPONENTS].some(
    ([shorthand, components]) =>
      propertySet.has(shorthand) && [...components].some((component) => propertySet.has(component)),
  );
  const hasInvalidDeclaration = declarations.some(
    (declaration) => declaration.property === undefined,
  );
  const ordered =
    hasDuplicate || hasShorthandConflict || hasInvalidDeclaration
      ? declarations
      : [...declarations].sort((left, right) => left.canonical.localeCompare(right.canonical));
  return ordered.map((declaration) => declaration.canonical).join(";");
}

function canonicalizeInterTagWhitespace(value: string): string {
  return value.replaceAll(
    /(<\/?([a-z][a-z0-9]*)(?:\s[^>]*)?>)([ \t\r\n\f]+)(?=<\/?([a-z][a-z0-9]*)(?:\s[^>]*)?>)/giu,
    (_match, leftTag: string, leftName: string, _whitespace: string, rightName: string) =>
      `${leftTag}${BLOCK_LEVEL_TAGS.has(leftName.toLowerCase()) || BLOCK_LEVEL_TAGS.has(rightName.toLowerCase()) ? "" : " "}`,
  );
}

/**
 * Canonical form used only for WeChat draft read-back verification.
 *
 * It ignores attribute ordering, known host-only attributes and non-conflicting CSS declaration
 * ordering while preserving cascade-sensitive declaration order, visible whitespace, element
 * hierarchy, image sources, alt text and every allowed style value. This intentionally remains
 * stricter than visual equivalence.
 */
function canonicalizeWechatHtmlWith(
  value: string,
  imageSource: (source: string) => string,
): string {
  const sanitized = sanitizeHtml(value, {
    allowedTags: [...ALLOWED_TAGS],
    allowedAttributes: READBACK_ALLOWED_ATTRIBUTES,
    allowedSchemes: ["http", "https"],
    allowProtocolRelative: false,
    allowedStyles: {
      "*": allowedStyles,
    },
    disallowedTagsMode: "escape",
    enforceHtmlBoundary: true,
    parseStyleAttributes: true,
    transformTags: {
      "*": (tagName, attributes) => canonicalizeReadbackTag(tagName, attributes, imageSource),
    },
  })
    .replaceAll(/style="([^"]*)"/gu, (_match, style: string) => `style="${canonicalStyle(style)}"`)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
  return canonicalizeInterTagWhitespace(sanitized).trim();
}

export function canonicalizeWechatHtml(value: string): string {
  return canonicalizeWechatHtmlWith(value, canonicalImageSource);
}

/**
 * Compatibility proof for intents verified before stable Tencent image identity was introduced.
 * The output is compared only with the intent's already persisted v1 expected-content hash.
 */
export function canonicalizeWechatHtmlLegacyTencentOriginalProjection(value: string): string {
  return canonicalizeWechatHtmlWith(value, legacyTencentOriginalImageSource);
}

export interface WechatSemanticSignature {
  readonly images: readonly string[];
  readonly text: string;
}

function normalizeImageSource(value: string): string {
  try {
    const url = new URL(value.replaceAll("&amp;", "&"));
    const identity = stableTencentWechatImageIdentity(url);
    if (identity !== undefined) {
      return identity;
    }
    return `${url.hostname.toLowerCase()}${url.pathname}`;
  } catch {
    return value.trim();
  }
}

/**
 * Visible content used for WeChat draft read-back verification.
 *
 * This diagnostic signature isolates reader-visible text and ordered image identities. The Worker
 * still gates success on the stricter canonical HTML comparison.
 */
export function wechatSemanticSignature(value: string): WechatSemanticSignature {
  const canonical = canonicalizeWechatHtml(
    sanitizeHtml(value, {
      allowedAttributes: READBACK_ALLOWED_ATTRIBUTES,
      allowedSchemes: ["http", "https"],
      allowedStyles: { "*": allowedStyles },
      allowedTags: [...ALLOWED_TAGS],
      disallowedTagsMode: "discard",
      enforceHtmlBoundary: true,
      parseStyleAttributes: true,
    }),
  );
  const images = [...canonical.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/giu)].map((match) =>
    normalizeImageSource(match[1] ?? ""),
  );
  const text = sanitizeHtml(
    canonical
      .replaceAll(/<br\s*\/?\s*>/giu, "\n")
      .replaceAll(/<\/?(?:section|h1|h2|h3|h4|p|blockquote|ul|ol|li)(?:\s[^>]*)?>/giu, "\n"),
    {
      allowedAttributes: {},
      allowedTags: [],
      disallowedTagsMode: "discard",
    },
  )
    .normalize("NFKC")
    .replaceAll("\u00a0", " ")
    .split("\n")
    .map((line) => line.replaceAll(/[\t\f\v ]+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return { images, text };
}

export function hasForbiddenWechatHtml(value: string): boolean {
  return sanitizeWechatHtml(value) !== value;
}
