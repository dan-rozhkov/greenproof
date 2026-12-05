import { describe, expect, it } from 'vitest';
import { egressEntryProblem, isReservedVariableName } from '../src/repo-settings.js';

describe('repo-settings', () => {
  it('reserved variable names, case-insensitive', () => {
    for (const n of ['GREENPROOF_A', 'greenproof_a', 'HTTP_PROXY', 'https_proxy', 'No_Proxy', 'ALL_PROXY']) expect(isReservedVariableName(n), n).toBe(true);
    for (const n of ['MY_HTTP_PROXY', 'PROXY', 'API_URL', 'GREEN']) expect(isReservedVariableName(n), n).toBe(false);
  });
  it('egress entries', () => {
    for (const bad of ['10.0.0.1', '[::1]', '*.com', '*.github.io', 'x.io:0', 'x.io:99999', '', '*', 'http://x.com', 'a.com/p', 'a b.com']) expect(egressEntryProblem(bad), bad).not.toBeNull();
    for (const ok of ['x.io', 'x.io:8443', '*.cdn.example.org', 'localhost', 'Stand.Example.com']) expect(egressEntryProblem(ok), ok).toBeNull();
  });
});
