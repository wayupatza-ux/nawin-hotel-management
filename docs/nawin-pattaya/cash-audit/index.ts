// public-nawin-pattaya-cash-audit — read-only Pattaya cash audit for the
// Donmueang reviewer (กระต่าย) and the owner.
// Page: nawingroup.com/nawin-pattaya-cash-audit/?k=<per-staff-token>
//
// Auth:
//   * GET/POST with ?k / body.k = hotel_staff.access_token where active AND
//     can_audit_pattaya_cash = true.
//   * POST with header x-internal-secret (Vault internal_functions_secret) and
//     body {"summary": true} → same data, for the Hermes 09:00 Telegram brief.
//
// Reviewers can NEVER change shift-close numbers. They can only append events
// to nawin_pattaya_cash_audit_events: remit_received / remit_not_received /
// note. The latest remit_* event per close is its current status.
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

let cachedInternalSecret: string | null = null;
async function getInternalSecret(): Promise<string | null> {
  if (cachedInternalSecret) return cachedInternalSecret;
  const { data, error } = await admin.rpc("get_secret", { p_name: "internal_functions_secret" });
  if (error || !data) return null;
  cachedInternalSecret = data as string;
  return cachedInternalSecret;
}

async function resolveReviewer(token: string | null) {
  if (!token) return null;
  const { data } = await admin
    .from("hotel_staff")
    .select("id, name, role")
    .eq("access_token", token)
    .eq("active", true)
    .eq("can_audit_pattaya_cash", true)
    .maybeSingle();
  return data ?? null;
}

const COLS =
  "id, shift_date, shift_start, shift_end, opening_float, cash_room, transfer_room, card_room, other_cash, other_transfer, other_note, deposit_in, deposit_out, cash_expense, cash_expense_note, expected_cash, cash_counted, cash_diff, cash_remitted, cash_left, handover_to, handover_note, is_backdated, created_at, staff_name, is_parttime, hotel_staff(name)";

const n = (v: unknown) => Number(v ?? 0);

// Absolute shift start/end in ms (Bangkok wall time treated as UTC — only
// differences matter). End ≤ start means the shift crosses midnight.
function shiftSpan(r: { shift_date: string; shift_start: string | null; shift_end: string | null }) {
  const day = new Date(r.shift_date + "T00:00:00Z").getTime();
  const toMs = (t: string | null) => {
    if (!t) return null;
    const [h, m] = t.split(":").map(Number);
    return (h * 60 + m) * 60000;
  };
  const s = toMs(r.shift_start);
  const e = toMs(r.shift_end);
  const start = day + (s ?? 0);
  let end = day + (e ?? (s ?? 0) + 12 * 3600000);
  if (end <= start) end += 86400000;
  return { start, end };
}

function fmtSpan(ms: number) {
  const d = new Date(ms);
  return d.toISOString().slice(0, 16).replace("T", " ");
}

