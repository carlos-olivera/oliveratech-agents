import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ENTRYPOINT = 'docker/entrypoint.sh';

describe('docker/entrypoint.sh', () => {
  it('is executable and drops privileges instead of running the worker as root', () => {
    const src = readFileSync(ENTRYPOINT, 'utf8');
    expect(statSync(ENTRYPOINT).mode & 0o111).not.toBe(0);
    expect(src).toContain('chown node:node "$DATA_DIR"');
    expect(src).toMatch(/exec setpriv --reuid=node --regid=node --init-groups -- "\$@"/);
  });

  it('the Dockerfile uses it as entrypoint and does not pin a USER (it must start as root)', () => {
    const df = readFileSync('Dockerfile', 'utf8');
    expect(df).toContain('ENTRYPOINT ["/usr/local/bin/ot-entrypoint"]');
    expect(df).toContain('CMD ["node", "dist/cli/worker.js"]');
    expect(df).not.toMatch(/^USER\s/m);
  });

  it.skipIf(process.getuid?.() === 0)('as a non-root user it just runs the command', () => {
    const r = spawnSync('sh', [ENTRYPOINT, 'sh', '-c', 'printf "%s" "$0-ran"', 'cmd'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('cmd-ran');
  });
});
