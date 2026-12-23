/**
 * moneyLog — เทียบค่าเงิน "เดิม → ใหม่" แล้วบันทึกลงประวัติกลาง (ERP เฟส 7 · 20 ธ.ค. 2569)
 *
 *   const before = snap(doc);              // ก่อนแก้
 *   ...แก้ doc...
 *   const changes = diff(before, doc, SPECS.purchaseVat);
 *   if (changes.length) pushLog(doc, req, "edited", changesText(changes));
 *   await doc.save();
 *   record(req, { kind: "purchaseVat", refId: doc._id, refLabel, url, changes });
 *
 * ⚠️ record() เรียก "หลัง" บันทึกสำเร็จเท่านั้น — ไม่งั้นประวัติจะบอกว่าแก้แล้วทั้งที่บันทึกไม่ผ่าน
 * ⚠️ record() ไม่โยน error ออกไป — ประวัติบันทึกไม่ได้ ต้องไม่ทำให้งานหลักล้ม
 */
const { can } = require("../config/roles");
const { thaiDate, formatThai } = require("../utils/thaiDate");
const { toBeforeVat } = require("../utils/billing");

/** ประเภทรายการ → ชื่อที่แสดง + สิทธิ์ที่ต้องมีจึงเห็น (ใครเห็นข้อมูลต้นทางไม่ได้ ต้องไม่เห็นจากประวัติ) */
const KINDS = {
  job: { label: "มูลค่างาน", cap: "editFinance" },
  contract: { label: "สัญญา", cap: "editFinance" },
  billing: { label: "วางบิล / รับเงิน", cap: "editFinance" },
  salesDoc: { label: "เอกสารขาย", cap: "editFinance" },
  salesItem: { label: "ราคาสินค้า / บริการ", cap: "editFinance" },
  wht: { label: "หนังสือ 50 ทวิ", cap: "editFinance" },
  purchaseVat: { label: "ภาษีซื้อ", cap: "editFinance" },
  expense: { label: "ใบเบิก", cap: "viewAllExpenses" },
  purchase: { label: "ใบขอซื้อ", cap: "viewAllExpenses" },
  wage: { label: "อัตราค่าจ้าง OT", cap: "viewAllExpenses" },
  bank: { label: "บัญชีรับเงิน", cap: "viewAllExpenses" },
};
const visibleKinds = (user) => Object.keys(KINDS).filter((k) => can(user, KINDS[k].cap));

const EMPTY = "(ว่าง)";
const isEmpty = (v) => v === undefined || v === null || v === "" || (typeof v === "number" && Number.isNaN(v));
const num = (v) => Number(v).toLocaleString("th-TH", { maximumFractionDigits: 2 });

/** ค่า → ข้อความที่ใช้ทั้งเทียบและแสดง (ข้อความเท่ากัน = ไม่ได้แก้) */
const FORMAT = {
  money: (v) => (isEmpty(v) ? EMPTY : `${num(v)} บาท`),
  // ช่องยอดที่ค่าเริ่มต้นเป็น 0 — ไม่เคยใส่กับ 0 ถือว่าเท่ากัน
  money0: (v) => `${num(v || 0)} บาท`,
  number: (v) => (isEmpty(v) ? EMPTY : num(v)),
  percent: (v) => `${num(v || 0)}%`,
  date: (v) => (isEmpty(v) ? EMPTY : thaiDate(v)),
  month: (v) => (isEmpty(v) ? EMPTY : formatThai(`${v}-01`, "MMM YYYY")),
  vat: (v) => (v === true ? "รวม VAT" : "ก่อน VAT"),
  text: (v) => (isEmpty(v) ? EMPTY : String(v).trim() || EMPTY),
  // เลขบัญชี: เห็น 4 หลักท้ายพอให้รู้ว่าเปลี่ยน — ประวัติไม่ควรเป็นที่เก็บเลขบัญชีเต็มอีกแห่ง
  account: (v) => (isEmpty(v) ? EMPTY : `ลงท้าย ${String(v).slice(-4)}`),
};

