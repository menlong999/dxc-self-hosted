import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT,
  WECHAT_ARTICLE_IMAGE_URL_CHARACTER_BUDGET,
} from "@dxc/contracts";

import {
  WECHAT_DIGEST_CHARACTER_LIMIT,
  canonicalizeWechatHtml,
  hasForbiddenWechatHtml,
  isSafeLogicalAssetPath,
  listWechatTemplates,
  normalizeLogicalAssetPath,
  renderWechatDocument,
  sanitizeWechatHtml,
  wechatSemanticSignature,
} from "../src/index.js";

const fixtureManifestSchema = z
  .object({
    schemaVersion: z.literal("1"),
    templateId: z.literal("wechat-minimal@1"),
    rendererVersion: z.string().min(1),
    cases: z.array(
      z
        .object({
          name: z.enum(["minimal", "full", "unsafe"]),
          sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
          htmlHash: z.string().regex(/^[a-f0-9]{64}$/u),
          preflightOk: z.boolean(),
          metrics: z
            .object({
              digestCharacters: z.number().int().nonnegative(),
              htmlCharacters: z.number().int().nonnegative(),
              imageCount: z.number().int().nonnegative(),
              externalLinkCount: z.number().int().nonnegative(),
              tableCount: z.number().int().nonnegative(),
            })
            .strict(),
        })
        .strict(),
    ),
  })
  .strict();

const templateGoldenSchema = z
  .object({
    source: z.literal("full.md"),
    templates: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)),
  })
  .strict();

function fixtureUrl(name: string): URL {
  return new URL(`../../../fixtures/renderer/${name}`, import.meta.url);
}

async function readFixture(name: string): Promise<string> {
  return readFile(fixtureUrl(name), "utf8");
}

function documentWith(digest: string, markdown: string): string {
  return `---
author: 边界测试
wechat_digest: ${digest}
wechat_cover_image: attachments/cover.png
---
# 边界标题

${markdown}
`;
}

