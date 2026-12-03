/**
 * ServiceReportScan.js — ให้ AI อ่านใบ Service Report ที่ช่างแนบ (รูปถ่าย/สแกน/PDF · ลายมือ) แล้วสรุปเป็นข้อมูลมีโครงสร้าง
 *
 * ✅ (25 ต.ค. 2569 ผู้ใช้: "ทำระบบให้อ่าน Service Report ของช่าง แล้วให้กดสร้างสรุปออกมาเป็น PDF ทำให้สมบูรณ์ที่สุด")
 * 🔁 (25 ต.ค. 2569 ผู้ใช้: "เอาแค่เนื้อหารายละเอียดงานที่ทำ ไม่ต้องอ่านหัวกระดาษ และท้ายกระดาษ ... และสรุปปัญหาที่พบ")
 *    • อ่านเฉพาะ "เนื้อหา" = รายละเอียดงานที่ทำ + ปัญหาที่พบ/อุปกรณ์ที่ต้องเปลี่ยน
 *    • ไม่อ่านหัวกระดาษ (โครงการ วันที่ เวลา ผู้ติดต่อ ประเภทงาน ระบบ) — ข้อมูลพวกนี้ระบบมีอยู่แล้วจากงาน
 *      ไม่อ่านท้ายกระดาษ (ลายเซ็น ความเห็นลูกค้า ชื่อช่าง) — ลายมือส่วนนี้อ่านผิดง่ายและไม่ใช้ในรายงาน
 *    • อ่าน "ทุกไฟล์" ของงานพร้อมกัน (ใบเดียวมักหลายหน้า · มีแผ่นต่อ · งานหลายวันมีหลายใบ)
 *    • ผลใช้ได้ทั้ง PDF และ Excel: งานที่ทำเป็นข้อๆ · ปัญหาแยกแถวละ 1 จุด/1 รายการอุปกรณ์ (จำนวนแยกเลข/หน่วย)
 *    • สิ่งที่อ่านไม่ชัด ต้องบอกใน reviewNotes — ห้ามเดา (เอกสารนี้ส่งลูกค้าได้)
 * 💰 (25 ต.ค. 2569 ผู้ใช้: "ทำให้ประหยัดขึ้น 2 เท่า" · "แต่ยังอ่านรายละเอียดชัด ไม่เพี้ยนนะ")
 *    ส่วนที่แพงที่สุดคือ "ข้อความขาออก" ($10/ล้าน token เทียบขาเข้า $2) ไม่ใช่รูป จึงลดตรงนั้น:
 *    • การคิดก่อนตอบ: adaptive + effort "medium" (เดิมค่าเริ่มต้น high คิดยาวทุกครั้ง) — ยังคิดได้เมื่อใบยาก
 *    • ผลลัพธ์กระชับ: ห้ามเขียนซ้ำระหว่างสรุปกับรายข้อ · จุดที่ต้องตรวจเฉพาะที่สงสัยจริง
 *    • คำสั่ง/คำอธิบายช่องสั้นลง (ส่งทุกครั้ง)
 *    • ⚠️ "ไม่ย่อรูป" โดยตั้งใจ — ลายมือ/ตัวเลขเล็กต้องคมเท่าเดิม
 *    • บันทึก token และค่าใช้จ่ายจริงทุกครั้ง (usage) — หน้าจอแสดงให้เห็น ใช้ตรวจว่าประหยัดได้จริง
 * 🔁 (3 ธ.ค. 2569 ผู้ใช้: "สรุปด้วย AI ยังไม่ละเอียด · แยกแยะว่าอันไหนควรมีเลขกำกับแถว อันไหนควรเป็นหัวข้อ ให้มืออาชีพ
 *    อ่านง่าย · อันไหนกำกวมให้เตือนก่อนว่าต้องการแก้ไขไหม หรือแสดงให้ดู")
 *    • งานที่ทำ = workSections: หัวข้อ + รูปแบบ (เลขข้อ/จุด/ย่อหน้า) + รายการ + รายละเอียดย่อย ตามโครงที่ช่างจดจริง
 *    • จุดกำกวมผูกกับบรรทัดนั้นเลย (unclear) พร้อมทางเลือกที่น่าจะเป็น — หน้าจอให้คนเลือก/แก้ก่อนออกเอกสาร
 *    • workDone (รายการแบน) ยังสร้างให้เสมอจาก workSections — รายงานรวม/ของเดิมใช้ต่อได้
 * ⚠️ ผลเป็น "ร่าง" เสมอ คนต้องตรวจ/แก้แล้วกดยืนยันเอง (routes/calendarEvent/workflow.js)
 * ⚠️ ไม่มี ANTHROPIC_API_KEY = ปิดฟีเจอร์ ระบบอื่นทำงานปกติ
 */
