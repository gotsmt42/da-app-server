// routes/products.js
const express = require("express");
const router = express.Router();

const Customer = require("../models/Customer");
const CalendarEvent = require("../models/Events");
const User = require("../models/User");

const multer = require("multer");
const { UPLOAD_IMAGES_DIR } = require("../config/paths");

const { fileFilter, limits } = require("../config/upload");
const upload = multer({ dest: UPLOAD_IMAGES_DIR, fileFilter, limits });

const verifyToken = require("../middleware/auth");
const { can } = require("../config/roles");
const { resolveMapUrl } = require("../services/mapEmbed");
const checkFile = require("../middleware/checkFile");
const registry = require("../services/customerRegistry");
const { normName, normKey } = require("../utils/customerNames");

/** ทะเบียนลูกค้า (ตรวจข้อมูล/รวม/ผูกชื่อ) — เฉพาะผู้ดูแลข้อมูลหลัก */
const requireMaster = (req, res, next) => (can(req.user, "manageMasterData")
  ? next()
  : res.status(403).json({ message: "เฉพาะผู้ดูแลข้อมูลหลัก (แอดมิน/ผู้จัดการ) เท่านั้น" }));
const clean = (v) => String(v ?? "").trim();
const personName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
/** ช่องข้อมูลที่เติมจากแถวที่ถูกรวมเข้ามา (เฉพาะช่องที่แถวหลักยังว่าง) */
const FILL_FIELDS = ["cName", "tel", "cEmail", "address", "tax", "mapUrl"];

// Route to get all products
router.get("/", verifyToken, async (req, res) => {
  try {
    // ✅ ทุก role เห็นรายชื่อลูกค้า/โครงการทั้งหมดเหมือนกัน (ใช้เป็น master list ตอนเลือกชื่อโครงการ
    // ตอนเพิ่ม/แก้ไขแผนงาน) ไม่ใช่ข้อมูลส่วนตัวของใครคนใดคนหนึ่ง เดิมกรองเฉพาะของตัวเองสำหรับ non-admin
    // ทำให้ช่างเห็นโครงการที่คนอื่นเพิ่มไว้ไม่ครบ เวลาเพิ่มงานใหม่
    const userCustomers = await Customer.find({});

    // ดึง userId ทั้งหมดจาก userFiles
    // ⚠️ ต้องกรอง null/undefined ออกก่อนเสมอ — ลูกค้าที่ไม่มีเจ้าของเกิดได้ปกติ
    // (นำเข้าข้อมูล / สร้างอัตโนมัติตอนอนุมัติใบแจ้งงาน / เจ้าของถูกลบไปแล้ว)
    const userIds = userCustomers.map((customer) => customer.userId).filter(Boolean);

    // ค้นหาข้อมูลผู้ใช้จาก model User โดยใช้ userIds
    const users = await User.find({ _id: { $in: userIds } });

    // แปลงค่า userId ใน userFiles เป็น role จากข้อมูลใน users
    const updatedUserCustomers = userCustomers.map((customer) => {
      // 🐛 BUG ที่แก้ (ทั้ง GET /api/customer ตอบ 500 → ช่างเพิ่ม/แก้ไขแผนงานไม่ได้เลย):
      // เดิมเรียก customer.userId.toString() ตรงๆ — ลูกค้าแถวเดียวที่ไม่มี userId ทำให้
      // ทั้ง endpoint ล่ม และพังเป็นวงกว้างเพราะฟอร์มแผนงานเรียกเส้นทางนี้ตอนเปิดทุกครั้ง
      const user = customer.userId
        ? users.find((u) => u._id.toString() === customer.userId.toString())
        : null;
      if (user) {
        // คัดลอกค่าทั้งหมดของผู้ใช้ยกเว้น _id
        const { _id, ...userDataWithoutId } = user.toObject();
        return { ...customer._doc, user: userDataWithoutId }; // เพิ่ม property user ที่มีค่าข้อมูลผู้ใช้ยกเว้น _id
      } else {
        return customer;
      }
    });

    if (!userCustomers) {
      return res.status(404).json({ message: "Customers not found" });
    }

    res.json({ userCustomers: updatedUserCustomers });
  } catch (err) {
    console.error("Error fetching user products:", err);
    res.status(500).send(err.message);
  }
});

