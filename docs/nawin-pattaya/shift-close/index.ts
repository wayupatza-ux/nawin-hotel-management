// public-nawin-pattaya-shift-close — called from the reception shift-close page
// (nawingroup.com/nawin-pattaya-shift-close/?k=<per-staff-token>).
//
// Same auth model as public-hotel-checkin: hotel_staff.access_token IS the
// identity. Only staff with property='pattaya' (or role='owner') may use it.
// Money is written ONLY to nawin_pattaya_shift_close — never to
// public.transactions, whose business='hotel' rows are the Donmueang P&L.
//
// Part-time staff (no hotel_staff row) use ONE shared link whose token is the
// Vault secret `nawin_pattaya_parttime_token`; they must type first + last
// name and shift times on every close (staff_name, is_parttime=true).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonRes(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

async function resolveStaff(token: string | null) {
  if (!token) return null;
  const { data } = await admin
    .from("hotel_staff")
    .select("id, name, role, property, shift_start_time, shift_end_time")
    .eq("access_token", token)
    .eq("active", true)
    .maybeSingle();
  if (!data) return null;
  if (data.property !== "pattaya" && data.role !== "owner") return null;
  return data;
}

// Returns a regular staff row, a part-time pseudo-staff, or null.
async function resolveCaller(token: string | null) {
  const staff = await resolveStaff(token);
  if (staff) return { ...staff, parttime: false };
  if (!token) return null;
  const { data: ok } = await admin.rpc("check_nawin_pattaya_parttime_token", { t: token });
  if (ok !== true) return null;
  return { id: null, name: null, role: "parttime", property: "pattaya", shift_start_time: null, shift_end_time: null, parttime: true };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function bkkDateStr(d = new Date()): string {
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
}

// Allowed: from (start of this month, or yesterday if earlier) through today.
// A 12:00–24:00 shift closed at 00:10 on the 1st still belongs to the last day
// of the previous month, hence the "yesterday" allowance.
function isAllowedDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const t = new Date(dateStr + "T00:00:00Z").getTime();
  const todayStr = bkkDateStr();
  const today = new Date(todayStr + "T00:00:00Z").getTime();
  const monthStart = new Date(todayStr.slice(0, 8) + "01T00:00:00Z").getTime();
  const floor = Math.min(monthStart, today - 86400000);
  return !isNaN(t) && t >= floor && t <= today;
}

const MONEY_FIELDS = [
  "cash_room", "transfer_room", "card_room", "other_cash", "other_transfer",
  "deposit_in", "deposit_out", "cash_expense", "opening_float",
  "cash_counted", "cash_remitted",
] as const;
const COUNT_FIELDS = ["rooms_occupied", "checkins", "checkouts"] as const;
const TEXT_FIELDS = ["other_note", "cash_expense_note", "handover_to", "handover_note"] as const;

const LIST_COLS =
  "id, shift_date, shift_start, shift_end, cash_room, transfer_room, card_room, other_cash, other_transfer, deposit_in, deposit_out, cash_expense, opening_float, cash_counted, expected_cash, cash_diff, cash_remitted, cash_left, rooms_occupied, checkins, checkouts, handover_to, handover_note, other_note, cash_expense_note, is_backdated, created_at, staff_name, is_parttime, hotel_staff(name)";

