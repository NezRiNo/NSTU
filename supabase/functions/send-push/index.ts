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

async function sendTaskAnnouncement(admin: ReturnType<typeof createClient>, appServer: ApplicationServer, taskId: string) {
  const { data: task, error: taskError } = await admin.from("tasks")
    .select("id,title,subject_id,draft,publish_at,deleted_at,archived,created_at")
    .eq("id", taskId).maybeSingle();
  if (taskError) throw new Error("Could not load the task for notification");
  if (!task || task.draft || task.deleted_at || task.archived) return { ok: true, sent: 0, skipped: 0, reason: "not_publishable" };
  if (task.publish_at && new Date(task.publish_at).getTime() > Date.now()) return { ok: true, sent: 0, skipped: 0, reason: "scheduled" };

  const [{ data: subscriptions, error: subsError }, { data: prefs, error: prefsError }] = await Promise.all([
    admin.from("push_subscriptions").select("id,user_id,endpoint,p256dh,auth"),
    admin.from("push_preferences").select("user_id,preferences"),
  ]);
  if (subsError) throw new Error("Could not load push devices");
  if (prefsError) throw new Error("Could not load notification preferences");
  const { data: subject } = task.subject_id
    ? await admin.from("subjects").select("name").eq("id", task.subject_id).maybeSingle()
    : { data: null };
  const prefMap = new Map((prefs || []).map((p: {user_id:string;preferences:Record<string,unknown>}) => [p.user_id, p.preferences || {}]));
  const devicesByUser = new Map<string, Array<{id:string;endpoint:string;p256dh:string;auth:string}>>();
  for (const row of subscriptions || []) {
    const list = devicesByUser.get(row.user_id) || [];
    list.push(row);
    devicesByUser.set(row.user_id, list);
  }
  let sent = 0, skipped = 0, failed = 0;
  for (const [userId, userDevices] of devicesByUser) {
    const pref = prefMap.get(userId) || {};
    if (pref.new_tasks === false) { skipped++; continue; }
    const { data: claim, error: claimError } = await admin.from("push_task_delivery_log")
      .insert({ user_id: userId, task_id: task.id }).select("id").maybeSingle();
    if (claimError || !claim) { skipped++; continue; }
    const payload = JSON.stringify({
      title: "НГТУ+ · Новое задание",
      body: (subject?.name ? subject.name + ": " : "") + task.title,
      data: { url: "./" },
      tag: "nstu-task-" + task.id,
    });
    const result = await sendToRows(appServer, userDevices, payload, admin);
    if (result.sent > 0) sent += result.sent;
    else {
      failed += result.failed || 1;
      await admin.from("push_task_delivery_log").delete().eq("id", claim.id);
    }
  }
  return { ok: true, sent, skipped, failed };
}

async function sendRecentTaskAnnouncements(admin: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  const { data: tasks, error } = await admin.from("tasks")
    .select("id,created_at,publish_at")
    .eq("draft", false).eq("archived", false).is("deleted_at", null)
    .or("created_at.gte." + since + ",publish_at.gte." + since)
    .or("publish_at.is.null,publish_at.lte." + now)
    .order("created_at", { ascending: true });
  if (error) throw new Error("Could not load recently published tasks");
  let sent = 0, skipped = 0, failed = 0, processed = 0;
  for (const task of tasks || []) {
    const result = await sendTaskAnnouncement(admin, appServer, task.id);
    processed++;
    sent += result.sent || 0;
    skipped += result.skipped || 0;
    failed += result.failed || 0;
  }
  return { tasks: processed, sent, skipped, failed };
}


