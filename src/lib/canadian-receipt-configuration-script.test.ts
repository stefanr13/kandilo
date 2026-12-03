import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
const script = resolve('scripts/configure-canada-receipt-signing.mjs');
const load = () => import(pathToFileURL(script).href) as Promise<{
  parseArgs(args: string[]): { set: boolean; churchId: string };
  signingSecretName(churchId: string): string;
}>;
describe('Canadian receipt signing setup command', () => {
  it('defaults to a plan without requiring credentials or reading certificate files', () => {
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Default mode prints this plan without reading credentials or contacting services.');
    expect(result.stderr).toBe('');
  });
  it('rejects ambiguous or mistargeted mutations before any service access', async () => {
    const { parseArgs } = await load();
    for (const args of [['--unknown'], ['--set'], ['--set', '--set'], ['--set', '--church-id', 'church-1', '--p12-file', '/private/cert.p12', '--confirm-project', 'wrong-project']]) {
      expect(() => parseArgs(args)).toThrow();
    }
    expect(parseArgs(['--set', '--church-id', 'church-1', '--p12-file', '/private/cert.p12', '--confirm-project', 'kandilo-2f7a9'])).toMatchObject({ set: true, churchId: 'church-1' });
  });
  it('uses opaque parish-scoped secret names without exposing legal names', async () => {
    const { signingSecretName } = await load();
    expect(signingSecretName('church-1')).toMatch(/^kandilo-ca-receipt-[0-9a-f]{32}$/);
    expect(signingSecretName('church-1')).not.toBe(signingSecretName('church-2'));
  });
});
