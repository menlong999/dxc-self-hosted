import type { WechatTemplateId } from "@dxc/contracts";

export interface WechatTemplateStyles {
  readonly blockquote: string;
  readonly code: string;
  readonly codeSection: string;
  readonly deletion: string;
  readonly emphasis: string;
  readonly heading1: string;
  readonly heading2: string;
  readonly heading3: string;
  readonly heading4: string;
  readonly horizontalRule: string;
  readonly image: string;
  readonly inlineCode: string;
  readonly orderedList: string;
  readonly paragraph: string;
  readonly referenceItem: string;
  readonly referenceSection: string;
  readonly root: string;
  readonly tableRow: string;
  readonly tableSection: string;
  readonly unorderedList: string;
}

export interface WechatTemplate {
  readonly description: string;
  readonly id: WechatTemplateId;
  readonly name: string;
  readonly styles: WechatTemplateStyles;
}

interface WemDThemeRecipe {
  readonly accent: string;
  readonly accentText?: string;
  readonly body: string;
  readonly fontFamily: string;
  readonly headingBackground?: string;
  readonly headingBorder?: string;
  readonly headingColor: string;
  readonly headingShadow?: string;
  readonly headingTextAlign?: "center" | "left";
  readonly headingWeight?: number;
  readonly muted: string;
  readonly paragraphSpacing: string;
  readonly quoteBackground: string;
  readonly rootBorder?: string;
  readonly titleBackground?: string;
  readonly titleBorder?: string;
  readonly titleShadow?: string;
  readonly titleTextAlign?: "center" | "left";
}

function compact(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined).join(";");
}

function wemdDerivedStyles(recipe: WemDThemeRecipe): WechatTemplateStyles {
  const titleTextAlign = recipe.titleTextAlign ?? "center";
  const headingTextAlign = recipe.headingTextAlign ?? "left";
  const headingWeight = recipe.headingWeight ?? 700;
  const accentText = recipe.accentText ?? "#fff";

  return Object.freeze({
    root: compact([
      `font-family:${recipe.fontFamily}`,
      "font-size:16px",
      "line-height:1.8",
      `color:${recipe.body}`,
      "word-break:break-word",
      recipe.rootBorder,
    ]),
    heading1: compact([
      "font-size:25px",
      `font-weight:${headingWeight}`,
      "line-height:1.35",
      "margin:44px 0 30px",
      "padding:12px 16px",
      `text-align:${titleTextAlign}`,
      `color:${recipe.headingColor}`,
      recipe.titleBackground === undefined ? undefined : `background:${recipe.titleBackground}`,
      recipe.titleBorder,
      recipe.titleShadow,
      "letter-spacing:1px",
    ]),
    heading2: compact([
      "font-size:19px",
      `font-weight:${headingWeight}`,
      "line-height:1.45",
      "margin:34px 0 16px",
      "padding:8px 12px",
      `text-align:${headingTextAlign}`,
      `color:${recipe.headingBackground === undefined ? recipe.accent : accentText}`,
      recipe.headingBackground === undefined ? undefined : `background:${recipe.headingBackground}`,
      recipe.headingBorder ?? `border-left:4px solid ${recipe.accent}`,
      recipe.headingShadow,
    ]),
    heading3: compact([
      "font-size:17px",
      "font-weight:700",
      "line-height:1.5",
      "margin:26px 0 10px",
      `color:${recipe.accent}`,
      `border-bottom:1px solid ${recipe.accent}`,
      "padding-bottom:4px",
    ]),
    heading4: `font-size:16px;font-weight:700;line-height:1.5;margin:20px 0 8px;color:${recipe.headingColor}`,
    paragraph: `margin:${recipe.paragraphSpacing};line-height:1.85;color:${recipe.body};letter-spacing:0.2px;text-align:justify`,
    blockquote: `margin:20px 0;padding:14px 16px;background:${recipe.quoteBackground};border-left:4px solid ${recipe.accent};color:${recipe.body}`,
    unorderedList: "margin:14px 0;padding-left:1.4em",
    orderedList: "margin:14px 0;padding-left:1.6em",
    image: "display:block;max-width:100%;height:auto;margin:20px auto;border-radius:4px",
    horizontalRule: `margin:30px 0;border-top:1px solid ${recipe.accent}`,
    emphasis: "font-style:italic",
    deletion: "text-decoration:line-through",
    inlineCode: `color:${recipe.accent};background:${recipe.quoteBackground};padding:1px 4px;border-radius:3px`,
    codeSection: `margin:18px 0;padding:14px 16px;background:${recipe.quoteBackground};border:1px solid ${recipe.accent};border-radius:4px;word-break:break-word`,
    code: `display:block;font-size:14px;line-height:1.7;color:${recipe.body}`,
    tableSection: `margin:18px 0;border-top:2px solid ${recipe.accent}`,
    tableRow: `margin:0;padding:10px 12px;border-bottom:1px solid ${recipe.muted};background:${recipe.quoteBackground}`,
    referenceSection: `font-size:13px;line-height:1.6;color:${recipe.muted};word-break:break-all`,
    referenceItem: "margin:10px 0",
  });
}

