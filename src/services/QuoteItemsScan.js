/**
 * QuoteItemsScan.js — อ่าน "รายการสินค้า/บริการ" ทั้งหมดจากไฟล์ใบเสนอราคา (PDF / รูป / ข้อความจาก Excel) ด้วย Claude
 *
 * ✅ (15 ธ.ค. 2569 ผู้ใช้: "อัปโหลดไฟล์ใบเสนอราคาเข้ามา ให้ระบบตรวจ พร้อม copy รายการทั้งหมด
 *    แล้วให้ user เลือกว่าจะบวก/ลดราคากี่ % หรือกี่บาท · เลือกหัวบริษัทที่จะออก")
 *    • เซิร์ฟเวอร์อ่านอย่างเดียว ไม่เก็บไฟล์ ไม่สร้างเอกสาร — หน้าจอเอารายการไปปรับราคาแล้วเปิดเป็น "ร่าง" ให้คนตรวจก่อนบันทึก
 *    • ตรวจซ้ำฝั่งเซิร์ฟเวอร์: จำนวน × ราคา − ส่วนลด = จำนวนเงินของบรรทัด · รวมทุกบรรทัด = ยอดรวมที่พิมพ์ · ก่อน VAT + VAT = ยอดสุทธิ
 *      ไม่ตรง = แจ้งเป็นข้อสังเกต (ไม่แก้ตัวเลขเอง) ให้คนดู
 * ⚠️ ไม่มี ANTHROPIC_API_KEY = ปิดฟีเจอร์ (หน้าจอซ่อนปุ่ม)
 */
const Anthropic = require("@anthropic-ai/sdk");
const { MODEL, isEnabled } = require("./InvoiceScan");
const { createMessage } = require("./aiFileSource");

let client = null;
const getClient = () => {
  if (!client) client = new Anthropic.Anthropic();
  return client;
};

const MAX_FILES = 6;
const MAX_TEXT = 60000;
const MAX_PDF = 20 * 1024 * 1024;
const MAX_IMAGE = 4.5 * 1024 * 1024; // ขีดจำกัดรูปของ API 5MB (หน้าจอย่อรูปให้ก่อนแล้ว)

