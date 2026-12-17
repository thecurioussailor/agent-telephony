import pg from 'pg';

// The minimal query surface the app uses. pg.Pool satisfies it; tests pass PGlite through an adapter.
export type Db = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 2000, // never hang a request waiting for a connection
    statement_timeout: 2000,       // the worker gives up after 3 s; fail before that
    query_timeout: 2500,
  });
}
