/**
 * Local SIMULATED platform (fake data) at http://127.0.0.1:8787/mcp, so the orchestrator can run
 * unchanged without the real platform. Tokens: `sim-token-<role>-000000000000` (see .env.example).
 *
 *   pnpm sim:server [--port 8787] [--leaky]
 *
 * --leaky lists every tool to every token (a misconfigured server) to watch the client-side filter.
 * Contact codes (send_contact_code) are printed here, as the simulated inbox of the person playing the customer.
 */
import { parseArgs } from 'node:util';
import { createServer } from 'node:http';
import { SimulatedPlatform } from '../sim/platform.js';

const { values } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '8787' }, leaky: { type: 'boolean', default: false } },
});
const port = Number(values.port);
const sim = new SimulatedPlatform({
  strictRoles: !values.leaky,
  onContactCode: (email, code) => console.log(`[simulated inbox] ${email}: tu código es ${code}`),
});

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    void (async () => {
      if (req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const r = await sim.handleRequest(
        new Request(`http://127.0.0.1:${port}/mcp`, {
          method: req.method ?? 'GET',
          headers,
          ...(body ? { body } : {}),
        }),
      );
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(Buffer.from(await r.arrayBuffer()));
    })().catch(() => res.writeHead(500).end());
  });
}).listen(port, '127.0.0.1', () => {
  console.log(
    `Simulated platform MCP (fake data) on http://127.0.0.1:${port}/mcp${values.leaky ? ' [leaky]' : ''}`,
  );
});
