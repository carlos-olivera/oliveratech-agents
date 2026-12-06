import { existsSync } from 'node:fs';
import { bootstrap, type BootstrapOptions } from '../bootstrap.js';
import { ConfigError, loadConfig, type Config } from '../config/env.js';
import type { Orchestrator } from '../orchestrator.js';

/** Loads `.env` if present (Node ≥ 20.12 built-in), then validates the configuration. */
export function loadCliConfig(): Config {
  if (existsSync('.env')) process.loadEnvFile('.env');
  try {
    return loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(2);
    }
    throw e;
  }
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

export function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** Starts the orchestrator or exits with a one-line error (no stack trace, no values). */
export async function start(config: Config, o: BootstrapOptions): Promise<Orchestrator> {
  try {
    return await bootstrap(config, o);
  } catch (e) {
    return fail(`Startup failed: ${(e as Error).message}`);
  }
}
