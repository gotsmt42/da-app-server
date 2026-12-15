/**
 * stockPost — เชื่อมคลังสินค้ากับการขาย/จัดซื้อ (15 ธ.ค. 2569)
 *
 * ✅ ผู้ใช้: "สต๊อกคลังสินค้า … แยกออกมาเป็นเมนูแยก และคลังนี้อิงทั้งจัดซื้อรับเข้า และตัดสต๊อกเวลาขาย"
 *    เลือก: ตัดตอน "ใบกำกับภาษี + ขายเงินสด" · ผูกของในคลังที่ "ทะเบียนสินค้า/บริการ" · รับของจากใบขอซื้อ = เลือกของในคลังตอนรับ
 *
 *   ขาย:  ออกใบกำกับภาษี / ขายเงินสด → รายการที่เลือกจากทะเบียน (สินค้านับสต๊อก + ผูกของในคลัง) ตัดยอด (StockMove "out")
 *         ยอดไม่พอ (เบิกได้ = qty − reserved) → ไม่ให้ออกเอกสาร (409) — กันยอดติดลบ/ขายของที่ไม่มีจริง
 *         ยกเลิกเอกสาร → คืนยอดตามที่ตัดไปจริง (doc.stockPosted) · StockMove "in"
 *   ซื้อ: บันทึกรับของใบขอซื้อ → เลือกของในคลัง/เพิ่มเป็นของใหม่ → รับเข้า (StockMove "in")
 * ⚠️ ทุกการเปลี่ยนยอดเป็นอะตอมมิก ($inc + เงื่อนไขยอดพอ) แบบเดียวกับ routes/stock.js · บันทึก StockMove ทุกครั้ง
 */
const StockItem = require("../models/StockItem");
const StockMove = require("../models/StockMove");
const DocCounter = require("../models/DocCounter");
const { DEPARTMENT, DEPARTMENT_LABEL } = require("../config/roles");

/** ชนิดเอกสารขายที่ตัดสต๊อก */
const STOCK_SALE_TYPES = ["tax_invoice", "cash_sale"];
const SALE_LABEL = { tax_invoice: "ใบกำกับภาษี", cash_sale: "ขายเงินสด" };

/** คลัง = แผนก + ออฟฟิศ (ชุดเดียวกับ routes/stock.js) */
const OFFICE = "office";
const STOCK_DEPTS = [...Object.values(DEPARTMENT), OFFICE];
const STOCK_DEPT_LABEL = { ...DEPARTMENT_LABEL, [OFFICE]: "ออฟฟิศ" };
const DEPT_PREFIX = { service: "SV", sales: "SL", [OFFICE]: "OF" };

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const fmt = (n) => r3(n).toLocaleString("th-TH", { maximumFractionDigits: 3 });
const conflict = (message) => Object.assign(new Error(message), { status: 409 });

