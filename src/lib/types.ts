export type Role = 'admin' | 'student';
export type Language = 'c' | 'cpp' | 'python';
export type ExamStatus = 'draft' | 'published' | 'active' | 'completed';

export interface Profile {
  id: string;
  role: Role;
  student_no: string | null;
  full_name: string;
  email: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface AppSettings {
  id: 1;
  default_warning_threshold: number;
  idle_timeout_minutes: number;
  autosave_seconds: number;
  c_standard: string;
  cpp_standard: string;
}

export interface Question {
  id: string;
  title: string;
  topic: string;
  description: string;
  instructions: string;
  language: Language;
  starter_code: string;
  max_marks: number;
  time_limit_seconds: number;
  memory_limit_kb: number;
  sample_input: string;
  sample_output: string;
  /** false: Run is turned off (predict-the-output / fix-the-code questions). */
  allow_run?: boolean;
  created_at: string;
  updated_at: string;
}

export interface TestCase {
  id?: string;
  question_id?: string;
  position: number;
  input: string;
  expected_output: string;
  weight: number;
}

export interface Exam {
  id: string;
  title: string;
  course: string;
  description: string;
  language: Language;
  duration_minutes: number;
  start_at: string;
  end_at: string;
  status: ExamStatus;
  warning_threshold: number;
  /** Every exit (leaving fullscreen, switching tab/app) locks the attempt until the invigilator unlocks it. */
  lock_every_exit?: boolean;
  /** Students wait on the start page until the invigilator admits them. */
  require_admission: boolean;
  created_at: string;
  updated_at: string;
}

export interface ExamQuestion {
  exam_id: string;
  question_id: string;
  position: number;
  marks: number;
}

/** Question as frozen into an attempt (no hidden test cases). */
export interface SnapshotQuestion {
  id: string;
  title: string;
  topic: string;
  description: string;
  instructions: string;
  starter_code: string;
  marks: number;
  sample_input: string;
  sample_output: string;
  time_limit_seconds: number;
  memory_limit_kb: number;
  /** false: Run is turned off for this question. */
  allow_run?: boolean;
}

export interface Attempt {
  id: string;
  exam_id: string;
  student_id: string;
  status: 'in_progress' | 'submitted';
  started_at: string;
  ends_at: string;
  submitted_at: string | null;
  language: Language;
  compiler_standard: string;
  questions: SnapshotQuestion[];
  warning_count: number;
  is_fullscreen: boolean;
  is_visible: boolean;
  is_focused: boolean;
  last_heartbeat_at: string;
  last_activity_at: string;
  /** Set when the student has used all lifelines; cleared when an admin unlocks. */
  locked_at: string | null;
  /** Login session (computer) the attempt is tied to. */
  session_id?: string | null;
  /** The invigilator allowed another computer to take over. */
  move_allowed?: boolean;
  /** The lock was set by the invigilator (Block), not by running out of lifelines. */
  blocked_by_invigilator?: boolean;
  overall_feedback: string;
}

export type RunStatus = 'success' | 'compile_error' | 'runtime_error' | 'time_limit' | 'memory_limit' | 'internal_error';

export interface RunResult {
  status: RunStatus;
  description: string;
  compile_output: string;
  stdout: string;
  stderr: string;
  time: number | null;
  memory: number | null;
  exit_code: number | null;
  at: string;
  stdin?: string;
  compiler?: string;
}

export interface TestResults {
  evaluated_at: string;
  passed: number;
  total: number;
  cases: { n: number; passed: boolean; status: RunStatus; time: number | null }[];
}

export interface Submission {
  id: string;
  attempt_id: string;
  exam_id: string;
  student_id: string;
  question_id: string;
  language: Language;
  source_code: string;
  saved_at: string;
  save_count: number;
  last_compile: RunResult | null;
  compile_count: number;
  test_results: TestResults | null;
  auto_score: number | null;
  manual_marks: number | null;
  feedback: string;
}

export interface SubmissionVersion {
  id: number;
  submission_id: string;
  source_code: string;
  /** late_submit: arrived after the time (+90 s grace) was over, e.g. offline at the end. Kept but not counted. */
  kind: 'autosave' | 'manual' | 'navigate' | 'compile' | 'submit' | 'late_submit';
  created_at: string;
}

export type EventType =
  | 'logged_in'
  | 'exam_started'
  | 'exam_resumed'
  | 'fullscreen_entered'
  | 'fullscreen_exited'
  | 'tab_hidden'
  | 'tab_visible'
  | 'focus_lost'
  | 'focus_regained'
  | 'disconnected'
  | 'reconnected'
  | 'code_compiled'
  | 'answer_saved'
  | 'answer_submitted'
  | 'exam_completed'
  | 'exam_locked'
  | 'exam_unlocked'
  | 'time_added'
  | 'device_blocked'
  | 'device_changed'
  | 'exam_blocked'
  | 'exam_reopened';

export interface ActivityEvent {
  id: number;
  exam_id: string | null;
  attempt_id: string | null;
  student_id: string;
  student_no: string;
  student_name: string;
  event_type: EventType;
  is_warning: boolean;
  details: Record<string, unknown>;
  created_at: string;
}
