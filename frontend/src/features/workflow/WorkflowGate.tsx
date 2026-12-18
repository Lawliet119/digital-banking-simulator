import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { useAuth } from '../../auth/AuthProvider';
import { SuspendedScreen } from '../../components/SuspendedScreen';
import { useStaffMe } from './useStaffMe';

/**
 * Hides workflow screens a person has no use for: operators and admins only, a maker or an admin starts, a
 * maker or a checker has steps to do. Display only: the server decides on every request.
 */
export function WorkflowGate({
  area,
  children,
}: {
  area: 'start' | 'tasks' | 'any';
  children: ReactNode;
}) {
  const { signedIn, me, meLoading, suspended } = useAuth();
  const admin = me?.roles.includes('admin') ?? false;
  const operator = me?.roles.includes('operator') ?? false;
  const staff = useStaffMe(signedIn && (admin || operator));
  if (!signedIn) return <Navigate to="/login" replace />;
  if (suspended) return <SuspendedScreen />;
  if (meLoading || !me || (operator && staff.isPending)) return <p aria-busy="true">Đang tải…</p>;
  const kind = staff.data?.kind;
  const allowed =
    area === 'any'
      ? admin || operator
      : area === 'start'
        ? admin || (operator && kind === 'maker')
        : operator && Boolean(kind);
  if (!allowed) {
    return (
      <section role="alert" className="panel">
        <h1>Không có quyền</h1>
        <p>Tài khoản của bạn không được xem trang này.</p>
      </section>
    );
  }
  return <>{children}</>;
}
