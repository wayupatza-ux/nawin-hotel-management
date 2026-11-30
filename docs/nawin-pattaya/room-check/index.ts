// public-nawin-pattaya-room-check — room readiness checklist for The Nawin Pattaya
// GET  ?k=            -> { success, rooms, checks, photos:[{id,room_no,item_key,url,uploaded_by,created_at}] }
// POST {k, room_no, checked_by, items:[{key,status,note}]} -> { success, checks }
// POST {k, action:"photo_add", room_no, item_key, by, data:<base64 jpeg/png/webp>} -> { success, photo }
// POST {k, action:"photo_delete", id} -> { success }
// Token: same staff link as the bed board (check_antai_beds_token / Vault antai_beds_token)
// Photos (added 2026-11-30): private bucket room-check-photos, table nawin_pattaya_room_check_photos.
// The page shrinks images to ≤1600px JPEG before upload; server caps at 3 MB and 6 photos per item.
import { createClient } from "jsr:@supabase/supabase-js@2";

const ITEM_KEYS = new Set([
  "bed", "ac", "tv", "fridge", "furniture", "curtain", "light", "lamp", "socket", "floor", "door", "wall", "clean_room",
  "heater", "shower", "toilet", "bidet", "sink", "drain", "grout", "bathtub", "clean_bath",
]);
const STATUSES = new Set(["ok", "issue", "na"]);
const BUCKET = "room-check-photos";
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_PER_ITEM = 6;
const URL_TTL = 60 * 60 * 24; // signed photo links valid 24h (page reloads refresh them)
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

function sniff(b: Uint8Array): [string, string] | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ["image/jpeg", "jpg"];
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ["image/png", "png"];
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return ["image/webp", "webp"];
  return null;
}

