import { col, defineSchema, openDatabase, Q, synchronize } from '../../src';
import { openWebSqliteDriver, type WebStorageKind } from '../../src/web';

const schema = defineSchema({
  version: 1,
  tables: {
    notes: {
      columns: {
        title: col.string(),
        count: col.number(),
        updated_at: col.number(),
        created_at: col.number(),
      },
      timestamps: true,
    },
  },
});

function createWorker() {
  return new Worker(new URL('../../src/web/worker.ts', import.meta.url), {
    type: 'module',
  });
}

async function open(databaseName: string, storage: WebStorageKind = 'auto') {
  const driver = await openWebSqliteDriver({
    databaseName,
    storage,
    worker: createWorker,
  });
  const db = await openDatabase({ driver, schema });
  return { driver, db };
}

(window as unknown as Record<string, unknown>).__synclaireTest = {
  async writeAndSync(databaseName: string, storage: WebStorageKind, items: Array<{ id: string; title: string; count: number }>) {
    const { driver, db } = await open(databaseName, storage);
    const resolvedStorage = driver.storage;
    await db.write(async tx => {
      for (const item of items) {
        await tx.insert('notes', item);
      }
    });
    const pushed: unknown[] = [];
    await synchronize({
      database: db,
      sendCreatedAsUpdated: true,
      pullChanges: async () => ({
        timestamp: Date.now(),
        changes: { notes: { created: [], updated: [], deleted: [] } },
      }),
      pushChanges: async ({ changes }) => {
        pushed.push(changes);
      },
    });
    const rows = await db.query('notes', Q.sortBy('id', 'asc'));
    await db.close();
    return { resolvedStorage, rows, pushedCount: pushed.length, crossOriginIsolated: self.crossOriginIsolated };
  },

  async readAll(databaseName: string, storage: WebStorageKind) {
    const { driver, db } = await open(databaseName, storage);
    const resolvedStorage = driver.storage;
    const rows = await db.query('notes', Q.sortBy('id', 'asc'));
    await db.close();
    return { resolvedStorage, rows };
  },

  async insertBatch(databaseName: string, storage: WebStorageKind, prefix: string, count: number) {
    const { driver, db } = await open(databaseName, storage);
    const resolvedStorage = driver.storage;
    for (let i = 0; i < count; i += 1) {
      await db.write(async tx => {
        await tx.insert('notes', {
          id: `${prefix}-${i}`,
          title: `${prefix} note ${i}`,
          count: i,
        });
      });
    }
    await db.close();
    return { resolvedStorage };
  },

  async deleteDb(databaseName: string, storage: WebStorageKind) {
    const { driver } = await open(databaseName, storage);
    await driver.deleteDatabase();
  },
};
