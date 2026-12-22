const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const IssuedDocument = require("../models/IssuedDocument");
const verifyToken = require("../middleware/auth");
const { can } = require("../config/roles");

const DOC_STATUSES = ["issued", "sent", "acknowledged", "cancelled"];
const DOC_TYPES = ["notice", "delivery", "contract", "scope"];
// 📜 เอกสารที่ผูกกับ "สัญญา" (ไม่ใช่งานครั้งเดียว): สัญญา + Scope of Work — ชนิดละฉบับต่อสัญญา · เลขที่ = เลขที่สัญญา
const CONTRACT_DOC_TYPES = ["contract", "scope"];
const CONTRACT_DOC_LABEL = { contract: "เอกสารสัญญา", scope: "Scope of Work" };
// ✅ (10 ธ.ค. 2569 เฟส 3) เอกสารการเงินที่ออกจากระบบ — ออก/ยกเลิกผ่าน routes/financeDocs.js เท่านั้น (ผูกกับบิล/การรับเงิน)
//    ทะเบียนนี้แสดง/ค้นหาได้ แต่ห้ามสร้าง แก้ หรือยกเลิกตรงนี้ ไม่งั้นบิลกับเอกสารจะไม่ตรงกัน
const FINANCE_TYPES = ["invoice", "tax_invoice", "receipt"];

const isAdminOrManager = (req) => can(req.user, "editDocuments");

/**
 * 📜 (22 ธ.ค. 2569 ผู้ใช้: "ออกแล้วไม่ให้ออกซ้ำกันเลขพลาด ให้แก้ไขแทน ... ให้มีสัญลักษณ์บอกให้ชัดเจนว่าสัญญาไหนออกเอกสารไปแล้ว")
 * เอกสารสัญญา (docType "contract") — เลขที่เอกสาร = เลขที่สัญญาในระบบ (ไม่ใช้เลขเดินของ DocCounter)
 *   • หนึ่งสัญญามีฉบับที่ใช้อยู่ได้ฉบับเดียว (activeForContract) · ออกแล้ว = แก้ไขฉบับเดิม (PUT /:id/revise เก็บฉบับก่อนแก้ไว้)
 *   • ห้ามออกใหม่แทน (replaceId) — เลขที่สัญญาเป็นของสัญญานั้น ออกใหม่ก็ได้เลขเดิม จะมีสองฉบับเลขเดียวกันในทะเบียน
 *   • เลขที่ต้องไม่ซ้ำกับสัญญาอื่น (ทั้งในทะเบียนและในข้อมูลงาน) และต้องตรงกับเลขที่สัญญาของสัญญานั้น
 *   • สิทธิ์ = แก้ไขสัญญาได้ (editContracts) · บันทึกลงประวัติของสัญญาทุกครั้ง
 */
