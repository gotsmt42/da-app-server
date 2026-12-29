/**
 * fileNames — ชื่อผู้แนบของไฟล์เก่า (29 ธ.ค. 2569 ผู้ใช้: "ทำไมไม่มีชื่อผู้แนบ ทั้งที่ต้องมี")
 *
 *   ไฟล์เก็บชื่อผู้แนบในตัวตั้งแต่ 27 ธ.ค. 2569 — ก่อนหน้านั้นชื่ออยู่ในประวัติงาน (activityLog: file_uploaded) เท่านั้น
 *   → เติมให้ตอนอ่าน เฉพาะไฟล์ที่ชื่อไฟล์และเวลาตรงกับประวัติ · ไม่ตรง = ปล่อยว่าง ไม่เดา · ไม่แก้ฐานข้อมูล
 */
const BEFORE = 5 * 60e3;  // นาฬิกาเครื่องผู้ใช้ช้ากว่าเซิร์ฟเวอร์ได้เล็กน้อย
const AFTER = 20 * 60e3;  // แนบหลายไฟล์ ประวัติลงครั้งเดียวหลังไฟล์สุดท้าย
const NOBODY = new Set(["", "ผู้ใช้งาน", "ผู้ใช้"]);

/** ชื่อไฟล์ในประวัติ: "Service Report: a.pdf" · "Service Report: 2 ไฟล์ (a.jpg, b.pdf)" — รูปถูกแปลงนามสกุลตอนอัป จึงเทียบเฉพาะชื่อ */
function mentions(detail, fileName) {
  const base = String(fileName || "").replace(/\.[^.]+$/, "");
  if (!base) return false;
  const text = String(detail || "").replace(/^[^:]*: /, "").replace(/^\d+ ไฟล์ \((.*)\)$/s, "$1");
  return `, ${text}, `.includes(`, ${base}.`) || `, ${text}, `.includes(`, ${base}, `);
}

function uploaderOf(file, logs) {
  const at = new Date(file.uploadedAt || NaN).getTime();
  if (Number.isNaN(at)) return null;
  let best = null;
  logs.forEach((l) => {
    const late = new Date(l.timestamp || NaN).getTime() - at;
    if (!(late >= -BEFORE && late <= AFTER) || !mentions(l.detail, file.fileName)) return;
    if (!best || Math.abs(late) < best.gap) best = { gap: Math.abs(late), log: l };
  });
  return best && best.log;
}

/** เติมชื่อผู้แนบให้ไฟล์ของงาน (lean) — คืนงานก้อนเดิมถ้าไม่มีอะไรต้องเติม */
function withUploaders(event) {
  const logs = (event?.activityLog || []).filter((l) => l?.action === "file_uploaded" && !NOBODY.has(String(l.userName || "").trim()));
  if (!logs.length) return event;
  let out = event;
  Object.entries(event).forEach(([key, list]) => {
    if (!/Files$/.test(key) || !Array.isArray(list) || !list.some((f) => f && !f.uploadedBy)) return;
    let hit = false;
    const next = list.map((f) => {
      const l = f && !f.uploadedBy && uploaderOf(f, logs);
      if (!l) return f;
      hit = true;
      return { ...f, uploadedBy: l.userName, ...(l.userId ? { uploadedById: String(l.userId) } : {}) };
    });
    if (hit) out = { ...out, [key]: next };
  });
  return out;
}

module.exports = { withUploaders };
