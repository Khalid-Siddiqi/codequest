// POST /functions/v1/admin-students   (admins only)
// Student accounts live in Supabase Auth (passwords are hashed by Supabase,
// never stored by this app). Students log in with their Student ID: the login
// page looks up the account email with public.login_email(student_no).
//
// Actions:
//   { action: 'create', student_no, full_name, password, email? }
//   { action: 'bulk_create', students: [{ student_no, full_name, password, email? }, ...] }
//   { action: 'update', id, full_name?, student_no?, password? }
//   { action: 'set_active', id, is_active }
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { HttpError, getCaller, json, serve, serviceClient, str } from '../_shared/http.ts';

const EMAIL_DOMAIN = Deno.env.get('STUDENT_EMAIL_DOMAIN') ?? 'students.exam.local';
const STUDENT_NO = /^[A-Za-z0-9._-]{1,40}$/;
/** Exact, case-insensitive match for ILIKE (escape the `_` wildcard). */
const likeExact = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);

interface NewStudent {
  student_no: string;
  full_name: string;
  password: string;
  email?: string;
}

function validateNew(s: Record<string, unknown>): NewStudent {
  const student_no = str(s.student_no, 'Student ID', { max: 40 }).trim();
  if (!STUDENT_NO.test(student_no)) {
    throw new HttpError(400, `Student ID "${student_no}" may only contain letters, digits, ".", "_" and "-".`);
  }
  const full_name = str(s.full_name, 'Name', { max: 120 }).trim();
  const password = str(s.password, 'Password', { max: 72 });
  if (password.length < 6) throw new HttpError(400, `Password for ${student_no} must be at least 6 characters.`);
  const email = str(s.email, 'Email', { max: 200, required: false }).trim();
  return { student_no, full_name, password, email: email || undefined };
}

async function createStudent(db: SupabaseClient, s: NewStudent) {
  const { data: existing } = await db.from('profiles').select('id').ilike('student_no', likeExact(s.student_no)).maybeSingle();
  if (existing) throw new HttpError(409, `Student ID ${s.student_no} already exists.`);

  const email = (s.email ?? `${s.student_no}@${EMAIL_DOMAIN}`).toLowerCase();
  const { data, error } = await db.auth.admin.createUser({
    email,
    password: s.password,
    email_confirm: true, // no confirmation email is sent
    user_metadata: { full_name: s.full_name, student_no: s.student_no },
  });
  if (error || !data.user) throw new HttpError(400, `${s.student_no}: ${error?.message ?? 'could not create account'}`);

  // The on_auth_user_created trigger made the profile; make sure fields are set.
  const { data: profile, error: pErr } = await db
    .from('profiles')
    .update({ student_no: s.student_no, full_name: s.full_name, email, role: 'student', is_active: true })
    .eq('id', data.user.id)
    .select()
    .single();
  if (pErr) {
    await db.auth.admin.deleteUser(data.user.id);
    throw new HttpError(400, `${s.student_no}: ${pErr.message}`);
  }
  return profile;
}

serve(async (req, body) => {
  const db = serviceClient();
  const caller = await getCaller(req, db);
  if (caller.role !== 'admin') throw new HttpError(403, 'Admins only.');

  switch (body.action) {
    case 'create': {
      const profile = await createStudent(db, validateNew(body));
      return json({ profile });
    }

    case 'bulk_create': {
      const list = Array.isArray(body.students) ? (body.students as Record<string, unknown>[]) : [];
      if (list.length === 0) throw new HttpError(400, 'No students supplied.');
      if (list.length > 200) throw new HttpError(400, 'At most 200 students per import — split the list.');
      const results: { student_no: string; ok: boolean; error?: string }[] = [];
      for (const raw of list) {
        const no = String(raw?.student_no ?? '').trim();
        try {
          await createStudent(db, validateNew(raw));
          results.push({ student_no: no, ok: true });
        } catch (e) {
          results.push({ student_no: no, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return json({ created: results.filter((r) => r.ok).length, results });
    }

    case 'update': {
      const id = str(body.id, 'id', { max: 64 });
      const { data: target } = await db.from('profiles').select('id, role').eq('id', id).maybeSingle();
      if (!target || target.role !== 'student') throw new HttpError(404, 'Student not found.');

      const patch: Record<string, unknown> = {};
      if (body.full_name !== undefined) patch.full_name = str(body.full_name, 'Name', { max: 120 }).trim();
      if (body.student_no !== undefined) {
        const no = str(body.student_no, 'Student ID', { max: 40 }).trim();
        if (!STUDENT_NO.test(no)) throw new HttpError(400, 'Invalid Student ID.');
        const { data: clash } = await db.from('profiles').select('id').ilike('student_no', likeExact(no)).neq('id', id).maybeSingle();
        if (clash) throw new HttpError(409, `Student ID ${no} already exists.`);
        patch.student_no = no;
      }
      if (body.password) {
        const pw = str(body.password, 'Password', { max: 72 });
        if (pw.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
        const { error } = await db.auth.admin.updateUserById(id, { password: pw });
        if (error) throw new HttpError(400, error.message);
      }
      if (Object.keys(patch).length) {
        const { error } = await db.from('profiles').update(patch).eq('id', id);
        if (error) throw new HttpError(400, error.message);
      }
      return json({ ok: true });
    }

    case 'set_active': {
      const id = str(body.id, 'id', { max: 64 });
      const active = body.is_active === true;
      const { data: target } = await db.from('profiles').select('id, role').eq('id', id).maybeSingle();
      if (!target || target.role !== 'student') throw new HttpError(404, 'Student not found.');
      // Banning blocks new sign-ins and token refreshes; the profile flag blocks all RPCs immediately.
      const { error } = await db.auth.admin.updateUserById(id, { ban_duration: active ? 'none' : '876000h' });
      if (error) throw new HttpError(400, error.message);
      await db.from('profiles').update({ is_active: active }).eq('id', id);
      return json({ ok: true });
    }

    case 'delete': {
      // Permanently removes a student account and, through ON DELETE CASCADE,
      // their profile, attempts, answers, answer history and activity events.
      const id = str(body.id, 'id', { max: 64 });
      const { data: target } = await db.from('profiles').select('id, role').eq('id', id).maybeSingle();
      if (!target || target.role !== 'student') throw new HttpError(404, 'Student not found.');
      const { error } = await db.auth.admin.deleteUser(id);
      if (error) throw new HttpError(400, error.message);
      return json({ ok: true });
    }

    default:
      throw new HttpError(400, 'Unknown action.');
  }
});
