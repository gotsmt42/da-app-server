/**
 * InvoiceScan.js — อ่านยอดเงินจากรูปใบวางบิลด้วย Claude (vision)
 *
 * ⚠️ ผลลัพธ์จากที่นี่เป็น "ข้อเสนอให้ตรวจสอบ" เท่านั้น ห้ามบันทึกลงฐานข้อมูลเองโดยอัตโนมัติเด็ดขาด —
 * เป็นข้อมูลการเงินที่ผิดแล้วตามแก้ยาก (ใบกำกับภาษีออกไปแล้ว/แจ้งลูกค้าไปแล้ว) route นี้จึงคืนค่ากลับ
 * ไปเติมในฟอร์มให้คนกดยืนยันอีกชั้นเสมอ
 *
 * ⚠️ ฟีเจอร์นี้ทำงานเฉพาะเมื่อมี ANTHROPIC_API_KEY ในเครื่องเซิร์ฟเวอร์ — ถ้าไม่ได้ตั้งไว้ ทั้งระบบต้อง
 * ยังทำงานได้ปกติทุกอย่าง แค่ปุ่มนี้ไม่โผล่ (ดู isEnabled) ไม่ใช่พังทั้งหน้า
 */
const Anthropic = require("@anthropic-ai/sdk");

// ⚠️ ตั้งเป็นค่าคงที่ไว้ที่เดียว — ถ้าวันหนึ่งจะเปลี่ยนรุ่น เปลี่ยนที่นี่จุดเดียว
const MODEL = "claude-sonnet-5-5"; // ✅ (19 ต.ค. 2569 ผู้ใช้เลือก Sonnet — ถูกกว่า Opus หลายเท่า อ่านใบเสนอราคา/ใบวางบิลได้ดี)

const isEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY);

let client = null;
const getClient = () => {
  if (!client) client = new Anthropic.Anthropic();
  return client;
};

/**
 * ✅ ใช้ "strict tool use" แทนการให้ตอบเป็นข้อความแล้วมาแกะเอง — API การันตีว่า input ที่ได้ตรงตาม
 * schema เป๊ะ ไม่ต้องเขียน parser เดาเอาเองว่าโมเดลจะตอบรูปแบบไหน (ซึ่งพังทันทีที่รูปแบบเปลี่ยน)
 *
 * 🔁 (17 พ.ย. 2569 ผู้ใช้: "ให้ AI อ่านยอดได้ กรณีที่บิลมีหลายบิล แต่บันทึกเป็นยอดรวม")
 *    อ่านได้หลายไฟล์ในครั้งเดียว — AI แยกเป็น "รายใบ" (ใบเดียวกันที่ถ่ายซ้ำ/หลายหน้า รวมเป็นรายการเดียว)
 *    ส่วน "ยอดรวม" คิดในโค้ดเอง (ไม่ให้ AI บวกเลข) → เลขที่รวมทุกใบ · ยอดก่อน VAT รวม · วันที่ล่าสุด
 */
