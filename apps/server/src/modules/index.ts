import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import { friendsRoutes } from './friends/routes.js';
import { chatRoutes } from './chat/routes.js';
import { invitationsRoutes } from './invitations/routes.js';
import { groupsRoutes } from './groups/routes.js';
import { voiceRoutes } from './voice/routes.js';
import { presenceRoutes } from './presence/routes.js';
import { notificationsRoutes } from './notifications/routes.js';
import { hostsRoutes } from './hosts/routes.js';
import { agentRoutes } from './agent/routes.js';
import { streamRoutes } from './stream/routes.js';
import { steamRoutes } from './steam/routes.js';
import { launcherRoutes } from './launcher/routes.js';

export type Module = (app: FastifyInstance, ctx: Ctx) => Promise<void>;

/** Feature modules, registered in order (later modules may depend on services of earlier ones). */
export const modules: Module[] = [notificationsRoutes, friendsRoutes, chatRoutes, invitationsRoutes, groupsRoutes, voiceRoutes, presenceRoutes, hostsRoutes, agentRoutes, streamRoutes, steamRoutes, launcherRoutes];
