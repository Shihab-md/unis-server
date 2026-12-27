import mongoose from "mongoose";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { google } from "googleapis";
import PaymentBatch from "../models/PaymentBatch.js";
import { buildOAuthClient, ensureUNISPaymentProofsFolder } from "./googleDriveService.js";
import { getRequestPermissions } from "./permissionService.js";
import { PERMISSIONS as P } from "../config/permissionCatalog.js";

const MAX = 5 * 1024 * 1024;
const PART = 2621442;
const LIMIT = Math.ceil(PART / 3) * 4;
const types = ["image/jpeg","image/png","application/pdf"];
const validId = v => typeof v === "string" && /^[a-zA-Z0-9_-]{10,180}$/.test(v);
const oid = v => typeof v === "string" && /^[0-9a-f]{24}$/i.test(v);
const hash = data => createHash("sha256").update(data).digest("hex");
const error = (status,message) => Object.assign(new Error(message),{status,proofError:true});
const bad = () => error(400,"Choose a valid JPG, PNG or PDF up to 5 MB.");
const missing = () => error(404,"Payment proof is unavailable. Contact HQ.");
const stale = () => error(409,"Payment proof changed or expired. Select the file again.");
const receiptSchema = new mongoose.Schema({
  _id:String, owner:String, school:String, fileId:{type:String,index:true}, name:String,
  mime:String, digest:String, first:String, firstHash:String, lastHash:String, ready:Boolean, expires:{type:Date,expires:0},
  batchId:mongoose.Schema.Types.ObjectId, requestHash:String
},{versionKey:false});
const Receipt = mongoose.model("PaymentProofReceipt",receiptSchema);
let receiptIndexes;
async function ensureIndexes(){
  receiptIndexes ??= Receipt.createIndexes().catch(err=>{receiptIndexes=null;throw err});
  await receiptIndexes;
}
const expires = () => new Date(Date.now()+24*3600000);
const owner = req => String(req.user._id);

function identify(bytes) {
  if (!bytes.length || bytes.length>MAX) throw bad();
  if (bytes.length>8 && bytes.subarray(0,3).toString("hex")==="ffd8ff" &&
      bytes.lastIndexOf(Buffer.from([255,217]))>3) return types[0];
  if (bytes.length>=45 && bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a" &&
      bytes.subarray(12,16).toString()==="IHDR" && bytes.includes(Buffer.from("IEND"))) return types[1];
  if (bytes.subarray(0,5).toString()==="%PDF-" && bytes.subarray(-1024).includes("%%EOF")) return types[2];
  throw bad();
}
async function storage() {
  const {client}=await buildOAuthClient();
  return {files:google.drive({version:"v3",auth:client}).files,
    folder:await ensureUNISPaymentProofsFolder(client)};
}
const fields="id,name,mimeType,size,parents,trashed,sha256Checksum";
function verify(meta,folder,mime){
  if (meta.trashed || !meta.parents?.includes(folder) || !types.includes(meta.mimeType) ||
      !(Number(meta.size)>0 && Number(meta.size)<=MAX) || (mime && meta.mimeType!==mime)) throw missing();
}
async function verifyStored(files,meta,folder,mime,digest){
  verify(meta,folder,mime);
  if(meta.sha256Checksum){
    if(meta.sha256Checksum!==digest)throw missing();
  }else{
    const file=await files.get({fileId:meta.id,alt:"media"},{responseType:"arraybuffer"});
    if(hash(Buffer.from(file.data))!==digest)throw missing();
  }
}
const output = r => ({success:true,fileId:r.fileId,fileName:r.name,
  viewUrl:"https://drive.google.com/file/d/"+r.fileId+"/view",
  downloadUrl:"https://drive.google.com/uc?export=download&id="+r.fileId});

