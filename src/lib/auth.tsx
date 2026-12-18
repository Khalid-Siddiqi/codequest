import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';
import type { Profile } from './types';

interface AuthState {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  /** login = Student ID (students) or email (admins). */
  signIn: (login: string, password: string) => Promise<Profile>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

async function loadProfile(userId: string): Promise<Profile | null> {
  const { data } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
  return (data as Profile) ?? null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    supabase.auth.getSession().then(async ({ data }) => {
      if (!mounted) return;
      setSession(data.session);
      setProfile(data.session ? await loadProfile(data.session.user.id) : null);
      setLoading(false);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === 'SIGNED_OUT') setProfile(null);
    });
    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const signIn = useCallback(async (login: string, password: string) => {
    const id = login.trim();
    let email = id;
    if (!id.includes('@')) {
      const { data, error } = await supabase.rpc('login_email', { p_login: id });
      if (error) throw new Error('Could not reach the server. Check your connection.');
      if (!data) throw new Error('Invalid Student ID or password.');
      email = data as string;
    }
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      if (error && /banned/i.test(error.message)) throw new Error('This account is deactivated. Contact the invigilator.');
      throw new Error(id.includes('@') ? 'Invalid email or password.' : 'Invalid Student ID or password.');
    }
    const p = await loadProfile(data.session.user.id);
    if (!p) {
      await supabase.auth.signOut();
      throw new Error('This account has no profile. Contact the administrator.');
    }
    if (!p.is_active) {
      await supabase.auth.signOut();
      throw new Error('This account is deactivated. Contact the invigilator.');
    }
    setSession(data.session);
    setProfile(p);
    if (p.role === 'student') {
      supabase.rpc('log_event', { p_exam_id: null, p_event_type: 'logged_in', p_details: {} }).then(() => {});
    }
    return p;
  }, []);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
    setSession(null);
    setProfile(null);
  }, []);

  return (
    <AuthContext.Provider value={{ session, profile, loading, signIn, signOut }}>{children}</AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
