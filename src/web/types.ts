import type { SqlValue } from '../driver/types';

export type WebStorageKind = 'auto' | 'opfs' | 'idb' | 'memory';

export type ResolvedWebStorage = 'opfs' | 'idb' | 'memory';

export interface OpenWebSqliteDriverOptions {
  /** Database name, e.g. `in_123.db`, or `:memory:`. */
  databaseName: string;
  /**
   * Storage backend:
   * - `'auto'` (default): uses `OPFSCoopSyncVFS` when available in a Worker (no COOP/COEP
   *   headers required), falling back to `IDBBatchAtomicVFS` (IndexedDB).
   * - `'opfs'`: requires `OPFSCoopSyncVFS` (must run in a Dedicated Worker with OPFS support).
   * - `'idb'`: forces `IDBBatchAtomicVFS` (IndexedDB).
   * - `'memory'`: in-memory SQLite (ephemeral, useful for tests).
   */
  storage?: WebStorageKind;
  /**
   * Custom URL or path to `wa-sqlite-async.wasm`. Useful for PWA Service Worker precaching
   * or custom bundler asset paths.
   */
  wasmUrl?: string;
  /**
   * Pre-loaded `wa-sqlite-async.wasm` bytes. Useful for offline PWA precaching or Node tests
   * where `fetch('file://...')` is unavailable.
   */
  wasmBinary?: Uint8Array | ArrayBuffer;
  /**
   * Run SQLite inside a Dedicated Web Worker (default `true` when `Worker` is available and
   * storage is not `'memory'`). Set `false` to run inline on the current thread (e.g. in
   * environments without Web Workers or in Node/Vitest tests).
   */
  useWorker?: boolean;
  /**
   * Custom Worker instance or factory (e.g. `() => new MyWorker()` for Vite/Webpack bundlers
   * that need static worker entrypoints).
   */
  worker?: Worker | (() => Worker);
  /** SQLite `PRAGMA busy_timeout` in milliseconds (default `5000`). */
  busyTimeoutMs?: number;
}

export type WorkerRequestPayload =
  | {
      op: 'open';
      databaseName: string;
      storage: WebStorageKind;
      wasmUrl?: string;
      wasmBinary?: Uint8Array | ArrayBuffer;
      busyTimeoutMs: number;
    }
  | { op: 'exec'; sql: string }
  | { op: 'run'; sql: string; params?: readonly SqlValue[] }
  | { op: 'all'; sql: string; params?: readonly SqlValue[] }
  | { op: 'first'; sql: string; params?: readonly SqlValue[] }
  | { op: 'begin' }
  | { op: 'commit' }
  | { op: 'rollback' }
  | { op: 'close' }
  | { op: 'deleteDatabase' };

export type WorkerRequest = WorkerRequestPayload & { id: number };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { name: string; message: string } };