const Anthropic = require("@anthropic-ai/sdk");
const { MODEL } = require("./InvoiceScan");
const { toContentBlocks, createMessage, isPdfFile, isImageFile } = require("./aiFileSource");

let client = null;
const getClient = () => {
  if (!client) client = new Anthropic.Anthropic();
  return client;
};

const MAX_FILES = 12;
const ISSUE_STATUSES = ["fixed", "pending", "need_quote", "unknown"];

const str = (description) => ({ type: "string", description });
const strArr = (description) => ({ type: "array", items: { type: "string" }, description });

const STYLES = ["numbered", "bullet", "text"];

/** จุดที่อ่านได้หลายแบบ/ไม่แน่ใจ ของบรรทัดนั้น — คนเลือกหรือแก้ก่อนออกเอกสาร */
const unclearSchema = {
  type: "array",
  description: "จุดกำกวมของบรรทัดนี้ · ชัดเจนทั้งหมด = []",
  items: {
    type: "object",
    properties: {
      fragment: str("คำ/ตัวเลขที่ไม่แน่ใจ คัดลอกตรงตัวจากข้อความของบรรทัดนี้ (ต้องเป็นส่วนหนึ่งของข้อความ)"),
      options: strArr("คำอื่นที่เป็นไปได้ 0–3 แบบ ใช้แทน fragment ได้ทันที"),
      reason: str("สั้นๆ ทำไมไม่แน่ใจ เช่น 'เลข 1 หรือ 7' 'คำย่อ MN อาจเป็น Module หรือ Monitor'"),
      file: { type: "integer", description: "เลขไฟล์" },
    },
    required: ["fragment", "options", "reason", "file"],
  },
};