const minimalStyles: WechatTemplateStyles = Object.freeze({
  root: "font-size:16px;line-height:1.8;color:#333",
  heading1: "font-size:24px;line-height:1.4;margin:0 0 24px;color:#111",
  heading2:
    "font-size:20px;line-height:1.5;margin:32px 0 12px;padding-left:10px;border-left:4px solid #0f766e;color:#111",
  heading3: "font-size:17px;line-height:1.5;margin:24px 0 8px;color:#0f766e",
  heading4: "font-size:16px;line-height:1.5;margin:20px 0 8px;color:#111",
  paragraph: "margin:14px 0",
  blockquote:
    "margin:20px 0;padding:14px 16px;background:#f3f8f7;border-left:4px solid #0f766e;color:#36534f",
  unorderedList: "margin:12px 0;padding-left:1.4em",
  orderedList: "margin:12px 0;padding-left:1.6em",
  image: "display:block;max-width:100%;height:auto;margin:18px auto;border-radius:6px",
  horizontalRule: "margin:28px 0;border-top:1px solid #e5e7eb",
  emphasis: "font-style:italic",
  deletion: "text-decoration:line-through",
  inlineCode: "color:#0f766e;background:#f3f4f6;padding:1px 4px;border-radius:3px",
  codeSection:
    "margin:16px 0;padding:14px 16px;background:#f6f7f8;border:1px solid #e5e7eb;border-radius:6px;word-break:break-word",
  code: "display:block;font-size:14px;line-height:1.7;color:#30343b",
  tableSection: "margin:16px 0;border-top:2px solid #0f766e",
  tableRow: "margin:0;padding:10px 12px;border-bottom:1px solid #e5e7eb;background:#fafafa",
  referenceSection: "font-size:13px;line-height:1.6;color:#6b7280;word-break:break-all",
  referenceItem: "margin:10px 0",
});