const invoiceItem = {
  type: "object",
  properties: {
    files: { type: "array", items: { type: "integer" }, description: "ลำดับไฟล์ที่เป็นของใบนี้ (เริ่ม 1) — ใบเดียวกันที่อยู่หลายไฟล์ใส่ทุกลำดับ" },
    kind: { type: "string", enum: ["bill", "tax_invoice", "receipt"], description: "ชนิดเอกสาร: bill = ใบวางบิล/ใบแจ้งหนี้ · tax_invoice = ใบกำกับภาษี (รวมใบแจ้งหนี้/ใบกำกับภาษีในใบเดียว) · receipt = ใบเสร็จรับเงิน (รวมใบเสร็จ/ใบกำกับภาษีในใบเดียว)" },
    invoiceNo: { type: "string", description: "เลขที่ใบวางบิล/ใบแจ้งหนี้/ใบกำกับภาษี ไม่พบให้ใส่ค่าว่าง" },
    invoicedAt: { type: "string", description: "วันที่บนเอกสาร รูปแบบ YYYY-MM-DD (แปลง พ.ศ. เป็น ค.ศ.) ไม่พบให้ใส่ค่าว่าง" },
    amountBeforeVat: { type: "number", description: "ยอดรวมก่อนภาษีมูลค่าเพิ่มของใบนี้ (บาท) ไม่พบให้ใส่ 0" },
    totalInclVat: { type: "number", description: "จำนวนเงินรวมทั้งสิ้นที่รวม VAT แล้วของใบนี้ (บาท) ก่อนหัก ณ ที่จ่าย ไม่พบให้ใส่ 0" },
    vatRate: { type: "number", description: "อัตรา VAT ของใบนี้ เช่น 7 · ไม่มี VAT ให้ใส่ 0" },
    whtRate: { type: "number", description: "อัตราภาษีหัก ณ ที่จ่ายของใบนี้ เช่น 3 · ไม่ปรากฏให้ใส่ 0" },
  },
  required: ["files", "kind", "invoiceNo", "invoicedAt", "amountBeforeVat", "totalInclVat", "vatRate", "whtRate"],
  additionalProperties: false,
};
const EXTRACT_TOOL = {
  name: "record_invoices",
  description: "บันทึกตัวเลขที่อ่านได้จากใบวางบิล/ใบแจ้งหนี้ — หนึ่งรายการต่อหนึ่งใบ (ไม่ใช่ต่อหนึ่งไฟล์)",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      found: { type: "boolean", description: "อ่านใบวางบิลจากไฟล์ที่ให้มาได้อย่างน้อย 1 ใบหรือไม่" },
      invoices: { type: "array", items: invoiceItem, description: "ใบวางบิลแต่ละใบที่อ่านได้ (ไม่ซ้ำกัน)" },
      customerMatch: { type: "string", enum: ["yes", "no", "unclear"], description: "ลูกค้า/โครงการบนเอกสารตรงกับงานที่แนบหรือไม่ (ไม่ได้บอกงาน/อ่านไม่ชัด = unclear)" },
      customerOnDoc: { type: "string", description: "ชื่อลูกค้าบนเอกสาร ไม่พบให้ใส่ค่าว่าง" },
      confidence: { type: "string", enum: ["high", "medium", "low"], description: "ความมั่นใจในตัวเลขที่อ่านได้โดยรวม" },
      note: { type: "string", description: "สิ่งที่ควรให้คนตรวจซ้ำ เช่น ตัวเลขเบลอ ไฟล์ซ้ำกัน ไฟล์ไหนไม่ใช่ใบวางบิล" },
    },
    required: ["found", "invoices", "customerMatch", "customerOnDoc", "confidence", "note"],
    additionalProperties: false,
  },
};