describe("wechat-minimal@1 renderer", () => {
  it.each(["minimal", "full"])("matches the %s golden fixture", async (name) => {
    const source = await readFixture(`${name}.md`);
    const golden = (await readFixture(`${name}.golden.html`)).trim();

    expect(renderWechatDocument(source).html).toBe(golden);
  });

  it("transforms the full fixture without unsupported structures", async () => {
    const result = renderWechatDocument(await readFixture("full.md"));

    expect(result.preflight.ok).toBe(true);
    expect(result.preflight.metrics).toMatchObject({
      externalLinkCount: 2,
      imageCount: 1,
      tableCount: 1,
    });
    expect(result.preflight.warnings.map((issue) => issue.code)).toEqual(["REFERENCES_REBUILT"]);
    expect(result.html).not.toMatch(/<(?:a|table|hr)\b/iu);
    expect(result.html).not.toMatch(/\s(?:href|class|id)=/iu);
    expect(result.html).toContain("状态：完成");
    expect(result.html.match(/https:\/\/example\.com\/a/gu)).toHaveLength(1);
  });

  it("escapes raw HTML and rejects unsafe image sources", async () => {
    const result = renderWechatDocument(await readFixture("unsafe.md"));
    const errorCodes = result.preflight.errors.map((issue) => issue.code);
    const warningCodes = result.preflight.warnings.map((issue) => issue.code);

    expect(result.preflight.ok).toBe(false);
    expect(errorCodes).toEqual(["UNSAFE_COVER_PATH", "UNSAFE_IMAGE_SOURCE"]);
    expect(warningCodes).toEqual(["RAW_HTML_ESCAPED", "UNSAFE_LINK_REMOVED"]);
    expect(result.html).not.toMatch(/<(?:script|table)\b/iu);
    expect(hasForbiddenWechatHtml(result.html)).toBe(false);
  });

  it("is deterministic for identical input and renderer version", async () => {
    const source = await readFixture("full.md");
    const first = renderWechatDocument(source);
    const second = renderWechatDocument(source);

    expect(second).toEqual(first);
    expect(first.sourceHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.htmlHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("matches the platform-validation manifest", async () => {
    const manifest = fixtureManifestSchema.parse(
      JSON.parse(await readFixture("manifest.json")) as unknown,
    );

    for (const fixture of manifest.cases) {
      const result = renderWechatDocument(await readFixture(`${fixture.name}.md`));

      expect(result.templateId).toBe(manifest.templateId);
      expect(result.rendererVersion).toBe(manifest.rendererVersion);
      expect(result.sourceHash).toBe(fixture.sourceHash);
      expect(result.htmlHash).toBe(fixture.htmlHash);
      expect(result.preflight.ok).toBe(fixture.preflightOk);
      expect(result.preflight.metrics).toEqual(fixture.metrics);
    }
  });

  it("counts Unicode code points at the legacy digest boundary", () => {
    const acceptedDigest = "😀".repeat(WECHAT_DIGEST_CHARACTER_LIMIT);
    const rejectedDigest = `${acceptedDigest}😀`;

    expect(renderWechatDocument(documentWith(acceptedDigest, "正文。")).preflight.ok).toBe(true);
    expect(
      renderWechatDocument(documentWith(rejectedDigest, "正文。")).preflight.errors,
    ).toContainEqual({
      code: "DIGEST_TOO_LONG",
      path: "digest",
      message: "摘要超过微信草稿接口限制",
    });
  });

  it("rejects rendered HTML that already exceeds the WeChat character limit", () => {
    const result = renderWechatDocument(
      documentWith("摘要", "正".repeat(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)),
    );

    expect(result.preflight.ok).toBe(false);
    expect(result.preflight.errors).toContainEqual({
      code: "HTML_CHARACTER_LIMIT_EXCEEDED",
      path: "html",
      message: `渲染正文为 ${String(result.html.length)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，超过微信正文少于 2 万字符的限制；请在预览页选择较轻模板，或经作者决定精简内容后重新预览`,
    });
  });

  it("warns about estimated image URL expansion without rejecting content that still fits", () => {
    const markdown = `${"正".repeat(18_600)}\n\n![图一](attachments/one.png)\n\n![图二](attachments/two.png)\n\n![图三](attachments/three.png)`;
    const result = renderWechatDocument(documentWith("摘要", markdown));

    expect(result.html.length).toBeLessThanOrEqual(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT);
    expect(result.preflight.ok).toBe(true);
    expect(result.preflight.warnings).toContainEqual({
      code: "DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED",
      path: "html",
      message: `渲染正文为 ${String(result.html.length)} 个字符，包含 3 个图片引用；图片 URL 扩展后的估算容量为 ${String(result.html.length - "attachments/one.png".length - "attachments/two.png".length - "attachments/three.png".length + 3 * WECHAT_ARTICLE_IMAGE_URL_CHARACTER_BUDGET)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，将在取得实际微信图片 URL 后精确校验`,
    });
  });
});

describe("versioned cloud template catalog", () => {
  it("keeps a long multi-paragraph article within capacity in Morandi without changing its text", () => {
    const markdown = Array.from(
      { length: 66 },
      (_, i) => `第${i + 1}段：**重点**，${"正文".repeat(100)}。`,
    ).join("\n\n");
    const source = documentWith("摘要", markdown);
    const minimal = renderWechatDocument(source);
    const morandi = renderWechatDocument(source, { templateId: "wechat-morandi-forest@1" });
    expect(morandi.preflight.ok).toBe(true);
    expect(morandi.html.length).toBeLessThan(18_000);
    expect(wechatSemanticSignature(morandi.html).text).toBe(
      wechatSemanticSignature(minimal.html).text,
    );
    expect(hasForbiddenWechatHtml(morandi.html)).toBe(false);
  });

  it("renders every registered template from the same marked token stream", async () => {
    const golden = templateGoldenSchema.parse(
      JSON.parse(await readFixture("wemd-templates.golden.json")) as unknown,
    );
    const source = await readFixture(golden.source);
    const templates = listWechatTemplates();

    expect(templates.map((template) => template.id).sort()).toEqual(
      Object.keys(golden.templates).sort(),
    );

    for (const template of templates) {
      const result = renderWechatDocument(source, { templateId: template.id });
      expect(result.templateId).toBe(template.id);
      expect(result.htmlHash).toBe(golden.templates[template.id]);
      expect(result.preflight.ok).toBe(true);
      expect(hasForbiddenWechatHtml(result.html)).toBe(false);
      expect(result.html).not.toMatch(/\s(?:class|id|href)=/iu);
    }
  });
});

describe("wechat HTML security boundary", () => {
  it.each([
    ["attachments/image.png", true],
    ["./attachments/image.png", true],
    ["../outside.png", false],
    ["attachments/%2e%2e/outside.png", false],
    ["attachments//image.png", false],
    ["/absolute/image.png", false],
    ["C:\\private\\image.png", false],
    ["https://example.com/image.png", false],
    ["data:image/png;base64,AAAA", false],
  ])("classifies logical asset path %s", (path, expected) => {
    expect(isSafeLogicalAssetPath(path)).toBe(expected);
  });

  it.each([
    ["attachments/image.png", "attachments/image.png"],
    ["./attachments/image.png", "attachments/image.png"],
    ["attachments\\image.png", "attachments/image.png"],
    ["attachments/my%20image.png", "attachments/my image.png"],
    ["attachments/%2e%2e/outside.png", undefined],
    ["C:\\private\\image.png", undefined],
  ])("normalizes portable logical asset path %s", (input, expected) => {
    expect(normalizeLogicalAssetPath(input)).toBe(expected);
  });

  it("removes forbidden tags, attributes, protocols, and external CSS", () => {
    const unsafe =
      '<section class="bad"><style>p{color:red}</style><a href="javascript:alert(1)" onclick="alert(1)">链接</a><img src="data:image/png;base64,AAAA" onerror="alert(1)"></section>';
    const cleaned = sanitizeWechatHtml(unsafe);

    expect(hasForbiddenWechatHtml(unsafe)).toBe(true);
    expect(hasForbiddenWechatHtml(cleaned)).toBe(false);
    expect(cleaned).toBe("<section>链接<img /></section>");
  });

  it("canonicalizes only benign WeChat host rewrites", () => {
    const expected =
      '<section style="padding:12px;color:#1f2937"><p style="line-height:1.8;font-size:16px">正文</p><img src="https://mmbiz.qpic.cn/body" alt="正文图"></section>';
    const hostRewritten =
      '<section data-tools="135编辑器" class="rich_media_content" style="color: #1f2937; padding: 12px"><p class="host-paragraph" style="font-size:16px;line-height:1.8">正文</p><img data-ratio="1" alt="正文图" src="https://mmbiz.qpic.cn/body"></section>';

    expect(canonicalizeWechatHtml(hostRewritten)).toBe(canonicalizeWechatHtml(expected));
    expect(canonicalizeWechatHtml(expected.replace("正文</p>", "改写</p>"))).not.toBe(
      canonicalizeWechatHtml(expected),
    );
    expect(canonicalizeWechatHtml(expected.replace("#1f2937", "#ff0000"))).not.toBe(
      canonicalizeWechatHtml(expected),
    );
    expect(canonicalizeWechatHtml(expected.replace("/body", "/other"))).not.toBe(
      canonicalizeWechatHtml(expected),
    );
    expect(canonicalizeWechatHtml(`<div>${expected}</div>`)).not.toBe(
      canonicalizeWechatHtml(expected),
    );
  });

  it("normalizes WeChat data-src rewrites only for read-back verification", () => {
    const expected =
      '<section><p>正文</p><img src="https://mmbiz.qpic.cn/body?expected=1" alt="正文图"></section>';
    const readBack =
      '<section><p>正文</p><img alt="正文图" data-src="https://mmbiz.qpic.cn/body?wechat=1"></section>';
    const lazyReadBack =
      '<section><p>正文</p><img src="https://res.wx.qq.com/placeholder.png" data-src="https://mmbiz.qpic.cn/body?lazy=1" alt="正文图"></section>';

    expect(canonicalizeWechatHtml(readBack)).toBe(canonicalizeWechatHtml(expected));
    expect(wechatSemanticSignature(readBack)).toEqual(wechatSemanticSignature(expected));
    expect(wechatSemanticSignature(lazyReadBack)).toEqual(wechatSemanticSignature(expected));
    expect(sanitizeWechatHtml(readBack)).toBe('<section><p>正文</p><img alt="正文图" /></section>');
  });

  it("matches Tencent WeChat image identity without assuming rendition details", () => {
    const original =
      '<p><img src="http://mmbiz.qpic.cn/mmbiz_png/stable-token/0" alt="正文图"></p>';
    const renditions = ["640", "1080", "2048", "original.png"].map(
      (size) =>
        `<p><img data-src="https://mmbiz.qpic.cn/mmbiz_png/stable-token/${size}?wx_fmt=png&amp;from=appmsg" alt="正文图"></p>`,
    );

    for (const rendition of renditions) {
      expect(canonicalizeWechatHtml(rendition)).toBe(canonicalizeWechatHtml(original));
      expect(wechatSemanticSignature(rendition)).toEqual(wechatSemanticSignature(original));
    }
    expect(canonicalizeWechatHtml(original.replace("stable-token", "different-token"))).not.toBe(
      canonicalizeWechatHtml(original),
    );
    expect(canonicalizeWechatHtml(original.replace("mmbiz.qpic.cn", "example.com"))).not.toBe(
      canonicalizeWechatHtml(
        original.replace("mmbiz.qpic.cn", "example.com").replace("/0", "/640"),
      ),
    );
  });

  it("matches Tencent image tokens across WeChat regional namespace rewrites", () => {
    const png = '<p><img src="http://mmbiz.qpic.cn/mmbiz_png/stable-token/0" alt="正文图"></p>';
    const regional =
      '<p><img data-src="https://mmbiz.qpic.cn/sz_mmbiz_png/stable-token/640?from=appmsg" alt="正文图"></p>';

    expect(canonicalizeWechatHtml(regional)).toBe(canonicalizeWechatHtml(png));
    expect(wechatSemanticSignature(regional)).toEqual(wechatSemanticSignature(png));
    expect(canonicalizeWechatHtml(regional.replace("stable-token", "different-token"))).not.toBe(
      canonicalizeWechatHtml(png),
    );
    expect(canonicalizeWechatHtml(regional.replace("mmbiz.qpic.cn", "example.com"))).not.toBe(
      canonicalizeWechatHtml(png),
    );
  });

  it("uses the exact Tencent host and path token as the stable asset identity", () => {
    const token =
      "jyTnzcq7pKVvlVH1oOl73dAiapsAAVNzM7W2YrfgKcSzbroFIFz6NBTEzYl56EHCaLe4zZ4nsfxqHBysMXtGJvV2AvBezGsUw6WsnuwRhy6c";
    const submitted = `<img src="http://mmbiz.qpic.cn/mmbiz_png/${token}/0">`;
    const readBack = `<img data-src="https://mmbiz.qpic.cn/sz_mmbiz_png/${token}/640?from=appmsg">`;

    expect(canonicalizeWechatHtml(readBack)).toBe(canonicalizeWechatHtml(submitted));
    expect(canonicalizeWechatHtml(readBack.replace(token, `${token}-different`))).not.toBe(
      canonicalizeWechatHtml(submitted),
    );
    expect(canonicalizeWechatHtml(readBack.replace("mmbiz.qpic.cn", "example.com"))).not.toBe(
      canonicalizeWechatHtml(submitted),
    );
  });

  it("keeps unsafe or changed data-src images detectable", () => {
    const expected = '<p>正文<img src="https://mmbiz.qpic.cn/body" alt="正文图"></p>';
    const changed = '<p>正文<img data-src="https://mmbiz.qpic.cn/other" alt="正文图"></p>';
    const unsafe = '<p>正文<img data-src="javascript:alert(1)" alt="正文图"></p>';

    expect(wechatSemanticSignature(changed)).not.toEqual(wechatSemanticSignature(expected));
    expect(wechatSemanticSignature(unsafe)).toMatchObject({ images: [] });
    expect(canonicalizeWechatHtml(unsafe)).not.toContain("javascript:");
  });

  it("preserves CSS cascade order when declarations can override each other", () => {
    expect(canonicalizeWechatHtml('<p style="color:red;color:blue">正文</p>')).not.toBe(
      canonicalizeWechatHtml('<p style="color:blue;color:red">正文</p>'),
    );
    expect(canonicalizeWechatHtml('<p style="padding:12px;padding-left:4px">正文</p>')).not.toBe(
      canonicalizeWechatHtml('<p style="padding-left:4px;padding:12px">正文</p>'),
    );
  });

  it("preserves visible whitespace between inline elements", () => {
    const withSpace = "<p><strong>左侧</strong> <span>右侧</span></p>";
    const withFormattingWhitespace = "<p><strong>左侧</strong>\n  <span>右侧</span></p>";
    const withoutSpace = "<p><strong>左侧</strong><span>右侧</span></p>";
    const compactBlocks = "<section><p>第一段</p><p>第二段</p></section>";
    const formattedBlocks = "<section>\n  <p>第一段</p>\n  <p>第二段</p>\n</section>";

    expect(canonicalizeWechatHtml(withFormattingWhitespace)).toBe(
      canonicalizeWechatHtml(withSpace),
    );
    expect(canonicalizeWechatHtml(withSpace)).not.toBe(canonicalizeWechatHtml(withoutSpace));
    expect(canonicalizeWechatHtml(formattedBlocks)).toBe(canonicalizeWechatHtml(compactBlocks));
  });

  it("drops HTML comments instead of exposing their contents", () => {
    const result = renderWechatDocument(documentWith("短摘要", "<!-- internal note -->\n\n正文。"));

    expect(result.html).not.toContain("internal note");
    expect(result.preflight.warnings.map((issue) => issue.code)).toContain("HTML_COMMENT_REMOVED");
  });
});
