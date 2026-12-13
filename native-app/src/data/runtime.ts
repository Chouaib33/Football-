// On-device runtime for the data engine.
//
// The engine in `engine.ts` is the same live-data logic the Muse version
// runs on a server (ESPN, TheSportsDB, 365Scores, publisher RSS, Wikipedia
// career tables). A native app has no browser CORS wall, so the phone can
// call those free public APIs directly. This file supplies the three things
// the server used to supply:
//   - a tiny key/value database (snapshot rows + followed teams), backed by
//     AsyncStorage on the phone and by memory in tests;
//   - `defineAction`, which validates arguments with the same Zod schemas;
//   - an AbortSignal.timeout polyfill for Hermes versions that lack it.
// Images are not downloaded into server blobs here: the engine returns the
// source's own resized image URL and React Native's Image caches it on
// device, with an initials fallback in the UI when a picture fails.

import { z } from "zod";

export { z };

// --- AbortSignal.timeout polyfill (Hermes) ---------------------------------
const AS = AbortSignal as unknown as {
  timeout?: (ms: number) => AbortSignal;
};
if (typeof AS.timeout !== "function") {
  AS.timeout = (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  };
}

// --- Storage adapter --------------------------------------------------------
// The app injects AsyncStorage (see `api.ts`); tests keep the memory map.
export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

const memory = new Map<string, string>();
let storage: KeyValueStorage = {
  getItem: async (k) => memory.get(k) ?? null,
  setItem: async (k, v) => void memory.set(k, v),
  removeItem: async (k) => void memory.delete(k),
  getAllKeys: async () => [...memory.keys()],
};

export function configureStorage(next: KeyValueStorage): void {
  storage = next;
}

// AsyncStorage on Android can refuse very large single values, and a full
// multi-league snapshot is large, so values are stored in chunks.
const CHUNK = 350_000;
const CHUNK_MARK = "\u0001chunks:";

async function readValue(key: string): Promise<string | null> {
  const head = await storage.getItem(key);
  if (head == null) return null;
  if (!head.startsWith(CHUNK_MARK)) return head;
  const count = Number(head.slice(CHUNK_MARK.length));
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const part = await storage.getItem(`${key}#${i}`);
    if (part == null) return null; // torn write: treat as missing, refetch
    parts.push(part);
  }
  return parts.join("");
}

async function writeValue(key: string, value: string): Promise<void> {
  if (value.length <= CHUNK) {
    await storage.setItem(key, value);
    return;
  }
  const count = Math.ceil(value.length / CHUNK);
  for (let i = 0; i < count; i++) {
    await storage.setItem(`${key}#${i}`, value.slice(i * CHUNK, (i + 1) * CHUNK));
  }
  await storage.setItem(key, `${CHUNK_MARK}${count}`);
}

async function deleteValue(key: string): Promise<void> {
  const head = await storage.getItem(key);
  await storage.removeItem(key);
  if (head?.startsWith(CHUNK_MARK)) {
    const count = Number(head.slice(CHUNK_MARK.length));
    for (let i = 0; i < count; i++) await storage.removeItem(`${key}#${i}`);
  }
}

// --- The tiny database the engine expects -----------------------------------
// Two tables only, exactly as on the server: `snapshots` (key, payload,
// fetchedAt) and `favorites` (team, createdAt). The chainable shapes below
// cover every query the engine makes and nothing more.

interface ColumnRef {
  __column: string;
}
interface TableRef {
  __table: "snapshots" | "favorites";
  key: ColumnRef;
  team: ColumnRef;
}

export const schema = {
  snapshots: {
    __table: "snapshots",
    key: { __column: "key" },
    team: { __column: "team" },
  } as TableRef,
  favorites: {
    __table: "favorites",
    key: { __column: "key" },
    team: { __column: "team" },
  } as TableRef,
};

export function eq(column: ColumnRef, value: string): { column: string; value: string } {
  return { column: column.__column, value };
}

type Row = Record<string, unknown>;

function rowKey(table: TableRef["__table"], row: Row): string {
  return table === "snapshots" ? String(row.key) : String(row.team);
}

function storageKey(table: TableRef["__table"], id: string): string {
  return `football-db:${table}:${id}`;
}

function serialise(row: Row): string {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? { __date: v.toISOString() } : v;
  }
  return JSON.stringify(out);
}

function deserialise(json: string): Row {
  const raw = JSON.parse(json) as Row;
  const out: Row = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] =
      v && typeof v === "object" && "__date" in (v as Row)
        ? new Date(String((v as Row).__date))
        : v;
  }
  return out;
}