const SYSTEM = `คุณคือผู้ช่วยฝ่ายบัญชีของบริษัทรับเหมางานระบบในประเทศไทย
อ่านตัวเลขจากรูปหรือ PDF ใบวางบิล/ใบแจ้งหนี้/ใบกำกับภาษี/ใบเสร็จที่ให้มา (อาจมีหลายไฟล์ แต่ละไฟล์มีป้าย "ไฟล์ที่ N")
แล้วบันทึกผ่านเครื่องมือ record_invoices เสมอ — ห้ามตอบเป็นข้อความอย่างเดียว

กติกาที่ห้ามพลาด:
- หนึ่งรายการ = หนึ่งใบ (หนึ่งเลขที่เอกสาร) · ใบเดียวกันที่ถ่ายซ้ำ/เป็นสำเนา/ต่อหลายหน้า ให้รวมเป็นรายการเดียว แล้วใส่ลำดับไฟล์ทั้งหมดใน files
- อย่าบวกยอดหลายใบเข้าด้วยกันเอง — ใส่ยอดของแต่ละใบแยกรายการ ระบบจะรวมให้
- "ยอดก่อน VAT" คือยอดรวมสินค้า/บริการหลังหักส่วนลดแล้ว ก่อนบวกภาษีมูลค่าเพิ่ม (มักเขียนว่า "จำนวนเงินหลังหักส่วนลด" / "มูลค่าก่อนภาษี") ไม่ใช่ยอดสุทธิท้ายบิลหรือยอดหลังหัก ณ ที่จ่าย
- "ยอดรวม VAT" (totalInclVat) อ่านจากช่องจำนวนเงินรวมทั้งสิ้นที่พิมพ์ไว้ อย่าคำนวณเอง
- แยกชนิดเอกสาร (kind) จากหัวเอกสาร — ใบวางบิล ใบกำกับภาษี และใบเสร็จของงานเดียวกันคนละเลขที่ ให้ใส่แยกรายการ
- เอกสารไทยมักใช้ปี พ.ศ. — ต้องลบ 543 ให้เป็น ค.ศ. ก่อนเสมอ
- ถ้าตัวเลขช่องไหนอ่านไม่ชัดหรือไม่มีในเอกสาร ห้ามเดา ให้ใส่ 0 หรือค่าว่าง แล้วอธิบายไว้ใน note
- ไฟล์ที่ไม่ใช่ใบวางบิล ไม่ต้องใส่เป็นรายการ ให้บอกใน note · ถ้าไม่มีใบไหนอ่านได้เลย ให้ found = false`;

const MAX_FILES = 8;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const normNo = (v) => String(v || "").replace(/\s+/g, "").toUpperCase();
/** ค่าที่พบบ่อยที่สุด (อัตรา VAT/หัก ณ ที่จ่าย) — ทุกใบเท่ากันก็ได้ค่านั้น */
const mostCommon = (list) => {
  const count = new Map();
  list.forEach((v) => count.set(v, (count.get(v) || 0) + 1));
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
};

const KIND_LABEL = { bill: "ใบวางบิล", tax_invoice: "ใบกำกับภาษี", receipt: "ใบเสร็จ" };

/** ยอดก่อน VAT + รวม VAT ของใบ — อ่านได้ช่องเดียวถอดอีกช่องให้ · อ่านได้ทั้งคู่แล้วไม่ลงตัว = เตือนให้ตรวจ */
function moneyOf(x, notes) {
  const rate = Number(x.vatRate) || 0;
  let base = round2(Math.max(0, Number(x.amountBeforeVat) || 0));
  let total = round2(Math.max(0, Number(x.totalInclVat) || 0));
  if (!base && total) { base = round2(total / (1 + rate / 100)); notes.push(`ใบ ${x.invoiceNo || "ไม่มีเลขที่"} ไม่แสดงยอดก่อน VAT — ถอดจากยอดรวมให้`); }
  else if (base && !total) total = round2(base * (1 + rate / 100));
  else if (base && Math.abs(base * (1 + rate / 100) - total) > 1) notes.push(`ใบ ${x.invoiceNo || "ไม่มีเลขที่"} ยอดก่อน VAT กับยอดรวมไม่ลงตัว — ตรวจกับเอกสาร`);
  return { amountBeforeVat: base, totalInclVat: total };
}

