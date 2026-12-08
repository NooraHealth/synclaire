import fs from 'node:fs';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wasmBinary = fs.readFileSync(
  require.resolve('@journeyapps/wa-sqlite/dist/wa-sqlite-async.wasm'),
);

import {
  hasUnsyncedChanges,
  openDatabase,
  Q,
  synchronize,
  type Database,
  type Schema,
} from '../../src';
import { BetterSqliteDriver } from '../../src/testing';
import { openWebSqliteDriver } from '../../src/web';
import { WaSqliteEngine } from '../../src/web/engine';
import type { WorkerRequest, WorkerResponse } from '../../src/web/types';
import {
  COUNTRY_SPECS,
  synclaireMigrations,
  synclaireSchema,
  type CountryCode,
} from '../fixtures/countries';

const COUNTRY_CODES = Object.keys(COUNTRY_SPECS) as CountryCode[];

/** Dumps all user tables + local_storage + PRAGMA user_version from any Driver-backed Database. */
async function dumpDatabase<S extends Schema>(db: Database<S>) {
  const versionRow = await db.driver.first<{ user_version: number }>('PRAGMA user_version');
  const tables: Record<string, unknown[]> = {};
  for (const name of db.schema.tableNames) {
    tables[name] = await db.driver.all(`SELECT * FROM "${name}" ORDER BY id`);
  }
  const localStorage = await db.driver.all('SELECT key, value FROM local_storage ORDER BY key');
  return {
    version: versionRow?.user_version ?? 0,
    tables,
    localStorage,
  };
}

/** Creates an in-process mock Worker backed by WaSqliteEngine to exercise WorkerBackend RPC. */
function createMockWorker(): Worker {
  const messageListeners = new Set<(event: MessageEvent<WorkerResponse>) => void>();
  let engine: WaSqliteEngine | null = null;
  let chain = Promise.resolve();

  const emit = (data: WorkerResponse) => {
    const event = { data } as MessageEvent<WorkerResponse>;
    for (const listener of messageListeners) listener(event);
  };

  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === 'message' && typeof listener === 'function') {
        messageListeners.add(listener as (event: MessageEvent<WorkerResponse>) => void);
      }
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === 'message' && typeof listener === 'function') {
        messageListeners.delete(listener as (event: MessageEvent<WorkerResponse>) => void);
      }
    },
    postMessage(req: WorkerRequest) {
      chain = chain.then(async () => {
        try {
          let result: unknown;
          switch (req.op) {
            case 'open':
              engine = await WaSqliteEngine.open({
                databaseName: req.databaseName,
                storage: req.storage,
                wasmUrl: req.wasmUrl,
                wasmBinary: req.wasmBinary,
                busyTimeoutMs: req.busyTimeoutMs,
              });
              result = { databaseName: engine.databaseName, storage: engine.storage };
              break;
            case 'exec':
              await engine!.exec(req.sql);
              break;
            case 'run':
              result = await engine!.run(req.sql, req.params);
              break;
            case 'all':
              result = await engine!.all(req.sql, req.params);
              break;
            case 'first':
              result = await engine!.first(req.sql, req.params);
              break;
            case 'begin':
              await engine!.begin();
              break;
            case 'commit':
              await engine!.commit();
              break;
            case 'rollback':
              await engine!.rollback();
              break;
            case 'close':
              await engine?.close();
              engine = null;
              break;
            case 'deleteDatabase':
              await engine?.deleteDatabase();
              engine = null;
              break;
          }
          emit({ id: req.id, ok: true, result });
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          emit({
            id: req.id,
            ok: false,
            error: { name: error.name, message: error.message },
          });
        }
      });
    },
    terminate() {
      messageListeners.clear();
    },
  } as unknown as Worker;
}