const canContractDoc = (req) => can(req.user, "editContracts") || isAdminOrManager(req);
const escRe = (v) => String(v || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const actorOf = (req) => [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "";
const logToContract = async (req, contractGroupId, detail) => {
  try {
    const CalendarEvent = require("../models/Events");
    await CalendarEvent.updateMany({ contractGroupId }, { $push: { activityLog: {
      action: "contract_doc", detail, userId: String(req.user?._id || req.userId || ""), userName: req.user?.username || actorOf(req) || "ไม่ทราบชื่อ", timestamp: new Date(),
    } } });
  } catch (err) {
    console.error("⚠️ บันทึกประวัติเอกสารสัญญาไม่สำเร็จ:", err?.message);
  }
};

/**
 * ✅ (26 พ.ย. 2569 ผู้ใช้: "ทำให้สามารถติดตามแผนงานทั้งปีที่ส่งไปแล้ว มีการลงตามนี้จริงไหม")
 *    ใบแจ้งเข้างานแบบ "ระบุแค่เดือน" ที่ผูกสัญญา (formSnapshot.contractGroupId + monthRows[].time) = แผนที่ส่งลูกค้าแล้ว
 *    → เก็บสำเนา (ครั้งที่ → เดือน) ไว้ที่ทุกครั้งของสัญญา (planSentDocs) ให้หน้าแผนงานทั้งปีเทียบกับการลงงานจริง
 *    ออกใหม่แทน = ใบเดิมออกจากรายการ · ยกเลิกใบ = เอาออก · ⚠️ พลาดไม่ทำให้การออกเอกสารล้ม (แค่ log)
 */
const PLAN_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const planRowsOf = (doc) => {
  const f = doc?.formSnapshot || {};
  if (f.scheduleMode !== "months" || !f.contractGroupId) return [];
  return (f.monthRows || [])
    .filter((r) => PLAN_MONTH_RE.test(String(r?.month || "")) && Number.isInteger(Number(r?.time)) && Number(r.time) >= 1)
    .map((r) => ({ time: Number(r.time), month: String(r.month) }));
};
const syncPlanSent = async (doc, { removeIds = [] } = {}) => {
  try {
    const groupId = String(doc?.formSnapshot?.contractGroupId || "");
    if (!groupId) return;
    const CalendarEvent = require("../models/Events");
    const head = await CalendarEvent.findOne({ contractGroupId: groupId, planSentDocs: { $exists: true } }).select("planSentDocs").lean();
    const drop = new Set([String(doc._id), ...removeIds.map(String)]);
    let list = (head?.planSentDocs || []).filter((d) => !drop.has(String(d.docId)));
    const rows = planRowsOf(doc);
    if (rows.length && doc.status !== "cancelled") {
      list.push({ docId: doc._id, docNumber: doc.docNumber, issuedAt: doc.issuedAt, sentByName: doc.issuedByName || "", rows });
    }
    list = list.slice(-12);
    await CalendarEvent.updateMany({ contractGroupId: groupId }, { $set: { planSentDocs: list } });
  } catch (err) {
    console.error("⚠️ บันทึกแผนที่ส่งลูกค้าไว้กับสัญญาไม่สำเร็จ:", err?.message);
  }
};

/**
 * ทะเบียนเอกสารที่ออกจริง — ดู models/IssuedDocument.js สำหรับเหตุผลว่าทำไมต้องมีตารางนี้
 *
 * ⚠️ ทุก endpoint ต้องล็อกอิน และการ "เขียน" (บันทึกใบใหม่/เปลี่ยนสถานะ) จำกัดเฉพาะ admin/manager
 * ให้ตรงกับสิทธิ์ออกเลขที่เอกสาร (routes/docNumber.js) — คนที่ออกเอกสารไม่ได้ ก็ไม่ควรแก้ทะเบียนได้
 * ✅ ส่วนการ "อ่าน" เปิดให้ทุก role — ช่างต้องตามหาใบที่เคยออกให้งานของตัวเองได้ (เช่น ลูกค้าถามหา
 * ใบแจ้งเข้างานที่ส่งไปแล้ว) ซึ่งเป็นข้อมูลของบริษัทเอง ไม่ใช่ข้อมูลส่วนตัวของใคร
 */

// GET /api/issued-documents?docType=&status=&q=&from=&to=&page=&limit=
router.get("/", verifyToken, async (req, res) => {
  try {
    const { docType, status, q, from, to } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    // ⚠️ เพดาน 200 — กันคำขอที่ส่ง limit มหาศาลมาดึงทั้งตารางทีเดียวจนหน่วยความจำ server บวม
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    // 🐛 BUG ที่แก้ (ตัวเลขบนชิปสถานะเพี้ยนหมดเมื่อกดกรอง): เดิมนับยอดแต่ละสถานะจาก "ชุดที่กรองแล้ว"
    // ซึ่งรวมตัวกรองสถานะเข้าไปด้วย — พอกดชิป "ลูกค้ารับแล้ว" ตัวกรองจะเหลือเฉพาะสถานะนั้น ยอดของ
    // สถานะอื่นทุกตัวจึงกลายเป็น 0 ทันที (และยอด "ทั้งหมด" ก็เหลือเท่าสถานะที่เลือก) ทั้งที่ชิปพวกนั้น
    // มีหน้าที่บอกว่า "ถ้ากดไปจะเจอกี่ใบ" ไม่ใช่ "ในชุดที่กรองอยู่มีกี่ใบ"
    // ✅ แยกเป็น 2 ตัวกรอง: baseFilter (ทุกเงื่อนไข "ยกเว้น" สถานะ) ใช้นับยอดชิป — ยอดจึงคงที่และ
    // ถูกต้องเสมอไม่ว่าจะเลือกชิปไหนอยู่ ส่วน filter (รวมสถานะ) ใช้ดึงรายการจริง
    const baseFilter = {};
    if (docType && (DOC_TYPES.includes(docType) || FINANCE_TYPES.includes(docType))) baseFilter.docType = docType;
    else if (docType === "finance") baseFilter.docType = { $in: FINANCE_TYPES };

    // ✅ ช่วงวันที่ "ออกเอกสาร" — to ต้องครอบทั้งวัน (ผู้ใช้เลือก 12/8 ต้องได้ใบที่ออกตอน 23:59 ด้วย)
    if (from || to) {
      baseFilter.issuedAt = {};
      if (from) baseFilter.issuedAt.$gte = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        baseFilter.issuedAt.$lte = end;
      }
    }

    // ✅ ค้นหาข้ามหลายช่องพร้อมกัน — ผู้ใช้จำได้บ้างไม่ได้บ้างว่าใบนั้นเลขอะไร/ของโครงการไหน
    // ⚠️ escape อักขระพิเศษของ regex ก่อนเสมอ ไม่งั้นพิมพ์ "(" ลงช่องค้นหาแล้ว query พังทั้งคำขอ
    if (q && String(q).trim()) {
      const safe = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(safe, "i");
      baseFilter.$or = [
        { docNumber: rx }, { subject: rx }, { site: rx },
        { customerCompany: rx }, { workLabel: rx }, { contractNo: rx },
        { signerName: rx }, { issuedByName: rx }, { note: rx },
      ];
    }

    // ตัวกรองที่ใช้ "ดึงรายการจริง" = baseFilter + สถานะที่เลือกอยู่ (ถ้ามี)
    const filter = { ...baseFilter };
    if (status && DOC_STATUSES.includes(status)) filter.status = status;

    const [items, total] = await Promise.all([
      IssuedDocument.find(filter)
        .select("-revisions") // ⚠️ ประวัติฉบับก่อนแก้ (snapshot ทั้งก้อน) ไม่ต้องส่งในตาราง
        .sort({ issuedAt: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      IssuedDocument.countDocuments(filter),
    ]);

    // ✅ นับยอดชิปจาก baseFilter (ไม่รวมตัวกรองสถานะ) — ยอดบนชิปทุกตัวจึงเป็น "ถ้ากดไปจะเจอกี่ใบ"
    // เสมอ ไม่เปลี่ยนไปมาตามชิปที่เลือกอยู่ (ดูเหตุผลเต็มที่ baseFilter ด้านบน)
    // ✅ ยิงพร้อมกับ find/count ในรอบเดียว — เดิม await ต่อกันเป็นทอดๆ ทำให้หน้าโหลดช้ากว่าที่ควรเป็น
    const statusAgg = await IssuedDocument.aggregate([
      { $match: baseFilter },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]);
    const statusCounts = DOC_STATUSES.reduce((acc, s) => ({ ...acc, [s]: 0 }), {});
    statusAgg.forEach((r) => { statusCounts[r._id] = r.count; });
    // ✅ ยอด "ทั้งหมด" ของชิป = ผลรวมทุกสถานะใน baseFilter ไม่ใช่ total ของรายการที่กรองสถานะแล้ว
    const totalAll = Object.values(statusCounts).reduce((a, b) => a + b, 0);

    res.json({ items, total, totalAll, page, limit, statusCounts });
  } catch (err) {
    console.error("❌ ดึงทะเบียนเอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงทะเบียนเอกสารไม่สำเร็จ" });
  }
});

// POST /api/issued-documents/event-flags  body: { ids: [eventId...], docType: "notice" }
// ✅ (17 ธ.ค. 2569 ผู้ใช้: "อยากเพิ่มสัญลักษณ์ว่างานไหนที่ออกใบแจ้งแผนงานไปแล้ว") — ปฏิทินถามทีเดียวทั้งเดือน
//    ว่างานไหนมีใบที่ยังใช้อยู่ (ไม่ถูกยกเลิก) แล้วโชว์ไอคอนบนการ์ด · ตอบแค่รายการ id ไม่ส่งตัวเอกสาร
//    ⚠️ POST เพราะรายการ id ยาวเกิน query string ได้ · เพดาน 3000 id กันคำขอมหาศาล
router.post("/event-flags", verifyToken, async (req, res) => {
  try {
    const docType = String(req.body?.docType || "notice");
    if (!DOC_TYPES.includes(docType)) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(raw.map(String))].filter((id) => mongoose.isValidObjectId(id)).slice(0, 3000);
    if (!ids.length) return res.json({ ids: [] });
    const found = await IssuedDocument.distinct("eventId", { eventId: { $in: ids }, docType, status: { $ne: "cancelled" } });
    res.json({ ids: found.filter(Boolean).map(String) });
  } catch (err) {
    console.error("❌ ตรวจเอกสารของงานหลายงานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจเอกสารของงานไม่สำเร็จ" });
  }
});

