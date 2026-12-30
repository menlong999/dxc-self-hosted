import { createHash, randomUUID as systemRandomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTENT_MONITOR_SCHEMA_VERSION,
  contentMonitorAddResultSchema,
  contentMonitorListResultSchema,
  contentMonitorRemoveResultSchema,
  contentMonitorRunResultSchema,
  contentMonitorSourceSchema,
  contentMonitorStatusResultSchema,
  sourceFetchKindSchema,
  type ContentMonitorAddResult,
  type ContentMonitorListResult,
  type ContentMonitorRemoveResult,
  type ContentMonitorRunResult,
  type ContentMonitorSource,
  type ContentMonitorStatusResult,
  type SourceFetchData,
} from "@dxc/contracts";

import { ensurePrivateRegularFile, LocalStateError } from "./local-state.js";
import { SourceCli, SourceCliError, type SourceCliDependencies } from "./source.js";

const DATABASE_DISPLAY_PATH = "~/.dxc-self-hosted/source-monitor.sqlite";
const LEASE_DURATION_MILLISECONDS = 2 * 60 * 1000;
const MAXIMUM_HEADER_BINDINGS = 12;
const MAXIMUM_RSS_ITEMS = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type MonitorErrorCode =
  | "DXC_MONITOR_IO_FAILED"
  | "DXC_MONITOR_SCHEMA_UNSUPPORTED"
  | "DXC_MONITOR_SOURCE_INVALID"
  | "DXC_MONITOR_SOURCE_NOT_FOUND"
  | "DXC_MONITOR_STATE_INVALID";

interface HeaderBinding {
  readonly environment: string;
  readonly header: string;
}

interface MonitorSourceRow extends ContentMonitorSource {
  readonly lastRunAt: string | null;
  readonly lastRunSummary: string | null;
  readonly latestItemAt: string | null;
  readonly observedItemCount: number;
}

interface ObservedItem {
  readonly contentHash: string;
  readonly identity: string;
  readonly publishedAt: string | null;
  readonly title: string;
  readonly url: string | null;
}

export interface MonitorCliDependencies {
  readonly databasePath?: string;
  readonly homeDirectory: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
  readonly sourceCli?: Pick<SourceCli, "fetchApi" | "fetchHtml" | "fetchRss">;
  readonly sourceDependencies?: SourceCliDependencies;
}

export interface MonitorAddOptions {
  readonly bearerEnvironment?: string;
  readonly headerEnvironments: readonly string[];
  readonly kind: string;
  readonly name?: string;
  readonly rssLimit?: number;
  readonly url: string;
}

export class MonitorCliError extends Error {
  constructor(
    readonly code: MonitorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MonitorCliError";
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return value as Readonly<Record<string, unknown>>;
}

function stringColumn(row: Readonly<Record<string, unknown>>, name: string): string {
  const value = row[name];
  if (typeof value !== "string") {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return value;
}

function nullableStringColumn(row: Readonly<Record<string, unknown>>, name: string): string | null {
  const value = row[name];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return value;
}

function numberColumn(row: Readonly<Record<string, unknown>>, name: string): number {
  const value = row[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return value;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function bounded(value: string, maximum: number): string {
  return value.trim().replaceAll(/\s+/gu, " ").slice(0, maximum).trim();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function validUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "来源地址必须是有效的 HTTP(S) URL。");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.hostname.length === 0
  ) {
    throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "来源地址只能是无凭据的 HTTP(S) URL。");
  }
  return parsed.toString();
}

function parseHeaderBindings(values: readonly string[]): readonly HeaderBinding[] {
  if (values.length > MAXIMUM_HEADER_BINDINGS) {
    throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "最多绑定 12 个 API 请求头。");
  }
  return values.map((value) => {
    const [header, environment, ...rest] = value.split("=");
    if (
      header === undefined ||
      environment === undefined ||
      rest.length > 0 ||
      !/^[A-Za-z0-9-]+$/u.test(header) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(environment)
    ) {
      throw new MonitorCliError(
        "DXC_MONITOR_SOURCE_INVALID",
        "--header-env 必须使用 Header=环境变量名 的形式。",
      );
    }
    return { environment, header };
  });
}

