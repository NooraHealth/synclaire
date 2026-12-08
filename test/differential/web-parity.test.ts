import fs from 'node:fs';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hasUnsyncedChanges, openDatabase, synchronize, type Database, type Schema } from '../../src';
import { openWebSqliteDriver } from '../../src/web';
import {
  COUNTRY_SPECS,
  synclaireMigrations,
  synclaireSchema,
  type CountryCode,
} from '../fixtures/countries';
import { FakeClock, WatermelonClient, type PullResponse, type SyncServer } from './harness';

const require = createRequire(import.meta.url);
const wasmBinary = fs.readFileSync(
  require.resolve('@journeyapps/wa-sqlite/dist/wa-sqlite-async.wasm'),
);

const COUNTRY_CODES = Object.keys(COUNTRY_SPECS) as CountryCode[];

async function dumpWeb<S extends Schema>(db: Database<S>) {
  const versionRow = await db.driver.first<{ user_version: number }>('PRAGMA user_version');
  const ddl = await db.driver.all<{ type: string; name: string; sql: string }>(
    `SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name`,
  );
  const rows: Record<string, unknown[]> = {};
  for (const name of [...db.schema.tableNames].sort()) {
    rows[name] = await db.driver.all(`SELECT * FROM "${name}" ORDER BY id`);
  }
  const local_storage = await db.driver.all<{ key: string; value: string }>(
    'SELECT key, value FROM local_storage ORDER BY key',
  );
  return {
    user_version: versionRow?.user_version ?? 0,
    ddl,
    local_storage,
    rows,
  };
}

describe('WatermelonDB 0.27.1 vs Synclaire WebSqliteDriver differential parity', () => {
  const clock = new FakeClock();

  beforeEach(() => clock.install());
  afterEach(() => clock.uninstall());

  it.each(COUNTRY_CODES)(
    '%s: matches WatermelonDB on pull, local edits, conflicts, failed push, remote delete, and reset',
    async (country: CountryCode) => {
      const wm = new WatermelonClient(country);
      const webDriver = await openWebSqliteDriver({ databaseName: ':memory:', wasmBinary });
      const webDb = await openDatabase({
        driver: webDriver,
        schema: synclaireSchema(country),
        migrations: synclaireMigrations(country),
        now: () => clock.t,
        deleteCreatedImmediately: false,
      });

      const runBothSync = async (pullResp: PullResponse, failPush = false) => {
        const wmPushed: unknown[] = [];
        const webPushed: unknown[] = [];

        const makeServer = (bucket: unknown[]): SyncServer => ({
          pull: async () => structuredClone(pullResp),
          push: async changes => {
            bucket.push(structuredClone(changes));
            if (failPush) throw new Error('HTTP 500');
          },
        });

        const wmOutcome = await wm.sync(makeServer(wmPushed));
        let webOk = true;
        try {
          await synchronize({
            database: webDb,
            sendCreatedAsUpdated: true,
            pullChanges: async () => structuredClone(pullResp),
            pushChanges: async ({ changes }) => {
              webPushed.push(structuredClone(changes));
              if (failPush) throw new Error('HTTP 500');
            },
          });
        } catch {
          webOk = false;
        }

        expect(webOk).toBe(wmOutcome.ok);
        expect(webPushed).toEqual(wmPushed);
        expect(await hasUnsyncedChanges({ database: webDb })).toBe(await wm.hasUnsyncedChanges());
        expect(await dumpWeb(webDb)).toEqual(wm.dump());
      };

      // Step 1: initial pull
      await runBothSync({
        timestamp: clock.t,
        changes: {
          nurses: {
            created: [
              {
                id: 'n1',
                name: 'Kavita',
                number: '9000000001',
                account_status: 'active',
                date_of_tot: 1_700_000_000_000,
              },
            ],
            updated: [],
            deleted: [],
          },
          patient_sessions: {
            created: [
              {
                id: 's-remote',
                date: 1_789_000_000_000,
                created_by: 'n1',
                class_type: 'anc',
                created_at: 1_789_000_000_000,
                updated_at: 1_789_000_000_000,
              },
            ],
            updated: [],
            deleted: [],
          },
          patient_session_nurses: { created: [], updated: [], deleted: [] },
        },
      });

      // Step 2: local insert + update + delete
      clock.advance(5000);
      await wm.insert('patient_sessions', {
        id: 's-local',
        date: clock.t,
        created_by: 'n1',
        class_type: 'pnc',
      });
      await wm.update('nurses', 'n1', { name: 'Kavita Sharma' });
      await wm.markDeleted('patient_sessions', 's-remote');

      await webDb.write(async tx => {
        await tx.insert('patient_sessions', {
          id: 's-local',
          date: clock.t,
          created_by: 'n1',
          class_type: 'pnc',
        } as any);
        await tx.update('nurses', 'n1', { name: 'Kavita Sharma' } as any);
        await tx.markDeleted('patient_sessions', 's-remote');
      });

      expect(await dumpWeb(webDb)).toEqual(wm.dump());

      // Step 3: failed push keeps local changes dirty identically
      clock.advance(5000);
      await runBothSync(
        {
          timestamp: clock.t,
          changes: {
            nurses: {
              created: [],
              updated: [{ id: 'n1', name: 'Server Name', account_status: 'verified' }],
              deleted: [],
            },
            patient_sessions: { created: [], updated: [], deleted: [] },
            patient_session_nurses: { created: [], updated: [], deleted: [] },
          },
        },
        true,
      );

      // Step 4: retry succeeds and marks everything synced
      clock.advance(5000);
      await runBothSync({
        timestamp: clock.t,
        changes: {
          nurses: { created: [], updated: [], deleted: [] },
          patient_sessions: { created: [], updated: [], deleted: [] },
          patient_session_nurses: { created: [], updated: [], deleted: [] },
        },
      });

      // Step 5: reset matches WatermelonDB
      await wm.reset();
      await webDb.reset();
      expect(await dumpWeb(webDb)).toEqual(wm.dump());

      await webDb.close();
    },
  );
});