// deno-lint-ignore no-explicit-any
async function withUrls(sb: any, rows: any[]) {
  if (!rows.length) return [];
  const { data } = await sb.storage.from(BUCKET).createSignedUrls(rows.map((r) => r.path), URL_TTL);
  const m = new Map((data ?? []).map((d: any) => [d.path, d.signedUrl]));
  return rows.map(({ path, ...r }) => ({ ...r, url: m.get(path) ?? null }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  // deno-lint-ignore no-explicit-any
  let body: any = {};
  let k = new URL(req.url).searchParams.get("k") ?? "";
  if (req.method === "POST") {
    try { body = await req.json(); } catch { return json({ success: false, error: "bad json" }, 400); }
    k = String(body.k ?? "");
  }
  const { data: ok, error: tErr } = await sb.rpc("check_antai_beds_token", { t: k });
  if (tErr) return json({ success: false, error: tErr.message }, 500);
  if (!ok) return json({ success: false, error: "unauthorized" }, 401);

  if (req.method === "GET") {
    const [r, c, p] = await Promise.all([
      sb.from("antai_room_beds").select("room_no,floor,room_type,has_bathtub,base_35,base_5,base_6,mat_35,mat_5,mat_6,checked,note,sort")
        .not("room_type", "in", "(Stock,Spa)").order("sort"),
      sb.from("nawin_pattaya_room_checks").select("*"),
      sb.from("nawin_pattaya_room_check_photos").select("id,room_no,item_key,path,uploaded_by,created_at").order("created_at"),
    ]);
    if (r.error || c.error || p.error) return json({ success: false, error: (r.error || c.error || p.error)!.message }, 500);
    return json({ success: true, rooms: r.data, checks: c.data, photos: await withUrls(sb, p.data ?? []) });
  }

  if (req.method !== "POST") return json({ success: false, error: "method" }, 405);

  if (body.action === "photo_delete") {
    const id = String(body.id ?? "");
    const { data: row } = await sb.from("nawin_pattaya_room_check_photos").select("id,path").eq("id", id).maybeSingle();
    if (!row) return json({ success: false, error: "ไม่พบรูป" }, 404);
    await sb.storage.from(BUCKET).remove([row.path]);
    const del = await sb.from("nawin_pattaya_room_check_photos").delete().eq("id", id);
    if (del.error) return json({ success: false, error: del.error.message }, 500);
    return json({ success: true });
  }

  const room_no = String(body.room_no ?? "");
  const { data: room } = await sb.from("antai_room_beds").select("room_no").eq("room_no", room_no).maybeSingle();
  if (!room) return json({ success: false, error: "ไม่พบห้อง" }, 400);

  if (body.action === "photo_add") {
    const item_key = String(body.item_key ?? "");
    if (!ITEM_KEYS.has(item_key)) return json({ success: false, error: `รายการไม่ถูกต้อง: ${item_key}` }, 400);
    let bytes: Uint8Array;
    try {
      const b64 = String(body.data ?? "").replace(/^data:[^,]*,/, "");
      bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    } catch { return json({ success: false, error: "ไฟล์รูปเสีย" }, 400); }
    if (!bytes.length || bytes.length > MAX_BYTES) return json({ success: false, error: "รูปใหญ่เกิน 3 MB" }, 400);
    const kind = sniff(bytes);
    if (!kind) return json({ success: false, error: "รองรับเฉพาะรูป JPG / PNG / WEBP" }, 400);
    const { count } = await sb.from("nawin_pattaya_room_check_photos").select("id", { count: "exact", head: true })
      .eq("room_no", room_no).eq("item_key", item_key);
    if ((count ?? 0) >= MAX_PER_ITEM) return json({ success: false, error: `รายการนี้มีรูปครบ ${MAX_PER_ITEM} รูปแล้ว ลบรูปเก่าก่อน` }, 400);
    const path = `${room_no.replace(/[^\w-]/g, "_")}/${item_key}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${kind[1]}`;
    const up = await sb.storage.from(BUCKET).upload(path, bytes, { contentType: kind[0], upsert: false });
    if (up.error) return json({ success: false, error: up.error.message }, 500);
    const by = body.by ? String(body.by).slice(0, 60) : null;
    const ins = await sb.from("nawin_pattaya_room_check_photos")
      .insert({ room_no, item_key, path, bytes: bytes.length, uploaded_by: by })
      .select("id,room_no,item_key,path,uploaded_by,created_at").single();
    if (ins.error) { await sb.storage.from(BUCKET).remove([path]); return json({ success: false, error: ins.error.message }, 500); }
    const [photo] = await withUrls(sb, [ins.data]);
    return json({ success: true, photo });
  }

  // default: save checklist answers
  const who = body.checked_by ? String(body.checked_by).slice(0, 60) : null;
  const items = Array.isArray(body.items) ? body.items : [];
  const now = new Date().toISOString();
  const rows = [];
  for (const it of items) {
    const key = String(it?.key ?? ""), status = String(it?.status ?? "");
    if (!ITEM_KEYS.has(key) || !STATUSES.has(status)) return json({ success: false, error: `รายการไม่ถูกต้อง: ${key}` }, 400);
    const note = it?.note ? String(it.note).slice(0, 500) : null;
    if (status === "issue" && !note) return json({ success: false, error: `กรุณาใส่รายละเอียดปัญหา (${key})` }, 400);
    rows.push({ room_no, item_key: key, status, note, checked_by: who, checked_at: now });
  }
  if (!rows.length) return json({ success: false, error: "ไม่มีรายการ" }, 400);
  // upsert every submitted item (re-confirming refreshes checked_at); log only real changes
  const { data: prev } = await sb.from("nawin_pattaya_room_checks").select("item_key,status,note").eq("room_no", room_no);
  // deno-lint-ignore no-explicit-any
  const pm = new Map((prev ?? []).map((p: any) => [p.item_key, p]));
  // deno-lint-ignore no-explicit-any
  const changed = rows.filter((r) => { const p: any = pm.get(r.item_key); return !p || p.status !== r.status || (p.note ?? null) !== r.note; });
  const up = await sb.from("nawin_pattaya_room_checks").upsert(rows);
  if (up.error) return json({ success: false, error: up.error.message }, 500);
  if (changed.length) await sb.from("nawin_pattaya_room_check_log").insert(changed);
  const { data: checks } = await sb.from("nawin_pattaya_room_checks").select("*").eq("room_no", room_no);
  return json({ success: true, checks, changed: changed.length });
});
