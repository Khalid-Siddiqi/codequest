import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { Alert, Button, Field, Input } from '../components/ui';
import { Signature } from '../components/Logo';

export default function Login() {
  const { signIn, profile, loading } = useAuth();
  const navigate = useNavigate();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!loading && profile) return <Navigate to={profile.role === 'admin' ? '/admin' : '/student'} replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const p = await signIn(login, password);
      navigate(p.role === 'admin' ? '/admin' : '/student', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-navy-900 px-4 py-10">
      <div className="mb-8">
        <Signature />
      </div>
      <form onSubmit={onSubmit} className="w-full max-w-sm space-y-4 rounded-lg border-t-4 border-brand-300 bg-white p-6 shadow-2xl shadow-black/40">
        <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-slate-500">Programming assessments · Sign in</div>
        <Field label="Student ID" hint="Administrators sign in with their email address.">
          <Input
            autoFocus
            autoComplete="username"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            placeholder="e.g. CS-045"
            required
          />
        </Field>
        <Field label="Password">
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        {error && <Alert>{error}</Alert>}
        <Button type="submit" className="w-full" loading={busy}>
          Sign in
        </Button>
      </form>
    </div>
  );
}
