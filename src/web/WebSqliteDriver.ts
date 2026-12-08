import type { Driver, RunResult, SqlExecutor, SqlRow, SqlValue } from '../driver/types';
import { Mutex } from '../utils/Mutex';
import { WaSqliteEngine } from './engine';
import type {
  OpenWebSqliteDriverOptions,
  ResolvedWebStorage,
  WebStorageKind,
  WorkerRequestPayload,
  WorkerResponse,
} from './types';

type Params = readonly SqlValue[];

interface Backend {
  readonly databaseName: string;
  readonly storage: ResolvedWebStorage;
  exec(sql: string): Promise<void>;
  run(sql: string, params?: Params): Promise<RunResult>;
  all<T = SqlRow>(sql: string, params?: Params): Promise<T[]>;
  first<T = SqlRow>(sql: string, params?: Params): Promise<T | null>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
  deleteDatabase(): Promise<void>;
}

class InlineBackend implements Backend {
  private readonly opMutex = new Mutex();

  constructor(private readonly engine: WaSqliteEngine) {}

  get databaseName(): string {
    return this.engine.databaseName;
  }

  get storage(): ResolvedWebStorage {
    return this.engine.storage;
  }

  exec(sql: string) {
    return this.opMutex.runExclusive(() => this.engine.exec(sql));
  }

  run(sql: string, params?: Params) {
    return this.opMutex.runExclusive(() => this.engine.run(sql, params));
  }

  all<T = SqlRow>(sql: string, params?: Params) {
    return this.opMutex.runExclusive(() => this.engine.all<T>(sql, params));
  }

  first<T = SqlRow>(sql: string, params?: Params) {
    return this.opMutex.runExclusive(() => this.engine.first<T>(sql, params));
  }

  begin() {
    return this.opMutex.runExclusive(() => this.engine.begin());
  }

  commit() {
    return this.opMutex.runExclusive(() => this.engine.commit());
  }

  rollback() {
    return this.opMutex.runExclusive(() => this.engine.rollback());
  }

  close() {
    return this.opMutex.runExclusive(() => this.engine.close());
  }

  deleteDatabase() {
    return this.opMutex.runExclusive(() => this.engine.deleteDatabase());
  }
}

class WorkerBackend implements Backend {
  private nextId = 1;

  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  private terminated = false;

  readonly databaseName: string;

  readonly storage: ResolvedWebStorage;

  private constructor(
    private readonly worker: Worker,
    private readonly ownsWorker: boolean,
    databaseName: string,
    storage: ResolvedWebStorage,
  ) {
    this.databaseName = databaseName;
    this.storage = storage;
  }

  static async open(
    worker: Worker,
    ownsWorker: boolean,
    options: {
      databaseName: string;
      storage: WebStorageKind;
      wasmUrl?: string;
      wasmBinary?: Uint8Array | ArrayBuffer;
      busyTimeoutMs: number;
    },
  ): Promise<WorkerBackend> {
    const backend = new WorkerBackend(worker, ownsWorker, options.databaseName, 'opfs');
    worker.addEventListener('message', backend.onMessage);
    worker.addEventListener('error', backend.onError);
    try {
      const opened = (await backend.call({
        op: 'open',
        databaseName: options.databaseName,
        storage: options.storage,
        wasmUrl: options.wasmUrl,
        wasmBinary: options.wasmBinary,
        busyTimeoutMs: options.busyTimeoutMs,
      })) as { databaseName: string; storage: ResolvedWebStorage };
      (backend as { databaseName: string }).databaseName = opened.databaseName;
      (backend as { storage: ResolvedWebStorage }).storage = opened.storage;
      return backend;
    } catch (err) {
      backend.cleanup();
      throw err;
    }
  }

  private readonly onMessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      const err = new Error(msg.error.message);
      err.name = msg.error.name;
      entry.reject(err);
    }
  };

  private readonly onError = (event: ErrorEvent) => {
    const err = new Error(event.message || 'WebSqliteDriver worker error');
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
  };

  private call<T>(payload: WorkerRequestPayload): Promise<T> {
    if (this.terminated) {
      return Promise.reject(new Error('WebSqliteDriver: worker has been closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.worker.postMessage({ ...payload, id });
    });
  }

  private cleanup() {
    if (this.terminated) return;
    this.terminated = true;
    this.worker.removeEventListener('message', this.onMessage);
    this.worker.removeEventListener('error', this.onError);
    if (this.ownsWorker) this.worker.terminate();
  }

  exec(sql: string) {
    return this.call<void>({ op: 'exec', sql });
  }

  run(sql: string, params?: Params) {
    return this.call<RunResult>({ op: 'run', sql, params });
  }

  all<T = SqlRow>(sql: string, params?: Params) {
    return this.call<T[]>({ op: 'all', sql, params });
  }

  first<T = SqlRow>(sql: string, params?: Params) {
    return this.call<T | null>({ op: 'first', sql, params });
  }

  begin() {
    return this.call<void>({ op: 'begin' });
  }

  commit() {
    return this.call<void>({ op: 'commit' });
  }

  rollback() {
    return this.call<void>({ op: 'rollback' });
  }

  async close() {
    if (this.terminated) return;
    try {
      await this.call<void>({ op: 'close' });
    } finally {
      this.cleanup();
    }
  }

  async deleteDatabase() {
    if (this.terminated) return;
    try {
      await this.call<void>({ op: 'deleteDatabase' });
    } finally {
      this.cleanup();
    }
  }
}