async function buildReport() {
  const { data: rows, error } = await admin
    .from("nawin_pattaya_shift_close")
    .select(COLS)
    .order("shift_date", { ascending: true })
    .order("shift_start", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);

  const { data: evs } = await admin
    .from("nawin_pattaya_cash_audit_events")
    .select("id, shift_close_id, kind, note, created_at, hotel_staff(name)")
    .order("created_at", { ascending: true });

  // deno-lint-ignore no-explicit-any
  const byClose = new Map<string, any[]>();
  for (const e of evs ?? []) {
    if (!byClose.has(e.shift_close_id)) byClose.set(e.shift_close_id, []);
    byClose.get(e.shift_close_id)!.push(e);
  }

  // deno-lint-ignore no-explicit-any
  const shifts: any[] = [];
  // deno-lint-ignore no-explicit-any
  const issues: any[] = [];
  let prev: (typeof shifts)[number] | null = null;

  for (const r of rows ?? []) {
    // deno-lint-ignore no-explicit-any
    const rr = r as any;
    const who = rr.staff_name || rr.hotel_staff?.name || "-";
    const span = shiftSpan(rr);
    const events = byClose.get(rr.id) ?? [];
    const lastRemit = [...events].reverse().find((e) => e.kind !== "note");
    const flags: string[] = [];

    if (n(rr.cash_diff) !== 0) {
      flags.push(n(rr.cash_diff) < 0 ? `เงินขาด ${-n(rr.cash_diff)}` : `เงินเกิน ${n(rr.cash_diff)}`);
      issues.push({ type: "diff", shift_close_id: rr.id, shift_date: rr.shift_date, who, amount: n(rr.cash_diff) });
    }
    if (prev) {
      const gapMs = span.start - prev._span.end;
      if (gapMs > 3 * 3600000) {
        issues.push({
          type: "missing",
          shift_date: rr.shift_date,
          from: fmtSpan(prev._span.end),
          to: fmtSpan(span.start),
          who: null,
        });
      }
      const carried = n(prev.cash_left);
      const opened = n(rr.opening_float);
      if (Math.abs(carried - opened) > 0.009) {
        flags.push(`ยอดยกมาไม่ตรง (กะก่อนเหลือ ${carried})`);
        issues.push({
          type: "chain",
          shift_close_id: rr.id,
          shift_date: rr.shift_date,
          who,
          prev_who: prev.who,
          prev_left: carried,
          opened,
          amount: opened - carried,
        });
      }
    }
    if (n(rr.cash_remitted) > 0 && lastRemit?.kind !== "remit_received") {
      issues.push({
        type: lastRemit?.kind === "remit_not_received" ? "remit_missing" : "remit_unconfirmed",
        shift_close_id: rr.id,
        shift_date: rr.shift_date,
        who,
        amount: n(rr.cash_remitted),
      });
    }

    const s = {
      ...rr,
      who,
      flags,
      events,
      remit_status: n(rr.cash_remitted) > 0 ? (lastRemit?.kind ?? "pending") : null,
      _span: span,
    };
    shifts.push(s);
    prev = s;
  }

  const last = shifts[shifts.length - 1] ?? null;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
  // No close since the last one for longer than one whole shift + 3h
  // (the shift after it may still be running, so don't flag that one).
  const nowWall = Date.now() + 7 * 3600000;
  if (last && nowWall - last._span.end > 15 * 3600000) {
    issues.push({ type: "missing", shift_date: today, from: fmtSpan(last._span.end), to: "ตอนนี้", who: null });
  }

  const remitted_total = shifts.reduce((a, s) => a + n(s.cash_remitted), 0);
  const remitted_confirmed = shifts
    .filter((s) => s.remit_status === "remit_received")
    .reduce((a, s) => a + n(s.cash_remitted), 0);
  const expense_total = shifts.reduce((a, s) => a + n(s.cash_expense), 0);

  for (const s of shifts) delete s._span;
  return {
    today,
    drawer_now: last ? n(last.cash_left) : 0,
    last_close: last ? { shift_date: last.shift_date, shift_start: last.shift_start, shift_end: last.shift_end, who: last.who, created_at: last.created_at, handover_to: last.handover_to } : null,
    remitted_total,
    remitted_confirmed,
    expense_total,
    shifts: shifts.reverse(), // newest first for the page
    issues,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);

  try {
    if (req.method === "GET") {
      const me = await resolveReviewer(url.searchParams.get("k"));
      if (!me) return jsonRes({ success: false, error: "ลิงก์ไม่ถูกต้องหรือหมดสิทธิ์แล้ว" }, 401);
      return jsonRes({ success: true, me: { name: me.name }, ...(await buildReport()) }, 200);
    }
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });

    // deno-lint-ignore no-explicit-any
    let p: Record<string, any>;
    try { p = await req.json(); } catch { return jsonRes({ success: false, error: "invalid JSON" }, 400); }

    const provided = req.headers.get("x-internal-secret");
    if (provided) {
      const expected = await getInternalSecret();
      if (!expected || provided !== expected) return new Response("Unauthorized", { status: 401 });
      return jsonRes({ success: true, ...(await buildReport()) }, 200);
    }

    const me = await resolveReviewer(p.k);
    if (!me) return jsonRes({ success: false, error: "ลิงก์ไม่ถูกต้องหรือหมดสิทธิ์แล้ว" }, 401);

    const kind = p.kind;
    if (!["remit_received", "remit_not_received", "note"].includes(kind)) {
      return jsonRes({ success: false, error: "invalid kind" }, 400);
    }
    if (typeof p.shift_close_id !== "string" || !/^[0-9a-f-]{36}$/.test(p.shift_close_id)) {
      return jsonRes({ success: false, error: "invalid shift_close_id" }, 400);
    }
    const note = typeof p.note === "string" && p.note.trim() ? p.note.trim().slice(0, 1000) : null;
    if (kind === "note" && !note) return jsonRes({ success: false, error: "กรุณาพิมพ์หมายเหตุ" }, 400);

    const { data: close } = await admin
      .from("nawin_pattaya_shift_close")
      .select("id, cash_remitted")
      .eq("id", p.shift_close_id)
      .maybeSingle();
    if (!close) return jsonRes({ success: false, error: "ไม่พบกะนี้" }, 404);
    if (kind !== "note" && !(Number(close.cash_remitted) > 0)) {
      return jsonRes({ success: false, error: "กะนี้ไม่มียอดนำส่ง" }, 400);
    }

    const { error } = await admin
      .from("nawin_pattaya_cash_audit_events")
      .insert({ shift_close_id: close.id, kind, note, staff_id: me.id });
    if (error) return jsonRes({ success: false, error: error.message }, 500);

    return jsonRes({ success: true, me: { name: me.name }, ...(await buildReport()) }, 200);
  } catch (e) {
    return jsonRes({ success: false, error: String((e as Error).message ?? e) }, 500);
  }
});
