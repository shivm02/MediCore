'use client';
import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { getModulesForRole, RoleModule, UserRole } from '@/lib/roles';
import { apiFetch } from '@/lib/api';

interface AuditEntry {
  id: number;
  action: string;
  resource_type: string;
  outcome: string;
  actor_id: number | null;
  actor_role: string | null;
  created_at: string;
}

const MODULE_ENDPOINTS: Record<string, { label: string; path: string; note: string }> = {
  appointments: { label: 'Appointments', path: '/appointments', note: 'Scheduling & conflict checks' },
  patients: { label: 'Patients', path: '/patients', note: 'Demographics & consent records' },
  encounters: { label: 'Encounters', path: '/encounters', note: 'Clinical notes & prescriptions' },
  labs: { label: 'Lab Orders', path: '/lab-orders', note: 'Diagnostic orders & turnaround' },
  billing: { label: 'Invoices', path: '/invoices', note: 'Billing & payment status' },
  analytics: { label: 'Analytics', path: '/analytics', note: 'Operational metrics & reporting' },
  audit: { label: 'Audit Logs', path: '/audit-logs', note: 'Immutable access & security trail' },
};

export default function DashboardPage() {
  const router = useRouter();
  const [role, setRole] = useState<UserRole | null>(null);
  const [email, setEmail] = useState<string>('');
  const [token, setToken] = useState<string>('');
  const [selectedModule, setSelectedModule] = useState<RoleModule | null>(null);

  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [loadingLogs, setLoadingLogs] = useState<boolean>(false);
  const [logsError, setLogsError] = useState<string | null>(null);

  const [probeResult, setProbeResult] = useState<{
    endpoint: string;
    status: string;
    payload: unknown;
  } | null>(null);
  const [probing, setProbing] = useState<boolean>(false);

  useEffect(() => {
    const savedRole = sessionStorage.getItem('medicore_role') as UserRole | null;
    const savedEmail = sessionStorage.getItem('medicore_email') || '';
    const savedToken = sessionStorage.getItem('medicore_token') || '';
    if (!savedRole || !savedToken) {
      router.replace('/');
      return;
    }
    setRole(savedRole);
    setEmail(savedEmail);
    setToken(savedToken);
  }, [router]);

  const loadAuditPreview = useCallback(async (authToken: string) => {
    setLoadingLogs(true);
    setLogsError(null);
    try {
      const res = await apiFetch<{ data: AuditEntry[] }>('/audit-logs', {}, authToken);
      setAuditLogs(Array.isArray(res.data) ? res.data.slice(0, 6) : []);
    } catch (err: any) {
      setLogsError(err.message || 'Unable to load audit logs');
    } finally {
      setLoadingLogs(false);
    }
  }, []);

  useEffect(() => {
    if (token && (role === 'hospital_admin' || (role as string) === 'admin')) {
      loadAuditPreview(token);
    }
  }, [token, role, loadAuditPreview]);

  async function handleSelectModule(mod: RoleModule) {
    setSelectedModule(mod);
    const target = MODULE_ENDPOINTS[mod.id];
    if (!target || !token) return;
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await apiFetch<unknown>(target.path, {}, token);
      setProbeResult({
        endpoint: `GET /api/v1${target.path}`,
        status: '200 OK',
        payload: res,
      });
    } catch (err: any) {
      setProbeResult({
        endpoint: `GET /api/v1${target.path}`,
        status: 'Restricted / Unavailable',
        payload: { error: err.message || 'Access denied or route not exposed for this role' },
      });
    } finally {
      setProbing(false);
    }
  }

  if (!role) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-8 text-sm text-slate-600">
        Loading workspace...
      </div>
    );
  }

  const modules = getModulesForRole(role);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-sky-700 text-white font-semibold text-sm">
              MC
            </span>
            <div>
              <h1 className="text-lg font-semibold text-slate-900 leading-tight">MediCore Workspace</h1>
              <p className="text-xs text-slate-500">
                Signed in as <span className="font-medium text-slate-700">{email}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span className="inline-flex items-center rounded-full bg-sky-50 border border-sky-200 px-3 py-1 text-xs font-medium text-sky-800">
              Role: {role}
            </span>
            <button
              type="button"
              onClick={() => {
                sessionStorage.clear();
                router.push('/');
              }}
              className="text-sm font-medium text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg px-3.5 py-1.5 transition-colors"
            >
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8 space-y-8">
        <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">Authorized Modules</p>
            <p className="text-2xl font-semibold text-slate-900 mt-1">{modules.length}</p>
            <p className="text-xs text-slate-500 mt-1">Filtered by RBAC policy</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">Recent Audit Events</p>
            <p className="text-2xl font-semibold text-slate-900 mt-1">
              {loadingLogs ? '...' : logsError ? '—' : auditLogs.length}
            </p>
            <p className="text-xs text-slate-500 mt-1">Latest recorded session &amp; access entries</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">Backend API</p>
            <p className="text-sm font-semibold text-emerald-700 mt-2">localhost:4000/api/v1</p>
            <p className="text-xs text-slate-500 mt-1">Click a card below to inspect live response</p>
          </div>
        </section>

        <section>
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Authorized Modules</h2>
              <p className="text-xs text-slate-500">Select any module card to query its backend endpoint and inspect status.</p>
            </div>
          </div>

          {modules.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
              No modules are assigned to role <span className="font-medium">{role}</span>.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {modules.map((m) => {
                const isSelected = selectedModule?.id === m.id;
                const endpointInfo = MODULE_ENDPOINTS[m.id];
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleSelectModule(m)}
                    className={`text-left bg-white border rounded-xl p-5 shadow-sm transition-all focus:outline-none focus:ring-2 focus:ring-sky-600/30 ${
                      isSelected
                        ? 'border-sky-600 ring-2 ring-sky-600/15'
                        : 'border-slate-200 hover:border-sky-300 hover:shadow'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-semibold text-slate-900">{m.label}</h3>
                      <span className="text-[11px] font-mono bg-slate-100 text-slate-600 px-2 py-0.5 rounded">
                        {endpointInfo?.path || m.id}
                      </span>
                    </div>
                    <p className="text-sm text-slate-600 mt-1.5">{m.description}</p>
                    <p className="text-xs text-sky-700 font-medium mt-3">
                      {isSelected ? 'Selected — viewing response below' : 'Inspect endpoint →'}
                    </p>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {selectedModule && (
          <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">{selectedModule.label}</h3>
                <p className="text-xs text-slate-500">
                  {MODULE_ENDPOINTS[selectedModule.id]?.note || 'Module workspace'}
                </p>
              </div>
              {probeResult && (
                <span
                  className={`text-xs font-mono px-2.5 py-1 rounded-full ${
                    probeResult.status === '200 OK'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-50 text-amber-800 border border-amber-200'
                  }`}
                >
                  {probeResult.endpoint} • {probeResult.status}
                </span>
              )}
            </div>

            {probing ? (
              <p className="text-sm text-slate-500 py-4">Querying API endpoint...</p>
            ) : (
              <pre className="bg-slate-950 text-slate-100 text-xs rounded-lg p-4 overflow-x-auto max-h-72">
                {JSON.stringify(probeResult?.payload ?? { message: 'No response yet' }, null, 2)}
              </pre>
            )}
          </section>
        )}

        <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Recent Audit Activity</h2>
              <p className="text-xs text-slate-500">Live feed from <code className="font-mono">/api/v1/audit-logs</code></p>
            </div>
            {token && (
              <button
                type="button"
                onClick={() => loadAuditPreview(token)}
                className="text-xs font-medium text-sky-700 hover:text-sky-900 border border-sky-200 bg-sky-50 rounded-lg px-3 py-1.5"
              >
                Refresh Feed
              </button>
            )}
          </div>

          {loadingLogs ? (
            <p className="text-sm text-slate-500 py-4">Loading audit entries...</p>
          ) : logsError ? (
            <p className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
              Audit feed notice: {logsError}
            </p>
          ) : auditLogs.length === 0 ? (
            <p className="text-sm text-slate-500 py-4">No audit log entries found.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase tracking-wider text-slate-400">
                    <th className="py-2 pr-4">ID</th>
                    <th className="py-2 pr-4">Action</th>
                    <th className="py-2 pr-4">Resource</th>
                    <th className="py-2 pr-4">Outcome</th>
                    <th className="py-2">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditLogs.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50/80">
                      <td className="py-2.5 pr-4 font-mono text-xs text-slate-500">#{entry.id}</td>
                      <td className="py-2.5 pr-4 font-medium text-slate-800">{entry.action}</td>
                      <td className="py-2.5 pr-4 text-slate-600">{entry.resource_type}</td>
                      <td className="py-2.5 pr-4">
                        <span
                          className={`inline-block text-xs font-medium px-2 py-0.5 rounded-full ${
                            entry.outcome === 'allowed'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {entry.outcome}
                        </span>
                      </td>
                      <td className="py-2.5 text-xs text-slate-500">
                        {new Date(entry.created_at).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}