async function sendPreferenceNotification(
  admin: ReturnType<typeof createClient>,
  appServer: ApplicationServer,
  args: { sourceType: "task" | "event"; sourceId: string; notificationType: string; preferenceKey: string; eventKey: string; title: string; body: string },
) {
  const [{ data: subscriptions, error: subsError }, { data: prefs, error: prefsError }] = await Promise.all([
    admin.from("push_subscriptions").select("id,user_id,endpoint,p256dh,auth"),
    admin.from("push_preferences").select("user_id,preferences"),
  ]);
  if (subsError) throw new Error("Could not load push devices");
  if (prefsError) throw new Error("Could not load notification preferences");
  const prefMap = new Map((prefs || []).map((p: {user_id:string;preferences:Record<string,unknown>}) => [p.user_id, p.preferences || {}]));
  const devicesByUser = new Map<string, Array<{id:string;endpoint:string;p256dh:string;auth:string}>>();
  for (const row of subscriptions || []) {
    const list = devicesByUser.get(row.user_id) || [];
    list.push(row);
    devicesByUser.set(row.user_id, list);
  }
  const defaultOff = new Set(["deadline_3h", "event_3h"]);
  let sent = 0, skipped = 0, failed = 0;
  for (const [userId, userDevices] of devicesByUser) {
    const pref = prefMap.get(userId) || {};
    const enabled = typeof pref[args.preferenceKey] === "boolean"
      ? pref[args.preferenceKey] as boolean
      : !defaultOff.has(args.preferenceKey);
    if (!enabled) { skipped++; continue; }
    const { data: claim, error: claimError } = await admin.from("push_notification_delivery_log")
      .insert({
        user_id: userId,
        source_type: args.sourceType,
        source_id: args.sourceId,
        notification_type: args.notificationType,
        event_key: args.eventKey,
      }).select("id").maybeSingle();
    if (claimError || !claim) { skipped++; continue; }
    const payload = JSON.stringify({
      title: args.title,
      body: args.body,
      data: { url: "./" },
      tag: "nstu-" + args.notificationType + "-" + args.sourceId,
    });
    const result = await sendToRows(appServer, userDevices, payload, admin);
    if (result.sent > 0) sent += result.sent;
    else {
      failed += result.failed || 1;
      await admin.from("push_notification_delivery_log").delete().eq("id", claim.id);
    }
  }
  return { sent, skipped, failed };
}

async function sendTaskUpdate(admin: ReturnType<typeof createClient>, appServer: ApplicationServer, taskId: string, eventKey: string) {
  const { data: task, error } = await admin.from("tasks")
    .select("id,title,subject_id,draft,publish_at,deleted_at,archived").eq("id", taskId).maybeSingle();
  if (error) throw new Error("Could not load task update");
  if (!task || task.draft || task.deleted_at || task.archived || (task.publish_at && new Date(task.publish_at).getTime() > Date.now())) {
    return { ok: true, sent: 0, skipped: 0, reason: "not_publishable" };
  }
  let subjectName = "";
  if (task.subject_id) {
    const { data: subject } = await admin.from("subjects").select("name").eq("id", task.subject_id).maybeSingle();
    subjectName = subject?.name || "";
  }
  return {
    ok: true,
    ...(await sendPreferenceNotification(admin, appServer, {
      sourceType: "task",
      sourceId: task.id,
      notificationType: "task_updates",
      preferenceKey: "task_updates",
      eventKey,
      title: "НГТУ+ · Изменение задания",
      body: (subjectName ? subjectName + ": " : "") + task.title,
    })),
  };
}

async function sendEventAnnouncement(admin: ReturnType<typeof createClient>, appServer: ApplicationServer, eventId: string, eventKey: string) {
  const { data: event, error } = await admin.from("events")
    .select("id,title,kind,place,subject_id,draft,publish_at,deleted_at").eq("id", eventId).maybeSingle();
  if (error) throw new Error("Could not load event announcement");
  if (!event || event.draft || event.deleted_at || (event.publish_at && new Date(event.publish_at).getTime() > Date.now())) {
    return { ok: true, sent: 0, skipped: 0, reason: "not_publishable" };
  }
  const details = [event.kind, event.place].filter(Boolean).join(" · ");
  return {
    ok: true,
    ...(await sendPreferenceNotification(admin, appServer, {
      sourceType: "event",
      sourceId: event.id,
      notificationType: "announcements",
      preferenceKey: "announcements",
      eventKey,
      title: "НГТУ+ · Новая публикация",
      body: event.title + (details ? " · " + details : ""),
    })),
  };
}

