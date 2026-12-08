// CRACK EXAM – Cloudflare Worker (Razorpay সার্ভার-সাইড যাচাই)
// Secrets/Variables: RZP_KEY (Key ID), RZP_SECRET (Key Secret), WEBHOOK_SECRET, FB_SA (service account JSON), ALLOW_ORIGIN (যেমন https://tdstudyclass.github.io), FB_API_KEY (ঐচ্ছিক)
const J=(o,s,env)=>new Response(JSON.stringify(o),{status:s||200,headers:{"content-type":"application/json","access-control-allow-origin":(env&&env.ALLOW_ORIGIN)||"*","access-control-allow-headers":"content-type","access-control-allow-methods":"POST,OPTIONS"}});
const enc=new TextEncoder();
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
async function hmac(secret,msg){const k=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return hex(await crypto.subtle.sign("HMAC",k,enc.encode(msg)))}
function same(a,b){if(a.length!==b.length)return false;let r=0;for(let i=0;i<a.length;i++)r|=a.charCodeAt(i)^b.charCodeAt(i);return r===0}

// ---------- Firestore REST ----------
let TOK=null;
async function token(env){
  if(TOK&&TOK.exp>Date.now()+60000)return TOK.t;
  const sa=JSON.parse(env.FB_SA),now=Math.floor(Date.now()/1000);
  const h=b64u(enc.encode(JSON.stringify({alg:"RS256",typ:"JWT"}))),c=b64u(enc.encode(JSON.stringify({iss:sa.client_email,scope:"https://www.googleapis.com/auth/datastore",aud:"https://oauth2.googleapis.com/token",iat:now,exp:now+3600})));
  const pem=sa.private_key.replace(/-----[A-Z ]+-----/g,"").replace(/\s+/g,""),der=Uint8Array.from(atob(pem),x=>x.charCodeAt(0));
  const key=await crypto.subtle.importKey("pkcs8",der,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const sig=b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,enc.encode(h+"."+c)));
  const r=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:"grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion="+h+"."+c+"."+sig});
  const j=await r.json();if(!j.access_token)throw new Error("fb-token");
  TOK={t:j.access_token,exp:Date.now()+(j.expires_in||3600)*1000};return TOK.t}
const toV=v=>v===null||v===undefined?{nullValue:null}:typeof v==="boolean"?{booleanValue:v}:typeof v==="number"?(Number.isInteger(v)?{integerValue:String(v)}:{doubleValue:v}):typeof v==="string"?{stringValue:v}:Array.isArray(v)?{arrayValue:{values:v.map(toV)}}:{mapValue:{fields:Object.fromEntries(Object.entries(v).map(([k,x])=>[k,toV(x)]))}};
const fromV=v=>"stringValue"in v?v.stringValue:"integerValue"in v?+v.integerValue:"doubleValue"in v?v.doubleValue:"booleanValue"in v?v.booleanValue:"arrayValue"in v?(v.arrayValue.values||[]).map(fromV):"mapValue"in v?Object.fromEntries(Object.entries(v.mapValue.fields||{}).map(([k,x])=>[k,fromV(x)])):null;
const fromD=d=>Object.assign({id:d.name.split("/").pop()},Object.fromEntries(Object.entries(d.fields||{}).map(([k,x])=>[k,fromV(x)])));
const base=env=>"https://firestore.googleapis.com/v1/projects/"+(JSON.parse(env.FB_SA).project_id)+"/databases/(default)/documents";
async function fs(env,path,opt){const r=await fetch(base(env)+path,Object.assign({},opt,{headers:Object.assign({authorization:"Bearer "+await token(env),"content-type":"application/json"},(opt||{}).headers)}));return r}
async function list(env,col){let out=[],pt="";do{const r=await fs(env,"/"+col+"?pageSize=300"+(pt?"&pageToken="+pt:""));const j=await r.json();(j.documents||[]).forEach(d=>out.push(fromD(d)));pt=j.nextPageToken||""}while(pt);return out}
async function get(env,path){const r=await fs(env,path);if(r.status===404)return null;const j=await r.json();return j.name?fromD(j):null}
async function create(env,col,id,data){const r=await fs(env,"/"+col+"?documentId="+encodeURIComponent(id),{method:"POST",body:JSON.stringify({fields:Object.fromEntries(Object.entries(data).map(([k,v])=>[k,toV(v)]))})});return r.status}
async function del(env,path){await fs(env,path,{method:"DELETE"})}
async function hasOrder(env,uid){const r=await fs(env,":runQuery",{method:"POST",body:JSON.stringify({structuredQuery:{from:[{collectionId:"orders"}],where:{fieldFilter:{field:{fieldPath:"uid"},op:"EQUAL",value:{stringValue:uid}}},limit:1}})});const j=await r.json();return Array.isArray(j)&&j.some(x=>x.document)}