// GET /api/issued-documents/contract-flags — 📜 สัญญาไหนออกเอกสารแล้ว (หน้าภาพรวมงานโชว์ป้าย "ออกสัญญาแล้ว")
//    ตอบเฉพาะข้อมูลสั้น ไม่ส่ง formSnapshot (ทั้งตารางเป็นร้อยสัญญา)
//    docType ในแต่ละแถว: contract (สัญญา) / scope (Scope of Work)
router.get("/contract-flags", verifyToken, async (req, res) => {
  try {
    const items = await IssuedDocument.find({ docType: { $in: CONTRACT_DOC_TYPES }, status: { $ne: "cancelled" }, contractGroupId: { $nin: [null, ""] } })
      .sort({ issuedAt: -1 })
      .select("_id docType contractGroupId docNumber issuedAt issuedByName revisionNo revisedAt revisedByName status formSnapshot.isDraft")
      .limit(5000)
      .lean();
    // isDraft = ร่างส่งลูกค้าตรวจ (ป้าย "ร่างสัญญา") · ไม่ส่ง formSnapshot ทั้งก้อน
    res.json({ items: items.map(({ formSnapshot, ...d }) => ({ ...d, isDraft: d.docType === "contract" && String(formSnapshot?.isDraft ?? "1") !== "0" })) });
  } catch (err) {
    console.error("❌ ตรวจเอกสารสัญญาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจเอกสารสัญญาไม่สำเร็จ" });
  }
});

