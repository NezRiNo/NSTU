import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ ok: false, error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const ocrUrl = (Deno.env.get("OCR_SERVICE_URL") || "").replace(/\/+$/, "");
    const ocrToken = Deno.env.get("OCR_SERVICE_TOKEN") || "";
    if (!supabaseUrl || !anonKey || !serviceKey) return reply({ ok: false, error: "Supabase server configuration is incomplete" }, 500);
    if (!ocrUrl || !ocrToken) return reply({ ok: false, error: "Бесплатный OCR-сервис ещё не размещён. Нужно настроить OCR_SERVICE_URL и OCR_SERVICE_TOKEN в Supabase Secrets." }, 503);

    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "");
    if (!jwt) return reply({ ok: false, error: "Требуется вход в аккаунт" }, 401);

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: "Bearer " + jwt } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser(jwt);
    if (userError || !userData.user) return reply({ ok: false, error: "Сессия недействительна" }, 401);
    const { data: isAdmin, error: adminError } = await userClient.rpc("is_admin");
    if (adminError || isAdmin !== true) return reply({ ok: false, error: "Распознавание доступно только администратору" }, 403);

    const body = await req.json();
    const lectureId = String(body.lecture_id || "");
    const pageNo = Number(body.page_no);
    if (!lectureId || !Number.isInteger(pageNo) || pageNo < 1 || pageNo > 100) {
      return reply({ ok: false, error: "Некорректная лекция или номер страницы" }, 400);
    }

    const adminClient = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: lecture, error: lectureError } = await adminClient
      .from("lectures").select("id, files").eq("id", lectureId).maybeSingle();
    if (lectureError || !lecture) return reply({ ok: false, error: "Лекция не найдена" }, 404);

    const photos = (Array.isArray(lecture.files) ? lecture.files : [])
      .filter((f: any) => f && !f.cover && typeof f.p === "string" && typeof f.t === "string" && f.t.startsWith("image/"));
    const photo = photos[pageNo - 1];
    if (!photo) return reply({ ok: false, error: "Фотография страницы не найдена" }, 404);

    const { data: imageBlob, error: storageError } = await adminClient.storage.from("homework").download(photo.p);
    if (storageError || !imageBlob) return reply({ ok: false, error: "Не удалось получить фотографию из хранилища" }, 502);
    if (imageBlob.size > 18 * 1024 * 1024) return reply({ ok: false, error: "Фотография превышает лимит 18 МБ" }, 413);

    const form = new FormData();
    form.append("file", imageBlob, "lecture-page-" + pageNo);
    const response = await fetch(ocrUrl + "/ocr", {
      method: "POST",
      headers: { Authorization: "Bearer " + ocrToken },
      body: form,
      signal: AbortSignal.timeout(180000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok !== true) {
      const message = typeof result.detail === "string" ? result.detail : "OCR-сервис вернул ошибку";
      return reply({ ok: false, error: message }, response.status >= 400 && response.status < 600 ? response.status : 502);
    }

    const row = {
      lecture_id: lectureId,
      page_no: pageNo,
      file_path: photo.p,
      recognized_text: String(result.text || ""),
      latex_blocks: Array.isArray(result.latex_blocks) ? result.latex_blocks : [],
      status: "completed",
      confidence: typeof result.confidence === "number" ? result.confidence : null,
      engine: String(result.engine || "PaddleOCR"),
      error: null,
      updated_at: new Date().toISOString(),
    };
    const { error: saveError } = await adminClient
      .from("lecture_pages").upsert(row, { onConflict: "lecture_id,page_no" });
    if (saveError) return reply({ ok: false, error: "Не удалось сохранить результат распознавания" }, 500);

    return reply({ ok: true, page_no: pageNo, confidence: row.confidence, engine: row.engine });
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError"
      ? "Превышено время ожидания OCR-сервиса"
      : "Внутренняя ошибка распознавания";
    return reply({ ok: false, error: message }, 500);
  }
});