/** รหัสของในคลัง SV-0001 / SL-0001 / OF-0001 — ⚠️ ตัวนับเดียวกับหน้าคลัง (routes/stock.js) */
async function nextStockItemCode(dept) {
  const c = await DocCounter.findOneAndUpdate({ key: `stockitem:${dept}` }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return `${DEPT_PREFIX[dept] || "ST"}-${String(c.seq).padStart(4, "0")}`;
}

const newMove = (item, type, qty, by, extra = {}) => StockMove.create({
  item: item._id, itemName: item.name, unit: item.unit, dept: item.dept, type, qty, balance: item.qty, by, at: new Date(), ...extra,
});

// ══ ขาย ═══════════════════════════════════════════════════════════════════

/**
 * ยอดที่ต้องตัดจากเอกสารขาย — รวมต่อของในคลัง (หลายบรรทัดชี้ของชิ้นเดียวกันได้)
 * คืน [{ item (StockItem lean), qty }] · ใบชนิดอื่น/เอกสารภายนอก/ไม่มีรายการผูกคลัง = []
 */
async function saleNeeds(doc, docType = doc.docType) {
  if (!STOCK_SALE_TYPES.includes(docType) || doc.source === "external") return [];
  const ids = [...new Set((doc.items || []).map((it) => String(it.itemId || "")).filter(isId))];
  if (!ids.length) return [];
  const SalesItem = require("../models/SalesItem");
  const links = await SalesItem.find({ _id: { $in: ids }, kind: "product", stockItemId: { $nin: ["", null] } }).select("stockItemId").lean();
  const stockOf = new Map(links.filter((s) => isId(s.stockItemId)).map((s) => [String(s._id), String(s.stockItemId)]));
  const want = new Map();
  (doc.items || []).forEach((it) => {
    const sid = stockOf.get(String(it.itemId || ""));
    const q = r3(it.qty);
    if (sid && q > 0) want.set(sid, r3((want.get(sid) || 0) + q));
  });
  if (!want.size) return [];
  const items = await StockItem.find({ _id: { $in: [...want.keys()] }, active: true }).lean();
  return items.map((item) => ({ item, qty: want.get(String(item._id)) }));
}

const shortText = (needs) => needs
  .filter(({ item, qty }) => r3((item.qty || 0) - (item.reserved || 0)) < qty)
  .map(({ item, qty }) => `${item.name} — ต้องใช้ ${fmt(qty)} เหลือเบิกได้ ${fmt(Math.max(0, (item.qty || 0) - (item.reserved || 0)))} ${item.unit || ""}`.trim());

const shortMessage = (lines, label) => `สต๊อกไม่พอออก${label} — ${lines.join(" · ")} (รับของเข้าคลังก่อน หรือแก้จำนวน)`;

/** ตรวจอย่างเดียว ไม่ตัด (ใช้ตอนออกใบวางบิลคู่ใบกำกับภาษี — กันใบวางบิลออกไปแล้วใบกำกับติดสต๊อก) */
async function checkSaleStock(doc, docType = doc.docType) {
  const needs = await saleNeeds(doc, docType);
  const short = shortText(needs);
  return short.length ? shortMessage(short, SALE_LABEL[docType] || "เอกสาร") : "";
}

/** คืนยอดที่ตัดไปแล้วในรอบเดียวกัน (ตัดไม่ครบทุกรายการ / ออกเลขที่ไม่สำเร็จ) */
async function undoTaken(taken) {
  for (const t of taken) {
    // eslint-disable-next-line no-await-in-loop -- ทีละรายการ
    await StockItem.updateOne({ _id: t.item._id }, { $inc: { qty: t.qty } });
  }
}

/**
 * ตัดยอดสำหรับการขาย (ก่อนออกเลขที่) — ไม่พอ = 409 และไม่ตัดอะไรเลย
 * คืนรายการที่ตัดแล้ว [{ item (หลังตัด), qty }] → เรียก recordSaleMoves หลังได้เลขที่ · ล้มเหลวระหว่างทางเรียก undoTaken
 */
async function takeForSale(doc) {
  const needs = await saleNeeds(doc);
  if (!needs.length) return [];
  const label = SALE_LABEL[doc.docType] || "เอกสาร";
  const short = shortText(needs);
  if (short.length) throw conflict(shortMessage(short, label));
  const taken = [];
  for (const n of needs) {
    // eslint-disable-next-line no-await-in-loop -- ตัดทีละรายการ (เงื่อนไขยอดพอ กันสองใบตัดชิ้นสุดท้ายพร้อมกัน)
    const item = await StockItem.findOneAndUpdate(
      { _id: n.item._id, active: true, $expr: { $gte: [{ $subtract: ["$qty", "$reserved"] }, n.qty] } },
      { $inc: { qty: -n.qty } },
      { new: true },
    );
    if (!item) {
      // eslint-disable-next-line no-await-in-loop
      await undoTaken(taken);
      throw conflict(shortMessage([`${n.item.name} — ยอดเพิ่งเปลี่ยนระหว่างออกเอกสาร`], label));
    }
    taken.push({ item, qty: n.qty });
  }
  return taken;
}

/** หลังออกเลขที่: เก็บสิ่งที่ตัดไว้บนเอกสาร (ใช้คืนตอนยกเลิก) + บันทึกประวัติคลัง */
async function recordSaleMoves(doc, taken, by) {
  if (!taken.length) return;
  const label = SALE_LABEL[doc.docType] || "เอกสารขาย";
  doc.stockPosted = taken.map(({ item, qty }) => ({ stockItemId: String(item._id), name: item.name, unit: item.unit, dept: item.dept, qty }));
  doc.stockPostedAt = new Date();
  for (const { item, qty } of taken) {
    // eslint-disable-next-line no-await-in-loop
    await newMove(item, "out", -qty, by, { docNo: doc.docNumber, note: `ขาย · ${label} ${doc.docNumber}${doc.customer?.name ? ` · ${doc.customer.name}` : ""}`.slice(0, 300) });
  }
}

/** ยกเลิกเอกสารขายที่ตัดสต๊อกไปแล้ว → คืนยอดตามที่ตัดจริง (ครั้งเดียว) */
async function returnSaleStock(doc, by) {
  if (!(doc.stockPosted || []).length || doc.stockReturnedAt) return;
  for (const p of doc.stockPosted) {
    if (!isId(p.stockItemId) || !(p.qty > 0)) continue;
    // eslint-disable-next-line no-await-in-loop
    const item = await StockItem.findByIdAndUpdate(p.stockItemId, { $inc: { qty: p.qty } }, { new: true });
    if (!item) continue; // ของถูกลบไปแล้ว — ไม่มีที่คืน
    // eslint-disable-next-line no-await-in-loop
    await newMove(item, "in", p.qty, by, { docNo: doc.docNumber, note: `คืนสต๊อก · ยกเลิก${SALE_LABEL[doc.docType] || "เอกสารขาย"} ${doc.docNumber}`.slice(0, 300) });
  }
  doc.stockReturnedAt = new Date();
}

// ══ รับของจากใบขอซื้อ ══════════════════════════════════════════════════════

/**
 * รับเข้าคลังจากบรรทัดใบขอซื้อ — target = รหัสของในคลัง | "new" (เพิ่มเป็นของใหม่ในคลัง dept)
 * ของใหม่ชื่อซ้ำกับของที่มีอยู่แล้วในคลังเดียวกัน → ใช้ตัวเดิม ไม่สร้างซ้ำ · คืน StockItem หลังรับเข้า (หรือ null)
 */
async function receiveIntoStock({ target, dept, line, qty, docNo, by }) {
  const n = r3(qty);
  if (!(n > 0)) return null;
  let id = isId(target) ? target : "";
  if (target === "new") {
    const d = STOCK_DEPTS.includes(dept) ? dept : OFFICE;
    const name = String(line.description || "").trim().slice(0, 200);
    if (!name) return null;
    const same = await StockItem.findOne({ dept: d, active: true, name }).select("_id").lean();
    if (same) id = String(same._id);
    else {
      const created = await StockItem.create({
        dept: d, name, code: String(line.code || "").trim().slice(0, 60) || await nextStockItemCode(d),
        unit: String(line.unit || "").trim().slice(0, 30) || "ชิ้น", kind: "consumable", qty: 0, createdBy: by,
        note: line.spec ? String(line.spec).slice(0, 300) : "",
      });
      id = String(created._id);
    }
  }
  if (!id) return null;
  const item = await StockItem.findOneAndUpdate({ _id: id, active: true }, { $inc: { qty: n } }, { new: true });
  if (!item) return null;
  await newMove(item, "in", n, by, { docNo, note: `รับของจากใบขอซื้อ ${docNo}`.slice(0, 300) });
  return item;
}

module.exports = {
  STOCK_SALE_TYPES, STOCK_DEPTS, STOCK_DEPT_LABEL,
  nextStockItemCode, saleNeeds, checkSaleStock, takeForSale, undoTaken, recordSaleMoves, returnSaleStock, receiveIntoStock,
};
