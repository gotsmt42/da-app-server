/**
 * /api/tax — ภาษีฝั่งจ่ายเงิน (14 ธ.ค. 2569 ผู้ใช้: "ออกพวกใบหัก ณ ที่จ่าย … ทำข้อ 1 2 3 เลย ให้ครบสมบูรณ์")
 *
 *   1) หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) — บริษัทเป็นผู้หัก
 *      GET  /wht?month=YYYY-MM&pnd=&companyId=&q=     รายการ (+ pndSeq ลำดับที่ในแบบ เมื่อระบุเดือน)
 *      GET  /wht/sources                               ใบเบิกค่าจ้างผู้รับเหมาที่มียอดหัก แต่ยังไม่ได้ออก 50 ทวิ
 *      GET  /wht/payees?q=                             ผู้ถูกหักที่เคยออก (เติมฟอร์ม)
 *      GET  /wht/:id · POST /wht · PUT /wht/:id · POST /wht/:id/cancel · POST /wht/:id/sign · POST /wht/:id/file
 *   2) ใบแนบ ภ.ง.ด.3 / ภ.ง.ด.53 — หน้าจอใช้ GET /wht?month=&pnd= (ลำดับที่ = pndSeq ชุดเดียวกับบนหนังสือ)
 *   3) ทะเบียนใบกำกับภาษีซื้อ → รายงานภาษีซื้อ / สรุป ภ.พ.30
 *      GET  /purchase-vat?month=&companyId=&q= · GET /purchase-vat/sources · GET /purchase-vat/suppliers?q=
 *      POST /purchase-vat · PUT /purchase-vat/:id · POST /purchase-vat/:id/cancel · POST /purchase-vat/:id/file
 *
 *   สิทธิ์ = editFinance ทุกเส้น (ฝ่ายบัญชี/การเงิน — ชุดเดียวกับเอกสารขาย)
 *   ⚠️ เลขที่ 50 ทวิ: WHT<ปี ค.ศ.><เดือน><ลำดับ 4 หลัก> แยกตามบริษัทผู้จ่าย (เหมือนเอกสารขาย) · หนังสือจากโปรแกรมอื่นใช้เลขเดิมของมัน
 */
const express = require("express");
const multer = require("multer");
const streamifier = require("streamifier");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can, titleOf } = require("../config/roles");
const { sealFor, imagesFor } = require("../services/signatureSeal");
const { cloudinary } = require("../config/cloudinary");
const { fileFilter, limits } = require("../config/upload");
const WhtCertificate = require("../models/WhtCertificate");
const PurchaseVat = require("../models/PurchaseVat");
const ML = require("../services/moneyLog");
const Expense = require("../models/Expense");
const PurchaseRequest = require("../models/PurchaseRequest");
const DocCounter = require("../models/DocCounter");
const svc = require("../services/salesDocService");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), fileFilter, limits });

const canManage = (req) => can(req.user, "editFinance");
const actorName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
const round2 = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.round((v + Number.EPSILON) * 100) / 100 : 0; };
const clean = (v, max = 300) => String(v ?? "").trim().slice(0, max);
const digits = (v) => String(v ?? "").replace(/\D/g, "").slice(0, 13);
const pushLog = (doc, req, action, detail = "") => { doc.log = [...(doc.log || []), { at: new Date(), by: actorName(req.user), action, detail }].slice(-60); };
const fail = (res, status, message) => res.status(status).json({ message });
// 💰 (20 ธ.ค. 2569 ERP เฟส 7) อ้างอิงในประวัติแก้ไขรายการเงิน
const whtRef = (c) => ({ kind: "wht", refId: c._id, refLabel: [c.docNumber, c.payee?.name].filter(Boolean).join(" · "), url: `/tax/wht?id=${c._id}` });
const pvRef = (d) => ({ kind: "purchaseVat", refId: d._id, refLabel: [d.invoiceNo, d.supplier?.name].filter(Boolean).join(" · "), url: `/tax/purchase-vat?month=${d.taxMonth || ""}&id=${d._id}` });
const whtChanges = (before, after) => {
  const lines = (c) => (c.lines || []).map((l) => `${l.label || l.type} ${ML.FORMAT.money0(l.amount)} × ${ML.FORMAT.percent(l.rate)} = ${ML.FORMAT.money0(l.tax)}`).join(" | ");
  return [...ML.diff(before, after, ML.SPECS.wht), ...ML.diff({ v: lines(before) }, { v: lines(after) }, [["v", "รายการเงินได้"]])];
};
const errOut = (res, err, label) => {
  if (err?.status) return fail(res, err.status, err.message);
  console.error(`❌ ${label}:`, err);
  return fail(res, 500, `${label}ไม่สำเร็จ`);
};

