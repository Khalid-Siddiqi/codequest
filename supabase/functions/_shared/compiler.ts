// Compiler provider abstraction.
// The app only depends on `runCode()` and `RunResult`. To use a different
// execution service later, add another provider here and select it with the
// COMPILER_PROVIDER environment variable.

import { PYTHON_DATA_FILES } from './datafiles.ts';

export type Language = 'c' | 'cpp' | 'python';

export interface RunRequest {
  language: Language;
  standard: string; // e.g. c11, c++17, python3
  source: string;
  stdin: string;
  timeLimitSeconds: number;
  memoryLimitKb: number;
}

export type RunStatus =
  | 'success'
  | 'compile_error'
  | 'runtime_error'
  | 'time_limit'
  | 'memory_limit'
  | 'internal_error';

export interface RunResult {
  status: RunStatus;
  description: string;
  compile_output: string;
  stdout: string;
  stderr: string;
  time: number | null; // seconds
  memory: number | null; // KB
  exit_code: number | null;
  at: string;
  /** e.g. "gcc 10.2.0 (Piston)" — shown in the admin compiler check. */
  compiler?: string;
}

const MAX_OUTPUT = 20_000;
const clip = (s: string | null | undefined) => {
  const v = s ?? '';
  return v.length > MAX_OUTPUT ? v.slice(0, MAX_OUTPUT) + '\n... [output truncated]' : v;
};

const ALLOWED_STANDARDS: Record<Language, string[]> = {
  c: ['c99', 'c11', 'c17'],
  cpp: ['c++11', 'c++14', 'c++17'],
  python: ['python3'],
};
const DEFAULT_STANDARD: Record<Language, string> = { c: 'c11', cpp: 'c++17', python: 'python3' };

export async function runCode(req: RunRequest): Promise<RunResult> {
  if (!ALLOWED_STANDARDS[req.language]?.includes(req.standard)) {
    req.standard = DEFAULT_STANDARD[req.language] ?? 'c11';
  }
  const provider = (Deno.env.get('COMPILER_PROVIDER') ?? 'piston').toLowerCase();
  switch (provider) {
    case 'piston':
      return await piston(req);
    case 'judge0':
      return await judge0(req);
    default:
      throw new Error(`Unknown COMPILER_PROVIDER "${provider}"`);
  }
}

// ---------------------------------------------------------------------------
// Plain-language hints for the crashes students see most often.
// ---------------------------------------------------------------------------
const HINT = {
  segv: 'Segmentation fault — invalid memory access (null/uninitialised pointer, array index out of range, or very deep recursion).',
  fpe: 'Floating point exception — probably division by zero.',
  abort: 'Program aborted (e.g. failed assert, uncaught C++ exception or memory corruption).',
  output: 'Output limit exceeded — the program printed too much (infinite loop?).',
  exit: 'The program returned a non-zero exit code (main should return 0).',
  python: 'The program stopped with an error — read the last line of the error message below (e.g. ValueError, IndexError, ZeroDivisionError).',
};

/** Python reports syntax problems only when it runs: show them like compile errors. */
const PY_SYNTAX = /^(SyntaxError|IndentationError|TabError)\b/m;

// ---------------------------------------------------------------------------
// Piston (https://github.com/engineer-man/piston) — self-hosted code runner.
//   PISTON_URL                 e.g. https://piston.your-lab.example  (no trailing /api)
//   PISTON_C_LANGUAGE          default "c"
//   PISTON_CPP_LANGUAGE        default "c++"
//   PISTON_C_VERSION           default "*"  (newest installed gcc)
//   PISTON_CPP_VERSION         default "*"
//   PISTON_PYTHON_LANGUAGE     default "python"   (install: {"language":"python","version":"3.10.0"})
//   PISTON_PYTHON_VERSION      default "*"
//   PISTON_MAX_RUN_TIMEOUT_MS  default 3000 — must not exceed the server's PISTON_RUN_TIMEOUT
//   PISTON_COMPILE_TIMEOUT_MS  default 10000 — must not exceed PISTON_COMPILE_TIMEOUT
// Protecting the server (Piston itself has no authentication):
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET   Cloudflare Access service token, or
//   PISTON_AUTH_TOKEN (+ optional PISTON_AUTH_HEADER, default "Authorization: Bearer <token>")
// Note: Piston compiles with the flags of its gcc package; the C/C++ standard
// chosen in Settings applies to Judge0 only. The admin compiler check shows the
// standard Piston actually uses.
// ---------------------------------------------------------------------------
interface PistonStage {
  stdout?: string;
  stderr?: string;
  output?: string;
  code?: number | null;
  signal?: string | null;
  message?: string | null;
  status?: string | null; // newer Piston: RE, SG, TO, OL, EL, XX
  cpu_time?: number | null; // ms (newer Piston)
  wall_time?: number | null; // ms
  memory?: number | null; // bytes
}
interface PistonResponse {
  language?: string;
  version?: string;
  run?: PistonStage;
  compile?: PistonStage;
  message?: string;
}

function pistonHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  const cfId = Deno.env.get('CF_ACCESS_CLIENT_ID');
  const cfSecret = Deno.env.get('CF_ACCESS_CLIENT_SECRET');
  if (cfId && cfSecret) {
    h['CF-Access-Client-Id'] = cfId;
    h['CF-Access-Client-Secret'] = cfSecret;
  }
  const token = Deno.env.get('PISTON_AUTH_TOKEN');
  if (token) {
    const name = Deno.env.get('PISTON_AUTH_HEADER') ?? 'Authorization';
    h[name] = name.toLowerCase() === 'authorization' ? `Bearer ${token}` : token;
  }
  return h;
}

async function piston(req: RunRequest): Promise<RunResult> {
  const base = (Deno.env.get('PISTON_URL') ?? '').replace(/\/+$/, '').replace(/\/api\/v2$/, '');
  if (!base) throw new Error('PISTON_URL is not configured on the server.');

  const env = (k: string, d: string) => Deno.env.get(k) ?? d;
  const lang = {
    c: { language: env('PISTON_C_LANGUAGE', 'c'), version: env('PISTON_C_VERSION', '*'), file: 'main.c' },
    cpp: { language: env('PISTON_CPP_LANGUAGE', 'c++'), version: env('PISTON_CPP_VERSION', '*'), file: 'main.cpp' },
    python: { language: env('PISTON_PYTHON_LANGUAGE', 'python'), version: env('PISTON_PYTHON_VERSION', '*'), file: 'main.py' },
  }[req.language];
  const maxRun = Number(Deno.env.get('PISTON_MAX_RUN_TIMEOUT_MS') ?? 3000);
  const compileTimeout = Number(Deno.env.get('PISTON_COMPILE_TIMEOUT_MS') ?? 10000);
  const cpuMs = Math.min(Math.max(Math.round(req.timeLimitSeconds * 1000), 500), maxRun);
  const payload = {
    language: lang.language,
    version: lang.version,
    // The program must be the first file; Python runs also get the quiz data files.
    files: [{ name: lang.file, content: req.source }, ...(req.language === 'python' ? PYTHON_DATA_FILES : [])],
    stdin: req.stdin ?? '',
    args: [],
    compile_timeout: compileTimeout,
    // Wall-clock limit gets head-room over the CPU limit so a busy server does not cause false timeouts.
    run_timeout: Math.min(cpuMs * 2, maxRun),
    run_cpu_time: cpuMs,
    compile_cpu_time: compileTimeout,
    run_memory_limit: Math.min(Math.max(req.memoryLimitKb, 16384), 512000) * 1024,
  };

  let res: Response;
  try {
    res = await fetchWithTimeout(`${base}/api/v2/execute`, { method: 'POST', headers: pistonHeaders(), body: JSON.stringify(payload) }, 30_000);
  } catch (e) {
    return internal(e instanceof DOMException && e.name === 'AbortError'
      ? 'The compiler service timed out. Please try again.'
      : 'Could not reach the compiler service. Please try again.');
  }
  if (res.status === 401 || res.status === 403) return internal('The compiler server rejected the credentials. Tell the invigilator.');
  if (res.status === 429) return internal('The compiler service is busy. Wait a few seconds and try again.');
  const text = await res.text();
  let data: PistonResponse;
  try {
    data = JSON.parse(text);
  } catch {
    console.error('Piston non-JSON response', res.status, text.slice(0, 300));
    return internal(`Compiler service error (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    console.error('Piston error', res.status, data.message);
    if (/runtime is unknown/i.test(data.message ?? '')) {
      return internal(`The compiler server has no ${req.language === 'python' ? 'Python' : 'C/C++'} package installed. Tell the invigilator.`);
    }
    return internal(`Compiler service error: ${data.message ?? `HTTP ${res.status}`}`);
  }
  return mapPiston(data, cpuMs, payload.run_memory_limit, req.language);
}

/** Removes Piston's internal wrapper noise and the doubled file extension it adds. */
function cleanPistonText(s: string | undefined | null): string {
  return (s ?? '')
    .replace(/^\/piston\/packages\/\S+\/run: line \d+:.*(?:\n|$)/gm, '')
    .replace(/^Sandbox keeper received fatal signal \d+\s*$/gm, '')
    // After a failed compile Piston's run script still tries to chmod the missing binary.
    .replace(/^chmod: cannot access '[^']*': No such file or directory\s*$/gm, '')
    .replace(/(?:\/piston\/jobs\/[^\s"']*|\/box\/submission)\/(main\.\w+)/g, '$1')
    .replace(/\bmain\.c\.c\b/g, 'main.c')
    .replace(/\bmain\.cpp\.cpp\b/g, 'main.cpp')
    .replace(/\n+$/, '\n');
}

function mapPiston(d: PistonResponse, cpuLimitMs: number, memoryLimitBytes: number, language: Language): RunResult {
  const compiler = language === 'python' ? `Python ${d.version ?? ''} (Piston)` : `gcc ${d.version ?? ''} (Piston)`;
  const base = { at: new Date().toISOString(), compiler };
  const c = d.compile;
  const compileText = clip(cleanPistonText(((c?.stderr ?? '') + (c?.stdout ?? '')).trim()));

  // Compile stage failed
  if (c && (c.code !== 0 || c.signal)) {
    const timedOut = c.status === 'TO';
    return {
      ...base,
      status: timedOut ? 'internal_error' : 'compile_error',
      description: timedOut ? 'Compilation took too long. Try again.' : 'Compilation Error',
      compile_output: compileText,
      stdout: '',
      stderr: '',
      time: null,
      memory: null,
      exit_code: null,
    };
  }

  const r = d.run ?? {};
  const time = r.cpu_time != null ? Math.round(r.cpu_time) / 1000 : null;
  const memory = r.memory != null ? Math.round(r.memory / 1024) : null;
  const killed = r.code === 137 || r.signal === 'SIGKILL';
  const nearMemoryLimit = r.memory != null && r.memory >= memoryLimitBytes * 0.9;
  let status: RunStatus = 'success';
  let description = 'Accepted';

  if (r.status === 'TO') {
    status = 'time_limit';
    description = `Time Limit Exceeded (${(cpuLimitMs / 1000).toFixed(1)} s) — infinite loop or too slow.`;
  } else if (r.status === 'OL' || r.status === 'EL') {
    status = 'runtime_error';
    description = `Runtime Error. ${HINT.output}`;
  } else if (killed && nearMemoryLimit) {
    status = 'memory_limit';
    description = `Memory Limit Exceeded (${Math.round(memoryLimitBytes / 1048576)} MB).`;
  } else if (r.status === 'XX') {
    status = 'internal_error';
    description = `Compiler service internal error${r.message ? `: ${r.message}` : ''}`;
  } else if (language === 'python' && r.code !== 0 && PY_SYNTAX.test(r.stderr ?? '')) {
    return {
      ...base,
      status: 'compile_error',
      description: 'Syntax Error',
      compile_output: clip(cleanPistonText(r.stderr)),
      stdout: clip(r.stdout),
      stderr: '',
      time,
      memory,
      exit_code: r.code ?? null,
    };
  } else if (language === 'python' && !r.signal && r.code != null && r.code !== 0) {
    status = 'runtime_error';
    description = `Runtime Error. ${HINT.python}`;
  } else if (r.signal || (r.code != null && r.code !== 0)) {
    status = 'runtime_error';
    const sig = r.signal ?? '';
    const hint =
      r.code === 139 || sig === 'SIGSEGV' ? HINT.segv
      : r.code === 136 || sig === 'SIGFPE' ? HINT.fpe
      : r.code === 134 || sig === 'SIGABRT' ? HINT.abort
      : killed ? 'The program was killed (memory or time limit).'
      : HINT.exit;
    description = `Runtime Error (${sig || `exit code ${r.code}`}). ${hint}`;
  }

  return {
    ...base,
    status,
    description,
    compile_output: compileText,
    stdout: clip(r.stdout),
    stderr: clip(cleanPistonText(r.stderr)),
    time,
    memory,
    exit_code: r.code ?? null,
  };
}

// ---------------------------------------------------------------------------
// Judge0 (https://judge0.com) — works with RapidAPI, judge0.com cloud or a
// self-hosted Judge0 CE instance.
//   JUDGE0_URL            e.g. https://judge0-ce.p.rapidapi.com
//   JUDGE0_API_KEY        RapidAPI key (sent as X-RapidAPI-Key) — optional
//   JUDGE0_API_HOST       RapidAPI host (X-RapidAPI-Host), defaults to URL host
//   JUDGE0_AUTH_TOKEN     self-hosted X-Auth-Token — optional
//   JUDGE0_C_LANGUAGE_ID  default 50  (C, GCC 9.2.0)
//   JUDGE0_CPP_LANGUAGE_ID default 54 (C++, GCC 9.2.0)
//   JUDGE0_PYTHON_LANGUAGE_ID default 71 (Python 3.8.1)
// ---------------------------------------------------------------------------
const b64encode = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (s: string | null | undefined) => {
  if (!s) return '';
  const bin = atob(s.replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

function judge0Headers(): Record<string, string> {
  const url = Deno.env.get('JUDGE0_URL') ?? '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const key = Deno.env.get('JUDGE0_API_KEY');
  if (key) {
    headers['X-RapidAPI-Key'] = key;
    headers['X-RapidAPI-Host'] = Deno.env.get('JUDGE0_API_HOST') ?? new URL(url).host;
  }
  const token = Deno.env.get('JUDGE0_AUTH_TOKEN');
  if (token) headers['X-Auth-Token'] = token;
  return headers;
}

interface Judge0Response {
  token?: string;
  status?: { id: number; description: string };
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | null;
  memory?: number | null;
  exit_code?: number | null;
  error?: string;
}

async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function judge0(req: RunRequest): Promise<RunResult> {
  const base = (Deno.env.get('JUDGE0_URL') ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('JUDGE0_URL is not configured on the server.');

  const languageId = Number(
    req.language === 'c'
      ? Deno.env.get('JUDGE0_C_LANGUAGE_ID') ?? 50
      : req.language === 'cpp'
        ? Deno.env.get('JUDGE0_CPP_LANGUAGE_ID') ?? 54
        : Deno.env.get('JUDGE0_PYTHON_LANGUAGE_ID') ?? 71,
  );
  const cpu = Math.min(Math.max(req.timeLimitSeconds, 0.5), 15);
  const payload = {
    language_id: languageId,
    source_code: b64encode(req.source),
    stdin: b64encode(req.stdin ?? ''),
    ...(req.language === 'python' ? {} : { compiler_options: `-std=${req.standard}` }),
    cpu_time_limit: cpu,
    wall_time_limit: Math.min(cpu * 2 + 1, 20),
    memory_limit: Math.min(Math.max(req.memoryLimitKb, 16384), 512000),
    stack_limit: 64000,
    max_file_size: 1024,
  };

  const headers = judge0Headers();
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `${base}/submissions?base64_encoded=true&wait=true&fields=*`,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      30_000,
    );
  } catch (e) {
    return internal(e instanceof DOMException && e.name === 'AbortError'
      ? 'The compiler service timed out. Please try again.'
      : 'Could not reach the compiler service. Please try again.');
  }
  if (res.status === 429) return internal('The compiler service is busy (rate limit). Wait a few seconds and try again.');
  if (res.status === 401 || res.status === 403) return internal('The compiler service rejected the server credentials. Tell the invigilator.');
  if (!res.ok && res.status !== 201) {
    const text = await res.text().catch(() => '');
    console.error('Judge0 error', res.status, text);
    return internal(`Compiler service error (HTTP ${res.status}).`);
  }

  let data = (await res.json()) as Judge0Response;

  // Some Judge0 deployments ignore wait=true: poll the token until finished.
  const deadline = Date.now() + 25_000;
  while (data.token && (!data.status || data.status.id <= 2) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const poll = await fetchWithTimeout(
        `${base}/submissions/${data.token}?base64_encoded=true&fields=*`,
        { headers },
        10_000,
      );
      if (poll.ok) data = (await poll.json()) as Judge0Response;
    } catch {
      /* keep polling until the deadline */
    }
  }
  if (!data.status || data.status.id <= 2) return internal('The compiler service timed out. Please try again.');

  return mapJudge0(data, req.language);
}

function mapJudge0(d: Judge0Response, language: Language): RunResult {
  const id = d.status!.id;
  const message = b64decode(d.message);
  let status: RunStatus;
  if (id === 3 || id === 4) status = 'success'; // 4 = wrong answer (only if expected_output sent)
  else if (id === 5) status = 'time_limit';
  else if (id === 6) status = 'compile_error';
  else if (id >= 7 && id <= 12) status = 'runtime_error';
  else status = 'internal_error';

  // Judge0 reports memory-limit kills as runtime errors (SIGSEGV/SIGKILL); flag the obvious case.
  if (status === 'runtime_error' && /memory/i.test(message)) status = 'memory_limit';

  // Plain-language hints for the most common crashes students see.
  const hints: Record<number, string> = { 7: HINT.segv, 8: HINT.output, 9: HINT.fpe, 10: HINT.abort };
  let hint = hints[id] ?? '';
  const stderrText = b64decode(d.stderr).replace(/\bscript\.py\b/g, 'main.py');
  if (language === 'python' && id === 11) {
    if (PY_SYNTAX.test(stderrText)) {
      return {
        status: 'compile_error',
        description: 'Syntax Error',
        compile_output: clip(stderrText),
        stdout: clip(b64decode(d.stdout)),
        stderr: '',
        time: d.time != null ? Number(d.time) : null,
        memory: d.memory ?? null,
        exit_code: d.exit_code ?? null,
        at: new Date().toISOString(),
        compiler: 'Python 3 (Judge0)',
      };
    }
    hint = HINT.python;
  } else if (!hint && id === 11) {
    if (/status 139\b/.test(message)) hint = HINT.segv;
    else if (/status 136\b/.test(message)) hint = HINT.fpe;
    else if (/status 134\b/.test(message)) hint = HINT.abort;
    else hint = HINT.exit;
  }

  return {
    status,
    description:
      d.status!.description + (message && status !== 'success' ? ` — ${message.trim()}` : '') + (hint ? `. ${hint}` : ''),
    compile_output: clip(b64decode(d.compile_output)),
    stdout: clip(b64decode(d.stdout)),
    stderr: clip(stderrText),
    time: d.time != null ? Number(d.time) : null,
    memory: d.memory ?? null,
    exit_code: d.exit_code ?? null,
    at: new Date().toISOString(),
    compiler: language === 'python' ? 'Python 3 (Judge0)' : 'gcc 9.2.0 (Judge0)',
  };
}

function internal(description: string): RunResult {
  return {
    status: 'internal_error',
    description,
    compile_output: '',
    stdout: '',
    stderr: '',
    time: null,
    memory: null,
    exit_code: null,
    at: new Date().toISOString(),
  };
}

/** Output comparison used for hidden test cases: ignores trailing whitespace
 *  on each line and trailing blank lines; normalises Windows line endings. */
export function outputsMatch(actual: string, expected: string): boolean {
  const norm = (s: string) =>
    s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
  return norm(actual) === norm(expected);
}
