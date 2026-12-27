import type { AuditQuery } from '@beacon/client';
import { PIN_MIN_LENGTH } from '@beacon/core';
import type { Role } from '@beacon/core';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { queryKeys } from '../lib/changes.js';
import { useCan, useClient } from './session.js';

/** Every user (`users.manage`). */
export function useUsers() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.users, queryFn: () => client.listUsers() });
}

/** API token metadata (`integrations.manage`). */
export function useTokens() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.tokens, queryFn: () => client.listTokens() });
}

/** Role permission overrides, defaults and effective permissions (`users.manage`). */
export function useRolePermissions() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.rolePermissions,
    queryFn: () => client.getRolePermissions(),
  });
}

/** The full server settings (`system.settings`). */
export function useAdminSettings(enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.adminSettings,
    queryFn: () => client.getSettings(),
    enabled,
  });
}

/**
 * The shortest PIN an account with `role` may be given, as far as this user can know it. Looked up
 * only while `enabled` (the dialog that asks is open).
 */
export function usePinLength(role: Role | null, enabled: boolean): number {
  const can = useCan();
  const settings = useAdminSettings(enabled && role === 'admin' && can('system.settings'));
  return role === 'admin'
    ? (settings.data?.['security.adminPinLength'] ?? PIN_MIN_LENGTH)
    : PIN_MIN_LENGTH;
}

/** Rows per audit page. */
export const AUDIT_PAGE_SIZE = 100;

export type AuditFilters = Omit<AuditQuery, 'before' | 'limit'>;

/**
 * The audit log, newest first, one page at a time: the next page continues after the
 * `X-Next-Cursor` the server sent with the previous one.
 */
export function useAuditLog(filters: AuditFilters) {
  const client = useClient();
  return useInfiniteQuery({
    queryKey: [...queryKeys.audit, filters] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.listAudit({
        ...filters,
        limit: AUDIT_PAGE_SIZE,
        ...(pageParam ? { before: pageParam } : {}),
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Where other devices download the certificate that makes them trust this Beacon's HTTPS. */
export const CERTIFICATE_PATH = '/api/v1/tls/ca.crt';

/** Is HTTPS on? */
export function useTlsStatus(enabled = true) {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.tls, queryFn: () => client.tlsStatus(), enabled });
}
