'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { z } from 'zod';
import { apiFetch } from '@/lib/api';

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const DEMO_USERS = [
  { label: 'Admin', email: 'admin@medicore.test' },
  { label: 'Doctor', email: 'doctor@medicore.test' },
  { label: 'Reception', email: 'reception@medicore.test' },
  { label: 'Lab Tech', email: 'lab@medicore.test' },
  { label: 'Billing', email: 'billing@medicore.test' },
  { label: 'Patient 1', email: 'patient1@medicore.test' },
];

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('admin@medicore.test');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message || 'Invalid credentials');
      return;
    }
    setLoading(true);
    try {
      const data = await apiFetch<{
        accessToken: string;
        user: { id?: number; email: string; role: string };
      }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      sessionStorage.setItem('medicore_token', data.accessToken);
      sessionStorage.setItem('medicore_role', data.user.role);
      sessionStorage.setItem('medicore_email', data.user.email);
      router.push('/dashboard');
    } catch (err: any) {
      setError(err.message || 'Authentication failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-gradient-to-br from-sky-50 via-slate-50 to-teal-50 flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-4">
        <section className="bg-white rounded-2xl shadow-sm border border-slate-200/90 p-8">
          <div className="flex items-center gap-3 mb-2">
            <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-sky-600 text-white font-bold text-sm">
              MC
            </span>
            <div>
              <h1 className="text-xl font-semibold text-slate-900 tracking-tight">MediCore Portal</h1>
              <p className="text-xs text-slate-500">Synthetic Hospital Operations &amp; Care Management</p>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="mt-6 space-y-4" aria-label="Sign in form">
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-slate-700">
                Email Address
              </label>
              <input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-600 focus:outline-none focus:ring-2 focus:ring-sky-600/20"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-sm font-medium text-slate-700">
                Password
              </label>
              <div className="mt-1 relative">
                <input
                  id="password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                  placeholder="Enter seeded dev password"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 pr-16 text-sm text-slate-900 focus:border-sky-600 focus:outline-none focus:ring-2 focus:ring-sky-600/20"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs font-medium text-slate-500 hover:text-slate-800"
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            {error && (
              <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 px-3 py-2 rounded-lg">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-sky-700 hover:bg-sky-800 text-white font-medium py-2.5 rounded-lg text-sm transition-colors disabled:opacity-50"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>

          <div className="mt-6 pt-5 border-t border-slate-100">
            <p className="text-xs font-medium text-slate-500 mb-2">Quick-fill synthetic test account:</p>
            <div className="flex flex-wrap gap-1.5">
              {DEMO_USERS.map((u) => (
                <button
                  key={u.email}
                  type="button"
                  onClick={() => setEmail(u.email)}
                  className={`text-xs px-2.5 py-1 rounded-md border transition-colors ${
                    email === u.email
                      ? 'bg-sky-50 border-sky-300 text-sky-800 font-medium'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {u.label}
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}