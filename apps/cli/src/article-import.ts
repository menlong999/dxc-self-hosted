import { createHash } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";

import { WECHAT_DIGEST_CHARACTER_LIMIT } from "@dxc/renderer-wechat";
import { Marked } from "marked";
import type { Token, Tokens } from "marked";
import mammoth from "mammoth";
import sharp from "sharp";
import { gfm } from "turndown-plugin-gfm";
import TurndownService from "turndown/lib/turndown.cjs.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import yauzl from "yauzl";

import {
  PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES,
  PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT,
} from "./publishing-assets.js";
import { resolveUserPath } from "./user-path.js";

export const ARTICLE_IMPORT_SOURCE_MAXIMUM_BYTES = 5 * 1024 * 1024;
export const ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES = 5 * 1024 * 1024;
const DOCX_MAXIMUM_ENTRIES = 2_000;
const DOCX_MAXIMUM_EXPANDED_BYTES = 20 * 1024 * 1024;
const DOCX_MAXIMUM_ENTRY_BYTES = 10 * 1024 * 1024;

export interface PreparedArticleImport {
  readonly format: "markdown" | "text" | "docx";
  readonly sourceSha256: string;
  readonly title: string;
  readonly author: string;
  readonly digest: string;
  readonly markdown: string;
  readonly imageCount: number;
  readonly assets: readonly { readonly relativePath: string; readonly bytes: Buffer }[];
  readonly missingFields: readonly "author"[];
}

export class ArticleImportError extends Error {
  constructor(
    message: string,
    readonly actual: string,
  ) {
    super(message);
    this.name = "ArticleImportError";
  }
}

function invalid(actual: string, message: string): never {
  throw new ArticleImportError(message, actual);
}

function hasControl(value: string, allowTextWhitespace = false): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && !(allowTextWhitespace && [9, 10, 13].includes(code)));
  });
}

async function assertNoSymlinks(target: string): Promise<void> {
  const parsed = path.parse(target);
  let current = parsed.root;
  for (const component of target.slice(parsed.root.length).split(path.sep)) {
    if (!component) continue;
    current = path.join(current, component);
    if ((await lstat(current)).isSymbolicLink()) {
      invalid("file.symbolic-link", "源文件和图片路径不能经过符号链接；请使用普通文件的真实路径。");
    }
  }
}

async function readBounded(target: string, maximumBytes: number): Promise<Buffer> {
  let handle;
  let verificationHandle;
  try {
    await assertNoSymlinks(target);
    const canonicalPath = await realpath(target);
    const flags = fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW | fileConstants.O_NONBLOCK;
    handle = await open(target, flags);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size === 0n) {
      invalid("file.not-regular-or-empty", "导入文件必须是非空普通文件。");
    }
    if (stat.size > maximumBytes) {
      invalid("file.too-large", `导入文件或图片超过允许的 ${maximumBytes} 字节上限。`);
    }
    const output = Buffer.alloc(maximumBytes + 1);
    let size = 0;
    while (size < output.length) {
      const { bytesRead } = await handle.read(output, size, output.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > maximumBytes) invalid("file.too-large", "读取期间文件超过允许的大小上限。");
    // Compare two handle identities; Windows path-stat and handle-stat can report different devices.
    verificationHandle = await open(target, flags);
    const finalStat = await verificationHandle.stat({ bigint: true });
    await assertNoSymlinks(target);
    if (
      !finalStat.isFile() ||
      finalStat.ino !== stat.ino ||
      finalStat.dev !== stat.dev ||
      (await realpath(target)) !== canonicalPath
    ) {
      invalid("file.changed-during-read", "读取期间文件路径发生变化；请固定源文件后重新导入。");
    }
    return Buffer.from(output.subarray(0, size));
  } catch (error) {
    if (error instanceof ArticleImportError) throw error;
    return invalid(
      "file.unreadable",
      "无法读取导入文件或引用图片；请检查真实路径、文件类型与读取权限。",
    );
  } finally {
    try {
      await verificationHandle?.close();
    } finally {
      await handle?.close();
    }
  }
}

function decodeText(bytes: Buffer, allowUtf16: boolean): string {
  let encoding = "utf-8";
  let offset = 0;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    if (!allowUtf16) invalid("encoding.unsupported", "Markdown 文件请另存为 UTF-8 编码。");
    encoding = "utf-16le";
    offset = 2;
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    if (!allowUtf16) invalid("encoding.unsupported", "Markdown 文件请另存为 UTF-8 编码。");
    encoding = "utf-16be";
    offset = 2;
  }
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
  } catch {
    invalid("encoding.invalid", "文件编码无效；请另存为 UTF-8，纯文本也支持带 BOM 的 UTF-16。");
  }
  if (hasControl(text, true)) {
    invalid("encoding.binary-or-control", "文件包含二进制或不支持的控制字符；请提供普通文本文件。");
  }
  return text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
}

