import type pg from 'pg';
import type { Mailer } from './lib/mailer.js';
import type { Hub } from './realtime/hub.js';
import type { Config } from './config.js';

/** Shared services handed to every module. */
export interface Ctx {
  db: pg.Pool;
  config: Config;
  mailer: Mailer;
  hub: Hub;
  /** Late-bound services registered by modules (presence, notifications, queue …). */
  services: Record<string, any>;
}

export interface AuthUser {
  id: string;
  sessionId: string;
  username: string;
  isAdmin: boolean;
}

declare module 'fastify' {
  interface FastifyRequest { user?: AuthUser }
}
