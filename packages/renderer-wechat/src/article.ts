import { createHash } from "node:crypto";

import {
  articleBundleSchema,
  portableRelativePathSchema,
  type ArticleAsset,
  type ArticleBundle,
} from "@dxc/contracts";
import { Marked, type Token, type Tokens } from "marked";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { normalizeLogicalAssetPath } from "./asset-path.js";
import { visitArticleBlocks } from "./reader-text.js";

const dxcArticleMetadataSchema = z
  .object({
    artifactStatus: z.enum(["complete", "awaiting-user", "blocked"]),
    contract: z.literal("dxc-content-stage@1"),
    createdAt: z.iso.datetime(),
    inputs: z.array(
      z
        .object({
          kind: z.enum(["research", "brief", "outline"]),
          path: portableRelativePathSchema,
          sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        })
        .strict(),
    ),
    projectId: z.uuid(),
    quoteSnapshots: z
      .array(
        z
          .object({
            contentSha256: z.string().regex(/^[a-f0-9]{64}$/u),
            quoteId: z.uuid(),
          })
          .strict(),
      )
      .max(50)
      .default([]),
    skill: z.string().regex(/^dxc-[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+$/u),
    stage: z.literal("article"),
    workflowId: z.literal("dxc-article@1"),
  })
  .strict();

const rawFrontmatterSchema = z
  .object({
    title: z.string().trim().min(1).optional(),
    author: z.string().trim().min(1),
    tags: z.array(z.string().trim().min(1)).default([]),
    digest: z.string().trim().min(1).optional(),
    wechat_digest: z.string().trim().min(1).optional(),
    goldenLinesPath: portableRelativePathSchema.optional(),
    goldenLinesSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    commentsEnabled: z.boolean().optional(),
    wechat_comments: z.union([z.literal(0), z.literal(1), z.boolean()]).optional(),
    coverImage: z.string().trim().min(1).optional(),
    wechat_cover_image: z.string().trim().min(1).optional(),
    dxc_wechat_template_hint: z.string().trim().min(1).optional(),
    dxc: dxcArticleMetadataSchema.optional(),
  })
  .strict();

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u;

function tokenProperty(token: Token, property: string): unknown {
  return (token as Record<string, unknown>)[property];
}

function isImageToken(token: Token): token is Tokens.Image {
  return token.type === "image" && typeof tokenProperty(token, "href") === "string";
}

export class ArticleDocumentValidationError extends Error {
  readonly code: "FRONTMATTER_INVALID" | "ARTICLE_INVALID";
  readonly paths: readonly string[];
  readonly unknownPaths: readonly string[];

  constructor(
    code: "FRONTMATTER_INVALID" | "ARTICLE_INVALID",
    paths: readonly string[] = [],
    unknownPaths: readonly string[] = [],
  ) {
    const normalizedPaths = [...new Set(paths)].sort();
    super(code);
    this.name = "ArticleDocumentValidationError";
    this.code = code;
    this.paths = Object.freeze(normalizedPaths);
    this.unknownPaths = Object.freeze([...new Set(unknownPaths)].sort());
  }
}

function issuePaths(error: z.ZodError): readonly string[] {
  return error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys") {
      return issue.keys;
    }
    const path = issue.path.join(".");
    return path.length === 0 ? [] : [path];
  });
}

function unknownIssuePaths(error: z.ZodError): readonly string[] {
  return error.issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : []));
}

function plainTokenText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if ("tokens" in token && Array.isArray(token.tokens)) {
        return plainTokenText(token.tokens);
      }

      if ("text" in token && typeof token.text === "string") {
        return token.text;
      }

      return "";
    })
    .join("")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function firstHeadingTitle(tokens: readonly Token[]): string | undefined {
  const heading = tokens.find(
    (token): token is Tokens.Heading => token.type === "heading" && token.depth === 1,
  );
  const title = heading === undefined ? "" : plainTokenText(heading.tokens);

  return title.length === 0 ? undefined : title;
}

