---
author: 安全测试
wechat_digest: 验证恶意输入不会进入最终 HTML
wechat_cover_image: ../outside-cover.png
---

# 安全样例

<script>alert("x")</script>

<table><tr><td>不可信表格</td></tr></table>

[危险协议](<javascript:alert(1)>)

![远程图片](https://example.com/image.png)

![越界图片](../outside.png)

<img src="x" onerror="alert(1)">