// Small files never stage bytes in MongoDB. Large files stage just the first half.
// One preallocated Drive ID survives retries, including a lost create response.
async function store(req,school,key,mime,name,part,count,data) {
  if(!types.includes(mime) || !validId(key) || ![1,2].includes(count) ||
      !Number.isInteger(part) || part<0 || part>=count || typeof data!=="string" ||
      !data.length || data.length>LIMIT || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw bad();
  const _id=hash(JSON.stringify([owner(req),school,key]));
  const filter={_id,owner:owner(req),school};
  const chunk=Buffer.from(data,"base64");
  if(chunk.toString("base64")!==data || chunk.length>PART) throw bad();
  await ensureIndexes();
  if(count===2 && part===0){
    if(chunk.length!==PART) throw bad();
    await Receipt.updateOne({...filter,firstHash:hash(chunk),mime},{$setOnInsert:{first:data,expires:expires()}},{upsert:true});
    return {success:true,partial:true};
  }
  let row=await Receipt.findOne(filter).lean();
  if(row && (row.expires<=new Date() || row.mime!==mime)) throw stale();
  if(count===2 && !row?.first && row?.ready){
    if(row.lastHash!==hash(chunk)) throw stale();
    return output(row);
  }
  if(count===1 && row?.firstHash)throw stale();
  if(count===2 && !row?.first) throw stale();
  const bytes=count===2?Buffer.concat([Buffer.from(row.first,"base64"),chunk]):chunk;
  if(identify(bytes)!==mime) throw bad();
  const digest=hash(bytes);
  if(row?.digest && row.digest!==digest) throw stale();
  if(row?.ready) return output(row);
  const {files,folder}=await storage();
  if(!row?.fileId){
    const fileId=(await files.generateIds({count:1,space:"drive"})).data.ids[0];
    const base=String(name||"proof").replace(/\.[^.]*$/,"").replace(/[^\p{L}\p{M}\p{N}_ -]/gu,"_").slice(0,90);
    const fileName=(base||"proof")+"_"+Date.now()+[".jpg",".png",".pdf"][types.indexOf(mime)];
    row=await Receipt.findOneAndUpdate({...filter,fileId:{$exists:false}},
      {$set:{fileId,digest,mime,lastHash:hash(chunk),name:fileName,expires:expires()}},{upsert:!row,new:true}).lean();
    if(!row) throw stale();
  }
  let meta;
  try {
    meta=(await files.create({requestBody:{id:row.fileId,name:row.name,parents:[folder]},
      media:{mimeType:mime,body:Readable.from([bytes])},fields})).data;
  } catch(e) {
    if(Number(e.response?.status || e.code)!==409) throw e;
    meta=(await files.get({fileId:row.fileId,fields})).data;
  }
  await verifyStored(files,meta,folder,mime,digest);
  if(meta.id!==row.fileId) throw stale();
  await Receipt.updateOne(filter,{$set:{ready:true},$unset:{first:1}});
  return output(row);
}

const handle = fn => async(req,res)=>{
  res.set("Cache-Control","private, no-store");
  try { return res.json(await fn(req)); }
  catch(e) {
    const status=e.proofError?e.status:e.code===11000?409:502;
    return res.status(status).json({success:false,error:e.proofError?e.message:
      "Cannot access payment proof right now. Please retry."});
  }
};
export const uploadPart=handle(async req=>{
  if(!oid(req.params.schoolId)) throw bad();
  let body;
  try { body=JSON.parse(req.body); }catch{throw bad();}
  if(!body || typeof body.name!=="string" || body.name.length>500) throw bad();
  return store(req,req.params.schoolId,body.key,body.mime,body.name,body.part,body.count,body.data);
});

// Already-installed clients send multipart files and submit the returned ID.
export const legacyUpload=handle(async req=>{
  const f=req.file;
  if(!f || identify(f.buffer)!==f.mimetype) throw bad();
  const school=req.accessContext.isHQ?"":req.accessContext.schoolIds[0];
  if(!school && !req.accessContext.isHQ) throw stale();
  const key=randomUUID(),count=f.size>PART?2:1;
  let out;
  for(let i=0;i<count;i++) out=await store(req,school,key,f.mimetype,f.originalname,i,count,
    f.buffer.subarray(i*PART,(i+1)*PART).toString("base64"));
  return out;
});

export async function checkProof(req) {
  const {proofDriveFileId:fileId,schoolId}=req.body;
  if(!validId(fileId) || !oid(schoolId)) throw error(400,"Attach payment proof before submitting.");
  const r=await Receipt.findOne({owner:owner(req),fileId,ready:true,
    expires:{$gt:new Date()},school:{$in:req.accessContext?.isHQ?[schoolId,""]:[schoolId]}}).lean();
  if(!r) throw stale();
  const {items,mode,referenceNo,paidDate,remarks,acYear}=req.body;
  const requestHash=hash(JSON.stringify([schoolId,items,mode,referenceNo,paidDate,remarks,acYear]));
  if(r.batchId){
    if(r.requestHash!==requestHash) throw stale();
    const batch=await PaymentBatch.findOne({_id:r.batchId,schoolId,proofDriveFileId:fileId,createdBy:req.user._id}).lean();
    if(!batch) throw stale();
    return {replay:batch};
  }
  try {
    const {files,folder}=await storage();
    await verifyStored(files,(await files.get({fileId,fields})).data,folder,r.mime,r.digest);
  } catch(e) {
    if(e.proofError) throw e;
    throw error(502,"Could not verify payment proof. Please retry.");
  }
  return {id:r._id,requestHash,digest:r.digest,proof:output(r)};
}
export async function bindProof(checked,batchId,session){
  const bound=await Receipt.updateOne({_id:checked.id,ready:true,batchId:{$exists:false},expires:{$gt:new Date()}},
    {$set:{batchId,requestHash:checked.requestHash}},{session});
  if(bound.matchedCount!==1)throw stale();
}

function driveId(row){
  if(validId(row.proofDriveFileId)) return row.proofDriveFileId;
  for(const url of [row.proofDriveViewUrl,row.proofUrl,row.proofDriveDownloadUrl]){
    if(!url)continue;
    try {
      const u=new URL(url);
      if(u.origin!=="https://drive.google.com") continue;
      const fileId=u.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1] || u.searchParams.get("id");
      if(validId(fileId))return fileId;
    }catch{ /* Never follow user-supplied URLs. */ }
  }
}