// ── วันที่/เดือน (เวลาไทย) ───────────────────────────────────────────────────
const BKK = 7 * 3600 * 1000;
const monthKey = (d) => { const t = new Date(new Date(d).getTime() + BKK); return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`; };
const isMonth = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ""));
const monthRange = (m) => {
  const [y, mo] = m.split("-").map(Number);
  return { from: new Date(Date.UTC(y, mo - 1, 1) - BKK), to: new Date(Date.UTC(y, mo, 1) - BKK - 1) };
};
const monthDiff = (a, b) => { const [ya, ma] = a.split("-").map(Number); const [yb, mb] = b.split("-").map(Number); return (yb - ya) * 12 + (mb - ma); };
const dateOr = (v, d = null) => { if (!v) return d; const x = new Date(v); return Number.isNaN(x.getTime()) ? d : x; };

/** ตัวกรองบริษัท — บริษัทหลักแรก (ตัวนับเดิม) รวมรายการที่ยังไม่มี companyId ด้วย (เหมือนเอกสารขาย) */
async function companyMatch(field, companyId) {
  if (!mongoose.isValidObjectId(companyId)) return {};
  const c = await svc.companyOf(companyId);
  if (!c) return {};
  return c.legacyNumbering ? { [field]: { $in: [c._id, null] } } : { [field]: c._id };
}
async function companySnapshot(companyId) {
  const s = await svc.sellerSnapshot(mongoose.isValidObjectId(companyId) ? companyId : null);
  return { companyId: s.companyId || null, nameTh: s.nameTh || "", address: s.address || "", taxId: s.taxId || "", branch: s.branch || "" };
}

/** ไฟล์แนบ → cloudinary */
async function uploadFile(f, folder) {
  const originalName = Buffer.from(f.originalname, "latin1").toString("utf8");
  const isImage = ["image/jpeg", "image/png", "image/webp"].includes(f.mimetype);
  const r = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      resource_type: isImage ? "image" : "raw", folder,
      public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${originalName.replace(/[^\w\-.]/g, "_").replace(isImage ? /\.[^.]+$/ : /$^/, "")}`,
    }, (e, u) => (e ? reject(e) : resolve(u)));
    streamifier.createReadStream(f.buffer).pipe(stream);
  });
  return { fileName: originalName, fileUrl: r.secure_url, fileType: f.mimetype, uploadedAt: new Date() };
}

// ════════════════════════════════════════════════════════════════════════════
// 1) หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ)
// ════════════════════════════════════════════════════════════════════════════
const PND = WhtCertificate.PND;
const LIVE_EXPENSE = ["approved", "settled"];

async function nextWhtNumber(companyId, date = new Date()) {
  const scope = await svc.numberScope(companyId);
  const period = monthKey(date).replace("-", "");
  const key = scope ? `wht:${scope}:${period}` : `wht:${period}`;
  const c = await DocCounter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return `WHT${period}${String(c.seq).padStart(4, "0")}`;
}

/** เรียงในแบบ ภ.ง.ด. — วันที่จ่าย แล้วตามลำดับที่ออก (ชุดเดียวกันทั้งใบแนบและ "ลำดับที่" บนหนังสือ) */
const certOrder = (a, b) => (new Date(a.payDate) - new Date(b.payDate)) || (new Date(a.createdAt) - new Date(b.createdAt)) || String(a._id).localeCompare(String(b._id));
const groupKey = (c) => `${String(c.payer?.companyId || "")}|${c.pnd}|${monthKey(c.payDate)}`;

/** ลำดับที่ในแบบ ภ.ง.ด. ของหนังสือใบนี้ (นับเฉพาะใบที่ไม่ยกเลิก บริษัท/แบบ/เดือนเดียวกัน) */
async function seqOf(cert) {
  if (cert.status === "cancelled") return null;
  const { from, to } = monthRange(monthKey(cert.payDate));
  const peers = await WhtCertificate.find({ status: "issued", pnd: cert.pnd, "payer.companyId": cert.payer?.companyId || null, payDate: { $gte: from, $lte: to } })
    .select("_id payDate createdAt").lean();
  peers.sort(certOrder);
  const i = peers.findIndex((p) => String(p._id) === String(cert._id));
  return i >= 0 ? i + 1 : null;
}
async function certOut(cert) {
  const c = cert?.toObject ? cert.toObject() : cert;
  const pndSeq = await seqOf(c);
  if (!c.signature?.hash) return { ...c, pndSeq };
  const img = (await imagesFor([c.signature])).get(c.signature.hash);
  return { ...c, pndSeq, signature: img ? { ...c.signature, image: img.image, width: img.width, height: img.height } : c.signature };
}

/**
 * แบบ ภ.ง.ด. ที่ใช้ยื่นได้ตามประเภทเงินได้ (แถวบนแบบ 50 ทวิ) และชนิดผู้ถูกหัก
 *   นิติบุคคล → ภ.ง.ด.53 · บุคคลธรรมดา: 40 (1) (2) → ภ.ง.ด.1 (ช่อง ภ.ง.ด.1ก บนหนังสือ) · 40 (3) (4) → ภ.ง.ด.2 · ม.3 เตรส → ภ.ง.ด.3
 *   แถว 6 "อื่นๆ" = แบบของบุคคลธรรมดาได้ทุกแบบ (ผู้ใช้เลือก)
 */
