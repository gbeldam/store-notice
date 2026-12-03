import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { ingestPixelPayload } from "../lib/ingest.server";

/**
 * Public endpoint the web pixel posts to (via sendBeacon, text/plain, so no CORS preflight).
 * Events are only accepted for shops that have the app installed.
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const MAX_BODY = 256 * 1024;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  return new Response("Store Notice pixel endpoint", { status: 200, headers: CORS });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY) return new Response("too large", { status: 413, headers: CORS });

  const body = await request.text();
  if (body.length > MAX_BODY) return new Response("too large", { status: 413, headers: CORS });

  try {
    const result = await ingestPixelPayload(body);
    if ("error" in result) return new Response(result.error, { status: result.status, headers: CORS });
    return new Response(null, { status: 204, headers: CORS });
  } catch (error) {
    console.error("[pixel] ingest failed", error);
    return new Response("error", { status: 500, headers: CORS });
  }
};