// GET /api/issued-documents/by-contract/:contractGroupId?prev=<gid ฉบับก่อน>&site=<ชื่อโครงการ>
//    sameSite = ฉบับล่าสุดของสัญญาอื่นในโครงการเดียวกัน (เช่น Fire Alarm กับ GAS ของโครงการเดียวกัน) — เติมผู้ว่าจ้าง/ผู้ลงนามให้
// 📜 กล่องออกสัญญา: ฉบับที่ใช้อยู่ของสัญญานี้ · ฉบับของสัญญาก่อนหน้า (ต่อสัญญา = ใช้ผู้ลงนาม/เงื่อนไขเดิม)
//    · ฉบับล่าสุดของบริษัท (ผู้ลงนาม/พยานฝั่งเรา)
//    ?docType=scope → ของ Scope of Work + contractDoc = เอกสารสัญญาของสัญญานี้ (ใช้ข้อมูลเดียวกัน ไม่ให้ขัดกัน)
router.get("/by-contract/:contractGroupId", verifyToken, async (req, res) => {
  try {
    const gid = String(req.params.contractGroupId || "");
    const prevGid = String(req.query.prev || "");
    const site = String(req.query.site || "").trim().slice(0, 200);
    const docType = CONTRACT_DOC_TYPES.includes(String(req.query.docType || "")) ? String(req.query.docType) : "contract";
    const [doc, prev, latest, sameSite, contractDoc] = await Promise.all([
      IssuedDocument.activeForContract(gid, docType),
      prevGid && prevGid !== gid ? IssuedDocument.activeForContract(prevGid, docType) : null,
      IssuedDocument.findOne({ docType, status: { $ne: "cancelled" } }).sort({ issuedAt: -1, createdAt: -1 }).select("formSnapshot").lean(),
      site ? IssuedDocument.findOne({ docType, status: { $ne: "cancelled" }, contractGroupId: { $ne: gid }, site: { $regex: `^\\s*${escRe(site)}\\s*$`, $options: "i" } })
        .sort({ issuedAt: -1, createdAt: -1 }).select("formSnapshot").lean() : null,
      docType === "contract" ? null : IssuedDocument.activeForContract(gid, "contract"),
    ]);
    res.json({ doc, prev, latest, sameSite, contractDoc });
  } catch (err) {
    console.error("❌ ตรวจเอกสารสัญญาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจเอกสารสัญญาไม่สำเร็จ" });
  }
});