describe('WebSqliteDriver conformance', () => {
  it('runs statements, binds SqlValues including Uint8Array, and commits transactions', async () => {
    const d = await openWebSqliteDriver({ databaseName: ':memory:', wasmBinary });
    expect(d.storage).toBe('memory');
    await d.exec('CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER, b BLOB, n TEXT)');
    const r1 = await d.run('INSERT INTO t VALUES (?, ?, ?, ?)', [
      'a',
      1,
      new Uint8Array([1, 2, 3]),
      null,
    ]);
    expect(r1.changes).toBe(1);

    await d.transaction(async tx => {
      await tx.run('INSERT INTO t VALUES (?, ?, ?, ?)', ['b', 2, null, 'hello']);
    });

    const rows = await d.all<{ id: string; v: number; b: Uint8Array | null; n: string | null }>(
      'SELECT * FROM t ORDER BY id',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).toBe('a');
    expect(rows[0]!.v).toBe(1);
    expect(rows[0]!.b).toEqual(new Uint8Array([1, 2, 3]));
    expect(rows[0]!.n).toBeNull();
    expect(rows[1]).toEqual({ id: 'b', v: 2, b: null, n: 'hello' });

    expect(await d.first('SELECT * FROM t WHERE id = ?', ['missing'])).toBeNull();
    await d.close();
  });

  it('rolls back on error', async () => {
    const d = await openWebSqliteDriver({ databaseName: ':memory:', wasmBinary });
    await d.exec('CREATE TABLE t (id TEXT PRIMARY KEY)');
    await expect(
      d.transaction(async tx => {
        await tx.run('INSERT INTO t VALUES (?)', ['a']);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await d.all('SELECT * FROM t')).toEqual([]);
    await d.close();
  });

  it('serialises 20 concurrent transactions', async () => {
    const d = await openWebSqliteDriver({ databaseName: ':memory:', wasmBinary });
    await d.exec('CREATE TABLE t (n INTEGER)');
    await d.run('INSERT INTO t VALUES (0)');
    const inc = () =>
      d.transaction(async tx => {
        const row = await tx.first<{ n: number }>('SELECT n FROM t');
        await new Promise(r => setTimeout(r, 1));
        await tx.run('UPDATE t SET n = ?', [row!.n + 1]);
      });
    await Promise.all(Array.from({ length: 20 }, inc));
    expect(await d.first('SELECT n FROM t')).toEqual({ n: 20 });
    await d.close();
  });

  it('works through WorkerBackend RPC including rollback and error propagation', async () => {
    const d = await openWebSqliteDriver({
      databaseName: ':memory:',
      storage: 'memory',
      wasmBinary,
      useWorker: true,
      worker: () => createMockWorker(),
    });
    expect(d.storage).toBe('memory');
    await d.exec('CREATE TABLE items (id TEXT PRIMARY KEY, count INTEGER)');
    await d.run('INSERT INTO items VALUES (?, ?)', ['x', 10]);
    expect(await d.first('SELECT * FROM items WHERE id = ?', ['x'])).toEqual({
      id: 'x',
      count: 10,
    });

    await expect(
      d.transaction(async tx => {
        await tx.run('UPDATE items SET count = 99 WHERE id = ?', ['x']);
        throw new Error('abort-tx');
      }),
    ).rejects.toThrow('abort-tx');

    expect(await d.first('SELECT * FROM items WHERE id = ?', ['x'])).toEqual({
      id: 'x',
      count: 10,
    });
    await d.deleteDatabase();
  });
});

describe('WebSqliteDriver 1:1 parity with BetterSqliteDriver', () => {
  it.each(COUNTRY_CODES)(
    '%s: schema, writes, queries, and sync produce identical DB state and push payloads',
    async (country: CountryCode) => {
      const schema = synclaireSchema(country);
      const migrations = synclaireMigrations(country);
      let clock = 1_790_000_000_000;
      const now = () => {
        clock += 1000;
        return clock;
      };

      const runLifecycle = async (driver: BetterSqliteDriver | Awaited<ReturnType<typeof openWebSqliteDriver>>) => {
        clock = 1_790_000_000_000;
        const db = await openDatabase({
          driver,
          schema,
          migrations,
          now,
          deleteCreatedImmediately: false,
        });

        const pushed: unknown[] = [];

        // 1. Initial pull
        await synchronize({
          database: db,
          sendCreatedAsUpdated: true,
          pullChanges: async () => ({
            timestamp: 1_790_000_010_000,
            changes: {
              nurses: {
                created: [
                  {
                    id: 'n1',
                    name: 'Asha',
                    number: '9999999999',
                    account_status: 'active',
                    date_of_tot: 1_700_000_000_000,
                  },
                ],
                updated: [],
                deleted: [],
              },
              patient_sessions: { created: [], updated: [], deleted: [] },
              patient_session_nurses: { created: [], updated: [], deleted: [] },
            },
          }),
          pushChanges: async ({ changes }) => {
            pushed.push(changes);
          },
        });

        // 2. Local writes: insert session + join row, update nurse, mark deleted
        await db.write(async tx => {
          await tx.insert('patient_sessions', {
            id: 's1',
            date: 1_790_000_020_000,
            created_by: 'n1',
            class_type: 'anc',
          } as any);
          await tx.insert('patient_session_nurses', {
            id: 'psn1',
            session_id: 's1',
            nurse_id: 'n1',
          } as any);
          await tx.update('nurses', 'n1', { name: 'Asha Devi' } as any);
        });

        const joined = await db.query(
          'patient_sessions',
          Q.on('patient_session_nurses', 'nurse_id', 'n1'),
          Q.sortBy('date', 'desc'),
          Q.take(10),
        );
        const unsyncedBefore = await hasUnsyncedChanges({ database: db });

        // 3. Second sync pushes local changes + merges remote edit
        await synchronize({
          database: db,
          sendCreatedAsUpdated: true,
          pullChanges: async () => ({
            timestamp: 1_790_000_050_000,
            changes: {
              nurses: {
                created: [],
                updated: [{ id: 'n1', name: 'Remote Name', account_status: 'verified' }],
                deleted: [],
              },
              patient_sessions: { created: [], updated: [], deleted: [] },
              patient_session_nurses: { created: [], updated: [], deleted: [] },
            },
          }),
          pushChanges: async ({ changes }) => {
            pushed.push(changes);
          },
        });

        const unsyncedAfter = await hasUnsyncedChanges({ database: db });
        const dump = await dumpDatabase(db);
        await db.close();
        return { joined, unsyncedBefore, unsyncedAfter, pushed, dump };
      };

      const nodeResult = await runLifecycle(new BetterSqliteDriver({ path: ':memory:' }));
      const webResult = await runLifecycle(
        await openWebSqliteDriver({ databaseName: ':memory:', wasmBinary }),
      );

      expect(webResult.joined).toEqual(nodeResult.joined);
      expect(webResult.unsyncedBefore).toBe(true);
      expect(webResult.unsyncedAfter).toBe(false);
      expect(webResult.pushed).toEqual(nodeResult.pushed);
      expect(webResult.dump).toEqual(nodeResult.dump);
    },
  );
});
