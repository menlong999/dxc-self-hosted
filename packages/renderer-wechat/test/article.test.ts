import { describe, expect, it } from "vitest";

import {
  ArticleDocumentValidationError,
  applyPublishingTitle,
  hashArticleBundle,
  parseArticleDocument,
  renderWechatArticle,
} from "../src/index.js";

const validDocument = `---
author: 测试作者
wechat_digest: 测试摘要
wechat_comments: 1
wechat_cover_image: attachments/cover.png
tags: [测试, 微信]
---
# 测试标题

正文。

![正文图](attachments/body.png)
`;

describe("article document contract", () => {
  it.each(["# **工作标题**\n\n", "工作标题\n===\n\n", "# 工作标题\r\n\r\n"])(
    "applies a selected title to the leading document heading: %s",
    (heading) => {
      const article = parseArticleDocument(
        `---\ntitle: 工作标题\nauthor: 作者\ndigest: 摘要\n---\n${heading}正文保留。\n\n# 后续章节\n\n其他内容。`,
      );
      const original = structuredClone(article);
      const published = applyPublishingTitle(article, "选定标题");
      const rendered = renderWechatArticle(published);
      expect(rendered.html).toContain("选定标题");
      expect(rendered.html).not.toContain("工作标题");
      expect(rendered.html).toContain("正文保留。");
      expect(rendered.html).toContain("后续章节");
      expect(article).toEqual(original);
      expect(applyPublishingTitle(published, "选定标题")).toEqual(published);
    },
  );

  it.each([
    "# 正文章节\n\n正文。",
    "正文在前。\n\n# 工作标题\n\n后续正文。",
    "```md\n# 工作标题\n```\n\n正文。",
    "## 工作标题\n\n正文。",
  ])("does not rewrite ordinary body or code when choosing a title: %s", (body) => {
    const article = parseArticleDocument(
      `---\ntitle: 工作标题\nauthor: 作者\ndigest: 摘要\n---\n${body}`,
    );
    expect(applyPublishingTitle(article, "选定标题")).toEqual({ ...article, title: "选定标题" });
  });

  it("treats selected titles as plain text even when they contain Markdown and HTML syntax", () => {
    const article = parseArticleDocument(
      "---\ntitle: 工作标题\nauthor: 作者\ndigest: 摘要\n---\n# 工作标题\n\n正文。",
    );
    const title = "![图](x) **标题** <b> & 选择";
    const published = applyPublishingTitle(article, title);
    const rendered = renderWechatArticle(published);
    expect(published.title).toBe(title);
    expect(rendered.html).not.toContain("<img");
    expect(rendered.html).not.toContain("<b>");
    expect(rendered.html).not.toContain("<strong");
    expect(rendered.html).toContain("&lt;b&gt;");
    expect(published.assets).toEqual(article.assets);
  });

  it.each(["# ![工作标题](assets/title.png)", "# [工作标题](https://example.com/source)"])(
    "preserves source content embedded in a heading: %s",
    (heading) => {
      const article = parseArticleDocument(
        `---\ntitle: 工作标题\nauthor: 作者\ndigest: 摘要\n---\n${heading}\n\n正文。`,
      );
      expect(applyPublishingTitle(article, "选定标题")).toEqual({ ...article, title: "选定标题" });
    },
  );

  it("normalizes legacy frontmatter into the article bundle schema", () => {
    const article = parseArticleDocument(validDocument);

    expect(article).toEqual({
      schemaVersion: "1",
      title: "测试标题",
      author: "测试作者",
      digest: "测试摘要",
      coverImage: "attachments/cover.png",
      commentsEnabled: true,
      tags: ["测试", "微信"],
      markdown: "# 测试标题\n\n正文。\n\n![正文图](attachments/body.png)",
      assets: [
        {
          logicalPath: "attachments/cover.png",
          role: "cover",
        },
        {
          logicalPath: "attachments/body.png",
          role: "inline",
        },
      ],
    });
  });

  it("accepts normalized aliases and an explicit title", () => {
    const article = parseArticleDocument(`---
title: Frontmatter 标题
author: 测试作者
digest: 测试摘要
commentsEnabled: false
coverImage: attachments/cover.png
---
正文没有一级标题。
`);

    expect(article.title).toBe("Frontmatter 标题");
    expect(article.commentsEnabled).toBe(false);
  });

  it("canonicalizes Windows separators and URL-encoded image names", () => {
    const article = parseArticleDocument(`---
title: 跨平台图片
author: 测试作者
digest: Windows 和 macOS 使用同一图片逻辑路径
coverImage: assets\\visuals\\cover%20image.png
tags: []
---
![正文图](assets\\visuals\\body%20image.png)
`);

    expect(article.coverImage).toBe("assets/visuals/cover image.png");
    expect(article.assets).toEqual([
      { logicalPath: "assets/visuals/cover image.png", role: "cover" },
      { logicalPath: "assets/visuals/body image.png", role: "inline" },
    ]);
  });

  it("accepts an Agent-recommended template without making it a local renderer authority", () => {
    const article = parseArticleDocument(`---
title: 模板建议文章
author: 测试作者
digest: 模板建议摘要
coverImage: attachments/cover.png
dxc_wechat_template_hint: wechat-knowledge-base@1
---
正文。
`);

    expect(article.templateHint).toBe("wechat-knowledge-base@1");
  });

  it("accepts the optional DxC stage contract without rendering it", () => {
    const article = parseArticleDocument(`---
title: 阶段契约文章
author: 测试作者
digest: 阶段契约测试摘要
coverImage: assets/cover.png
tags: [测试]
dxc:
  contract: dxc-content-stage@1
  workflowId: dxc-article@1
  projectId: 8c23a902-341a-46d2-b4df-d97f08327894
  stage: article
  skill: dxc-article-write@0.1.0
  createdAt: 2026-07-29T00:00:00.000Z
  artifactStatus: awaiting-user
  inputs:
    - kind: brief
      path: artifacts/02-brief.md
      sha256: ${"a".repeat(64)}
    - kind: outline
      path: artifacts/03-outline.md
      sha256: ${"b".repeat(64)}
---
正文。
`);

    expect(article.title).toBe("阶段契约文章");
    expect(article.markdown).toBe("正文。");
  });

  it("reports field paths without echoing invalid source values", () => {
    const secretLikeValue = "secret-value-that-must-not-leak";
    let caught: unknown;

    try {
      parseArticleDocument(`---
author: 42
wechat_digest: ${secretLikeValue}
wechat_cover_image: attachments/cover.png
---
# 标题
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ArticleDocumentValidationError);
    if (!(caught instanceof ArticleDocumentValidationError)) {
      throw new Error("Expected ArticleDocumentValidationError");
    }

    expect(caught.code).toBe("FRONTMATTER_INVALID");
    expect(caught.paths).toContain("author");
    expect(caught.message).not.toContain(secretLikeValue);
  });

  it("reports every unknown frontmatter key without echoing its value", () => {
    const secretLikeValue = "private-scaffold-value";
    let caught: unknown;

    try {
      parseArticleDocument(`---
title: 未知字段
author: 测试作者
dxcScaffold: false
legacyPrivateField: ${secretLikeValue}
---
正文。
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ArticleDocumentValidationError);
    if (!(caught instanceof ArticleDocumentValidationError)) {
      throw new Error("Expected ArticleDocumentValidationError");
    }

    expect(caught.code).toBe("FRONTMATTER_INVALID");
    expect(caught.paths).toEqual(["dxcScaffold", "legacyPrivateField"]);
    expect(caught.unknownPaths).toEqual(["dxcScaffold", "legacyPrivateField"]);
    expect(caught.message).not.toContain(secretLikeValue);
  });

  it("distinguishes missing required fields from unknown fields", () => {
    let caught: unknown;
    try {
      parseArticleDocument("---\ntitle: 缺少作者\ndigest: 测试\n---\n正文。\n");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ArticleDocumentValidationError);
    if (!(caught instanceof ArticleDocumentValidationError)) {
      throw new Error("Expected ArticleDocumentValidationError");
    }
    expect(caught.paths).toContain("author");
    expect(caught.unknownPaths).toEqual([]);
  });

  it("produces a stable source hash and changes it when source content changes", () => {
    const article = parseArticleDocument(validDocument);
    const firstHash = hashArticleBundle(article);
    const secondHash = hashArticleBundle(article);
    const changedHash = hashArticleBundle({
      ...article,
      markdown: `${article.markdown}\n\n新增一行。`,
    });

    expect(firstHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(secondHash).toBe(firstHash);
    expect(changedHash).not.toBe(firstHash);
  });
});
