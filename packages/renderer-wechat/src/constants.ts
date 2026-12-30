import {
  WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT,
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  wechatAuthorDisplayCharacters,
  wechatAuthorFits,
  wechatAuthorWidthUnits,
} from "@dxc/contracts";

export const WECHAT_TEMPLATE_ID = "wechat-minimal@1" as const;
export const WECHAT_RENDERER_VERSION = "0.2.1";

export const WECHAT_AUTHOR_CHARACTER_LIMIT = WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT;
export {
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  wechatAuthorDisplayCharacters,
  wechatAuthorFits,
  wechatAuthorWidthUnits,
};
export { WECHAT_DIGEST_CHARACTER_LIMIT, WECHAT_TITLE_CHARACTER_LIMIT } from "@dxc/contracts";

export const BRAND_COLOR = "#0f766e";
