// Tiny JSON key-value store.
// Production: Neon Postgres (DATABASE_URL) - one jsonb row per key, plus a lock table.
// Fallbacks: Upstash Redis (original implementation, if configured) or a local file in development.
import { neon } from "@neondatabase/serverless";
import { Redis } from "@upstash/redis";
import { promises as fs } from "fs";
import path from "path";

const pgUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = pgUrl ? neon(pgUrl) : null;

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const redis = !sql && url && token ? new Redis({ url, token }) : null;
const PREFIX = "anchorline:";
const FILE = path.join(process.cwd(), ".data", "store.json");

// Repeatable, safe migration: CREATE ... IF NOT EXISTS, run once per cold start.
let migrated: Promise<void> | null = null;
function migrate(): Promise<void> {
  if (!sql) return Promise.resolve();
  if (!migrated) {
    migrated = (async () => {
      await sql`CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
      await sql`CREATE TABLE IF NOT EXISTS locks (name text PRIMARY KEY, expires_at timestamptz NOT NULL)`;
    })().catch((e) => {
      migrated = null;
      throw e;
    });
  }
  return migrated;
}

async function readFile(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(FILE, "utf8"));
  } catch {
    return {};
  }
}

async function writeFile(data: Record<string, unknown>) {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(data, null, 2));
}

export async function kvGet<T>(key: string, fallback: T): Promise<T> {
  if (sql) {
    await migrate();
    const rows = (await sql`SELECT value FROM kv WHERE key = ${key}`) as { value: T }[];
    return rows.length ? rows[0].value : fallback;
  }
  if (redis) {
    const v = await redis.get<T>(PREFIX + key);
    return v === null || v === undefined ? fallback : v;
  }
  const data = await readFile();
  return key in data ? (data[key] as T) : fallback;
}

export async function kvSet<T>(key: string, value: T): Promise<void> {
  if (sql) {
    await migrate();
    const json = JSON.stringify(value ?? null);
    await sql`INSERT INTO kv (key, value, updated_at) VALUES (${key}, ${json}::jsonb, now())
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return;
  }
  if (redis) {
    await redis.set(PREFIX + key, value);
    return;
  }
  const data = await readFile();
  data[key] = value;
  await writeFile(data);
}

/** Returns true if the lock was acquired (prevents overlapping scheduler runs). */
export async function acquireLock(name: string, ttlSeconds: number): Promise<boolean> {
  if (sql) {
    await migrate();
    const rows = (await sql`INSERT INTO locks (name, expires_at) VALUES (${name}, now() + make_interval(secs => ${ttlSeconds}))
              ON CONFLICT (name) DO UPDATE SET expires_at = EXCLUDED.expires_at WHERE locks.expires_at < now()
              RETURNING name`) as unknown[];
    return rows.length > 0;
  }
  if (redis) {
    const r = await redis.set(PREFIX + "lock:" + name, Date.now(), { nx: true, ex: ttlSeconds });
    return r === "OK";
  }
  const data = await readFile();
  const k = "lock:" + name;
  const held = data[k] as number | undefined;
  if (held && Date.now() - held < ttlSeconds * 1000) return false;
  data[k] = Date.now();
  await writeFile(data);
  return true;
}

export async function releaseLock(name: string): Promise<void> {
  if (sql) {
    await sql`DELETE FROM locks WHERE name = ${name}`;
    return;
  }
  if (redis) {
    await redis.del(PREFIX + "lock:" + name);
    return;
  }
  const data = await readFile();
  delete data["lock:" + name];
  await writeFile(data);
}

export const storeKind = sql ? "neon-postgres" : redis ? "upstash-redis" : "local-file";
export const usingRedis = Boolean(sql || redis); // "persistent store configured" (name kept for existing callers)