const SUMMARY_TOOL = {
  name: "record_service_report",
  description: "บันทึกเนื้อหางานที่ทำและปัญหาที่พบ จาก Service Report ทุกไฟล์ของงานนี้",
  input_schema: {
    type: "object",
    properties: {
      found: { type: "boolean", description: "เป็นใบ Service Report และอ่านเนื้อหาได้" },
      fileChecks: {
        type: "array",
        description: "ไฟล์ละ 1 แถว ครบทุกไฟล์ — ยืนยันว่าเปิดอ่านครบ และบอกตรงๆ ว่าไฟล์ไหนอ่านไม่ได้",
        items: {
          type: "object",
          properties: {
            no: { type: "integer", description: "เลขไฟล์ (ไฟล์ที่ N)" },
            status: { type: "string", enum: ["ok", "partial", "unreadable"], description: "อ่านได้ครบ / อ่านได้บางส่วน / อ่านไม่ได้" },
            note: str("สั้นมาก: มีเนื้อหาอะไร เช่น 'Tower 2 ตรวจ Smoke ชั้น 10–20' · ถ้าอ่านไม่ได้ บอกสาเหตุและส่วนที่อ่านไม่ได้ เช่น 'ภาพเบลอ อ่านครึ่งล่างไม่ได้'"),
          },
          required: ["no", "status", "note"],
        },
      },
      summary: str("ภาพรวมงาน 1 ประโยคสั้น (ทำอะไร ที่ระบบไหน ผลรวมเป็นอย่างไร)"),
      workSections: {
        type: "array",
        description: "รายละเอียดงานที่ทำทั้งหมด จัดเป็นหัวข้อ ต้องมีอย่างน้อย 1 หัวข้อและ 1 รายการ",
        items: {
          type: "object",
          properties: {
            heading: str("ชื่อหัวข้อ (พื้นที่/อาคาร/ระบบ/ตู้/ช่วงงาน) · ทั้งใบมีเรื่องเดียวและช่างไม่ได้แบ่ง = ค่าว่าง"),
            style: { type: "string", enum: STYLES, description: "numbered = ขั้นตอน/รายการตรวจที่นับได้หรือช่างใส่เลขไว้ · bullet = ค่าวัด/ผลตรวจ/ข้อมูลที่ไม่เรียงลำดับ · text = คำอธิบายต่อเนื่อง" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: str("ใจความหลัก 1 เรื่อง ไม่ต้องใส่เลขข้อหรือขีดนำหน้า"),
                  details: strArr("รายละเอียดย่อยของข้อนี้ (ค่าก่อน-หลัง ตำแหน่ง รุ่น จำนวน ผล) ข้อละ 1 เรื่อง · ไม่มี = []"),
                  unclear: unclearSchema,
                },
                required: ["text", "details", "unclear"],
              },
            },
          },
          required: ["heading", "style", "items"],
        },
      },
      issueSummary: str("สรุปปัญหา 1 ประโยคสั้น · ไม่มีปัญหาให้ค่าว่าง"),
      issues: {
        type: "array",
        description: "ทุกปัญหา/จุดค้าง/อุปกรณ์เสีย ต้องมีแถวที่นี่ (1 แถว = 1 จุด หรือ 1 รุ่นอุปกรณ์) — อย่าเขียนไว้แค่ใน issueSummary",
        items: {
          type: "object",
          properties: {
            location: str("ตำแหน่ง ไม่มีให้ค่าว่าง"),
            problem: str("อาการ/ปัญหา"),
            part: str("อุปกรณ์/รุ่น ไม่มีให้ค่าว่าง"),
            qty: str("จำนวน+หน่วย เช่น '85 ตัว' ไม่มีให้ค่าว่าง"),
            status: { type: "string", enum: ISSUE_STATUSES, description: "แก้แล้ว/ยังค้าง/ต้องเสนอราคา/ไม่ระบุ" },
            unclear: unclearSchema,
          },
          required: ["location", "problem", "part", "qty", "status", "unclear"],
        },
      },
      reviewNotes: strArr("ข้อสังเกตที่ไม่ผูกกับบรรทัดใด เช่น ใบขัดแย้งกันเอง/ยอดรวมไม่ตรง ระบุไฟล์ สั้นๆ ไม่เกิน 5 ข้อ (จุดกำกวมของบรรทัดให้ใส่ใน unclear)"),
      confidence: { type: "string", enum: ["high", "medium", "low"] },
    },
    required: ["found", "fileChecks", "summary", "workSections", "issueSummary", "issues", "reviewNotes", "confidence"],
  },
};