const formsOfRow = (row, isCompany) => {
  if (isCompany) return ["pnd53"];
  if (row === 1 || row === 2) return ["pnd1a"];
  if (row === 3 || row === 4) return ["pnd2"];
  if (row === 5) return ["pnd3"];
  return ["pnd1a", "pnd2", "pnd3"];
};
const PND_LABEL = { pnd1a: "ภ.ง.ด.1 (ช่อง ภ.ง.ด.1ก บนหนังสือ)", pnd2: "ภ.ง.ด.2", pnd3: "ภ.ง.ด.3", pnd53: "ภ.ง.ด.53" };
/** แบบที่หนังสือใบนี้ใช้ได้ (ตัดกันทุกรายการ) — [] = รายการต้องยื่นคนละแบบ */
const allowedForms = (cert) => (cert.lines || []).reduce((acc, l) => acc.filter((p) => formsOfRow(Number(l.row), Boolean(cert.payee?.isCompany)).includes(p)), ["pnd1a", "pnd2", "pnd3", "pnd53"]);
const DIV_SUBS = ["1.1", "1.2", "1.3", "1.4", "2.1", "2.2", "2.3", "2.4", "2.5"];

/** body → ฟิลด์ของหนังสือ (ยอดภาษีคิดใหม่ที่ server เมื่อไม่ได้ระบุ) */
function applyWht(cert, b) {
  if (b.payee) {
    const p = b.payee;
    const title = clean(p.title, 40), firstName = clean(p.firstName, 160), lastName = clean(p.lastName, 120);
    const name = clean(p.name, 200) || [title, firstName, lastName].filter(Boolean).join(" ");
    cert.payee = { name, title, firstName, lastName, taxId: digits(p.taxId), address: clean(p.address, 400), branch: clean(p.branch, 40), isCompany: Boolean(p.isCompany) };
  }
  if (b.pnd !== undefined) cert.pnd = PND.includes(b.pnd) ? b.pnd : cert.payee?.isCompany ? "pnd53" : "pnd3";
  else if (!cert.pnd) cert.pnd = cert.payee?.isCompany ? "pnd53" : "pnd3";
  if (b.payDate !== undefined) cert.payDate = dateOr(b.payDate, cert.payDate || new Date());
  if (Array.isArray(b.lines)) {
    cert.lines = b.lines.slice(0, 12).map((l) => {
      const amount = round2(Math.max(0, Number(l.amount) || 0));
      const rate = Math.min(100, Math.max(0, Number(l.rate) || 0));
      const tax = l.tax === "" || l.tax == null ? round2((amount * rate) / 100) : round2(Math.max(0, Number(l.tax) || 0));
      const type = clean(l.type, 30) || "other";
      const sub = type === "dividend" && DIV_SUBS.includes(String(l.sub || "")) ? String(l.sub) : "";
      return {
        type, row: [1, 2, 3, 4, 5, 6].includes(Number(l.row)) ? Number(l.row) : 6, label: clean(l.label, 120), payDate: dateOr(l.payDate, null), rate, amount, tax,
        sub, subNote: sub === "1.4" || sub === "2.5" ? clean(l.subNote, 80) : "",
      };
    }).filter((l) => l.amount > 0 || l.tax > 0);
  }
  cert.totals = { amount: round2((cert.lines || []).reduce((s, l) => s + l.amount, 0)), tax: round2((cert.lines || []).reduce((s, l) => s + l.tax, 0)) };
  // ไม่ได้ระบุแบบ = เลือกตามประเภทเงินได้ให้
  if (b.pnd === undefined) { const ok = allowedForms(cert); if (ok.length && !ok.includes(cert.pnd)) cert.pnd = ok[0]; }
  if (b.condition !== undefined) cert.condition = WhtCertificate.CONDITIONS.includes(b.condition) ? b.condition : "withhold";
  if (b.conditionNote !== undefined) cert.conditionNote = clean(b.conditionNote, 120);
  if (b.note !== undefined) cert.note = clean(b.note, 600);
  if (b.externalNo !== undefined && cert.source?.kind === "external") cert.externalNo = clean(b.externalNo, 40);
}
function validateWht(cert) {
  if (!cert.payee?.name) return "กรอกชื่อผู้ถูกหักภาษี";
  // 50 ทวิ และใบแนบ ภ.ง.ด. ต้องมีเลขประจำตัวผู้เสียภาษี 13 หลักของผู้ถูกหัก (ม.50 ทวิ · หมายเหตุท้ายแบบ)
  if (!cert.payee.taxId) return "กรอกเลขประจำตัวผู้เสียภาษี 13 หลักของผู้ถูกหัก (ต้องมีบนหนังสือ 50 ทวิ และใบแนบ ภ.ง.ด.)";
  if (cert.payee.taxId.length !== 13) return "เลขประจำตัวผู้เสียภาษีต้องมี 13 หลัก";
  if (!cert.lines?.length) return "เพิ่มรายการเงินได้อย่างน้อย 1 รายการ";
  if (!(cert.totals?.amount > 0)) return "จำนวนเงินที่จ่ายต้องมากกว่า 0";
  const forms = allowedForms(cert);
  if (!forms.length) return "รายการเงินได้ในหนังสือนี้ต้องยื่นคนละแบบ ภ.ง.ด. — แยกออกเป็นหนังสือคนละใบ";
  if (!forms.includes(cert.pnd)) return `ประเภทเงินได้และผู้ถูกหักนี้ต้องยื่นใน ${forms.map((p) => PND_LABEL[p]).join(" หรือ ")}`;
  if (cert.source?.kind === "external" && !cert.externalNo) return "กรอกเลขที่หนังสือที่ออกจากโปรแกรมอื่น";
  return "";
}

