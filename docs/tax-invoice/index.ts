// public-hotel-tax-invoice — called from the staff tax-invoice web page
// (nawingroup.com/tax-invoice/?k=<per-staff-token>).
//
// Auth model matches public-hotel-cash-log: hotel_staff.access_token IS the
// identity, no client-supplied staff id trusted. Server recomputes VAT/totals
// from the line items (never trusts client-computed money amounts) and
// reserves the invoice number atomically via next_tax_invoice_number().
//
// 2026-12-11: multi-property. The staff member's hotel_staff.property decides
// the running series — donmueang -> NV-YYYY-nnn, pattaya -> NP-YYYY-nnn — and
// is stored on the invoice row. The page picks the seller header from the
// same property (via public-hotel-checkin ?action=me).
//
// 2026-12-24: part-time staff. The Pattaya shared part-time link token (Vault
// `nawin_pattaya_parttime_token`, same one used by the shift-close page) is
// accepted too: property = pattaya, issuer must type first + last name on
// every invoice (issued_by_name, issued_by_parttime = true, no staff id).
// POST {k, action:"me"} tells the page who the caller is.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const SERIES: Record<string, string> = { donmueang: "NV", pattaya: "NP" };

function jsonRes(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

async function resolveStaffByToken(token: string | null) {
  if (!token) return null;
  const { data, error } = await admin
    .from("hotel_staff")
    .select("id, name, role, property")
    .eq("access_token", token)
    .eq("active", true)
    .maybeSingle();
  if (error || !data) return null;
  return { ...data, parttime: false };
}

async function resolveCaller(token: string | null) {
  const staff = await resolveStaffByToken(token);
  if (staff) return staff;
  if (!token) return null;
  const { data: ok } = await admin.rpc("check_nawin_pattaya_parttime_token", { t: token });
  if (ok !== true) return null;
  return { id: null, name: null, role: "parttime", property: "pattaya", parttime: true };
}

function cleanName(v: unknown): string {
  return typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, 120) : "";
}

function todayBangkokStr(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
}

type Item = { desc: string; qty: number; rate: number };

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }

  // deno-lint-ignore no-explicit-any
  let payload: Record<string, any>;
  try {
    payload = await req.json();
  } catch {
    return jsonRes({ success: false, error: "invalid JSON" }, 400);
  }

  const staff = await resolveCaller(payload.k);
  if (!staff) {
    return jsonRes({ success: false, error: "invalid or expired link" }, 401);
  }
  if (payload.action === "me") {
    return jsonRes({ success: true, staff: { name: staff.name, property: staff.property, parttime: staff.parttime } }, 200);
  }
  let issuerName = staff.name as string | null;
  if (staff.parttime) {
    const first = cleanName(payload.issuer_first_name);
    const last = cleanName(payload.issuer_last_name);
    if (first.length < 2 || last.length < 2) {
      return jsonRes({ success: false, error: "กรุณากรอกชื่อและนามสกุลจริงของผู้ออกใบกำกับ" }, 400);
    }
    issuerName = `${first} ${last}`;
  }
  const property = staff.property || "donmueang";
  const prefix = SERIES[property];
  if (!prefix) {
    return jsonRes({ success: false, error: "unknown property for this staff" }, 400);
  }

  const customerName = typeof payload.customer_name === "string" ? payload.customer_name.trim() : "";
  if (!customerName) {
    return jsonRes({ success: false, error: "กรุณากรอกชื่อลูกค้า" }, 400);
  }

  const items: Item[] = Array.isArray(payload.items) ? payload.items : [];
  if (items.length === 0) {
    return jsonRes({ success: false, error: "กรุณาใส่รายการอย่างน้อย 1 รายการ" }, 400);
  }
  for (const it of items) {
    if (typeof it.desc !== "string" || !it.desc.trim()) {
      return jsonRes({ success: false, error: "รายการต้องมีคำอธิบาย" }, 400);
    }
    if (!Number.isFinite(Number(it.qty)) || Number(it.qty) <= 0) {
      return jsonRes({ success: false, error: "จำนวนต้องมากกว่า 0" }, 400);
    }
    if (!Number.isFinite(Number(it.rate)) || Number(it.rate) < 0) {
      return jsonRes({ success: false, error: "ราคาต้องไม่ติดลบ" }, 400);
    }
  }

  const vatMode = payload.vat_mode;
  if (!["none", "add", "included"].includes(vatMode)) {
    return jsonRes({ success: false, error: "invalid vat_mode" }, 400);
  }

  const lineTotal = round2(items.reduce((sum, it) => sum + Number(it.qty) * Number(it.rate), 0));

  let subtotal: number, vatAmount: number, grandTotal: number;
  if (vatMode === "add") {
    subtotal = lineTotal;
    vatAmount = round2(subtotal * 0.07);
    grandTotal = round2(subtotal + vatAmount);
  } else if (vatMode === "included") {
    grandTotal = lineTotal;
    subtotal = round2(grandTotal / 1.07);
    vatAmount = round2(grandTotal - subtotal);
  } else {
    subtotal = lineTotal;
    vatAmount = 0;
    grandTotal = subtotal;
  }

  const { data: invoiceNo, error: seqErr } = await admin.rpc("next_tax_invoice_number", {
    p_business: "hotel",
    p_prefix: prefix,
  });
  if (seqErr || !invoiceNo) {
    return jsonRes({ success: false, error: seqErr?.message ?? "could not reserve invoice number" }, 500);
  }

  const { data: row, error: insErr } = await admin
    .from("hotel_tax_invoices")
    .insert({
      invoice_no: invoiceNo,
      business: "hotel",
      property,
      issue_date: todayBangkokStr(),
      customer_name: customerName,
      customer_address: typeof payload.customer_address === "string" ? payload.customer_address.trim() || null : null,
      customer_tax_id: typeof payload.customer_tax_id === "string" ? payload.customer_tax_id.trim() || null : null,
      customer_branch: typeof payload.customer_branch === "string" ? payload.customer_branch.trim() || null : null,
      items,
      vat_mode: vatMode,
      subtotal,
      vat_amount: vatAmount,
      grand_total: grandTotal,
      issued_by_staff_id: staff.id,
      issued_by_name: issuerName,
      issued_by_parttime: staff.parttime,
    })
    .select("invoice_no, issue_date, subtotal, vat_amount, grand_total, property, issued_by_name")
    .single();

  if (insErr || !row) {
    return jsonRes({ success: false, error: insErr?.message ?? "insert failed" }, 500);
  }

  return jsonRes({ success: true, ...row }, 200);
});
