/**
 * ตรวจกติกาแก้ชื่อ/ย้ายไฟล์เอกสารของงาน (services/jobFileEdit.js) — ไม่แตะฐานข้อมูล
 * รัน: npm run check:job-files
 */
const assert = require("node:assert/strict");
const { planFileEdit, cleanName, PATCH_FIELDS, DONE } = require("../src/services/jobFileEdit");
const Events = require("../src/models/Events");

const F = (id, o = {}) => ({ _id: id, fileName: `${id}.pdf`, fileUrl: `https://x/${id}.pdf`, uploadedAt: new Date(1), ...o });
const ev = (o = {}) => ({ _id: "e", status: "ยืนยันแล้ว", quotationRevision: 2, reportFiles: [F("r1"), F("r2")], quotationFiles: [F("q1", { revision: 1 })], invoiceFiles: [], ...o });

const cases = {
  "ชื่อไฟล์: นามสกุลคงเดิม · ตัดอักขระต้องห้าม · ว่างใช้ไม่ได้": () => {
    assert.equal(cleanName("ใบงาน เดือน 7", "a.pdf"), "ใบงาน เดือน 7.pdf");
    assert.equal(cleanName("ใบงาน.pdf", "a.PDF"), "ใบงาน.PDF");
    assert.equal(cleanName("ใบงาน.exe", "a.pdf"), "ใบงาน.exe.pdf");
    assert.equal(cleanName("a/b:c\n<d>", "x.jpg"), "a b c d.jpg");
    assert.equal(cleanName("  .pdf ", "a.pdf"), "");
    assert.equal(cleanName("", "a.pdf"), "");
    assert.ok(cleanName("ก".repeat(500), "a.pdf").length <= 154);
  },
  "ไฟล์จากแชท → เอกสารงาน: คัดลอก ของเดิมอยู่ครบ ไม่ซ้ำ ใช้สิทธิ์งานปิดแล้วเหมือนกัน": () => {
    const src = ev({ sitePhotoFiles: [F("s1")] });
    const p = planFileEdit(src, { type: "sitePhoto", fileId: "s1", toType: "report" }, { by: "สันติ", target: ev({ _id: "last" }) });
    assert.equal(p.filter._id, "last");
    assert.equal(p.update.$pull, undefined);
    assert.deepEqual([p.update.$push.reportFiles._id, p.update.$push.reportFiles.fileUrl, p.update.$push.reportFiles.uploadedBy], [undefined, "https://x/s1.pdf", "สันติ"]);
    assert.equal(planFileEdit(src, { type: "sitePhoto", fileId: "s1", toType: "sitePhoto" }).status, 400);
    assert.equal(planFileEdit({ ...src, reportFiles: [F("s1")] }, { type: "sitePhoto", fileId: "s1", toType: "report" }).status, 400);
    assert.equal(planFileEdit({ ...src, status: DONE }, { type: "sitePhoto", fileId: "s1", toType: "report" }).status, 403);
    assert.ok(planFileEdit({ ...src, status: DONE }, { type: "sitePhoto", fileId: "s1", toType: "report" }, { admin: true }).update);
  },
  "แก้ชื่อ: แก้เฉพาะไฟล์นั้น พร้อมประวัติ": () => {
    const p = planFileEdit(ev(), { type: "report", fileId: "r2", fileName: "ใหม่" });
    assert.deepEqual(p.filter, { _id: "e", "reportFiles._id": "r2" });
    assert.deepEqual(p.update, { $set: { "reportFiles.$.fileName": "ใหม่.pdf" } });
    assert.match(p.log.detail, /r2\.pdf → ใหม่\.pdf/);
    assert.equal(planFileEdit(ev(), { type: "report", fileId: "r2", fileName: "r2" }).status, 400);
  },
  "ย้าย: ไฟล์เดิมทั้งก้อน · ช่องเดิม/ใหม่อัปเดตสถานะเอกสาร": () => {
    const p = planFileEdit(ev(), { type: "report", fileId: "r1", toType: "invoice" });
    assert.deepEqual(p.update.$pull, { reportFiles: { _id: "r1" } });
    assert.equal(p.update.$push.invoiceFiles._id, "r1");
    assert.equal(+p.update.$push.invoiceFiles.uploadedAt, 1);
    assert.deepEqual(p.update.$set, { documentSentReport: true, documentSentInvoice: true, invoiceApplicable: true });
    assert.equal(planFileEdit(ev({ reportFiles: [F("r1")] }), { type: "report", fileId: "r1", toType: "invoice" }).update.$set.documentSentReport, false);
  },
  "ย้ายเข้า/ออกใบเสนอราคา: ฉบับ (Rev.) ถูกต้อง": () => {
    assert.equal(planFileEdit(ev(), { type: "report", fileId: "r1", toType: "quotation" }).update.$push.quotationFiles.revision, 2);
    const out = planFileEdit(ev(), { type: "quotation", fileId: "q1", toType: "report" }).update;
    assert.ok(!("revision" in out.$push.reportFiles));
    assert.ok(!("reportApplicable" in out.$set));
  },
  "ทำไม่ได้: ใบเสนอราคาฉบับเดิม · งานปิดแล้ว · ชนิดผิด · ไม่พบไฟล์": () => {
    const old = ev({ quotationFiles: [F("q0", { supersededAt: new Date() })] });
    for (const o of [{ fileName: "x" }, { toType: "report" }]) assert.equal(planFileEdit(old, { type: "quotation", fileId: "q0", ...o }, { admin: true }).status, 400);
    const shut = ev({ status: DONE });
    assert.equal(planFileEdit(shut, { type: "report", fileId: "r1", fileName: "x" }).status, 403);
    assert.equal(planFileEdit(shut, { type: "quotation", fileId: "q1", toType: "report" }).status, 403);
    assert.ok(planFileEdit(shut, { type: "quotation", fileId: "q1", fileName: "x" }).update);
    assert.ok(planFileEdit(shut, { type: "report", fileId: "r1", fileName: "x" }, { admin: true }).update);
    for (const o of [{ type: "__proto__" }, { type: "report", toType: "report" }, { type: "report", toType: "constructor" }, { type: "report", toType: null }]) assert.equal(planFileEdit(ev(), { fileId: "r1", ...o }).status, 400);
    assert.equal(planFileEdit(ev(), { type: "report", fileId: "zz", fileName: "x" }).status, 404);
  },
  "ทุกช่องที่แก้มีจริงในโมเดลงาน": () => {
    PATCH_FIELDS.forEach((f) => assert.ok(Events.schema.path(f), f));
  },
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  try { run(); console.log(`✅ ${name}`); }
  catch (err) { failed += 1; console.error(`❌ ${name}\n`, err.message); }
}
process.exit(failed ? 1 : 0);
