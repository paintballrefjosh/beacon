import type { ProPresenterConnectionDraft } from '@beacon/core';

/** What the connection dialog edits, as typed. */
export interface ConnectionForm {
  name: string;
  host: string;
  port: string;
  enabled: boolean;
  pollFallback: boolean;
  fireOnConnect: boolean;
}

export type ConnectionProblem = 'required' | 'scheme' | 'portInHost' | 'badHost' | 'port';
export type ConnectionProblems = Partial<Record<'name' | 'host' | 'port', ConnectionProblem>>;

/** The connection the form describes, or what is wrong with it (before the server says so). */
export function connectionProblems(
  form: ConnectionForm,
): { ok: true; value: ProPresenterConnectionDraft } | { ok: false; problems: ConnectionProblems } {
  const problems: ConnectionProblems = {};
  const name = form.name.trim();
  if (name === '') problems.name = 'required';
  const host = form.host.trim();
  if (host === '') problems.host = 'required';
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) problems.host = 'scheme';
  else if (/^[^:[\]]+:\d+$/.test(host)) problems.host = 'portInHost';
  else if (!/^[^\s/?#@]+$/.test(host)) problems.host = 'badHost';
  const port = Number(form.port.trim());
  if (form.port.trim() === '') problems.port = 'required';
  else if (!Number.isInteger(port) || port < 1 || port > 65535) problems.port = 'port';
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      name,
      host,
      port,
      enabled: form.enabled,
      pollFallback: form.pollFallback,
      fireOnConnect: form.fireOnConnect,
    },
  };
}
