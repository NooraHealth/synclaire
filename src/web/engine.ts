import type { RunResult, SqlRow, SqlValue } from '../driver/types';
import type { ResolvedWebStorage, WebStorageKind } from './types';

type Params = readonly SqlValue[];

interface WaSqliteAPI {
  open_v2(filename: string, flags?: number, vfsName?: string): Promise<number>;
  close(db: number): Promise<number>;
  exec(db: number, sql: string): Promise<number>;
  statements(
    db: number,
    sql: string,
    options?: { unscoped?: boolean },
  ): AsyncIterable<number>;
  bind_collection(stmt: number, bindings: unknown[] | Record<string, unknown>): number;
  step(stmt: number): Promise<number>;
  column_names(stmt: number): string[];
  row(stmt: number): unknown[];
  changes(db: number): number;
  get_autocommit(db: number): number;
  vfs_register(vfs: unknown, makeDefault?: boolean): number;
}

interface WaSqliteVfs {
  close?(): Promise<void> | void;
}

const SQLITE_ROW = 100;
const SQLITE_OPEN_READWRITE = 0x00000002;
const SQLITE_OPEN_CREATE = 0x00000004;

function canUseOpfsSync(): boolean {
  // OPFSCoopSyncVFS requires FileSystemFileHandle.prototype.createSyncAccessHandle,
  // which is only exposed in Dedicated Web Workers (no COOP/COEP headers required).
  const g = globalThis as Record<string, unknown>;
  const nav = g.navigator as { storage?: { getDirectory?: unknown } } | undefined;
  const handleCtor = g.FileSystemFileHandle as { prototype?: Record<string, unknown> } | undefined;
  return (
    typeof nav?.storage?.getDirectory === 'function' &&
    typeof handleCtor?.prototype?.createSyncAccessHandle === 'function' &&
    typeof g.window === 'undefined'
  );
}

function canUseIndexedDb(): boolean {
  return typeof (globalThis as Record<string, unknown>).indexedDB !== 'undefined';
}

function cloneValue(val: unknown): SqlValue {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return new Uint8Array(val);
  if (typeof val === 'number' || typeof val === 'string') return val;
  if (typeof val === 'bigint') return Number(val);
  return String(val);
}

function rowToObject<T = SqlRow>(columns: string[], values: unknown[]): T {
  const obj: SqlRow = {};
  for (let i = 0; i < columns.length; i += 1) {
    obj[columns[i]!] = cloneValue(values[i]);
  }
  return obj as T;
}

function sanitizeDbFileName(name: string): string {
  return name.replace(/^\/+/, '');
}

async function removeOpfsFiles(databaseName: string): Promise<void> {
  const nav = (globalThis as Record<string, unknown>).navigator as
    | { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } }
    | undefined;
  if (!nav?.storage?.getDirectory) return;
  const root = await nav.storage.getDirectory();
  const base = sanitizeDbFileName(databaseName);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      await root.removeEntry(`${base}${suffix}`);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'NotFoundError') throw err;
    }
  }
}

async function deleteIndexedDb(idbName: string): Promise<void> {
  const idb = (globalThis as Record<string, unknown>).indexedDB as IDBFactory | undefined;
  if (!idb) return;
  await new Promise<void>((resolve, reject) => {
    const req = idb.deleteDatabase(idbName);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error(`Failed to delete IndexedDB "${idbName}"`));
    req.onblocked = () => resolve();
  });
}

let sqliteInitPromise: Promise<{ module: unknown; sqlite3: WaSqliteAPI }> | null = null;
let lastWasmKey: string | undefined;

async function getSqlite(
  wasmUrl?: string,
  wasmBinary?: Uint8Array | ArrayBuffer,
): Promise<{ module: unknown; sqlite3: WaSqliteAPI }> {
  const key = `${wasmUrl ?? ''}::${wasmBinary ? 'bin' : 'url'}`;
  if (sqliteInitPromise && key === lastWasmKey) return sqliteInitPromise;
  lastWasmKey = key;
  sqliteInitPromise = (async () => {
    const { default: SQLiteESMFactory } = await import('@journeyapps/wa-sqlite/dist/wa-sqlite-async.mjs');
    const SQLite = await import('@journeyapps/wa-sqlite');
    const moduleConfig: Record<string, unknown> = {};
    if (wasmUrl) moduleConfig.locateFile = () => wasmUrl;
    if (wasmBinary) moduleConfig.wasmBinary = wasmBinary;
    const module = await SQLiteESMFactory(
      Object.keys(moduleConfig).length > 0 ? moduleConfig : undefined,
    );
    const sqlite3 = SQLite.Factory(module) as unknown as WaSqliteAPI;
    return { module, sqlite3 };
  })();
  sqliteInitPromise.catch(() => {
    sqliteInitPromise = null;
  });
  return sqliteInitPromise;
}

export interface OpenEngineOptions {
  databaseName: string;
  storage: WebStorageKind;
  wasmUrl?: string;
  wasmBinary?: Uint8Array | ArrayBuffer;
  busyTimeoutMs: number;
}

export class WaSqliteEngine {
  private closed = false;

  private constructor(
    private readonly sqlite3: WaSqliteAPI,
    private readonly db: number,
    readonly databaseName: string,
    readonly storage: ResolvedWebStorage,
    private readonly vfs: WaSqliteVfs | null,
    private readonly vfsName: string | undefined,
  ) {}

