import type { ReactNode } from 'react';
import { createBrowserRouter } from 'react-router';
import type { Role } from './auth/auth-source';
import { RequireRole } from './auth/RequireRole';
import { Layout } from './components/Layout';
import { AccountDetailPage } from './features/customer/AccountDetailPage';
import { AccountsPage } from './features/customer/AccountsPage';
import { CustomerGate } from './features/customer/CustomerGate';
import { FundDetailPage } from './features/customer/FundDetailPage';
import { FundsPage } from './features/customer/FundsPage';
import { NotificationsPage } from './features/customer/NotificationsPage';
import { OnboardingPage } from './features/customer/OnboardingPage';
import { ProfilePage } from './features/customer/ProfilePage';
import { TransferPage } from './features/customer/TransferPage';
import { TransferStatusPage } from './features/customer/TransferStatusPage';
import { HomeRedirect } from './features/HomeRedirect';
import { LandingPage } from './features/landing/LandingPage';
import { LoginPage } from './features/LoginPage';
import { AuditPage } from './features/staff/AuditPage';
import { DepositPage } from './features/staff/DepositPage';
import { ApprovalsPage } from './features/staff/ApprovalsPage';
import { FraudFlagDetailPage } from './features/staff/FraudFlagDetailPage';
import { FraudFlagsPage } from './features/staff/FraudFlagsPage';
import { GraphAlertsPage } from './features/staff/GraphAlertsPage';
import { MlModelsPage } from './features/staff/MlModelsPage';
import { OperatorAccountsPage } from './features/staff/OperatorAccountsPage';
import { RiskConfigNewPage } from './features/staff/RiskConfigNewPage';
import { RiskConfigApprovalsPage } from './features/staff/RiskConfigApprovalsPage';
import { RiskConfigPage } from './features/staff/RiskConfigPage';
import { BuilderListPage } from './features/workflow/builder/BuilderListPage';
import { CanvasPage } from './features/workflow/builder/CanvasPage';
import { VersionsPage } from './features/workflow/builder/VersionsPage';
import { MyTasksPage } from './features/workflow/MyTasksPage';
import { RunPage } from './features/workflow/RunPage';
import { StartFlowPage } from './features/workflow/StartFlowPage';
import { StartFormPage } from './features/workflow/StartFormPage';
import { TaskPage } from './features/workflow/TaskPage';
import { WorkflowGate } from './features/workflow/WorkflowGate';

const only = (role: Role, page: ReactNode) => <RequireRole role={role}>{page}</RequireRole>;

/** A customer screen: the role, then a profile (onboarding first when there is none). */
const customer = (page: ReactNode) => only('customer', <CustomerGate>{page}</CustomerGate>);

/** A workflow screen: an operator or an admin, and the screens of their own kind (makers start, checkers decide). */
const workflow = (area: 'start' | 'tasks' | 'any', page: ReactNode) => (
  <WorkflowGate area={area}>{page}</WorkflowGate>
);

export const router = createBrowserRouter([
  { path: '/', element: <HomeRedirect /> },
  { path: '/welcome', element: <LandingPage /> },
  { path: '/login', element: <LoginPage /> },
  { path: '/signup', element: <LoginPage start="sign-up" /> },
  // The last steps of sign-up (ID card, check, done): in the sign-up frame, outside the app's menu.
  { path: '/onboarding', element: only('customer', <OnboardingPage />) },
  {
    element: <Layout />,
    children: [
      { path: 'accounts', element: customer(<AccountsPage />) },
      { path: 'accounts/:id', element: customer(<AccountDetailPage />) },
      { path: 'transfer', element: customer(<TransferPage />) },
      { path: 'transfers/:id', element: customer(<TransferStatusPage />) },
      { path: 'funds', element: customer(<FundsPage />) },
      { path: 'funds/:id', element: customer(<FundDetailPage />) },
      { path: 'notifications', element: customer(<NotificationsPage />) },
      { path: 'profile', element: customer(<ProfilePage />) },
      { path: 'operator/accounts', element: only('operator', <OperatorAccountsPage />) },
      { path: 'operator/deposit', element: only('operator', <DepositPage />) },
      { path: 'operator/approvals', element: only('operator', <ApprovalsPage />) },
      { path: 'operator/fraud-flags', element: only('operator', <FraudFlagsPage />) },
      {
        path: 'operator/fraud-flags/:transferId',
        element: only('operator', <FraudFlagDetailPage />),
      },
      { path: 'operator/graph-alerts', element: only('operator', <GraphAlertsPage />) },
      { path: 'audit', element: only('auditor', <AuditPage />) },
      { path: 'admin/risk-config', element: only('admin', <RiskConfigPage />) },
      { path: 'admin/risk-config/approvals', element: only('admin', <RiskConfigApprovalsPage />) },
      { path: 'admin/risk-config/new', element: only('admin', <RiskConfigNewPage />) },
      { path: 'admin/ml-models', element: only('admin', <MlModelsPage />) },
      { path: 'workflow/builder', element: only('admin', <BuilderListPage />) },
      { path: 'workflow/builder/:id/versions', element: only('admin', <VersionsPage />) },
      { path: 'workflow/builder/versions/:versionId', element: only('admin', <CanvasPage />) },
      { path: 'workflow/start', element: workflow('start', <StartFlowPage />) },
      { path: 'workflow/start/:key', element: workflow('start', <StartFormPage />) },
      { path: 'workflow/runs/:id', element: workflow('any', <RunPage />) },
      { path: 'workflow/tasks', element: workflow('tasks', <MyTasksPage />) },
      { path: 'workflow/tasks/:id', element: workflow('tasks', <TaskPage />) },
      { path: '*', element: <p className="panel">Không tìm thấy trang.</p> },
    ],
  },
]);
