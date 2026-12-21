import { neon, Pool } from '@neondatabase/serverless';
import type { CFEnv, DbExecutor, DbQueryResult } from './types';

export function resolveDatabaseUrl(env: CFEnv): string {
  const fromBinding = typeof env?.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (fromBinding) return fromBinding;
  try {
    const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const fromProc = typeof procEnv?.DATABASE_URL === 'string' ? procEnv.DATABASE_URL.trim() : '';
    if (fromProc) return fromProc;
  } catch {
    /* ignore */
  }
  return '';
}

export function createDb(env: CFEnv): { configured: boolean; db: DbExecutor | null; databaseUrl: string } {
  const databaseUrl = resolveDatabaseUrl(env);
  if (!databaseUrl) {
    return { configured: false, db: null, databaseUrl: '' };
  }
  const sql = neon(databaseUrl, { fullResults: true });
  const db: DbExecutor = {
    async query<T = Record<string, any>>(text: string, params: unknown[] = []): Promise<DbQueryResult<T>> {
      const res = await sql.query(text, params as any[]);
      const rows = Array.isArray((res as any)?.rows) ? ((res as any).rows as T[]) : [];
      const rowCount = typeof (res as any)?.rowCount === 'number' ? (res as any).rowCount : rows.length;
      return { rows, rowCount };
    }
  };
  return { configured: true, db, databaseUrl };
}

export async function withTransaction<T>(
  databaseUrl: string,
  fn: (client: DbExecutor) => Promise<T>
): Promise<T> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const executor: DbExecutor = {
      async query<R = Record<string, any>>(text: string, params: unknown[] = []): Promise<DbQueryResult<R>> {
        const res = await client.query(text, params as any[]);
        return {
          rows: (res.rows || []) as R[],
          rowCount: typeof res.rowCount === 'number' ? res.rowCount : (res.rows?.length || 0)
        };
      }
    };
    const result = await fn(executor);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    client.release();
    try {
      await pool.end();
    } catch {
      /* ignore pool close failure */
    }
  }
}

export async function probeDatabase(db: DbExecutor | null): Promise<{ connected: boolean; errorCode: string }> {
  if (!db) return { connected: false, errorCode: 'MISSING_DATABASE_URL' };
  try {
    await db.query('SELECT 1 AS ok');
    return { connected: true, errorCode: '' };
  } catch (err: any) {
    const code = typeof err?.code === 'string' && err.code ? err.code : 'CONNECTION_FAILED';
    return { connected: false, errorCode: code };
  }
}