function sourceRow(value: unknown): MonitorSourceRow {
  const row = asRecord(value);
  let headerEnvironments: unknown;
  try {
    headerEnvironments = JSON.parse(stringColumn(row, "header_environments")) as unknown;
  } catch {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  const source = contentMonitorSourceSchema.safeParse({
    bearerEnvironment: nullableStringColumn(row, "bearer_environment"),
    createdAt: stringColumn(row, "created_at"),
    enabled: numberColumn(row, "enabled") === 1,
    headerEnvironments,
    id: stringColumn(row, "id"),
    kind: stringColumn(row, "kind"),
    name: stringColumn(row, "name"),
    rssLimit: nullableNumberColumn(row, "rss_limit"),
    url: stringColumn(row, "url"),
  });
  if (!source.success) {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return {
    ...source.data,
    lastRunAt: nullableStringColumn(row, "last_run_at"),
    lastRunSummary: nullableStringColumn(row, "last_run_summary"),
    latestItemAt: nullableStringColumn(row, "latest_item_at"),
    observedItemCount: numberColumn(row, "observed_item_count"),
  };
}

function nullableNumberColumn(row: Readonly<Record<string, unknown>>, name: string): number | null {
  const value = row[name];
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
  }
  return value;
}

function monitorSchema(database: DatabaseSync): void {
  const version = numberColumn(
    asRecord(database.prepare("PRAGMA user_version").get()),
    "user_version",
  );
  if (version !== 0 && version !== Number(CONTENT_MONITOR_SCHEMA_VERSION)) {
    throw new MonitorCliError("DXC_MONITOR_SCHEMA_UNSUPPORTED", "本地监控数据库版本不受支持。");
  }
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;

    CREATE TABLE IF NOT EXISTS monitor_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('rss', 'api', 'html')),
      url TEXT NOT NULL,
      bearer_environment TEXT,
      header_environments TEXT NOT NULL,
      rss_limit INTEGER,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      UNIQUE(kind, url)
    );

    CREATE TABLE IF NOT EXISTS monitor_runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      summary TEXT
    );

    CREATE TABLE IF NOT EXISTS monitor_run_sources (
      run_id TEXT NOT NULL REFERENCES monitor_runs(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      failure_message TEXT,
      monitored_item_count INTEGER NOT NULL CHECK (monitored_item_count >= 0),
      new_item_count INTEGER NOT NULL CHECK (new_item_count >= 0),
      updated_item_count INTEGER NOT NULL CHECK (updated_item_count >= 0),
      unchanged_item_count INTEGER NOT NULL CHECK (unchanged_item_count >= 0)
    );

    CREATE TABLE IF NOT EXISTS monitor_items (
      source_id TEXT NOT NULL REFERENCES monitor_sources(id) ON DELETE CASCADE,
      identity TEXT NOT NULL,
      title TEXT NOT NULL,
      canonical_url TEXT,
      published_at TEXT,
      content_hash TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      sightings INTEGER NOT NULL CHECK (sightings > 0),
      PRIMARY KEY (source_id, identity)
    );

    CREATE TABLE IF NOT EXISTS monitor_leases (
      source_id TEXT PRIMARY KEY REFERENCES monitor_sources(id) ON DELETE CASCADE,
      holder TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS monitor_items_source_seen_idx
      ON monitor_items(source_id, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS monitor_runs_finished_idx
      ON monitor_runs(finished_at DESC);

    PRAGMA user_version = 1;
  `);
}

async function openDatabase(target: string): Promise<DatabaseSync> {
  try {
    await ensurePrivateRegularFile(target);
    const database = new DatabaseSync(target);
    try {
      monitorSchema(database);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof MonitorCliError) {
      throw error;
    }
    if (error instanceof LocalStateError) {
      throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无法安全读取。");
    }
    throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法打开本地监控数据库。");
  }
}

async function databaseExists(target: string): Promise<boolean> {
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new MonitorCliError("DXC_MONITOR_STATE_INVALID", "本地监控状态无效。");
    }
    return true;
  } catch (error) {
    if (error instanceof MonitorCliError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法读取本地监控状态。");
  }
}

function sourceRows(database: DatabaseSync, sourceId?: string): readonly MonitorSourceRow[] {
  const rows = database
    .prepare(
      `
      SELECT
        source.id, source.name, source.kind, source.url, source.bearer_environment,
        source.header_environments, source.rss_limit, source.enabled, source.created_at,
        latest.finished_at AS last_run_at, latest_source.summary AS last_run_summary,
        (SELECT MAX(item.last_seen_at) FROM monitor_items item WHERE item.source_id = source.id)
          AS latest_item_at,
        (SELECT COUNT(*) FROM monitor_items item WHERE item.source_id = source.id)
          AS observed_item_count
      FROM monitor_sources source
      LEFT JOIN monitor_runs latest ON latest.id = (
        SELECT run.id
        FROM monitor_runs run
        INNER JOIN monitor_run_sources run_source ON run_source.run_id = run.id
        WHERE run_source.source_id = source.id AND run.finished_at IS NOT NULL
        ORDER BY run.finished_at DESC
        LIMIT 1
      )
      LEFT JOIN monitor_run_sources latest_source
        ON latest_source.run_id = latest.id AND latest_source.source_id = source.id
      WHERE (? IS NULL OR source.id = ?)
      ORDER BY source.created_at ASC, source.id ASC
    `,
    )
    .all(sourceId ?? null, sourceId ?? null);
  return rows.map(sourceRow);
}

function observedItems(
  data: SourceFetchData,
  source: ContentMonitorSource,
): readonly ObservedItem[] {
  if (data.kind === "rss") {
    return data.items.map((item) => ({
      contentHash: sha256(JSON.stringify(item)),
      identity: item.url ?? item.id,
      publishedAt: item.publishedAt ?? null,
      title: item.title,
      url: item.url ?? null,
    }));
  }
  if (data.kind === "html") {
    return [
      {
        contentHash: data.capture.contentHash,
        identity: data.document.canonicalUrl ?? data.capture.finalUrl,
        publishedAt: null,
        title: data.document.title,
        url: data.document.canonicalUrl ?? data.capture.finalUrl,
      },
    ];
  }
  return [
    {
      contentHash: data.capture.contentHash,
      identity: data.capture.finalUrl,
      publishedAt: null,
      title: source.name,
      url: data.capture.finalUrl,
    },
  ];
}

function sourceResultSummary(
  source: ContentMonitorSource,
  counts: {
    readonly monitored: number;
    readonly created: number;
    readonly unchanged: number;
    readonly updated: number;
  },
): string {
  return `${source.name}：发现 ${counts.created} 条新内容，更新 ${counts.updated} 条，已有 ${counts.unchanged} 条保持不变。`;
}

function persistObservedItems(
  database: DatabaseSync,
  source: ContentMonitorSource,
  items: readonly ObservedItem[],
  timestamp: string,
): { readonly created: number; readonly unchanged: number; readonly updated: number } {
  let created = 0;
  let unchanged = 0;
  let updated = 0;
  database.exec("BEGIN IMMEDIATE");
  try {
    const select = database.prepare(
      "SELECT content_hash FROM monitor_items WHERE source_id = ? AND identity = ? LIMIT 1",
    );
    const insert = database.prepare(`
      INSERT INTO monitor_items (
        source_id, identity, title, canonical_url, published_at, content_hash,
        first_seen_at, last_seen_at, sightings
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    const update = database.prepare(`
      UPDATE monitor_items
      SET title = ?, canonical_url = ?, published_at = ?, content_hash = ?,
          last_seen_at = ?, sightings = sightings + 1
      WHERE source_id = ? AND identity = ?
    `);
    for (const item of items) {
      const existing = select.get(source.id, item.identity);
      if (existing === undefined) {
        insert.run(
          source.id,
          item.identity,
          item.title,
          item.url,
          item.publishedAt,
          item.contentHash,
          timestamp,
          timestamp,
        );
        created += 1;
        continue;
      }
      const existingHash = stringColumn(asRecord(existing), "content_hash");
      update.run(
        item.title,
        item.url,
        item.publishedAt,
        item.contentHash,
        timestamp,
        source.id,
        item.identity,
      );
      if (existingHash === item.contentHash) {
        unchanged += 1;
      } else {
        updated += 1;
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    if (error instanceof MonitorCliError) {
      throw error;
    }
    throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法保存本次监控结果。");
  }
  return { created, unchanged, updated };
}

function acquireLease(
  database: DatabaseSync,
  sourceId: string,
  holder: string,
  now: Date,
): boolean {
  const expiresAt = new Date(now.getTime() + LEASE_DURATION_MILLISECONDS).toISOString();
  const result = database
    .prepare(
      `
      INSERT INTO monitor_leases (source_id, holder, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
      WHERE monitor_leases.expires_at <= ?
    `,
    )
    .run(sourceId, holder, expiresAt, now.toISOString());
  return result.changes > 0;
}

function releaseLease(database: DatabaseSync, sourceId: string, holder: string): void {
  database
    .prepare("DELETE FROM monitor_leases WHERE source_id = ? AND holder = ?")
    .run(sourceId, holder);
}

export class MonitorCli {
  readonly #databasePath: string;
  readonly #now: () => Date;
  readonly #randomUUID: () => string;
  readonly #sourceCli: Pick<SourceCli, "fetchApi" | "fetchHtml" | "fetchRss">;

  constructor(dependencies: MonitorCliDependencies) {
    this.#databasePath =
      dependencies.databasePath ??
      path.join(dependencies.homeDirectory, ".dxc-self-hosted", "source-monitor.sqlite");
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUUID = dependencies.randomUUID ?? systemRandomUUID;
    this.#sourceCli = dependencies.sourceCli ?? new SourceCli(dependencies.sourceDependencies);
  }

  async add(options: MonitorAddOptions): Promise<ContentMonitorAddResult> {
    const kind = sourceFetchKindSchema.safeParse(options.kind);
    const name = bounded(options.name ?? "", 120);
    const bearerEnvironment = options.bearerEnvironment?.trim() || null;
    if (
      !kind.success ||
      (bearerEnvironment !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(bearerEnvironment)) ||
      (kind.data !== "api" &&
        (bearerEnvironment !== null || options.headerEnvironments.length > 0)) ||
      (options.rssLimit !== undefined &&
        (!Number.isSafeInteger(options.rssLimit) ||
          options.rssLimit < 1 ||
          options.rssLimit > MAXIMUM_RSS_ITEMS)) ||
      (kind.data !== "rss" && options.rssLimit !== undefined)
    ) {
      throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "监控来源配置无效。");
    }
    const url = validUrl(options.url);
    const source: ContentMonitorSource = {
      bearerEnvironment,
      createdAt: this.#now().toISOString(),
      enabled: true,
      headerEnvironments: [...parseHeaderBindings(options.headerEnvironments)],
      id: this.#randomUUID(),
      kind: kind.data,
      name: name || new URL(url).hostname,
      rssLimit: kind.data === "rss" ? (options.rssLimit ?? 20) : null,
      url,
    };
    const database = await openDatabase(this.#databasePath);
    try {
      const duplicate = database
        .prepare("SELECT id FROM monitor_sources WHERE kind = ? AND url = ? LIMIT 1")
        .get(source.kind, source.url);
      if (duplicate !== undefined) {
        throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "该来源已经在本地监控列表中。");
      }
      database
        .prepare(
          `
          INSERT INTO monitor_sources (
            id, name, kind, url, bearer_environment, header_environments, rss_limit, enabled, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          source.id,
          source.name,
          source.kind,
          source.url,
          source.bearerEnvironment,
          JSON.stringify(source.headerEnvironments),
          source.rssLimit,
          source.enabled ? 1 : 0,
          source.createdAt,
        );
      return contentMonitorAddResultSchema.parse({
        command: "monitor.add",
        data: { source, summary: `已添加“${source.name}”；可运行 monitor run 进行首次检查。` },
        ok: true,
      });
    } catch (error) {
      if (error instanceof MonitorCliError) {
        throw error;
      }
      throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法保存本地监控来源。");
    } finally {
      database.close();
    }
  }

  async list(): Promise<ContentMonitorListResult> {
    if (!(await databaseExists(this.#databasePath))) {
      return contentMonitorListResultSchema.parse({
        command: "monitor.list",
        data: { sources: [], summary: "本地尚未添加监控来源。" },
        ok: true,
      });
    }
    const database = await openDatabase(this.#databasePath);
    try {
      const sources = sourceRows(database);
      return contentMonitorListResultSchema.parse({
        command: "monitor.list",
        data: {
          sources,
          summary:
            sources.length === 0
              ? "本地尚未添加监控来源。"
              : `当前有 ${sources.length} 个本地监控来源。`,
        },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async remove(sourceId: string): Promise<ContentMonitorRemoveResult> {
    if (!validUuid(sourceId)) {
      throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "监控来源 ID 无效。");
    }
    if (!(await databaseExists(this.#databasePath))) {
      return contentMonitorRemoveResultSchema.parse({
        command: "monitor.remove",
        data: { removed: false, sourceId, summary: "未找到要移除的本地监控来源。" },
        ok: true,
      });
    }
    const database = await openDatabase(this.#databasePath);
    try {
      database.exec("BEGIN IMMEDIATE");
      try {
        const removed =
          database.prepare("DELETE FROM monitor_sources WHERE id = ?").run(sourceId).changes > 0;
        database.exec("COMMIT");
        return contentMonitorRemoveResultSchema.parse({
          command: "monitor.remove",
          data: {
            removed,
            sourceId,
            summary: removed ? "已移除本地监控来源及其去重记录。" : "未找到要移除的本地监控来源。",
          },
          ok: true,
        });
      } catch {
        database.exec("ROLLBACK");
        throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法移除本地监控来源。");
      }
    } finally {
      database.close();
    }
  }

  async run(sourceId?: string): Promise<ContentMonitorRunResult> {
    if (sourceId !== undefined && !validUuid(sourceId)) {
      throw new MonitorCliError("DXC_MONITOR_SOURCE_INVALID", "监控来源 ID 无效。");
    }
    const database = await openDatabase(this.#databasePath);
    const startedAt = this.#now().toISOString();
    const runId = this.#randomUUID();
    try {
      const sources = sourceRows(database, sourceId).filter((source) => source.enabled);
      if (sourceId !== undefined && sources.length === 0) {
        throw new MonitorCliError("DXC_MONITOR_SOURCE_NOT_FOUND", "未找到已启用的本地监控来源。");
      }
      database
        .prepare("INSERT INTO monitor_runs (id, started_at) VALUES (?, ?)")
        .run(runId, startedAt);
      const results: ContentMonitorRunResult["data"]["results"] = [];
      for (const source of sources) {
        const holder = this.#randomUUID();
        const now = this.#now();
        if (!acquireLease(database, source.id, holder, now)) {
          results.push({
            failureMessage: "另一个本地运行仍在进行，请稍后再试。",
            monitoredItemCount: 0,
            newItemCount: 0,
            sourceId: source.id,
            sourceName: source.name,
            summary: `${source.name}：本次未执行，因为已有本地运行正在处理。`,
            unchangedItemCount: 0,
            updatedItemCount: 0,
          });
          continue;
        }
        try {
          const capture = await this.#capture(source);
          const items = observedItems(capture.data, source);
          const counts = persistObservedItems(database, source, items, this.#now().toISOString());
          results.push({
            failureMessage: null,
            monitoredItemCount: items.length,
            newItemCount: counts.created,
            sourceId: source.id,
            sourceName: source.name,
            summary: sourceResultSummary(source, { monitored: items.length, ...counts }),
            unchangedItemCount: counts.unchanged,
            updatedItemCount: counts.updated,
          });
        } catch (error) {
          const message =
            error instanceof SourceCliError || error instanceof MonitorCliError
              ? bounded(error.message, 500)
              : "来源暂时无法读取，请检查地址或稍后再试。";
          results.push({
            failureMessage: message,
            monitoredItemCount: 0,
            newItemCount: 0,
            sourceId: source.id,
            sourceName: source.name,
            summary: `${source.name}：本次未完成检查。${message}`,
            unchangedItemCount: 0,
            updatedItemCount: 0,
          });
        } finally {
          releaseLease(database, source.id, holder);
        }
      }
      const finishedAt = this.#now().toISOString();
      const failedSourceCount = results.filter((result) => result.failureMessage !== null).length;
      const summary =
        results.length === 0
          ? "没有已启用的本地监控来源。"
          : failedSourceCount === 0
            ? `本次已完成 ${results.length} 个来源的本地检查。`
            : `本次完成 ${results.length} 个来源检查，其中 ${failedSourceCount} 个需要稍后重试。`;
      this.#saveRun(database, runId, finishedAt, summary, results);
      return contentMonitorRunResultSchema.parse({
        command: "monitor.run",
        data: { failedSourceCount, finishedAt, results, startedAt, summary },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async status(): Promise<ContentMonitorStatusResult> {
    if (!(await databaseExists(this.#databasePath))) {
      return contentMonitorStatusResultSchema.parse({
        command: "monitor.status",
        data: {
          databasePath: DATABASE_DISPLAY_PATH,
          enabledSourceCount: 0,
          latestRunAt: null,
          latestRunSummary: null,
          sourceCount: 0,
          summary: "本地监控尚未初始化；先添加一个公开来源。",
        },
        ok: true,
      });
    }
    const database = await openDatabase(this.#databasePath);
    try {
      const counts = asRecord(
        database
          .prepare(
            "SELECT COUNT(*) AS source_count, COALESCE(SUM(enabled), 0) AS enabled_source_count FROM monitor_sources",
          )
          .get(),
      );
      const latest = database
        .prepare(
          "SELECT finished_at, summary FROM monitor_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1",
        )
        .get();
      const sourceCount = numberColumn(counts, "source_count");
      const enabledSourceCount = numberColumn(counts, "enabled_source_count");
      const latestRow = latest === undefined ? undefined : asRecord(latest);
      const latestRunAt =
        latestRow === undefined ? null : nullableStringColumn(latestRow, "finished_at");
      const latestRunSummary =
        latestRow === undefined ? null : nullableStringColumn(latestRow, "summary");
      return contentMonitorStatusResultSchema.parse({
        command: "monitor.status",
        data: {
          databasePath: DATABASE_DISPLAY_PATH,
          enabledSourceCount,
          latestRunAt,
          latestRunSummary,
          sourceCount,
          summary:
            sourceCount === 0
              ? "本地尚未添加监控来源。"
              : latestRunAt === null
                ? `已有 ${sourceCount} 个来源，尚未进行首次检查。`
                : `已有 ${enabledSourceCount} 个已启用来源；${latestRunSummary ?? "最近检查已完成。"}`,
        },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async #capture(source: ContentMonitorSource) {
    if (source.kind === "rss") {
      return this.#sourceCli.fetchRss(source.url, source.rssLimit ?? 20);
    }
    if (source.kind === "html") {
      return this.#sourceCli.fetchHtml(source.url);
    }
    return this.#sourceCli.fetchApi({
      ...(source.bearerEnvironment === null ? {} : { bearerEnvironment: source.bearerEnvironment }),
      headerEnvironments: source.headerEnvironments.map(
        (binding) => `${binding.header}=${binding.environment}`,
      ),
      url: source.url,
    });
  }

  #saveRun(
    database: DatabaseSync,
    runId: string,
    finishedAt: string,
    summary: string,
    results: ContentMonitorRunResult["data"]["results"],
  ): void {
    database.exec("BEGIN IMMEDIATE");
    try {
      const insert = database.prepare(`
        INSERT INTO monitor_run_sources (
          run_id, source_id, source_name, summary, failure_message, monitored_item_count,
          new_item_count, updated_item_count, unchanged_item_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const result of results) {
        insert.run(
          runId,
          result.sourceId,
          result.sourceName,
          result.summary,
          result.failureMessage,
          result.monitoredItemCount,
          result.newItemCount,
          result.updatedItemCount,
          result.unchangedItemCount,
        );
      }
      database
        .prepare("UPDATE monitor_runs SET finished_at = ?, summary = ? WHERE id = ?")
        .run(finishedAt, summary, runId);
      database.exec("COMMIT");
    } catch {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw new MonitorCliError("DXC_MONITOR_IO_FAILED", "无法记录本次本地监控运行。 ");
    }
  }
}
