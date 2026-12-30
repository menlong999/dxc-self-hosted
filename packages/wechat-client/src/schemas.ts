import { z } from "zod";

import {
  publishingTitleSchema,
  publishingDigestSchema,
  publishingCropCoordinatesSchema,
  WECHAT_ARTICLE_CONTENT_BYTE_LIMIT,
  WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT,
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  wechatAuthorFits,
} from "@dxc/contracts";

function boundedNonBlankString(maximumLength: number) {
  return z
    .string()
    .min(1)
    .max(maximumLength)
    .refine((value) => value.trim().length > 0);
}

const accessTokenSchema = boundedNonBlankString(4_096);
const appIdSchema = z.string().regex(/^wx[A-Za-z0-9]{8,}$/u);
const mediaIdSchema = boundedNonBlankString(128);
const cropCoordinatesSchema = publishingCropCoordinatesSchema;

export const permanentImageUploadInputSchema = z
  .object({
    authorizerAccessToken: accessTokenSchema,
    authorizerAppId: appIdSchema,
    contentType: z.enum(["image/bmp", "image/gif", "image/jpeg", "image/png"]),
    data: z.custom<Uint8Array>(
      (value) =>
        value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= 10 * 1024 * 1024,
    ),
    filename: boundedNonBlankString(255).refine((value) => !/[\r\n"/\\]/u.test(value)),
  })
  .strict();

export const permanentImageUploadResponseSchema = z
  .object({
    media_id: mediaIdSchema,
    url: z.url().optional(),
  })
  .passthrough();

export const draftArticleInputSchema = z
  .object({
    author: boundedNonBlankString(WECHAT_AUTHOR_WIDTH_UNIT_LIMIT)
      .refine(wechatAuthorFits, "author exceeds the WeChat display-width limit")
      .optional(),
    commentsEnabled: z.boolean().default(false),
    content: z
      .string()
      .min(1)
      .max(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)
      .refine((value) => value.trim().length > 0)
      .refine((value) => Buffer.byteLength(value, "utf8") <= WECHAT_ARTICLE_CONTENT_BYTE_LIMIT),
    contentSourceUrl: z
      .url()
      .max(1_024)
      .refine((value) => Buffer.byteLength(value, "utf8") <= 1_024)
      .optional(),
    digest: publishingDigestSchema.refine((value) => value.trim().length > 0).optional(),
    onlyFansCanComment: z.boolean().default(false),
    picCrop1To1: cropCoordinatesSchema.optional(),
    picCrop235To1: cropCoordinatesSchema.optional(),
    showCoverPicture: z.literal(false).default(false),
    thumbMediaId: mediaIdSchema,
    title: publishingTitleSchema.refine((value) => value.trim().length > 0),
  })
  .strict()
  .superRefine((article, context) => {
    if (article.onlyFansCanComment && !article.commentsEnabled) {
      context.addIssue({
        code: "custom",
        message: "onlyFansCanComment requires commentsEnabled",
        path: ["onlyFansCanComment"],
      });
    }
  });

export const addDraftInputSchema = z
  .object({
    articles: z.array(draftArticleInputSchema).min(1).max(8),
    authorizerAccessToken: accessTokenSchema,
    authorizerAppId: appIdSchema,
  })
  .strict();

export const addDraftResponseSchema = z
  .object({
    media_id: mediaIdSchema,
  })
  .passthrough();

export const updateDraftInputSchema = z
  .object({
    article: draftArticleInputSchema,
    authorizerAccessToken: accessTokenSchema,
    authorizerAppId: appIdSchema,
    index: z.number().int().min(0).max(7).default(0),
    mediaId: mediaIdSchema,
  })
  .strict();

export const deleteDraftInputSchema = z
  .object({
    authorizerAccessToken: accessTokenSchema,
    authorizerAppId: appIdSchema,
    mediaId: mediaIdSchema,
  })
  .strict();

export const draftMutationResponseSchema = z
  .object({
    errcode: z.literal(0),
    errmsg: z.string().optional(),
  })
  .passthrough();

export const getDraftInputSchema = z
  .object({
    authorizerAccessToken: accessTokenSchema,
    authorizerAppId: appIdSchema,
    mediaId: mediaIdSchema,
  })
  .strict();

export const draftArticleResponseSchema = z
  .object({
    author: z.string().optional(),
    content: z.string(),
    content_source_url: z.string().optional(),
    digest: z.string().optional(),
    need_open_comment: z.number().int().min(0).max(1).optional(),
    only_fans_can_comment: z.number().int().min(0).max(1).optional(),
    show_cover_pic: z.number().int().min(0).max(1).optional(),
    thumb_media_id: mediaIdSchema,
    title: z.string().min(1),
    url: z.string().optional(),
  })
  .passthrough();

export const getDraftResponseSchema = z
  .object({
    create_time: z.number().int().nonnegative().optional(),
    news_item: z.array(draftArticleResponseSchema).min(1),
    update_time: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const wechatApiErrorResponseSchema = z
  .object({
    errcode: z.number().int(),
    errmsg: z.string().optional(),
  })
  .passthrough();

export const permanentImageUploadWireResponseSchema = z.union([
  permanentImageUploadResponseSchema,
  wechatApiErrorResponseSchema,
]);

export const articleImageUploadInputSchema = permanentImageUploadInputSchema.extend({
  contentType: z.enum(["image/jpeg", "image/png"]),
  data: z.custom<Uint8Array>(
    (value) =>
      value instanceof Uint8Array && value.byteLength > 0 && value.byteLength < 1024 * 1024,
  ),
});

export const articleImageUploadResponseSchema = z
  .object({
    url: z.url(),
  })
  .passthrough();

export const articleImageUploadWireResponseSchema = z.union([
  articleImageUploadResponseSchema,
  wechatApiErrorResponseSchema,
]);

export const addDraftWireResponseSchema = z.union([
  addDraftResponseSchema,
  wechatApiErrorResponseSchema,
]);

export const updateDraftWireResponseSchema = z.union([
  draftMutationResponseSchema,
  wechatApiErrorResponseSchema,
]);

export const deleteDraftWireResponseSchema = z.union([
  draftMutationResponseSchema,
  wechatApiErrorResponseSchema,
]);

export const getDraftWireResponseSchema = z.union([
  getDraftResponseSchema,
  wechatApiErrorResponseSchema,
]);

export type AddDraftInput = z.input<typeof addDraftInputSchema>;
export type DeleteDraftInput = z.input<typeof deleteDraftInputSchema>;
export type ArticleImageUploadInput = z.input<typeof articleImageUploadInputSchema>;
export type ArticleImageUploadResponse = z.infer<typeof articleImageUploadResponseSchema>;
export type DraftArticleInput = z.input<typeof draftArticleInputSchema>;
export type DraftArticleResponse = z.infer<typeof draftArticleResponseSchema>;
export type DraftMutationResponse = z.infer<typeof draftMutationResponseSchema>;
export type GetDraftInput = z.input<typeof getDraftInputSchema>;
export type GetDraftResponse = z.infer<typeof getDraftResponseSchema>;
export type PermanentImageUploadInput = z.input<typeof permanentImageUploadInputSchema>;
export type PermanentImageUploadResponse = z.infer<typeof permanentImageUploadResponseSchema>;
export type UpdateDraftInput = z.input<typeof updateDraftInputSchema>;