const TOOL = {
  name: "record_quote_items",
  description: "บันทึกข้อมูลหัวเอกสารและรายการสินค้า/บริการทุกบรรทัดของใบเสนอราคา",
  input_schema: {
    type: "object",
    properties: {
      isQuotation: { type: "boolean", description: "ไฟล์นี้เป็นใบเสนอราคา/ใบประเมินราคา/รายการราคาหรือไม่" },
      sellerName: { type: "string", description: "ชื่อบริษัทผู้เสนอราคา (หัวกระดาษ) ไม่พบให้ใส่ค่าว่าง" },
      docNo: { type: "string", description: "เลขที่เอกสาร คัดลอกตรงตามที่พิมพ์ ไม่พบให้ใส่ค่าว่าง" },
      docDate: { type: "string", description: "วันที่เอกสาร YYYY-MM-DD (พ.ศ. ลบ 543) ไม่พบให้ใส่ค่าว่าง" },
      customerName: { type: "string", description: "ชื่อลูกค้า/ผู้รับใบเสนอราคา (เรียน/ถึง/Customer) ไม่ใช่ผู้ขาย ไม่พบให้ใส่ค่าว่าง" },
      customerAddress: { type: "string", description: "ที่อยู่ของลูกค้าเต็มตามที่พิมพ์ บรรทัดเดียว (เลขที่ ถนน แขวง/ตำบล เขต/อำเภอ จังหวัด รหัสไปรษณีย์) ไม่ใช่ที่อยู่ผู้ขาย ไม่พบให้ใส่ค่าว่าง" },
      customerTaxId: { type: "string", description: "เลขประจำตัวผู้เสียภาษีของลูกค้า 13 หลัก ไม่ใช่ของผู้ขาย ไม่พบให้ใส่ค่าว่าง" },
      customerBranch: { type: "string", description: "สาขาของลูกค้า เช่น สำนักงานใหญ่ หรือ สาขาที่ 00001 ไม่พบให้ใส่ค่าว่าง" },
      customerContact: { type: "string", description: "ชื่อผู้ติดต่อฝั่งลูกค้า (เรียนคุณ/Attn) ไม่ใช่พนักงานขาย ไม่พบให้ใส่ค่าว่าง" },
      customerTel: { type: "string", description: "เบอร์โทรของลูกค้า ไม่ใช่ของผู้ขาย ไม่พบให้ใส่ค่าว่าง" },
      customerEmail: { type: "string", description: "อีเมลของลูกค้า ไม่ใช่ของผู้ขาย ไม่พบให้ใส่ค่าว่าง" },
      projectName: { type: "string", description: "ชื่อโครงการ/อาคาร/สถานที่ที่จะทำงาน ไม่ใช่ชื่อบริษัทลูกค้า ไม่พบให้ใส่ค่าว่าง" },
      projectAddress: { type: "string", description: "ที่อยู่ของโครงการ/สถานที่ทำงาน ถ้าพิมพ์แยกจากที่อยู่ลูกค้า ไม่พบหรือเป็นที่เดียวกันให้ใส่ค่าว่าง" },
      items: {
        type: "array",
        description: "ทุกบรรทัดที่มีราคา เรียงตามเอกสาร ห้ามข้าม ห้ามรวมบรรทัด",
        items: {
          type: "object",
          properties: {
            description: { type: "string", description: "ชื่อสินค้า/บริการ (บรรทัดหลัก) คัดลอกตามเอกสาร" },
            detail: { type: "string", description: "รายละเอียดเพิ่มเติมใต้ชื่อ เช่น รุ่น ยี่ห้อ สเปก หรือหัวข้อกลุ่มที่บรรทัดนี้อยู่ ไม่มีให้ใส่ค่าว่าง" },
            qty: { type: "number", description: "จำนวน ไม่ระบุให้ใส่ 1" },
            unit: { type: "string", description: "หน่วย เช่น ชุด ตัว เมตร งาน ไม่ระบุให้ใส่ค่าว่าง" },
            unitPrice: { type: "number", description: "ราคาต่อหน่วยตามที่พิมพ์ (ถ้าแยกค่าของ/ค่าแรง ให้รวมเป็นราคาต่อหน่วยเดียว)" },
            discount: { type: "number", description: "ส่วนลดของบรรทัดเป็นบาท ไม่มีให้ใส่ 0" },
            amount: { type: "number", description: "จำนวนเงินของบรรทัดตามที่พิมพ์ ไม่เห็นให้ใส่ 0" },
          },
          required: ["description", "detail", "qty", "unit", "unitPrice", "discount", "amount"],
        },
      },
      subtotal: { type: "number", description: "รวมเงิน (ก่อนส่วนลดท้ายบิล) ตามที่พิมพ์ ไม่เห็นให้ใส่ 0" },
      billDiscount: { type: "number", description: "ส่วนลดท้ายบิลเป็นบาท ไม่มีให้ใส่ 0" },
      pricesIncludeVat: { type: "boolean", description: "ราคาในรายการรวม VAT แล้วหรือไม่ (เช่น ระบุ 'ราคารวมภาษี')" },
      hasVat: { type: "boolean", description: "เอกสารมีภาษีมูลค่าเพิ่มหรือไม่" },
      vatRate: { type: "number", description: "อัตรา VAT เช่น 7 ไม่มีให้ใส่ 0" },
      vatAmount: { type: "number", description: "จำนวน VAT ตามที่พิมพ์ ไม่มีให้ใส่ 0" },
      grandTotal: { type: "number", description: "ยอดรวมสุทธิตามที่พิมพ์ ไม่เห็นให้ใส่ 0" },
      confidence: { type: "string", enum: ["high", "medium", "low"] },
      note: { type: "string", description: "สิ่งที่ควรให้คนตรวจซ้ำ (ภาษาไทยสั้นๆ) เช่น ตัวเลขเบลอ หน้าขาด" },
    },
    required: ["isQuotation", "sellerName", "docNo", "docDate", "customerName", "customerAddress", "customerTaxId", "customerBranch", "customerContact", "customerTel", "customerEmail", "projectName", "projectAddress", "items", "subtotal", "billDiscount", "pricesIncludeVat", "hasVat", "vatRate", "vatAmount", "grandTotal", "confidence", "note"],
  },
};

