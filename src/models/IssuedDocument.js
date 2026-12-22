const mongoose = require("../db");

/**
 * IssuedDocument — ทะเบียนเอกสารที่ "ออกจริง" ไปแล้ว (ใบแจ้งเข้างาน / ใบส่งมอบงาน)
 *
 * ✅ ทำไมต้องมีตารางนี้:
 * เดิมพอกดออกเอกสาร ไฟล์ PDF จะถูกสร้างแล้วส่งให้ผู้ใช้ไปเลย — ระบบไม่เคยรู้เลยว่าเคยออกใบอะไรไปบ้าง
 * ใครออก ออกให้โครงการไหน เมื่อไหร่ ทั้งที่เลขที่เอกสารถูกกินไปจริงจาก DocCounter แล้ว ผลคือ
 *   • ตามหาใบเก่าไม่ได้เลย ต้องไปไล่ถามคนที่ออกว่าเก็บไฟล์ไว้ไหม
 *   • เลขที่เอกสารในทะเบียน (DocCounter) เดินไปเรื่อยๆ แต่ไม่มีอะไรบอกว่าเลขไหนเป็นของใบไหน
 *   • ไม่รู้ว่าใบที่ออกไปแล้วส่งถึงลูกค้าหรือยัง ลูกค้าเซ็นรับหรือยัง
 * ✅ ตารางนี้บันทึก "หนึ่งแถวต่อหนึ่งใบที่ออกจริง" ตอนกดยืนยันในกล่องออกเอกสาร แล้วเปลี่ยนสถานะติดตาม
 * ต่อได้ (ส่งแล้ว / ลูกค้ารับแล้ว / ยกเลิก)
 *
 * ⚠️ ไม่เก็บไฟล์ PDF ไว้ในฐานข้อมูล — ไฟล์ถูกสร้างสดจากข้อมูลในฟอร์มทุกครั้ง (ดู workNoticePdf.js /
 * deliveryNotePdf.js) การเก็บไบนารีลง Mongo จะทำให้ฐานข้อมูลบวมเร็วมากโดยไม่จำเป็น — เก็บ "ข้อมูลที่ใช้
 * สร้างเอกสาร" (snapshot) แทน ซึ่งเล็กกว่าหลายร้อยเท่าและยังใช้ออกไฟล์ใบเดิมซ้ำได้เหมือนกันทุกประการ
 */

// ✅ สถานะติดตามเอกสารหลังออกไปแล้ว — ไล่ตามลำดับการใช้งานจริง
// ⚠️ "cancelled" ไม่ได้ลบแถวทิ้ง — เอกสารที่ออกไปแล้วกินเลขที่ไปแล้ว ต้องคงอยู่ในทะเบียนเสมอเพื่อให้
// อธิบายได้ว่าเลขนั้นหายไปไหน (ถ้าลบทิ้งจะกลายเป็นเลขขาดช่วงที่ไม่มีใครรู้สาเหตุ)
const DOC_STATUSES = ["issued", "sent", "acknowledged", "cancelled"];

