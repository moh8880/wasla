"use strict";
const API="https://www.googleapis.com/drive/v3/files", UP="https://www.googleapis.com/upload/drive/v3/files";
const SCOPE="https://www.googleapis.com/auth/drive.file", CHUNK=8*1024*1024;
const DEV={phone:"الموبايل",home:"كمبيوتر البيت",work:"كمبيوتر الشغل",all:"الأجهزة كلها"};
const FIELDS="id,name,size,createdTime,description,appProperties";
const $=id=>document.getElementById(id), sleep=ms=>new Promise(r=>setTimeout(r,ms));
const store={get(k){try{return localStorage.getItem(k)}catch{return null}},set(k,v){try{localStorage.setItem(k,v)}catch{}}};
let me=store.get("me"), to=store.get("to")||"phone", token=null, tokenEnd=0, client=null, files=[], dir=null, busy=false, uploading=0;
const N=window.WaslaNative||null; let tab=0; const sel=new Set(); if(N) me="phone";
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
  if(N) return N.refresh();
  try{ files=await list(); render() }catch(e){ if(!quiet) banner(e.message) }
}

/* ---------- الإرسال ---------- */
const queue=[];
function enqueue(items){ if(!items.length) return; tab=2; for(const it of items){ it.key=crypto.randomUUID(); it.to=to; it.pct=0; it.text="في الانتظار"; queue.push(it) } drawUps(); pump() }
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
      body:JSON.stringify({name:f.name,parents:[await driveFolder()],description:it.path||"",appProperties:{wasla:"1",from:me,to:it.to,...(it.kind?{kind:it.kind}:{})}})});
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
let naming=Promise.resolve(); // الحجز بالدور عشان ملفين بنفس الاسم ما يكتبوش فوق بعض
function reserve(d,name){ const p=naming.then(async()=>{const nm=await freeName(d,name);return [nm,await d.getFileHandle(nm,{create:true})]}); naming=p.catch(()=>{}); return p }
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
    const [nm,h]=await reserve(d,name); let w;
    try{ w=await h.createWritable(); await stream(f,b=>w.write(b)); await w.close() }
    catch(e){ try{ await w?.abort() }catch{} try{ await d.removeEntry(nm) }catch{} throw e }
  }else{ const bits=[]; await stream(f,b=>{bits.push(b)}); const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob(bits)); a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),60000); await sleep(400) }
  const body={appProperties:{["got_"+me]:"1"}}; if($("trash").checked&&f.appProperties.to===me) body.trashed=true;
  await json(`${API}/${f.id}?fields=id`,"PATCH",body);
  f.appProperties["got_"+me]="1"; if(body.trashed) files=files.filter(x=>x!==f);
}
async function getAll(list){
  if(N) return (sel.clear(),N.download(list.map(f=>f.id).join(",")));
  if(busy) return; busy=true; render();
  try{ await needDir(); let bad=0;
    for(const f of list) mark(f.id,"في الانتظار",0);
    const left=[...list]; // 3 ملفات في نفس الوقت
    await Promise.all([1,2,3].map(async()=>{ for(let f;(f=left.shift());){ try{ await download(f); state.delete(f.id) }catch(e){ bad++; state.set(f.id,{text:e.message,err:true}) } sel.delete(f.id); render() } }));
    banner(bad?`نزل ${list.length-bad} من ${list.length}. الباقي فضل في القايمة.`:`تم، نزل ${files_(list.length)}.`);
  }catch(e){ if(e.name!=="AbortError") banner(e.message) }
  busy=false; render();
}
const mark=(id,text,pct)=>{ state.set(id,{text,pct}); const li=document.querySelector(`[data-id="${id}"]`); if(!li) return; li.querySelector(".m").textContent=text; let b=li.querySelector(".bar"); if(!b) li.append(b=bar(pct)); b.firstChild.style.width=pct*100+"%" };