const SYSTEM = `คุณคือผู้ช่วยฝ่ายขายของบริษัทรับเหมางานระบบในประเทศไทย
จะได้รับไฟล์ใบเสนอราคา 1 ใบ (อาจหลายหน้า/หลายไฟล์ต่อกัน หรือเป็นข้อความที่คัดลอกจาก Excel)
ให้คัดลอก "ทุกบรรทัดรายการที่มีราคา" แล้วบันทึกผ่านเครื่องมือ record_quote_items

กติกา:
- คัดลอกชื่อรายการตามที่พิมพ์ ห้ามแปล ห้ามสรุป · รายละเอียดใต้ชื่อ (รุ่น/ยี่ห้อ/สเปก) ใส่ใน detail
- หัวข้อกลุ่มที่ไม่มีราคา (เช่น "งานระบบไฟฟ้า") ไม่ต้องเป็นบรรทัด ให้ใส่ชื่อกลุ่มไว้ต้น detail ของบรรทัดในกลุ่ม เช่น "[งานระบบไฟฟ้า] ..."
- ตัวเลขต้องเป็นตัวที่พิมพ์อยู่บนเอกสาร ห้ามเดาตัวที่มองไม่ชัด (ใส่ 0 แล้วบอกใน note)
- บรรทัดที่แยกราคาค่าของกับค่าแรง ให้ unitPrice = ค่าของ + ค่าแรง ต่อหน่วย และ amount = จำนวนเงินรวมของบรรทัด
- ยอดรวม/ส่วนลด/VAT/ยอดสุทธิ ไม่ใช่รายการ ห้ามใส่ใน items
- ลูกค้าคือฝั่งผู้รับใบเสนอราคา ไม่ใช่บริษัทผู้ออกเอกสาร — ที่อยู่ เลขผู้เสียภาษี เบอร์โทร อีเมล ของผู้ออกเอกสาร (หัว/ท้ายกระดาษ) ห้ามใส่เป็นของลูกค้า
- ที่อยู่คัดลอกให้ครบตามที่พิมพ์ รวมเป็นบรรทัดเดียว
- ปี พ.ศ. ลบ 543 ให้เป็น ค.ศ.`;

const r2 = (n) => Math.round((Number(n) || 0) * 100 + Number.EPSILON) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const money = (n) => Number(n || 0).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const str = (v, max = 500) => String(v ?? "").trim().slice(0, max);
const oneLine = (v, max) => str(String(v ?? "").replace(/\s+/g, " "), max);
/** เลขผู้เสียภาษีต้องครบ 13 หลัก — ไม่ครบ = อ่านพลาด ปล่อยว่างให้คนกรอก */
const taxIdOf = (v) => { const d = String(v ?? "").replace(/\D/g, ""); return d.length === 13 ? d : ""; };

/** ไฟล์ที่อัปโหลด (multer memory) → content block ของ Claude */
function blockOf(file) {
  const type = String(file.mimetype || "");
  if (type === "application/pdf" || /\.pdf$/i.test(file.originalname || "")) {
    if (file.size > MAX_PDF) throw Object.assign(new Error("PDF ใหญ่เกิน"), { userMessage: "ไฟล์ PDF ใหญ่เกิน 20MB" });
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: file.buffer.toString("base64") } };
  }
  if (/^image\/(jpeg|png|webp|gif)$/.test(type)) {
    if (file.size > MAX_IMAGE) throw Object.assign(new Error("รูปใหญ่เกิน"), { userMessage: "รูปใหญ่เกินไป — ลองถ่าย/แคปใหม่ให้เล็กลง" });
    return { type: "image", source: { type: "base64", media_type: type, data: file.buffer.toString("base64") } };
  }
  throw Object.assign(new Error("ชนิดไฟล์ไม่รองรับ"), { userMessage: "รองรับไฟล์ PDF, รูป JPG/PNG และ Excel เท่านั้น" });
}