const get = (o, path) => path.split(".").reduce((x, k) => (x === undefined || x === null ? undefined : x[k]), o);
/** สำเนาค่าปัจจุบันของเอกสาร (ตัดขาดจากตัวจริง — แก้ตัวจริงแล้วสำเนาไม่เปลี่ยนตาม) */
const snap = (doc) => JSON.parse(JSON.stringify(doc?.toObject ? doc.toObject() : doc || {}));

/**
 * @param specs [[path, label, format]] — format = คีย์ใน FORMAT หรือฟังก์ชัน (value) => ข้อความ
 * @returns [{ label, from, to }] เฉพาะที่เปลี่ยนจริง
 */
function diff(before, after, specs) {
  const b = snap(before);
  const a = snap(after);
  const out = [];
  for (const [path, label, format = "text"] of specs) {
    const fmt = typeof format === "function" ? format : FORMAT[format];
    const raw = [get(b, path), get(a, path)];
    let [from, to] = raw.map(fmt);
    // เลขบัญชีคนละเลขแต่ 4 ตัวท้ายเหมือนกัน — ต้องไม่หายไปเงียบๆ
    if (format === "account" && from === to && String(raw[0] || "") !== String(raw[1] || "")) to = `${to} (เลขอื่น)`;
    if (from !== to) out.push({ label, from, to });
  }
  return out;
}

const MAX_ITEM_CHANGES = 20;
/**
 * เทียบรายการในใบ (บรรทัดสินค้า/ค่าใช้จ่าย) — จับคู่ด้วย _id ก่อน แล้วชื่อ แล้วลำดับ (บางฟอร์มส่งรายการใหม่ทั้งชุด _id จึงเปลี่ยน)
 * @param f { name, qty, unit, price, amount } ชื่อฟิลด์ของใบนั้น
 */
function diffItems(beforeItems, afterItems, f) {
  const before = snap({ v: beforeItems || [] }).v;
  const after = snap({ v: afterItems || [] }).v;
  const text = (it) => {
    const line = `${num(it[f.qty] || 0)}${it[f.unit] ? ` ${it[f.unit]}` : ""} × ${num(it[f.price] || 0)}`;
    const total = f.amount ? it[f.amount] : (Number(it[f.qty]) || 0) * (Number(it[f.price]) || 0);
    return `${line} = ${num(total || 0)} บาท`;
  };
  const nameOf = (it) => String(it?.[f.name] || "").trim();
  const left = new Set(before.map((_, i) => i));
  const pairs = after.map(() => -1);
  const take = (match) => after.forEach((a, i) => {
    if (pairs[i] >= 0) return;
    const hit = [...left].find((j) => match(before[j], a, j, i));
    if (hit !== undefined) { pairs[i] = hit; left.delete(hit); }
  });
  take((b, a) => b._id && a._id && String(b._id) === String(a._id));
  take((b, a) => nameOf(b) && nameOf(b) === nameOf(a) && text(b) === text(a));
  take((b, a) => nameOf(b) && nameOf(b) === nameOf(a));
  take((b, a, j, i) => i === j);

  const out = [];
  after.forEach((a, i) => {
    const b = pairs[i] >= 0 ? before[pairs[i]] : null;
    const label = `รายการ "${nameOf(a) || `ที่ ${i + 1}`}"`;
    if (!b) { out.push({ label, from: "(ไม่มี)", to: text(a) }); return; }
    const renamed = nameOf(b) !== nameOf(a);
    const from = `${renamed ? `${nameOf(b)} · ` : ""}${text(b)}`;
    const to = `${renamed ? `${nameOf(a)} · ` : ""}${text(a)}`;
    if (from !== to) out.push({ label, from, to });
  });
  left.forEach((j) => out.push({ label: `รายการ "${nameOf(before[j]) || `ที่ ${j + 1}`}"`, from: text(before[j]), to: "(ลบออก)" }));
  if (out.length > MAX_ITEM_CHANGES) {
    const more = out.length - MAX_ITEM_CHANGES;
    return [...out.slice(0, MAX_ITEM_CHANGES), { label: "รายการอื่นๆ", from: "", to: `เปลี่ยนอีก ${more} รายการ` }];
  }
  return out;
}