/* ---------- العرض ---------- */
const files_=n=>n===1?"ملف واحد":n===2?"ملفين":n%100>=3&&n%100<=10?n+" ملفات":n+" ملف";
const size=n=>{n=+n||0;const u=["بايت","ك.ب","م.ب","ج.ب"];let i=0;while(n>=1024&&i<3){n/=1024;i++}return (i?+n.toFixed(1):n)+" "+u[i]};
const when=t=>new Date(t).toLocaleString("ar-EG-u-nu-latn",{day:"numeric",month:"long",hour:"numeric",minute:"2-digit"});
const icon=k=>`<svg class="dev" viewBox="0 0 24 24" aria-hidden="true">${{phone:'<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',home:'<path d="M3 11 12 3.5 21 11M5.5 9.5V20h13V9.5"/><path d="M9 13h6v4H9z"/>',work:'<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>'}[k]}</svg>`;
function bar(p){const b=document.createElement("div");b.className="bar";const i=document.createElement("i");i.style.width=p*100+"%";b.append(i);return b}
function item(id,name,meta,{err,pct,text,pick,acts=[]}={}){
  const li=document.createElement("li"); li.dataset.id=id; const mk=(c,t)=>{const d=document.createElement("div");d.className=c;d.textContent=t;return d};
  const e=/\.([A-Za-z0-9]{1,4})$/.exec(name), a=mk("acts","");
  for(const [t,fn] of acts){const b=document.createElement("button");b.textContent=t;b.setAttribute("aria-label",t+" "+name);b.onclick=fn;b.disabled=busy&&t!=="إعادة";a.append(b)}
  const x=pick?document.createElement("button"):mk("ext",""); x.className="ext"; x.textContent=text?"نص":e?e[1].toUpperCase():"ملف";
  if(pick){ const on=sel.has(id); li.classList.toggle("on",on); if(on) x.innerHTML='<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>'; x.setAttribute("aria-pressed",String(on)); x.setAttribute("aria-label","حدد "+name); x.disabled=busy; x.onclick=()=>{on?sel.delete(id):sel.add(id);render()} }
  li.append(x,mk("n",name),mk("m"+(err?" err":""),meta),a); if(pct!=null) li.append(bar(pct)); return li;
}
const isText=f=>f.appProperties.kind==="text";
const chosen=()=>{const a=files.filter(f=>sel.has(f.id)); return a.length?a:fresh().filter(f=>!isText(f))};
async function copy(f){ if(N) return N.copy(f.id,f.description||"");
  try{ await navigator.clipboard.writeText(f.description||""); banner("النص اتنسخ."); if(!got(f)){ await json(`${API}/${f.id}?fields=id`,"PATCH",{appProperties:{["got_"+me]:"1"}}); f.appProperties["got_"+me]="1"; render() } }catch(e){ banner("النسخ ما نفعش: "+e.message) } }
function sendText(){ const t=$("words").value.trim(); if(!t) return; $("write").close(); $("words").value=""; if(N) return N.sendText(t,to);
  enqueue([{file:new File([t],"نص.txt",{type:"text/plain"}),path:t,kind:"text"}]) }
const mine=f=>f.appProperties.from!==me&&[me,"all"].includes(f.appProperties.to), got=f=>f.appProperties["got_"+me]==="1", fresh=()=>files.filter(f=>mine(f)&&!got(f));
function ask(title,yes,targets){ // بترجع null لو اتلغت
  return new Promise(ok=>{ const d=$("ask"); let t=to; $("atitle").textContent=title; $("ayes").textContent=yes; $("apicks").hidden=!targets;
    const draw=()=>devs("apicks",others(),k=>picked(t).includes(k),k=>{t=toggle(t,k);draw()}); if(targets) draw();
    let res=null; $("ayes").onclick=()=>{res=t;d.close()}; d.onclose=()=>ok(res); d.showModal() });
}
async function del(f){ if(!await ask(`تنقل "${f.name}" لسلة مهملات الدرايف؟`,"انقله")) return; if(N) return N.trash(f.id);
  try{ await json(`${API}/${f.id}?fields=id`,"PATCH",{trashed:true}); files=files.filter(x=>x!==f); render() }catch(e){ banner(e.message) } }
