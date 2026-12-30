import { describe, expect, it } from "vitest";

import { wechatReaderVisibleText } from "../src/index.js";

describe("WeChat reader-visible text", () => {
  it("extracts the actual sanitized renderer output once", () => {
    const text = wechatReaderVisibleText(`
任何进入文章的**原句**都必须先核验。

[链接文字](https://example.com/secret) 和 \`行内代码\`。

![图片替代文字](assets/private.png)

原&#x53E5;；<em>原句</em>；<!-- 隐藏说明 -->

- [ ] 等待人工核验

| 项目 | 内容 |
| --- | --- |
| 状态 | 等待人工核验 |

\`\`\`
代码块文字
\`\`\`
`);
    const normalized = text.replace(/\s+/gu, "");

    expect(normalized).toContain("任何进入文章的原句都必须先核验");
    expect(normalized).toContain("链接文字和行内代码");
    expect(normalized).toContain("图片替代文字");
    expect(normalized).toContain("原&#x53E5;；<em>原句</em>");
    expect(normalized).toContain("☐等待人工核验");
    expect(normalized).toContain("状态内容：等待人工核验");
    expect(normalized).toContain("代码块文字");
    expect(text).toContain("https://example.com/secret");
    expect(text).not.toContain("assets/private.png");
    expect(text).not.toContain("隐藏说明");
    expect(text).toContain("<em>");
  });
});
