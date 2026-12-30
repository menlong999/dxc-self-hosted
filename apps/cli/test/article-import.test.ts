import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { WECHAT_DIGEST_CHARACTER_LIMIT } from "@dxc/renderer-wechat";
import { Marked } from "marked";
import type { Tokens } from "marked";

import {
  ARTICLE_IMPORT_SOURCE_MAXIMUM_BYTES,
  ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES,
  ArticleImportError,
  prepareArticleImport,
} from "../src/article-import.js";
import {
  PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES,
  PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT,
} from "../src/publishing-assets.js";
import { WorkflowCli } from "../src/workflow.js";

const directories: string[] = [];
async function fixture() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "dxc-import-")));
  directories.push(directory);
  const run = (
    source: string,
    metadata: { title?: string; author?: string; digest?: string } = {},
  ) =>
    prepareArticleImport({
      source,
      currentDirectory: directory,
      homeDirectory: directory,
      ...metadata,
    });
  return { directory, run };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries: Record<string, string | Buffer>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const compressed = deflateRawSync(bytes);
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    header.copy(record, 6, 4, 26);
    record.writeUInt16LE(filename.length, 28);
    record.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

function docx(body: string, additions: Record<string, string | Buffer> = {}): Buffer {
  return zip({
    "[Content_Types].xml":
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${body}</w:body></w:document>`,
    ...additions,
  });
}

async function png(color = "red") {
  return sharp({ create: { width: 2, height: 2, channels: 3, background: color } })
    .png()
    .toBuffer();
}

describe("safe article file import", () => {
  it("preserves Word table cell boundaries and literal pipes when parsed as GFM", async () => {
    const { directory, run } = await fixture();
    const row = (cells: string[]) =>
      `<w:tr>${cells.map((value) => `<w:tc><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`;
    await writeFile(
      path.join(directory, "article.docx"),
      docx(`<w:tbl>${row(["甲", "乙"])}${row(["A|B", "C"])}${row(["D", "E|F"])}</w:tbl>`),
    );
    const imported = await run("article.docx");
    const table = new Marked({ gfm: true })
      .lexer(imported.markdown)
      .find((token) => token.type === "table") as Tokens.Table | undefined;
    expect(table?.header.map((cell) => cell.text)).toEqual(["甲", "乙"]);
    expect(table?.rows.map((cells) => cells.map((cell) => cell.text))).toEqual([
      ["A|B", "C"],
      ["D", "E|F"],
    ]);
  });

  it("rejects multi-paragraph Word cells rather than silently breaking table rows", async () => {
    const { directory, run } = await fixture();
    await writeFile(
      path.join(directory, "article.docx"),
      docx(
        "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>标题</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
      ),
    );
    await expect(run("article.docx")).rejects.toHaveProperty(
      "actual",
      "docx.table-cell-unsupported",
    );
  });

  it.each(["docx", "txt"] as const)(
    "adopts a real %s source through inspect and titles confirmation without creating earlier stages",
    async (format) => {
      const { directory } = await fixture();
      const source = path.join(directory, `existing.${format}`);
      const original =
        format === "docx"
          ? docx("<w:p><w:r><w:t>保留现有稿件的材料与判断。</w:t></w:r></w:p>")
          : Buffer.from("保留现有稿件的材料与判断。\n", "utf8");
      await writeFile(source, original);
      const workflow = new WorkflowCli({
        currentDirectory: directory,
        homeDirectory: path.join(directory, "home"),
      });
      const inspected = await workflow.inspect({ source });
      expect(inspected.data.format).toBe(format === "txt" ? "text" : "docx");
      expect(inspected.data.content).toContain("保留现有稿件的材料与判断");
      expect(await readdir(directory)).toEqual([`existing.${format}`]);

      const projectDirectory = path.join(directory, "adopted");
      const started = await workflow.start({
        source,
        sourceSha256: inspected.data.sourceSha256,
        author: "原稿作者",
        from: "titles",
        directory: projectDirectory,
      });
      expect(started.data.workItem.stage).toBe("titles");
      const current = await workflow.next({ workItemId: started.data.workItem.workItemId });
      const completed = await workflow.complete(current.data.workItem.workItemId);
      expect(completed.data.workItem.nextAction.type).toBe("confirm-stage");
      const confirmed = await workflow.complete(completed.data.workItem.workItemId, true);
      expect(confirmed.data.workItem.stage).toBe("visual-plan");

      const artifacts = await readdir(path.join(projectDirectory, "artifacts"));
      for (const file of ["01-research.md", "02-brief.md", "03-outline.md"]) {
        expect(artifacts).not.toContain(file);
      }
      expect(
        await readFile(path.join(projectDirectory, "artifacts", "04-article.md"), "utf8"),
      ).toContain("保留现有稿件的材料与判断");
      expect(await readFile(source)).toEqual(original);
    },
  );

  it("rejects a validly compressed Word entry with an incorrect CRC", async () => {
    const { directory, run } = await fixture();
    const bytes = docx("<w:p><w:r><w:t>正文</w:t></w:r></w:p>");
    const centralHeader = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(centralHeader).toBeGreaterThan(0);
    const wrongCrc = (bytes.readUInt32LE(centralHeader + 16) + 1) >>> 0;
    bytes.writeUInt32LE(wrongCrc, 14);
    bytes.writeUInt32LE(wrongCrc, centralHeader + 16);
    await writeFile(path.join(directory, "article.docx"), bytes);
    await expect(run("article.docx")).rejects.toHaveProperty("actual", "docx.archive-invalid");
  });

  it("uses the publishing digest character limit for generated and explicit summaries", async () => {
    const { directory, run } = await fixture();
    await writeFile(
      path.join(directory, "article.txt"),
      "文".repeat(WECHAT_DIGEST_CHARACTER_LIMIT + 1),
    );
    expect(Array.from((await run("article.txt")).digest)).toHaveLength(
      WECHAT_DIGEST_CHARACTER_LIMIT,
    );
    const digest = "😀".repeat(WECHAT_DIGEST_CHARACTER_LIMIT);
    expect((await run("article.txt", { digest })).digest).toBe(digest);
    await expect(run("article.txt", { digest: digest + "文" })).rejects.toHaveProperty(
      "actual",
      "metadata.digest-too-long",
    );
  });

  it("normalizes BOM/CRLF, honors metadata and preserves Markdown body", async () => {
    const { directory, run } = await fixture();
    const original =
      "\ufeff---\r\ntitle: 原标题\r\nauthor: 原作者\r\ndigest: 原摘要\r\n---\r\n# 正文标题\r\n\r\n文字 **加粗**。\r\n\r\n| 甲 | 乙 |\r\n| --- | --- |\r\n| 一 | 二 |\r\n";
    await writeFile(path.join(directory, "article.md"), original);
    const imported = await run("article.md", { title: "新标题" });
    expect(imported).toMatchObject({
      format: "markdown",
      title: "新标题",
      author: "原作者",
      digest: "原摘要",
      missingFields: [],
      assets: [],
    });
    expect(imported.markdown).toContain("文字 **加粗**。\n\n| 甲 | 乙 |");
    expect(imported.markdown).not.toContain("\r");
    expect(await readFile(path.join(directory, "article.md"), "utf8")).toBe(original);
    expect((await run("article.md", { author: "别人" })).sourceSha256).toBe(imported.sourceSha256);
  });

  it("derives title and bounded digest, returning missing author", async () => {
    const { directory, run } = await fixture();
    await writeFile(path.join(directory, "article.md"), `# 真实标题\n\n${"材料".repeat(100)}`);
    const result = await run("article.md");
    expect(result.title).toBe("真实标题");
    expect(result.author).toBe("");
    expect(result.missingFields).toEqual(["author"]);
    expect(Array.from(result.digest).length).toBeLessThanOrEqual(120);
    expect(result.digest).toContain("材料");
  });

  it("imports local and reference images, hashes their bytes and leaves code literals alone", async () => {
    const { directory, run } = await fixture();
    const bytes = await png();
    await writeFile(path.join(directory, "image.png"), bytes);
    await writeFile(
      path.join(directory, "article.md"),
      '# 标题\n\n`![inline](image.png)`\n\n![inline](image.png)\n\n![引用][图]\n\n[图]: image.png "图标题"\n',
    );
    const result = await run("article.md");
    const target = `assets/imported/${createHash("sha256").update(bytes).digest("hex")}.png`;
    expect(result.assets).toEqual([{ relativePath: target, bytes }]);
    expect(result.imageCount).toBe(2);
    expect(result.markdown).toContain(`![inline](${target})`);
    expect(result.markdown).toContain(`![引用](${target} "图标题")`);
    expect(result.markdown).toContain("`![inline](image.png)`");
    await writeFile(path.join(directory, "image.png"), await png("blue"));
    expect((await run("article.md")).sourceSha256).not.toBe(result.sourceSha256);
  });

  it("preserves HTTPS images without downloading", async () => {
    const { directory, run } = await fixture();
    await writeFile(
      path.join(directory, "remote.md"),
      "# 标题\n\n![远程](https://example.com/image.png)",
    );
    const imported = await run("remote.md");
    expect(imported.markdown).toContain("https://example.com/image.png");
    expect(imported.imageCount).toBe(1);
    expect(imported.assets).toHaveLength(0);
  });

  it("counts mixed local and remote references independently of asset deduplication", async () => {
    const { directory, run } = await fixture();
    await writeFile(path.join(directory, "image.png"), await png());
    await writeFile(
      path.join(directory, "article.md"),
      "# 标题\n\n![本地一](image.png)\n\n![本地二](image.png)\n\n![远程一](https://example.com/a.png)\n\n![远程二](https://example.com/a.png)",
    );
    const imported = await run("article.md");
    expect(imported.imageCount).toBe(4);
    expect(imported.assets).toHaveLength(1);
  });

  it("reads UTF16 text and keeps literal punctuation as text", async () => {
    const { directory, run } = await fixture();
    await writeFile(
      path.join(directory, "原始材料.txt"),
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("原始 **材料**\r\n<script>例子</script>", "utf16le"),
      ]),
    );
    const result = await run("~/原始材料.txt");
    expect(result).toMatchObject({ format: "text", title: "原始材料", author: "" });
    expect(result.digest).toContain("原始 **材料**");
    expect(result.markdown).toContain("\\*\\*材料\\*\\*");
    expect(result.markdown.split("---\n").slice(2).join("---\n")).not.toContain("<script>");
  });

  it.each([
    "../outside.png",
    "/etc/passwd",
    "file:///etc/passwd",
    "%2e%2e/outside.png",
    "data:image/png;base64,eA==",
    "http://example.com/a.png",
  ])("rejects unsafe image path %s", async (source) => {
    const { directory, run } = await fixture();
    await writeFile(path.join(directory, "article.md"), `# 标题\n\n![图](${source})`);
    await expect(run("article.md")).rejects.toBeInstanceOf(ArticleImportError);
  });

  it.each(["<script>alert(1)</script>", "[点击](javascript:alert%281%29)", "<img src='x.png'>"])(
    "rejects active markup %s",
    async (body) => {
      const { directory, run } = await fixture();
      await writeFile(path.join(directory, "article.md"), `# 标题\n\n${body}`);
      await expect(run("article.md")).rejects.toBeInstanceOf(ArticleImportError);
    },
  );

  it("rejects source and ancestor symlinks and linked local images", async () => {
    const { directory, run } = await fixture();
    await mkdir(path.join(directory, "real"));
    await writeFile(path.join(directory, "real/article.md"), "# 标题\n\n正文");
    await symlink(path.join(directory, "real"), path.join(directory, "linked"));
    await symlink(path.join(directory, "real/article.md"), path.join(directory, "source.md"));
    await expect(run("linked/article.md")).rejects.toBeInstanceOf(ArticleImportError);
    await expect(run("source.md")).rejects.toBeInstanceOf(ArticleImportError);
    await writeFile(path.join(directory, "real/image.png"), await png());
    await symlink(path.join(directory, "real/image.png"), path.join(directory, "image.png"));
    await writeFile(path.join(directory, "article.md"), "# 标题\n\n![图](image.png)");
    await expect(run("article.md")).rejects.toBeInstanceOf(ArticleImportError);
  });

  it("rejects invalid encodings, empty and oversized sources", async () => {
    const { directory, run } = await fixture();
    for (const [name, bytes] of [
      ["invalid.txt", Buffer.from([0xc3, 0x28])],
      ["empty.md", Buffer.alloc(0)],
      ["big.txt", Buffer.alloc(ARTICLE_IMPORT_SOURCE_MAXIMUM_BYTES + 1, 65)],
    ] as const) {
      await writeFile(path.join(directory, name), bytes);
      await expect(run(name)).rejects.toBeInstanceOf(ArticleImportError);
    }
  });

  it("converts simple DOCX tables, headings and embedded images without touching the source", async () => {
    const { directory, run } = await fixture();
    const bytes = await png();
    const original = docx(
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Word 标题</w:t></w:r></w:p><w:p><w:r><w:t>正文</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>列一</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列二</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>值一</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值二</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="image1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>',
      {
        "word/styles.xml":
          '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>',
        "word/_rels/document.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="image1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.png"/></Relationships>',
        "word/media/image.png": bytes,
      },
    );
    await writeFile(path.join(directory, "article.docx"), original);
    const result = await run("article.docx", { author: "作者" });
    expect(result).toMatchObject({ format: "docx", title: "Word 标题", author: "作者" });
    expect(result.markdown).toContain("| 列一 | 列二 |");
    expect(result.markdown).toContain("| 值一 | 值二 |");
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0]?.bytes).toEqual(bytes);
    expect(await readFile(path.join(directory, "article.docx"))).toEqual(original);
  });

  it.each([
    "<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>",
    "<w:object/>",
    "<w:altChunk/>",
    "<w:drawing><a:graphic/></w:drawing>",
    "<w:tbl><w:tr><w:tc><w:tbl></w:tbl></w:tc></w:tr></w:tbl>",
  ])("rejects unsupported Word content %s", async (body) => {
    const { directory, run } = await fixture();
    await writeFile(path.join(directory, "article.docx"), docx(body));
    await expect(run("article.docx")).rejects.toHaveProperty(
      "actual",
      "docx.unsupported-complex-content",
    );
  });

  it("rejects malformed archives, expansion bombs and unsafe entry names", async () => {
    const { directory, run } = await fixture();
    for (const bytes of [
      Buffer.from("not a zip"),
      docx("<w:p/>", { "huge.bin": Buffer.alloc(40 * 1024 * 1024, 65) }),
      docx("<w:p/>", { "../escape.xml": "bad" }),
    ]) {
      await writeFile(path.join(directory, "article.docx"), bytes);
      await expect(run("article.docx")).rejects.toBeInstanceOf(ArticleImportError);
    }
  });
  it("enforces the final output byte limit including metadata and escaping", async () => {
    const { directory, run } = await fixture();
    await writeFile(path.join(directory, "article.txt"), "a");
    const options = { title: "标题", author: "作者", digest: "摘要" };
    const overhead = Buffer.byteLength((await run("article.txt", options)).markdown) - 1;
    await writeFile(
      path.join(directory, "article.txt"),
      "a".repeat(ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES - overhead),
    );
    expect(Buffer.byteLength((await run("article.txt", options)).markdown)).toBe(
      ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES,
    );
    await writeFile(
      path.join(directory, "article.txt"),
      "a".repeat(ARTICLE_IMPORT_OUTPUT_MAXIMUM_BYTES - overhead + 1),
    );
    await expect(run("article.txt", options)).rejects.toHaveProperty(
      "actual",
      "article.output-too-large",
    );
    await writeFile(path.join(directory, "article.txt"), "*".repeat(3 * 1024 * 1024));
    await expect(run("article.txt", options)).rejects.toHaveProperty(
      "actual",
      "article.output-too-large",
    );
  });

  it("enforces image bytes and total reference count, including remote images", async () => {
    const { directory, run } = await fixture();
    const image = await png();
    const valid = Buffer.concat([
      image,
      Buffer.alloc(PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES - image.length),
    ]);
    await writeFile(path.join(directory, "image.png"), valid);
    await writeFile(path.join(directory, "article.md"), "# 标题\n\n![图](image.png)");
    expect((await run("article.md")).assets[0]?.bytes.length).toBe(
      PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES,
    );
    await writeFile(path.join(directory, "image.png"), Buffer.concat([valid, Buffer.from([0])]));
    await expect(run("article.md")).rejects.toHaveProperty("actual", "file.too-large");
    await writeFile(
      path.join(directory, "article.md"),
      "# 标题\n\n" +
        "![图](https://example.com/a.png)\n\n".repeat(PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT),
    );
    expect((await run("article.md")).assets).toEqual([]);
    await writeFile(
      path.join(directory, "article.md"),
      "# 标题\n\n" +
        "![图](https://example.com/a.png)\n\n".repeat(PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT + 1),
    );
    await expect(run("article.md")).rejects.toHaveProperty("actual", "images.too-many");
  });

  it("converts Word lists and ordinary custom styles", async () => {
    const { directory, run } = await fixture();
    const original = docx(
      '<w:p><w:pPr><w:pStyle w:val="Custom"/></w:pPr><w:r><w:t>普通正文</w:t></w:r></w:p><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第一项</w:t></w:r></w:p><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第二项</w:t></w:r></w:p>',
      {
        "word/styles.xml":
          '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Custom"><w:name w:val="My Custom Style"/></w:style></w:styles>',
        "word/numbering.xml":
          '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
      },
    );
    await writeFile(path.join(directory, "article.docx"), original);
    const result = await run("article.docx");
    expect(result.markdown).toContain("普通正文");
    expect(result.markdown).toMatch(/- +第一项/u);
    expect(result.markdown).toMatch(/- +第二项/u);
  });

  it("rejects external Word image relationships without reading them", async () => {
    const { directory, run } = await fixture();
    await writeFile(
      path.join(directory, "article.docx"),
      docx("<w:p><w:r><w:t>正文</w:t></w:r></w:p>", {
        "word/_rels/document.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="image1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" TargetMode="External" Target="file:///etc/passwd"/></Relationships>',
      }),
    );
    await expect(run("article.docx")).rejects.toHaveProperty("actual", "docx.external-resource");
  });

  it("preserves UTF16 big endian text and escaped literal entities", async () => {
    const { directory, run } = await fixture();
    const bytes = Buffer.from("材料 &lt; \n第二行", "utf16le");
    bytes.swap16();
    await writeFile(
      path.join(directory, "article.txt"),
      Buffer.concat([Buffer.from([0xfe, 0xff]), bytes]),
    );
    const result = await run("article.txt");
    expect(result.markdown).toContain("&amp;lt;");
    expect(result.digest).toContain("材料 &lt;");
  });
});