function metadataAndBody(source: string): {
  body: string;
  metadata: Partial<Record<"title" | "author" | "digest", string>>;
} {
  if (!source.startsWith("---\n")) return { body: source, metadata: {} };
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/u.exec(source);
  if (!match) invalid("metadata.invalid", "文章开头的 YAML 元信息未正确闭合。");
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1] ?? "", { maxAliasCount: 10, uniqueKeys: true });
  } catch {
    invalid("metadata.invalid", "文章 YAML 元信息无效；请检查标题、作者和摘要格式。");
  }
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
    invalid("metadata.invalid", "文章 YAML 元信息必须是字段映射。");
  }
  const record = (parsed ?? {}) as Record<string, unknown>;
  const metadata: Partial<Record<"title" | "author" | "digest", string>> = {};
  for (const key of ["title", "author", "digest"] as const) {
    const value = record[key];
    if (value !== undefined) {
      if (typeof value !== "string") invalid("metadata.invalid", "标题、作者和摘要必须是字符串。");
      metadata[key] = value;
    }
  }
  return { body: match[2] ?? "", metadata };
}

function validateUrl(value: string, image: boolean): void {
  if (hasControl(value) || /[ \\]/u.test(value)) {
    invalid("link.unsafe", "链接包含控制字符、空格或反斜杠；请使用有效的网址。");
  }
  if (!image && /^#[^\s]*$/u.test(value)) return;
  try {
    const url = new URL(value);
    const protocols = image ? ["https:"] : ["https:", "http:", "mailto:"];
    if (!protocols.includes(url.protocol) || url.username || url.password)
      throw new Error("unsafe");
  } catch {
    invalid(
      "link.unsafe",
      image
        ? "远程图片仅支持不带凭据的 HTTPS 地址。"
        : "正文链接仅支持 HTTP、HTTPS、邮件地址或页内锚点。",
    );
  }
}

class AssetCollector {
  readonly assets = new Map<string, { relativePath: string; bytes: Buffer }>();
  readonly localInputs = new Map<string, Buffer>();
  private referenceCount = 0;
  private totalBytes = 0;

  get references(): number {
    return this.referenceCount;
  }

  reference(): void {
    this.referenceCount++;
    if (this.references > PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT) {
      invalid(
        "images.too-many",
        `正文图片数量超过 ${PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT} 张上限。`,
      );
    }
  }

  async add(bytes: Buffer, expectedFormat?: string): Promise<string> {
    this.reference();
    this.totalBytes += bytes.length;
    if (this.references > PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT) {
      invalid(
        "images.too-many",
        `正文图片数量超过 ${PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT} 张上限。`,
      );
    }
    if (
      bytes.length > PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES ||
      this.totalBytes >
        PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES * PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT
    ) {
      invalid("images.too-large", "正文图片超过现有发布图片大小上限；请缩小图片后重新导入。");
    }
    let format;
    try {
      const metadata = await sharp(bytes, {
        failOn: "error",
        limitInputPixels: 80_000_000,
      }).metadata();
      format = metadata.format;
      if (!metadata.width || !metadata.height || !["png", "jpeg"].includes(format ?? ""))
        throw new Error("unsupported");
      if (expectedFormat && expectedFormat !== format) throw new Error("mismatch");
    } catch {
      invalid("images.invalid", "图片必须是格式与扩展名一致的有效 PNG 或 JPEG。");
    }
    const relativePath = `assets/imported/${createHash("sha256").update(bytes).digest("hex")}.${format === "jpeg" ? "jpg" : "png"}`;
    this.assets.set(relativePath, { relativePath, bytes });
    return relativePath;
  }

  async local(href: string, directory: string): Promise<string> {
    let decoded;
    try {
      decoded = decodeURIComponent(href);
    } catch {
      invalid("images.path-invalid", "本地图片路径编码无效。");
    }
    if (
      path.isAbsolute(decoded) ||
      hasControl(decoded) ||
      /[:\\?#]/u.test(decoded) ||
      decoded.split("/").includes("..")
    ) {
      invalid(
        "images.path-escape",
        "本地图片必须位于源文件目录内；不支持绝对路径、上级路径或 file 地址。",
      );
    }
    const extension = path.extname(decoded).toLowerCase();
    if (![".png", ".jpg", ".jpeg"].includes(extension))
      invalid("images.unsupported", "本地图片仅支持 PNG 和 JPEG。");
    const target = path.resolve(directory, decoded);
    const relative = path.relative(directory, target);
    if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      invalid("images.path-escape", "本地图片不能越过源文件目录。");
    const bytes =
      this.localInputs.get(relative) ??
      (await readBounded(target, PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES));
    this.localInputs.set(relative, bytes);
    return this.add(bytes, extension === ".png" ? "png" : "jpeg");
  }
}

function childTokens(token: Token): Token[] {
  if (token.type === "table") {
    const table = token as Tokens.Table;
    return [
      ...table.header.flatMap((cell) => cell.tokens),
      ...table.rows.flatMap((row) => row.flatMap((cell) => cell.tokens)),
    ];
  }
  if (token.type === "list") return (token as Tokens.List).items;
  return "tokens" in token && Array.isArray(token.tokens) ? token.tokens : [];
}

async function rewriteMarkdown(
  source: string,
  directory: string,
  collector: AssetCollector,
): Promise<string> {
  const marked = new Marked({ gfm: true });
  async function rewriteContainer(raw: string, tokens: Token[]): Promise<string> {
    let cursor = 0;
    let output = "";
    for (const token of tokens) {
      const replacement = await rewriteToken(token);
      const start = raw.indexOf(token.raw, cursor);
      if (start < 0) {
        if (replacement !== token.raw)
          invalid(
            "markdown.image-syntax-unsupported",
            "图片引用跨越了复杂 Markdown 布局；请把该图片引用放在单独一行后重新导入。",
          );
        continue;
      }
      output += raw.slice(cursor, start) + replacement;
      cursor = start + token.raw.length;
    }
    return output + raw.slice(cursor);
  }
  async function rewriteToken(token: Token): Promise<string> {
    if (token.type === "html")
      invalid(
        "markdown.raw-html",
        "文章包含原始 HTML；请改为 Markdown 标题、表格、链接和图片后重新导入。",
      );
    if (token.type === "code" || token.type === "codespan") return token.raw;
    if (token.type === "image") {
      const image = token as Tokens.Image;
      if (/^https:/iu.test(image.href)) {
        validateUrl(image.href, true);
        collector.reference();
        return token.raw;
      }
      const target = await collector.local(image.href, directory);
      const alt = image.text.replace(/\\/gu, "\\\\").replace(/[[\]|]/gu, "\\$&");
      const title = image.title
        ? ` "${image.title.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`
        : "";
      return `![${alt}](${target}${title})`;
    }
    if (token.type === "link") validateUrl((token as Tokens.Link).href, false);
    return rewriteContainer(token.raw, childTokens(token));
  }
  return rewriteContainer(source, marked.lexer(source));
}

function plainText(source: string): string {
  const marked = new Marked({ gfm: true });
  function collect(token: Token): string {
    if (token.type === "image" || token.type === "html" || token.type === "def") return "";
    const children = childTokens(token);
    if (children.length > 0)
      return children.map(collect).join(token.type === "table" || token.type === "list" ? " " : "");
    return "text" in token && typeof token.text === "string" ? token.text : " ";
  }
  return marked.lexer(source).map(collect).join(" ").replace(/\s+/gu, " ").trim();
}

async function preflightDocx(bytes: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(
      bytes,
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, zip) => {
        if (error || !zip) {
          reject(
            new ArticleImportError("Word 文件不是有效的 DOCX 压缩包。", "docx.archive-invalid"),
          );
          return;
        }
        let settled = false;
        let count = 0;
        let declaredBytes = 0;
        let actualBytes = 0;
        const names = new Set<string>();
        const fail = (reason: ArticleImportError) => {
          if (settled) return;
          settled = true;
          zip.close();
          reject(reason);
        };
        zip.on("error", () =>
          fail(
            new ArticleImportError(
              "Word 压缩包损坏或包含不安全的文件路径。",
              "docx.archive-invalid",
            ),
          ),
        );
        zip.on("end", () => {
          if (settled) return;
          if (!names.has("word/document.xml") || !names.has("[Content_Types].xml")) {
            fail(new ArticleImportError("Word 文件缺少必要文档内容。", "docx.missing-document"));
            return;
          }
          settled = true;
          zip.close();
          resolve();
        });
        zip.on("entry", (entry: yauzl.Entry) => {
          count++;
          declaredBytes += entry.uncompressedSize;
          const name = entry.fileName;
          if (
            count > DOCX_MAXIMUM_ENTRIES ||
            entry.uncompressedSize > DOCX_MAXIMUM_ENTRY_BYTES ||
            declaredBytes > DOCX_MAXIMUM_EXPANDED_BYTES
          ) {
            fail(
              new ArticleImportError(
                "Word 文件解压规模超过安全上限；请精简文档后重试。",
                "docx.expansion-limit",
              ),
            );
            return;
          }
          if (
            names.has(name) ||
            name.startsWith("/") ||
            name.split("/").includes("..") ||
            hasControl(name) ||
            name.includes("\\") ||
            (entry.generalPurposeBitFlag & 1) !== 0 ||
            ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
          ) {
            fail(
              new ArticleImportError(
                "Word 压缩包包含重复、加密或不安全的条目。",
                "docx.archive-invalid",
              ),
            );
            return;
          }
          names.add(name);
          if (/^word\/(?:charts|embeddings|diagrams)\/|vbaProject\.bin$/iu.test(name)) {
            fail(
              new ArticleImportError(
                "Word 包含图表、嵌入对象或宏；请先导出为普通图片或简化文档。",
                "docx.unsupported-complex-content",
              ),
            );
            return;
          }
          if (name.endsWith("/")) {
            zip.readEntry();
            return;
          }
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) {
              fail(new ArticleImportError("无法解压 Word 条目。", "docx.archive-invalid"));
              return;
            }
            const chunks: Buffer[] = [];
            let entryBytes = 0;
            let checksum = 0;
            stream.on("data", (chunk: Buffer) => {
              checksum = crc32(chunk, checksum);
              entryBytes += chunk.length;
              actualBytes += chunk.length;
              if (
                entryBytes > DOCX_MAXIMUM_ENTRY_BYTES ||
                actualBytes > DOCX_MAXIMUM_EXPANDED_BYTES
              ) {
                stream.destroy();
                fail(
                  new ArticleImportError("Word 实际解压大小超过安全上限。", "docx.expansion-limit"),
                );
                return;
              }
              if (/\.(?:xml|rels)$/iu.test(name)) chunks.push(chunk);
            });
            stream.on("error", () =>
              fail(new ArticleImportError("Word 条目大小或压缩内容无效。", "docx.archive-invalid")),
            );
            stream.on("end", () => {
              if (settled) return;
              if (checksum !== entry.crc32) {
                fail(
                  new ArticleImportError(
                    "Word 条目校验失败；请重新导出完整的 DOCX 文件。",
                    "docx.archive-invalid",
                  ),
                );
                return;
              }
              if (chunks.length > 0) {
                const xml = Buffer.concat(chunks).toString("utf8");
                if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) {
                  fail(
                    new ArticleImportError("Word 包含不支持的 XML 实体声明。", "docx.unsafe-xml"),
                  );
                  return;
                }
                if (
                  /<(?:[A-Za-z_][\w.-]*:)?(?:oMath(?:Para)?|object|altChunk|txbxContent|pict|sdt|chart|gridSpan|vMerge)(?:\s|\/?>)/u.test(
                    xml,
                  )
                ) {
                  fail(
                    new ArticleImportError(
                      "Word 包含公式、复杂对象、文本框或合并单元格；请转成普通段落、简单表格或图片后导入。",
                      "docx.unsupported-complex-content",
                    ),
                  );
                  return;
                }
                let tableDepth = 0;
                for (const tag of xml.matchAll(/<\/?(?:[A-Za-z_][\w.-]*:)?tbl(?:\s|>)/gu)) {
                  tableDepth += tag[0].startsWith("</") ? -1 : 1;
                  if (tableDepth > 1) {
                    fail(
                      new ArticleImportError(
                        "Word 包含嵌套表格；请拆成多个简单表格后导入。",
                        "docx.unsupported-complex-content",
                      ),
                    );
                    return;
                  }
                }
                for (const drawing of xml.matchAll(
                  /<(?:[A-Za-z_][\w.-]*:)?drawing(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?drawing>/gu,
                )) {
                  if (!/<(?:[A-Za-z_][\w.-]*:)?blip(?:\s|\/?>)/u.test(drawing[1] ?? "")) {
                    fail(
                      new ArticleImportError(
                        "Word 包含无法转成普通图片的绘图对象；请先导出为 PNG 或 JPEG。",
                        "docx.unsupported-complex-content",
                      ),
                    );
                    return;
                  }
                }
                if (/\.rels$/iu.test(name)) {
                  for (const relationship of xml.matchAll(/<Relationship\b[^>]*>/gu)) {
                    const tag = relationship[0];
                    if (
                      /TargetMode\s*=\s*["']External["']/iu.test(tag) &&
                      !/Type\s*=\s*["'][^"']*\/hyperlink["']/u.test(tag)
                    ) {
                      fail(
                        new ArticleImportError(
                          "Word 引用了外部图片或外部文档；请把图片嵌入文件后重试。",
                          "docx.external-resource",
                        ),
                      );
                      return;
                    }
                  }
                }
              }
              zip.readEntry();
            });
          });
        });
        zip.readEntry();
      },
    );
  });
}

