export class WechatCliError extends Error {
  constructor(
    readonly code: string,
    readonly guidance?: string,
    readonly retryable = false,
    readonly fields?: Readonly<Record<string, boolean | number | string | readonly string[]>>,
  ) {
    super(guidance ?? code);
    this.name = "WechatCliError";
  }
}
