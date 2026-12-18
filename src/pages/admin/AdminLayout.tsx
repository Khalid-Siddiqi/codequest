import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { cx } from '../../lib/utils';
import { Logo } from '../../components/Logo';

const NAV = [
  { to: '/admin', label: 'Overview', end: true },
  { to: '/admin/exams', label: 'Examinations' },
  { to: '/admin/questions', label: 'Question Bank' },
  { to: '/admin/students', label: 'Students' },
  { to: '/admin/monitoring', label: 'Live Monitoring' },
  { to: '/admin/results', label: 'Results' },
  { to: '/admin/settings', label: 'Settings' },
];

export default function AdminLayout() {
  const { profile, signOut } = useAuth();
  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col bg-navy-900 text-navy-100">
        <div className="flex items-center gap-2 border-b border-navy-800 px-4 py-4">
          <Logo caption="Administrator" />
        </div>
        <nav className="flex-1 space-y-0.5 p-2">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) =>
                cx(
                  'block rounded-md px-3 py-2 text-sm transition-colors',
                  isActive ? 'border-l-2 border-brand-300 bg-navy-700 font-medium text-white' : 'border-l-2 border-transparent text-navy-200 hover:bg-navy-800 hover:text-white',
                )
              }
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-navy-800 p-3 text-xs">
          <div className="truncate text-navy-200" title={profile?.email ?? ''}>
            {profile?.full_name || profile?.email}
          </div>
          <button onClick={signOut} className="mt-2 text-navy-300 underline-offset-2 hover:text-white hover:underline">
            Sign out
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6 lg:p-8">
        <Outlet />
      </main>
    </div>
  );
}