async function sendTaskDeadlineReminders(admin: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const now = Date.now();
  const windows = [
    { hours: 24, type: "deadline_1d", label: "завтра" },
    { hours: 3, type: "deadline_3h", label: "через 3 часа" },
  ];
  let tasksSeen = 0, sent = 0, skipped = 0, failed = 0;
  for (const window of windows) {
    const center = now + window.hours * 60 * 60 * 1000;
    const from = new Date(center - 8 * 60 * 1000).toISOString();
    const to = new Date(center + 8 * 60 * 1000).toISOString();
    const { data: tasks, error } = await admin.from("tasks")
      .select("id,title,subject_id,due")
      .eq("draft", false).eq("archived", false).is("deleted_at", null)
      .gte("due", from).lt("due", to)
      .or("publish_at.is.null,publish_at.lte." + new Date(now).toISOString());
    if (error) throw new Error("Could not load task deadlines");
    for (const task of tasks || []) {
      tasksSeen++;
      let subjectName = "";
      if (task.subject_id) {
        const { data: subject } = await admin.from("subjects").select("name").eq("id", task.subject_id).maybeSingle();
        subjectName = subject?.name || "";
      }
      const result = await sendPreferenceNotification(admin, appServer, {
        sourceType: "task",
        sourceId: task.id,
        notificationType: window.type,
        preferenceKey: window.type,
        eventKey: new Date(task.due).toISOString(),
        title: "НГТУ+ · Скоро срок задания",
        body: (subjectName ? subjectName + ": " : "") + task.title + " — срок " + window.label + ".",
      });
      sent += result.sent; skipped += result.skipped; failed += result.failed;
    }
  }
  return { tasks: tasksSeen, sent, skipped, failed };
}

async function sendEventReminders(admin: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const now = Date.now();
  const windows = [
    { hours: 24, type: "event_1d", label: "завтра" },
    { hours: 3, type: "event_3h", label: "через 3 часа" },
  ];
  let eventsSeen = 0, sent = 0, skipped = 0, failed = 0;
  for (const window of windows) {
    const center = now + window.hours * 60 * 60 * 1000;
    const from = new Date(center - 8 * 60 * 1000).toISOString();
    const to = new Date(center + 8 * 60 * 1000).toISOString();
    const { data: events, error } = await admin.from("events")
      .select("id,title,kind,place,start_at")
      .eq("draft", false).is("deleted_at", null)
      .gte("start_at", from).lt("start_at", to)
      .or("publish_at.is.null,publish_at.lte." + new Date(now).toISOString());
    if (error) throw new Error("Could not load upcoming events");
    for (const event of events || []) {
      eventsSeen++;
      const result = await sendPreferenceNotification(admin, appServer, {
        sourceType: "event",
        sourceId: event.id,
        notificationType: window.type,
        preferenceKey: window.type,
        eventKey: new Date(event.start_at).toISOString(),
        title: "НГТУ+ · Скоро событие",
        body: event.title + " — " + window.label + (event.place ? ". " + event.place : ""),
      });
      sent += result.sent; skipped += result.skipped; failed += result.failed;
    }
  }
  return { events: eventsSeen, sent, skipped, failed };
}

