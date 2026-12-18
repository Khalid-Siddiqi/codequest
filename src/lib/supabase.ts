import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

/** False when the build has no Supabase settings; the app then shows setup help. */
export const isConfigured = Boolean(url && anonKey);

export const supabase = createClient(url ?? 'http://localhost', anonKey ?? 'missing-key', {
  auth: { persistSession: true, autoRefreshToken: true },
  realtime: { params: { eventsPerSecond: 20 } },
});

/** Calls an Edge Function and returns its JSON, throwing a readable Error on failure. */
export async function callFunction<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    let message = error.message;
    // FunctionsHttpError carries the Response; our functions return { error }.
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === 'function') {
      try {
        const payload = await ctx.json();
        if (payload?.error) message = payload.error;
      } catch {
        /* not JSON */
      }
    }
    if (/Failed to send a request|fetch/i.test(message)) {
      message = `Could not reach the "${name}" server function. Check your connection, or ask the administrator to deploy it.`;
    }
    throw new Error(message);
  }
  return data as T;
}

/** Turns a Supabase/PostgREST error into a message suitable for the UI. */
export function errorMessage(e: unknown): string {
  if (!e) return 'Unknown error';
  if (typeof e === 'string') return e;
  const m = (e as { message?: string }).message ?? String(e);
  if (/Failed to fetch|NetworkError|network/i.test(m)) return 'Network error — check your connection.';
  if (/violates foreign key constraint.*questions/i.test(m))
    return 'This question is used by an examination or has submissions, so it cannot be deleted.';
  if (/violates foreign key constraint.*exams/i.test(m))
    return 'This examination already has student attempts, so it cannot be deleted. Mark it Completed instead.';
  return m;
}