const SYSTEM = `คุณถอดใบ Service Report (ลายมือ งานระบบอาคาร Fire Alarm/CCTV ฯลฯ) ของงานเดียวกัน อาจหลายไฟล์/หลายแผ่น (ป้าย "ไฟล์ที่ N" · รูปยาวถูกตัดเป็นช่วงบนลงล่าง)
อ่านทุกไฟล์รวมเป็นงานเดียว แล้วเรียกเครื่องมือ record_service_report เสมอ

อ่านเฉพาะเนื้อหา: งานที่ทำ ผลตรวจ ตัวเลขสถานะระบบ ปัญหา อุปกรณ์ที่ต้องเปลี่ยน จุดค้าง
ข้าม: หัวกระดาษ (บริษัท เลขที่ โครงการ วันที่ เวลา ผู้ติดต่อ ช่องติ๊ก) และท้ายกระดาษ (ลายเซ็น ชื่อช่าง/ลูกค้า ความเห็นลูกค้า) รวมถึงหัว/ท้ายของแผ่นต่อ

กติกา:
- ต้องอ่านครบทุกไฟล์ทุกหน้า ทุกบรรทัด (ไม่ใช่แค่ไฟล์แรก) · ทุกเรื่องที่ช่างจดต้องอยู่ใน workSections/issues ห้ามยุบหลายบรรทัดเหลือประโยคเดียว · fileChecks ครบทุกไฟล์
- ไฟล์/ส่วนที่ถ่ายไม่ชัด เบลอ มืด ถูกตัด อ่านไม่ได้ทั้งบรรทัดขึ้นไป: บอกตรงๆ ใน fileChecks (partial/unreadable + สาเหตุ) และห้ามเดาส่วนนั้น — ระบบจะไม่ออกเอกสารจนกว่าจะถ่ายใหม่ให้ชัด
- ตัวเลข/รุ่น/จำนวนต้องตรงต้นฉบับ ห้ามเดา

จัดโครงให้เหมือนรายงานมืออาชีพ ดูจากวิธีที่ช่างจด:
- หัวข้อ (heading): บรรทัดที่ขีดเส้นใต้ ลงท้าย : อยู่เดี่ยวๆ หรือเป็นชื่อพื้นที่/อาคาร/ชั้น/ตู้/ระบบ/ช่วงวัน แล้วมีรายการตามหลัง · ใบที่เขียนต่อกันยาวแต่พูดหลายพื้นที่/หลายระบบ ให้แยกหัวข้อให้ตามเนื้อหา · งานหลายวันแยกหัวข้อตามวันที่เขียนไว้
- เลขข้อ (numbered): ช่างใส่เลข/ขีดเรียง หรือเป็นขั้นตอน/รายการงานที่ทำทีละอย่าง — เรียงตามใบ 1 บรรทัดต่อ 1 งาน
- จุด (bullet): ค่าที่วัดได้ จำนวนอุปกรณ์ ผลทดสอบ สถานะ ที่ลำดับไม่มีความหมาย
- ย่อหน้า (text): คำอธิบาย/หมายเหตุต่อเนื่อง
- รายละเอียดของงานข้อเดียวกัน (ตำแหน่ง ค่าก่อน→หลัง รุ่น จำนวน ผล) ใส่ใน details ของข้อนั้น อย่าแยกเป็นข้อใหม่
- เลขข้อ/ขีด/จุดนำหน้าที่ช่างเขียน ไม่ต้องใส่ในข้อความ (ระบบใส่ให้)
- แก้สะกดผิด/คำย่อที่แน่ใจได้ ใช้ภาษาสุภาพ ประโยคสั้น คงความหมายเดิม ห้ามเติมสิ่งที่ไม่ได้เขียน
- summary/issueSummary เป็นภาพรวมสั้นๆ เท่านั้น รายละเอียดอยู่ในหัวข้อ/รายการ

จุดกำกวม (unclear): คำหรือตัวเลขที่อ่านได้มากกว่า 1 แบบ คำย่อที่ตีความได้หลายอย่าง ประโยคที่ไม่รู้ว่าหมายถึงอุปกรณ์/ตำแหน่งไหน จำนวนที่ขัดกันเอง
→ เขียนแบบที่น่าจะใช่ที่สุดไว้ในข้อความ แล้วใส่ unclear ของบรรทัดนั้น (fragment ต้องคัดลอกตรงตัวจากข้อความ) พร้อมทางเลือก · อย่าปล่อยผ่านเงียบๆ และอย่าใส่จุดที่อ่านชัดอยู่แล้ว

ตัวอย่าง workSections: { heading: "Tower 1 – ตู้ FCP", style: "numbered", items: [ { text: "ตรวจตู้ FCP", details: ["พบ Trouble 12 จุด", "แก้ไขแล้วเหลือ 3 จุด"], unclear: [] }, { text: "ทดสอบ Smoke Detector ชั้น 10–20 ทำงานปกติ", details: [], unclear: [{ fragment: "10–20", options: ["10–26"], reason: "เลข 0 หรือ 6", file: 1 }] } ] }
ตัวอย่าง issues: { location: "Tower 2", problem: "ระบบเสียง Bell ใช้งานไม่ได้ สายถูกลอก", part: "Bell", qty: "", status: "need_quote", unclear: [] }
- อุปกรณ์ที่ต้องเปลี่ยนแยกแถวละรุ่น และแยกตามตำแหน่ง (Tower/อาคาร) ถ้าเขียนจำนวนแยกไว้ — ห้ามรวมหลายตำแหน่งไว้ในข้อความ problem · จุดค้างแยกแถวตามตำแหน่ง · ถ้าใบมีสรุปยอดรวมอยู่แล้ว ไม่ต้องเพิ่มแถวยอดรวมซ้ำ
- ไม่ใช่ Service Report หรืออ่านไม่ได้ ให้ found = false`;