/** ตรวจผลจาก AI ซ้ำ — คืนรายการที่ทำความสะอาดแล้ว + ข้อสังเกต (ไม่แก้ตัวเลขเอง) */
function verify(raw) {
  const issues = [];
  const items = (Array.isArray(raw.items) ? raw.items : []).map((it, i) => {
    const qty = num(it.qty) > 0 ? num(it.qty) : 1;
    const unitPrice = r2(Math.max(0, num(it.unitPrice)));
    const discount = r2(Math.max(0, num(it.discount)));
    const printed = r2(num(it.amount));
    const calc = r2(qty * unitPrice - discount);
    let check = "ok";
    if (!unitPrice) { check = "noPrice"; issues.push(`บรรทัด ${i + 1}: อ่านราคาต่อหน่วยไม่ได้`); }
    else if (printed && Math.abs(calc - printed) > Math.max(1, printed * 0.001)) {
      check = "mismatch";
      issues.push(`บรรทัด ${i + 1}: จำนวน × ราคา = ${money(calc)} แต่เอกสารพิมพ์ ${money(printed)}`);
    }
    return { description: str(it.description, 300), detail: str(it.detail, 600), qty, unit: str(it.unit, 30), unitPrice, discount, amount: printed || calc, check };
  }).filter((it) => it.description || it.unitPrice);

  const sum = r2(items.reduce((s, it) => s + r2(it.qty * it.unitPrice - it.discount), 0));
  const subtotal = r2(num(raw.subtotal));
  if (subtotal && Math.abs(sum - subtotal) > 1) issues.push(`รวมทุกบรรทัด ${money(sum)} ไม่ตรงยอดรวมที่พิมพ์ ${money(subtotal)} — อาจมีบรรทัดตกหล่น`);
  const billDiscount = r2(Math.max(0, num(raw.billDiscount)));
  const vatAmount = r2(Math.max(0, num(raw.vatAmount)));
  const grandTotal = r2(Math.max(0, num(raw.grandTotal)));
  const hasVat = Boolean(raw.hasVat) || vatAmount > 0;
  const vatRate = hasVat ? (num(raw.vatRate) > 0 ? num(raw.vatRate) : 7) : 0;
  if (grandTotal && !raw.pricesIncludeVat) {
    const expect = r2((subtotal || sum) - billDiscount + vatAmount);
    if (Math.abs(expect - grandTotal) > 1) issues.push(`ยอดรวม − ส่วนลด + VAT (${money(expect)}) ไม่ตรงยอดสุทธิ ${money(grandTotal)}`);
  }
  return {
    isQuotation: raw.isQuotation !== false,
    sellerName: str(raw.sellerName, 200), docNo: str(raw.docNo, 60),
    docDate: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.docDate || "")) ? raw.docDate : "",
    customerName: str(raw.customerName, 200), projectName: str(raw.projectName, 200),
    // 📍 (25 ธ.ค. 2569 ผู้ใช้: "ชื่อที่อยู่ของโครงการลูกค้าที่อัพมาในใบเสนอราคาต้น ให้กรอกลงเองให้สมบูรณ์") ข้อมูลลูกค้าครบชุดจากไฟล์
    customer: {
      address: oneLine(raw.customerAddress, 600), taxId: taxIdOf(raw.customerTaxId), branch: str(raw.customerBranch, 100),
      contact: str(raw.customerContact, 150), tel: str(raw.customerTel, 60), email: /^\S+@\S+\.\S+$/.test(str(raw.customerEmail, 150)) ? str(raw.customerEmail, 150) : "",
    },
    projectAddress: oneLine(raw.projectAddress, 300),
    items, sum, subtotal, billDiscount, pricesIncludeVat: Boolean(raw.pricesIncludeVat), hasVat, vatRate, vatAmount, grandTotal,
    confidence: ["high", "medium", "low"].includes(raw.confidence) ? raw.confidence : "",
    note: str(raw.note, 400), issues,
  };
}

/**
 * @param files   ไฟล์จาก multer (memory) — PDF / รูป
 * @param text    ข้อความ (เช่น ตารางจาก Excel ที่หน้าจอแปลงมาแล้ว)
 */
async function scanQuoteItems({ files = [], text = "" } = {}) {
  const list = (files || []).slice(0, MAX_FILES);
  const t = String(text || "").slice(0, MAX_TEXT);
  if (!list.length && !t.trim()) throw Object.assign(new Error("ไม่มีไฟล์"), { userMessage: "เลือกไฟล์ใบเสนอราคาก่อน" });
  const content = [];
  list.forEach((f, i) => {
    content.push({ type: "text", text: `ไฟล์ที่ ${i + 1}: ${f.originalname || ""}` });
    content.push(blockOf(f));
  });
  if (t.trim()) content.push({ type: "text", text: `ข้อความจากไฟล์ตาราง (คั่นช่องด้วย Tab):\n${t}` });
  content.push({ type: "text", text: "คัดลอกทุกรายการแล้วบันทึกผ่านเครื่องมือ" });

  const res = await createMessage(getClient(), {
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    tools: [TOOL],
    tool_choice: { type: "tool", name: TOOL.name },
    messages: [{ role: "user", content }],
  });
  const call = res.content.find((b) => b.type === "tool_use");
  if (!call) throw Object.assign(new Error("ไม่มีผลลัพธ์"), { userMessage: "อ่านรายการไม่สำเร็จ ลองใหม่อีกครั้ง" });
  const out = verify(call.input || {});
  if (res.stop_reason === "max_tokens") out.issues.unshift("รายการยาวมาก อ่านได้ไม่ครบทุกบรรทัด — ตรวจท้ายรายการอีกครั้ง");
  return out;
}

module.exports = { scanQuoteItems, isEnabled, verify, MAX_FILES };
