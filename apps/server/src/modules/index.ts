import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import { friendsRoutes } from './friends/routes.js';

export type Module = (app: FastifyInstance, ctx: Ctx) => Promise<void>;

/** Feature modules, registered in order. Later phases append here. */
export const modules: Module[] = [friendsRoutes];
