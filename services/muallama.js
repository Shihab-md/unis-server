import mongoose from "mongoose";
import Course from "../models/Course.js";
import Academic from "../models/Academic.js";
import AcademicYear from "../models/AcademicYear.js";
import Student from "../models/Student.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { academicYearStart } from "../utils/academicYearSelection.js";
import { invalidateStrength, optionalRedis } from "./activeEnrollment.js";
import { getRequestPermissions } from "./permissionService.js";
import { adjustInvoiceAccount } from "./invoiceAccountService.js";
import { getNextNumber } from "../controllers/commonController.js";
import { coursePaise } from "../utils/studentCoursePolicy.js";

const reject = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const id = v => String(v?._id || v || "");
const slots = [1,2,3,4,5];
const chosen = (a,c) => slots.filter(i => id(a["courseId"+i]) === id(c));
const valid = (v,max) => Number.isInteger(v) && v >= 1 && v <= max;
export const isMA = c => !!c?.muallama?.destination;
export const governed = c => isMA(c) || !!c?.muallamaSource;
export async function promotionYears(target, session = null) {
  const rows = await AcademicYear.find().select("acYear active").session(session).lean();
  const one = status => {
    const list = rows.filter(y => y.active === status);
    if (list.length !== 1 || !academicYearStart(list[0].acYear) ||
        rows.filter(y => y.acYear === list[0].acYear).length !== 1)
      reject("Configure a unique " + status + " academic year.");
    return list[0];
  };
  const active = one("Active"), next = one("Next");
  if (id(next) !== id(target) || academicYearStart(next.acYear) !== academicYearStart(active.acYear)+1)
    reject("The target must be the consecutive Next academic year. Reload promotion.");
  return active;
}

// Activation is explicit, once only. No student, prior certificate or invoice is rewritten.
export async function configureMuallama(req,res) {
  try {
    if (req.user?.role !== "superadmin") reject("SuperAdmin only.",403);
    const { destination, effectiveYear, confirm } = req.body || {};
    if (![req.params.id,destination,effectiveYear].every(x => typeof x === "string" && /^[a-f0-9]{24}$/i.test(x)) ||
        confirm !== "MUALLAMA-9") reject("Confirm the course pair and active year.",400);
    await mongoose.connection.transaction(async session => {
      await invalidateStrength(session);
      const active = await AcademicYear.find({active:"Active"}).session(session).lean();
      if (active.length !== 1 || id(active[0]) !== effectiveYear || !academicYearStart(active[0].acYear))
        reject("Active year changed. Reload course settings.");
      const ma = await Course.findById(req.params.id).session(session);
      const mb = await Course.findById(destination).session(session);
      for (const [c,name] of [[ma,"muallama"],[mb,"muballiga"]]) {
        if (c?.name?.trim().toLowerCase() !== name || c.type !== "Deeniyath Education" || c.years !== 3 || governed(c))
          reject("Select the existing three-year Muallama and Muballiga courses.");
      }
      if (await Course.exists({"muallama.destination":{$exists:true}}).session(session))
        reject("A pathway already exists.");
      ma.muallama = { destination: mb._id, effectiveYear, effectiveStart: academicYearStart(active[0].acYear),
        activatedBy:req.user._id, activatedAt:new Date() };
      ma.years=9;
      mb.muallamaSource=ma._id;
      await ma.save({session});
      await mb.save({session});
    });
    await optionalRedis(redis=>redis.del("courses"));
    return res.status(200).json({success:true,resourceId:req.params.id});
  } catch(e) {
    return res.status(e.status || 500).json({success:false,error:e.status?e.message:"Unable to enable the pathway."});
  }
}
export async function canEnter(req) {
  return ["superadmin","hqadmin"].includes(req.user?.role) &&
    (await getRequestPermissions(req)).includes("student.lateralEntry");
}
export function entryOption(ma, mb, year) {
  if (!isMA(ma) || ma.years !== 9 || ![3,6].includes(year) || !mb ||
      id(mb) !== id(ma.muallama.destination) || id(mb.muallamaSource)!==id(ma) ||
      mb.years !== 3 || !Number.isFinite(mb.fees) || mb.fees < 0) return null;
  return {courseId:id(mb), name:mb.name, fromYear:year, year:year/3+1, credit:year/3, fee:mb.fees};
}
export async function validateEntryYear(courseId, year, session=null) {
  const course = await Course.findById(courseId).select("years muallama muallamaSource").session(session).lean();
  if (!governed(course)) return;
  if (!valid(Number(year), course.years)) reject("Study year is outside the configured course duration.",400);
  if (course.muallamaSource && Number(year) > 1) reject("Use Lateral Entry for advanced Muballiga placement.",400);
}