// GET /api/issued-documents/by-event/:eventId?docType=notice
// ✅ ใบที่ยังใช้อยู่ของงานนี้ — กล่องออกเอกสารใช้ตรวจ "ออกไปแล้วหรือยัง" ก่อนให้ออก (ห้ามออกซ้ำ)
router.get("/by-event/:eventId", verifyToken, async (req, res) => {
  try {
    const docType = String(req.query.docType || "");
    if (!DOC_TYPES.includes(docType)) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    const doc = await IssuedDocument.activeFor(req.params.eventId, docType);
    res.json({ doc });
  } catch (err) {
    console.error("❌ ตรวจเอกสารของงานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจเอกสารของงานไม่สำเร็จ" });
  }
});

// POST /api/issued-documents  — บันทึกใบที่เพิ่งออกจริง
router.post("/", verifyToken, async (req, res) => {
  try {
    // ✅ บันทึกได้ทุก role — ช่างออก "ใบแจ้งเข้างาน" ได้เองอยู่แล้ว (ใช้เลขที่อ้างอิงของงานแทนเลข
    // เดินหน้าของบริษัท ดู canUseRunningNumber ใน WorkNoticeDialog.js) ถ้าบล็อกการบันทึกไว้ที่
    // admin/manager ใบที่ช่างออกจะหายไปจากทะเบียนเงียบๆ ทั้งที่ส่งถึงลูกค้าไปแล้วจริง — ตามกลับไม่ได้เลย
    // ⚠️ ผู้ออกอ่านจาก token เสมอ (ดูด้านล่าง) ใครบันทึกก็เป็นเจ้าของแถวนั้น แก้ไขได้เฉพาะของตัวเอง
    const b = req.body || {};
    if (!DOC_TYPES.includes(b.docType)) {
      return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    }
    if (!String(b.docNumber || "").trim()) {
      return res.status(400).json({ message: "ไม่มีเลขที่เอกสาร" });
    }
    /**
     * ✅ (25 พ.ย. 2569) ออกใบใหม่แทนใบเดิม — replaceId = ใบที่ใช้อยู่ของงานนี้ · ใบเดิมถูกยกเลิกให้อัตโนมัติหลังออกใบใหม่สำเร็จ
     * ⚠️ สิทธิ์เดียวกับการแก้ทะเบียน: แอดมิน/ผู้จัดการ (editDocuments) หรือคนที่ออกใบเดิม
     */
    // 📜 เอกสารสัญญา — ตรวจแยก (ไม่มีออกใหม่แทน · เลขที่ = เลขที่สัญญา · ฉบับเดียวต่อสัญญา)
    let contractGid = "";
    const isContractDoc = CONTRACT_DOC_TYPES.includes(b.docType);
    const docLabel = CONTRACT_DOC_LABEL[b.docType] || "เอกสาร";
    if (isContractDoc) {
      if (!canContractDoc(req)) return res.status(403).json({ message: `ออก${docLabel}ได้เฉพาะผู้มีสิทธิ์แก้ไขสัญญา` });
      if (b.replaceId) return res.status(400).json({ message: `${docLabel}ที่ออกแล้วใช้ “แก้ไขฉบับเดิม” เท่านั้น` });
      contractGid = String(b.contractGroupId || "").trim();
      if (!contractGid) return res.status(400).json({ message: "ไม่ระบุสัญญา" });
      const no = String(b.docNumber).trim();
      const CalendarEvent = require("../models/Events");
      const head = await CalendarEvent.findOne({ contractGroupId: contractGid }).select("_id contractNo site company").lean();
      if (!head) return res.status(404).json({ message: "ไม่พบสัญญานี้" });
      const current = await IssuedDocument.activeForContract(contractGid, b.docType);
      if (current) {
        return res.status(409).json({ message: `สัญญานี้ออก${docLabel}แล้ว (เลขที่ ${current.docNumber}) — ใช้ “แก้ไขฉบับเดิม” แทน`, doc: current });
      }
      if (String(head.contractNo || "").trim() && String(head.contractNo).trim().toLowerCase() !== no.toLowerCase()) {
        return res.status(409).json({ message: `เลขที่ในเอกสาร (${no}) ไม่ตรงกับเลขที่สัญญาในระบบ (${head.contractNo}) — แก้เลขที่สัญญาก่อน` });
      }
      const re = { $regex: `^\\s*${escRe(no)}\\s*$`, $options: "i" };
      const [dupDoc, dupEvent] = await Promise.all([
        IssuedDocument.findOne({ docType: { $in: CONTRACT_DOC_TYPES }, status: { $ne: "cancelled" }, docNumber: re, contractGroupId: { $ne: contractGid } }).select("docNumber site").lean(),
        CalendarEvent.findOne({ contractNo: re, contractGroupId: { $nin: [null, "", contractGid] }, quoteOnly: { $ne: true }, cancelledAt: null }).select("site company").lean(),
      ]);
      const dup = dupDoc || dupEvent;
      if (dup) return res.status(409).json({ message: `เลขที่สัญญา “${no}” ถูกใช้แล้วกับ ${dup.site || dup.company || "สัญญาอื่น"} — ใช้เลขอื่น` });
      // สัญญาที่ยังไม่มีเลข — ใส่เลขที่ออกเอกสารให้ทุกครั้งของสัญญา (ข้อมูลงานกับเอกสารตรงกันเสมอ)
      if (!String(head.contractNo || "").trim()) await CalendarEvent.updateMany({ contractGroupId: contractGid }, { $set: { contractNo: no } });
      b.eventId = b.eventId || head._id;
    }
    let replaced = null;
    if (b.replaceId) {
      replaced = await IssuedDocument.findById(b.replaceId);
      if (!replaced || replaced.status === "cancelled") return res.status(404).json({ message: "ไม่พบใบเดิมที่จะออกใหม่แทน (อาจถูกยกเลิกไปแล้ว)" });
      if (replaced.docType !== b.docType || String(replaced.eventId || "") !== String(b.eventId || "")) {
        return res.status(400).json({ message: "ใบเดิมไม่ใช่เอกสารชนิดเดียวกันของงานนี้" });
      }
      const owner = String(replaced.issuedBy || "") === String(req.user?._id || "");
      if (!isAdminOrManager(req) && !owner) return res.status(403).json({ message: "ออกใหม่แทนได้เฉพาะผู้ออกใบเดิม หรือผู้มีสิทธิ์แก้เอกสาร" });
    }
    // ✅ ห้ามออกซ้ำ — งานเดียวกันมีใบชนิดเดียวกันที่ยังใช้อยู่ได้ใบเดียว (ดู IssuedDocument.activeFor) · ยกเว้นใบที่กำลังถูกแทน
    const existing = isContractDoc ? null : await IssuedDocument.activeFor(b.eventId, b.docType);
    if (existing && (!replaced || String(existing._id) !== String(replaced._id))) {
      return res.status(409).json({
        message: `งานนี้ออกเอกสารนี้ไปแล้ว (เลขที่ ${existing.docNumber}) — ถ้าต้องออกใหม่ ให้ยกเลิกใบเดิมในทะเบียนเอกสารก่อน`,
        doc: existing,
      });
    }

    const doc = await IssuedDocument.create({
      docType: b.docType,
      docNumber: String(b.docNumber).trim(),
      issuedAt: b.issuedAt ? new Date(b.issuedAt) : new Date(),
      subject: b.subject || "",
      site: b.site || "",
      customerCompany: b.customerCompany || "",
      workLabel: b.workLabel || "",
      roundLabel: b.roundLabel || "",
      signerName: b.signerName || "",
      eventId: b.eventId || null,
      contractNo: b.contractNo || "",
      contractGroupId: contractGid,
      formSnapshot: contractGid ? { ...(b.formSnapshot || {}), contractNo: String(b.docNumber).trim(), contractGroupId: contractGid } : (b.formSnapshot || {}),
      // ⚠️ ผู้ออกเอกสารอ่านจาก token เท่านั้น ไม่รับจาก body — ไม่งั้นใครก็ส่งชื่อคนอื่นมาสวมได้
      issuedBy: req.user?._id || null,
      issuedByName: [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "",
      supersedes: replaced?._id || null,
      supersedesNumber: replaced?.docNumber || "",
    });
    if (replaced) {
      const who = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "";
      replaced.status = "cancelled";
      replaced.supersededBy = doc._id;
      replaced.supersededByNumber = doc.docNumber;
      replaced.note = [replaced.note, `ยกเลิก — ออกใบใหม่แทนเลขที่ ${doc.docNumber} (${who})`].filter(Boolean).join(" · ");
      await replaced.save();
      if (String(replaced.formSnapshot?.contractGroupId || "") !== String(doc.formSnapshot?.contractGroupId || "")) await syncPlanSent(replaced);
    }
    await syncPlanSent(doc, { removeIds: replaced ? [replaced._id] : [] });
    if (contractGid) await logToContract(req, contractGid, `ออก${docLabel} เลขที่ ${doc.docNumber}`);

    res.status(201).json(doc);
  } catch (err) {
    console.error("❌ บันทึกทะเบียนเอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกทะเบียนเอกสารไม่สำเร็จ" });
  }
});

