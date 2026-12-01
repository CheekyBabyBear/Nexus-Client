import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest } from '../../lib/errors.js';
import { one, many, tx } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';

const appKey = z.string().regex(/^[0-9a-f]{16}$/);
const MAX_APPS = 500;
export const MAX_SHORTCUTS = 24;
const clean = (s: string) => s.replace(/[\u0000-\u001f]/g, '').trim();

/**
 * Whole PC launcher. When a Whole PC session starts, the agent opens a small themed window on the
 * PC with the owner's chosen shortcuts. The browser only ever picks from apps the agent itself
 * found on the PC (by an opaque key); no path or command ever travels from a browser to the PC.
 */
export async function launcherRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);

  /** What the agent needs: on/off, theme and the chosen shortcuts in order (only ones still on the PC). */
  async function agentConfig(hostId: string) {
    const h = await one<any>(ctx.db, 'SELECT launcher_enabled, launcher_theme, launcher_apps FROM hosts WHERE id=$1', [hostId]);
    if (!h) return null;
    const rows = await many<any>(ctx.db, 'SELECT app_key, name FROM host_apps WHERE host_id=$1 AND app_key = ANY($2::text[])', [hostId, h.launcher_apps]);
    const byKey = new Map(rows.map(r => [r.app_key, r.name]));
    const apps = (h.launcher_apps as string[]).filter(k => byKey.has(k)).map(k => ({ key: k, name: byKey.get(k) }));
    return { enabled: h.launcher_enabled, theme: h.launcher_theme, apps };
  }
  ctx.services.launcherConfig = agentConfig;
  const push = async (hostId: string) => {
    const cfg = await agentConfig(hostId);
    if (cfg) ctx.services.agentBus.send(hostId, { type: 'launcher.config', ...cfg });
  };

  app.get('/api/hosts/:id/launcher', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    const h = await one<any>(ctx.db, 'SELECT launcher_enabled, launcher_theme, launcher_apps, apps_synced_at FROM hosts WHERE id=$1', [id]);
    const apps = await many<any>(ctx.db, 'SELECT app_key, name, folder FROM host_apps WHERE host_id=$1 ORDER BY lower(name)', [id]);
    const known = new Set(apps.map(a => a.app_key));
    return {
      enabled: h.launcher_enabled, theme: h.launcher_theme,
      shortcuts: (h.launcher_apps as string[]).filter(k => known.has(k)),
      apps: apps.map(a => ({ key: a.app_key, name: a.name, folder: a.folder })),
      syncedAt: h.apps_synced_at,
    };
  });

  app.put('/api/hosts/:id/launcher', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({
      enabled: z.boolean(), theme: z.enum(['nexus', 'geforce', 'steam']),
      shortcuts: z.array(appKey).max(MAX_SHORTCUTS),
    }), req.body);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    const keys = [...new Set(b.shortcuts)];
    if (keys.length) {
      const found = await many<any>(ctx.db, 'SELECT app_key FROM host_apps WHERE host_id=$1 AND app_key = ANY($2::text[])', [id, keys]);
      if (found.length !== keys.length) throw badRequest('unknown_app', 'One of those apps is no longer on the PC. Refresh the list and try again.');
    }
    await ctx.db.query('UPDATE hosts SET launcher_enabled=$2, launcher_theme=$3, launcher_apps=$4 WHERE id=$1', [id, b.enabled, b.theme, keys]);
    await push(id);
    return { enabled: b.enabled, theme: b.theme, shortcuts: keys };
  });

  app.post('/api/hosts/:id/launcher/refresh', { preHandler: requireAuth, config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    return { ok: ctx.services.agentBus.send(id, { type: 'apps.refresh' }) };
  });

  // ---- agent messages ------------------------------------------------------------------
  const appSchema = z.object({ key: appKey, name: z.string().min(1).max(120), folder: z.string().max(120).optional() });
  ctx.services.agentHandlers.set('apps.list', async (c: { hostId: string }, msg: any) => {
    const raw: unknown[] = Array.isArray(msg.apps) ? msg.apps.slice(0, MAX_APPS) : [];
    const apps = raw.map(a => appSchema.safeParse(a)).filter(r => r.success).map(r => r.data!)
      .map(a => ({ ...a, name: clean(a.name), folder: a.folder ? clean(a.folder) : null })).filter(a => a.name);
    await tx(ctx.db, async (cl) => {
      await cl.query('DELETE FROM host_apps WHERE host_id=$1', [c.hostId]);
      if (apps.length) {
        await cl.query(`INSERT INTO host_apps(host_id, app_key, name, folder)
          SELECT $1, x.k, x.n, x.f FROM unnest($2::text[], $3::text[], $4::text[]) AS x(k, n, f) ON CONFLICT DO NOTHING`,
        [c.hostId, apps.map(a => a.key), apps.map(a => a.name), apps.map(a => a.folder)]);
      }
      await cl.query('UPDATE hosts SET apps_synced_at=now() WHERE id=$1', [c.hostId]);
    });
    ctx.hub.toTopic(`host:${c.hostId}`, { type: 'host.apps', hostId: c.hostId, count: apps.length });
    await push(c.hostId); // names may have changed, and removed apps drop out of the launcher
  });
}
