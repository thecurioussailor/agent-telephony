import { createHash, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

// constant-time compare; hashing first makes the lengths equal
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** Require `Authorization: Bearer <token>`. An empty configured token rejects everything. */
export function bearer(token: string): MiddlewareHandler {
  return async (c, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '');
    if (!token || !m || !safeEqual(m[1]!, token)) return c.json({ error: 'unauthorized' }, 401);
    await next();
  };
}
