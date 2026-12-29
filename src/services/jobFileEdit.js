/**
 * แก้ชื่อไฟล์ / ย้ายไฟล์ไปเอกสารอีกชนิดของงานเดียวกัน (27 ธ.ค. 2569) — ตรรกะล้วน ไม่แตะฐานข้อมูล (ตรวจด้วย npm run check:job-files)
 *   ผู้ใช้: "ปุ่ม more ตรงนี้ให้มันดูมีอะไรมากกว่านี้ … และใช้งานจริงกับระบบได้"
 *   แนบผิดช่อง = ย้ายได้เลย ไม่ต้องลบแล้วแนบใหม่ (ไฟล์ · วันที่แนบ · _id คงเดิม)
 * ⚠️ กติกาเดียวกับการแนบ/ลบ (routes/calendarEvent/files.js): งานปิดแล้วคนนอกฝ่ายบริหารแก้ได้เฉพาะใบเสนอราคา · ใบเสนอราคาฉบับเดิมที่ส่งลูกค้าแล้วแตะไม่ได้
 */
const DONE = "ดำเนินการเสร็จสิ้น";
const DOC_LABEL = { report: "Service Report", quotation: "ใบเสนอราคาเพิ่มเติม", invoice: "เอกสารการเงิน", completion: "ใบส่งมอบงาน" };
const isDocType = (t) => Object.prototype.hasOwnProperty.call(DOC_LABEL, t);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const extOf = (name) => (String(name || "").match(/\.[A-Za-z0-9]{1,6}$/) || [""])[0];

/** ชื่อใหม่ที่บันทึกได้ — ตัดอักขระที่ใช้เป็นชื่อไฟล์ไม่ได้ · นามสกุลคงเดิมเสมอ (เปลี่ยนแล้วเปิดไฟล์ไม่ได้) · "" = ใช้ไม่ได้ */
function cleanName(input, original) {
  const ext = extOf(original);
  // eslint-disable-next-line no-control-regex -- ตั้งใจตัดอักขระควบคุมออกจากชื่อไฟล์
  let base = String(input || "").replace(/[\u0000-\u001f\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  if (ext && base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length).trim();
  base = base.replace(/^\.+/, "").slice(0, 150).trim();
  return base ? base + ext : "";
}

/**
 * @param event  งาน (lean) · user = { name, admin }
 * @param target งานวันที่จะเก็บเอกสาร (งานหลายวัน = วันสุดท้าย) ใช้กับไฟล์จากแชท
 * @returns { status, error } หรือ { filter, update, log, moved }
 */
function planFileEdit(event, { type, fileId, fileName, toType } = {}, { admin = false, by = "", byId = "", target = null } = {}) {
  const fail = (status, error) => ({ status, error });
  // 💬 (28 ธ.ค. 2569) ไฟล์จากแชท/รูปหน้างาน → เก็บเป็นเอกสารงาน: คัดลอกไป ของเดิมยังอยู่ในแชท
  if (type === "sitePhoto") {
    const src = (event.sitePhotoFiles || []).find((f) => String(f._id) === String(fileId));
    if (!src) return fail(404, "ไม่พบไฟล์นี้ อาจถูกลบไปแล้ว");
    if (!isDocType(toType)) return fail(400, "ชนิดเอกสารปลายทางไม่ถูกต้อง");
    const to = target || event;
    if (to.status === DONE && !admin && toType !== "quotation") return fail(403, "งานนี้ปิดแล้ว ไม่สามารถเพิ่มเอกสารได้");
    if ((to[`${toType}Files`] || []).some((f) => f.fileUrl === src.fileUrl)) return fail(400, `ไฟล์นี้อยู่ใน${DOC_LABEL[toType]}แล้ว`);
    const entry = { fileName: src.fileName, fileUrl: src.fileUrl, fileType: src.fileType, uploadedAt: new Date(), uploadedBy: by, ...(byId ? { uploadedById: byId } : {}), ...(toType === "quotation" ? { revision: Number(to.quotationRevision) || 0 } : {}) };
    return {
      filter: { _id: to._id, [`${toType}Files.fileUrl`]: { $ne: src.fileUrl } }, moved: true,
      update: { $push: { [`${toType}Files`]: entry }, $set: { [`documentSent${cap(toType)}`]: true, ...(toType === "report" ? {} : { [`${toType}Applicable`]: true }) } },
      log: { action: "file_uploaded", detail: `${DOC_LABEL[toType]}: ${src.fileName || "ไฟล์"} (จากแชท)` },
    };
  }
  if (!isDocType(type)) return fail(400, "ชนิดเอกสารไม่ถูกต้อง");
  const from = `${type}Files`;
  const file = (event[from] || []).find((f) => String(f._id) === String(fileId));
  if (!file) return fail(404, "ไม่พบไฟล์นี้ อาจถูกลบหรือย้ายไปแล้ว");
  if (type === "quotation" && file.supersededAt) return fail(400, "ไฟล์นี้เป็นใบเสนอราคาฉบับเดิมที่ส่งลูกค้าไปแล้ว — เก็บไว้เป็นประวัติ แก้ไขไม่ได้");
  const closed = event.status === DONE && !admin;
  const filter = { _id: event._id, [`${from}._id`]: file._id };

  if (toType !== undefined) {
    if (!isDocType(toType)) return fail(400, "ชนิดเอกสารปลายทางไม่ถูกต้อง");
    if (toType === type) return fail(400, "ไฟล์นี้อยู่ในเอกสารชนิดนี้อยู่แล้ว");
    if (closed) return fail(403, "งานนี้ปิดแล้ว ไม่สามารถย้ายไฟล์ได้");
    const { revision, supersededAt, ...entry } = file; // ฉบับ (Rev.) เป็นของใบเสนอราคาเท่านั้น
    if (toType === "quotation") entry.revision = Number(event.quotationRevision) || 0;
    const set = {
      [`documentSent${cap(type)}`]: event[from].length > 1,
      [`documentSent${cap(toType)}`]: true,
      ...(toType === "report" ? {} : { [`${toType}Applicable`]: true }),
    };
    return {
      filter, moved: true,
      update: { $pull: { [from]: { _id: file._id } }, $push: { [`${toType}Files`]: entry }, $set: set },
      log: { action: "file_moved", detail: `${file.fileName || "ไฟล์"}: ย้ายจาก ${DOC_LABEL[type]} ไป ${DOC_LABEL[toType]}` },
    };
  }

  if (closed && type !== "quotation") return fail(403, "งานนี้ปิดแล้ว ไม่สามารถแก้ไขไฟล์ได้");
  const name = cleanName(fileName, file.fileName);
  if (!name) return fail(400, "กรุณาใส่ชื่อไฟล์");
  if (name === file.fileName) return fail(400, "ชื่อไฟล์ยังเหมือนเดิม");
  return {
    filter, moved: false,
    update: { $set: { [`${from}.$.fileName`]: name } },
    log: { action: "file_renamed", detail: `${DOC_LABEL[type]}: ${file.fileName || "ไฟล์"} → ${name}` },
  };
}

/** ช่องที่หน้าจอต้องอัปเดตหลังแก้ */
const PATCH_FIELDS = Object.keys(DOC_LABEL).flatMap((t) => [`${t}Files`, `documentSent${cap(t)}`, ...(t === "report" ? [] : [`${t}Applicable`])]).concat("quotationStatus", "quotationSentAt");

module.exports = { planFileEdit, cleanName, PATCH_FIELDS, DONE };