const others=()=>["phone","home","work"].filter(k=>k!==me), picked=t=>t==="all"?others():[t];
const toggle=(t,k)=>{const p=picked(t), n=p.includes(k)?p.filter(x=>x!==k):[...p,k]; return n.length===2?"all":n[0]||t};
function devs(box,keys,on,fn){ $(box).replaceChildren(...keys.map(k=>{const b=document.createElement("button");b.innerHTML=icon(k);b.append(DEV[k]);b.setAttribute("aria-pressed",String(on(k)));b.onclick=()=>fn(k);return b})) }
function drawTo(){
  if(to!=="all"&&!others().includes(to)) to=others()[0]; const o=others(), p=picked(to), L=$("link"), at=document.activeElement?.dataset?.k;
  const w=(y,on)=>`<path class="${on?"on":""}" d="M66 50 C50 50 50 ${y} 34 ${y}"/>`;
  L.innerHTML=`<svg class="wires" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${w(20,p.includes(o[0]))}${w(80,p.includes(o[1]))}</svg><div class="node self">${icon(me)}الجهاز ده</div>`;
  o.forEach((k,i)=>{const b=document.createElement("button");b.className="node "+"ab"[i];b.dataset.k=k;b.innerHTML=icon(k);b.append(DEV[k]);b.setAttribute("aria-pressed",String(p.includes(k)));b.onclick=()=>{to=toggle(to,k);store.set("to",to);drawTo()};L.append(b);if(k===at)b.focus()});
}
function strip(name,pct){ $("strip").hidden=!name; $("link").classList.toggle("busy",!!name); if(name){$("sname").textContent=name;$("spct").textContent=Math.round(pct*100)+"%";$("sbar").style.width=pct*100+"%"} }
function render(){
  const inb=fresh(), inf=inb.filter(f=>!isText(f)), full=f=>isText(f)?f.description||"":(f.description?f.description+"/":"")+f.name, q=$("find").value.trim().toLowerCase(), hit=f=>!q||full(f).toLowerCase().includes(q); let rows;
  for(const id of sel) if(!files.some(f=>f.id===id)) sel.delete(id);
  $("find").hidden=files.length<6&&!q;
  if(tab===2) rows=[...queue.map(it=>item(it.key,it.kind?it.path:(it.path?it.path+"/":"")+it.file.name,it.text,{text:!!it.kind,err:it.err,pct:it.err?null:it.pct,acts:it.err?[["إعادة",()=>{it.err=false;it.text="في الانتظار";drawUps();pump()}],["شيل",()=>{queue.splice(queue.indexOf(it),1);drawUps()}]]:[]})),
    ...files.filter(f=>f.appProperties.from===me&&hit(f)).map(f=>{const g=["phone","home","work"].filter(d=>f.appProperties["got_"+d]).map(d=>DEV[d]);return item(f.id,full(f),g.length?(isText(f)?"اتنسخ على ":"نزل على ")+g.join(" و"):"مستني على "+DEV[f.appProperties.to],{text:isText(f),acts:[["امسح",()=>del(f)]]})})];
  else rows=(tab?files.filter(f=>mine(f)&&got(f)):inb).filter(hit).map(f=>{const s=state.get(f.id);return item(f.id,full(f),s?.text||`${isText(f)?"":size(f.size)+" "}من ${DEV[f.appProperties.from]||"جهاز تاني"}، ${when(f.createdTime)}`,{...s,text:isText(f),pick:!isText(f),acts:[isText(f)?["انسخ",()=>copy(f)]:[tab?"نزّل تاني":"نزّل",()=>getAll([f])],["امسح",()=>del(f)]]})});
  if(!rows.length){const li=document.createElement("li");li.className="empty";li.textContent=q?"مفيش حاجة بالاسم ده.":["لما تبعت ملف من جهاز تاني هيظهر هنا.","الملفات اللي نزّلتها على الجهاز ده هتظهر هنا.","لسه ما بعتش حاجة من الجهاز ده. اختار الجهاز وابعت ملفاتك."][tab];rows=[li]}
  $("list").replaceChildren(...rows); [0,1,2].forEach(i=>$("t"+i).setAttribute("aria-selected",String(i===tab)));
  $("count").textContent=inf.length?`وصلك ${files_(inf.length)}`:inb.length?"وصلك نص جديد":"مفيش جديد"; const pickd=chosen(); $("all").hidden=!pickd.length&&!busy; $("none").hidden=!sel.size||busy; $("all").disabled=busy;
  $("all").textContent=busy?"بينزل...":`${sel.size?`نزّل المحدد (${sel.size})`:"نزّل الكل"}، ${size(pickd.reduce((a,f)=>a+(+f.size||0),0))}`;
  const where=N?"هينزلوا في التنزيلات، فولدر Wasla":!window.showDirectoryPicker?"هينزلوا في فولدر التنزيلات. افتح وصلة من Chrome أو Edge لو عايز تختار الفولدر.":dir?`هينزلوا في فولدر ${dir.name}`:"هتختار فولدر الحفظ أول مرة بس";
  $("folder").textContent=where+(inf.length>1&&!sel.size&&!busy?". ولو عايز كام ملف بس، دوس على المربع اللي جنب كل واحد.":""); $("folder").hidden=$("all").hidden; $("dirline").textContent=where; $("pick").hidden=!window.showDirectoryPicker; document.title=inb.length?`(${inb.length}) وصلة`:"وصلة";
}
function drawUps(){ const cur=queue.find(x=>!x.done&&!x.err); strip(cur&&`بيترفع ${cur.file.name}`,cur?.pct||0); if(tab===2) render() }
function drawMe(){ devs("me",["home","work"],k=>k===me,k=>{me=k;store.set("me",k);drawMe()}); $("login").disabled=!N&&(!me||!window.WASLA_CLIENT_ID); if(!N&&!window.WASLA_CLIENT_ID) $("note").textContent="ناقص إعداد جوجل: حط الـ Client ID في ملف config.js." }
function show(on){ $("start").hidden=on; $("app").hidden=!on; if(on){ drawTo(); render() } }
let timer;
async function enter(){
  if(N) return N.login();
  try{ $("login").disabled=true; await loadGoogle(); await askToken(""); }catch(e){ $("note").textContent=e.message; $("login").disabled=false; return }
  $("login").disabled=false; banner(""); try{ dir=await idb("readonly",s=>s.get("dir"))||null }catch{}
  show(true); await refresh(); clearInterval(timer); timer=setInterval(()=>{ if(!busy&&!uploading&&token&&Date.now()<tokenEnd) refresh(true) },30000);
}
function leave(bye){ if((busy||uploading)&&!confirm("فيه نقل شغال وهيقف. تكمل؟")) return; if(bye) sessionStorage.setItem("bye","1"); token=null; busy=false; uploading=0; location.reload() }
$("login").onclick=enter; $("out").onclick=()=>leave(true); $("change").onclick=()=>leave(false); $("bt").onclick=()=>{$("write").showModal();$("words").focus()}; $("wsend").onclick=sendText; $("find").oninput=render; $("none").onclick=()=>{sel.clear();render()};
$("gear").onclick=()=>$("set").showModal();
document.querySelectorAll("[data-close]").forEach(b=>b.onclick=()=>b.closest("dialog").close()); [0,1,2].forEach(i=>$("t"+i).onclick=()=>{tab=i;sel.clear();render()});
$("refresh").onclick=()=>refresh(); $("all").onclick=()=>getAll(chosen()); $("pick").onclick=()=>pickDir().catch(e=>{if(e.name!=="AbortError")banner(e.message)});
$("trash").checked=store.get("trash")==="1"; $("trash").onchange=e=>store.set("trash",e.target.checked?"1":"0");
$("bf").onclick=()=>N?N.pick(to):$("ff").click(); $("bd").onclick=()=>$("fd").click();
$("ff").onchange=$("fd").onchange=e=>{ enqueue([...e.target.files].map(file=>({file,path:file.webkitRelativePath.split("/").slice(0,-1).join("/")}))); e.target.value="" };
addEventListener("dragover",e=>{e.preventDefault();$("over").hidden=$("app").hidden}); addEventListener("dragleave",e=>{if(!e.relatedTarget)$("over").hidden=true});
addEventListener("drop",async e=>{ e.preventDefault(); $("over").hidden=true; if($("app").hidden) return;
  const ents=[...e.dataTransfer.items].map(i=>i.webkitGetAsEntry?.()).filter(Boolean);
  try{ enqueue((await Promise.all(ents.map(x=>walk(x)))).flat()) }catch{ banner("مش قادر أقرا الملفات دي.") } });
