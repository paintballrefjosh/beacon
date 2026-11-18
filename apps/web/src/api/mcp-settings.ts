import { defineCommand } from '@beacon/core';
import { z } from 'zod';
import { useAdminSettings } from './admin.js';
import { useCan } from './session.js';

/**
 * The MCP settings of `GET /settings` (`system.settings`): `mcp.enabled` (default on) and
 * `mcp.requireReview` (default on). They are written with `settings.update`; the command is
 * declared here with just these two keys, so the web does not depend on the core schema.
 */
export const mcpSettingsUpdate = defineCommand({
  category: 'admin',
  name: 'settings.update',
  title: 'Update settings',
  description: 'Change the MCP settings: whether AI assistants may connect, and review.',
  permission: 'system.settings',
  undoable: false,
  input: z.object({ 'mcp.enabled': z.boolean().optional() }),
  output: z.looseObject({}),
});

export interface McpSettings {
  /** The settings are being read (or the user cannot read them). */
  loading: boolean;
  /** Whether the user may read and change them. */
  allowed: boolean;
  /** AI assistants may connect (`mcp.enabled`, on unless the server says off). */
  enabled: boolean;
  /** AI changes wait for approval (`mcp.requireReview`, on unless the server says off). */
  requireReview: boolean;
}

export function useMcpSettings(): McpSettings {
  const allowed = useCan()('system.settings');
  const settings = useAdminSettings(allowed);
  const data: Record<string, unknown> = settings.data ?? {};
  return {
    loading: allowed && settings.isPending,
    allowed,
    enabled: data['mcp.enabled'] !== false,
    requireReview: data['mcp.requireReview'] !== false,
  };
}