/** ใบเบิกค่าจ้างที่ออก 50 ทวิ ได้ (อนุมัติ/จ่ายแล้ว · มียอดหัก) */
const eligibleExpense = { kind: "claim", claimType: "contractor", status: { $in: LIVE_EXPENSE }, "deductions.wht": { $gt: 0 } };
const liveCertExpenseIds = async () => (await WhtCertificate.distinct("source.expenseId", { status: "issued", "source.expenseId": { $ne: "" } })).map(String);

router.get("/wht", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const q = {};
    const month = isMonth(req.query.month) ? req.query.month : "";
    if (month) { const r = monthRange(month); q.payDate = { $gte: r.from, $lte: r.to }; }
    else {
      const from = dateOr(req.query.from); const to = dateOr(req.query.to);
      if (from || to) q.payDate = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    }
    if (PND.includes(req.query.pnd)) q.pnd = req.query.pnd;
    if (["issued", "cancelled"].includes(req.query.status)) q.status = req.query.status;
    // หนังสือเก่าที่ยังไม่มีเลขผู้เสียภาษี (ทุกเดือน) — ให้เติมก่อนพิมพ์/ยื่น
    const missing = req.query.missingTaxId === "1";
    if (missing) { delete q.payDate; q.status = "issued"; q["payee.taxId"] = { $in: ["", null] }; }
    Object.assign(q, await companyMatch("payer.companyId", req.query.companyId));
    const s = clean(req.query.q, 80);
    if (s) {
      const rx = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      q.$or = [{ docNumber: rx }, { externalNo: rx }, { "payee.name": rx }, { "payee.taxId": rx }, { "source.expenseDocNo": rx }];
    }
    const items = await WhtCertificate.find(q).select("-log -signature.hash").limit(month || q.payDate ? 3000 : 500).lean();
    items.sort(certOrder);
    // ลำดับที่ในแบบ — นับเฉพาะใบที่ไม่ยกเลิก แยกบริษัท/แบบ/เดือน
    const seq = new Map();
    for (const c of items) {
      if (c.status === "cancelled") continue;
      const k = groupKey(c);
      seq.set(k, (seq.get(k) || 0) + 1);
      c.pndSeq = seq.get(k);
    }
    if (!month) items.reverse(); // ไม่ระบุเดือน = ล่าสุดก่อน
    if (missing && items.length) {
      // เลขที่น่าจะใช่: ชื่อเดียวกันในหนังสือใบอื่น / ใบเบิกค่าจ้างผู้รับเหมา ที่มีเลขแล้ว
      const names = [...new Set(items.map((c) => c.payee?.name).filter(Boolean))];
      const [cs, es] = await Promise.all([
        WhtCertificate.find({ "payee.name": { $in: names }, "payee.taxId": { $nin: ["", null] } }).select("payee.name payee.taxId").sort({ createdAt: -1 }).lean(),
        Expense.find({ "contractor.name": { $in: names }, "contractor.taxId": { $nin: ["", null] } }).select("contractor.name contractor.taxId").sort({ createdAt: -1 }).lean(),
      ]);
      const hint = new Map();
      [...cs.map((c) => c.payee), ...es.map((e) => e.contractor)].forEach((p) => { const t = digits(p?.taxId); if (t.length === 13 && !hint.has(p.name)) hint.set(p.name, t); });
      items.forEach((c) => { c.suggestTaxId = hint.get(c.payee?.name) || ""; });
    }
    res.json({ items });
  } catch (err) { errOut(res, err, "โหลดหนังสือหัก ณ ที่จ่าย"); }
});

router.get("/wht/sources", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const done = new Set(await liveCertExpenseIds());
    const rows = await Expense.find(eligibleExpense).sort({ docDate: -1 }).limit(300)
      .select("docNo docDate subject status total contractor deductions payment.at installment job.site job.title job.system").lean();
    res.json({ items: rows.filter((r) => !done.has(String(r._id))) });
  } catch (err) { errOut(res, err, "โหลดใบเบิกค่าจ้าง"); }
});

router.get("/wht/payees", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const s = clean(req.query.q, 60);
    const rx = s ? new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
    const certs = await WhtCertificate.find(rx ? { $or: [{ "payee.name": rx }, { "payee.taxId": rx }] } : {}).sort({ createdAt: -1 }).limit(300).select("payee").lean();
    const exps = await Expense.find({ claimType: "contractor", "contractor.name": rx || { $ne: "" } }).sort({ createdAt: -1 }).limit(300).select("contractor").lean();
    const map = new Map();
    for (const p of [...certs.map((c) => c.payee), ...exps.map((e) => e.contractor)]) {
      if (!p?.name) continue;
      const k = `${p.name}|${p.taxId || ""}`;
      if (!map.has(k)) map.set(k, { name: p.name, title: p.title || "", firstName: p.firstName || "", lastName: p.lastName || "", taxId: p.taxId || "", address: p.address || "", branch: p.branch || "", isCompany: Boolean(p.isCompany) });
    }
    res.json({ items: [...map.values()].slice(0, 40) });
  } catch (err) { errOut(res, err, "โหลดรายชื่อผู้ถูกหักภาษี"); }
});

