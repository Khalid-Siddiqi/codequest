import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { isConfigured } from './lib/supabase';
import type { Role } from './lib/types';
import { Loading } from './components/ui';
import Login from './pages/Login';
import SetupRequired from './pages/SetupRequired';
import AdminLayout from './pages/admin/AdminLayout';
import Overview from './pages/admin/Overview';
import Exams from './pages/admin/Exams';
import ExamEditor from './pages/admin/ExamEditor';
import QuestionBank from './pages/admin/QuestionBank';
import Students from './pages/admin/Students';
import LiveMonitoring from './pages/admin/LiveMonitoring';
import Settings from './pages/admin/Settings';
import StudentHome from './pages/student/StudentHome';

// Pages that contain the Monaco editor are loaded on demand.
const ExamRoom = lazy(() => import('./pages/student/ExamRoom'));
const Results = lazy(() => import('./pages/admin/Results'));
const QuestionEditor = lazy(() => import('./pages/admin/QuestionEditor'));

function RequireRole({ role, children }: { role: Role; children: ReactNode }) {
  const { session, profile, loading } = useAuth();
  if (loading) return <Loading />;
  if (!session || !profile) return <Navigate to="/login" replace />;
  if (profile.role !== role) return <Navigate to={profile.role === 'admin' ? '/admin' : '/student'} replace />;
  return <>{children}</>;
}

function Home() {
  const { profile, loading } = useAuth();
  if (loading) return <Loading />;
  if (!profile) return <Navigate to="/login" replace />;
  return <Navigate to={profile.role === 'admin' ? '/admin' : '/student'} replace />;
}

export default function App() {
  if (!isConfigured) return <SetupRequired />;
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<Login />} />

        <Route
          path="/admin"
          element={
            <RequireRole role="admin">
              <AdminLayout />
            </RequireRole>
          }
        >
          <Route index element={<Overview />} />
          <Route path="exams" element={<Exams />} />
          <Route path="exams/:examId" element={<ExamEditor />} />
          <Route path="questions" element={<QuestionBank />} />
          <Route path="questions/:questionId" element={<QuestionEditor />} />
          <Route path="students" element={<Students />} />
          <Route path="monitoring" element={<LiveMonitoring />} />
          <Route path="results" element={<Results />} />
          <Route path="settings" element={<Settings />} />
        </Route>

        <Route
          path="/student"
          element={
            <RequireRole role="student">
              <StudentHome />
            </RequireRole>
          }
        />
        <Route
          path="/student/exam/:examId"
          element={
            <RequireRole role="student">
              <ExamRoom />
            </RequireRole>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