// Route to get one customer
/**
 * PATCH /api/customer/map — ตั้ง/แก้/ลบ "ลิงก์ตำแหน่งบน Google Maps" ของโครงการหนึ่ง
 *
 * ✅ ที่เพิ่ม (ผู้ใช้ขอ: "ทำแบบเดียวกันที่มีงานของทุกหน้า ให้ดู หรือแก้ไข google maps ได้"):
 * เดิมพิกัดมีเฉพาะในระบบใบแจ้งงาน — หน้าอื่นที่มีงาน (ปฏิทิน/การดำเนินงาน/ภาพรวมงาน) ไม่มีเลย
 *
 * ⚠️ เก็บที่ "ทะเบียนลูกค้า" ไม่ใช่ที่ตัวงานแต่ละใบ — โครงการเดิมอยู่ที่เดิมเสมอ ถ้าเก็บรายงาน
 * จะต้องมากรอกซ้ำทุกครั้งที่ลงงานใหม่ และงานเก่า/ใหม่ของที่เดียวกันจะมีพิกัดไม่ตรงกันได้
 * (เป็นเหตุผลเดียวกับที่ระบบใบแจ้งงานก็ sync ลงทะเบียนลูกค้าเช่นกัน)
 *
 * ⚠️ สิทธิ์ "แยกตามสิทธิเดิม" ตามที่ผู้ใช้ระบุ:
 *   • แอดมิน/ผู้จัดการ (manageMasterData) — เป็นเจ้าของทะเบียนลูกค้าอยู่แล้ว แก้ได้ทุกโครงการ
 *   • ช่างที่มีงานอยู่ที่โครงการนั้นจริง — คนที่ไปหน้างานเองคือคนที่รู้พิกัดที่ถูกต้องที่สุด
 *     (เช็คจากงานจริงในระบบ ไม่ใช่เชื่อค่าที่ส่งมา)
 *   • คนอื่น = อ่านอย่างเดียว (พิกัดถูกส่งไปกับ GET /api/customer อยู่แล้ว)
 */
router.patch("/map", verifyToken, async (req, res) => {
  try {
    const company = String(req.body.company || "").trim();
    const site = String(req.body.site || "").trim();
    if (!site) return res.status(400).json({ message: "ต้องระบุโครงการ" });

    // ลิงก์ต้องเป็น http(s) เท่านั้น — ค่านี้ถูกเอาไปใส่ href บนหน้าจอของทุกคนที่เห็นงานนี้
    // ถ้าปล่อย "javascript:..." ผ่านได้ จะกลายเป็นช่องทาง XSS ทันที
    const rawUrl = String(req.body.mapUrl || "").trim();
    let mapUrl = "";
    if (rawUrl) {
      try {
        const u = new URL(rawUrl);
        if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad protocol");
        mapUrl = rawUrl;
      } catch {
        return res.status(400).json({ message: "ลิงก์ไม่ถูกต้อง — ต้องขึ้นต้นด้วย http:// หรือ https://" });
      }
    }

    let allowed = can(req.user, "manageMasterData");
    if (!allowed) {
      // มีงานของตัวเองอยู่ที่โครงการนี้ไหม (ผู้รับผิดชอบ / ทีมเข้างาน / คนสร้างงาน)
      const uid = String(req.userId || "");
      const mine = await CalendarEvent.exists({
        site,
        ...(company ? { company } : {}),
        $or: [
          { responsiblePersonId: uid },
          { resPerson: uid },
          { userId: uid },
          // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ → ใช้รหัส (utils/personMatch.js)
          require("../utils/personMatch").nameClause("team", "resPerson", uid, req.user?.fname),
          { "teamMembers.userId": uid },
        ],
      });
      allowed = Boolean(mine);
    }
    if (!allowed) {
      return res.status(403).json({ message: "แก้พิกัดได้เฉพาะแอดมิน/ผู้จัดการ หรือช่างที่มีงานอยู่ที่โครงการนี้" });
    }

    // ⚠️ ทะเบียนลูกค้ามี unique index ที่ (cCompany, cSite) — ต้อง match ด้วยคู่นี้เท่านั้น
    // ⚠️ ต้องใส่ userId ให้แถวใหม่เสมอ (GET /api/customer อ่านฟิลด์นี้ — แถวไม่มีเจ้าของเคยทำให้ 500)
    // ✅ (10 ธ.ค. 2569 เฟส 2) ชื่อที่เป็นลูกค้าเดิมในทะเบียน (ชื่อเดิม/พิมพ์ต่างกัน) → แก้พิกัดที่แถวนั้น ไม่สร้างแถวซ้ำ
    const hit = await registry.resolve(company, site);
    if (hit) {
      await Customer.updateOne({ _id: hit.customer._id }, { $set: { mapUrl } });
    } else {
      await Customer.updateOne(
        { cCompany: company, cSite: site },
        { $set: { mapUrl }, $setOnInsert: { cCompany: company, cSite: site, userId: req.userId } },
        { upsert: true }
      );
      await registry.syncAllEventsSafe(); // แถวใหม่ในทะเบียน → ผูกงานที่ใช้ชื่อนี้ทันที
    }
    const customer = hit
      ? await Customer.findById(hit.customer._id).lean()
      : await Customer.findOne({ cCompany: company, cSite: site }).lean();
    registry.invalidate();
    res.json({ customer });
  } catch (err) {
    console.error("❌ แก้พิกัดโครงการไม่สำเร็จ:", err);
    res.status(500).json({ message: "แก้พิกัดโครงการไม่สำเร็จ" });
  }
});