const scannableFiles = (files) => (files || []).filter((f) => f?.fileUrl && (isPdfFile(f) || isImageFile(f))).slice(0, MAX_FILES);

/**
 * @param {Array<{fileName, fileUrl, fileType}>} files ไฟล์ Service Report ทั้งงาน (เรียงตามเวลาแนบ)
 * @returns {Promise<object>} ข้อมูลตาม SUMMARY_TOOL + fileCount
 */
async function scanServiceReport(files) {
  const list = scannableFiles(files);
  if (!list.length) return { ...normalize({ found: false, reviewNotes: ["ไม่มีไฟล์รูปหรือ PDF ให้อ่าน"] }), fileCount: 0 };
  const content = [];
  for (let i = 0; i < list.length; i += 1) {
    content.push({ type: "text", text: `ไฟล์ที่ ${i + 1}: ${list[i].fileName || ""}` });
    content.push(...(await toContentBlocks(list[i])));
  }
  content.push({ type: "text", text: `รวม ${list.length} ไฟล์ — อ่านเฉพาะเนื้อหา (งานที่ทำ + ปัญหาที่พบ) ทั้งหมดเป็นงานเดียว แล้วบันทึกผ่านเครื่องมือ record_service_report` });

  const params = {
    model: MODEL,
    max_tokens: 16000, // รายละเอียดครบทุกบรรทัด (เดิม 8000 ใบหลายแผ่นอาจถูกตัดกลางคัน)
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    system: SYSTEM,
    tools: [SUMMARY_TOOL],
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content }],
  };
  let res;
  try {
    res = await createMessage(getClient(), params);
  } catch (err) {
    // กันรุ่นที่ไม่รับการตั้งระดับการคิด — อ่านต่อได้แบบค่าเริ่มต้น (แพงขึ้นแต่ไม่พัง)
    if (err?.status !== 400 || !/effort|output_config|thinking/i.test(String(err?.error?.error?.message || err?.message || ""))) throw err;
    const { thinking, output_config: oc, ...rest } = params;
    res = await createMessage(getClient(), rest);
  }
  // ยาวเกินโควตา = ผลไม่ครบ ห้ามบันทึกเป็นสรุป (จะดูเหมือนครบทั้งที่ขาด)
  if (res.stop_reason === "max_tokens") {
    const err = new Error("max_tokens");
    err.userMessage = "Service Report ของงานนี้ยาวมาก AI อ่านไม่จบในครั้งเดียว — ลองอ่านใหม่อีกครั้ง หรือลดจำนวนไฟล์ที่ซ้ำกัน";
    throw err;
  }
  const call = res.content.find((b) => b.type === "tool_use" && b.name === SUMMARY_TOOL.name);
  if (!call) {
    const err = new Error("no tool call");
    err.userMessage = res.stop_reason === "refusal" ? "AI ปฏิเสธการอ่านไฟล์นี้" : "AI ไม่ได้ส่งผลสรุปกลับมา กรุณาลองใหม่";
    throw err;
  }
  return { ...normalize(call.input || {}), fileCount: list.length, usage: usageOf(res.usage) };
}

/** token ที่ใช้จริง + ค่าใช้จ่าย (USD) ตามราคา Sonnet 5.5: เข้า $2 · ออก $10 · เขียนแคช $2.5 · อ่านแคช $0.2 ต่อล้าน token */
function usageOf(u = {}) {
  const input = u.input_tokens || 0;
  const output = u.output_tokens || 0;
  const cacheWrite = u.cache_creation_input_tokens || 0;
  const cacheRead = u.cache_read_input_tokens || 0;
  const costUsd = (input * 2 + output * 10 + cacheWrite * 2.5 + cacheRead * 0.2) / 1e6;
  return { input, output, cacheWrite, cacheRead, costUsd: Math.round(costUsd * 10000) / 10000 };
}

/** หัวข้อ/รายการ → รายการแบน 1 บรรทัดต่อ 1 ข้อ (หัวข้อนำหน้า) — ให้รายงานรวม/หน้าจอรุ่นก่อนใช้ต่อได้ */
const flattenSections = (sections) => sections.flatMap((sec) => sec.items.map((it) => `${sec.heading ? `${sec.heading}: ` : ""}${it.text}${it.details.length ? ` (${it.details.join(" · ")})` : ""}`));