async function convertDocx(bytes: Buffer, collector: AssetCollector): Promise<string> {
  await preflightDocx(bytes);
  try {
    const converted = await mammoth.convertToHtml(
      { buffer: bytes },
      {
        externalFileAccess: false,
        convertImage: mammoth.images.imgElement(async (image) => {
          if (!["image/png", "image/jpeg"].includes(image.contentType))
            invalid("docx.image-unsupported", "Word 图片仅支持 PNG 和 JPEG；请替换其他格式。");
          const imageBytes = await image.read();
          return {
            src: await collector.add(
              imageBytes,
              image.contentType === "image/png" ? "png" : "jpeg",
            ),
          };
        }),
      },
    );
    const contentWarnings = converted.messages.filter(
      (message) => !/^Unrecognised (?:paragraph|run) style:/u.test(message.message),
    );
    if (contentWarnings.length > 0)
      invalid(
        "docx.conversion-loss",
        "Word 转换发现无法保留的内容；请将复杂布局、对象或不支持元素转成普通段落、表格或图片后重试。",
      );
    const turndown = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      bulletListMarker: "-",
    });
    turndown.use(gfm);
    // The generic GFM plugin preserves paragraph newlines and unescaped pipes
    // inside cells, which can silently split columns or destroy the entire table.
    // Convert each cell independently, then write exactly one line per row.
    turndown.addRule("safe-word-table", {
      filter: "table",
      replacement: (_content, table) => {
        const rows = Array.from(table.rows, (row) =>
          Array.from(row.cells, (cell) => {
            if (
              (cell.innerHTML.match(/<p(?:\s|>)/gu)?.length ?? 0) > 1 ||
              /<(?:ul|ol|pre|blockquote|h[1-6]|br|table)(?:\s|\/?>)/u.test(cell.innerHTML) ||
              ["colspan", "rowspan"].some((attribute) => {
                const value = cell.getAttribute(attribute);
                return value !== null && value !== "1";
              })
            ) {
              invalid(
                "docx.table-cell-unsupported",
                "Word 表格包含多段、换行、列表或合并单元格；请将每格整理为单段文字后导入。",
              );
            }
            const value = turndown.turndown(cell.innerHTML).trim();
            if (/[\r\n]/u.test(value)) {
              invalid(
                "docx.table-cell-unsupported",
                "Word 单元格无法保留为单行表格；请将每格整理为单段文字后导入。",
              );
            }
            return value.replace(/\|/gu, "\\|");
          }),
        );
        const header = rows[0];
        if (!header?.length || rows.some((row) => row.length !== header.length)) {
          invalid(
            "docx.table-structure-unsupported",
            "Word 表格各行列数不一致；请整理为规则表格后导入。",
          );
        }
        const renderRow = (cells: string[]) => `| ${cells.join(" | ")} |`;
        return `\n\n${[header, header.map(() => "---"), ...rows.slice(1)].map(renderRow).join("\n")}\n\n`;
      },
    });
    return turndown.turndown(converted.value);
  } catch (error) {
    if (error instanceof ArticleImportError) throw error;
    invalid(
      "docx.conversion-failed",
      "Word 内容无法安全转换；请另存为普通 DOCX、Markdown 或纯文本后导入。",
    );
  }
}

