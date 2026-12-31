import { unicodeCharacterCount } from "@dxc/contracts";
import { createHash } from "node:crypto";

import {
  articleBundleSchema,
  preflightResultSchema,
  WECHAT_ARTICLE_CONTENT_BYTE_LIMIT,
  WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT,
  WECHAT_ARTICLE_IMAGE_URL_CHARACTER_BUDGET,
  wechatRenderResultSchema,
  type ArticleBundle,
  type PreflightIssue,
  type WechatTemplateId,
  type WechatRenderResult,
} from "@dxc/contracts";
import { Marked, type RendererObject, type Token, type Tokens } from "marked";

import { hashArticleBundle, parseArticleDocument } from "./article.js";
import { isSafeLogicalAssetPath, normalizeLogicalAssetPath } from "./asset-path.js";
import {
  BRAND_COLOR,
  WECHAT_DIGEST_CHARACTER_LIMIT,
  WECHAT_RENDERER_VERSION,
  WECHAT_TEMPLATE_ID,
} from "./constants.js";
import {
  hasManualWechatReferences,
  isExternalHttpUrl,
  plainWechatTokenText,
  readerVisibleTextFromWechatHtml,
  stripObsidianCalloutMarkers,
  visitArticleBlocks,
  withoutManualWechatReferences,
} from "./reader-text.js";
import { hasForbiddenWechatHtml, sanitizeWechatHtml } from "./sanitize.js";
import { getWechatTemplate, type WechatTemplateStyles } from "./templates.js";

interface ExternalLink {
  readonly title: string;
  readonly url: string;
}

interface RenderObservations {
  readonly externalLinks: ExternalLink[];
  readonly htmlCommentCount: number;
  readonly imageCount: number;
  readonly imageSourceCharacters: number;
  readonly manualReferencesRemoved: boolean;
  readonly rawHtmlCount: number;
  readonly tableCount: number;
  readonly unsafeImageCount: number;
  readonly unsafeLinkCount: number;
}

interface RenderedWechatMarkdown {
  readonly html: string;
  readonly observations: RenderObservations;
}

function tokenProperty(token: Token, property: string): unknown {
  return (token as Record<string, unknown>)[property];
}

function isImageToken(token: Token): token is Tokens.Image {
  return token.type === "image" && typeof tokenProperty(token, "href") === "string";
}

function isLinkToken(token: Token): token is Tokens.Link {
  return (
    token.type === "link" &&
    typeof tokenProperty(token, "href") === "string" &&
    Array.isArray(tokenProperty(token, "tokens"))
  );
}

function isHtmlToken(token: Token): token is Tokens.HTML | Tokens.Tag {
  return token.type === "html" && typeof tokenProperty(token, "text") === "string";
}