router.get("/wht/:id", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบหนังสือ");
    const cert = await WhtCertificate.findById(req.params.id).lean();
    if (!cert) return fail(res, 404, "ไม่พบหนังสือ");
    res.json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "โหลดหนังสือหัก ณ ที่จ่าย"); }
});

router.post("/wht", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const b = req.body || {};
    const kind = ["manual", "contractor", "external"].includes(b.source?.kind) ? b.source.kind : "manual";
    const cert = new WhtCertificate({ source: { kind }, createdBy: { userId: String(req.userId || ""), name: actorName(req.user) } });
    let exp = null;
    if (kind === "contractor" || b.source?.expenseId) {
      if (!mongoose.isValidObjectId(b.source?.expenseId)) return fail(res, 400, "ไม่พบใบเบิกค่าจ้าง");
      exp = await Expense.findOne({ _id: b.source.expenseId, ...eligibleExpense }).lean();
      if (!exp) return fail(res, 409, "ใบเบิกค่าจ้างนี้ยังออก 50 ทวิ ไม่ได้ (ต้องอนุมัติแล้วและมียอดหัก ณ ที่จ่าย)");
      const dup = await WhtCertificate.findOne({ status: "issued", "source.expenseId": String(exp._id) }).select("docNumber").lean();
      if (dup) return fail(res, 409, `ใบเบิกนี้ออก 50 ทวิ ไปแล้ว (${dup.docNumber})`);
      cert.source = { kind: kind === "external" ? "external" : "contractor", expenseId: String(exp._id), expenseDocNo: exp.docNo || "" };
    }
    cert.payer = await companySnapshot(b.companyId);
    // จากใบเบิกค่าจ้าง: ไม่ส่งรายการมา = ค่าจ้างทำของ (แถว 5) ตามยอดก่อน VAT และยอดหักของใบเบิก
    const expLines = exp && !Array.isArray(b.lines) ? [{ type: "hire", row: 5, label: "ค่าจ้างทำของ", rate: exp.deductions?.whtRate || 3, amount: exp.total, tax: exp.deductions?.wht }] : undefined;
    applyWht(cert, {
      ...b,
      ...(expLines ? { lines: expLines } : {}),
      payee: b.payee || (exp ? { ...exp.contractor } : undefined),
      payDate: b.payDate || exp?.payment?.at || new Date(),
    });
    const msg = validateWht(cert);
    if (msg) return fail(res, 400, msg);
    cert.docNumber = kind === "external" ? cert.externalNo : await nextWhtNumber(cert.payer.companyId, new Date());
    pushLog(cert, req, "issued", kind === "external" ? "บันทึกหนังสือจากโปรแกรมอื่น" : `ออกหนังสือ ${cert.docNumber}`);
    if (b.sign && kind !== "external") {
      const seal = await sealFor(req.userId, { name: actorName(req.user), position: titleOf(req.user) || "" });
      if (seal) cert.signature = seal;
    }
    await cert.save();
    if (exp) await Expense.updateOne({ _id: exp._id }, { $set: { whtCert: { id: String(cert._id), docNumber: cert.docNumber } } });
    res.status(201).json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "ออกหนังสือหัก ณ ที่จ่าย"); }
});

router.put("/wht/:id", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบหนังสือ");
    const cert = await WhtCertificate.findById(req.params.id);
    if (!cert) return fail(res, 404, "ไม่พบหนังสือ");
    if (cert.status === "cancelled") return fail(res, 409, "หนังสือที่ยกเลิกแล้วแก้ไม่ได้");
    const b = req.body || {};
    const before = ML.snap(cert);
    // เปลี่ยนบริษัทผู้จ่ายได้ (ข้อมูลแช่แข็งใหม่) — เลขที่เดิมคงไว้
    if (b.companyId !== undefined && String(b.companyId || "") !== String(cert.payer?.companyId || "")) cert.payer = await companySnapshot(b.companyId);
    applyWht(cert, b);
    const msg = validateWht(cert);
    if (msg) return fail(res, 400, msg);
    if (cert.source?.kind === "external" && cert.externalNo) cert.docNumber = cert.externalNo;
    const changes = whtChanges(before, cert);
    pushLog(cert, req, "edited", changes.length ? ML.changesText(changes) : "แก้ไขข้อมูลทั่วไป");
    await cert.save();
    await ML.record(req, { ...whtRef(cert), changes });
    res.json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "แก้ไขหนังสือหัก ณ ที่จ่าย"); }
});