/** Apply a publishing choice to a derived bundle, leaving the reviewed source untouched. */
export function applyPublishingTitle(article: ArticleBundle, selectedTitle: string): ArticleBundle {
  const title = selectedTitle.trim();
  if (title === article.title) return article;
  const source = article.markdown.replaceAll(/\r\n?/gu, "\n");
  const marked = new Marked({ gfm: true });
  const tokens = marked.lexer(source);
  let offset = 0;
  for (const token of tokens) {
    if (token.type === "space") {
      offset += token.raw.length;
      continue;
    }
    if (
      token.type === "heading" &&
      token.depth === 1 &&
      plainTokenText(token.tokens ?? []) === article.title.replaceAll(/\s+/gu, " ").trim()
    ) {
      let hasEmbeddedContent = false;
      void marked.walkTokens(token.tokens ?? [], (inline) => {
        if (["html", "image", "link"].includes(inline.type)) hasEmbeddedContent = true;
      });
      if (hasEmbeddedContent) break;
      // Escape Markdown syntax: a selected title is plain text, never an image or HTML fragment.
      const escaped = title.replaceAll(/([\\`*_{}[\]()#+\-.!<>|~&])/gu, "\\$1");
      return {
        ...article,
        title,
        markdown: `${source.slice(0, offset)}# ${escaped}\n\n${source.slice(offset + token.raw.length)}`,
      };
    }
    break;
  }
  return { ...article, title };
}

function collectInlineImages(marked: Marked, tokens: readonly Token[]): readonly string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  visitArticleBlocks(marked, tokens, (token) => {
    if (!isImageToken(token)) {
      return;
    }

    const logicalPath = normalizeLogicalAssetPath(token.href) ?? token.href.trim();
    if (!seen.has(logicalPath)) {
      seen.add(logicalPath);
      paths.push(logicalPath);
    }
  });

  return paths;
}

function buildAssets(
  coverImage: string | undefined,
  inlineImages: readonly string[],
): readonly ArticleAsset[] {
  return [
    ...(coverImage === undefined
      ? []
      : [
          {
            logicalPath: coverImage,
            role: "cover" as const,
          },
        ]),
    ...inlineImages.map((logicalPath) => ({
      logicalPath,
      role: "inline" as const,
    })),
  ];
}

function parseFrontmatter(source: string): {
  readonly body: string;
  readonly value: z.infer<typeof rawFrontmatterSchema>;
} {
  const normalizedSource = source.replace(/^[\u200B-\u200F\uFEFF]/u, "");
  const match = FRONTMATTER_PATTERN.exec(normalizedSource);
  if (match === null) {
    throw new ArticleDocumentValidationError("FRONTMATTER_INVALID");
  }

  const yamlSource = match[1];
  const body = match[2]?.trim();
  if (yamlSource === undefined || body === undefined || body.length === 0) {
    throw new ArticleDocumentValidationError("ARTICLE_INVALID", ["markdown"]);
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(yamlSource, {
      maxAliasCount: 10,
      uniqueKeys: true,
    });
  } catch {
    throw new ArticleDocumentValidationError("FRONTMATTER_INVALID");
  }

  const result = rawFrontmatterSchema.safeParse(parsedYaml);
  if (!result.success) {
    throw new ArticleDocumentValidationError(
      "FRONTMATTER_INVALID",
      issuePaths(result.error),
      unknownIssuePaths(result.error),
    );
  }

  return {
    body,
    value: result.data,
  };
}

export function parseArticleDocument(source: string): ArticleBundle {
  const frontmatter = parseFrontmatter(source);
  const marked = new Marked({
    breaks: false,
    gfm: true,
  });
  const tokens = marked.lexer(frontmatter.body);
  const title = frontmatter.value.title ?? firstHeadingTitle(tokens);
  const digest = frontmatter.value.digest ?? frontmatter.value.wechat_digest;
  const rawCoverImage = frontmatter.value.coverImage ?? frontmatter.value.wechat_cover_image;
  const coverImage =
    rawCoverImage === undefined
      ? undefined
      : (normalizeLogicalAssetPath(rawCoverImage) ?? rawCoverImage.trim());
  const commentsValue =
    frontmatter.value.commentsEnabled ?? frontmatter.value.wechat_comments ?? true;

  const result = articleBundleSchema.safeParse({
    schemaVersion: "1",
    title,
    author: frontmatter.value.author,
    digest,
    templateHint: frontmatter.value.dxc_wechat_template_hint,
    coverImage,
    commentsEnabled: commentsValue === true || commentsValue === 1,
    tags: frontmatter.value.tags,
    markdown: frontmatter.body,
    assets: buildAssets(coverImage, collectInlineImages(marked, tokens)),
  });

  if (!result.success) {
    throw new ArticleDocumentValidationError("ARTICLE_INVALID", issuePaths(result.error));
  }

  return result.data;
}

export function hashArticleBundle(article: ArticleBundle): string {
  const canonicalArticle = JSON.stringify({
    schemaVersion: article.schemaVersion,
    title: article.title,
    author: article.author,
    digest: article.digest,
    templateHint: article.templateHint,
    coverImage: article.coverImage,
    commentsEnabled: article.commentsEnabled,
    tags: article.tags,
    markdown: article.markdown,
    assets: article.assets,
  });

  return createHash("sha256").update(canonicalArticle, "utf8").digest("hex");
}