// ---------- দাম হিসাব (সাইটের হিসাবের সাথে একই) ----------
function disc(coupons,code,qty,sub,first){
  code=(code||"").trim().toUpperCase();let best={amt:0,cpn:""};
  coupons.forEach(c=>{if(c.on===false)return;const cc=String(c.code||"").trim().toUpperCase();if(cc&&cc!==code)return;
    if(sub<(+c.minAmt||0)||qty<(+c.minQty||0)||(c.first&&!first))return;
    let a=c.kind==="pct"?Math.floor(sub*(+c.val||0)/100):(+c.val||0);if(c.kind==="pct"&&+c.maxOff>0)a=Math.min(a,+c.maxOff);a=Math.max(0,Math.min(a,sub-1));
    if(a>best.amt)best={amt:a,cpn:cc||c.desc||"অফার"}});
  return best}
async function price(env,uid,body){
  const [books,combos,sset,coupons]=await Promise.all([list(env,"books"),list(env,"combos"),get(env,"/settings/store"),list(env,"coupons")]);
  const S=sset||{},bk=id=>books.find(b=>b.id===id),ids=(body.cart||[]).slice(0,30).map(String);
  const QM=body.qty||{},qOf=(k,bs)=>{let q=Math.max(1,Math.min(20,Math.floor(+QM[k]||1)));if(bs.some(b=>b.type==="ebook"))q=1;return q};
  const items=ids.map(k=>{
    if(k.startsWith("c:")){const c=combos.find(x=>x.id===k.slice(2));if(!c)return null;const inc=(c.ids||[]).map(bk).filter(Boolean);return{id:k,q:qOf(k,inc),t:c.t,type:"combo",p:+c.p,inc:inc.map(b=>({id:b.id,t:b.t,type:b.type,p:+b.p}))}}
    const b=bk(k.replace(/^b:/,""));return b?{id:"b:"+b.id,q:qOf(k,[b]),t:b.t,type:b.type,p:+b.p}:null}).filter(Boolean);
  if(!items.length||items.length!==ids.length)throw new Error("cart");
  const rep=(i)=>Array.from({length:i.q||1},()=>i.type==="combo"?i.inc:[i]).flat(),flat=items.flatMap(rep),sub=items.reduce((s,i)=>s+i.p*(i.q||1),0),nq=items.reduce((s,i)=>s+(i.q||1),0),hasP=flat.some(b=>b.type==="paper"),pm=body.pm==="cod"?"cod":"upi";
  const ship=hasP?+S.shipping||0:0,first=!(await hasOrder(env,uid)),d=disc(coupons,body.cpn,nq,sub,first),cod=pm==="cod"?+S.codCharge||0:0,total=sub-d.amt+ship+cod,adv=pm==="cod"?Math.min(+S.codAdvance||0,total):0;
  const need={};flat.forEach(b=>{const id=String(b.id).replace(/^b:/,"");need[id]=(need[id]||0)+1});
  for(const id in need){const x=bk(id);if(!x||x.oos||(x.stock!==null&&x.stock!==undefined&&+x.stock<need[id]))throw new Error("oos")}
  const parcel=parcelOf(flat.filter(b=>b.type==="paper").map(b=>bk(String(b.id).replace(/^b:/,""))||{}),S.pw,S.pd);
  return{parcel,items,ship:hasP?ship:0,cod,disc:d.amt,cpn:d.amt?d.cpn:"",total,adv,pm,amt:pm==="cod"?adv:total,hasP}}
const pdim=(x,d)=>{const m=String(x||d||"").replace(/[×xX]/g,"*").split("*").map(v=>+String(v).trim()||0);return m.length===3&&m.every(Boolean)?m:[0,0,0]};
const parcelOf=(bs,dw,dd)=>{let w=0,L=0,B=0,H=0;bs.forEach(b=>{w+=+b.wt||+dw||0;const d=pdim(b.dim,dd);L=Math.max(L,d[0]);B=Math.max(B,d[1]);H+=d[2]});return{w,l:L,b:B,h:H}};
const clean=(s,n)=>String(s||"").trim().slice(0,n);

// ---------- Razorpay ----------
const rz=(env,path,opt)=>fetch("https://api.razorpay.com/v1"+path,Object.assign({},opt,{headers:Object.assign({authorization:"Basic "+btoa(env.RZP_KEY+":"+env.RZP_SECRET),"content-type":"application/json"},(opt||{}).headers)}));

async function whoami(env,idToken){
  const key=env.FB_API_KEY||"AIzaSyBUGwwYTMlk2AIITJPK6Q2kx_TSgxjL60k";
  const r=await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key="+key,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({idToken})});
  const j=await r.json();const u=j.users&&j.users[0];if(!u)throw new Error("auth");return{uid:u.localId,email:u.email||""}}

