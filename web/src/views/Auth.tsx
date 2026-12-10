import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../lib/api';
import type { SafeUser } from '../lib/types';
import { LogoMark } from '../components/brand';
import { Icon } from '../components/icons';
import { Button, Field, TextInput } from '../components/ui';

function AuthArt() {
  return (
    <section className="auth-art" aria-hidden="true">
      <div className="auth-brand">
        <LogoMark size={40} />
        <div className="brand-copy">
          <span className="brand-name">GSM</span>
          <span className="brand-sub">Game Server Manager</span>
        </div>
      </div>
      <div className="auth-headline">
        <h1>
          Game servers,
          <br />
          on this computer.
        </h1>
        <p>Start, stop and manage your Minecraft server.</p>
      </div>
    </section>
  );
}

function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth-shell">
      <AuthArt />
      <main className="auth-panel">
        <div className="auth-form">
          <div className="auth-mobile-brand">
            <LogoMark size={44} />
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}

function PasswordInput({
  value,
  onChange,
  autoComplete,
  autoFocus,
  name,
  id,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  autoFocus?: boolean;
  name?: string;
  id?: string;
  placeholder?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="auth-password-wrap">
      <TextInput
        type={visible ? 'text' : 'password'}
        value={value}
        name={name}
        id={id}
        onChange={(event) => onChange(event.target.value)}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        placeholder={placeholder}
        required
      />
      <button
        type="button"
        className="auth-password-toggle"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        title={visible ? 'Hide password' : 'Show password'}
      >
        <Icon name="eye" size={16} />
      </button>
    </div>
  );
}

function AuthError({ message }: { message: string }) {
  return (
    <div className="auth-error" role="alert">
      <Icon name="alert" size={15} />
      <span>{message}</span>
    </div>
  );
}

function RegisterScreen({
  onComplete,
  onBack,
}: {
  onComplete: (user: SafeUser) => void;
  onBack: () => void;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username.trim())) {
      setError('Username must be 3-32 characters: letters, digits, dots, dashes or underscores.');
      return;
    }
    if (password.length < 8) {
      setError('Use a password with at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ user: SafeUser }>('/api/auth/register', {
        method: 'POST',
        body: { username: username.trim(), password, confirmPassword: confirm },
      });
      onComplete(result.user);
    } catch (registerError) {
      setError((registerError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-form-head">
        <h2>Create a new account</h2>
        <p>An account can manage every server and setting. Create one only for someone you trust.</p>
      </div>
      {error ? <AuthError message={error} /> : null}
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field label="Username" htmlFor="register-username" hint="3-32 characters: letters, digits, . _ -">
          <TextInput
            id="register-username"
            name="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoFocus
          />
        </Field>
        <Field label="Password" htmlFor="register-password" hint="At least 8 characters.">
          <PasswordInput
            id="register-password"
            name="new-password"
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
          />
        </Field>
        <Field label="Confirm password" htmlFor="register-confirm">
          <PasswordInput
            id="register-confirm"
            name="confirm-password"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
          />
        </Field>
        <Button type="submit" variant="primary" className="auth-submit" loading={busy}>
          Create account
        </Button>
      </form>
      <div className="auth-switch">
        <span>Already have an account?</span>
        <button type="button" className="auth-switch-button" onClick={onBack}>
          Sign in
        </button>
      </div>
    </AuthLayout>
  );
}

export function LoginScreen({
  onLogin,
  allowSignup = true,
}: {
  onLogin: (user: SafeUser) => void;
  allowSignup?: boolean;
}) {
  const [mode, setMode] = useState<'signin' | 'create'>('signin');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!username.trim() || !password) {
      setError('Enter your username and password.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ user: SafeUser }>('/api/auth/login', {
        method: 'POST',
        body: { username: username.trim(), password },
      });
      onLogin(result.user);
    } catch (loginError) {
      setError((loginError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'create') {
    return <RegisterScreen onComplete={onLogin} onBack={() => setMode('signin')} />;
  }

  return (
    <AuthLayout>
      <div className="auth-form-head">
        <h2>Welcome back</h2>
      </div>
      {error ? <AuthError message={error} /> : null}
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field label="Username" htmlFor="login-username">
          <TextInput
            id="login-username"
            name="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoFocus
          />
        </Field>
        <Field label="Password" htmlFor="login-password">
          <PasswordInput
            id="login-password"
            name="password"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
          />
        </Field>
        <Button type="submit" variant="primary" className="auth-submit" loading={busy}>
          Sign in
        </Button>
      </form>
      {allowSignup ? (
        <div className="auth-switch">
          <span>New here?</span>
          <button type="button" className="auth-switch-button" onClick={() => setMode('create')}>
            Create a new account
          </button>
        </div>
      ) : null}
    </AuthLayout>
  );
}

export function SetupScreen({ onComplete }: { onComplete: (user: SafeUser) => void }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username.trim())) {
      setError('Username must be 3-32 characters: letters, digits, dots, dashes or underscores.');
      return;
    }
    if (password.length < 8) {
      setError('Use a password with at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ user: SafeUser }>('/api/setup', {
        method: 'POST',
        body: { username: username.trim(), password, confirmPassword: confirm },
      });
      onComplete(result.user);
    } catch (setupError) {
      setError((setupError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-form-head">
        <h2>Set up your dashboard</h2>
        <p>Create the admin account for this machine.</p>
      </div>
      {error ? <AuthError message={error} /> : null}
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field label="Admin username" htmlFor="setup-username" hint="3-32 characters: letters, digits, . _ -">
          <TextInput
            id="setup-username"
            name="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoFocus
          />
        </Field>
        <Field label="Password" htmlFor="setup-password" hint="At least 8 characters.">
          <PasswordInput
            id="setup-password"
            name="new-password"
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
          />
        </Field>
        <Field label="Confirm password" htmlFor="setup-confirm">
          <PasswordInput
            id="setup-confirm"
            name="confirm-password"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
          />
        </Field>
        <Button type="submit" variant="primary" className="auth-submit" loading={busy}>
          Create account & continue
        </Button>
      </form>
      <p className="auth-note">
        The dashboard listens on localhost by default. Do not expose it to the internet without
        HTTPS and a reverse proxy.
      </p>
    </AuthLayout>
  );
}

export function BootScreen({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  return (
    <div className="boot-screen">
      <div className="boot-brand">
        <LogoMark size={46} />
        <div className="brand-copy">
          <span className="brand-name" style={{ fontSize: 17 }}>
            GSM
          </span>
          <span className="brand-sub">Game Server Manager</span>
        </div>
      </div>
      {error ? (
        <div className="stack" style={{ alignItems: 'center', maxWidth: 420, textAlign: 'center' }}>
          <AuthError message={error} />
          <Button variant="secondary" icon="refresh" onClick={onRetry}>
            Retry connection
          </Button>
        </div>
      ) : (
        <div className="row" style={{ color: 'var(--faint)', fontSize: 12 }}>
          <span className="spinner" />
          <span>Starting dashboard…</span>
        </div>
      )}
    </div>
  );
}