function isHtmlComment(value: string): boolean {
  return /^<!--[\s\S]*-->$/u.test(value.trim());
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function referenceSection(links: readonly ExternalLink[], styles: WechatTemplateStyles): string {
  if (links.length === 0) {
    return "";
  }

  const items = links
    .map(
      (link, index) =>
        `<p style="${styles.referenceItem}"><strong>${index + 1}. ${escapeHtml(link.title)}</strong><br>${escapeHtml(link.url)}</p>`,
    )
    .join("");

  return `<h2 style="${styles.heading2}">参考链接</h2><section style="${styles.referenceSection}">${items}</section>`;
}

function renderCodeLines(value: string): string {
  return value
    .replace(/\n$/u, "")
    .split("\n")
    .map((line) => {
      const escaped = escapeHtml(line.replaceAll("\t", "    "));
      return escaped.replace(/^ +/u, (spaces) => "&nbsp;".repeat(spaces.length));
    })
    .join("<br>");
}

function createRenderer(styles: WechatTemplateStyles): RendererObject {
  return {
    blockquote({ tokens }) {
      const content = this.parser
        .parse(tokens)
        .replaceAll(`<p style="${styles.paragraph}">`, '<p style="margin:0">');
      return `<blockquote style="${styles.blockquote}">${content}</blockquote>`;
    },
    br() {
      return "<br>";
    },
    checkbox({ checked }) {
      return checked ? "☑ " : "☐ ";
    },
    code({ text }) {
      return `<section style="${styles.codeSection}"><code style="${styles.code}">${renderCodeLines(text)}</code></section>`;
    },
    codespan({ text }) {
      return `<code style="${styles.inlineCode}">${escapeHtml(text)}</code>`;
    },
    del({ tokens }) {
      return `<span style="${styles.deletion}">${this.parser.parseInline(tokens)}</span>`;
    },
    em({ tokens }) {
      return `<span style="${styles.emphasis}">${this.parser.parseInline(tokens)}</span>`;
    },
    heading({ tokens, depth }) {
      const normalizedDepth = Math.min(Math.max(depth, 1), 4);
      const style =
        normalizedDepth === 1
          ? styles.heading1
          : normalizedDepth === 2
            ? styles.heading2
            : normalizedDepth === 3
              ? styles.heading3
              : styles.heading4;
      return `<h${normalizedDepth} style="${style}">${this.parser.parseInline(tokens)}</h${normalizedDepth}>`;
    },
    hr() {
      return `<p style="${styles.horizontalRule}"></p>`;
    },
    html({ text }) {
      if (isHtmlComment(text)) {
        return "";
      }
      return escapeHtml(text);
    },
    image({ href, text }) {
      const logicalPath = normalizeLogicalAssetPath(href);
      if (logicalPath === undefined) {
        return escapeHtml(text);
      }

      return `<img style="${styles.image}" src="${escapeHtml(logicalPath)}" alt="${escapeHtml(text)}">`;
    },
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
    list({ items, ordered }) {
      const tag = ordered ? "ol" : "ul";
      const style = ordered ? styles.orderedList : styles.unorderedList;
      const content = items.map((item) => this.listitem(item)).join("");
      return `<${tag} style="${style}">${content}</${tag}>`;
    },
    listitem({ tokens }) {
      let content = this.parser.parse(tokens);
      const paragraphOpen = `<p style="${styles.paragraph}">`;
      if (content.startsWith(paragraphOpen)) {
        const paragraphClose = content.indexOf("</p>");
        if (paragraphClose >= 0) {
          content =
            content.slice(paragraphOpen.length, paragraphClose) +
            content.slice(paragraphClose + "</p>".length);
        }
      }
      return `<li>${content}</li>`;
    },
    paragraph({ tokens }) {
      return `<p style="${styles.paragraph}">${this.parser.parseInline(tokens)}</p>`;
    },
    space() {
      return "";
    },
    strong({ tokens }) {
      return `<strong>${this.parser.parseInline(tokens)}</strong>`;
    },
    table({ header, rows }) {
      const labels = header.map((cell) => plainWechatTokenText(cell.tokens));
      const renderedRows = rows
        .map((row) => {
          const [firstCell, ...otherCells] = row;
          const title =
            firstCell === undefined
              ? ""
              : `<strong>${this.parser.parseInline(firstCell.tokens)}</strong>`;
          const details = otherCells
            .map((cell, index) => {
              const label = labels[index + 1];
              const labelPrefix =
                label === undefined || label.length === 0 ? "" : `${escapeHtml(label)}：`;
              return `<br>${labelPrefix}${this.parser.parseInline(cell.tokens)}`;
            })
            .join("");
          return `<p style="${styles.tableRow}">${title}${details}</p>`;
        })
        .join("");

      return `<section style="${styles.tableSection}">${renderedRows}</section>`;
    },
    text(token) {
      if ("tokens" in token && Array.isArray(token.tokens)) {
        return this.parser.parseInline(token.tokens);
      }
      return escapeHtml(token.text);
    },
  };
}

function observeTokens(marked: Marked, tokens: readonly Token[]): RenderObservations {
  const externalLinks: ExternalLink[] = [];
  const seenLinks = new Set<string>();
  let htmlCommentCount = 0;
  let imageCount = 0;
  let imageSourceCharacters = 0;
  let rawHtmlCount = 0;
  let tableCount = 0;
  let unsafeImageCount = 0;
  let unsafeLinkCount = 0;

  visitArticleBlocks(marked, tokens, (token) => {
    if (isLinkToken(token)) {
      if (isExternalHttpUrl(token.href)) {
        if (!seenLinks.has(token.href)) {
          seenLinks.add(token.href);
          externalLinks.push({
            title: plainWechatTokenText(token.tokens) || token.href,
            url: token.href,
          });
        }
      } else if (/^[a-z][a-z0-9+.-]*:/iu.test(token.href)) {
        unsafeLinkCount += 1;
      }
    } else if (isImageToken(token)) {
      imageCount += 1;
      const logicalPath = normalizeLogicalAssetPath(token.href);
      if (logicalPath === undefined) {
        unsafeImageCount += 1;
      } else {
        imageSourceCharacters += escapeHtml(logicalPath).length;
      }
    } else if (isHtmlToken(token)) {
      rawHtmlCount += 1;
      if (isHtmlComment(token.text)) {
        htmlCommentCount += 1;
      }
    } else if (token.type === "table") {
      tableCount += 1;
    }
  });

  const manualReferencesRemoved = hasManualWechatReferences(tokens);

  return {
    externalLinks,
    htmlCommentCount,
    imageCount,
    imageSourceCharacters,
    manualReferencesRemoved,
    rawHtmlCount,
    tableCount,
    unsafeImageCount,
    unsafeLinkCount,
  };
}

function warning(code: string, message: string, path?: string): PreflightIssue {
  return path === undefined ? { code, message } : { code, path, message };
}

function buildPreflight(
  article: ArticleBundle,
  html: string,
  observations: RenderObservations,
): WechatRenderResult["preflight"] {
  const errors: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];
  const digestCharacters = unicodeCharacterCount(article.digest);

  if (digestCharacters > WECHAT_DIGEST_CHARACTER_LIMIT) {
    errors.push(warning("DIGEST_TOO_LONG", "摘要超过微信草稿接口限制", "digest"));
  }
  if (article.coverImage !== undefined && !isSafeLogicalAssetPath(article.coverImage)) {
    errors.push(warning("UNSAFE_COVER_PATH", "封面必须使用文章包内的安全相对路径", "coverImage"));
  }
  if (observations.unsafeImageCount > 0) {
    errors.push(
      warning("UNSAFE_IMAGE_SOURCE", "正文图片必须使用文章包内的安全相对路径", "markdown"),
    );
  }
  if (hasForbiddenWechatHtml(html)) {
    errors.push(warning("FORBIDDEN_HTML", "渲染结果包含禁止的标签、属性或协议", "html"));
  }
  const htmlBytes = Buffer.byteLength(html, "utf8");
  const projectedDeliveryHtmlCharacters =
    html.length -
    observations.imageSourceCharacters +
    observations.imageCount * WECHAT_ARTICLE_IMAGE_URL_CHARACTER_BUDGET;
  if (htmlBytes > WECHAT_ARTICLE_CONTENT_BYTE_LIMIT) {
    errors.push(
      warning(
        "HTML_BYTE_LIMIT_EXCEEDED",
        `渲染正文为 ${String(htmlBytes)}/${String(WECHAT_ARTICLE_CONTENT_BYTE_LIMIT)} 个 UTF-8 字节，超过微信正文小于 1 MiB 的限制；请在预览页选择较轻模板，或经作者决定精简内容后重新预览`,
        "html",
      ),
    );
  } else if (html.length > WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT) {
    errors.push(
      warning(
        "HTML_CHARACTER_LIMIT_EXCEEDED",
        `渲染正文为 ${String(html.length)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，超过微信正文少于 2 万字符的限制；请在预览页选择较轻模板，或经作者决定精简内容后重新预览`,
        "html",
      ),
    );
  } else if (projectedDeliveryHtmlCharacters > WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT) {
    warnings.push(
      warning(
        "DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED",
        `渲染正文为 ${String(html.length)} 个字符，包含 ${String(observations.imageCount)} 个图片引用；图片 URL 扩展后的估算容量为 ${String(projectedDeliveryHtmlCharacters)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，将在取得实际微信图片 URL 后精确校验`,
        "html",
      ),
    );
  }
  if (observations.rawHtmlCount > observations.htmlCommentCount) {
    warnings.push(warning("RAW_HTML_ESCAPED", "原始 HTML 已转义为普通文本", "markdown"));
  }
  if (observations.htmlCommentCount > 0) {
    warnings.push(warning("HTML_COMMENT_REMOVED", "HTML 注释已从渲染结果移除", "markdown"));
  }
  if (observations.manualReferencesRemoved) {
    warnings.push(warning("REFERENCES_REBUILT", "手写参考资料章节已按统一格式重建", "markdown"));
  }
  if (observations.unsafeLinkCount > 0) {
    warnings.push(warning("UNSAFE_LINK_REMOVED", "非 HTTP(S) 链接已移除跳转能力", "markdown"));
  }

  return preflightResultSchema.parse({
    ok: errors.length === 0,
    errors,
    warnings,
    metrics: {
      digestCharacters,
      htmlCharacters: html.length,
      imageCount: observations.imageCount,
      externalLinkCount: observations.externalLinks.length,
      tableCount: observations.tableCount,
    },
  });
}