// Snapshot rows are read constantly (every photo/team/player cache check),
// so decoded rows are kept in memory for the session.
const rowCache = new Map<string, Row | null>();

async function getRow(table: TableRef["__table"], id: string): Promise<Row | null> {
  const key = storageKey(table, id);
  if (rowCache.has(key)) return rowCache.get(key) ?? null;
  const json = await readValue(key).catch(() => null);
  let row: Row | null = null;
  if (json) {
    try {
      row = deserialise(json);
    } catch {
      row = null;
    }
  }
  rowCache.set(key, row);
  return row;
}

async function putRow(table: TableRef["__table"], row: Row): Promise<void> {
  const key = storageKey(table, rowKey(table, row));
  rowCache.set(key, row);
  await writeValue(key, serialise(row)).catch(() => undefined);
}

async function removeRow(table: TableRef["__table"], id: string): Promise<void> {
  const key = storageKey(table, id);
  rowCache.set(key, null);
  await deleteValue(key).catch(() => undefined);
}

async function allRows(table: TableRef["__table"]): Promise<Row[]> {
  const prefix = `football-db:${table}:`;
  const keys = await storage.getAllKeys().catch(() => [] as readonly string[]);
  const ids = keys
    .filter((k) => k.startsWith(prefix) && !/#\d+$/.test(k))
    .map((k) => k.slice(prefix.length));
  const rows: Row[] = [];
  for (const id of ids) {
    const row = await getRow(table, id);
    if (row) rows.push(row);
  }
  return rows;
}

class InsertChain implements PromiseLike<void> {
  private job: Promise<void>;
  constructor(job: Promise<void>) { this.job = job; }
  onConflictDoUpdate(_opts: unknown): Promise<void> {
    // Inserts here are always upserts keyed by the primary key.
    return this.job;
  }
  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.job.then(onfulfilled, onrejected);
  }
}

class SelectChain implements PromiseLike<Row[]> {
  private filter: { column: string; value: string } | null = null;
  private max: number | null = null;
  private table: TableRef;
  constructor(table: TableRef) { this.table = table; }
  where(filter: { column: string; value: string }): this {
    this.filter = filter;
    return this;
  }
  limit(n: number): this {
    this.max = n;
    return this;
  }
  private async run(): Promise<Row[]> {
    let rows: Row[];
    if (this.filter) {
      const row = await getRow(this.table.__table, this.filter.value);
      rows = row && String(row[this.filter.column]) === this.filter.value ? [row] : [];
    } else {
      rows = await allRows(this.table.__table);
    }
    return this.max == null ? rows : rows.slice(0, this.max);
  }
  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onfulfilled, onrejected);
  }
}

// The engine reads rows with their real field types (payload: string,
// fetchedAt: Date…); the casts below keep that contract in one place.
export interface SnapshotRow {
  key: string;
  payload: string;
  fetchedAt: Date;
}
export interface FavoriteRow {
  team: string;
  createdAt: Date;
}

function makeDb() {
  return {
    insert: (table: TableRef) => ({
      values: (row: Row) => new InsertChain(putRow(table.__table, row)),
    }),
    select: () => ({
      from: (table: TableRef) =>
        new SelectChain(table) as unknown as PromiseLike<Array<SnapshotRow & FavoriteRow>> & {
          where: (f: { column: string; value: string }) => {
            limit: (n: number) => Promise<Array<SnapshotRow & FavoriteRow>>;
          };
        },
    }),
    delete: (table: TableRef) => ({
      where: async (filter: { column: string; value: string }) => {
        await removeRow(table.__table, filter.value);
      },
    }),
  };
}

export interface Ctx {
  db<T = unknown>(): ReturnType<typeof makeDb>;
  blobs: {
    head(key: string): Promise<null>;
    getUrl(key: string): Promise<string>;
    put(key: string, bytes: Uint8Array, opts: { contentType?: string }): Promise<void>;
  };
  invalidateQueries(): void;
}

export function makeCtx(onInvalidate: () => void = () => undefined): Ctx {
  return {
    db: () => makeDb(),
    blobs: {
      head: async () => null,
      getUrl: async (key) => key,
      put: async () => undefined,
    },
    invalidateQueries: onInvalidate,
  };
}

// --- Actions ----------------------------------------------------------------

export type ActionsModule = Record<string, unknown>;

export function defineAction<Req extends z.ZodType, Res>(def: {
  description: string;
  request: Req;
  response: unknown;
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<Res>;
}): (ctx: Ctx, args?: z.input<Req>) => Promise<Res> {
  return async (ctx, args) => def.handler(ctx, def.request.parse(args ?? {}));
}