/**
 * GET /api/customer/map/embed?url=<ลิงก์ Google Maps> — แปลงลิงก์ที่บันทึกไว้เป็นตำแหน่งสำหรับฝังแผนที่
 * ✅ ใช้กับแผนที่ด้านบนฟอร์มงาน (ผู้ใช้สั่ง 28 ก.ย. 2569) · คืน { lat, lng, q } หรือ { location: null }
 * ⚠️ ต้องอยู่ก่อน GET /:id เสมอ ไม่งั้น "map" ถูกตีความเป็น id
 */
router.get("/map/embed", verifyToken, async (req, res) => {
  try {
    const location = await resolveMapUrl(req.query.url);
    res.set("Cache-Control", "private, max-age=3600");
    res.json({ location });
  } catch (err) {
    console.error("⚠️ แปลงลิงก์แผนที่ไม่สำเร็จ:", err.message);
    res.json({ location: null });
  }
});

/**
 * ── ตรวจข้อมูลลูกค้า (10 ธ.ค. 2569 เฟส 2 "ข้อมูลลูกค้า/โครงการเป็นชุดเดียว") ─────────────────────
 * GET /api/customer/quality — สิ่งที่ทำให้ข้อมูลลูกค้าแตกเป็นหลายชุด:
 *   • unlinked   ชื่อบริษัท+โครงการที่ใช้ในงาน แต่ไม่อยู่ในทะเบียน (พร้อมลูกค้าที่น่าจะใช่)
 *   • duplicates ลูกค้าในทะเบียนที่น่าจะเป็นรายเดียวกัน (sure = ชื่อเทียบแล้วเท่ากัน · maybe = ชื่อโครงการเดียวกัน)
 *   • stats      ภาพรวม + ช่องที่ยังว่าง (พิกัด/ผู้ติดต่อ)
 */