async function recentCloses(limit = 10) {
  const { data } = await admin
    .from("nawin_pattaya_shift_close")
    .select(LIST_COLS)
    .order("created_at", { ascending: false })
    .limit(limit);
  return data ?? [];
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);

  if (req.method === "GET") {
    const staff = await resolveCaller(url.searchParams.get("k"));
    if (!staff) return jsonRes({ success: false, error: "invalid or expired link" }, 401);
    const recent = await recentCloses(10);
    // Next shift's opening float = cash the previous close left in the drawer.
    const suggested_float = recent.length ? Number(recent[0].cash_left ?? 0) : 0;
    return jsonRes({ success: true, staff, recent, suggested_float, today: bkkDateStr() }, 200);
  }

  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });

  // deno-lint-ignore no-explicit-any
  let p: Record<string, any>;
  try { p = await req.json(); } catch { return jsonRes({ success: false, error: "invalid JSON" }, 400); }

  const staff = await resolveCaller(p.k);
  if (!staff) return jsonRes({ success: false, error: "invalid or expired link" }, 401);

  const shiftDate = typeof p.shift_date === "string" ? p.shift_date : bkkDateStr();
  if (!isAllowedDate(shiftDate)) {
    return jsonRes({ success: false, error: "เลือกวันที่ได้ตั้งแต่ต้นเดือน (หรือเมื่อวาน) ถึงวันนี้เท่านั้น" }, 400);
  }

  // deno-lint-ignore no-explicit-any
  const row: Record<string, any> = {
    staff_id: staff.id,
    shift_date: shiftDate,
    shift_start: staff.shift_start_time,
    shift_end: staff.shift_end_time,
    is_backdated: shiftDate !== bkkDateStr(),
    is_parttime: staff.parttime,
  };

  if (staff.parttime) {
    const first = typeof p.first_name === "string" ? p.first_name.trim().replace(/\s+/g, " ") : "";
    const last = typeof p.last_name === "string" ? p.last_name.trim().replace(/\s+/g, " ") : "";
    if (first.length < 2 || last.length < 2) {
      return jsonRes({ success: false, error: "กรุณากรอกชื่อและนามสกุลจริง" }, 400);
    }
    row.staff_name = `${first} ${last}`.slice(0, 120);
    if (!TIME_RE.test(p.shift_start ?? "") || !TIME_RE.test(p.shift_end ?? "")) {
      return jsonRes({ success: false, error: "กรุณากรอกเวลาเข้า-ออกกะ" }, 400);
    }
    row.shift_start = p.shift_start;
    row.shift_end = p.shift_end;
  }

  for (const f of MONEY_FIELDS) {
    const v = p[f] === "" || p[f] == null ? 0 : Number(p[f]);
    if (!Number.isFinite(v) || v < 0 || v > 10_000_000) {
      return jsonRes({ success: false, error: `จำนวนเงินไม่ถูกต้อง (${f})` }, 400);
    }
    row[f] = Math.round(v * 100) / 100;
  }
  if (p.cash_counted === "" || p.cash_counted == null) {
    return jsonRes({ success: false, error: "กรุณานับเงินสดในลิ้นชักแล้วกรอกช่อง 'เงินสดนับได้จริง'" }, 400);
  }
  if (row.cash_remitted > row.cash_counted) {
    return jsonRes({ success: false, error: "เงินที่นำส่งมากกว่าเงินสดที่นับได้" }, 400);
  }
  for (const f of COUNT_FIELDS) {
    if (p[f] === "" || p[f] == null) { row[f] = null; continue; }
    const v = Number(p[f]);
    if (!Number.isInteger(v) || v < 0 || v > 1000) {
      return jsonRes({ success: false, error: `ตัวเลขไม่ถูกต้อง (${f})` }, 400);
    }
    row[f] = v;
  }
  for (const f of TEXT_FIELDS) {
    row[f] = typeof p[f] === "string" && p[f].trim() ? p[f].trim().slice(0, 1000) : null;
  }
  if (row.cash_expense > 0 && !row.cash_expense_note) {
    return jsonRes({ success: false, error: "มีค่าใช้จ่ายจากลิ้นชัก กรุณาระบุว่าจ่ายค่าอะไร" }, 400);
  }

  const { data, error } = await admin
    .from("nawin_pattaya_shift_close")
    .insert(row)
    .select(LIST_COLS)
    .single();
  if (error) return jsonRes({ success: false, error: error.message }, 500);

  return jsonRes({ success: true, record: data }, 200);
});
