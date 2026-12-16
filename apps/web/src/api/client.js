// API client: short-lived access token in memory only, refreshed via the HttpOnly refresh cookie.
// Never stores tokens in localStorage.

const BASE = import.meta.env.VITE_API_URL ?? '';

let accessToken = null;
let refreshing = null;
const TOKEN_ERRORS = new Set(['unauthorized', 'token_expired', 'invalid_token', 'session_revoked']);
const listeners = new Set();

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || `Request failed (${status})`);
    this.status = status;
    this.code = body?.error || 'error';
    this.details = body?.details;
  }
}

export const onAuthChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (state) => listeners.forEach(fn => fn(state));

export function setAccessToken(t) { accessToken = t; }
export function hasSession() { return !!accessToken; }

/** Exchange the refresh cookie for a new access token. Single flight across callers. */
export function refresh() {
  if (!refreshing) {
    refreshing = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await fetch(`${BASE}/api/auth/refresh`, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' });
        if (r.status === 409) { await new Promise(res => setTimeout(res, 250 + attempt * 400)); continue; } // another tab just rotated it
        if (!r.ok) { accessToken = null; return false; }
        const b = await r.json();
        accessToken = b.accessToken;
        return true;
      }
      return false;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

export async function api(method, path, body, { retry = true, signal } = {}) {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const headers = {};
  if (!isForm) headers['content-type'] = 'application/json';
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  const r = await fetch(`${BASE}${path}`, {
    method, headers, credentials: 'include', signal,
    body: body === undefined ? (method === 'GET' || method === 'DELETE' ? undefined : '{}') : isForm ? body : JSON.stringify(body),
  });
  const text = await r.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
  // Only an expired/invalid access token triggers a refresh (not e.g. "wrong current password").
  if (r.status === 401 && retry && TOKEN_ERRORS.has(data.error)) {
    if (await refresh()) return api(method, path, body, { retry: false, signal });
    emit({ signedIn: false, reason: 'expired' });
  }
  if (!r.ok) throw new ApiError(r.status, data);
  return data;
}

export const get = (p, o) => api('GET', p, undefined, o);
export const post = (p, b, o) => api('POST', p, b, o);
export const patch = (p, b, o) => api('PATCH', p, b, o);
export const put = (p, b, o) => api('PUT', p, b, o);
export const del = (p, b, o) => api('DELETE', p, b, o);

/** remember=true keeps the sign-in cookie for 30 days so the site signs in by itself next visit. */
export async function signIn(login, password, remember = true) {
  const r = await post('/api/auth/login', { login, password, remember });
  accessToken = r.accessToken;
  emit({ signedIn: true });
  return r;
}
export async function register(data) {
  const r = await post('/api/auth/register', data);
  accessToken = r.accessToken;
  emit({ signedIn: true });
  return r;
}
export async function signOut() {
  try { await post('/api/auth/logout'); } catch { /* already gone */ }
  accessToken = null;
  emit({ signedIn: false, reason: 'signout' });
}
export function forceSignedOut(reason) { accessToken = null; emit({ signedIn: false, reason }); }

/** Human message for an error, with field details when the server sent them. */
export function errorText(e) {
  if (!e) return '';
  if (e.details?.length) return e.details.map(d => `${d.path}: ${d.message}`).join(' · ');
  if (e.name === 'TypeError') return 'Cannot reach NEXUS. Check your connection.';
  return e.message || 'Something went wrong';
}
