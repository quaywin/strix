import { validateProxyUrl } from "../utils/http";

export function rejectInvalidUrl(rawUrl: string): Response | null {
  const check = validateProxyUrl(rawUrl);
  if (!check.ok) {
    return new Response(JSON.stringify({ error: check.error }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  return null;
}
