import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import sharp from 'sharp';
import { startServer, register, http, cookieFrom, makeClient, connectWs } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

describe('registration and login', () => {
  it('registers, hashes the password with argon2id and never stores plaintext', async () => {
    const a = await register(env.base, 'alice');
    const row = (await env.db.query('SELECT password_hash FROM users WHERE id=$1', [a.id])).rows[0];
    expect(row.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(row.password_hash).not.toContain('correct horse');
    const me = await a.req('GET', '/api/me');
    expect(me.status).toBe(200);
    expect(me.body.user.username).toBe('alice');
    expect(me.body.user.emailVerified).toBeUndefined();
    expect(me.body.settings.theme).toBe('nexus');
  });

  it('rejects duplicate usernames/emails and weak input', async () => {
    const dup = await http(env.base, 'POST', '/api/auth/register', { email: 'other@example.com', username: 'ALICE', password: 'correct horse battery' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('username_taken');
    const weak = await http(env.base, 'POST', '/api/auth/register', { email: 'x@example.com', username: 'x!', password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error).toBe('validation_error');
  });

  it('logs in by email or username with a generic error on failure', async () => {
    const ok = await http(env.base, 'POST', '/api/auth/login', { login: 'alice@example.com', password: 'correct horse battery' });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toBeTruthy();
    const ok2 = await http(env.base, 'POST', '/api/auth/login', { login: 'alice', password: 'correct horse battery' });
    expect(ok2.status).toBe(200);
    const bad = await http(env.base, 'POST', '/api/auth/login', { login: 'alice', password: 'nope nope nope' });
    const ghost = await http(env.base, 'POST', '/api/auth/login', { login: 'ghost', password: 'nope nope nope' });
    expect(bad.status).toBe(401);
    expect(ghost.status).toBe(401);
    expect(bad.body.error).toBe(ghost.body.error);
  });

  it('"Remember me" keeps the cookie for 30 days; without it the cookie ends with the browser', async () => {
    const kept = await http(env.base, 'POST', '/api/auth/login', { login: 'alice', password: 'correct horse battery', remember: true });
    expect(kept.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
    const dflt = await http(env.base, 'POST', '/api/auth/login', { login: 'alice', password: 'correct horse battery' });
    expect(dflt.headers.get('set-cookie')).toMatch(/Max-Age=/);
    const once = await http(env.base, 'POST', '/api/auth/login', { login: 'alice', password: 'correct horse battery', remember: false });
    expect(once.status).toBe(200);
    expect(once.headers.get('set-cookie')).not.toMatch(/Max-Age|Expires/);
    const row = (await env.db.query(`SELECT remember, expires_at < now() + interval '2 days' AS short FROM sessions WHERE id=$1`, [once.body.sessionId])).rows[0];
    expect(row).toEqual({ remember: false, short: true });
    // Refreshing keeps each session's choice.
    const r1 = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: cookieFrom(once.headers) });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('set-cookie')).not.toMatch(/Max-Age|Expires/);
    const r2 = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: cookieFrom(kept.headers) });
    expect(r2.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
  });

  it('rejects requests without, or with a tampered/expired, token', async () => {
    expect((await http(env.base, 'GET', '/api/me')).status).toBe(401);
    const a = await register(env.base);
    const tampered = a.token.slice(0, -3) + 'abc';
    expect((await http(env.base, 'GET', '/api/me', undefined, { authorization: `Bearer ${tampered}` })).status).toBe(401);
  });

  it('expired access tokens are refused', async () => {
    const u = await register(env.base);
    const { SignJWT } = await import('jose');
    const sid = (await env.db.query('SELECT id FROM sessions WHERE user_id=$1', [u.id])).rows[0].id;
    const expired = await new SignJWT({ sid, typ: 'access' }).setProtectedHeader({ alg: 'HS256' }).setSubject(u.id)
      .setIssuer('nexus').setAudience('nexus-api').setIssuedAt(Math.floor(Date.now() / 1000) - 1200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 600).sign(new TextEncoder().encode(env.server.ctx.config.jwtSecret));
    const r = await http(env.base, 'GET', '/api/me', undefined, { authorization: `Bearer ${expired}` });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('token_expired');
  });
});

describe('sessions', () => {
  it('rotates refresh tokens and detects reuse of an old one', async () => {
    const a = await register(env.base);
    const r1 = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: a.cookie });
    expect(r1.status).toBe(200);
    const newCookie = cookieFrom(r1.headers);
    expect(newCookie).not.toBe(a.cookie);
    // Immediate reuse of the previous cookie looks like a multi-tab race → 409, not a revoke.
    const race = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: a.cookie });
    expect(race.status).toBe(409);
    // Pretend the rotation happened long ago, then replay the old token: session is revoked.
    await env.db.query(`UPDATE sessions SET rotated_at = now() - interval '1 hour' WHERE user_id=$1`, [a.id]);
    const replay = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: a.cookie });
    expect(replay.status).toBe(401);
    const after = await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: newCookie });
    expect(after.status).toBe(401);
    expect((await http(env.base, 'GET', '/api/me', undefined, { authorization: `Bearer ${r1.body.accessToken}` })).status).toBe(401);
  });

  it('lists sessions, revokes one remotely, and closes its websocket', async () => {
    const a = await register(env.base);
    const login = await http(env.base, 'POST', '/api/auth/login', { login: a.username, password: 'correct horse battery' });
    const second = makeClient(env.base, a.id, a.username, login.body.accessToken, cookieFrom(login.headers));
    const ws = await connectWs(env.base, second);
    const list = await a.req('GET', '/api/auth/sessions');
    expect(list.body.sessions).toHaveLength(2);
    const closed = new Promise<number>(res => ws.ws.once('close', (code) => res(code)));
    const del = await a.req('DELETE', `/api/auth/sessions/${login.body.sessionId}`);
    expect(del.status).toBe(200);
    expect(await closed).toBe(4001);
    expect((await second.req('GET', '/api/me')).status).toBe(401);
    expect((await a.req('GET', '/api/me')).status).toBe(200);
  });

  it('signs out', async () => {
    const a = await register(env.base);
    expect((await http(env.base, 'POST', '/api/auth/logout', undefined, { cookie: a.cookie })).status).toBe(200);
    expect((await a.req('GET', '/api/me')).status).toBe(401);
    expect((await http(env.base, 'POST', '/api/auth/refresh', undefined, { cookie: a.cookie })).status).toBe(401);
  });

  it('refuses websocket upgrades without a valid single-use ticket', async () => {
    const a = await register(env.base);
    const t = await a.req('POST', '/api/realtime/ticket');
    const WebSocket = (await import('ws')).default;
    const tryWs = (q: string) => new Promise<string>((res) => {
      const ws = new WebSocket(env.base.replace('http', 'ws') + '/ws' + q);
      ws.on('open', () => { ws.close(); res('open'); });
      ws.on('error', () => res('error'));
      ws.on('unexpected-response', () => res('refused'));
    });
    expect(await tryWs('')).toBe('refused');
    expect(await tryWs('?ticket=bogus')).toBe('refused');
    expect(await tryWs(`?ticket=${t.body.ticket}`)).toBe('open');
    expect(await tryWs(`?ticket=${t.body.ticket}`)).toBe('refused'); // single use
  });
});

