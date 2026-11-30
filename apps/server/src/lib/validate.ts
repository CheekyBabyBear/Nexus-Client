import { z } from 'zod';
import { badRequest } from './errors.js';

export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw badRequest('validation_error', 'Some fields are invalid',
      r.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

export const uuid = z.string().uuid();
export const username = z.string().trim().regex(/^[A-Za-z0-9_]{3,20}$/, '3–20 letters, numbers or underscores');
export const email = z.string().trim().toLowerCase().email().max(254);
export const password = z.string().min(10, 'At least 10 characters').max(256);
export const displayName = z.string().trim().min(1).max(40);
export { z };