/**
 * ของใหม่ = workSections · ของเดิม (ก่อน 3 ธ.ค. 2569) มีแค่ workDone → หัวข้อว่าง 1 หัวข้อแบบเลขข้อ
 * ⚠️ หน้าจอรุ่นเก่าแก้ workDone แล้วส่งมาพร้อม workSections เดิม — ยึด workDone ที่คนแก้ ไม่ให้งานที่แก้หาย
 */
function normalizeSections(d, { s, sArr, arr, pick, unclearOf }) {
  let budget = 300;
  const sections = arr(d.workSections).map((sec) => ({
    heading: s(sec?.heading, 160),
    style: pick(sec?.style, STYLES, "numbered"),
    items: arr(sec?.items).map((it) => ({ text: s(it?.text, 800), details: sArr(it?.details, 400).slice(0, 20), unclear: unclearOf(it?.unclear) }))
      .filter((it) => it.text && (budget -= 1) >= 0),
  })).filter((sec) => sec.items.length).slice(0, 40);
  const flat = flattenSections(sections);
  const legacy = sArr(d.workDone, 3000);
  const legacyEdited = legacy.length && JSON.stringify(legacy) !== JSON.stringify(flat.map((x) => x.slice(0, 3000)));
  if (sections.length && !(legacyEdited && d.workSectionsEdited !== true && Array.isArray(d.workDone))) return sections;
  return legacy.length ? [{ heading: "", style: "numbered", items: legacy.slice(0, 300).map((text) => ({ text: text.slice(0, 800), details: [], unclear: [] })) }] : sections;
}

/** กันค่าแปลกจากโมเดล/หน้าจอ — ทุกช่องเป็นชนิดที่หน้าจอ/PDF/Excel คาดไว้เสมอ */
function normalize(d) {
  const s = (v, max = 500) => String(v ?? "").trim().slice(0, max);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const sArr = (v, max = 600) => arr(v).map((x) => s(x, max)).filter(Boolean);
  const pick = (v, list, def) => (list.includes(v) ? v : def);
  const unclearOf = (v) => arr(v).map((x) => ({
    fragment: s(x?.fragment, 200), options: sArr(x?.options, 200).slice(0, 3), reason: s(x?.reason, 200), file: Math.max(0, Math.round(Number(x?.file) || 0)),
  })).filter((x) => x.fragment).slice(0, 4);
  const sections = normalizeSections(d, { s, sArr, arr, pick, unclearOf });
  return {
    found: d.found !== false,
    fileChecks: arr(d.fileChecks).map((x) => ({
      no: Math.max(0, Math.round(Number(x?.no) || 0)), status: pick(x?.status, ["ok", "partial", "unreadable"], "ok"), note: s(x?.note, 200),
    })).filter((x) => x.no).slice(0, 12),
    summary: s(d.summary, 2000),
    workSections: sections,
    workDone: flattenSections(sections).slice(0, 300),
    issueSummary: s(d.issueSummary, 1500),
    issues: arr(d.issues).map((x) => ({
      location: s(x?.location, 160), problem: s(x?.problem, 300), part: s(x?.part, 160), qty: s(x?.qty, 40),
      status: pick(x?.status, ISSUE_STATUSES, "unknown"), unclear: unclearOf(x?.unclear),
    })).filter((x) => x.problem || x.part).slice(0, 200),
    reviewNotes: sArr(d.reviewNotes, 300).slice(0, 12),
    confidence: pick(d.confidence, ["high", "medium", "low"], "medium"),
  };
}

/**
 * ไฟล์ที่ AI อ่านไม่ได้/อ่านได้ไม่ครบ (ถ่ายไม่ชัด) — มี = ห้ามยืนยัน/ออกเอกสาร
 * ✅ (25 ต.ค. 2569 ผู้ใช้: "ไฟล์ไหนที่ AI อ่านไม่ได้ ... ให้บอกมาตรงๆ ว่าไม่สามารถอ่านได้ ไม่เดา · และไม่สามารถออกเอกสารให้ได้")
 */
const unreadableFiles = (d) => (d?.fileChecks || []).filter((x) => x.status === "unreadable" || x.status === "partial");

module.exports = { scanServiceReport, normalize, scannableFiles, unreadableFiles, MODEL };