const changesText = (changes) => changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join(" · ");

const SPECS = {
  job: [
    ["jobValue", "มูลค่างาน", "money"],
    ["commission", "ค่าคอมมิชชั่น", "money"],
    ["workValue", "มูลค่าครั้งนี้", "money"],
    ["workValueVatIncluded", "VAT ของมูลค่าครั้งนี้", "vat"],
  ],
  billing: [
    ["invoiceNo", "เลขที่ใบวางบิล"],
    ["invoicedAt", "วันที่วางบิล", "date"],
    ["creditTermDays", "เครดิตเทอม (วัน)", "number"],
    ["amountBeforeVat", "ยอดก่อน VAT", "money0"],
    ["vatRate", "VAT", "percent"],
    ["whtRate", "หัก ณ ที่จ่าย", "percent"],
    ["netAmount", "ยอดที่ลูกค้าโอน", "money0"],
  ],
  purchaseVat: [
    ["buyer.nameTh", "บริษัทผู้ซื้อ"],
    ["supplier.name", "ผู้ขาย"],
    ["supplier.taxId", "เลขผู้เสียภาษีผู้ขาย"],
    ["supplier.branch", "สาขา"],
    ["docKind", "ชนิดเอกสาร", (v) => ({ tax_invoice: "ใบกำกับภาษี", credit_note: "ใบลดหนี้", debit_note: "ใบเพิ่มหนี้" }[v] || EMPTY)],
    ["invoiceNo", "เลขที่ใบกำกับ"],
    ["invoiceDate", "วันที่ใบกำกับ", "date"],
    ["taxMonth", "เดือนภาษี", "month"],
    ["beforeVat", "มูลค่าก่อน VAT", "money0"],
    ["vatRate", "อัตรา VAT", "percent"],
    ["vat", "ภาษีซื้อ", "money0"],
    ["total", "รวมทั้งสิ้น", "money0"],
  ],
  wht: [
    ["payer.nameTh", "ผู้จ่ายเงิน"],
    ["payee.name", "ผู้ถูกหักภาษี"],
    ["payee.taxId", "เลขผู้เสียภาษี"],
    ["pnd", "แบบที่ยื่น", (v) => (v ? String(v).replace(/^pnd/, "ภ.ง.ด.") : EMPTY)],
    ["docNumber", "เลขที่หนังสือ"],
    ["payDate", "วันที่จ่าย", "date"],
    ["condition", "เงื่อนไขการหัก", (v) => ({ withhold: "หัก ณ ที่จ่าย", always: "ออกให้ตลอดไป", once: "ออกให้ครั้งเดียว", other: "อื่นๆ" }[v] || v || EMPTY)],
    ["totals.amount", "เงินที่จ่าย", "money0"],
    ["totals.tax", "ภาษีที่หัก", "money0"],
  ],
  salesDoc: [
    ["customer.name", "ลูกค้า"],
    ["issueDate", "วันที่เอกสาร", "date"],
    ["dueDate", "วันครบกำหนด", "date"],
    ["discount", "ส่วนลดท้ายบิล", "number"],
    ["discountType", "ชนิดส่วนลด", (v) => (v === "percent" ? "%" : "บาท")],
    ["vatMode", "วิธีคิด VAT", (v) => ({ inclusive: "ราคารวม VAT", none: "ไม่มี VAT" }[v] || "ราคาก่อน VAT")],
    ["vatRate", "อัตรา VAT", "percent"],
    ["whtRate", "หัก ณ ที่จ่าย", "percent"],
    ["amounts.deposit", "หักเงินมัดจำ", "money0"],
    ["amounts.total", "รวมทั้งสิ้น", "money0"],
  ],
  salesItem: [
    ["name", "ชื่อ"],
    ["unit", "หน่วย"],
    ["price", "ราคาขาย", "money0"],
    ["cost", "ต้นทุน", "money0"],
    ["active", "สถานะ", (v) => (v === false ? "ปิดใช้งาน" : "ใช้งาน")],
  ],
  expense: [
    ["requester.name", "ผู้เบิก"],
    ["total", "ยอดรวม", "money0"],
    ["contractor.name", "ผู้รับเหมา"],
    ["contractValue", "มูลค่าสัญญาจ้าง", "money0"],
    ["installment.no", "งวดที่", "number"],
    ["deductions.vatRate", "VAT", "percent"],
    ["deductions.whtRate", "หัก ณ ที่จ่าย", "percent"],
    ["deductions.deposit", "หักเงินมัดจำ", "money0"],
    ["payTo.bankName", "ธนาคารรับเงิน"],
    ["payTo.accountNo", "บัญชีรับเงิน", "account"],
    ["payTo.accountName", "ชื่อบัญชี"],
  ],
  purchase: [
    ["estTotal", "ยอดประมาณการ", "money0"],
    ["actualTotal", "ราคาซื้อจริง", "money0"],
    ["vatRate", "VAT", "percent"],
    ["order.supplier", "ร้านค้า"],
    ["order.poNo", "เลขที่ PO"],
  ],
  wage: [
    ["basis", "วิธีคิด", (v) => ({ monthly: "เงินเดือน", daily: "รายวัน", hourly: "รายชั่วโมง" }[v] || EMPTY)],
    ["baseAmount", "ค่าจ้าง", "money0"],
    ["hourlyRate", "ต่อชั่วโมง", "money0"],
  ],
  bank: [
    ["bankName", "ธนาคาร"],
    ["accountNo", "เลขบัญชี", "account"],
    ["accountName", "ชื่อบัญชี"],
  ],
};

