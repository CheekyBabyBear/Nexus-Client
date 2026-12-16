import React, { useId, useState } from 'react';
import { Command, Eye, EyeOff, ShieldCheck, Users, Headphones, MonitorPlay } from 'lucide-react';
import { post, signIn, register, errorText } from '../api/client.js';
import { Button, Field, Toggle } from '../components/ui.jsx';
import { go } from '../app/router.js';

function Shell({ children }) {
  return <div className="auth-shell">
    <section className="auth-hero" aria-hidden="true">
      <div className="brand"><div className="brand-mark"><Command size={21} strokeWidth={2.4} /></div><div><div className="brand-name">NEXUS</div><div className="brand-sub">SOCIAL CLOUD GAMING</div></div></div>
      <h1>Play together.<br /><span>From anywhere.</span></h1>
      <ul className="auth-points">
        <li><MonitorPlay size={16} /> Stream a friend's gaming PC in your browser, even on a Chromebook</li>
        <li><Users size={16} /> Friends, chat, groups and parties</li>
        <li><Headphones size={16} /> Group voice that keeps going while you wait your turn</li>
        <li><ShieldCheck size={16} /> One player at a time. Owners stay in control</li>
      </ul>
    </section>
    <main className="auth-card">{children}</main>
  </div>;
}

function Password({ value, onChange, autoComplete, label = 'Password', hint, autoFocus }) {
  const [show, setShow] = useState(false);
  const id = useId();
  return <Field label={label} hint={hint} id={id}>
    <span className="input-wrap"><input id={id} name="password" autoFocus={autoFocus} aria-describedby={hint ? `${id}-note` : undefined} type={show ? 'text' : 'password'} value={value} onChange={e => onChange(e.target.value)} autoComplete={autoComplete} required minLength={autoComplete === 'new-password' ? 10 : 1} maxLength={256} />
      <button type="button" className="input-icon" onClick={() => setShow(s => !s)} aria-label={show ? 'Hide password' : 'Show password'}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button></span>
  </Field>;
}

// "Remember me" keeps the username (never the password; the browser's password manager saves that) so the
// form is filled in after signing out. Auto sign-in itself comes from the server's 30-day cookie.
const REMEMBER_KEY = 'nexus.rememberLogin';
function rememberedLogin() { try { return localStorage.getItem(REMEMBER_KEY); } catch { return null; } }
function saveRemembered(login) {
  // An empty value remembers that the box was unticked, so it stays unticked next time.
  try { localStorage.setItem(REMEMBER_KEY, login); } catch { /* private mode */ }
}

export function Login({ reason }) {
  const saved = rememberedLogin();
  const [login, setLogin] = useState(saved || '');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(saved !== '');
  const [err, setErr] = useState(reason === 'revoked' ? 'You were signed out from another device.' : reason === 'expired' ? 'Your session expired. Sign in again.' : '');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await signIn(login.trim(), password, remember); saveRemembered(remember ? login.trim() : ''); go('/'); } catch (x) { setErr(x.status === 401 ? 'Wrong username/email or password.' : errorText(x)); } finally { setBusy(false); }
  };
  return <Shell><form onSubmit={submit} className="auth-form">
    <h2>Welcome back</h2><p className="muted">Sign in to your NEXUS account.</p>
    {err && <div className="form-error" role="alert">{err}</div>}
    <Field label="Username or email"><input name="username" value={login} onChange={e => setLogin(e.target.value)} autoComplete="username" required maxLength={254} autoFocus={!login} /></Field>
    <Password value={password} onChange={setPassword} autoComplete="current-password" autoFocus={!!login} />
    <Toggle checked={remember} onChange={setRemember} label="Remember me" hint="Stay signed in on this device. Turn off on a shared computer." />
    <Button busy={busy} type="submit" className="full-btn">Sign in</Button>
    <div className="auth-links"><a href="#/forgot-password">Forgot password?</a><a href="#/register">Create an account</a></div>
  </form></Shell>;
}

export function Register() {
  const [f, setF] = useState({ email: '', username: '', displayName: '', password: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (v) => setF(x => ({ ...x, [k]: typeof v === 'string' ? v : v.target.value }));
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await register({ email: f.email.trim(), username: f.username.trim(), displayName: f.displayName.trim() || undefined, password: f.password }); go('/'); }
    catch (x) { setErr(x.code === 'email_taken' ? 'That email already has an account.' : x.code === 'username_taken' ? 'That username is taken.' : errorText(x)); }
    finally { setBusy(false); }
  };
  return <Shell><form onSubmit={submit} className="auth-form">
    <h2>Create your account</h2><p className="muted">Free. Your password is stored only as a secure hash.</p>
    {err && <div className="form-error" role="alert">{err}</div>}
    <Field label="Email"><input type="email" value={f.email} onChange={set('email')} autoComplete="email" required maxLength={254} autoFocus /></Field>
    <Field label="Username" hint="3–20 letters, numbers or _"><input value={f.username} onChange={set('username')} autoComplete="username" required pattern="[A-Za-z0-9_]{3,20}" /></Field>
    <Field label="Display name (optional)"><input value={f.displayName} onChange={set('displayName')} maxLength={32} /></Field>
    <Password value={f.password} onChange={set('password')} autoComplete="new-password" hint="At least 10 characters" />
    <Button busy={busy} type="submit" className="full-btn">Create account</Button>
    <div className="auth-links"><span className="muted">Already have an account?</span><a href="#/login">Sign in</a></div>
  </form></Shell>;
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await post('/api/auth/forgot-password', { email: email.trim() }); setSent(true); } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  };
  return <Shell><form onSubmit={submit} className="auth-form">
    <h2>Reset your password</h2>
    {sent ? <p className="form-ok">If that email has an account, a reset link is on its way. It works for 30 minutes.</p> : <>
      <p className="muted">We'll email you a link to choose a new password.</p>
      {err && <div className="form-error" role="alert">{err}</div>}
      <Field label="Email"><input type="email" value={email} onChange={e => setEmail(e.target.value)} required autoFocus /></Field>
      <Button busy={busy} type="submit" className="full-btn">Send reset link</Button></>}
    <div className="auth-links"><a href="#/login">Back to sign in</a></div>
  </form></Shell>;
}

export function ResetPassword({ token }) {
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(token ? '' : 'This reset link is incomplete.');
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await post('/api/auth/reset-password', { token, password }); setDone(true); } catch (x) { setErr(x.code === 'invalid_token' ? 'This link is invalid or expired. Request a new one.' : errorText(x)); } finally { setBusy(false); }
  };
  return <Shell><form onSubmit={submit} className="auth-form">
    <h2>Choose a new password</h2>
    {done ? <><p className="form-ok">Password changed. All your other sessions were signed out.</p><a className="primary-btn full-btn" href="#/login">Sign in</a></> : <>
      {err && <div className="form-error" role="alert">{err}</div>}
      <Password value={password} onChange={setPassword} autoComplete="new-password" label="New password" hint="At least 10 characters" />
      <Button busy={busy} type="submit" className="full-btn" disabled={!token}>Change password</Button></>}
  </form></Shell>;
}
