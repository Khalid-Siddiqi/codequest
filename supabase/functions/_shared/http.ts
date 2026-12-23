// Shared HTTP + auth helpers for Edge Functions.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const corsHeaders = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Service-role client. Bypasses RLS: only use after authorising the caller. */
export function serviceClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new HttpError(500, 'Server is missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export interface Caller {
  id: string;
  role: 'admin' | 'student';
  student_no: string | null;
  full_name: string;
  is_active: boolean;
}

/**
 * Login session id from the caller's access token (the "session_id" claim).
 * Only call after getCaller(), which has already verified the token.
 */
export function callerSessionId(req: Request): string | null {
  try {
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
    return typeof claims.session_id === 'string' ? claims.session_id : null;
  } catch {
    return null;
  }
}

/** User id of a token that PostgREST accepts (valid signature, not expired), else null. */
async function verifyWithPostgrest(req: Request, token: string): Promise<string | null> {
  const url = Deno.env.get('SUPABASE_URL');
  const anon = req.headers.get('apikey') ?? Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !anon) return null;
  let sub: string | null = null;
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
    if (claims.role === 'authenticated' && typeof claims.sub === 'string') sub = claims.sub;
  } catch {
    return null;
  }
  if (!sub) return null;
  try {
    const r = await fetch(`${url}/rest/v1/profiles?select=id&id=eq.${encodeURIComponent(sub)}&limit=1`, {
      headers: { apikey: anon, Authorization: `Bearer ${token}` },
    });
    await r.body?.cancel();
    return r.ok ? sub : null;
  } catch {
    return null;
  }
}

/** Verifies the caller's Supabase access token and loads their profile. */
export async function getCaller(req: Request, db: SupabaseClient): Promise<Caller> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Not signed in.');
  const { data, error } = await db.auth.getUser(token);
  let userId = data?.user?.id ?? null;
  if (error || !userId) {
    // The auth server refuses tokens whose login session was ended elsewhere
    // (e.g. "Sign out" on another computer), although the token itself is still
    // validly signed and unexpired, and saving (PostgREST) keeps accepting it.
    // Fall back to the same check PostgREST makes: any request with this token
    // succeeds only if its signature and expiry are valid; then its "sub" is genuine.
    console.error('getUser refused the token:', error?.status, error?.message);
    userId = await verifyWithPostgrest(req, token);
    if (!userId) throw new HttpError(401, 'Your session has expired. Please sign in again.');
  }

  const { data: profile, error: pErr } = await db
    .from('profiles')
    .select('id, role, student_no, full_name, is_active')
    .eq('id', userId)
    .single();
  if (pErr || !profile) throw new HttpError(403, 'No profile for this account.');
  if (!profile.is_active) throw new HttpError(403, 'This account is deactivated.');
  return profile as Caller;
}

/** Wraps a handler with CORS, JSON parsing and uniform error responses. */
export function serve(handler: (req: Request, body: Record<string, unknown>) => Promise<Response>) {
  Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    try {
      let body: Record<string, unknown> = {};
      try {
        body = await req.json();
      } catch {
        throw new HttpError(400, 'Request body must be JSON.');
      }
      return await handler(req, body);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Unexpected server error.' }, 500);
    }
  });
}

export function str(v: unknown, field: string, { max = 100_000, required = true } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${field} is required.`);
    return '';
  }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text.`);
  if (v.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters).`);
  return v;
}
