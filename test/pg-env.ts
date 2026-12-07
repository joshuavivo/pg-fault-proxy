// Where the integration tests find PostgreSQL, and the rules for when they may run.

export interface PgTarget {
  host: string;
  port: number;
  user: string;
  database: string;
}

/**
 * Where the integration tests find PostgreSQL. Returns a string (the reason
 * to skip) when PGPORT is not set. Throws when PGPORT is 5432, the default
 * port, unless ALLOW_PGPORT_5432=1 says the server there is disposable.
 */
export function pgTarget(env: NodeJS.ProcessEnv = process.env): PgTarget | string {
  const raw = env.PGPORT;
  if (raw === undefined || raw === '') {
    return 'PGPORT is not set. Start a disposable PostgreSQL and set PGPORT to run the integration tests.';
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PGPORT is not a port number: ${raw}`);
  if (port === 5432 && env.ALLOW_PGPORT_5432 !== '1') {
    throw new Error(
      'PGPORT is 5432, the default port. These tests cut connections and leave queries running, so they will not ' +
        'touch a server that may hold real data. Use a disposable server on another port, or set ' +
        'ALLOW_PGPORT_5432=1 if the server on 5432 is disposable.',
    );
  }
  return {
    host: env.PGHOST ?? '127.0.0.1',
    port,
    user: env.PGUSER ?? 'postgres',
    database: env.PGDATABASE ?? 'postgres',
  };
}