async function prepareArticleImportInternal(input: {
  readonly source: string;
  readonly currentDirectory: string;
  readonly homeDirectory: string;
  readonly title?: string;
  readonly author?: string;
  readonly digest?: string;
}): Promise<PreparedArticleImport> {
  const target = resolveUserPath({
    input: input.source,
    currentDirectory: input.currentDirectory,
    homeDirectory: input.homeDirectory,
  });
  const extension = path.extname(target).toLowerCase();
  const format =
    extension === ".md" || extension === ".markdown"
      ? "markdown"
      : extension === ".txt"
        ? "text"
        : extension === ".docx"
          ? "docx"
          : undefined;
  if (!format)
    invalid(
      "file.unsupported-format",
      "仅支持 Markdown（.md/.markdown）、纯文本（.txt）和 Word（.docx）。",
    );
  const bytes = await readBounded(target, ARTICLE_IMPORT_SOURCE_MAXIMUM_BYTES);
  const collector = new AssetCollector();
  let metadata: Partial<Record<"title" | "author" | "digest", string>> = {};
  let body: string;
  let excerpt: string;
  if (format === "docx") {
    body = await convertDocx(bytes, collector);
    // Converted assets already belong to the project, so only validate URLs and HTML.
    const marked = new Marked({ gfm: true });
    void marked.walkTokens(marked.lexer(body), (token) => {
      if (token.type === "html")
        invalid("docx.unsafe-html", "Word 转换产生不支持的 HTML；请简化文档。");
      if (token.type === "link") validateUrl((token as Tokens.Link).href, false);
    });
    excerpt = plainText(body);
  } else if (format === "text") {
    const text = decodeText(bytes, true);
    excerpt = text.replace(/\s+/gu, " ").trim();
    body = text
      .replace(/&/gu, "&amp;")
      .replace(/</gu, "&lt;")
      .replace(/[\\`*_{}[\]()#+.!|>~-]/gu, "\\$&");
  } else {
    const source = metadataAndBody(decodeText(bytes, false));
    metadata = source.metadata;
    body = await rewriteMarkdown(source.body, path.dirname(target), collector);
    excerpt = plainText(body);
  }
  if (Buffer.byteLength(body) > ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES)
    invalid("article.output-too-large", "转换后的 Markdown 超过 5 MB；请拆分文章后重试。");
  if (!body.trim() || !excerpt) invalid("article.empty", "文件没有可导入的正文文字。");
  const heading = new Marked({ gfm: true })
    .lexer(body)
    .find((token) => token.type === "heading" && token.depth === 1);
  const title = (
    input.title ??
    metadata.title ??
    (heading
      ? plainText((heading as Tokens.Heading).text)
      : path.basename(target, path.extname(target)))
  ).trim();
  const author = (input.author ?? metadata.author ?? "").trim();
  const digest = (
    input.digest ??
    metadata.digest ??
    Array.from(excerpt).slice(0, WECHAT_DIGEST_CHARACTER_LIMIT).join("")
  ).trim();
  if (!title || !digest || hasControl(title + author + digest))
    invalid("metadata.invalid", "标题和摘要不能为空，元信息不能包含换行或控制字符。");
  if (Array.from(digest).length > WECHAT_DIGEST_CHARACTER_LIMIT)
    invalid(
      "metadata.digest-too-long",
      `摘要不能超过 ${WECHAT_DIGEST_CHARACTER_LIMIT} 个字符；请精简摘要。`,
    );
  const markdown = `---\n${stringifyYaml({ title, author, digest })}---\n\n${body.trim()}\n`;
  if (Buffer.byteLength(markdown) > ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES)
    invalid("article.output-too-large", "转换后的 Markdown 超过 5 MB；请拆分文章后重试。");
  const hash = createHash("sha256");
  hash.update("dxc-article-import-v1\0").update(String(bytes.length)).update("\0").update(bytes);
  for (const [relative, imageBytes] of [...collector.localInputs.entries()].sort(
    ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
  )) {
    hash
      .update("\0")
      .update(String(Buffer.byteLength(relative)))
      .update(":")
      .update(relative)
      .update("\0")
      .update(createHash("sha256").update(imageBytes).digest());
  }
  return {
    format,
    sourceSha256: hash.digest("hex"),
    title,
    author,
    digest,
    markdown,
    imageCount: collector.references,
    assets: [...collector.assets.values()],
    missingFields: author ? [] : ["author"],
  };
}

export async function prepareArticleImport(
  input: Parameters<typeof prepareArticleImportInternal>[0],
): Promise<PreparedArticleImport> {
  try {
    return await prepareArticleImportInternal(input);
  } catch (error) {
    if (error instanceof ArticleImportError) throw error;
    throw new ArticleImportError(
      "文章格式无法安全转换；请简化内容或另存为 UTF-8 文本后重试。",
      "article.conversion-failed",
    );
  }
}