  static async open(options: OpenEngineOptions): Promise<WaSqliteEngine> {
    const { module, sqlite3 } = await getSqlite(options.wasmUrl, options.wasmBinary);
    const isMemory = options.storage === 'memory' || options.databaseName === ':memory:';

    if (isMemory) {
      const db = await sqlite3.open_v2(':memory:', SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
      return new WaSqliteEngine(sqlite3, db, ':memory:', 'memory', null, undefined);
    }

    const fileName = sanitizeDbFileName(options.databaseName);
    let resolved: ResolvedWebStorage;
    let vfs: WaSqliteVfs | null = null;
    let vfsName: string | undefined;

    const tryOpfs = async (): Promise<boolean> => {
      if (!canUseOpfsSync()) return false;
      // @ts-expect-error -- wa-sqlite example VFS ships plain JS
      const { OPFSCoopSyncVFS } = await import('@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js');
      const name = `synclaire-opfs:${fileName}`;
      const instance = (await OPFSCoopSyncVFS.create(name, module)) as WaSqliteVfs;
      sqlite3.vfs_register(instance, false);
      vfs = instance;
      vfsName = name;
      return true;
    };

    const openIdb = async (): Promise<void> => {
      if (!canUseIndexedDb()) {
        throw new Error(
          'IndexedDB is not available in this environment. Pass storage: "memory" for non-browser tests.',
        );
      }
      const mod = (await import('@journeyapps/wa-sqlite/src/examples/IDBBatchAtomicVFS.js')) as unknown as {
        IDBBatchAtomicVFS: { create(name: string, wasmModule: unknown): Promise<WaSqliteVfs> };
      };
      const name = `synclaire-idb:${fileName}`;
      const instance = await mod.IDBBatchAtomicVFS.create(name, module);
      sqlite3.vfs_register(instance, false);
      vfs = instance;
      vfsName = name;
    };

    if (options.storage === 'opfs') {
      if (!(await tryOpfs())) {
        throw new Error(
          'OPFS SyncAccessHandle is not available. Run openWebSqliteDriver in a Dedicated Web Worker or use storage: "auto".',
        );
      }
      resolved = 'opfs';
    } else if (options.storage === 'idb') {
      await openIdb();
      resolved = 'idb';
    } else {
      // 'auto': prefer OPFS in Worker (no COOP/COEP required), fall back to IndexedDB.
      let opfsOk = false;
      try {
        opfsOk = await tryOpfs();
      } catch {
        opfsOk = false;
      }
      if (opfsOk) {
        resolved = 'opfs';
      } else {
        await openIdb();
        resolved = 'idb';
      }
    }

    const dbPath = resolved === 'opfs' ? `/${fileName}` : fileName;
    const db = await sqlite3.open_v2(dbPath, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, vfsName);
    await sqlite3.exec(db, `PRAGMA busy_timeout = ${options.busyTimeoutMs}`);
    return new WaSqliteEngine(sqlite3, db, fileName, resolved, vfs, vfsName);
  }

  async exec(sql: string): Promise<void> {
    await this.sqlite3.exec(this.db, sql);
  }

  async run(sql: string, params?: Params): Promise<RunResult> {
    for await (const stmt of this.sqlite3.statements(this.db, sql)) {
      if (params && params.length > 0) {
        this.sqlite3.bind_collection(stmt, [...params]);
      }
      while ((await this.sqlite3.step(stmt)) === SQLITE_ROW) {
        // drain any rows returned by RETURNING or PRAGMA
      }
    }
    return { changes: this.sqlite3.changes(this.db) };
  }

  async all<T = SqlRow>(sql: string, params?: Params): Promise<T[]> {
    const rows: T[] = [];
    for await (const stmt of this.sqlite3.statements(this.db, sql)) {
      if (params && params.length > 0) {
        this.sqlite3.bind_collection(stmt, [...params]);
      }
      const columns = this.sqlite3.column_names(stmt);
      while ((await this.sqlite3.step(stmt)) === SQLITE_ROW) {
        rows.push(rowToObject<T>(columns, this.sqlite3.row(stmt)));
      }
    }
    return rows;
  }

  async first<T = SqlRow>(sql: string, params?: Params): Promise<T | null> {
    let result: T | null = null;
    for await (const stmt of this.sqlite3.statements(this.db, sql)) {
      if (params && params.length > 0) {
        this.sqlite3.bind_collection(stmt, [...params]);
      }
      const columns = this.sqlite3.column_names(stmt);
      if ((await this.sqlite3.step(stmt)) === SQLITE_ROW && result === null) {
        result = rowToObject<T>(columns, this.sqlite3.row(stmt));
      }
    }
    return result;
  }

  async begin(): Promise<void> {
    await this.sqlite3.exec(this.db, 'BEGIN IMMEDIATE');
  }

  async commit(): Promise<void> {
    await this.sqlite3.exec(this.db, 'COMMIT');
  }

  async rollback(): Promise<void> {
    if (this.sqlite3.get_autocommit(this.db) === 0) {
      await this.sqlite3.exec(this.db, 'ROLLBACK');
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.sqlite3.close(this.db);
    await this.vfs?.close?.();
  }

  async deleteDatabase(): Promise<void> {
    await this.close();
    if (this.storage === 'opfs') {
      await removeOpfsFiles(this.databaseName);
    } else if (this.storage === 'idb' && this.vfsName) {
      await deleteIndexedDb(this.vfsName);
    }
  }
}