function renderWechatMarkdown(
  markdownSource: string,
  styles: WechatTemplateStyles,
): RenderedWechatMarkdown {
  const renderer = createRenderer(styles);
  const marked = new Marked({ breaks: false, gfm: true, renderer });
  const markdown = stripObsidianCalloutMarkers(markdownSource);
  const tokens = marked.lexer(markdown);
  const observations = observeTokens(marked, tokens);
  const contentTokens = withoutManualWechatReferences(tokens);
  const inherited = styles.paragraph
    .split(";")
    .filter((declaration) =>
      /^(?:color|line-height|letter-spacing|text-align):/u.test(declaration),
    );
  let rendered: string;
  if (inherited.length === 0) {
    rendered = marked.parser(contentTokens);
  } else {
    // Share inherited typography only across adjacent paragraphs; keep every paragraph's margins.
    const compactMarked = new Marked({
      breaks: false,
      gfm: true,
      renderer: createRenderer({
        ...styles,
        paragraph: styles.paragraph
          .split(";")
          .filter((part) => !inherited.includes(part))
          .join(";"),
      }),
    });
    const parts: string[] = [];
    let run: Token[] = [];
    const flush = () => {
      parts.push(
        run.filter((token) => token.type === "paragraph").length < 2
          ? marked.parser(run)
          : `<section style="${inherited.join(";")}">${compactMarked.parser(run)}</section>`,
      );
      run = [];
    };
    for (const token of contentTokens) {
      if (token.type === "paragraph" || token.type === "space") {
        run.push(token);
      } else {
        flush();
        parts.push(marked.parser([token]));
      }
    }
    flush();
    rendered = parts.join("");
  }
  const unsanitizedHtml = `<section style="${styles.root}">${rendered}${referenceSection(observations.externalLinks, styles)}</section>`;
  return {
    html: sanitizeWechatHtml(unsanitizedHtml).replace(/>\s+</gu, "><").trim(),
    observations,
  };
}

