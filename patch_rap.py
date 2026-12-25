import sys
W='bloxyunbox-site-src/worker.js'; H='bloxyunbox.html'; L='bots/bloxy_bot.lua'
w=open(W,encoding='utf-8').read(); h=open(H,encoding='utf-8').read(); l=open(L,encoding='utf-8').read()
log=[]
def rep(name, src, frm, to):
    if frm not in src:
        log.append('MISS '+name); return src
    log.append('ok '+name); return src.replace(frm, to, 1)

rap = r'''/* ---------- live PS99 RAP pricing ---------- */
const RAP_API='https://ps99.biggamesapi.io/api/rap';
const RAP_TTL_MS=30*60*1000;
let rapIndex=null, rapAt=0;
function rapVariantOf(cd){const base=Number(cd&&cd.pt)===1?'Golden':Number(cd&&cd.pt)===2?'Rainbow':'Normal';if(!(cd&&cd.sh))return base;return base==='Normal'?'Shiny':'Shiny '+base;}
async function ensureRap(env){
  const now=Date.now();
  if(rapIndex&&now-rapAt<RAP_TTL_MS)return rapIndex;
  try{
    const res=await fetch(RAP_API,{headers:{accept:'application/json'}});
    const data=await res.json();
    const map=new Map();
    for(const row of (data&&data.data)||[]){
      const cd=row&&row.configData; if(!cd) continue;
      if(row.category&&row.category!=='Pet') continue;
      const name=String(cd.id||'').trim(); if(!name) continue;
      const value=Math.max(0,Math.round(Number(row.value)||0)); if(!value) continue;
      const variant=rapVariantOf(cd);
      const entry={name,variant,value,thumb:cd.thumbnail?String(cd.thumbnail):''};
      const key=(name+'|'+variant).toLowerCase();
      if(!map.has(key)) map.set(key,entry);
      const bare=name.replace(/^(shiny|golden|rainbow)\s+/i,'').trim();
      if(bare&&bare.toLowerCase()!==name.toLowerCase()){
        const bk=(bare+'|'+variant).toLowerCase();
        if(!map.has(bk)) map.set(bk,entry);
      }
    }
    if(map.size){rapIndex=map;rapAt=now;}
  }catch(e){}
  return rapIndex;
}
function rapPrice(name,variant){
  if(!rapIndex) return null;
  const n=String(name||'').trim(), v=String(variant||'Normal').trim()||'Normal';
  return rapIndex.get((n+'|'+v).toLowerCase())||rapIndex.get((n+'|Normal').toLowerCase())||null;
}
async function handleBotRap(env){
  const map=await ensureRap(env);
  const pets=[];
  if(map) for(const e of map.values()) pets.push({name:e.name,variant:e.variant,value:e.value,thumbnail_id:e.thumb});
  return json({ok:true,count:pets.length,pets});
}
'''
w=rep('rap helpers', w, 'async function handleBotDeposit(request, env) {', rap+'async function handleBotDeposit(request, env) {')
w=rep('price from RAP', w, 'const price = cosmicPrice(row.pet, variant);', 'const price = rapPrice(row.pet, variant) || cosmicPrice(row.pet, variant);')
w=rep('warm rap', w, '  const rows = Array.isArray(body && body.deposits) ? body.deposits.slice(0, 200) : [];', '  await ensureRap(env);\n  const rows = Array.isArray(body && body.deposits) ? body.deposits.slice(0, 200) : [];')
w=rep('bot route list', w, "    path === '/api/bot/pets';", "    path === '/api/bot/pets' ||\n    path === '/api/bot/rap';")
w=rep('rap route', w, "    if (path === '/api/bot/pets') return handleBotCatalog(env);", "    if (path === '/api/bot/pets') return handleBotCatalog(env);\n    if (path === '/api/bot/rap') return await handleBotRap(env);")
w=rep('worker version', w, "const SITE_VERSION='3.29';", "const SITE_VERSION='3.30';")

h=rep('meta version', h, 'name="site-version" content="3.29"', 'name="site-version" content="3.30"')
h=rep('badge', h, 'id="changelogCur">v3.29<', 'id="changelogCur">v3.30<')
h=rep('changelog', h, 'const SITE_CHANGELOG=[\n', "const SITE_CHANGELOG=[\n  {version:'3.30',date:'December 25, 2026',summary:'Deposits priced from live PS99 RAP, gems credited 1:1'},\n")

pat = re.compile(r'(local data = )(api(?:Request)?)\(\s*"GET",\s*"/api/bot/pets",\s*nil,\s*2\)')
if pat.search(l):
    l = pat.sub(lambda m: m.group(1)+m.group(2)+'("GET", "/api/bot/rap", nil, 2)\n\tif not (data and type(data.pets) == "table" and #data.pets > 0) then data = '+m.group(2)+'("GET", "/api/bot/pets", nil, 2) end', l, count=1)
    log.append('ok bot RAP list')
else:
    log.append('MISS bot RAP list')

if any(x.startswith('MISS') for x in log):
    print('\n'.join(log)); sys.exit(1)
open(W,'w',encoding='utf-8').write(w); open(H,'w',encoding='utf-8').write(h); open(L,'w',encoding='utf-8').write(l)
print('\n'.join(log))