router.post("/wht/:id/cancel", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบหนังสือ");
    const cert = await WhtCertificate.findById(req.params.id);
    if (!cert) return fail(res, 404, "ไม่พบหนังสือ");
    if (cert.status === "cancelled") return fail(res, 409, "หนังสือนี้ยกเลิกไปแล้ว");
    cert.status = "cancelled";
    cert.cancelReason = clean(req.body?.reason, 300);
    pushLog(cert, req, "cancelled", cert.cancelReason);
    await cert.save();
    await ML.record(req, { ...whtRef(cert), action: "cancelled", reason: cert.cancelReason, changes: [{ label: "ภาษีที่หัก", from: ML.FORMAT.money0(cert.totals?.tax), to: "(ยกเลิก)" }] });
    if (cert.source?.expenseId) await Expense.updateOne({ _id: cert.source.expenseId, "whtCert.id": String(cert._id) }, { $unset: { whtCert: 1 } });
    res.json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "ยกเลิกหนังสือหัก ณ ที่จ่าย"); }
});

router.post("/wht/:id/sign", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบหนังสือ");
    const cert = await WhtCertificate.findById(req.params.id);
    if (!cert) return fail(res, 404, "ไม่พบหนังสือ");
    if (cert.status === "cancelled" || cert.source?.kind === "external") return fail(res, 409, "หนังสือนี้ลงนามในระบบไม่ได้");
    if (req.body?.action === "unsign") {
      if (!cert.signature?.hash) return fail(res, 409, "หนังสือนี้ยังไม่ได้ลงนาม");
      pushLog(cert, req, "unsigned", cert.signature.name || "");
      cert.signature = undefined;
    } else {
      const seal = await sealFor(req.userId, { name: actorName(req.user), position: titleOf(req.user) || "" });
      if (!seal) return fail(res, 409, "ยังไม่ได้ตั้งลายเซ็นอิเล็กทรอนิกส์ — ตั้งได้ที่ ตั้งค่า > ลายเซ็น");
      cert.signature = seal;
      pushLog(cert, req, "signed", seal.name);
    }
    await cert.save();
    res.json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "ลงนามหนังสือ"); }
});

router.post("/wht/:id/file", verifyToken, upload.single("file"), async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบหนังสือ");
    const cert = await WhtCertificate.findById(req.params.id);
    if (!cert) return fail(res, 404, "ไม่พบหนังสือ");
    if (!req.file) return fail(res, 400, "เลือกไฟล์");
    const f = await uploadFile(req.file, "tax/wht");
    cert.files = [...(cert.files || []), { ...f, by: actorName(req.user) }].slice(-10);
    pushLog(cert, req, "file", f.fileName);
    await cert.save();
    res.json({ cert: await certOut(cert) });
  } catch (err) { errOut(res, err, "แนบไฟล์"); }
});

// ════════════════════════════════════════════════════════════════════════════
// 3) ทะเบียนใบกำกับภาษีซื้อ
// ════════════════════════════════════════════════════════════════════════════
const PV_SIGN = { tax_invoice: 1, debit_note: 1, credit_note: -1 };

function applyPv(doc, b) {
  if (b.docKind !== undefined) doc.docKind = PV_SIGN[b.docKind] ? b.docKind : "tax_invoice";
  if (b.supplier) {
    const s = b.supplier;
    doc.supplier = { name: clean(s.name, 200), taxId: digits(s.taxId), branch: clean(s.branch, 40), address: clean(s.address, 400) };
  }
  if (b.invoiceNo !== undefined) doc.invoiceNo = clean(b.invoiceNo, 60);
  if (b.invoiceDate !== undefined) doc.invoiceDate = dateOr(b.invoiceDate, doc.invoiceDate || new Date());
  if (b.taxMonth !== undefined) doc.taxMonth = isMonth(b.taxMonth) ? b.taxMonth : monthKey(doc.invoiceDate || new Date());
  if (!doc.taxMonth) doc.taxMonth = monthKey(doc.invoiceDate || new Date());
  if (b.description !== undefined) doc.description = clean(b.description, 300);
  if (b.note !== undefined) doc.note = clean(b.note, 600);
  if (b.vatRate !== undefined) doc.vatRate = Math.min(100, Math.max(0, Number(b.vatRate) || 0));
  if (b.beforeVat !== undefined || b.vat !== undefined) {
    const base = round2(Math.max(0, Number(b.beforeVat ?? doc.beforeVat) || 0));
    const vat = b.vat === "" || b.vat == null ? round2((base * doc.vatRate) / 100) : round2(Math.max(0, Number(b.vat) || 0));
    doc.beforeVat = base; doc.vat = vat; doc.total = round2(base + vat);
  }
}
function validatePv(doc) {
  if (!doc.supplier?.name) return "กรอกชื่อผู้ขาย";
  if (doc.supplier.taxId.length !== 13) return "เลขประจำตัวผู้เสียภาษีผู้ขายต้องมี 13 หลัก (รายงานภาษีซื้อต้องใช้)";
  if (!doc.invoiceNo) return "กรอกเลขที่ใบกำกับภาษี";
  if (!(doc.vat > 0)) return "ยอดภาษีซื้อต้องมากกว่า 0";
  const d = monthDiff(monthKey(doc.invoiceDate), doc.taxMonth);
  if (d < 0) return "เดือนภาษีต้องไม่ก่อนเดือนที่ออกใบกำกับภาษี";
  if (d > 6) return "ใช้สิทธิ์ภาษีซื้อได้ภายใน 6 เดือนนับจากเดือนที่ออกใบกำกับภาษี";
  return "";
}
/** บริษัทผู้ซื้อไม่ได้จด VAT = นำภาษีซื้อมาหักไม่ได้ (ไม่ต้องลงทะเบียนภาษีซื้อ) */
async function pvVatBlock(doc) {
  const c = await svc.companyOf(doc.buyer?.companyId);
  return c && c.vatRegistered === false
    ? `${c.nameTh || "บริษัทนี้"} ไม่ได้จดทะเบียนภาษีมูลค่าเพิ่ม — นำภาษีซื้อมาหักไม่ได้ จึงไม่ต้องบันทึกในทะเบียนภาษีซื้อ (ลง VAT รวมเป็นค่าใช้จ่าย)`
    : "";
}
async function dupPv(doc) {
  return PurchaseVat.findOne({ _id: { $ne: doc._id }, status: "active", docKind: doc.docKind, "supplier.taxId": doc.supplier.taxId, invoiceNo: doc.invoiceNo }).select("taxMonth").lean();
}