router.get("/quality", verifyToken, requireMaster, async (req, res) => {
  try {
    registry.invalidate();
    const [customers, pairs] = await Promise.all([
      Customer.find({}).select("cCompany cSite cName tel cEmail address tax mapUrl aliases notSame createdAt").lean(),
      registry.eventPairs(),
    ]);
    const byId = new Map(customers.map((c) => [String(c._id), { ...c, jobs: 0, lastJob: null }]));
    const unlinked = [];
    let jobsLinked = 0;
    let jobsUnlinked = 0;
    for (const p of pairs) {
      const hit = await registry.resolve(p.company, p.site);
      const row = hit && byId.get(String(hit.customer._id));
      if (row) {
        row.jobs += p.count;
        if (p.last && (!row.lastJob || p.last > row.lastJob)) row.lastJob = p.last;
        jobsLinked += p.count;
      } else {
        jobsUnlinked += p.count;
        unlinked.push(p);
      }
    }
    // ลูกค้าที่น่าจะใช่ของชื่อที่ยังไม่อยู่ในทะเบียน — ชื่อโครงการตรงกัน/คล้ายกัน (+ บริษัทตรงกัน)
    const cand = [...byId.values()].map((c) => ({ c, site: normName(c.cSite), company: normName(c.cCompany) }));
    const suggest = (p) => {
      const site = normName(p.site);
      const company = normName(p.company);
      if (!site) return [];
      return cand.map(({ c, site: cs, company: cc }) => {
        let score = 0;
        let why = "";
        if (cs === site) { score = 0.85; why = "ชื่อโครงการตรงกัน"; }
        else if (cs.length >= 4 && site.length >= 4 && (cs.includes(site) || site.includes(cs))) { score = 0.6; why = "ชื่อโครงการคล้ายกัน"; }
        if (score && company && cc === company) { score += 0.1; why += " · บริษัทตรงกัน"; }
        return { _id: c._id, cCompany: c.cCompany || "", cSite: c.cSite, jobs: c.jobs, score, why };
      }).filter((x) => x.score >= 0.6).sort((a, b) => b.score - a.score || b.jobs - a.jobs).slice(0, 3);
    };
    const unlinkedOut = unlinked
      .sort((a, b) => b.count - a.count)
      .map((p) => ({ company: p.company, site: p.site, count: p.count, sales: p.sales, unscheduled: p.unscheduled, last: p.last, suggestions: suggest(p) }));

    // รายชื่อซ้ำในทะเบียน
    const groups = [];
    const inSure = new Set();
    const byNorm = new Map();
    byId.forEach((c) => {
      const k = normKey(c.cCompany, c.cSite);
      if (!byNorm.has(k)) byNorm.set(k, []);
      byNorm.get(k).push(c);
    });
    byNorm.forEach((list, key) => {
      if (list.length < 2) return;
      list.forEach((c) => inSure.add(String(c._id)));
      groups.push({ key: `n:${key}`, level: "sure", reason: "ชื่อเดียวกัน แต่พิมพ์ต่างกัน (วรรค/ตัวสะกด/คำว่าบริษัท-จำกัด)", list });
    });
    const bySite = new Map();
    byId.forEach((c) => {
      if (inSure.has(String(c._id))) return;
      const k = normName(c.cSite);
      if (!k) return;
      if (!bySite.has(k)) bySite.set(k, []);
      bySite.get(k).push(c);
    });
    bySite.forEach((list, key) => {
      if (list.length < 2) return;
      // ⚠️ คู่ที่แอดมินยืนยันแล้วว่า "คนละราย" ทุกคู่ = ไม่ต้องเตือนซ้ำ
      const ids = list.map((c) => String(c._id));
      const allDismissed = ids.every((a) => ids.every((b) => a === b || (byId.get(a).notSame || []).includes(b)));
      if (allDismissed) return;
      groups.push({ key: `s:${key}`, level: "maybe", reason: "ชื่อโครงการเดียวกัน แต่ชื่อบริษัทต่างกัน", list });
    });
    const shape = (c) => ({
      _id: c._id, cCompany: c.cCompany || "", cSite: c.cSite, cName: c.cName || "", tel: c.tel || "", mapUrl: c.mapUrl || "",
      address: c.address || "", jobs: c.jobs, lastJob: c.lastJob, aliases: c.aliases || [], createdAt: c.createdAt,
    });
    const duplicates = groups
      .map((g) => ({ ...g, list: g.list.map(shape).sort((a, b) => b.jobs - a.jobs) }))
      .sort((a, b) => (a.level === b.level ? 0 : a.level === "sure" ? -1 : 1) || b.list.length - a.list.length);

    const all = [...byId.values()];
    res.json({
      unlinked: unlinkedOut,
      duplicates,
      jobsByCustomer: Object.fromEntries([...byId].filter(([, c]) => c.jobs).map(([id, c]) => [id, c.jobs])),
      stats: {
        customers: all.length,
        pairs: pairs.length,
        jobsLinked,
        jobsUnlinked,
        unlinkedPairs: unlinkedOut.length,
        duplicateGroups: duplicates.length,
        noMap: all.filter((c) => !c.mapUrl).length,
        // ⚠️ นิยามเดียวกับแท็บทะเบียนลูกค้า (ไม่มีทั้งเบอร์และอีเมล)
        noContact: all.filter((c) => !c.tel && !c.cEmail).length,
        unused: all.filter((c) => !c.jobs).length,
      },
    });
  } catch (err) {
    console.error("❌ ตรวจข้อมูลลูกค้าไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจข้อมูลลูกค้าไม่สำเร็จ" });
  }
});

