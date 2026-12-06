import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HealthStatus } from './worker.js';

/**
 * Minimal health endpoint for the platform's healthcheck: `GET /healthz` → 200 with counters only (no
 * conversation data, ids or PII). Everything else → 404. Started before the first poll so the service
 * is healthy even while idle or while the platform is unreachable.
 */
export function startHealthServer(
  port: number,
  status: () => HealthStatus,
  host = '0.0.0.0',
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && path === '/healthz') {
      const s = status();
      const body = JSON.stringify({
        ok: s.ok,
        agentsEnabled: s.agentsEnabled,
        lastPollAt: s.lastPollAt,
        pendingKnown: s.pendingKnown,
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