/** รวมผลรายใบเป็นค่าที่เติมในฟอร์ม (คิดในโค้ด ไม่ให้ AI บวกเลขเอง) */
function combine(input, fileCount) {
  const notes = [String(input?.note || "").trim()].filter(Boolean);
  if (input?.customerMatch === "no") notes.unshift(`ชื่อลูกค้าบนเอกสาร${input.customerOnDoc ? ` (${String(input.customerOnDoc).trim()})` : ""} ไม่ตรงกับงานนี้ — อาจแนบผิดงาน`);
  const seen = new Set();
  const invoices = [];
  (Array.isArray(input?.invoices) ? input.invoices : []).forEach((x) => {
    const key = normNo(x.invoiceNo);
    if (key && seen.has(key)) {
      // ใบเดียวกันอยู่หลายไฟล์ — นับยอดครั้งเดียว แต่จำลำดับไฟล์ไว้
      const first = invoices.find((v) => normNo(v.invoiceNo) === key);
      (x.files || []).forEach((n) => { if (Number.isInteger(n) && n >= 1 && n <= fileCount && !first.files.includes(n)) first.files.push(n); });
      notes.push(`เลขที่ ${x.invoiceNo} ซ้ำกัน — นับยอดครั้งเดียว`);
      return;
    }
    if (key) seen.add(key);
    invoices.push({
      files: (x.files || []).filter((n) => Number.isInteger(n) && n >= 1 && n <= fileCount),
      invoiceNo: String(x.invoiceNo || "").trim(),
      invoicedAt: /^\d{4}-\d{2}-\d{2}$/.test(String(x.invoicedAt || "")) ? x.invoicedAt : "",
      kind: KIND_LABEL[x.kind] ? x.kind : "bill",
      ...moneyOf(x, notes),
      vatRate: Number(x.vatRate) || 0,
      whtRate: Number(x.whtRate) || 0,
    });
  });
  const found = Boolean(input?.found) && invoices.length > 0;
  if (!found) return { found: false, note: notes.join(" · ") || "อ่านใบวางบิลจากไฟล์ที่ให้มาไม่ได้", invoices: [], fileCount };
  // ใบวางบิล + ใบกำกับภาษี + ใบเสร็จ ของเงินก้อนเดียวกัน แนบมาด้วยกันเป็นปกติ — นับยอดจากชนิดเดียว ไม่บวกซ้ำ
  const kinds = ["bill", "tax_invoice", "receipt"].filter((k) => invoices.some((x) => x.kind === k));
  const counted = invoices.filter((x) => x.kind === kinds[0]);
  const sumOf = (list) => round2(list.reduce((sum, x) => sum + x.amountBeforeVat, 0));
  invoices.forEach((x) => { x.counted = x.kind === kinds[0]; });
  kinds.slice(1).forEach((k) => {
    const other = sumOf(invoices.filter((x) => x.kind === k));
    notes.push(Math.abs(other - sumOf(counted)) <= 1
      ? `มี${KIND_LABEL[k]}แนบด้วย ยอดตรงกับ${KIND_LABEL[kinds[0]]} (ไม่นับซ้ำ)`
      : `ยอด${KIND_LABEL[k]} (${other.toLocaleString("th-TH")}) ไม่ตรงกับ${KIND_LABEL[kinds[0]]} (${sumOf(counted).toLocaleString("th-TH")}) — ตรวจก่อนบันทึก`);
  });
  const vats = counted.map((x) => x.vatRate);
  const whts = counted.map((x) => x.whtRate);
  if (new Set(vats).size > 1) notes.push(`อัตรา VAT ไม่เท่ากันทุกใบ (${[...new Set(vats)].join("% / ")}%) — ตรวจก่อนบันทึก`);
  if (new Set(whts).size > 1) notes.push(`อัตราหัก ณ ที่จ่ายไม่เท่ากันทุกใบ (${[...new Set(whts)].join("% / ")}%) — ตรวจก่อนบันทึก`);
  if (counted.some((x) => !(x.amountBeforeVat > 0))) notes.push("มีบางใบที่อ่านยอดไม่ได้ — ยอดรวมยังไม่รวมใบนั้น");
  const dates = counted.map((x) => x.invoicedAt).filter(Boolean).sort();
  return {
    found: true,
    invoiceNo: [...new Set(counted.map((x) => x.invoiceNo).filter(Boolean))].join(", "),
    invoicedAt: dates[dates.length - 1] || "",
    amountBeforeVat: sumOf(counted),
    totalInclVat: round2(counted.reduce((sum, x) => sum + x.totalInclVat, 0)),
    vatRate: mostCommon(vats),
    whtRate: mostCommon(whts),
    // แนบผิดงานหรือยอดไม่ลงตัว = ไม่ถือว่ามั่นใจสูง (หน้าจอขึ้นสีเตือน)
    confidence: input?.customerMatch === "no" ? "low" : ["high", "medium", "low"].includes(input?.confidence) ? input.confidence : "low",
    customerMatch: ["yes", "no"].includes(input?.customerMatch) ? input.customerMatch : "unclear",
    note: notes.join(" · "),
    invoices,
    fileCount,
  };
}

