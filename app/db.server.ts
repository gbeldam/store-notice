import { PrismaClient } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient;
}

/**
 * Serverless + Neon: use the pooled URL, one connection per function instance, no prepared
 * statements (PgBouncer), and generous timeouts so a request that wakes a sleeping Neon compute
 * doesn't fail while it starts up.
 */
function databaseUrl() {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const defaults: Record<string, string> = {
      connection_limit: "1",
      pool_timeout: "30",
      connect_timeout: "30",
    };
    if (url.hostname.includes("-pooler")) defaults.pgbouncer = "true";
    for (const [k, v] of Object.entries(defaults)) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
    return url.toString();
  } catch {
    return raw;
  }
}

function createClient() {
  const url = databaseUrl();
  return url ? new PrismaClient({ datasources: { db: { url } } }) : new PrismaClient();
}

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = createClient();
  }
}

const prisma = global.prismaGlobal ?? createClient();

export default prisma;