export const readProof=handle(async req=>{
  const {batchId,part}=req.params;
  if(!oid(batchId)||!["0","1"].includes(part)) throw missing();
  const rights=await getRequestPermissions(req);
  const access=req.accessContext;
  const hqReview=access.isHQ && rights.includes(P.ACCOUNTS_HQ_REVIEW_VIEW);
  const history=rights.includes(P.ACCOUNTS_BATCH_HISTORY_VIEW);
  if(!hqReview && !history)
    throw error(403,"You cannot view payment proofs.");
  const q={_id:batchId};
  // Review by itself grants access only while the batch is in the approval queue.
  if(!history)q.status="PENDING_APPROVAL";
  if(!access.isHQ)q.schoolId={$in:access.schoolIds};
  const batch=await PaymentBatch.findOne(q).lean();
  if(!batch) throw missing();
  let bytes,mime,digest;
  const fileId=driveId(batch);
  if(fileId){
    const {files,folder}=await storage();
    const meta=(await files.get({fileId,fields})).data;
    verify(meta,folder,null);
    const response=await files.get({fileId,alt:"media"},{responseType:"arraybuffer"});
    bytes=Buffer.from(response.data);
    digest=hash(bytes);
    if((batch.proofDigest && digest!==batch.proofDigest) || (meta.sha256Checksum && digest!==meta.sha256Checksum) || bytes.length!==Number(meta.size))throw missing();
    mime=meta.mimeType;
  }else if(/^\/uploads\/proofs\/proof_\d+_[a-f0-9]+\.(pdf|png|jpe?g)$/i.test(batch.proofUrl||"")){
    bytes=await readFile("."+batch.proofUrl);
    digest=hash(bytes);
  }else throw missing();
  const detected=identify(bytes);
  if((mime && mime!==detected) || Number(part)*PART>=bytes.length) throw missing();
  return {success:true,mime:detected,digest,count:Math.ceil(bytes.length/PART),
    data:bytes.subarray(Number(part)*PART,(Number(part)+1)*PART).toString("base64")};
});
