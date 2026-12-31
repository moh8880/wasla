"use strict";
const API="https://www.googleapis.com/drive/v3/files", UP="https://www.googleapis.com/upload/drive/v3/files";
const SCOPE="https://www.googleapis.com/auth/drive.file", CHUNK=8*1024*1024;
const DEV={phone:"الموبايل",home:"كمبيوتر البيت",work:"كمبيوتر الشغل",all:"كل الأجهزة"};
const FIELDS="id,name,size,createdTime,description,appProperties";
const $=id=>document.getElementById(id), sleep=ms=>new Promise(r=>setTimeout(r,ms));
const store={get(k){try{return localStorage.getItem(k)}catch{return null}},set(k,v){try{localStorage.setItem(k,v)}catch{}}};
let me=store.get("me"), to=store.get("to")||"phone", token=null, tokenEnd=0, client=null, files=[], dir=null, busy=false, uploading=0;
const state=new Map(); // id -> {text,pct,err}

/* ---------- الدخول ---------- */
function loadGoogle(){
  if(window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((ok,no)=>{const s=document.createElement("script");s.src="https://accounts.google.com/gsi/client";s.onload=ok;s.onerror=()=>{s.remove();no(Error("مش قادر أوصل لجوجل. ممكن يكون النت مقطوع أو الموقع مقفول على الشبكة دي."))};document.head.append(s)});
}
function askToken(prompt){
  return new Promise((ok,no)=>{
    client=google.accounts.oauth2.initTokenClient({client_id:window.WASLA_CLIENT_ID,scope:SCOPE,
      callback:r=>{ if(r.error||!google.accounts.oauth2.hasGrantedAllScopes(r,SCOPE)) return no(Error("لازم توافق على صلاحية ملفات الدرايف عشان التطبيق يشتغل."));
        token=r.access_token; tokenEnd=Date.now()+(r.expires_in-60)*1000; ok(token)},
      error_callback:()=>no(Error("الدخول ما كملش."))});
    client.requestAccessToken({prompt});
  });
}
let renewing=null;
function getToken(){
  if(token&&Date.now()<tokenEnd) return Promise.resolve(token);
  // المتصفح بيسمح بنافذة الدخول بعد ضغطة بس، فبنستنى الضغطة والنقل يكمل بعدها
  return renewing??=new Promise(ok=>{
    banner("الدخول انتهى. جدّده والنقل هيكمل من مكانه.",true);
    $("bbtn").onclick=async()=>{try{await askToken("");banner("");renewing=null;ok(token)}catch(e){$("btext").textContent=e.message}};
  });
}
function banner(t,btn=false){$("banner").hidden=!t;$("btext").textContent=t;$("bbtn").hidden=!btn}

/* ---------- الاتصال بالدرايف ---------- */
async function call(url,opt={},okCodes=[]){
  for(let n=0;;n++){
    const t=await getToken(); let r;
    try{ r=await fetch(url,{...opt,headers:{...opt.headers,Authorization:"Bearer "+t}}) }
    catch(e){ if(n>=6) throw Error("النت مقطوع. جرّب تاني."); await sleep(Math.min(30000,1000*2**n)); continue }
    if(r.ok||okCodes.includes(r.status)) return r;
    if(r.status===401){ if(token===t) token=null; if(n<6) continue }
    const body=await r.text();
    if((r.status>=500||r.status===429||/rateLimitExceeded/i.test(body))&&n<6){ await sleep(1000*2**n); continue }
    if(/storageQuotaExceeded/.test(body)) throw Error("مساحة جوجل درايف خلصت.");
    if(r.status===404) throw Error("الملف مش موجود على الدرايف.");
    throw Error("جوجل درايف رفض الطلب ("+r.status+").");
  }
}
const json=(url,method,body)=>call(url,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(r=>r.json());
async function list(){
  let out=[],page="";
  do{ const q=new URLSearchParams({q:"trashed=false and appProperties has {key='wasla' and value='1'}",fields:`nextPageToken,files(${FIELDS})`,pageSize:"200",orderBy:"createdTime desc"});
    if(page) q.set("pageToken",page);
    const r=await (await call(API+"?"+q)).json(); out.push(...r.files); page=r.nextPageToken }while(page);
  return out;
}
let folderId=null;
async function driveFolder(){
  if(folderId) return folderId;
  const q=new URLSearchParams({q:"trashed=false and appProperties has {key='waslaFolder' and value='1'}",fields:"files(id)"});
  const r=await (await call(API+"?"+q)).json();
  return folderId=r.files[0]?.id||(await json(API+"?fields=id","POST",{name:"وصلة",mimeType:"application/vnd.google-apps.folder",appProperties:{waslaFolder:"1"}})).id;
}
async function refresh(quiet){
  try{ files=await list(); render() }catch(e){ if(!quiet) banner(e.message) }
}

/* ---------- الإرسال ---------- */
const queue=[];
function enqueue(items){ for(const it of items){ it.key=crypto.randomUUID(); it.to=to; it.pct=0; it.text="في الانتظار"; queue.push(it) } drawUps(); pump() }
async function pump(){
  if(uploading) return; uploading=1;
  for(let it;(it=queue.find(x=>!x.done&&!x.err));){
    try{ await upload(it); it.done=true; it.text="اتبعت"; it.pct=1 }catch(e){ it.err=true; it.text=e.message }
    drawUps();
  }
  uploading=0; await refresh(true);
  for(let i=queue.length;i--;) if(queue[i].done) queue.splice(i,1);
  drawUps(); if(queue.some(x=>!x.done&&!x.err)) pump();
}
async function upload(it){
  const f=it.file, type=f.type||"application/octet-stream";
  const open=async()=>{
    const r=await call(UP+"?uploadType=resumable&fields=id",{method:"POST",headers:{"Content-Type":"application/json","X-Upload-Content-Type":type,"X-Upload-Content-Length":String(f.size)},
      body:JSON.stringify({name:f.name,parents:[await driveFolder()],description:it.path||"",appProperties:{wasla:"1",from:me,to:it.to}})});
    return r.headers.get("Location")};
  let url=await open(), pos=0, fails=0, restarts=0;
  for(;;){
    let r;
    try{
      const end=Math.min(pos+CHUNK,f.size);
      r=await fetch(url,{method:"PUT",headers:{"Content-Range":f.size?`bytes ${pos}-${end-1}/${f.size}`:"bytes */0"},body:f.slice(pos,end)});
      if(r.status>=500||r.status===429) throw Error("retry");
      fails=0;
    }catch(e){
      if(++fails>8) throw Error("الرفع وقف. دوس إعادة.");
      it.text="النت قطع، بحاول تاني"; drawUps(); await sleep(Math.min(30000,1000*2**fails));
      try{ r=await fetch(url,{method:"PUT",headers:{"Content-Range":`bytes */${f.size}`}}) }catch{ continue }
      if(r.status>=500||r.status===429) continue;
    }
    if(r.ok) return;
    if(r.status===308){ const g=r.headers.get("Range"); pos=g?+g.split("-")[1]+1:0; it.pct=pos/f.size; it.text="بيترفع"; drawUps(); continue }
    if((r.status===404||r.status===410)&&restarts++<2){ url=await open(); pos=0; continue }
    throw Error(/storageQuotaExceeded/.test(await r.text())?"مساحة جوجل درايف خلصت.":"الرفع اترفض ("+r.status+").");
  }
}
async function walk(entry,path=""){
  if(entry.isFile) return [{file:await new Promise((a,b)=>entry.file(a,b)),path}];
  const rd=entry.createReader(), sub=path?path+"/"+entry.name:entry.name, out=[];
  for(let b;(b=await new Promise((a,c)=>rd.readEntries(a,c))).length;) for(const e of b) out.push(...await walk(e,sub));
  return out;
}

/* ---------- التنزيل ---------- */
const clean=s=>{ s=(s||"").replace(/[<>:"/\\|?*\x00-\x1f]/g,"_").replace(/[. ]+$/,""); return !s||/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)?"_"+s:s };
const parts=p=>(p||"").split(/[\\/]/).filter(x=>x&&x!=="."&&x!=="..").map(clean);
function idb(mode,fn){ return new Promise((ok,no)=>{const o=indexedDB.open("wasla",1);o.onupgradeneeded=()=>o.result.createObjectStore("kv");o.onerror=()=>no(o.error);
  o.onsuccess=()=>{const r=fn(o.result.transaction("kv",mode).objectStore("kv"));r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)}})}
async function pickDir(){
  dir=await showDirectoryPicker({id:"wasla",mode:"readwrite",startIn:"documents"});
  try{ await idb("readwrite",s=>s.put(dir,"dir")) }catch{} render();
}
async function needDir(){
  if(!window.showDirectoryPicker) return;
  if(!dir) return pickDir();
  if(await dir.queryPermission({mode:"readwrite"})!=="granted"&&await dir.requestPermission({mode:"readwrite"})!=="granted") throw Error("محتاج إذن الكتابة في الفولدر.");
}
async function freeName(d,name){
  const i=name.lastIndexOf("."), a=i>0?name.slice(0,i):name, b=i>0?name.slice(i):"";
  for(let n=0;;n++){ const t=n?`${a} (${n})${b}`:name; try{ await d.getFileHandle(t) }catch(e){ if(e.name==="NotFoundError") return t; if(e.name!=="TypeMismatchError") throw e } }
}
async function stream(f,write){
  const size=+f.size||0; let pos=0, fails=0;
  while(pos<size||(!size&&!fails)){
    try{
      const r=await call(`${API}/${f.id}?alt=media`,pos?{headers:{Range:`bytes=${pos}-`}}:{});
      if(pos&&r.status!==206) throw Object.assign(Error("السيرفر ما كملش التنزيل."),{fatal:true});
      const rd=r.body.getReader();
      for(;;){ const {done,value}=await rd.read(); if(done) break;
        try{ await write(value) }catch(e){ throw Object.assign(Error("الكتابة على الجهاز فشلت: "+e.message),{fatal:true}) }
        pos+=value.length; fails=0; mark(f.id,"بينزل",size?pos/size:0) }
      if(!size) break;
      if(pos<size) throw Error("cut");
    }catch(e){ if(e.fatal||++fails>8) throw e.message==="cut"?Error("التنزيل وقف. جرّب تاني."):e; mark(f.id,"النت قطع، بحاول تاني",size?pos/size:0); await sleep(Math.min(30000,1000*2**fails)) }
  }
  if(pos!==size) throw Error("الملف نزل ناقص. جرّب تاني.");
}
async function download(f){
  const name=clean(f.name);
  if(dir&&window.showDirectoryPicker){
    let d=dir; for(const p of parts(f.description)) d=await d.getDirectoryHandle(p,{create:true});
    const nm=await freeName(d,name), h=await d.getFileHandle(nm,{create:true}); let w;
    try{ w=await h.createWritable(); await stream(f,b=>w.write(b)); await w.close() }
    catch(e){ try{ await w?.abort() }catch{} try{ await d.removeEntry(nm) }catch{} throw e }
  }else{ const bits=[]; await stream(f,b=>{bits.push(b)}); const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob(bits)); a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),60000); await sleep(400) }
  const body={appProperties:{["got_"+me]:"1"}}; if($("trash").checked&&f.appProperties.to===me) body.trashed=true;
  await json(`${API}/${f.id}?fields=id`,"PATCH",body);
  f.appProperties["got_"+me]="1"; if(body.trashed) files=files.filter(x=>x!==f);
}
async function getAll(list){
  if(busy) return; busy=true; render();
  try{ await needDir(); let bad=0;
    for(const f of list) mark(f.id,"في الانتظار",0);
    for(const f of list){ try{ await download(f); state.delete(f.id) }catch(e){ bad++; state.set(f.id,{text:e.message,err:true}) } render() }
    banner(bad?`نزل ${list.length-bad} من ${list.length}. الباقي فضل في القايمة.`:`تم. نزل ${list.length===1?"الملف":list.length+" ملفات"}.`);
  }catch(e){ if(e.name!=="AbortError") banner(e.message) }
  busy=false; render();
}
const mark=(id,text,pct)=>{ state.set(id,{text,pct}); const li=document.querySelector(`[data-id="${id}"]`); if(!li) return render(); li.querySelector(".m").textContent=text; let p=li.querySelector("progress"); if(!p){p=document.createElement("progress");li.append(p)} p.value=pct };

/* ---------- العرض ---------- */
const size=n=>{n=+n||0;const u=["بايت","ك.ب","م.ب","ج.ب"];let i=0;while(n>=1024&&i<3){n/=1024;i++}return (i?n.toFixed(1):n)+" "+u[i]};
const when=t=>new Date(t).toLocaleString("ar-EG",{day:"numeric",month:"short",hour:"numeric",minute:"2-digit"});
function item(id,name,meta,{err,pct,acts=[]}={}){
  const li=document.createElement("li"); li.dataset.id=id;
  const n=document.createElement("div"); n.className="n"; n.textContent=name; const m=document.createElement("div"); m.className="m"+(err?" err":""); m.textContent=meta;
  const a=document.createElement("div"); a.className="acts"; for(const [t,fn] of acts){const b=document.createElement("button");b.textContent=t;b.setAttribute("aria-label",t+" "+name);b.onclick=fn;b.disabled=busy&&t!=="إعادة";a.append(b)}
  li.append(n,m,a); if(pct!=null){const p=document.createElement("progress");p.value=pct;li.append(p)} return li;
}
const mine=f=>f.appProperties.from!==me&&[me,"all"].includes(f.appProperties.to), got=f=>f.appProperties["got_"+me]==="1";
async function del(f){ if(!confirm(`انقل "${f.name}" لسلة مهملات الدرايف؟`)) return; try{ await json(`${API}/${f.id}?fields=id`,"PATCH",{trashed:true}); files=files.filter(x=>x!==f); render() }catch(e){ banner(e.message) } }
function render(){
  const inb=files.filter(f=>mine(f)&&!got(f)), old=files.filter(f=>mine(f)&&got(f)), sent=files.filter(f=>f.appProperties.from===me);
  const full=f=>(f.description?f.description+"/":"")+f.name;
  $("inbox").replaceChildren(...inb.map(f=>{const s=state.get(f.id);return item(f.id,full(f),s?.text||`${size(f.size)} · من ${DEV[f.appProperties.from]||"جهاز تاني"} · ${when(f.createdTime)}`,{...s,acts:[["نزّل",()=>getAll([f])],["امسح",()=>del(f)]]})}));
  if(!inb.length) $("inbox").innerHTML='<li class="empty" style="display:block">مفيش ملفات جديدة</li>';
  $("old").replaceChildren(...old.map(f=>item(f.id,full(f),state.get(f.id)?.text||`${size(f.size)} · ${when(f.createdTime)}`,{...state.get(f.id),acts:[["نزّل تاني",()=>getAll([f])],["امسح",()=>del(f)]]}))); $("oldh").hidden=!old.length;
  $("sent").replaceChildren(...sent.map(f=>{const g=["phone","home","work"].filter(d=>f.appProperties["got_"+d]).map(d=>DEV[d]);return item(f.id,full(f),`${size(f.size)} · إلى ${DEV[f.appProperties.to]} · ${g.length?"نزل على "+g.join(" و"):"لسه ما نزلش"}`,{acts:[["امسح",()=>del(f)]]})})); $("senth").hidden=!sent.length;
  $("all").textContent=busy?"بينزل...":inb.length?`نزّل الكل (${inb.length}) · ${size(inb.reduce((a,f)=>a+(+f.size||0),0))}`:"نزّل الكل"; $("all").disabled=busy||!inb.length;
  $("folder").textContent=!window.showDirectoryPicker?"المتصفح ده بينزّل في فولدر التنزيلات. Chrome أو Edge يخلوك تختار الفولدر.":dir?"بينزل في: "+dir.name:"هتختار الفولدر أول مرة"; $("pick").hidden=!window.showDirectoryPicker; $("pick").disabled=busy;
  document.title=inb.length?`(${inb.length}) وصلة`:"وصلة";
}
function drawUps(){ $("ups").replaceChildren(...queue.map(it=>item(it.key,(it.path?it.path+"/":"")+it.file.name,`${it.text} · إلى ${DEV[it.to]}`,{err:it.err,pct:it.err?null:it.pct,acts:it.err?[["إعادة",()=>{it.err=false;it.text="في الانتظار";drawUps();pump()}],["شيل",()=>{queue.splice(queue.indexOf(it),1);drawUps()}]]:[]}))) }
function chips(box,keys,cur,fn){ $(box).replaceChildren(...keys.map(k=>{const b=document.createElement("button");b.textContent=DEV[k];b.setAttribute("aria-pressed",String(k===cur));b.onclick=()=>fn(k);return b})) }
function drawMe(){ chips("me",["home","work"],me,k=>{me=k;store.set("me",k);if(to===me)to="phone";drawMe()}); $("login").disabled=!me||!window.WASLA_CLIENT_ID; if(!window.WASLA_CLIENT_ID) $("note").textContent="ناقص إعداد جوجل: حط الـ Client ID في ملف config.js." }
function drawTo(){ if(to===me)to="phone"; chips("to",["phone","home","work","all"].filter(k=>k!==me),to,k=>{to=k;store.set("to",k);drawTo()}) }
let timer;
async function enter(){
  try{ $("login").disabled=true; await loadGoogle(); await askToken(""); }catch(e){ $("note").textContent=e.message; $("note").classList.add("err"); $("login").disabled=false; return }
  $("login").disabled=false; $("start").hidden=true; $("app").hidden=$("out").hidden=$("change").hidden=false; $("who").textContent=DEV[me]; banner("");
  try{ dir=await idb("readonly",s=>s.get("dir"))||null }catch{}
  drawTo(); render(); await refresh(); clearInterval(timer); timer=setInterval(()=>{ if(!busy&&!uploading&&token&&Date.now()<tokenEnd) refresh(true) },30000);
}
function leave(msg){ if((busy||uploading)&&!confirm("فيه نقل شغال وهيقف. تكمل؟")) return; if(msg) sessionStorage.setItem("bye","1"); token=null; busy=false; uploading=0; location.reload() }
$("login").onclick=enter; $("out").onclick=()=>leave(true); $("change").onclick=()=>leave(false);
$("refresh").onclick=()=>refresh(); $("all").onclick=()=>getAll(files.filter(f=>mine(f)&&!got(f))); $("pick").onclick=()=>pickDir().catch(e=>{if(e.name!=="AbortError")banner(e.message)});
$("trash").checked=store.get("trash")==="1"; $("trash").onchange=e=>store.set("trash",e.target.checked?"1":"0");
$("bf").onclick=()=>$("ff").click(); $("bd").onclick=()=>$("fd").click();
$("ff").onchange=$("fd").onchange=e=>{ enqueue([...e.target.files].map(file=>({file,path:file.webkitRelativePath.split("/").slice(0,-1).join("/")}))); e.target.value="" };
addEventListener("dragover",e=>{e.preventDefault();$("drop").classList.add("over")}); addEventListener("dragleave",e=>{if(!e.relatedTarget)$("drop").classList.remove("over")});
addEventListener("drop",async e=>{ e.preventDefault(); $("drop").classList.remove("over"); if($("app").hidden) return;
  const ents=[...e.dataTransfer.items].map(i=>i.webkitGetAsEntry?.()).filter(Boolean);
  try{ enqueue((await Promise.all(ents.map(x=>walk(x)))).flat()) }catch{ banner("مش قادر أقرا الملفات دي.") } });
addEventListener("beforeunload",e=>{ if((busy||uploading)&&token) e.preventDefault() });
if(sessionStorage.getItem("bye")){ sessionStorage.removeItem("bye"); banner("خرجت من وصلة. لو الجهاز مشترك، اخرج من حساب جوجل نفسه في المتصفح كمان.") }
drawMe(); loadGoogle().catch(()=>{});
