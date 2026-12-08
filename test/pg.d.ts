// The few parts of "pg" these tests use. Kept here so the project needs no extra type package.
declare module 'pg' {
  import type { EventEmitter } from 'node:events';

  export interface Config {
    host?: string;
    port?: number;
    user?: string;
    database?: string;
    max?: number;
    connectionTimeoutMillis?: number;
    ssl?: boolean | { rejectUnauthorized?: boolean };
  }

  export interface Result {
    rows: Record<string, unknown>[];
    rowCount: number | null;
  }

  export class Query extends EventEmitter {
    constructor(text: string);
  }

  export class Client extends EventEmitter {
    constructor(config?: Config);
    connect(): Promise<void>;
    query(text: string): Promise<Result>;
    query(query: Query): Query;
    cancel(client: Client, query: Query): void;
    end(): Promise<void>;
  }

  export class Pool extends EventEmitter {
    constructor(config?: Config);
    /** Connections the pool holds right now, idle or in use. */
    readonly totalCount: number;
    query(text: string, values?: unknown[]): Promise<Result>;
    end(): Promise<void>;
  }

  const pg: { Client: typeof Client; Pool: typeof Pool; Query: typeof Query };
  export default pg;
}