/**
 * POST /api/customer/merge { targetId, sourceIds[] } — รวมรายชื่อซ้ำเข้าแถวหลัก
 *   ชื่อของแถวที่ถูกรวม (และชื่อเดิมของมัน) → เปลี่ยนเป็นชื่อหลักในงาน/ใบแจ้งงาน/ใบเบิก/ใบขอซื้อ ทั้งหมด
 *   เก็บเป็นชื่อเดิม (aliases) ของแถวหลัก — พิมพ์ชื่อแบบเดิมมาอีกก็เข้าแถวหลักเอง · ช่องที่แถวหลักยังว่างเติมจากแถวที่รวม
 */
router.post("/merge", verifyToken, requireMaster, async (req, res) => {
  try {
    const targetId = clean(req.body.targetId);
    const sourceIds = [...new Set((req.body.sourceIds || []).map(clean))].filter((id) => id && id !== targetId);
    if (!targetId || !sourceIds.length) return res.status(400).json({ message: "เลือกรายชื่อหลัก และรายชื่อที่จะรวมเข้าไปอย่างน้อย 1 รายการ" });
    const target = await Customer.findById(targetId);
    if (!target) return res.status(404).json({ message: "ไม่พบรายชื่อหลัก" });
    const sources = await Customer.find({ _id: { $in: sourceIds } });
    if (!sources.length) return res.status(404).json({ message: "ไม่พบรายชื่อที่จะรวม" });
    const company = clean(req.body.company);
    if (await companyTaken(company, target, sourceIds)) return res.status(409).json({ message: COMPANY_TAKEN });
    const to = { company: target.cCompany || "", site: target.cSite };
    const total = registry.movedTotal();
    for (const src of sources) {
      const names = [{ company: src.cCompany || "", site: src.cSite }, ...(src.aliases || []).map((a) => ({ company: a.company || "", site: a.site }))];
      const moved = registry.movedTotal();
      for (const n of names) {
        const r = await registry.renameEverywhere(n, to, target._id, src._id);
        total.add(r);
        moved.add(r);
        registry.addAlias(target, n.company, n.site);
      }
      FILL_FIELDS.forEach((f) => { if (!clean(target[f]) && clean(src[f])) target[f] = src[f]; });
      target.mergeLog.push({ company: src.cCompany || "", site: src.cSite, byUserId: String(req.userId || ""), byName: personName(req.user), jobs: moved.result().events });
      // "คนละราย" ที่เคยยืนยันไว้กับแถวที่ถูกรวม → ตามมาอยู่กับแถวหลัก (ไม่ถามซ้ำ)
      const notSame = (src.notSame || []).filter((id) => id !== String(target._id));
      target.notSame = [...new Set([...(target.notSame || []), ...notSame])].filter((id) => !sourceIds.includes(id));
      await Customer.updateMany({ notSame: String(src._id), _id: { $ne: target._id } }, { $addToSet: { notSame: String(target._id) } });
      await registry.moveReferences(src._id, target._id);
      await target.save(); // ⚠️ บันทึกแถวหลัก (ชื่อเดิม/ประวัติการรวม) ให้สำเร็จก่อน แล้วค่อยลบแถวที่ถูกรวม
      await Customer.deleteOne({ _id: src._id });
    }
    await adoptCompany(target, company, total);
    await registry.syncAllEvents(); // ชื่อที่พิมพ์ต่างกันของรายเดียวกัน → ผูกให้ครบทันที ไม่ต้องรอรอบกลางคืน
    res.json({ customer: target, moved: total.result(), merged: sources.length });
  } catch (err) {
    console.error("❌ รวมรายชื่อลูกค้าไม่สำเร็จ:", err);
    res.status(500).json({ message: "รวมรายชื่อลูกค้าไม่สำเร็จ" });
  }
});

/** งานที่ยังผูก id ของแถวที่ถูกลบ → ปลด */
async function unlinkCustomerJobs(fromId) {
  await CalendarEvent.updateMany({ customerId: fromId }, { $set: { customerId: null } }, { skipCustomerResolve: true });
}

/**
 * ชื่อหลักยังไม่มีบริษัท แต่รายชื่อที่รวม/ผูกเข้ามามี → เติมบริษัทให้ชื่อหลัก (ผู้ใช้เลือกในกล่องยืนยัน)
 * ไม่ทำแบบนี้ ชื่อบริษัทในงานเดิมจะหายไปตอนเปลี่ยนเป็นชื่อหลักที่ไม่มีบริษัท
 */