/**
 * @param {{fileUrl, fileType, fileName}[]} files ใบวางบิล รูปหรือ PDF (Cloudinary) — 1 ไฟล์ขึ้นไป (สูงสุด MAX_FILES)
 * @param {{company, site}} job งานที่แนบไฟล์นี้ — ให้ AI ดูว่าลูกค้าบนเอกสารตรงกับงานไหม (กันแนบผิดงาน)
 * @returns {Promise<object>} ค่ารวมที่เติมในฟอร์ม + รายใบ (invoices) + confidence/note ให้คนตรวจซ้ำ
 */
async function scanInvoiceFiles(files, job = {}) {
  const { toContentBlocks, createMessage } = require("./aiFileSource");
  const list = (files || []).slice(0, MAX_FILES);
  const content = [];
  for (let i = 0; i < list.length; i += 1) {
    // 🐛 (19 ต.ค. 2569) ส่ง base64 ที่ดึงเอง (รูปย่อจาก Cloudinary) แทน URL — URL ตรงถูกปฏิเสธเมื่อรูปใหญ่/ไฟล์ raw · รูปยาวตัดเป็นช่วง
    content.push({ type: "text", text: `ไฟล์ที่ ${i + 1}:` });
    // eslint-disable-next-line no-await-in-loop -- ดึงทีละไฟล์ กันยิงพร้อมกันจนหน่วยความจำพุ่ง
    content.push(...(await toContentBlocks(list[i])));
  }
  const customer = [job.company, job.site].filter((x) => x && x !== "-").join(" / ");
  if (customer) content.push({ type: "text", text: `งานที่แนบไฟล์เหล่านี้เป็นของลูกค้า/โครงการ: ${customer}\nดูว่าชื่อลูกค้าหรือโครงการบนเอกสารตรงกับงานนี้หรือไม่ แล้วใส่ใน customerMatch (สะกดต่างเล็กน้อย/ชื่อย่อ/ภาษาอังกฤษ-ไทย ถือว่าตรง)` });
  content.push({ type: "text", text: list.length > 1
    ? `มีทั้งหมด ${list.length} ไฟล์ — อ่านทุกใบแล้วบันทึกผ่านเครื่องมือ record_invoices (หนึ่งรายการต่อหนึ่งใบ)`
    : "อ่านใบวางบิลในไฟล์นี้แล้วบันทึกผ่านเครื่องมือ record_invoices" });

  const res = await createMessage(getClient(), {
    model: MODEL,
    max_tokens: 4000,
    system: SYSTEM,
    tools: [EXTRACT_TOOL],
    // ⚠️ Claude Sonnet 5.5 ไม่รับการบังคับเครื่องมือ (tool_choice "tool"/"any" = 400) — ใช้ auto + strict
    //    และสั่งในคำสั่งระบบให้เรียกเครื่องมือเสมอ
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content }],
  });

  const call = res.content.find((b) => b.type === "tool_use" && b.name === EXTRACT_TOOL.name);
  if (!call) return { found: false, note: "โมเดลไม่ได้ส่งผลลัพธ์กลับมาในรูปแบบที่ใช้ได้ — ลองใหม่อีกครั้ง", invoices: [], fileCount: list.length };
  return combine(call.input, list.length);
}

module.exports = { scanInvoiceFiles, isEnabled, MODEL, MAX_FILES, combine };
