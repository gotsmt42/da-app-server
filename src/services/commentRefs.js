/**
 * commentRefs — รายการที่คุย/คอมเมนต์ได้ (ERP เฟส 5 · 14 ธ.ค. 2569) : โหลด · สิทธิ์ดู · ชื่อรายการ · เจ้าของ
 *   🔒 กติกาเดียวกับ GET /:id ของแต่ละโมดูล — เห็นรายการได้ = เห็น/ตอบความคิดเห็นได้ (ไม่เขียนกฎใหม่ที่หลวมกว่า)
 *   เจ้าของ (owners) = ได้แจ้งเตือนเมื่อมีข้อความใหม่ในรายการของตัวเอง (นอกจากคนที่เคยคุยในรายการนั้น)
 */
const mongoose = require("../db");
const { can } = require("../config/roles");

const uid = (req) => String(req.userId || "");
const ids = (...xs) => [...new Set(xs.flat().map((x) => String(x || "")).filter(Boolean))];
const mine = (req, d) => [d?.requester?.userId, d?.createdBy?.userId].map(String).includes(uid(req));
const lazy = (name) => () => require(`../models/${name}`);

const REFS = {
  customer: {
    model: lazy("Customer"),
    select: "cCompany cSite",
    canView: () => true, // ทะเบียนลูกค้าเปิดให้ทุกคนที่ล็อกอิน (GET /customer/:id)
    label: (d) => [d.cCompany, d.cSite].filter(Boolean).join(" · ") || "ลูกค้า",
    url: (d) => `/customers?tab=registry&id=${d._id}`,
    owners: () => [],
  },
  salesDoc: {
    model: lazy("SalesDoc"),
    select: "docType docNumber status customer.name createdBy salesperson",
    canView: (req, d) => can(req.user, "editFinance") || can(req.user, "viewAllSales")
      || (d.docType === "quotation" && can(req.user, "createSalesPlan") && String(d.createdBy?.userId) === uid(req)),
    label: (d) => {
      const t = require("./salesDocService").TYPES[d.docType]?.label || "เอกสารขาย";
      return `${t} ${d.docNumber || "(ร่าง)"}${d.customer?.name ? ` · ${d.customer.name}` : ""}`;
    },
    url: (d) => `/sales-docs/${String(d.docType || "quotation").replace(/_/g, "-")}/${d._id}`, // ตรงกับ docPath ฝั่งหน้าจอ (slug = ชนิดที่ _ เป็น -)
    owners: (d) => ids(d.createdBy?.userId, d.salesperson?.userId),
  },
  expense: {
    model: lazy("Expense"),
    select: "docNo subject requester createdBy",
    canView: (req, d) => mine(req, d) || ["viewAllExpenses", "reviewExpense", "approveExpense", "disburseExpense"].some((k) => can(req.user, k)),
    label: (d) => `ใบเบิก ${d.docNo || ""}${d.subject ? ` · ${d.subject}` : ""}`.trim(),
    url: (d) => `/expenses/${d._id}`,
    owners: (d) => ids(d.requester?.userId, d.createdBy?.userId),
  },
  purchase: {
    model: lazy("PurchaseRequest"),
    select: "docNo subject requester createdBy",
    canView: (req, d) => mine(req, d) || ["viewAllExpenses", "reviewExpense", "approveExpense"].some((k) => can(req.user, k)),
    label: (d) => `ใบขอซื้อ ${d.docNo || ""}${d.subject ? ` · ${d.subject}` : ""}`.trim(),
    url: (d) => `/purchase/${d._id}`,
    owners: (d) => ids(d.requester?.userId, d.createdBy?.userId),
  },
  leave: {
    model: lazy("LeaveRequest"),
    select: "docNo person createdBy substitute",
    canView: (req, d) => can(req.user, "approveLeave") || can(req.user, "viewAllJobs")
      || [d.person?.userId, d.createdBy?.userId, d.substitute?.userId].map(String).includes(uid(req)),
    label: (d) => `ใบลา ${d.docNo || ""}${d.person?.name ? ` · ${d.person.name}` : ""}`.trim(),
    url: (d) => `/leave/${d._id}`,
    owners: (d) => ids(d.person?.userId, d.createdBy?.userId),
  },
  ot: {
    model: lazy("OtRequest"),
    select: "docNo subject requester createdBy memberIds",
    canView: (req, d) => can(req.user, "viewAllExpenses") || mine(req, d) || (d.memberIds || []).map(String).includes(uid(req)),
    label: (d) => `ใบขอ OT ${d.docNo || ""}${d.subject ? ` · ${d.subject}` : ""}`.trim(),
    url: (d) => `/ot/${d._id}`,
    owners: (d) => ids(d.requester?.userId, d.createdBy?.userId),
  },
  stockRequest: {
    model: lazy("StockRequest"),
    select: "docNo requester projectName jobTitle",
    canView: (req, d) => can(req.user, "manageStock") || String(d.requester?.userId) === uid(req),
    label: (d) => `ใบเบิกของ ${d.docNo || ""}${d.projectName || d.jobTitle ? ` · ${d.projectName || d.jobTitle}` : ""}`.trim(),
    url: (d) => `/stock?id=${d._id}`,
    owners: (d) => ids(d.requester?.userId),
  },
  wht: {
    model: lazy("WhtCertificate"),
    select: "docNumber payee.name createdBy",
    canView: (req) => can(req.user, "editFinance"),
    label: (d) => `50 ทวิ ${d.docNumber || ""}${d.payee?.name ? ` · ${d.payee.name}` : ""}`.trim(),
    url: (d) => `/tax/wht?id=${d._id}`,
    owners: (d) => ids(d.createdBy?.userId),
  },
  purchaseVat: {
    model: lazy("PurchaseVat"),
    select: "invoiceNo supplier.name createdBy taxMonth",
    canView: (req) => can(req.user, "editFinance"),
    label: (d) => `ภาษีซื้อ ${d.invoiceNo || ""}${d.supplier?.name ? ` · ${d.supplier.name}` : ""}`.trim(),
    url: (d) => `/tax/purchase-vat?month=${d.taxMonth || ""}&id=${d._id}`,
    owners: (d) => ids(d.createdBy?.userId),
  },
};

/** โหลดรายการ + ตรวจสิทธิ์ → { ref, doc } หรือ { status, message } */
async function resolveRef(req, refType, refId) {
  const ref = REFS[refType];
  if (!ref) return { status: 400, message: "ชนิดรายการไม่ถูกต้อง" };
  if (!mongoose.isValidObjectId(refId)) return { status: 404, message: "ไม่พบรายการ" };
  const doc = await ref.model().findById(refId).select(ref.select).lean();
  if (!doc) return { status: 404, message: "ไม่พบรายการ" };
  if (!ref.canView(req, doc)) return { status: 403, message: "ไม่มีสิทธิ์ดูรายการนี้" };
  return { ref, doc };
}

module.exports = { REFS, resolveRef };