async function companyTaken(company, target, exceptIds = []) {
  if (!company || clean(target.cCompany)) return false;
  const hit = await registry.resolve(company, target.cSite);
  return Boolean(hit) && ![String(target._id), ...exceptIds.map(String)].includes(String(hit.customer._id));
}
async function adoptCompany(target, company, total) {
  if (!company || clean(target.cCompany)) return;
  const old = { company: "", site: target.cSite };
  target.cCompany = company;
  registry.addAlias(target, old.company, old.site);
  registry.dropSelfAlias(target);
  await target.save();
  total.add(await registry.renameEverywhere(old, { company, site: target.cSite }, target._id));
}
const COMPANY_TAKEN = "มีลูกค้าชื่อบริษัทและโครงการนี้อยู่ในทะเบียนแล้ว เลือกรายการนั้นเป็นชื่อหลักแทน";

/**
 * POST /api/customer/link { customerId, pairs:[{company, site}] } — ชื่อที่พิมพ์ในงาน (ไม่อยู่ในทะเบียน) คือลูกค้ารายนี้
 *   งานที่ใช้ชื่อนั้นเปลี่ยนเป็นชื่อหลัก + จำชื่อนั้นไว้เป็นชื่อเดิมของลูกค้า
 */
router.post("/link", verifyToken, requireMaster, async (req, res) => {
  try {
    const target = await Customer.findById(clean(req.body.customerId));
    if (!target) return res.status(404).json({ message: "ไม่พบลูกค้าในทะเบียน" });
    const pairs = (Array.isArray(req.body.pairs) ? req.body.pairs : [req.body]).map((p) => ({ company: clean(p.company), site: clean(p.site) })).filter((p) => p.site);
    if (!pairs.length) return res.status(400).json({ message: "ต้องระบุชื่อโครงการ" });
    const company = clean(req.body.company);
    if (await companyTaken(company, target)) return res.status(409).json({ message: COMPANY_TAKEN });
    const to = { company: target.cCompany || "", site: target.cSite };
    const total = registry.movedTotal();
    for (const p of pairs) {
      total.add(await registry.renameEverywhere(p, to, target._id));
      registry.addAlias(target, p.company, p.site);
    }
    await target.save();
    await adoptCompany(target, company, total);
    await registry.syncAllEvents();
    res.json({ customer: target, moved: total.result() });
  } catch (err) {
    console.error("❌ ผูกชื่อกับลูกค้าไม่สำเร็จ:", err);
    res.status(500).json({ message: "ผูกชื่อกับลูกค้าไม่สำเร็จ" });
  }
});

/** POST /api/customer/adopt { pairs:[{company, site}] } — เพิ่มชื่อที่ใช้ในงานเข้าทะเบียนเป็นลูกค้าใหม่ (ตามที่พิมพ์) */
router.post("/adopt", verifyToken, requireMaster, async (req, res) => {
  try {
    const pairs = (Array.isArray(req.body.pairs) ? req.body.pairs : [req.body]).map((p) => ({ company: clean(p.company), site: clean(p.site) })).filter((p) => p.site && p.site !== "-");
    if (!pairs.length) return res.status(400).json({ message: "ต้องระบุชื่อโครงการ" });
    const created = [];
    let joined = 0;
    for (const p of pairs) {
      // 🐛 (20 ธ.ค. 2569) เลือกหลายชื่อที่เป็นรายเดียวกัน (พิมพ์ต่างกัน) → เข้าแถวเดียว ไม่สร้างรายชื่อซ้ำขึ้นมาใหม่
      registry.invalidate();
      const hit = await registry.resolve(p.company, p.site);
      if (hit) {
        const doc = await Customer.findById(hit.customer._id);
        registry.addAlias(doc, p.company, p.site);
        await doc.save();
        joined += 1;
        continue; // งานของชื่อนี้ถูกผูก/ปรับชื่อในรอบซิงก์ด้านล่าง
      }
      await Customer.updateOne(
        { cCompany: p.company, cSite: p.site },
        { $setOnInsert: { cCompany: p.company, cSite: p.site, userId: req.userId } },
        { upsert: true },
      );
      const doc = await Customer.findOne({ cCompany: p.company, cSite: p.site }).lean();
      created.push(doc);
    }
    await registry.syncAllEvents();
    res.json({ customers: created, joined });
  } catch (err) {
    console.error("❌ เพิ่มลูกค้าเข้าทะเบียนไม่สำเร็จ:", err);
    res.status(500).json({ message: "เพิ่มลูกค้าเข้าทะเบียนไม่สำเร็จ" });
  }
});