const openConnections = new Map<string, Promise<WebSqliteDriver>>();

export class WebSqliteDriver implements Driver {
  readonly name: string;

  readonly storage: ResolvedWebStorage;

  private readonly txMutex = new Mutex();

  private readonly txExecutor: SqlExecutor;

  private closed = false;

  constructor(
    private readonly backend: Backend,
    private readonly cacheKey: string | null,
  ) {
    this.name = backend.databaseName;
    this.storage = backend.storage;
    this.txExecutor = {
      exec: sql => this.backend.exec(sql),
      run: (sql, params) => this.backend.run(sql, params),
      all: <T = SqlRow>(sql: string, params?: Params) => this.backend.all<T>(sql, params),
      first: <T = SqlRow>(sql: string, params?: Params) => this.backend.first<T>(sql, params),
    };
  }

  exec(sql: string) {
    return this.txMutex.runExclusive(() => this.backend.exec(sql));
  }

  run(sql: string, params?: Params) {
    return this.txMutex.runExclusive(() => this.backend.run(sql, params));
  }

  all<T = SqlRow>(sql: string, params?: Params) {
    return this.txMutex.runExclusive(() => this.backend.all<T>(sql, params));
  }

  first<T = SqlRow>(sql: string, params?: Params) {
    return this.txMutex.runExclusive(() => this.backend.first<T>(sql, params));
  }

  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.txMutex.runExclusive(async () => {
      await this.backend.begin();
      try {
        const result = await fn(this.txExecutor);
        await this.backend.commit();
        return result;
      } catch (error) {
        await this.backend.rollback().catch(() => {});
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.cacheKey) openConnections.delete(this.cacheKey);
    await this.backend.close();
  }

  async deleteDatabase(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.cacheKey) openConnections.delete(this.cacheKey);
    await this.backend.deleteDatabase();
  }
}

function createWorker(option?: Worker | (() => Worker)): { worker: Worker; owns: boolean } {
  if (typeof option === 'function') return { worker: option(), owns: true };
  if (option) return { worker: option, owns: false };
  return {
    worker: new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    owns: true,
  };
}

/**
 * Opens (or returns the cached) browser SQLite connection for `databaseName`.
 * Uses `OPFSCoopSyncVFS` in a Dedicated Worker by default (no COOP/COEP headers required),
 * falling back to `IDBBatchAtomicVFS` (IndexedDB) when OPFS is unavailable.
 */
export function openWebSqliteDriver(
  options: OpenWebSqliteDriverOptions,
): Promise<WebSqliteDriver> {
  const storage: WebStorageKind =
    options.databaseName === ':memory:' ? 'memory' : (options.storage ?? 'auto');
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  const cacheKey = storage === 'memory' ? null : `${storage}::${options.databaseName}`;

  if (cacheKey) {
    const cached = openConnections.get(cacheKey);
    if (cached) return cached;
  }

  const shouldUseWorker =
    options.useWorker ??
    (storage !== 'memory' && (options.worker !== undefined || typeof Worker !== 'undefined'));

  const opening = (async () => {
    let backend: Backend;
    if (shouldUseWorker) {
      const { worker, owns } = createWorker(options.worker);
      backend = await WorkerBackend.open(worker, owns, {
        databaseName: options.databaseName,
        storage,
        wasmUrl: options.wasmUrl,
        wasmBinary: options.wasmBinary,
        busyTimeoutMs,
      });
    } else {
      const engine = await WaSqliteEngine.open({
        databaseName: options.databaseName,
        storage,
        wasmUrl: options.wasmUrl,
        wasmBinary: options.wasmBinary,
        busyTimeoutMs,
      });
      backend = new InlineBackend(engine);
    }
    return new WebSqliteDriver(backend, cacheKey);
  })();

  if (cacheKey) {
    openConnections.set(cacheKey, opening);
    opening.catch(() => openConnections.delete(cacheKey));
  }
  return opening;
}
