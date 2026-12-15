import { useQuery } from '@tanstack/react-query';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';

/** My role and maker/checker kind from the staff directory; the menu and the guards follow it. */
export function useStaffMe(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: ['workflow', 'me'],
    enabled,
    staleTime: 60_000,
    queryFn: () => call(api.GET('/v1/workflow-staff/me')),
  });
}
