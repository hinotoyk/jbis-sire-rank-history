// 对 42 匹「belong=1 对不上」的种马，改用 belong=0（全部所属）重算，看能否对上官方榜单。
import fs from "node:fs";
const UA="Mozilla/5.0 (compatible; JBIS-Sire-Rank-History/1.2; research use; belong0)";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const RE=fs.readFileSync("probe/report-2yo.json","utf8");
const rep=JSON.parse(RE);
const mm=rep.sires.filter(s=>!s.match.prizeExact);

function parseProgeny(html){
  const A=[...html.matchAll(/<a href="\/horse\/(\d{10})\/" class="txt-link"[^>]*>\s*<b\s*>([^<]+)<\/b>/g)];
  const rows=[];
  for(let k=0;k<A.length;k++){
    const s=A[k].index,e=(A[k+1]?A[k+1].index:html.length);
    const blk=html.slice(s,e);
    const p=blk.match(/<div class="jc-right">([\d,]+\.?\d*)万円<\/div>/);
    rows.push({name:A[k][2].trim(),prize:p?parseFloat(p[1].replace(/,/g,"")):0});
  }
  return rows;
}
function pagesOf(h){const p=[...h.matchAll(/page=(\d+)/g)].map(m=>+m[1]);return p.length?Math.max(...p):1;}
const out=[];
let req=0;
for(const s of mm){
  const base=`https://www.jbis.or.jp/horse/${s.id}/sire/progeny/?year=2024&belong=0&sort=name&items=100`;
  const r=await fetch(`${base}&page=1`,{headers:{"User-Agent":UA}}); req++;
  let h=await r.text();
  let rows=parseProgeny(h);
  const np=pagesOf(h);
  for(let p=2;p<=np&&p<=10;p++){await sleep(1200);const rr=await fetch(`${base}&page=${p}`,{headers:{"User-Agent":UA}});req++;rows=rows.concat(parseProgeny(await rr.text()));}
  const sum=+rows.reduce((a,x)=>a+(x.prize||0),0).toFixed(1);
  const delta=+((s.official.prizeOverall??0)-sum).toFixed(1);
  out.push({name:s.name,id:s.id,off:s.official.prizeOverall,belong1:s.computed.prizeSum,belong0:sum,deltaB0:delta,exactB0:Math.abs(delta)<1,rows:rows.length});
  console.log(`${Math.abs(delta)<1?"✓":"✗"} ${s.name.padEnd(22)} 官方=${String(s.official.prizeOverall).padStart(8)} belong1=${String(s.computed.prizeSum).padStart(8)} belong0=${String(sum).padStart(8)} 差=${delta}`);
  await sleep(1200);
}
const ok=out.filter(x=>x.exactB0).length;
console.log(`\nbelong=0 后完全一致: ${ok}/${out.length}`);
fs.writeFileSync("probe/test-belong0.json",JSON.stringify({requests:req,siress:out},null,2));
console.log("requests:",req);
