const fs = require('node:fs');
const path = require('node:path');
const base=path.resolve(__dirname,'../..');
for(const name of ['.env','.env.local']){
 const p=path.join(base,name); if(!fs.existsSync(p))continue;
 for(const line of fs.readFileSync(p,'utf8').split(/\r?\n/)){
  const m=line.match(/^\s*(NEXT_PUBLIC_SUPABASE_URL|NEXT_PUBLIC_SUPABASE_ANON_KEY)\s*=\s*(.*?)\s*$/);
  if(m)process.env[m[1]]=m[2].replace(/^['"]|['"]$/g,'');
 }
}
(async()=>{
 const url=process.env.NEXT_PUBLIC_SUPABASE_URL,key=process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
 if(!url||!key)throw Error('Falta configuración local de Supabase');
 const r=await fetch(url+'/rest/v1/app_state?id=eq.bicifer-remitos&select=data-%3Eproducts,updated_at',{headers:{apikey:key,Authorization:'Bearer '+key}});
 if(!r.ok)throw Error('Lectura HTTP '+r.status);
 const rows=await r.json();if(rows.length!==1||!Array.isArray(rows[0].products))throw Error('Respuesta sin productos');
 const products=rows[0].products.map(p=>({code:p.code,description:p.description,category:p.category,active:p.active,photoUrl:p.photoUrl||''}));
 fs.writeFileSync(path.join(__dirname,'catalogo-actual.json'),JSON.stringify({consultado:new Date().toISOString(),updated_at:rows[0].updated_at,products},null,2));
 console.log('Productos consultados (solo lectura): '+products.length);
})().catch(e=>{console.error(e.message);process.exitCode=1});