router.get("/purchase-vat", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const q = {};
    if (isMonth(req.query.month)) q.taxMonth = req.query.month;
    else if (isMonth(req.query.fromMonth) || isMonth(req.query.toMonth)) q.taxMonth = { ...(isMonth(req.query.fromMonth) ? { $gte: req.query.fromMonth } : {}), ...(isMonth(req.query.toMonth) ? { $lte: req.query.toMonth } : {}) };
    if (["active", "cancelled"].includes(req.query.status)) q.status = req.query.status;
    Object.assign(q, await companyMatch("buyer.companyId", req.query.companyId));
    const s = clean(req.query.q, 80);
    if (s) {
      const rx = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      q.$or = [{ invoiceNo: rx }, { "supplier.name": rx }, { "supplier.taxId": rx }, { description: rx }, { "source.docNo": rx }];
    }
    const items = await PurchaseVat.find(q).select("-log").sort({ invoiceDate: 1, createdAt: 1 }).limit(3000).lean();
    res.json({ items });
  } catch (err) { errOut(res, err, "โหลดภาษีซื้อ"); }
});

router.get("/purchase-vat/sources", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const used = new Set((await PurchaseVat.distinct("source.id", { status: "active", "source.id": { $ne: "" } })).map(String));
    const prs = await PurchaseRequest.find({ status: { $in: ["ordered", "partial", "received"] }, vatRate: { $gt: 0 } })
      .sort({ updatedAt: -1 }).limit(200).select("docNo subject vatRate estSubtotal estTotal actualTotal items.actualAmount order receivedAt docDate").lean();
    const exps = await Expense.find({ kind: "claim", claimType: "contractor", status: { $in: LIVE_EXPENSE }, "deductions.vat": { $gt: 0 } })
      .sort({ docDate: -1 }).limit(200).select("docNo subject total contractor deductions docDate payment.at").lean();
    const items = [
      ...prs.filter((p) => !used.has(String(p._id))).map((p) => {
        const actualSub = (p.items || []).reduce((s, it) => s + (Number(it.actualAmount) || 0), 0);
        const base = round2(actualSub || p.estSubtotal || 0);
        return { kind: "purchase", id: String(p._id), docNo: p.docNo || "", title: p.subject, supplier: { name: p.order?.supplier || "" }, date: p.receivedAt || p.order?.orderedAt || p.docDate, beforeVat: base, vatRate: p.vatRate, vat: round2((base * p.vatRate) / 100), invoiceNo: "" };
      }),
      ...exps.filter((e) => !used.has(String(e._id))).map((e) => ({
        kind: "contractor", id: String(e._id), docNo: e.docNo || "", title: e.subject, supplier: { name: e.contractor?.name || "", taxId: e.contractor?.taxId || "", address: e.contractor?.address || "" },
        date: e.payment?.at || e.docDate, beforeVat: round2(e.total), vatRate: e.deductions?.vatRate || 7, vat: round2(e.deductions?.vat), invoiceNo: "",
      })),
    ];
    res.json({ items });
  } catch (err) { errOut(res, err, "โหลดรายการที่ยังไม่บันทึกภาษีซื้อ"); }
});

router.get("/purchase-vat/suppliers", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const s = clean(req.query.q, 60);
    const rx = s ? new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
    const rows = await PurchaseVat.find(rx ? { $or: [{ "supplier.name": rx }, { "supplier.taxId": rx }] } : {}).sort({ createdAt: -1 }).limit(400).select("supplier").lean();
    const map = new Map();
    for (const r of rows) { const k = `${r.supplier?.name}|${r.supplier?.taxId}|${r.supplier?.branch}`; if (r.supplier?.name && !map.has(k)) map.set(k, r.supplier); }
    res.json({ items: [...map.values()].slice(0, 40) });
  } catch (err) { errOut(res, err, "โหลดรายชื่อผู้ขาย"); }
});

