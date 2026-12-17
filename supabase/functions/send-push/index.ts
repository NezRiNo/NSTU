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
const allowedOrigins = new Set([
  "https://nstu-plus.ru",
  "https://www.nstu-plus.ru",
  "https://nezrino.github.io",
]);

function json(body: unknown, status: number, origin: string | null) {
  const headers: Record<string, string> = {
    ...corsHeaders,
    "Content-Type": "application/json",
    "Vary": "Origin",
  };
  if (origin && allowedOrigins.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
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
  if (raw.length !== 65 || raw[0] !== 4 || d.length !== 32) throw new Error("VAPID key format is invalid");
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
async function createPushServer() {
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT");
  if (!publicKey || !privateKey || !subject) throw new Error("Push service is not configured");
  const vapidKeys = await importVapidKeys(makeVapidJwk(publicKey, privateKey));
  return await ApplicationServer.new({ contactInformation: subject, vapidKeys });
}
async function sendToRows(appServer: ApplicationServer, rows: Array<{id:string;endpoint:string;p256dh:string;auth:string}>, payload: string, admin: ReturnType<typeof createClient>) {
  let sent = 0, removed = 0, failed = 0;
  for (const row of rows) {
    if (!isKnownPushEndpoint(row.endpoint)) { failed++; continue; }
    try {
      await appServer.subscribe({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } })
        .pushTextMessage(payload, { urgency: Urgency.High, ttl: 60 * 60 });
      sent++;
    } catch (error) {
      const status = error instanceof PushMessageError ? error.response.status : 0;
      if (status === 404 || status === 410) {
        const { error: deleteError } = await admin.from("push_subscriptions").delete().eq("id", row.id);
        if (!deleteError) removed++; else failed++;
      } else {
        failed++;
        console.error("Push delivery failed:", status || "unknown", error instanceof Error ? error.message : "unknown error");
      }
    }
  }
  return { sent, removed, failed };
}
async function sendTest(userId: string, supabase: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const { data: subscriptions, error } = await supabase.from("push_subscriptions")
    .select("id,endpoint,p256dh,auth").eq("user_id", userId);
  if (error) throw new Error("Could not load this account's devices");
  if (!subscriptions?.length) return { ok: false, error: "No devices are subscribed yet", sent: 0, removed: 0, failed: 0 };
  const payload = JSON.stringify({
    title: "НГТУ+",
    body: "Тестовое уведомление работает! Push на этом устройстве подключён.",
    data: { url: "./" },
    tag: "nstu-push-test",
  });
  const result = await sendToRows(appServer, subscriptions, payload, supabase);
  if (!result.sent) return { ok: false, error: "Провайдер не принял уведомление. Проверьте разрешение и регистрацию устройства.", ...result };
  return { ok: true, ...result };
}
async function sendSessionReminders(admin: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const from = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 73 * 60 * 60 * 1000).toISOString();
  const { data: events, error: eventsError } = await admin.from("session_events")
    .select("id,subject_id,starts_at,title,kind,place")
    .gte("starts_at", from).lt("starts_at", to);
  if (eventsError) throw new Error("Could not load upcoming session events");
  if (!events?.length) return { ok: true, events: 0, sent: 0, skipped: 0, failed: 0 };

  const { data: subjects, error: subjectsError } = await admin.from("subjects").select("id,name");
  if (subjectsError) throw new Error("Could not load subject names");
  const subjectNames = new Map((subjects || []).map((s: {id:string;name:string}) => [s.id, s.name]));
  const { data: subscriptions, error: subsError } = await admin.from("push_subscriptions")
    .select("id,user_id,endpoint,p256dh,auth");
  if (subsError) throw new Error("Could not load push devices");
  const { data: prefs, error: prefsError } = await admin.from("push_preferences").select("user_id,preferences");
  if (prefsError) throw new Error("Could not load notification preferences");
  const prefMap = new Map((prefs || []).map((p: {user_id:string;preferences:Record<string,unknown>}) => [p.user_id, p.preferences || {}]));
  const devicesByUser = new Map<string, typeof subscriptions>();
  for (const row of subscriptions || []) {
    const list = devicesByUser.get(row.user_id) || [];
    list.push(row);
    devicesByUser.set(row.user_id, list);
  }
  let sent = 0, skipped = 0, failed = 0;
  for (const event of events) {
    const kind = event.kind || event.title || "Экзамен";
    const subjectName = event.subject_id ? subjectNames.get(event.subject_id) : null;
    const when = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Asia/Novosibirsk", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
    }).format(new Date(event.starts_at));
    const body = kind + (subjectName ? " по предмету «" + subjectName + "»" : " (предмет не указан)")
      + " состоится через 3 дня — " + when + (event.place ? ". Аудитория: " + event.place : ".");
    for (const [userId, userDevices] of devicesByUser) {
      const pref = prefMap.get(userId) || {};
      const enabled = typeof pref.session_3d === "boolean" ? pref.session_3d
        : (typeof pref.sessions === "boolean" ? pref.sessions : true);
      if (!enabled) { skipped++; continue; }
      const { data: claim, error: claimError } = await admin.from("push_delivery_log")
        .insert({ user_id: userId, event_id: event.id, notification_type: "session_3d" })
        .select("id").maybeSingle();
      if (claimError || !claim) { skipped++; continue; }
      const payload = JSON.stringify({
        title: "НГТУ+ · " + kind,
        body,
        data: { url: "./" },
        tag: "nstu-session-" + event.id,
      });
      const result = await sendToRows(appServer, userDevices, payload, admin);
      if (result.sent > 0) sent += result.sent;
      else {
        failed += result.failed || 1;
        await admin.from("push_delivery_log").delete().eq("id", claim.id);
      }
    }
  }
  return { ok: true, events: events.length, sent, skipped, failed };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...corsHeaders,
      ...(origin && allowedOrigins.has(origin) ? { "Access-Control-Allow-Origin": origin } : {}),
      "Vary": "Origin",
    }});
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return json({ error: "Authentication required" }, 401, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey) return json({ error: "Supabase is not configured" }, 500, origin);

  try {
    const isCron = !!serviceRoleKey && authHeader === "Bearer " + serviceRoleKey;
    if (isCron) {
      const admin = createClient(supabaseUrl, serviceRoleKey!, { auth: { persistSession: false, autoRefreshToken: false } });
      const body = await req.json().catch(() => ({}));
      if (body.mode !== "session_reminders") return json({ error: "Unsupported scheduled mode" }, 400, origin);
      const appServer = await createPushServer();
      return json(await sendSessionReminders(admin, appServer), 200, origin);
    }

    const supabase = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return json({ error: "Invalid session" }, 401, origin);
    const body = await req.json().catch(() => ({}));
    if (body.mode !== "test") return json({ error: "Unsupported mode" }, 400, origin);
    const appServer = await createPushServer();
    const result = await sendTest(user.id, supabase, appServer);
    return json(result, result.ok ? 200 : 502, origin);
  } catch (error) {
    console.error("Push request failed:", error instanceof Error ? error.message : "unknown error");
    return json({ error: error instanceof Error ? error.message : "Push request failed" }, 500, origin);
  }
});