// One selection, one destination, one transaction. Retry after a successful
// commit cannot generate another charge because both links are persisted.
export async function lateralBatch(req, ids) {
  if (!await canEnter(req)) reject("Lateral entry permission required.",403);
  const {schoolId,courseId,targetAcYear,gradesByStudentId,entry} = req.body;
  if (!ids.length || ids.length > 50 || ids.length !== req.body.studentIds.length ||
      !entry || ![3,6].includes(entry.fromYear)) reject("Select 1 to 50 students at one milestone.",400);
  return mongoose.connection.transaction(async session => {
    await invalidateStrength(session);
    const active = await promotionYears(targetAcYear,session);
    const ma = await Course.findById(courseId).session(session).lean();
    if (!isMA(ma) || academicYearStart(active.acYear)<ma.muallama.effectiveStart) reject("Pathway not enabled.");
    const mb = await Course.findById(ma.muallama.destination).session(session).lean();
    const plan = entryOption(ma,mb,entry.fromYear);
    if (!plan || entry.courseId !== plan.courseId || entry.year !== plan.year ||
        entry.fee !== plan.fee || entry.sourceYearId !== id(active)) reject("Course, fee or academic year changed. Reload.");
    const paise = coursePaise(plan.fee);
    if (await FeeInvoice.exists({studentId:{$in:ids},status:{$in:["ISSUED","PARTIAL"]}}).session(session))
      reject("Pending fee invoice exists.");
    for (const sid of ids) {
      const student = await Student.findOne({_id:sid,schoolId,active:"Active",feesPaid:1}).session(session);
      if (!student) reject("Check student status, fees and Niswan.");
      const grade = gradesByStudentId?.[sid];
      if (!["A+","A","B+","B","C"].includes(grade)) reject("Select a passing grade for each student.",400);
      const docs = await Academic.find({studentId:sid,acYear:{$in:[active._id,targetAcYear]}}).session(session);
      const sources = docs.filter(a=>id(a.acYear)===id(active));
      const targets = docs.filter(a=>id(a.acYear)===targetAcYear);
      const source = sources[0];
      if (sources.length!==1 || targets.length>1 || chosen(source,ma).length!==1 ||
          id(source.courseId1)!==id(ma) || source.year1!==plan.fromYear || !source.instituteId1 ||
          !["Admission","Promoted","Not Promoted","Not-Promoted"].includes(source.status1) ||
          source.progressionExit || chosen(source,mb).length) reject("Invalid or already processed source. Reload.");
      const target = targets[0] || new Academic({studentId:sid,acYear:targetAcYear});
      if (target.courseId1 || target.lateralEntry || chosen(target,ma).length || chosen(target,mb).length ||
          await FeeInvoice.exists({studentId:sid,acYear:targetAcYear,courseId:{$in:[ma._id,mb._id]}}).session(session))
        reject("Conflicting target course or invoice. Review this student.");
      const event = {sourceAcademicId:source._id,sourceAcYear:active._id,sourceCourseId:ma._id,
        targetAcademicId:target._id,targetAcYear,targetCourseId:mb._id,fromYear:plan.fromYear,
        toYear:plan.year,credit:plan.credit,grade,fee:plan.fee,by:req.user._id,at:new Date()};
      target.set({courseId1:mb._id,year1:plan.year,instituteId1:source.instituteId1,refNumber1:"",
        status1:"Lateral Entry",fees1:plan.fee,discount1:0,finalFees1:plan.fee,grade1:grade,
        lateralEntry:event,updatedAt:new Date()});
      source.progressionExit=event;
      await source.save({session});
      await target.save({session});
      await Student.updateOne({_id:sid},{$addToSet:{courses:{$each:[ma._id,mb._id]}}},{session});
      if (paise>0) {
        const invoiceNo = await getNextNumber({name:"Invoice",prefix:"INV",pad:7,session});
        const [invoice] = await FeeInvoice.create([{invoiceNo,schoolId,studentId:sid,userId:student.userId,
          academicId:target._id,acYear:targetAcYear,courseId:mb._id,courseNamesText:mb.name,source:"PROMOTE",
          items:[{headCode:"PROMOTE",headName:"Lateral Entry",amount:plan.fee,netAmount:plan.fee}],
          total:plan.fee,paidTotal:0,balance:plan.fee,status:"ISSUED",createdBy:req.user._id}],{session});
        await adjustInvoiceAccount({invoice,feesDelta:paise,session});
      }
    }
    return {name:mb.name,count:ids.length};
  });
}

// Preserve an existing discount for ordinary promotion or repeat only.
// If a structure is already net, leave it alone. Never guess how a discount
// should be split across multiple chargeable heads.
export async function postContinuationFee(invoice, gross, discount, net, session) {
  const due = coursePaise(net);
  const invalid = () => reject("Invoice mismatch. Review fee settings.");
  if (!invoice || coursePaise(gross) - coursePaise(discount) !== due) invalid();
  if (coursePaise(invoice.total) !== due) {
    const chargeable = invoice.items.filter(item => item.amount > 0);
    if (chargeable.length !== 1 || !(discount > 0) ||
        coursePaise(invoice.total) !== coursePaise(gross)) invalid();
    const item = chargeable[0];
    if (item.discount || item.fine || item.paidAmount ||
        coursePaise(item.amount) !== coursePaise(gross)) invalid();
    item.discount = discount;
    item.netAmount = net;
    invoice.total = net;
    invoice.balance = net;
    await invoice.save({session});
  }
  if (invoice.items.reduce((sum,item)=>sum+coursePaise(item.netAmount),0) !== due ||
      coursePaise(invoice.balance) !== due || invoice.paidTotal) invalid();
  await adjustInvoiceAccount({invoice, feesDelta:due, session});
}
