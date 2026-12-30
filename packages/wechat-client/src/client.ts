import { z } from "zod";

import { asSideEffectOutcomeUnknown, WechatClientError } from "./errors.js";
import {
  addDraftInputSchema,
  addDraftResponseSchema,
  addDraftWireResponseSchema,
  articleImageUploadInputSchema,
  articleImageUploadResponseSchema,
  articleImageUploadWireResponseSchema,
  deleteDraftInputSchema,
  deleteDraftWireResponseSchema,
  draftMutationResponseSchema,
  getDraftInputSchema,
  getDraftResponseSchema,
  getDraftWireResponseSchema,
  permanentImageUploadInputSchema,
  permanentImageUploadResponseSchema,
  permanentImageUploadWireResponseSchema,
  updateDraftInputSchema,
  updateDraftWireResponseSchema,
  wechatApiErrorResponseSchema,
  type AddDraftInput,
  type ArticleImageUploadInput,
  type ArticleImageUploadResponse,
  type DeleteDraftInput,
  type GetDraftInput,
  type GetDraftResponse,
  type PermanentImageUploadInput,
  type PermanentImageUploadResponse,
  type UpdateDraftInput,
} from "./schemas.js";
import { WechatApiSecurityTransport, type WechatApiSecurityDependencies } from "./security.js";

const DEFAULT_API_BASE_URL = "https://api.weixin.qq.com";

export type WechatApiClientOptions = WechatApiSecurityDependencies & {} & {
  readonly directAppId: string;
};

const directAccessTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new WechatClientError("WECHAT_REQUEST_INVALID");
  }
  return result.data;
}

function parseApiResponse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const apiError = wechatApiErrorResponseSchema.safeParse(payload);
  if (apiError.success && apiError.data.errcode !== 0) {
    throw new WechatClientError("WECHAT_API_REJECTED", {
      wechatErrorCode: apiError.data.errcode,
    });
  }

  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new WechatClientError("WECHAT_RESPONSE_INVALID");
  }
  return result.data;
}

export class WechatApiClient {
  readonly #apiBaseUrl: URL;
  readonly #transport: WechatApiSecurityTransport;

