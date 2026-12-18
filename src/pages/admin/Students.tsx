import { useCallback, useEffect, useMemo, useState } from 'react';
import { callFunction, errorMessage, supabase } from '../../lib/supabase';
import type { Profile } from '../../lib/types';
import { fmtDateTime, parseCsvLine } from '../../lib/utils';
import { Alert, Badge, Button, Card, Empty, Field, Input, Loading, Modal, PageHeader, Select, Td, Textarea, Th } from '../../components/ui';

/** A password handed out on this page (kept in memory only, never stored readable). */
interface Issued {
  student_no: string;
  full_name: string;
  password: string;
  kind: 'new' | 'reset';
}

function randomPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const a = new Uint32Array(8);
  crypto.getRandomValues(a);
  return Array.from(a, (n) => chars[n % chars.length]).join('');
}

export default function Students() {
  const [rows, setRows] = useState<Profile[] | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editing, setEditing] = useState<Profile | null>(null);
  const [issued, setIssued] = useState<Issued[]>([]);
  const addIssued = (list: Issued[]) => setIssued((prev) => [...list, ...prev]);

  // Passwords are only shown on this page: warn before a reload/close loses the list.
  useEffect(() => {
    if (!issued.length) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [issued.length]);

  const load = useCallback(async () => {
    const { data, error } = await supabase.from('profiles').select('*').eq('role', 'student').order('student_no');
    if (error) setError(errorMessage(error));
    setRows((data as Profile[]) ?? []);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const shown = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (rows ?? []).filter(
      (p) =>
        (statusFilter === 'all' || (statusFilter === 'active') === p.is_active) &&
        (!s || (p.student_no ?? '').toLowerCase().includes(s) || p.full_name.toLowerCase().includes(s)),
    );
  }, [rows, search, statusFilter]);

  async function toggleActive(p: Profile) {
    if (p.is_active && !window.confirm(`Deactivate ${p.student_no}? They will not be able to sign in.`)) return;
    setError('');
    try {
      await callFunction('admin-students', { action: 'set_active', id: p.id, is_active: !p.is_active });
      load();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div>
      <PageHeader
        title="Students"
        subtitle="Students sign in with their Student ID and the password you set here."
        actions={
          <>
            <Button variant="secondary" onClick={() => setImportOpen(true)}>
              Import list
            </Button>
            <Button onClick={() => setAddOpen(true)}>+ Add student</Button>
          </>
        }
      />
      {error && <Alert className="mb-4">{error}</Alert>}
      {notice && <Alert kind="success" className="mb-4">{notice}</Alert>}
      {issued.length > 0 && <IssuedPasswords list={issued} onClear={() => setIssued([])} />}
      <div className="mb-4 flex flex-wrap gap-2">
        <Input className="max-w-xs" placeholder="Search Student ID or name…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Select className="w-40" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}>
          <option value="all">All accounts</option>
          <option value="active">Active</option>
          <option value="inactive">Deactivated</option>
        </Select>
        <span className="self-center text-sm text-slate-500">{rows ? `${shown.length} of ${rows.length}` : ''}</span>
      </div>
      <Card>
        {!rows ? (
          <Loading />
        ) : shown.length === 0 ? (
          <Empty>{rows.length ? 'No students match.' : 'No students yet. Add them one by one or import a list.'}</Empty>
        ) : (
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <Th>Student ID</Th>
                <Th>Name</Th>
                <Th>Account</Th>
                <Th>Created</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map((p) => (
                <tr key={p.id}>
                  <Td className="font-mono font-medium text-slate-900">{p.student_no}</Td>
                  <Td>{p.full_name}</Td>
                  <Td>{p.is_active ? <Badge color="green">Active</Badge> : <Badge color="red">Deactivated</Badge>}</Td>
                  <Td className="text-xs">{fmtDateTime(p.created_at)}</Td>
                  <Td className="text-right whitespace-nowrap">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(p)}>
                      Edit / reset password
                    </Button>
                    <Button size="sm" variant="ghost" className={p.is_active ? 'text-red-600' : 'text-emerald-700'} onClick={() => toggleActive(p)}>
                      {p.is_active ? 'Deactivate' : 'Activate'}
                    </Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <AddStudent open={addOpen} onClose={() => setAddOpen(false)} onDone={(msg) => (setNotice(msg), load())} onIssued={addIssued} />
      <ImportStudents open={importOpen} onClose={() => setImportOpen(false)} onDone={(msg) => (setNotice(msg), load())} onIssued={addIssued} />
      {editing && (
        <EditStudent student={editing} onClose={() => setEditing(null)} onDone={(msg) => (setNotice(msg), load())} onIssued={addIssued} />
      )}
    </div>
  );
}

function AddStudent({
  open,
  onClose,
  onDone,
  onIssued,
}: {
  open: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
  onIssued: (list: Issued[]) => void;
}) {
  const [f, setF] = useState({ student_no: '', full_name: '', password: randomPassword() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Issued | null>(null);

  function close() {
    setCreated(null);
    setError('');
    onClose();
  }

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const student_no = f.student_no.trim();
      const full_name = f.full_name.trim();
      await callFunction('admin-students', { action: 'create', ...f, student_no, full_name });
      const item: Issued = { student_no, full_name, password: f.password, kind: 'new' };
      onIssued([item]);
      onDone(`Created ${student_no}. Its password is in the list below.`);
      setCreated(item);
      // Ready for the next student, with a new random password.
      setF({ student_no: '', full_name: '', password: randomPassword() });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title="Add student"
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            {created ? 'Done' : 'Cancel'}
          </Button>
          <Button onClick={submit} loading={busy} disabled={!f.student_no.trim() || !f.full_name.trim()}>
            Create account
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {created && (
          <Alert kind="success">
            Created <b className="font-mono">{created.student_no}</b> ({created.full_name}) — password{' '}
            <b className="font-mono">{created.password}</b>. Enter the next student, or press Done.
          </Alert>
        )}
        <Field label="Student ID" hint="Letters, digits, '.', '_' and '-' only. Used to sign in.">
          <Input value={f.student_no} onChange={(e) => setF({ ...f, student_no: e.target.value })} placeholder="CS-045" />
        </Field>
        <Field label="Full name">
          <Input value={f.full_name} onChange={(e) => setF({ ...f, full_name: e.target.value })} />
        </Field>
        <Field label="Password" hint="A different random password is filled in for every student (you can type your own, at least 6 characters). It stays listed on the Students page until you leave it.">
          <div className="flex gap-2">
            <Input value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} className="font-mono" />
            <Button variant="secondary" onClick={() => setF({ ...f, password: randomPassword() })}>
              Generate
            </Button>
          </div>
        </Field>
        {error && <Alert>{error}</Alert>}
      </div>
    </Modal>
  );
}

function ImportStudents({
  open,
  onClose,
  onDone,
  onIssued,
}: {
  open: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
  onIssued: (list: Issued[]) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ created: number; errors: string[]; passwords: string } | null>(null);
  const [error, setError] = useState('');

  const parsed = useMemo(
    () =>
      text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^student[ _]?id\b/i.test(l))
        .map((l) => {
          const [student_no, full_name, password] = parseCsvLine(l);
          return { student_no, full_name: full_name ?? '', password: password || randomPassword() };
        }),
    [text],
  );

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const r = await callFunction<{ created: number; results: { student_no: string; ok: boolean; error?: string }[] }>(
        'admin-students',
        { action: 'bulk_create', students: parsed },
      );
      const passwords = parsed
        .filter((_, i) => r.results[i]?.ok)
        .map((p) => `${p.student_no},${p.full_name},${p.password}`)
        .join('\n');
      const errors = r.results.filter((x) => !x.ok).map((x) => x.error ?? `${x.student_no}: failed`);
      setResult({ created: r.created, errors, passwords });
      onIssued(
        parsed
          .filter((_, i) => r.results[i]?.ok)
          .map((p) => ({ student_no: p.student_no, full_name: p.full_name, password: p.password, kind: 'new' as const })),
      );
      onDone(`Imported ${r.created} student(s).`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setText('');
    setResult(null);
    setError('');
    onClose();
  }

  return (
    <Modal
      open={open}
      title="Import students"
      onClose={close}
      wide
      footer={
        result ? (
          <Button onClick={close}>Done</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button onClick={submit} loading={busy} disabled={!parsed.length}>
              Create {parsed.length} account(s)
            </Button>
          </>
        )
      }
    >
      {!result ? (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            One student per line: <code className="rounded bg-slate-100 px-1">Student ID, Full name, Password</code>. Paste from
            Excel/Google Sheets is fine. Leave the password empty to generate one.
          </p>
          <Textarea
            rows={12}
            className="font-mono"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={'CS-001, Ali Khan, pass1234\nCS-002, Sara Ahmed\nCS-003, Usman Tariq, welcome99'}
          />
          {error && <Alert>{error}</Alert>}
        </div>
      ) : (
        <div className="space-y-3">
          <Alert kind={result.errors.length ? 'warning' : 'success'}>
            Created {result.created} account(s).{result.errors.length > 0 && ` ${result.errors.length} problem(s):`}
          </Alert>
          {result.errors.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-red-700">
              {result.errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
          <Field label="Credentials (copy now — passwords cannot be viewed later)">
            <Textarea readOnly rows={10} className="font-mono" value={`Student ID,Name,Password\n${result.passwords}`} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

function EditStudent({
  student,
  onClose,
  onDone,
  onIssued,
}: {
  student: Profile;
  onClose: () => void;
  onDone: (msg: string) => void;
  onIssued: (list: Issued[]) => void;
}) {
  const [f, setF] = useState({ student_no: student.student_no ?? '', full_name: student.full_name, password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await callFunction('admin-students', {
        action: 'update',
        id: student.id,
        student_no: f.student_no,
        full_name: f.full_name,
        password: f.password || undefined,
      });
      if (f.password) onIssued([{ student_no: f.student_no, full_name: f.full_name, password: f.password, kind: 'reset' }]);
      onDone(f.password ? `Updated ${f.student_no}. The new password is in the list below.` : `Updated ${f.student_no}.`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={`Edit ${student.student_no}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} loading={busy}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Student ID">
          <Input value={f.student_no} onChange={(e) => setF({ ...f, student_no: e.target.value })} />
        </Field>
        <Field label="Full name">
          <Input value={f.full_name} onChange={(e) => setF({ ...f, full_name: e.target.value })} />
        </Field>
        <Field label="New password" hint="Leave empty to keep the current password. Forgotten password? Press Generate, then Save, and give the student the new one.">
          <div className="flex gap-2">
            <Input value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} className="font-mono" />
            <Button variant="secondary" onClick={() => setF({ ...f, password: randomPassword() })}>
              Generate
            </Button>
          </div>
        </Field>
        {error && <Alert>{error}</Alert>}
      </div>
    </Modal>
  );
}

function IssuedPasswords({ list, onClear }: { list: Issued[]; onClear: () => void }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    const text = ['Student ID\tName\tPassword', ...list.map((x) => `${x.student_no}\t${x.full_name}\t${x.password}`)].join('\n');
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function print() {
    const w = window.open('', '_blank', 'width=800,height=900');
    if (!w) return;
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
    w.document.write(
      '<!doctype html><title>Student passwords</title><style>' +
        'body{font-family:system-ui,sans-serif;margin:24px;color:#111}' +
        '.slip{border:1px dashed #888;padding:12px 16px;margin:0 0 10px;break-inside:avoid}' +
        '.slip b{font-family:Consolas,monospace;font-size:17px}.url{color:#555;font-size:12px}' +
        '</style>' +
        list
          .map(
            (x) =>
              `<div class="slip"><div class="url"><b style="font-family:inherit;font-size:12px">CodeQuest</b> · Sign in at ${esc(location.origin)}</div>` +
              `<div>${esc(x.full_name)}</div><div>Student ID: <b>${esc(x.student_no)}</b></div><div>Password: <b>${esc(x.password)}</b></div></div>`,
          )
          .join(''),
    );
    w.document.close();
    w.focus();
    w.print();
  }

  return (
    <Card className="mb-4 border-amber-300">
      <div className="flex flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-3">
        <div className="mr-auto">
          <div className="text-sm font-semibold text-slate-900">Passwords given out on this page ({list.length})</div>
          <div className="text-xs text-amber-900">
            Give each student their password. This list disappears when you leave or reload this page: passwords are stored scrambled
            and cannot be shown again. A student who forgets theirs gets a new one through Edit / reset password.
          </div>
        </div>
        <Button size="sm" variant="secondary" onClick={copy}>
          {copied ? 'Copied ✓' : 'Copy all'}
        </Button>
        <Button size="sm" variant="secondary" onClick={print}>
          Print slips
        </Button>
        <Button size="sm" variant="ghost" onClick={() => window.confirm('Clear this list? The passwords cannot be shown again.') && onClear()}>
          Clear
        </Button>
      </div>
      <div className="max-h-80 overflow-y-auto">
        <table className="w-full">
          <thead className="bg-slate-50">
            <tr>
              <Th>Student ID</Th>
              <Th>Name</Th>
              <Th>Password</Th>
              <Th />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {list.map((x, i) => (
              <tr key={`${x.student_no}-${i}`}>
                <Td className="font-mono font-medium text-slate-900">{x.student_no}</Td>
                <Td>{x.full_name}</Td>
                <Td className="font-mono text-base text-slate-900">{x.password}</Td>
                <Td className="text-right">{x.kind === 'reset' && <Badge color="amber">password reset</Badge>}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
