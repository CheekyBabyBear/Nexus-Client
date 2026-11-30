import type { Queryable } from '../db.js';
export async function audit(q: Queryable, userId: string | null, event: string, ip?: string | null, meta: object = {}) {
  await q.query('INSERT INTO audit_log(user_id, event, ip, meta) VALUES ($1,$2,$3,$4)', [userId, event, ip ?? null, meta]);
}
