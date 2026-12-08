import { expect, test } from '@playwright/test';

interface TestApi {
  writeAndSync(
    databaseName: string,
    storage: 'auto' | 'opfs' | 'idb' | 'memory',
    items: Array<{ id: string; title: string; count: number }>,
  ): Promise<{
    resolvedStorage: string;
    rows: Array<{ id: string; title: string; count: number; syncStatus: string }>;
    pushedCount: number;
    crossOriginIsolated: boolean;
  }>;
  readAll(
    databaseName: string,
    storage: 'auto' | 'opfs' | 'idb' | 'memory',
  ): Promise<{
    resolvedStorage: string;
    rows: Array<{ id: string; title: string; count: number; syncStatus: string }>;
  }>;
  insertBatch(
    databaseName: string,
    storage: 'auto' | 'opfs' | 'idb' | 'memory',
    prefix: string,
    count: number,
  ): Promise<{ resolvedStorage: string }>;
  deleteDb(
    databaseName: string,
    storage: 'auto' | 'opfs' | 'idb' | 'memory',
  ): Promise<void>;
}

declare global {
  interface Window {
    __synclaireTest: TestApi;
  }
}

test('OPFS (auto) persists across page reloads without COOP/COEP headers', async ({ page }) => {
  const dbName = `opfs-reload-${Date.now()}.db`;
  await page.goto('/');

  const first = await page.evaluate(
    name =>
      window.__synclaireTest.writeAndSync(name, 'auto', [
        { id: 'n1', title: 'First note', count: 1 },
        { id: 'n2', title: 'Second note', count: 2 },
      ]),
    dbName,
  );

  expect(first.crossOriginIsolated).toBe(false);
  expect(first.resolvedStorage).toBe('opfs');
  expect(first.pushedCount).toBe(1);
  expect(first.rows.map(r => ({ id: r.id, title: r.title, syncStatus: r.syncStatus }))).toEqual([
    { id: 'n1', title: 'First note', syncStatus: 'synced' },
    { id: 'n2', title: 'Second note', syncStatus: 'synced' },
  ]);

  // Full page reload — data must persist in OPFS.
  await page.reload();
  const afterReload = await page.evaluate(
    name => window.__synclaireTest.readAll(name, 'auto'),
    dbName,
  );
  expect(afterReload.resolvedStorage).toBe('opfs');
  expect(afterReload.rows.map(r => r.id)).toEqual(['n1', 'n2']);

  // deleteDatabase removes persisted OPFS files.
  await page.evaluate(name => window.__synclaireTest.deleteDb(name, 'auto'), dbName);
  await page.reload();
  const afterDelete = await page.evaluate(
    name => window.__synclaireTest.readAll(name, 'auto'),
    dbName,
  );
  expect(afterDelete.rows).toEqual([]);
});

test('IndexedDB fallback (idb) persists across page reloads and cleans up on deleteDatabase', async ({
  page,
}) => {
  const dbName = `idb-reload-${Date.now()}.db`;
  await page.goto('/');

  const first = await page.evaluate(
    name =>
      window.__synclaireTest.writeAndSync(name, 'idb', [
        { id: 'i1', title: 'IDB note', count: 42 },
      ]),
    dbName,
  );
  expect(first.resolvedStorage).toBe('idb');
  expect(first.rows.map(r => r.id)).toEqual(['i1']);

  await page.reload();
  const afterReload = await page.evaluate(
    name => window.__synclaireTest.readAll(name, 'idb'),
    dbName,
  );
  expect(afterReload.resolvedStorage).toBe('idb');
  expect(afterReload.rows.map(r => ({ id: r.id, count: r.count }))).toEqual([
    { id: 'i1', count: 42 },
  ]);

  await page.evaluate(name => window.__synclaireTest.deleteDb(name, 'idb'), dbName);
  await page.reload();
  const afterDelete = await page.evaluate(
    name => window.__synclaireTest.readAll(name, 'idb'),
    dbName,
  );
  expect(afterDelete.rows).toEqual([]);
});

test('multi-tab concurrent writes on OPFS succeed without SQLITE_BUSY corruption', async ({
  context,
}) => {
  const dbName = `multitab-${Date.now()}.db`;
  const page1 = await context.newPage();
  const page2 = await context.newPage();
  await Promise.all([page1.goto('/'), page2.goto('/')]);

  await Promise.all([
    page1.evaluate(name => window.__synclaireTest.insertBatch(name, 'auto', 'tab1', 10), dbName),
    page2.evaluate(name => window.__synclaireTest.insertBatch(name, 'auto', 'tab2', 10), dbName),
  ]);

  const result = await page1.evaluate(
    name => window.__synclaireTest.readAll(name, 'auto'),
    dbName,
  );
  expect(result.rows).toHaveLength(20);
  await page1.evaluate(name => window.__synclaireTest.deleteDb(name, 'auto'), dbName);
});
