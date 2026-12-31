import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { closeSync, openSync } from "node:fs";
import { z } from "zod";

// ISO timestamps compare chronologically in SQLite. Restore Date only in fields declared as dates.
export const timestamp = z.union([
  z.date(),
  z.iso.datetime().transform((value) => new Date(value)),
]);
export function isDuplicateKeyError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    (error.errcode === 1555 || error.errcode === 2067)
  );
}
const tables = [
  "self_host_instance",
  "self_host_pairing_receipts",
  "tenants",
  "users",
  "device_binding_sessions",
  "device_identities",
  "device_sessions",
  "publishing_articles",
  "publishing_uploads",
  "publishing_previews",
  "publishing_preview_selections",
  "publishing_approvals",
  "render_snapshots",
  "wechat_draft_intents",
  "wechat_cover_assets",
  "audit_events",
] as const;
export type TableName = (typeof tables)[number];
type Fields = Readonly<Record<string, unknown>>;
type Row = Fields & { _id: string };
export const present = Symbol("present");
export const absent = Symbol("absent");
function column(key: string) {
  if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/u.test(key)) throw Error("INVALID_SQLITE_FIELD");
  return key === "_id" ? "id" : "json_extract(body,'$." + key + "')";
}
function parameter(value: unknown): SQLInputValue {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  throw Error("INVALID_SQLITE_PARAMETER");
}
type Predicate = { readonly compare: "after" | "through"; readonly time: Date };
export function after(time: Date): Predicate {
  return { compare: "after", time };
}
export function through(time: Date): Predicate {
  return { compare: "through", time };
}
function where(fields: Fields, params: SQLInputValue[]): string {
  const parts = Object.entries(fields).map(([key, value]) => {
    if (key === "anyOf" && Array.isArray(value)) {
      const choices = value as Fields[];
      return "(" + choices.map((choice) => where(choice, params)).join(" OR ") + ")";
    }
    const field = column(key);
    if (value === absent || value === undefined || value === null) return field + " IS NULL";
    if (value === present) return field + " IS NOT NULL";
    if (Array.isArray(value)) {
      params.push(...value.map(parameter));
      return field + " IN (" + value.map(() => "?").join(",") + ")";
    }
    if (
      value &&
      typeof value === "object" &&
      "compare" in value &&
      "time" in value &&
      value.time instanceof Date
    ) {
      params.push(value.time.toISOString());
      return field + (value.compare === "after" ? " > ?" : " <= ?");
    }
    params.push(parameter(value));
    return field + " = ?";
  });
  if (!parts.length) throw Error("SQLITE_SCOPE_REQUIRED");
  return parts.join(" AND ");
}

type Changes = {
  readonly create?: Row;
  readonly set?: Fields;
  readonly remove?: Fields;
  readonly extend?: Readonly<Record<string, Date>>;
  readonly incrementRevision?: boolean;
};