describe('no email verification; password reset', () => {
  it('sends no verification email and needs none to use the app', async () => {
    const a = await register(env.base, 'noverify');
    expect(env.server.ctx.mailer.outbox.some(m => m.to === 'noverify@example.com')).toBe(false);
    expect((await http(env.base, 'POST', '/api/auth/verify-email', { token: 'x'.repeat(20) })).status).toBe(404);
    expect((await a.req('POST', '/api/groups', { name: 'Straight in' })).status).toBe(201);
    expect((await a.req('POST', '/api/hosts', { name: 'My PC' })).status).toBe(201);
  });

  it('resets the password, signs out every session, and does not reveal unknown emails', async () => {
    const a = await register(env.base, 'resetme');
    const unknown = await http(env.base, 'POST', '/api/auth/forgot-password', { email: 'nobody@example.com' });
    expect(unknown.status).toBe(200);
    await http(env.base, 'POST', '/api/auth/forgot-password', { email: 'resetme@example.com' });
    const mail = env.server.ctx.mailer.outbox.findLast(m => m.to === 'resetme@example.com' && m.subject.includes('Reset'))!;
    const token = mail.text.match(/token=([A-Za-z0-9_-]+)/)![1];
    expect((await http(env.base, 'POST', '/api/auth/reset-password', { token, password: 'a brand new password' })).status).toBe(200);
    expect((await a.req('GET', '/api/me')).status).toBe(401);
    expect((await http(env.base, 'POST', '/api/auth/login', { login: 'resetme', password: 'correct horse battery' })).status).toBe(401);
    expect((await http(env.base, 'POST', '/api/auth/login', { login: 'resetme', password: 'a brand new password' })).status).toBe(200);
    expect((await http(env.base, 'POST', '/api/auth/reset-password', { token, password: 'another new password' })).status).toBe(400);
  });

  it('a mail server failure does not break forgot-password or reveal anything', async () => {
    await register(env.base, 'mailfail');
    const m = env.server.ctx.mailer;
    const orig = m.send;
    m.send = async () => { throw new Error('SMTP down'); };
    try {
      const r = await http(env.base, 'POST', '/api/auth/forgot-password', { email: 'mailfail@example.com' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true });
    } finally { m.send = orig; }
  });

  it('change password keeps the current session and signs out others', async () => {
    const a = await register(env.base);
    const other = await http(env.base, 'POST', '/api/auth/login', { login: a.username, password: 'correct horse battery' });
    const r = await a.req('POST', '/api/auth/change-password', { currentPassword: 'correct horse battery', newPassword: 'even better password' });
    expect(r.status).toBe(200);
    expect(r.body.signedOutSessions).toBe(1);
    expect((await a.req('GET', '/api/me')).status).toBe(200);
    expect((await http(env.base, 'GET', '/api/me', undefined, { authorization: `Bearer ${other.body.accessToken}` })).status).toBe(401);
  });
});

