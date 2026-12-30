import { describe, expect, it } from "vitest";

import { runCli, type CliContext } from "../src/program.js";
import { SourceCli, SourceCliError, type SourceCliDependencies } from "../src/source.js";

const publicLookup: NonNullable<SourceCliDependencies["lookup"]> = () =>
  Promise.resolve([{ address: "93.184.216.34", family: 4 }]);

function sourceCli(fetch: NonNullable<SourceCliDependencies["fetch"]>): SourceCli {
  return new SourceCli({
    fetch,
    lookup: publicLookup,
    now: () => new Date("2026-07-31T01:02:03.000Z"),
  });
}

describe("dxc local source capture", () => {
  it("keeps the low-level source primitive out of the public CLI", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = 0;
    const context: CliContext = {
      currentDirectory: "/tmp",
      homeDirectory: "/tmp",
      nodeVersion: "v24.0.0",
      setExitCode(code) {
        exitCode = code;
      },
      writeStderr(value) {
        stderr.push(value);
      },
      writeStdout(value) {
        stdout.push(value);
      },
    };

    await runCli(
      ["node", "dxc", "source", "fetch", "html", "https://example.com/page", "--json"],
      context,
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      error: { code: "commander.unknownCommand" },
    });
    expect(stderr.join("")).toContain("unknown command 'source'");
  });

  it("reads RSS into bounded, attributable items", async () => {
    const cli = sourceCli(() =>
      Promise.resolve(
        new Response(
          `<?xml version="1.0"?><rss><channel><item><guid>one</guid><title>第一条</title><link>https://example.com/one</link><description><![CDATA[第一条 <b>摘要</b>]]></description><pubDate>Thu, 31 Jul 2026 01:00:00 GMT</pubDate></item><item><title>第二条</title><link>https://example.com/two</link></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        ),
      ),
    );

    const result = await cli.fetchRss("https://example.com/feed.xml", 1);

    expect(result.data).toMatchObject({
      capture: {
        dataTransit: "local-only",
        executionLocation: "local-device",
        extractor: "rss-atom@1",
        finalUrl: "https://example.com/feed.xml",
      },
      items: [
        {
          id: "one",
          publishedAt: "2026-07-31T01:00:00.000Z",
          summary: "第一条 摘要",
          title: "第一条",
          url: "https://example.com/one",
        },
      ],
      kind: "rss",
    });
  });

  it("reads Atom entries and resolves relative links against the feed URL", async () => {
    const cli = sourceCli(() =>
      Promise.resolve(
        new Response(
          `<?xml version="1.0"?><feed><entry><id>atom-one</id><title>Atom 条目</title><link href="articles/one"/><updated>2026-07-31T01:00:00Z</updated><summary>Atom 摘要</summary></entry></feed>`,
          { headers: { "content-type": "application/atom+xml" } },
        ),
      ),
    );

    const result = await cli.fetchRss("https://example.com/feeds/main.xml", 20);

    expect(result.data).toMatchObject({
      items: [
        {
          id: "atom-one",
          publishedAt: "2026-07-31T01:00:00.000Z",
          title: "Atom 条目",
          url: "https://example.com/feeds/articles/one",
        },
      ],
      kind: "rss",
    });
  });

  it("reads JSON APIs with environment-only credentials", async () => {
    const previous = process.env["DXC_SOURCE_TEST_TOKEN"];
    process.env["DXC_SOURCE_TEST_TOKEN"] = "test-secret";
    const calls: RequestInit[] = [];
    const cli = sourceCli((_input, init) => {
      calls.push(init ?? {});
      return Promise.resolve(
        new Response(JSON.stringify({ entries: [{ title: "公开 API 条目" }] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    });

    try {
      const result = await cli.fetchApi({
        bearerEnvironment: "DXC_SOURCE_TEST_TOKEN",
        headerEnvironments: [],
        url: "https://api.example.com/v1/trending",
      });
      expect(result.data).toMatchObject({
        capture: { extractor: "http-api@1" },
        kind: "api",
        payload: { entries: [{ title: "公开 API 条目" }] },
      });
      expect(new Headers(calls[0]?.headers).get("Authorization")).toBe("Bearer test-secret");
    } finally {
      if (previous === undefined) {
        delete process.env["DXC_SOURCE_TEST_TOKEN"];
      } else {
        process.env["DXC_SOURCE_TEST_TOKEN"] = previous;
      }
    }
  });

  it("extracts bounded public HTML without script content", async () => {
    const cli = sourceCli(() =>
      Promise.resolve(
        new Response(
          `<html><head><title>公开页面标题</title><link rel="canonical" href="/canonical"></head><body><script>secret()</script><main>这是公开页面的主要内容。</main></body></html>`,
          { headers: { "content-type": "text/html" } },
        ),
      ),
    );

    const result = await cli.fetchHtml("https://example.com/article");

    expect(result.data).toMatchObject({
      document: {
        canonicalUrl: "https://example.com/canonical",
        excerpt: "公开页面标题 这是公开页面的主要内容。",
        title: "公开页面标题",
      },
      kind: "html",
    });
    if (result.data.kind === "html") {
      expect(result.data.document.excerpt).not.toContain("secret");
    }
  });

  it("blocks private targets before fetching", async () => {
    let fetched = false;
    const cli = sourceCli(() => {
      fetched = true;
      return Promise.resolve(new Response("{}"));
    });

    const error = await cli
      .fetchApi({ headerEnvironments: [], url: "http://127.0.0.1/private" })
      .then(() => undefined)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SourceCliError);
    if (!(error instanceof SourceCliError)) {
      throw new Error("expected SourceCliError");
    }
    expect(error.code).toBe("DXC_SOURCE_URL_BLOCKED");
    expect(error.recovery).toContain("不要绕过");
    expect(fetched).toBe(false);
  });

  it("does not expose blocked-source diagnostics through a hidden atomic command", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = 0;
    const context: CliContext = {
      currentDirectory: "/tmp",
      homeDirectory: "/tmp",
      nodeVersion: "v24.0.0",
      setExitCode(code) {
        exitCode = code;
      },
      writeStderr(value) {
        stderr.push(value);
      },
      writeStdout(value) {
        stdout.push(value);
      },
    };

    await runCli(["node", "dxc", "source", "fetch", "html", "https://example.com/page"], context);

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("unknown command 'source'");
  });

  it("blocks redirects into private targets", async () => {
    const cli = sourceCli(() =>
      Promise.resolve(
        new Response(null, {
          headers: { location: "http://169.254.169.254/latest/meta-data" },
          status: 302,
        }),
      ),
    );

    await expect(cli.fetchHtml("https://example.com/redirect")).rejects.toMatchObject({
      code: "DXC_SOURCE_URL_BLOCKED",
    } satisfies Partial<SourceCliError>);
  });

  it("blocks IPv4-mapped IPv6 targets before fetching", async () => {
    let fetched = false;
    const cli = sourceCli(() => {
      fetched = true;
      return Promise.resolve(new Response("{}"));
    });

    await expect(
      cli.fetchApi({ headerEnvironments: [], url: "http://[::ffff:127.0.0.1]/private" }),
    ).rejects.toMatchObject({
      code: "DXC_SOURCE_URL_BLOCKED",
    } satisfies Partial<SourceCliError>);
    expect(fetched).toBe(false);
  });

  it("rejects a non-HTML response from the public HTML primitive", async () => {
    const cli = sourceCli(() =>
      Promise.resolve(
        new Response(JSON.stringify({ not: "html" }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(cli.fetchHtml("https://example.com/not-html")).rejects.toMatchObject({
      code: "DXC_SOURCE_CONTENT_INVALID",
    } satisfies Partial<SourceCliError>);
  });

  it("does not include missing environment values in API errors", async () => {
    delete process.env["DXC_SOURCE_ABSENT_TOKEN"];
    const cli = sourceCli(() => Promise.resolve(new Response("{}")));

    await expect(
      cli.fetchApi({
        bearerEnvironment: "DXC_SOURCE_ABSENT_TOKEN",
        headerEnvironments: [],
        url: "https://api.example.com/v1/trending",
      }),
    ).rejects.toMatchObject({ code: "DXC_SOURCE_AUTH_MISSING" } satisfies Partial<SourceCliError>);
  });
});