export class InstanceDatabase {
  readonly #db: DatabaseSync;
  constructor(file: string, options: { existing?: boolean; shared?: boolean } = {}) {
    // Keep the database file group-writable only in the container's private shared directory.
    const fd = openSync(file, options.existing ? "r+" : "a+", options.shared ? 0o660 : 0o600);
    closeSync(fd);
    const db = (this.#db = new DatabaseSync(file));
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
      const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
      if (version === 0 && !options.existing) {
        this.atomic(() => {
          for (const table of tables)
            db.exec(
              "CREATE TABLE IF NOT EXISTS " +
                table +
                " (id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body) AND json_extract(body,'$._id') IS id)) STRICT",
            );
          function index(
            name: string,
            table: TableName,
            fields: string[],
            unique = true,
            condition = "",
          ) {
            db.exec(
              "CREATE " +
                (unique ? "UNIQUE " : "") +
                "INDEX IF NOT EXISTS " +
                name +
                " ON " +
                table +
                "(" +
                fields.map(column).join(",") +
                ") " +
                condition,
            );
          }
          index("owner", "users", ["tenantId", "role"]);
          index("binding", "device_binding_sessions", ["bindingTokenHash"]);
          index("fingerprint", "device_identities", ["publicKeyFingerprint"]);
          index("installation", "device_identities", ["tenantId", "installationId"]);
          index("session", "device_sessions", ["tokenHash"]);
          index("refresh", "device_sessions", ["refreshTokenHash"]);
          index("article", "publishing_articles", [
            "tenantId",
            "sourceHash",
            "coverHash",
            "assetManifestHash",
          ]);
          index("snapshot", "render_snapshots", ["tenantId", "snapshotHash"]);
          index("preview", "publishing_previews", ["tokenHash"]);
          index("selection", "publishing_preview_selections", [
            "tenantId",
            "userId",
            "rootSnapshotId",
          ]);
          index("approval", "publishing_approvals", [
            "tenantId",
            "userId",
            "rootSnapshotId",
            "previewSelectionRevision",
            "accountId",
          ]);
          index("idempotency", "wechat_draft_intents", ["tenantId", "idempotencyKeyHash"]);
          index("retry", "wechat_draft_intents", ["tenantId", "previousIntentId"]);
          index(
            "initial_round",
            "wechat_draft_intents",
            ["tenantId", "delivery.roundId"],
            true,
            "WHERE " + column("previousIntentId") + " IS NULL",
          );
          index(
            "delivery_target",
            "wechat_draft_intents",
            ["tenantId", "targetIntentId"],
            true,
            "WHERE " +
              column("delivery.roundId") +
              " IS NOT NULL AND " +
              column("status") +
              " <> 'FAILED'",
          );
          for (const key of ["createdAt", "updatedAt", "reverifyRequestedAt"])
            index("jobs_" + key, "wechat_draft_intents", ["tenantId", "status", key], false);
          index("cover", "wechat_cover_assets", ["tenantId", "accountId", "coverHash"]);
          db.exec("PRAGMA user_version=1");
        });
      } else if (version !== 1) throw Error("UNSUPPORTED_INSTANCE_SCHEMA");
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private atomic<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  cleanup(now: Date) {
    for (const name of [
      "device_binding_sessions",
      "device_sessions",
      "publishing_previews",
      "publishing_uploads",
    ] as const) {
      this.#db
        .prepare("DELETE FROM " + name + " WHERE " + column("cleanupAt") + " <= ?")
        .run(now.toISOString());
    }
  }
  close() {
    this.#db.close();
  }
  table(name: TableName) {
    if (!tables.includes(name)) throw Error("UNSUPPORTED_TABLE");
    const db = this.#db;
    function select(fields: Fields, order?: string, limit = 1) {
      const params: SQLInputValue[] = [];
      const sql =
        "SELECT body FROM " +
        name +
        " WHERE " +
        where(fields, params) +
        (order ? " ORDER BY " + column(order) + ",id" : "") +
        " LIMIT ?";
      return db
        .prepare(sql)
        .all(...params, limit)
        .map((row) => JSON.parse(String(row["body"])) as Row);
    }
    function insert(row: Row) {
      db.prepare("INSERT INTO " + name + " (id,body) VALUES (?,?)").run(
        row._id,
        JSON.stringify(row),
      );
    }
    return {
      get: (fields: Fields) => Promise.resolve(select(fields)[0] ?? null),
      list: (fields: Fields, order?: string, limit = -1) =>
        Promise.resolve(select(fields, order, limit)),
      insert: (row: Row) => {
        insert(row);
        return Promise.resolve();
      },
      delete: (fields: Fields) => {
        const params: SQLInputValue[] = [];
        db.prepare("DELETE FROM " + name + " WHERE " + where(fields, params)).run(...params);
        return Promise.resolve();
      },
      // The transaction holds only synchronous reads and writes. No HTTP request or await inside it.
      change: (fields: Fields, patch: Changes, order?: string) =>
        Promise.resolve(
          this.atomic(() => {
            const previous = select(fields, order)[0];
            const base = previous ?? patch.create;
            if (!base) return null;
            if (previous && patch.create && !patch.set) return previous;
            const next = { ...base, ...patch.set };
            const mutable: Record<string, unknown> = next;
            for (const key of Object.keys(patch.remove ?? {})) delete mutable[key];
            for (const [key, until] of Object.entries(patch.extend ?? {})) {
              const current = mutable[key];
              if (typeof current !== "string" || current < until.toISOString())
                mutable[key] = until;
            }
            if (patch.incrementRevision) mutable["revision"] = Number(mutable["revision"] ?? 0) + 1;
            if (previous)
              db.prepare("UPDATE " + name + " SET body=? WHERE id=?").run(
                JSON.stringify(next),
                previous._id,
              );
            else insert(next);
            return next;
          }),
        ),
    };
  }
}