describe('profiles and settings', () => {
  it('edits the profile and settings with validation', async () => {
    const a = await register(env.base);
    const p = await a.req('PATCH', '/api/me', { displayName: 'Ace Pilot', bio: 'I like racing games' });
    expect(p.status).toBe(200);
    expect(p.body.user.displayName).toBe('Ace Pilot');
    const s = await a.req('PATCH', '/api/me/settings', { theme: 'steam', performanceMode: 'balanced', shareActivity: true });
    expect(s.body.settings).toMatchObject({ theme: 'steam', performanceMode: 'balanced', shareActivity: true });
    expect((await a.req('PATCH', '/api/me/settings', { theme: 'pink' })).status).toBe(400);
    expect((await a.req('PATCH', '/api/me/settings', { isAdmin: true })).status).toBe(400);
  });

  it('respects profile visibility', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await a.req('PATCH', '/api/me', { bio: 'secret bio' });
    const hidden = await b.req('GET', `/api/users/${a.username}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.profileVisible).toBe(false); // default: friends only
    expect(hidden.body.bio).toBeUndefined();
    await a.req('PATCH', '/api/me/settings', { profileVisibility: 'everyone' });
    expect((await b.req('GET', `/api/users/${a.username}`)).body.bio).toBe('secret bio');
  });

  it('uploads an avatar, re-encodes it as WebP, and rejects non-images', async () => {
    const a = await register(env.base);
    const png = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#9b7cff' } }).png().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'me.png');
    const r = await fetch(env.base + '/api/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${a.token}` }, body: form });
    expect(r.status).toBe(200);
    const { avatarUrl } = await r.json() as any;
    expect(avatarUrl).toMatch(/^\/uploads\/avatar_.+\.webp$/);
    const img = await fetch(env.base + avatarUrl);
    expect(img.headers.get('content-type')).toBe('image/webp');
    expect(img.headers.get('x-content-type-options')).toBe('nosniff');
    const meta = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 256, 256]);

    const evil = new FormData();
    evil.append('file', new Blob(['<svg onload=alert(1)>'], { type: 'image/png' }), 'x.png');
    const bad = await fetch(env.base + '/api/me/avatar', { method: 'POST', headers: { authorization: `Bearer ${a.token}` }, body: evil });
    expect(bad.status).toBe(400);
    expect((await fetch(env.base + '/uploads/..%2f..%2fetc%2fpasswd')).status).toBe(404);
  });
});

describe('account deletion', () => {
  it('requires the password and confirmation, then removes the account and its sessions', async () => {
    const a = await register(env.base);
    expect((await a.req('DELETE', '/api/account', { password: 'wrong password', confirm: 'DELETE' })).status).toBe(401);
    expect((await a.req('DELETE', '/api/account', { password: 'correct horse battery' })).status).toBe(400);
    expect((await a.req('DELETE', '/api/account', { password: 'correct horse battery', confirm: 'DELETE' })).status).toBe(200);
    expect((await env.db.query('SELECT 1 FROM users WHERE id=$1', [a.id])).rowCount).toBe(0);
    expect((await env.db.query('SELECT 1 FROM sessions WHERE user_id=$1', [a.id])).rowCount).toBe(0);
    expect((await http(env.base, 'POST', '/api/auth/login', { login: a.username, password: 'correct horse battery' })).status).toBe(401);
  });
});

describe('rate limiting', () => {
  it('limits login attempts per client', async () => {
    const { buildApp } = await import('../src/app.js');
    const limited = await buildApp({ db: env.db, config: { ...env.server.ctx.config, rateLimit: { globalPerMinute: 600, authPerMinute: 3 } } as any });
    const port = await limited.listen(0, '127.0.0.1');
    process.env.RATE_LIMIT_DISABLED = 'false';
    try {
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await http(`http://127.0.0.1:${port}`, 'POST', '/api/auth/login', { login: 'nobody', password: 'wrong password' })).status);
      expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
      expect(codes.slice(3)).toEqual([429, 429]);
    } finally { process.env.RATE_LIMIT_DISABLED = 'true'; await limited.close(); }
  });
});