addEventListener("beforeunload",e=>{ if((busy||uploading)&&token) e.preventDefault() });
drawMe();
if(N){ // جوه تطبيق الأندرويد: النقل كله بيعمله التطبيق، والصفحة دي للعرض
  $("mebox").hidden=$("bd").hidden=$("hint").hidden=$("webset").hidden=true; $("natset").hidden=false;
  window.W={ signed:v=>show(v), say:t=>{ $("note").textContent=t||$("note").textContent; banner(t) }, files:a=>{ files=a; state.clear(); render() },
    up:p=>strip(p&&`بيترفع ${p.name}`,p?p.pct/100:0),
    down:p=>{ busy=!!p; if(p&&p.id){ state.set(p.id,{text:"بينزل",pct:p.pct/100}) } else state.clear(); render() },
    share:async n=>{ const t=await ask(n?`تبعت ${files_(n)} لمين؟`:"تبعت النص ده لمين؟","ابعت",true); if(t){ to=t; store.set("to",t); drawTo(); N.sendShared(t) } else N.cancelShared() } };
  N.ready();
}else{ if(sessionStorage.getItem("bye")){ sessionStorage.removeItem("bye"); $("note").textContent="خرجت من وصلة. لو الجهاز مشترك، اخرج من حساب جوجل نفسه في المتصفح كمان." } loadGoogle().catch(()=>{}) }
