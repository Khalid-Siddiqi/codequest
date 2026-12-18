export default function SetupRequired() {
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="max-w-xl rounded-lg border border-amber-200 bg-white p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-slate-900">Setup required</h1>
        <p className="mt-2 text-sm text-slate-600">
          This build has no Supabase connection settings. Set these environment variables (in <code>.env.local</code> for
          local development, or in Netlify → Site configuration → Environment variables) and rebuild:
        </p>
        <pre className="mt-3 rounded bg-slate-900 p-3 text-xs text-slate-100">
{`VITE_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-or-publishable-key`}
        </pre>
        <p className="mt-3 text-sm text-slate-600">See README.md → “Deployment”.</p>
      </div>
    </div>
  );
}
