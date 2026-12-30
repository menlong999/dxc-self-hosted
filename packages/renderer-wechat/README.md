# `@dxc/renderer-wechat`

DxC 的 Markdown token 渲染、HTML allowlist（允许清单）清洗和结构化预检包。

当前提供固定、版本化的实例模板目录：既有 `wechat-minimal@1` 和十套 [WeMD](../../THIRD_PARTY_NOTICES.md) MIT 设计派生
模板。渲染仍使用 DxC 的 `marked` token renderer（令牌渲染器）和 HTML allowlist，不引入
WeMD 允许原始 HTML 的解析器；不支持自定义 CSS、模板市场或任意 HTML。

## 输入

`parseArticleDocument()` 接受带 YAML frontmatter 的 Markdown。兼容旧字段：

- `wechat_digest` / `digest`
- `wechat_comments` / `commentsEnabled`
- `wechat_cover_image` / `coverImage`

标题优先读取 `title`，否则读取正文第一个一级标题。封面和正文图片只保留文章包内的安全相对路径；绝对路径、上级目录、远程 URL 和 `data:` URL 会使预检失败。

## 输出

`renderWechatDocument()` 返回：

- `sourceHash`：规范化文章包的 SHA-256；
- `htmlHash`：清洗后 HTML 的 SHA-256；
- 固定模板与 renderer（渲染器）版本；
- 清洗后的 HTML；
- `errors`、`warnings` 和计数指标。

相同文章包、模板和渲染器版本必须得到完全相同的 HTML 与哈希。

`fixtures/renderer/manifest.json` 固定当前 fixture 的版本、哈希、预检状态和指标，测试会在每次变更后重新计算并比对。

## 安全边界

- 原始 HTML 一律转义为普通文本；
- Markdown 外链正文只保留文字，HTTP(S) URL 去重后在文末显示为纯文本；
- 不输出 `<a>`、`href`、`class`、`id`、`<table>`、脚本、表单或事件属性；
- GFM 表格转换为有限的 `<section>` / `<p>` 结构；
- 输出在返回前经过 `sanitize-html` 的标签、属性和样式允许清单。

摘要按微信草稿接口的 120 字上限校验。渲染器不再保留来源不明的 HTML 20,000 字符限制。