/**
 * PUT /api/issued-documents/:id/revise — แก้ไขใบเดิม (เลขที่เดิม) ✅ (25 พ.ย. 2569 ผู้ใช้: "ทำให้สามารถกดแก้ไขได้ย้อนหลัง")
 * ใช้เมื่อกำหนดการ/ถ้อยคำเปลี่ยน แต่ยังเป็นใบเดิม — ฉบับก่อนแก้ถูกเก็บใน revisions (สูงสุด 20 ฉบับล่าสุด)
 * ⚠️ เลขที่เอกสาร/ชนิด/งานที่ผูก แก้ไม่ได้ (ถ้าต้องการเลขใหม่ ใช้ "ออกใบใหม่แทน" = POST พร้อม replaceId)
 */
router.put("/:id/revise", verifyToken, async (req, res) => {
  try {
    const target = await IssuedDocument.findById(req.params.id);
    if (!target) return res.status(404).json({ message: "ไม่พบเอกสารนี้ในทะเบียน" });
    if (target.status === "cancelled") return res.status(409).json({ message: "ใบนี้ถูกยกเลิกแล้ว แก้ไขไม่ได้" });
    // ⚠️ ใบแจ้งหนี้/ใบกำกับภาษี/ใบเสร็จ แก้ย้อนหลังไม่ได้ (หลักฐานทางบัญชี) — ยกเลิกแล้วออกใหม่แทน
    if (FINANCE_TYPES.includes(target.docType)) return res.status(409).json({ message: "เอกสารการเงินแก้ไขย้อนหลังไม่ได้ — ยกเลิกแล้วออกใบใหม่แทน" });
    const isOwner = String(target.issuedBy || "") === String(req.user?._id || "");
    const isContract = CONTRACT_DOC_TYPES.includes(target.docType);
    const docLabel = CONTRACT_DOC_LABEL[target.docType] || "เอกสาร";
    if (isContract ? !canContractDoc(req) : (!isAdminOrManager(req) && !isOwner)) return res.status(403).json({ message: isContract ? `แก้ไข${docLabel}ได้เฉพาะผู้มีสิทธิ์แก้ไขสัญญา` : "แก้ไขได้เฉพาะเอกสารที่คุณเป็นผู้ออก หรือผู้มีสิทธิ์แก้เอกสาร" });
    const b = req.body || {};
    if (!b.formSnapshot || typeof b.formSnapshot !== "object") return res.status(400).json({ message: "ไม่มีข้อมูลเอกสารที่แก้ไข" });
    const who = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "";
    target.revisions = [...(target.revisions || []), {
      at: new Date(), byName: who, issuedAt: target.issuedAt, subject: target.subject, formSnapshot: target.formSnapshot,
    }].slice(-20);
    target.revisionNo = (target.revisionNo || 0) + 1;
    target.revisedAt = new Date();
    target.revisedByName = who;
    target.formSnapshot = isContract
      ? { ...b.formSnapshot, contractNo: target.docNumber, contractGroupId: target.contractGroupId }
      : { ...b.formSnapshot, docNumber: target.docNumber };
    target.markModified("formSnapshot");
    if (b.issuedAt) target.issuedAt = new Date(b.issuedAt);
    ["subject", "site", "customerCompany", "workLabel", "roundLabel", "signerName"].forEach((k) => {
      if (b[k] !== undefined) target[k] = String(b[k] || "");
    });
    await target.save();
    await syncPlanSent(target);
    if (isContract && target.contractGroupId) {
      const note = String(b.note || "").trim().slice(0, 200);
      await logToContract(req, target.contractGroupId, `แก้ไข${docLabel} เลขที่ ${target.docNumber} (ครั้งที่ ${target.revisionNo})${note ? ` · ${note}` : ""}`);
    }
    res.json(target);
  } catch (err) {
    console.error("❌ แก้ไขเอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "แก้ไขเอกสารไม่สำเร็จ" });
  }
});

// PATCH /api/issued-documents/:id  — เปลี่ยนสถานะ / แก้บันทึกเพิ่มเติม
router.patch("/:id", verifyToken, async (req, res) => {
  try {
    // ✅ แอดมิน/ผู้จัดการแก้ได้ทุกใบ ส่วน role อื่นแก้ได้เฉพาะ "ใบที่ตัวเองเป็นคนออก" — ช่างต้องอัปเดต
    // สถานะใบของตัวเองได้ (ส่งให้ลูกค้าแล้ว/ลูกค้ารับแล้ว) ไม่งั้นทะเบียนจะค้างที่ "ออกแล้ว" ตลอดไป
    // และต้องไปรบกวนแอดมินให้กดให้ทุกใบ ⚠️ ตรวจที่ server เสมอ ไม่เชื่อการซ่อนปุ่มฝั่งจอ
    const target = await IssuedDocument.findById(req.params.id);
    if (!target) return res.status(404).json({ message: "ไม่พบเอกสารนี้ในทะเบียน" });
    const isOwner = String(target.issuedBy || "") === String(req.user?._id || "");
    if (!isAdminOrManager(req) && !isOwner) {
      return res.status(403).json({ message: "แก้ไขได้เฉพาะเอกสารที่คุณเป็นผู้ออกเท่านั้น" });
    }
    if (FINANCE_TYPES.includes(target.docType) && req.body?.status === "cancelled") {
      return res.status(409).json({ message: "ยกเลิกเอกสารการเงินที่หน้า \"วางบิล / รับเงิน\" ของงานนั้น — ระบบจะปลดเลขที่ออกจากบิลให้ด้วย" });
    }
    const update = {};
    if (req.body?.status !== undefined) {
      if (!DOC_STATUSES.includes(req.body.status)) {
        return res.status(400).json({ message: "สถานะไม่ถูกต้อง" });
      }
      update.status = req.body.status;
    }
    if (req.body?.note !== undefined) update.note = String(req.body.note || "");
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ message: "ไม่มีข้อมูลที่จะแก้ไข" });
    }

    const doc = await IssuedDocument.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสารนี้ในทะเบียน" });
    if (update.status !== undefined) await syncPlanSent(doc);
    if (CONTRACT_DOC_TYPES.includes(doc.docType) && doc.contractGroupId && update.status === "cancelled") await logToContract(req, doc.contractGroupId, `ยกเลิก${CONTRACT_DOC_LABEL[doc.docType]} เลขที่ ${doc.docNumber} (ในทะเบียนเอกสาร)`);
    res.json(doc);
  } catch (err) {
    console.error("❌ แก้ไขทะเบียนเอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "แก้ไขทะเบียนเอกสารไม่สำเร็จ" });
  }
});

module.exports = router;