export function renderWechatArticle(
  article: ArticleBundle,
  options: { readonly templateId?: WechatTemplateId } = {},
): WechatRenderResult {
  const parsedArticle = articleBundleSchema.parse(article);
  const template = getWechatTemplate(options.templateId ?? WECHAT_TEMPLATE_ID);
  const rendered = renderWechatMarkdown(parsedArticle.markdown, template.styles);
  const preflight = buildPreflight(parsedArticle, rendered.html, rendered.observations);

  return wechatRenderResultSchema.parse({
    templateId: template.id,
    rendererVersion: WECHAT_RENDERER_VERSION,
    sourceHash: hashArticleBundle(parsedArticle),
    htmlHash: createHash("sha256").update(rendered.html, "utf8").digest("hex"),
    html: rendered.html,
    preflight,
  });
}

export function wechatReaderVisibleText(markdown: string): string {
  const template = getWechatTemplate(WECHAT_TEMPLATE_ID);
  const rendered = renderWechatMarkdown(markdown, template.styles);
  return readerVisibleTextFromWechatHtml(rendered.html);
}

export function renderWechatDocument(
  source: string,
  options: { readonly templateId?: WechatTemplateId } = {},
): WechatRenderResult {
  return renderWechatArticle(parseArticleDocument(source), options);
}

export function rewriteWechatAssetSources(
  html: string,
  replacements: ReadonlyMap<string, string>,
): string {
  let rewritten = html;
  for (const [logicalPath, targetUrl] of replacements) {
    if (!isSafeLogicalAssetPath(logicalPath) || targetUrl.trim().length === 0) {
      throw new TypeError("Asset source replacement is invalid");
    }
    rewritten = rewritten.replaceAll(
      `src="${escapeHtml(logicalPath)}"`,
      `src="${escapeHtml(targetUrl)}"`,
    );
  }
  return rewritten;
}

export { BRAND_COLOR };

// Only capacity failures can enter the template recovery preview. Approval still requires ok.
export function isWechatCapacityOnlyFailure(preflight: {
  readonly ok: boolean;
  readonly errors: readonly { readonly code: string }[];
}): boolean {
  return (
    !preflight.ok &&
    preflight.errors.length > 0 &&
    preflight.errors.every(({ code }) =>
      [
        "HTML_BYTE_LIMIT_EXCEEDED",
        "HTML_CHARACTER_LIMIT_EXCEEDED",
        "DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED",
      ].includes(code),
    )
  );
}