  constructor(options: WechatApiClientOptions) {
    this.#apiBaseUrl = new URL(DEFAULT_API_BASE_URL);

    this.#transport = new WechatApiSecurityTransport(options, {
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
      ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
    });
  }

  async getStableAccessToken(
    appSecret: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    if (!appSecret) {
      throw new WechatClientError("WECHAT_REQUEST_INVALID");
    }
    const payload = await this.#transport.postPlainJson({
      body: {
        appid: this.#transport.appId,
        force_refresh: false,
        grant_type: "client_credential",
        secret: appSecret,
      },
      responseSchema: directAccessTokenSchema.or(wechatApiErrorResponseSchema),
      url: this.#url("/cgi-bin/stable_token"),
    });
    const token = parseApiResponse(directAccessTokenSchema, payload);
    return { accessToken: token.access_token, expiresIn: token.expires_in };
  }

  async uploadPermanentImage(
    input: PermanentImageUploadInput,
  ): Promise<PermanentImageUploadResponse> {
    const parsed = parseInput(permanentImageUploadInputSchema, input);
    const url = this.#url("/cgi-bin/material/add_material");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);
    url.searchParams.set("type", "image");
    try {
      const payload = await this.#transport.postPlainMultipart({
        file: {
          contentType: parsed.contentType,
          data: parsed.data,
          fieldName: "media",
          filename: parsed.filename,
        },
        responseSchema: permanentImageUploadWireResponseSchema,
        url,
      });
      return parseApiResponse(permanentImageUploadResponseSchema, payload);
    } catch (error) {
      throw asSideEffectOutcomeUnknown(error);
    }
  }

  async uploadArticleImage(input: ArticleImageUploadInput): Promise<ArticleImageUploadResponse> {
    const parsed = parseInput(articleImageUploadInputSchema, input);
    const url = this.#url("/cgi-bin/media/uploadimg");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);
    try {
      const payload = await this.#transport.postPlainMultipart({
        file: {
          contentType: parsed.contentType,
          data: parsed.data,
          fieldName: "media",
          filename: parsed.filename,
        },
        responseSchema: articleImageUploadWireResponseSchema,
        url,
      });
      return parseApiResponse(articleImageUploadResponseSchema, payload);
    } catch (error) {
      throw asSideEffectOutcomeUnknown(error);
    }
  }

  async addDraft(input: AddDraftInput): Promise<{ readonly mediaId: string }> {
    const parsed = parseInput(addDraftInputSchema, input);
    const url = this.#url("/cgi-bin/draft/add");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);

    try {
      const payload = await this.#transport.postPlainJson({
        body: {
          articles: parsed.articles.map((article) => ({
            article_type: "news",
            ...(article.author === undefined ? {} : { author: article.author }),
            content: article.content,
            ...(article.contentSourceUrl === undefined
              ? {}
              : { content_source_url: article.contentSourceUrl }),
            ...(article.digest === undefined ? {} : { digest: article.digest }),
            need_open_comment: article.commentsEnabled ? 1 : 0,
            only_fans_can_comment: article.onlyFansCanComment ? 1 : 0,
            ...(article.picCrop1To1 === undefined ? {} : { pic_crop_1_1: article.picCrop1To1 }),
            ...(article.picCrop235To1 === undefined
              ? {}
              : { pic_crop_235_1: article.picCrop235To1 }),
            thumb_media_id: article.thumbMediaId,
            title: article.title,
          })),
        },
        responseSchema: addDraftWireResponseSchema,
        url,
      });
      const response = parseApiResponse(addDraftResponseSchema, payload);
      return { mediaId: response.media_id };
    } catch (error) {
      throw asSideEffectOutcomeUnknown(error);
    }
  }

  async updateDraft(input: UpdateDraftInput): Promise<void> {
    const parsed = parseInput(updateDraftInputSchema, input);
    const url = this.#url("/cgi-bin/draft/update");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);

    try {
      const article = parsed.article;
      const payload = await this.#transport.postPlainJson({
        body: {
          articles: {
            article_type: "news",
            ...(article.author === undefined ? {} : { author: article.author }),
            content: article.content,
            ...(article.contentSourceUrl === undefined
              ? {}
              : { content_source_url: article.contentSourceUrl }),
            ...(article.digest === undefined ? {} : { digest: article.digest }),
            need_open_comment: article.commentsEnabled ? 1 : 0,
            only_fans_can_comment: article.onlyFansCanComment ? 1 : 0,
            ...(article.picCrop1To1 === undefined ? {} : { pic_crop_1_1: article.picCrop1To1 }),
            ...(article.picCrop235To1 === undefined
              ? {}
              : { pic_crop_235_1: article.picCrop235To1 }),
            thumb_media_id: article.thumbMediaId,
            title: article.title,
          },
          index: parsed.index,
          media_id: parsed.mediaId,
        },
        responseSchema: updateDraftWireResponseSchema,
        url,
      });
      parseApiResponse(draftMutationResponseSchema, payload);
    } catch (error) {
      throw asSideEffectOutcomeUnknown(error);
    }
  }

  async deleteDraft(input: DeleteDraftInput): Promise<void> {
    const parsed = parseInput(deleteDraftInputSchema, input);
    const url = this.#url("/cgi-bin/draft/delete");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);

    try {
      const payload = await this.#transport.postPlainJson({
        body: { media_id: parsed.mediaId },
        responseSchema: deleteDraftWireResponseSchema,
        url,
      });
      parseApiResponse(draftMutationResponseSchema, payload);
    } catch (error) {
      throw asSideEffectOutcomeUnknown(error);
    }
  }

  async getDraft(input: GetDraftInput): Promise<GetDraftResponse> {
    const parsed = parseInput(getDraftInputSchema, input);
    const url = this.#url("/cgi-bin/draft/get");
    url.searchParams.set("access_token", parsed.authorizerAccessToken);
    const payload = await this.#transport.postPlainJson({
      body: {
        media_id: parsed.mediaId,
      },
      responseSchema: getDraftWireResponseSchema,
      url,
    });
    return parseApiResponse(getDraftResponseSchema, payload);
  }

  #url(pathname: string): URL {
    return new URL(pathname, this.#apiBaseUrl);
  }
}