router.post("/purchase-vat", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    const b = req.body || {};
    const doc = new PurchaseVat({ createdBy: { userId: String(req.userId || ""), name: actorName(req.user) } });
    if (b.source?.id && ["purchase", "contractor", "claim"].includes(b.source.kind)) {
      if (!mongoose.isValidObjectId(b.source.id)) return fail(res, 400, "ไม่พบเอกสารต้นทาง");
      const used = await PurchaseVat.findOne({ status: "active", "source.id": String(b.source.id) }).select("invoiceNo").lean();
      if (used) return fail(res, 409, `เอกสารนี้บันทึกภาษีซื้อไปแล้ว (ใบกำกับ ${used.invoiceNo})`);
      doc.source = { kind: b.source.kind, id: String(b.source.id), docNo: clean(b.source.docNo, 40) };
    }
    doc.buyer = await companySnapshot(b.companyId).then((c) => ({ companyId: c.companyId, nameTh: c.nameTh, taxId: c.taxId, branch: c.branch }));
    applyPv(doc, { vatRate: 7, ...b, beforeVat: b.beforeVat ?? 0 });
    const msg = validatePv(doc);
    if (msg) return fail(res, 400, msg);
    const regErr = await pvVatBlock(doc);
    if (regErr) return fail(res, 409, regErr);
    const dup = await dupPv(doc);
    if (dup) return fail(res, 409, `ใบกำกับเลขที่นี้ของผู้ขายรายนี้บันทึกไว้แล้ว (เดือนภาษี ${dup.taxMonth})`);
    pushLog(doc, req, "created", `${doc.supplier.name} ${doc.invoiceNo}`);
    await doc.save();
    res.status(201).json({ item: doc.toObject() });
  } catch (err) { errOut(res, err, "บันทึกภาษีซื้อ"); }
});

router.put("/purchase-vat/:id", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบรายการ");
    const doc = await PurchaseVat.findById(req.params.id);
    if (!doc) return fail(res, 404, "ไม่พบรายการ");
    if (doc.status === "cancelled") return fail(res, 409, "รายการที่ยกเลิกแล้วแก้ไม่ได้");
    const b = req.body || {};
    const before = ML.snap(doc);
    if (b.companyId !== undefined && String(b.companyId || "") !== String(doc.buyer?.companyId || "")) {
      const c = await companySnapshot(b.companyId);
      doc.buyer = { companyId: c.companyId, nameTh: c.nameTh, taxId: c.taxId, branch: c.branch };
    }
    applyPv(doc, b);
    const msg = validatePv(doc);
    if (msg) return fail(res, 400, msg);
    const regErr = await pvVatBlock(doc);
    if (regErr) return fail(res, 409, regErr);
    const dup = await dupPv(doc);
    if (dup) return fail(res, 409, `ใบกำกับเลขที่นี้ของผู้ขายรายนี้บันทึกไว้แล้ว (เดือนภาษี ${dup.taxMonth})`);
    const changes = ML.diff(before, doc, ML.SPECS.purchaseVat);
    pushLog(doc, req, "edited", changes.length ? ML.changesText(changes) : "แก้ไขข้อมูลทั่วไป");
    await doc.save();
    await ML.record(req, { ...pvRef(doc), changes });
    res.json({ item: doc.toObject() });
  } catch (err) { errOut(res, err, "แก้ไขภาษีซื้อ"); }
});

router.post("/purchase-vat/:id/cancel", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบรายการ");
    const doc = await PurchaseVat.findById(req.params.id);
    if (!doc) return fail(res, 404, "ไม่พบรายการ");
    if (doc.status === "cancelled") return fail(res, 409, "รายการนี้ยกเลิกไปแล้ว");
    doc.status = "cancelled";
    doc.cancelReason = clean(req.body?.reason, 300);
    pushLog(doc, req, "cancelled", doc.cancelReason);
    await doc.save();
    await ML.record(req, { ...pvRef(doc), action: "cancelled", reason: doc.cancelReason, changes: [{ label: "ภาษีซื้อ", from: ML.FORMAT.money0(doc.vat), to: "(ยกเลิก)" }] });
    res.json({ item: doc.toObject() });
  } catch (err) { errOut(res, err, "ยกเลิกรายการภาษีซื้อ"); }
});

router.post("/purchase-vat/:id/file", verifyToken, upload.single("file"), async (req, res) => {
  try {
    if (!canManage(req)) return fail(res, 403, "ไม่มีสิทธิ์");
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบรายการ");
    const doc = await PurchaseVat.findById(req.params.id);
    if (!doc) return fail(res, 404, "ไม่พบรายการ");
    if (!req.file) return fail(res, 400, "เลือกไฟล์");
    const f = await uploadFile(req.file, "tax/purchase-vat");
    doc.files = [...(doc.files || []), { ...f, by: actorName(req.user) }].slice(-10);
    pushLog(doc, req, "file", f.fileName);
    await doc.save();
    res.json({ item: doc.toObject() });
  } catch (err) { errOut(res, err, "แนบไฟล์"); }
});

module.exports = router;