const issuedDocumentSchema = new mongoose.Schema(
  {
    // "notice" = ใบแจ้งเข้างาน, "delivery" = ใบส่งมอบงาน — ตรงกับ docType ของ DocCounter
    docType: { type: String, required: true, index: true },
    // เลขที่เอกสารที่กินไปจริง เช่น "000016/2569"
    docNumber: { type: String, required: true, index: true },
    issuedAt: { type: Date, required: true, default: Date.now },

    // ── ข้อมูลสำหรับค้นหา/แสดงในตาราง (แยกฟิลด์ออกมาเพื่อให้ query/sort ได้จริง) ──
    subject: { type: String, default: "" },
    site: { type: String, default: "", index: true },
    customerCompany: { type: String, default: "" },
    workLabel: { type: String, default: "" },
    roundLabel: { type: String, default: "" },
    signerName: { type: String, default: "" },

    // งานที่เอกสารใบนี้ผูกอยู่ — ใช้กดข้ามไปดูงานต้นทางได้จากหน้าทะเบียน
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: "Events", default: null },
    contractNo: { type: String, default: "" },
    // 📜 (22 ธ.ค. 2569) เอกสารสัญญา (docType "contract") ผูกกับ "ทั้งสัญญา" ไม่ใช่งานครั้งใดครั้งหนึ่ง — หนึ่งสัญญามีฉบับที่ใช้อยู่ได้ฉบับเดียว
    contractGroupId: { type: String, default: "", index: true },

    status: { type: String, enum: DOC_STATUSES, default: "issued", index: true },
    // บันทึกเพิ่มเติมของแต่ละใบ (เช่น "ส่งทางอีเมลแล้ว 12/8", "ลูกค้าขอแก้วันที่")
    note: { type: String, default: "" },

    // ✅ snapshot ของฟอร์มทั้งก้อน — เอาไว้ออกไฟล์ใบเดิมซ้ำได้ตรงกับที่ส่งลูกค้าไปเป๊ะๆ
    // ⚠️ Mixed เพราะโครงสร้างฟอร์มของเอกสาร 2 ชนิดไม่เหมือนกัน (ใบแจ้งมี dayRows / ใบส่งมอบมี attachments)
    // และจะเพิ่มชนิดเอกสารใหม่ได้โดยไม่ต้องแก้ schema นี้อีก
    formSnapshot: { type: mongoose.Schema.Types.Mixed, default: {} },

    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    issuedByName: { type: String, default: "" },

    /**
     * ✅ (25 พ.ย. 2569 ผู้ใช้: "การออกใบแจ้งเข้างาน ทำให้สามารถกดแก้ไขได้ย้อนหลัง หรือสร้างซ้ำ เผื่อกำหนดการงานมีการแก้ไข")
     * แก้ไขใบเดิม (เลขเดิม) — เก็บฉบับก่อนแก้ไว้ใน revisions ทุกครั้ง (ตามกลับได้ว่าเคยส่งอะไรไป) · revisionNo = แก้มาแล้วกี่ครั้ง
     */
    revisionNo: { type: Number, default: 0 },
    revisedAt: { type: Date, default: null },
    revisedByName: { type: String, default: "" },
    revisions: {
      type: [{
        _id: false,
        at: { type: Date, default: Date.now },
        byName: { type: String, default: "" },
        issuedAt: Date,
        subject: String,
        formSnapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
      }],
      default: [],
    },
    /** ออกใบใหม่แทน — ใบใหม่ชี้ใบเดิม (supersedes) · ใบเดิมถูกยกเลิกและชี้ใบใหม่ (supersededBy) */
    supersedes: { type: mongoose.Schema.Types.ObjectId, ref: "IssuedDocument", default: null },
    supersedesNumber: { type: String, default: "" },
    supersededBy: { type: mongoose.Schema.Types.ObjectId, ref: "IssuedDocument", default: null },
    supersededByNumber: { type: String, default: "" },
  },
  { timestamps: true }
);

// ✅ ดัชนีคู่ — หน้าทะเบียนเรียงตาม "ออกล่าสุดขึ้นก่อน" เสมอ และมักกรองด้วยชนิดเอกสารควบคู่กันไป
issuedDocumentSchema.index({ docType: 1, issuedAt: -1 });
issuedDocumentSchema.index({ eventId: 1, docType: 1 });

const IssuedDocument = mongoose.model("IssuedDocument", issuedDocumentSchema);

/**
 * ✅ ผู้ใช้สั่ง (3 ต.ค. 2569): "ถ้างานนี้มีการออกใบไปแล้วไม่ให้ออกซ้ำ" — หนึ่งงานมีใบแต่ละชนิดที่ยังใช้อยู่ได้ใบเดียว
 *    ใบที่ถูก "ยกเลิก" ในทะเบียนไม่นับ (ทางออกเมื่อจำเป็นต้องออกใหม่จริง: ยกเลิกใบเดิมก่อน)
 * @returns {Promise<object|null>} ใบที่ยังใช้อยู่ของงานนี้ (ล่าสุด) หรือ null
 */
IssuedDocument.activeFor = async function activeFor(eventId, docType) {
  if (!eventId || !mongoose.isValidObjectId(eventId)) return null;
  return IssuedDocument.findOne({ eventId, docType, status: { $ne: "cancelled" } })
    .sort({ issuedAt: -1, createdAt: -1 })
    .select("docType docNumber issuedAt status issuedBy issuedByName site subject formSnapshot eventId customerCompany revisionNo revisedAt revisedByName supersedes supersedesNumber")
    .lean();
};
/**
 * 📜 (22 ธ.ค. 2569 ผู้ใช้: "ออกแล้วไม่ให้ออกซ้ำกันเลขพลาด ให้แก้ไขแทน") ฉบับที่ยังใช้อยู่ของสัญญานี้ (ไม่นับที่ยกเลิก)
 * @returns {Promise<object|null>}
 */
// docType: "contract" (เอกสารสัญญา) · "scope" (Scope of Work แนบสัญญา) — ชนิดละฉบับต่อสัญญา
IssuedDocument.activeForContract = async function activeForContract(contractGroupId, docType = "contract") {
  const gid = String(contractGroupId || "").trim();
  if (!gid) return null;
  return IssuedDocument.findOne({ docType, contractGroupId: gid, status: { $ne: "cancelled" } })
    .sort({ issuedAt: -1, createdAt: -1 })
    .lean();
};
module.exports = IssuedDocument;
module.exports.DOC_STATUSES = DOC_STATUSES;