/** POST /api/customer/not-duplicate { ids[] } — ยืนยันว่ารายชื่อเหล่านี้ "คนละราย" (ไม่ต้องเตือนว่าอาจซ้ำอีก) */
router.post("/not-duplicate", verifyToken, requireMaster, async (req, res) => {
  try {
    const ids = [...new Set((req.body.ids || []).map(clean))].filter(Boolean);
    if (ids.length < 2) return res.status(400).json({ message: "ต้องเลือกอย่างน้อย 2 รายการ" });
    await Promise.all(ids.map((id) => Customer.updateOne({ _id: id }, { $addToSet: { notSame: { $each: ids.filter((x) => x !== id) } } })));
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ บันทึก 'คนละราย' ไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

/** POST /api/customer/sync — ผูกงานทั้งหมดกับทะเบียนเดี๋ยวนี้ (ปกติรันเองตอนบูตและทุกคืน) */
router.post("/sync", verifyToken, requireMaster, async (req, res) => {
  try {
    res.json({ result: await registry.syncAllEvents() });
  } catch (err) {
    console.error("❌ ซิงก์ทะเบียนลูกค้าไม่สำเร็จ:", err);
    res.status(500).json({ message: "ซิงก์ทะเบียนลูกค้าไม่สำเร็จ" });
  }
});

router.get("/:id", verifyToken, async (req, res) => {
  const id = req.params.id;
  try {
    const customer = await Customer.findOne({ _id: id }).exec();
    res.json({ customer });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// Route to create a new product
router.post(
  "/",
  verifyToken,
  upload.single("image"),
  checkFile,

  async (req, res) => {
    try {
      const userId = req.userId;

      const { cEmail, cName, address, tel, tax } = req.body;
      const cCompany = clean(req.body.cCompany);
      const cSite = clean(req.body.cSite);

      // ✅ (10 ธ.ค. 2569 เฟส 2) กันรายชื่อซ้ำที่พิมพ์ต่างกัน — ชื่อที่เทียบแล้วตรงกับลูกค้าเดิม (หรือชื่อเดิมที่เคยรวมไว้) ไม่สร้างแถวใหม่
      const dup = await registry.resolve(cCompany, cSite);
      if (dup) {
        const name = [dup.customer.cCompany, dup.customer.cSite].filter(Boolean).join(" · ");
        return res.status(409).json({ message: `มีลูกค้ารายนี้อยู่แล้ว: ${name}`, customer: dup.customer, how: dup.how });
      }

      const imageUrl = req.imageUrl;

      const customer = new Customer({
        cCompany,
        cSite,
        cEmail,
        cName,
        address,
        tel,
        tax,
        imageUrl,
        userId,
      });
      const newCustomer = await customer.save({});
      // งานที่พิมพ์ชื่อนี้ไว้ก่อนแล้ว → ผูกกับแถวใหม่ก่อนตอบกลับ (หน้าจอดึงใหม่แล้วจำนวนงานตรงทันที)
      await registry.syncAllEventsSafe();

      res
        .status(201)
        .json({ message: "Customer created successfully", data: newCustomer });

      // console.log(product);
    } catch (err) {
      // ✅ ชนกับ unique index (cCompany+cSite) — โครงการนี้มีอยู่แล้วจริงๆ ไม่ใช่ error ร้ายแรง
      if (err.code === 11000) {
        return res.status(409).send("มีโครงการนี้อยู่แล้ว");
      }
      res.status(500).send(err.message);
    }
  }
);

// Route to update a product
router.put(
  "/:id",
  verifyToken,
  upload.single("image"),
  checkFile,
  async (req, res) => {
    const id = req.params.id;

    try {
      const existingCustomer = await Customer.findById(id);
      if (!existingCustomer) {
        return res.status(404).send("Product not found.");
      }

      // ✅ ตอนนี้ทุก role เห็นลูกค้า/โครงการของทุกคนแล้ว (จาก GET /) จึงต้องเช็คสิทธิ์แก้ไขตรงนี้เพิ่ม
      // ไม่งั้นใครก็แก้ไขข้อมูลของคนอื่นได้หมดแค่รู้ id (เดิมไม่มีการเช็คเลย)
      // 🐛 เดิมเทียบ ObjectId กับ string ตรงๆ (!==) ซึ่งไม่เท่ากันเสมอ — เจ้าของแถวเองก็แก้ไม่ได้
      // ✅ ผู้ดูแลข้อมูลหลัก (manageMasterData) แก้ได้ทุกแถว — ตรงกับสิทธิ์ของหน้าทะเบียนลูกค้า
      if (String(existingCustomer.userId || "") !== String(req.userId || "") && !can(req.user, "manageAll") && !can(req.user, "manageMasterData")) {
        return res.status(403).send("Unauthorized to edit this customer.");
      }
      const oldName = { company: existingCustomer.cCompany || "", site: existingCustomer.cSite };

      const { cEmail, cName,  address, tel, tax} = req.body;
      const cCompany = req.body.cCompany === undefined ? undefined : clean(req.body.cCompany);
      const cSite = req.body.cSite === undefined ? undefined : clean(req.body.cSite);
      // เปลี่ยนชื่อไปตรงกับลูกค้าอีกราย (รวมชื่อที่พิมพ์ต่างกัน) → ไม่ให้เกิดรายชื่อซ้ำ ให้ไปรวมรายชื่อแทน
      const nextName = { company: cCompany ?? oldName.company, site: cSite ?? oldName.site };
      const renamed = clean(nextName.company) !== clean(oldName.company) || clean(nextName.site) !== clean(oldName.site);
      registry.invalidate();
      const other = renamed ? await registry.resolve(nextName.company, nextName.site) : null;
      if (other && String(other.customer._id) !== id) {
        const name = [other.customer.cCompany, other.customer.cSite].filter(Boolean).join(" · ");
        return res.status(409).json({ message: `มีลูกค้ารายนี้อยู่แล้ว: ${name} · ถ้าเป็นรายเดียวกันให้รวมที่แท็บ "ตรวจข้อมูลซ้ำ"` });
      }

      const imageUrl = req.imageUrl;

      const newCustomer = {
        cCompany,
        cSite,
        cEmail,
        cName,

        address,
        tel,
        tax,
        imageUrl,
      };

      const saved = await Customer.findOneAndUpdate({ _id: id }, newCustomer, {
        new: true,
      }).exec();

      // ✅ (10 ธ.ค. 2569 เฟส 2) เปลี่ยนชื่อในทะเบียน → ทุกงาน/ใบแจ้งงาน/ใบเบิก/ใบขอซื้อที่ใช้ชื่อเดิมเปลี่ยนตาม
      //    เดิมแก้ชื่อในทะเบียนแล้วงานเก่ายังเป็นชื่อเดิม = หลุดจากลูกค้ารายนี้ทันที (ภาพรวมลูกค้า/พิกัด/ผู้ติดต่อไม่ขึ้น)
      let moved = null;
      if (saved && (clean(saved.cCompany) !== clean(oldName.company) || clean(saved.cSite) !== clean(oldName.site))) {
        const total = registry.movedTotal();
        total.add(await registry.renameEverywhere(oldName, { company: saved.cCompany || "", site: saved.cSite }, saved._id, saved._id));
        moved = total.result();
        registry.addAlias(saved, oldName.company, oldName.site);
        registry.dropSelfAlias(saved);
        await saved.save();
        await registry.syncAllEventsSafe();
      }
      registry.invalidate();

      res.status(200).json({ message: "Product updated successfully", moved });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).send("มีโครงการนี้อยู่แล้ว");
      }
      res.status(500).send(err.message);
    }
  }
);

// Route to delete a product
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    const id = req.params.id;

    const customerToDelete = await Customer.findById(id);
    if (!customerToDelete) {
      return res.status(404).send("Product not found.");
    }

    // Check if the authenticated user is the owner of the file or an admin
    if (String(customerToDelete.userId || "") !== String(req.userId || "") && !can(req.user, "manageAll") && !can(req.user, "manageMasterData")) {
      return res.status(403).send("Unauthorized to delete this file.");
    }

    // Delete file from disk
    // fs.unlinkSync(productToDelete.imageUrl);

    // Delete file from database
    await Customer.findByIdAndDelete(id);
    await unlinkCustomerJobs(id);
    await registry.syncAllEventsSafe();

    res.status(200).send("Product deleted successfully");
  } catch (err) {
    console.error("Error deleting Product:", err);
    res.status(500).send(err.message);
  }
});

module.exports = router;
