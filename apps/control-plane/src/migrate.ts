// Applies infra/migrations/*.sql in name order, once each, recorded in schema_migrations.
// Usage: pnpm --filter control-plane migrate
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const dir = fileURLToPath(new URL('../../../infra/migrations/', import.meta.url));

export async function migrate(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }) {
  await client.query(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const { rows } = await client.query(`select name from schema_migrations`);
  const done = new Set(rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await readFile(dir + f, 'utf8');
    await client.query('begin');
    try {
      await client.query(sql);
      await client.query(`insert into schema_migrations (name) values ($1)`, [f]);
      await client.query('commit');
      applied.push(f);
    } catch (e) {
      await client.query('rollback');
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    }
  }
  return applied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const applied = await migrate(client);
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
  } finally {
    await client.end();
  }
}
