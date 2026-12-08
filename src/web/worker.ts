import { Mutex } from '../utils/Mutex';
import { WaSqliteEngine } from './engine';
import type { WorkerRequest, WorkerResponse } from './types';

let engine: WaSqliteEngine | null = null;
const opMutex = new Mutex();

function requireEngine(): WaSqliteEngine {
  if (!engine) throw new Error('WebSqliteDriver worker: database is not open');
  return engine;
}

async function handleRequest(req: WorkerRequest): Promise<unknown> {
  switch (req.op) {
    case 'open': {
      engine = await WaSqliteEngine.open({
        databaseName: req.databaseName,
        storage: req.storage,
        wasmUrl: req.wasmUrl,
        wasmBinary: req.wasmBinary,
        busyTimeoutMs: req.busyTimeoutMs,
      });
      return { databaseName: engine.databaseName, storage: engine.storage };
    }
    case 'exec':
      await requireEngine().exec(req.sql);
      return undefined;
    case 'run':
      return requireEngine().run(req.sql, req.params);
    case 'all':
      return requireEngine().all(req.sql, req.params);
    case 'first':
      return requireEngine().first(req.sql, req.params);
    case 'begin':
      await requireEngine().begin();
      return undefined;
    case 'commit':
      await requireEngine().commit();
      return undefined;
    case 'rollback':
      await requireEngine().rollback();
      return undefined;
    case 'close': {
      const current = engine;
      engine = null;
      await current?.close();
      return undefined;
    }
    case 'deleteDatabase': {
      const current = engine;
      engine = null;
      await current?.deleteDatabase();
      return undefined;
    }
  }
}

const workerScope = globalThis as unknown as {
  addEventListener: (type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void) => void;
  postMessage: (message: WorkerResponse) => void;
};

workerScope.addEventListener('message', event => {
  const req = event.data;
  void opMutex.runExclusive(async () => {
    try {
      const result = await handleRequest(req);
      workerScope.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      workerScope.postMessage({
        id: req.id,
        ok: false,
        error: { name: error.name, message: error.message },
      });
    }
  });
});
