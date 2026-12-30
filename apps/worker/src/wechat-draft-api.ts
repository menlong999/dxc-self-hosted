import { type WechatApiClient, WechatClientError } from "@dxc/wechat-client";

export class WechatDraftApiError extends Error {
  constructor(
    readonly code: string,
    readonly outcomeUnknown: boolean,
    readonly wechatErrorCode?: number,
    readonly httpStatus?: number,
  ) {
    super(code);
    this.name = "WechatDraftApiError";
  }
}

export interface WechatDraftApiPort {
  addDraft(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly article: {
      readonly author: string;
      readonly content: string;
      readonly digest: string;
      readonly needOpenComment: 0 | 1;
      readonly onlyFansCanComment: 0 | 1;
      readonly picCrop1To1: string;
      readonly picCrop235To1: "0_0_1_1";
      readonly thumbMediaId: string;
      readonly title: string;
    };
  }): Promise<{ readonly mediaId: string }>;
  deleteDraft(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly mediaId: string;
  }): Promise<void>;
  getDraft(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly mediaId: string;
  }): Promise<{
    readonly article: {
      readonly author: string;
      readonly content: string;
      readonly digest: string;
      readonly thumbMediaId: string;
      readonly title: string;
    };
  }>;
  uploadPermanentImage(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly bytes: Uint8Array;
    readonly filename: string;
    readonly mediaType: "image/jpeg" | "image/png";
  }): Promise<{ readonly mediaId: string }>;
  updateDraft(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly article: {
      readonly author: string;
      readonly content: string;
      readonly digest: string;
      readonly needOpenComment: 0 | 1;
      readonly onlyFansCanComment: 0 | 1;
      readonly picCrop1To1: string;
      readonly picCrop235To1: "0_0_1_1";
      readonly thumbMediaId: string;
      readonly title: string;
    };
    readonly mediaId: string;
  }): Promise<void>;
  uploadArticleImage?(input: {
    readonly accessToken: string;
    readonly authorizerAppId: string;
    readonly bytes: Uint8Array;
    readonly filename: string;
    readonly mediaType: "image/jpeg" | "image/png";
  }): Promise<{ readonly url: string }>;
}

type WechatDraftClientPort = Pick<
  WechatApiClient,
  "addDraft" | "deleteDraft" | "getDraft" | "updateDraft" | "uploadPermanentImage"
> &
  Partial<Pick<WechatApiClient, "uploadArticleImage">>;

function mapClientError(error: unknown): never {
  if (error instanceof WechatClientError) {
    throw new WechatDraftApiError(
      error.code,
      error.outcomeUnknown,
      error.wechatErrorCode,
      error.httpStatus,
    );
  }
  throw new WechatDraftApiError("WECHAT_REQUEST_FAILED", true);
}

export class SecureWechatDraftApi implements WechatDraftApiPort {
  readonly #client: WechatDraftClientPort;
  constructor(input: { readonly client: WechatDraftClientPort }) {
    this.#client = input.client;
  }

  async addDraft(input: Parameters<WechatDraftApiPort["addDraft"]>[0]) {
    try {
      return await this.#client.addDraft({
        articles: [
          {
            author: input.article.author,
            commentsEnabled: input.article.needOpenComment === 1,
            content: input.article.content,
            digest: input.article.digest,
            onlyFansCanComment: input.article.onlyFansCanComment === 1,
            picCrop1To1: input.article.picCrop1To1,
            picCrop235To1: input.article.picCrop235To1,
            showCoverPicture: false,
            thumbMediaId: input.article.thumbMediaId,
            title: input.article.title,
          },
        ],
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
      });
    } catch (error) {
      return mapClientError(error);
    }
  }

  async deleteDraft(input: Parameters<WechatDraftApiPort["deleteDraft"]>[0]) {
    try {
      await this.#client.deleteDraft({
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
        mediaId: input.mediaId,
      });
    } catch (error) {
      return mapClientError(error);
    }
  }

  async getDraft(input: Parameters<WechatDraftApiPort["getDraft"]>[0]) {
    try {
      const response = await this.#client.getDraft({
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
        mediaId: input.mediaId,
      });
      const article = response.news_item[0];
      if (article === undefined) {
        throw new WechatDraftApiError("WECHAT_DRAFT_RESPONSE_EMPTY", false);
      }
      return {
        article: {
          author: article.author ?? "",
          content: article.content,
          digest: article.digest ?? "",
          thumbMediaId: article.thumb_media_id,
          title: article.title,
        },
      };
    } catch (error) {
      if (error instanceof WechatDraftApiError) {
        throw error;
      }
      return mapClientError(error);
    }
  }

  async uploadPermanentImage(input: Parameters<WechatDraftApiPort["uploadPermanentImage"]>[0]) {
    try {
      const response = await this.#client.uploadPermanentImage({
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
        contentType: input.mediaType,
        data: input.bytes,
        filename: input.filename,
      });
      return { mediaId: response.media_id };
    } catch (error) {
      return mapClientError(error);
    }
  }

  async updateDraft(input: Parameters<WechatDraftApiPort["updateDraft"]>[0]) {
    try {
      await this.#client.updateDraft({
        article: {
          author: input.article.author,
          commentsEnabled: input.article.needOpenComment === 1,
          content: input.article.content,
          digest: input.article.digest,
          onlyFansCanComment: input.article.onlyFansCanComment === 1,
          picCrop1To1: input.article.picCrop1To1,
          picCrop235To1: input.article.picCrop235To1,
          showCoverPicture: false,
          thumbMediaId: input.article.thumbMediaId,
          title: input.article.title,
        },
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
        index: 0,
        mediaId: input.mediaId,
      });
    } catch (error) {
      return mapClientError(error);
    }
  }

  async uploadArticleImage(
    input: Parameters<NonNullable<WechatDraftApiPort["uploadArticleImage"]>>[0],
  ) {
    if (this.#client.uploadArticleImage === undefined) {
      throw new WechatDraftApiError("WECHAT_INLINE_IMAGE_UPLOAD_UNAVAILABLE", false);
    }
    try {
      const response = await this.#client.uploadArticleImage({
        authorizerAccessToken: input.accessToken,
        authorizerAppId: input.authorizerAppId,
        contentType: input.mediaType,
        data: input.bytes,
        filename: input.filename,
      });
      return { url: response.url };
    } catch (error) {
      return mapClientError(error);
    }
  }
}