async function sendRecentAnnouncements(admin: ReturnType<typeof createClient>, appServer: ApplicationServer) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  const { data: events, error } = await admin.from("events")
    .select("id,created_at,publish_at")
    .eq("draft", false).is("deleted_at", null)
    .or("created_at.gte." + since + ",publish_at.gte." + since)
    .or("publish_at.is.null,publish_at.lte." + now)
    .order("created_at", { ascending: true });
  if (error) throw new Error("Could not load recent announcements");
  let sent = 0, skipped = 0, failed = 0;
  for (const event of events || []) {
    const result = await sendEventAnnouncement(admin, appServer, event.id, "published:" + event.id);
    sent += result.sent || 0; skipped += result.skipped || 0; failed += result.failed || 0;
  }
  return { events: (events || []).length, sent, skipped, failed };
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
  const serviceRoleKey = Deno.env.get("NSTU_CRON_SECRET") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey) return json({ error: "Supabase is not configured" }, 500, origin);

  try {
    const isCron = !!serviceRoleKey && authHeader === "Bearer " + serviceRoleKey;
    if (isCron) {
      const admin = createClient(supabaseUrl, serviceRoleKey!, { auth: { persistSession: false, autoRefreshToken: false } });
      const body = await req.json().catch(() => ({}));
      if (body.mode !== "session_reminders") return json({ error: "Unsupported scheduled mode" }, 400, origin);
      const appServer = await createPushServer();
      const sessions = await sendSessionReminders(admin, appServer);
      const tasks = await sendRecentTaskAnnouncements(admin, appServer);
      const announcements = await sendRecentAnnouncements(admin, appServer);
      const deadlines = await sendTaskDeadlineReminders(admin, appServer);
      const events = await sendEventReminders(admin, appServer);
      return json({ ok: true, sessions, tasks, announcements, deadlines, events }, 200, origin);
    }

    const supabase = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return json({ error: "Invalid session" }, 401, origin);
    const body = await req.json().catch(() => ({}));
    if (body.mode === "register_device") {
      if (!serviceRoleKey) return json({ error: "Push registration service is not configured" }, 500, origin);
      const sub = body.subscription || {};
      if (typeof sub.endpoint !== "string" || !isKnownPushEndpoint(sub.endpoint)
        || typeof sub.p256dh !== "string" || !sub.p256dh
        || typeof sub.auth !== "string" || !sub.auth) {
        return json({ error: "Invalid device subscription" }, 400, origin);
      }
      const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const { error: saveError } = await admin.from("push_subscriptions").upsert({
        user_id: user.id, endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, updated_at: new Date().toISOString(),
      }, { onConflict: "endpoint" });
      if (saveError) throw new Error("Could not register this device");
      return json({ ok: true }, 200, origin);
    }
    const appServer = await createPushServer();
    if (["task_created", "task_updated", "event_published"].includes(body.mode)) {
      if (!serviceRoleKey) return json({ error: "Notification service is not configured" }, 500, origin);
      const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const { data: adminRow, error: adminError } = await admin.from("admins").select("user_id").eq("user_id", user.id).maybeSingle();
      if (adminError || !adminRow) return json({ error: "Forbidden" }, 403, origin);
      const idField = body.mode === "event_published" ? body.event_id : body.task_id;
      const recordId = typeof idField === "string" ? idField : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(recordId)) {
        return json({ error: "Invalid record id" }, 400, origin);
      }
      const eventKey = typeof body.event_key === "string" && body.event_key.length <= 120 ? body.event_key : crypto.randomUUID();
      if (body.mode === "task_created") return json(await sendTaskAnnouncement(admin, appServer, recordId), 200, origin);
      if (body.mode === "task_updated") return json(await sendTaskUpdate(admin, appServer, recordId, eventKey), 200, origin);
      return json(await sendEventAnnouncement(admin, appServer, recordId, eventKey), 200, origin);
    }
    if (body.mode !== "test") return json({ error: "Unsupported mode" }, 400, origin);
    const result = await sendTest(user.id, supabase, appServer);
    return json(result, result.ok ? 200 : 502, origin);
  } catch (error) {
    console.error("Push request failed:", error instanceof Error ? error.message : "unknown error");
    return json({ error: error instanceof Error ? error.message : "Push request failed" }, 500, origin);
  }
});