async function createOrder(env,body){
  const u=await whoami(env,body.idToken),nm=clean(body.nm,80),ph=clean(body.ph,10);
  if(!nm||!/^\d{10}$/.test(ph))throw new Error("form");
  const p=await price(env,u.uid,body);
  let addr=null;if(p.hasP){const a=body.addr||{};addr={vill:clean(a.vill,200),po:clean(a.po,80),pin:clean(a.pin,6),lm:clean(a.lm,120)};if(addr.vill.length<3||!addr.po||!/^\d{6}$/.test(addr.pin))throw new Error("addr")}
  if(p.amt<1)throw new Error("amt");
  const r=await rz(env,"/orders",{method:"POST",body:JSON.stringify({amount:Math.round(p.amt*100),currency:"INR",receipt:u.uid.slice(0,30),notes:{uid:u.uid}})});
  const o=await r.json();if(!o.id)throw new Error("rzp");
  const draft={parcel:p.parcel,uid:u.uid,email:u.email,nm,ph,addr,items:p.items,ship:p.ship,cod:p.cod,disc:p.disc,cpn:p.cpn,total:p.total,adv:p.adv,pm:p.pm,amt:p.amt,ts:Date.now()};
  await create(env,"pending",o.id,draft);
  return{order_id:o.id,amount:o.amount,key:env.RZP_KEY,total:p.total,amt:p.amt}}

async function finalize(env,orderId,payId){
  const pd=await get(env,"/pending/"+orderId);
  if(!pd){const ex=await get(env,"/orders/"+orderId);if(ex)return ex;throw new Error("nopending")}
  let pay=await (await rz(env,"/payments/"+payId)).json();
  if(pay.order_id!==orderId||pay.amount!==Math.round(pd.amt*100))throw new Error("mismatch");
  if(pay.status==="authorized"){pay=await (await rz(env,"/payments/"+payId+"/capture",{method:"POST",body:JSON.stringify({amount:pay.amount,currency:"INR"})})).json()}
  if(pay.status!=="captured")throw new Error("notpaid");
  const fl=pd.items.flatMap(i=>Array.from({length:i.q||1},()=>i.type==="combo"?(i.inc||[]):[i]).flat()),eb=fl.filter((i,k)=>i.type==="ebook"&&fl.findIndex(y=>y.id===i.id)===k),allE=fl.length>0&&fl.every(i=>i.type==="ebook");
  const ls=await Promise.all(eb.map(async i=>{const s=await get(env,"/secrets/"+String(i.id).replace(/^b:/,""));return s&&s.link?{t:i.t,url:s.link}:null}));
  const o={parcel:pd.parcel||null,uid:pd.uid,email:pd.email,nm:pd.nm,ph:pd.ph,addr:pd.addr||null,items:pd.items,ship:pd.ship,cod:pd.cod,disc:pd.disc,cpn:pd.cpn,total:pd.total,adv:pd.adv,pm:pd.pm,paid:true,rzp:payId,verified:true,links:ls.filter(Boolean),status:allE?"delivered":"confirmed",t:Date.now()};
  const st=await create(env,"orders",orderId,o);
  if(st!==200&&st!==409)throw new Error("save");
  if(st===200){const cnt={};fl.forEach(i=>{const b=String(i.id).replace(/^b:/,"");cnt[b]=(cnt[b]||0)+1});for(const bid in cnt){const x=await get(env,"/books/"+bid);if(x&&typeof x.stock==="number"){await fs(env,"/books/"+bid+"?updateMask.fieldPaths=stock",{method:"PATCH",body:JSON.stringify({fields:{stock:{integerValue:String(Math.max(0,x.stock-cnt[bid]))}}})})}}}
  await del(env,"/pending/"+orderId);
  o.id=orderId;return o}

export default{async fetch(req,env){
  if(req.method==="OPTIONS")return J({},204,env);
  const url=new URL(req.url),path=url.pathname.replace(/\/+$/,"");
  try{
    if(req.method!=="POST")return J({ok:true,name:"crack-exam-worker"},200,env);
    if(path==="/create"){return J(await createOrder(env,await req.json()),200,env)}
    if(path==="/verify"){
      const b=await req.json(),oid=clean(b.razorpay_order_id,40),pid=clean(b.razorpay_payment_id,40),sg=clean(b.razorpay_signature,100);
      if(!same(await hmac(env.RZP_SECRET,oid+"|"+pid),sg))return J({error:"sig"},400,env);
      return J({order:await finalize(env,oid,pid)},200,env)}
    if(path==="/webhook"){
      const raw=await req.text();
      if(!env.WEBHOOK_SECRET||!same(await hmac(env.WEBHOOK_SECRET,raw),req.headers.get("x-razorpay-signature")||""))return J({error:"sig"},400,env);
      const ev=JSON.parse(raw),p=ev.payload&&ev.payload.payment&&ev.payload.payment.entity;
      if(p&&p.order_id&&(ev.event==="payment.captured"||ev.event==="order.paid"||ev.event==="payment.authorized")){try{await finalize(env,p.order_id,p.id)}catch(e){if(String(e.message)!=="nopending")return J({error:String(e.message)},500,env)}}
      return J({ok:true},200,env)}
    return J({error:"404"},404,env)
  }catch(e){return J({error:String(e.message||e)},400,env)}
}}
