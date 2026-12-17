import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import {
  ApplicationServer,
  importVapidKeys,
  PushMessageError,
  Urgency,
} from "jsr:@negrel/webpush@0.5.0";

const corsHeaders = {
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status: number, origin: string | null) {
  const allowed = new Set(["https://nstu-plus.ru", "https://www.nstu-plus.ru", "https://nezrino.github.io"]);
  const headers: Record<string, string> = {
    ...corsHeaders,
    "Content-Type": "application/json",
    "Vary": "Origin",
  };
  if (origin && allowed.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(JSON.stringify(body), { status, headers });
}

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function makeVapidJwk(publicKey: string, privateKey: string): { publicKey: JsonWebKey; privateKey: JsonWebKey } {
  const raw = decodeBase64Url(publicKey);
  const d = decodeBase64Url(privateKey);
  if (raw.length !== 65 || raw[0] !== 4 || d.length !== 32) {
    throw new Error("VAPID key format is invalid");
  }
  const x = encodeBase64Url(raw.slice(1, 33));
  const y = encodeBase64Url(raw.slice(33, 65));
  return {
    publicKey: { kty: "EC", crv: "P-256", x, y, ext: true, key_ops: ["verify"] },
    privateKey: { kty: "EC", crv: "P-256", x, y, d: encodeBase64Url(d), ext: true, key_ops: ["sign"] },
  };
}

function isKnownPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return host === "fcm.googleapis.com"
    || host.endsWith(".fcm.googleapis.com")
    || host === "updates.push.services.mozilla.com"
    || host.endsWith(".push.services.mozilla.com")
    || host === "web.push.apple.com"
    || host.endsWith(".push.apple.com")
    || host.endsWith(".notify.windows.com");
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...corsHeaders,
      ...(origin && ["https://nstu-plus.ru", "https://www.nstu-plus.ru", "https://nezrino.github.io"].includes(origin)
        ? { "Access-Control-Allow-Origin": origin } : {}),
      "Vary": "Origin",
    }});
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return json({ error: "Authentication required" }, 401, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT");
  if (!supabaseUrl || !supabaseKey || !publicKey || !privateKey || !subject) {
    console.error("Push function configuration is incomplete");
    return json({ error: "Push service is not configured" }, 500, origin);
  }

  try {
    const supabase = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return json({ error: "Invalid session" }, 401, origin);

    const { data: subscriptions, error: queryError } = await supabase
      .from("push_subscriptions")
      .select("id, endpoint, p256dh, auth")
      .eq("user_id", user.id);
    if (queryError) {
      console.error("Could not load push subscriptions:", queryError.message);
      return json({ error: "Could not load this account's devices" }, 500, origin);
    }
    if (!subscriptions?.length) return json({ error: "No devices are subscribed yet" }, 404, origin);

    const vapid = makeVapidJwk(publicKey, privateKey);
    const vapidKeys = await importVapidKeys(vapid);
    const appServer = await ApplicationServer.new({ contactInformation: subject, vapidKeys });
    const payload = JSON.stringify({
      title: "НГТУ+",
      body: "Тестовое уведомление работает!",
      data: { url: "./" },
      tag: "nstu-push-test",
    });

    let sent = 0;
    let removed = 0;
    let failed = 0;
    for (const row of subscriptions) {
      if (!isKnownPushEndpoint(row.endpoint)) {
        failed++;
        console.warn("Skipped an unrecognized push endpoint for subscription", row.id);
        continue;
      }
      try {
        await appServer.subscribe({
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        }).pushTextMessage(payload, { urgency: Urgency.High, ttl: 60 });
        sent++;
        console.log("Push accepted by provider", { subscriptionId: row.id });
      } catch (error) {
        const status = error instanceof PushMessageError ? error.response.status : 0;
        if (status === 404 || status === 410) {
          const { error: deleteError } = await supabase.from("push_subscriptions").delete().eq("id", row.id).eq("user_id", user.id);
          if (!deleteError) removed++;
          else failed++;
        } else {
          failed++;
          console.error("Push delivery failed:", status || "unknown", error instanceof Error ? error.message : "unknown error");
        }
      }
    }

    console.log("Push delivery summary", { total: subscriptions.length, sent, removed, failed });
    if (sent === 0) return json({ error: "The push provider rejected delivery to every subscribed device", sent, removed, failed }, 502, origin);
    return json({ ok: true, sent, removed, failed }, 200, origin);
  } catch (error) {
    console.error("Push request failed:", error instanceof Error ? error.message : "unknown error");
    return json({ error: "Push request failed" }, 500, origin);
  }
});
