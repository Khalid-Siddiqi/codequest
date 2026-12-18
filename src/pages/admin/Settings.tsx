import { useEffect, useState } from 'react';
import { callFunction, errorMessage, supabase } from '../../lib/supabase';
import type { AppSettings, RunResult } from '../../lib/types';
import { Alert, Badge, Button, Card, Field, Input, Loading, PageHeader, Select } from '../../components/ui';

// Prints the sum, then the language standard the compiler really used.
const STRICT = '#ifdef __STRICT_ANSI__\n#define STRICT 1\n#else\n#define STRICT 0\n#endif\n';
const C_TEST = `#include <stdio.h>\n${STRICT}int main(void){ int a,b; scanf("%d %d",&a,&b); printf("%d\\n%ld %d\\n", a+b, (long)__STDC_VERSION__, STRICT); return 0; }\n`;
const CPP_TEST = `#include <iostream>\n${STRICT}int main(){ int a,b; std::cin>>a>>b; std::cout<<a+b<<"\\n"<<__cplusplus<<" "<<STRICT<<"\\n"; return 0; }\n`;

const PY_TEST = 'import sys\na, b = map(int, input().split())\nprint(a + b)\nprint(sys.version.split()[0])\n';

const STD_NAMES: Record<string, string> = {
  '199901': '99', '201112': '11', '201710': '17', '202000': '2x', '202311': '23',
  '201103': '11', '201402': '14', '201703': '17', '202002': '20',
};
function describeStandard(language: 'c' | 'cpp', line: string) {
  const [ver, strict] = line.trim().split(/\s+/);
  const n = STD_NAMES[ver] ?? `? (${ver})`;
  if (language === 'c') return strict === '1' ? `C${n}` : `GNU C${n} (gnu${n})`;
  return strict === '1' ? `C++${n}` : `GNU C++${n} (gnu++${n})`;
}

export default function Settings() {
  const [s, setS] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, { state: 'running' | 'ok' | 'fail'; text: string }>>({});

  useEffect(() => {
    supabase
      .from('app_settings')
      .select('*')
      .eq('id', 1)
      .single()
      .then(({ data, error }) => (error ? setMsg({ kind: 'error', text: errorMessage(error) }) : setS(data as AppSettings)));
  }, []);

  async function save() {
    if (!s) return;
    setSaving(true);
    setMsg(null);
    const { error } = await supabase
      .from('app_settings')
      .update({
        default_warning_threshold: s.default_warning_threshold,
        idle_timeout_minutes: s.idle_timeout_minutes,
        autosave_seconds: s.autosave_seconds,
        c_standard: s.c_standard,
        cpp_standard: s.cpp_standard,
      })
      .eq('id', 1);
    setSaving(false);
    setMsg(error ? { kind: 'error', text: errorMessage(error) } : { kind: 'success', text: 'Settings saved.' });
  }

  async function check(language: 'c' | 'cpp' | 'python') {
    setChecks((c) => ({ ...c, [language]: { state: 'running', text: 'Running…' } }));
    try {
      const r = await callFunction<RunResult>('compile', {
        language,
        source_code: language === 'c' ? C_TEST : language === 'cpp' ? CPP_TEST : PY_TEST,
        stdin: '2 3',
      });
      const [sum, std] = r.stdout.split('\n');
      const ok = r.status === 'success' && sum?.trim() === '5';
      setChecks((c) => ({
        ...c,
        [language]: {
          state: ok ? 'ok' : 'fail',
          text: ok
            ? language === 'python'
              ? `Working — ${r.compiler ?? 'Python'}, Python ${(std ?? '').trim()}, ${r.time ?? '?'} s`
              : `Working — ${r.compiler ?? 'compiler'}, standard ${describeStandard(language, std ?? '')}, ${r.time ?? '?'} s`
            : `${r.description}${r.compile_output ? ` — ${r.compile_output.slice(0, 300)}` : ''}`,
        },
      }));
    } catch (e) {
      setChecks((c) => ({ ...c, [language]: { state: 'fail', text: errorMessage(e) } }));
    }
  }

  if (!s) return msg ? <Alert>{msg.text}</Alert> : <Loading />;
  const num = (k: keyof AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: Number(e.target.value) });

  return (
    <div className="max-w-3xl">
      <PageHeader title="Settings" />
      <Card className="space-y-5 p-5">
        <h2 className="text-sm font-semibold text-slate-900">Monitoring</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Default lifelines per student" hint="Used for new examinations; each exam can override it. 1 = lock on every exit. A student who uses all lifelines is locked until you unlock them.">
            <Input type="number" min={1} max={100} value={s.default_warning_threshold} onChange={num('default_warning_threshold')} />
          </Field>
          <Field label="Idle after (minutes)" hint="A connected student with no typing/clicking for this long shows as Idle.">
            <Input type="number" min={1} max={120} value={s.idle_timeout_minutes} onChange={num('idle_timeout_minutes')} />
          </Field>
        </div>

        <h2 className="pt-2 text-sm font-semibold text-slate-900">Student editor</h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Auto-save every (seconds)">
            <Input type="number" min={5} max={300} value={s.autosave_seconds} onChange={num('autosave_seconds')} />
          </Field>
          <Field label="C standard">
            <Select value={s.c_standard} onChange={(e) => setS({ ...s, c_standard: e.target.value })}>
              <option value="c99">C99</option>
              <option value="c11">C11</option>
              <option value="c17">C17</option>
            </Select>
          </Field>
          <Field label="C++ standard">
            <Select value={s.cpp_standard} onChange={(e) => setS({ ...s, cpp_standard: e.target.value })}>
              <option value="c++11">C++11</option>
              <option value="c++14">C++14</option>
              <option value="c++17">C++17</option>
            </Select>
          </Field>
        </div>
        <p className="text-xs text-slate-500">
          The standard is fixed into each attempt when a student starts. It is passed to Judge0 as <code>-std=…</code>; with Piston
          (the default) the standard comes from Piston's gcc package — the compiler check below shows the one actually used.
        </p>
        {msg && <Alert kind={msg.kind}>{msg.text}</Alert>}
        <Button onClick={save} loading={saving}>
          Save settings
        </Button>
      </Card>

      <Card className="mt-6 space-y-3 p-5">
        <h2 className="text-sm font-semibold text-slate-900">Compiler connection check</h2>
        <p className="text-sm text-slate-600">
          Compiles and runs a small program through the <code>compile</code> Edge Function and the compiler service. Use this after deployment
          and before each examination.
        </p>
        {(['c', 'cpp', 'python'] as const).map((l) => (
          <div key={l} className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" size="sm" onClick={() => check(l)} loading={checks[l]?.state === 'running'}>
              Test {l === 'c' ? 'C compiler' : l === 'cpp' ? 'C++ compiler' : 'Python'}
            </Button>
            {checks[l] && checks[l].state !== 'running' && (
              <Badge color={checks[l].state === 'ok' ? 'green' : 'red'}>{checks[l].state === 'ok' ? 'OK' : 'Failed'}</Badge>
            )}
            {checks[l] && <span className="text-sm text-slate-600">{checks[l].text}</span>}
          </div>
        ))}
      </Card>
    </div>
  );
}