const wemdTemplates: readonly WechatTemplate[] = [
  {
    id: "wechat-academic-paper@1",
    name: "学术论文",
    description: "基于 WeMD Academic Paper 的严谨衬线排版。",
    styles: wemdDerivedStyles({
      accent: "#800000",
      body: "#1a1a1a",
      fontFamily: "Times New Roman,Songti SC,SimSun,serif",
      headingBorder: "border-bottom:2px solid #000",
      headingColor: "#000",
      muted: "#8a8a8a",
      paragraphSpacing: "16px 0",
      quoteBackground: "#f7f7f7",
      titleBorder: "border-bottom:1px solid #000",
    }),
  },
  {
    id: "wechat-aurora-glass@1",
    name: "极光玻璃",
    description: "基于 WeMD Aurora Glass 的蓝紫渐变感配色。",
    styles: wemdDerivedStyles({
      accent: "#4158D0",
      body: "#444",
      fontFamily: "PingFang SC,Hiragino Sans GB,Microsoft YaHei,sans-serif",
      headingBackground: "#4158D0",
      headingColor: "#fff",
      headingShadow: "box-shadow:0 4px 10px #c850c0",
      muted: "#8b8b9a",
      paragraphSpacing: "22px 0",
      quoteBackground: "#f4f1ff",
      titleBorder: "border-bottom:2px solid #c850c0",
    }),
  },
  {
    id: "wechat-bauhaus@1",
    name: "包豪斯",
    description: "基于 WeMD Bauhaus 的红蓝几何视觉。",
    styles: wemdDerivedStyles({
      accent: "#1976D2",
      body: "#333",
      fontFamily: "PingFang SC,Microsoft YaHei,sans-serif",
      headingColor: "#111",
      headingBorder: "border-left:10px solid #1976D2",
      muted: "#d7d7d7",
      paragraphSpacing: "24px 0",
      quoteBackground: "#fff8e1",
      rootBorder: "border-top:8px solid #d32f2f;border-bottom:8px solid #1976d2",
      titleBackground: "#D32F2F",
      titleBorder: "border:2px solid #111",
      titleShadow: "box-shadow:5px 5px 0 #111",
      titleTextAlign: "left",
    }),
  },
  {
    id: "wechat-cyberpunk-neon@1",
    name: "赛博霓虹",
    description: "基于 WeMD Cyberpunk Neon 的青粉高对比风格。",
    styles: wemdDerivedStyles({
      accent: "#00F3FF",
      body: "#444",
      fontFamily: "PingFang SC,Microsoft YaHei,sans-serif",
      headingBackground: "#00F3FF",
      headingColor: "#12161F",
      muted: "#7b7f8a",
      paragraphSpacing: "22px 0",
      quoteBackground: "#f2fdff",
      titleBackground: "#e8ffff",
      titleBorder: "border:2px solid #00f3ff",
      titleShadow: "box-shadow:4px 4px 0 #ff00c1",
    }),
  },
  {
    id: "wechat-knowledge-base@1",
    name: "知识库",
    description: "基于 WeMD Knowledge Base 的清晰笔记结构。",
    styles: wemdDerivedStyles({
      accent: "#37352F",
      body: "#37352F",
      fontFamily: "PingFang SC,Segoe UI,Helvetica Neue,sans-serif",
      headingBackground: "#F7F6F3",
      headingColor: "#37352F",
      muted: "#8a8883",
      paragraphSpacing: "16px 0",
      quoteBackground: "#f7f6f3",
      titleBorder: "border-bottom:1px solid #e3e2e0",
      titleTextAlign: "left",
    }),
  },
  {
    id: "wechat-luxury-gold@1",
    name: "轻奢鎏金",
    description: "基于 WeMD Luxury Gold 的留白与金色装饰。",
    styles: wemdDerivedStyles({
      accent: "#9E8045",
      body: "#444",
      fontFamily: "Songti SC,SimSun,STSong,Georgia,serif",
      headingColor: "#9E8045",
      headingTextAlign: "center",
      muted: "#9a927f",
      paragraphSpacing: "30px 0",
      quoteBackground: "#fbf8f0",
      titleBorder: "border-bottom:1px solid #000",
    }),
  },
  {
    id: "wechat-morandi-forest@1",
    name: "莫兰迪森林",
    description: "基于 WeMD Morandi Forest 的柔和自然色调。",
    styles: wemdDerivedStyles({
      accent: "#4F6F52",
      body: "#3A4D39",
      fontFamily: "Optima,Georgia,PingFang SC,Microsoft YaHei,serif",
      headingColor: "#1A261D",
      headingBorder: "border-left:5px solid #4f6f52;border-bottom:1px solid #e8ebe9",
      muted: "#829080",
      paragraphSpacing: "26px 0",
      quoteBackground: "#f1f4f0",
      titleBackground: "#f1f4f0",
      titleBorder: "border:1px solid #739072",
    }),
  },
  {
    id: "wechat-neo-brutalism@1",
    name: "新粗野主义",
    description: "基于 WeMD Neo Brutalism 的硬边框高对比视觉。",
    styles: wemdDerivedStyles({
      accent: "#6A00FF",
      body: "#111",
      fontFamily: "PingFang SC,Helvetica Neue,Microsoft YaHei,sans-serif",
      headingBackground: "#6A00FF",
      headingColor: "#fff",
      headingShadow: "box-shadow:4px -4px 0 #000",
      muted: "#707070",
      paragraphSpacing: "24px 0",
      quoteBackground: "#f4f4f4",
      titleBackground: "#CCFF00",
      titleBorder: "border:3px solid #000",
      titleShadow: "box-shadow:6px 6px 0 #000",
    }),
  },
  {
    id: "wechat-receipt@1",
    name: "票据",
    description: "基于 WeMD Receipt 的打印票据风格。",
    styles: wemdDerivedStyles({
      accent: "#000",
      body: "#222",
      fontFamily: "Courier New,SimSun,Songti SC,monospace",
      headingBackground: "#000",
      headingColor: "#000",
      headingTextAlign: "center",
      muted: "#777",
      paragraphSpacing: "18px 0",
      quoteBackground: "#f5f5f5",
      rootBorder: "border-top:5px dashed #111;border-bottom:5px dashed #111",
      titleBorder: "border-top:2px dashed #000;border-bottom:2px dashed #000",
    }),
  },
  {
    id: "wechat-sunset-film@1",
    name: "落日电影",
    description: "基于 WeMD Sunset Film 的复古电影色彩。",
    styles: wemdDerivedStyles({
      accent: "#B33D25",
      body: "#5D4037",
      fontFamily: "Songti SC,SimSun,STSong,Georgia,serif",
      headingBackground: "#B33D25",
      headingColor: "#B33D25",
      headingShadow: "box-shadow:4px 4px 0 #ead8cf",
      muted: "#987d70",
      paragraphSpacing: "26px 0",
      quoteBackground: "#fff7ef",
      titleBorder: "border-top:4px double #b33d25;border-bottom:1px solid #b33d25",
    }),
  },
];

export const WECHAT_TEMPLATES: readonly WechatTemplate[] = Object.freeze([
  {
    id: "wechat-minimal@1",
    name: "极简",
    description: "DxC 原有的轻量公众号排版。",
    styles: minimalStyles,
  },
  ...wemdTemplates,
]);

const templatesById = new Map(WECHAT_TEMPLATES.map((template) => [template.id, template]));

export function getWechatTemplate(templateId: WechatTemplateId): WechatTemplate {
  const template = templatesById.get(templateId);
  if (template === undefined) {
    throw new TypeError(`Unknown WeChat template: ${templateId}`);
  }
  return template;
}

export function listWechatTemplates(): readonly Pick<
  WechatTemplate,
  "description" | "id" | "name"
>[] {
  return WECHAT_TEMPLATES.map(({ description, id, name }) => ({ description, id, name }));
}