const actorOf = (req) => ({
  userId: String(req.userId || req.user?._id || ""),
  name: [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ใช้",
});

/** บันทึก 1 รายการ — ไม่มีอะไรเปลี่ยน = ไม่บันทึก · ลบงานที่ไม่มียอดเงินก็ไม่บันทึก (ยกเว้นยกเลิก/ย้อนขั้น ซึ่งตัวการกระทำเองคือเรื่องที่ต้องรู้) */
async function record(req, { kind, action = "edited", refId = "", refLabel = "", url = "", changes = [], reason = "" }) {
  try {
    if (!changes.length && ["edited", "created", "deleted"].includes(action)) return;
    await require("../models/MoneyLog").create({
      kind, action, refId: String(refId || ""), refLabel: String(refLabel || "").slice(0, 300), url, changes,
      reason: String(reason || "").slice(0, 500), by: actorOf(req),
    });
  } catch (err) {
    console.error("⚠️ บันทึกประวัติแก้ไขเงินไม่สำเร็จ:", err.message);
  }
}

/** ชื่องานที่อ่านออก — ใช้กับ kind job / contract / billing */
const jobRefLabel = (e) => [e?.jobNo || e?.contractNo, e?.title, e?.site || e?.company].filter((x) => x && x !== "-").join(" · ") || "งาน";

/** ยอดที่หายไปพร้อมงาน/สัญญาที่ถูกลบ (ไม่มียอดเงิน = บันทึกการลบเฉยๆ ไม่มีรายละเอียด) */
function lostValues(e) {
  const paid = (e.billing?.payments || []).reduce((t, p) => t + (Number(p.amount) || 0), 0);
  return [
    ["มูลค่างาน", e.jobValue], ["ค่าคอมมิชชั่น", e.commission], ["มูลค่าครั้งนี้", e.workValue],
    ["ยอดวางบิล (ก่อน VAT)", e.billing?.invoicedAt ? toBeforeVat(e.billing, e.billing.netAmount) : null], ["รับเงินแล้ว (ก่อน VAT)", paid ? toBeforeVat(e.billing, paid) : null],
  ].filter(([, v]) => !isEmpty(v)).map(([label, v]) => ({ label, from: FORMAT.money(v), to: "(ลบออก)" }));
}

module.exports = { lostValues, KINDS, visibleKinds, SPECS, FORMAT, snap, diff, diffItems, changesText, record, jobRefLabel };
