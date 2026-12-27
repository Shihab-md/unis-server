const same = (a,b)=>String(a?._id || a)===String(b?._id || b);
export function courseHistory(course, rows) {
  const ma=!!course.muallama?.destination;
  const fallback={yearsCount:ma?3:Number(course.years)>0?Number(course.years):3, credit:0};
  if (!ma && !course.muallamaSource) return fallback;
  const relevant=rows.filter(r=>same(r.courseId1,course)).sort((a,b)=>
    String(a.acYear?.acYear).localeCompare(String(b.acYear?.acYear)));
  const last=relevant.filter(r=>r.status1==="Completed").at(-1);
  if (!last) return {...fallback,unresolved:true};
  const exit=last.muallamaCompletion;
  const entry=relevant.find(r=>same(r.lateralEntry?.targetCourseId,course))?.lateralEntry;
  if (ma && !exit?.year && last.year1===3) return fallback;
  if (!ma && !entry) return fallback;
  if (ma ? (!exit || ![3,6,9].includes(last.year1) || exit.year!==last.year1 || exit.credit!==last.year1/3)
      : (last.year1!==3 || ![1,2].includes(entry.credit) || entry.fromYear!==entry.credit*3 ||
        entry.toYear!==entry.credit+1 || !same(entry.sourceCourseId,course.muallamaSource)))
    return {...fallback,unresolved:true};
  const first=ma?relevant[0]:relevant.find(r=>r.lateralEntry===entry);
  const startYear=first?.acYear?.acYear?.split("-")[0],endYear=last.acYear?.acYear?.split("-")[1];
  if (!/^\d{4}$/.test(startYear) || !/^\d{4}$/.test(endYear) || Number(endYear)<=Number(startYear))
    return {...fallback,unresolved:true};
  const title=ma ? (last.year1===9?"Muallama completion":"Muallama milestone")+
    " - Year "+last.year1+" | Equivalent to Muballiga Year "+exit.credit :
    "Muballiga completion | Lateral entry into Year "+entry.toYear+" from Muallama Year "+entry.fromYear;
  return {yearsCount:last.year1,credit:ma?0:entry.credit,grade:last.grade1,startYear,endYear,title};
}

// Use the same row heights as the PDF renderer. Keep an exam and its total together.
export function pageGroups(years, height) {
  const limit=Math.min(760,height-78)-184;
  let page=[],used=0;
  const pages=[];
  for (const {year,exams} of years) for (const exam of exams) {
    const cost=Math.max(1,exam.record?.papers?.length || 0)*8+(exam.record?9:0)+4;
    if (cost>limit) throw new Error("Exam exceeds the available template height.");
    if (used+cost>limit) { pages.push(page);page=[];used=0; }
    if (page.at(-1)?.year!==year) page.push({year,exams:[]});
    page.at(-1).exams.push(exam);
    used+=cost;
  }
  if (page.length) pages.push(page);
  return pages;
}

// Extend the page above the original artwork so no stamp or lettering is covered.
export async function labelCertificate(doc,page,title) {
  if (!title) return;
  const font=await doc.embedFont("Helvetica-Bold");
  const w=page.getWidth(),h=page.getHeight();
  const size=Math.min(12,(w-32)/font.widthOfTextAtSize(title,1));
  page.setSize(w,h+30);
  page.drawText(title,{font,size,x:(w-font.widthOfTextAtSize(title,size))/2,y:h+10});
}
