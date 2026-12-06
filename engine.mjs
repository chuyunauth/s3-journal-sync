import {diff3Merge} from 'node-diff3';

export const HEX=/^[a-f0-9]{64}$/;
export const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const encoder=new TextEncoder();
const textDecoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
export const enc=(x)=>encoder.encode(x);
export const raw=(x)=>x.buffer.slice(x.byteOffset,x.byteOffset+x.byteLength);
export async function hash(buf){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buf)),x=>x.toString(16).padStart(2,'0')).join('');
}
export function validPath(path){
  return typeof path==='string' && path.length>0 && path.length<=1000 && path.split('/').every(s=>s && s!=='.' && s!=='..' && !/[<>:"\\|?*\x00-\x1f]|[ .]$/.test(s) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s) && s.length<=255);
}
export const LOCAL_LOG='_s3-journal-sync/同步历史.md';
export function allowed(path,config,selected=[]){
  if(!validPath(path)||keyPath(path)===keyPath(LOCAL_LOG)) return false;
  const parts=path.split('/');
  const conf=config.toLowerCase().split('/');
  if(path.toLowerCase().startsWith(config.toLowerCase()+'/')){
    const rest=parts.slice(conf.length).join('/');
    const low=rest.toLowerCase();
    if(low==='bookmarks.json') return selected.includes('bookmarks');
    if(low.startsWith('themes/')) return selected.includes('themes') && !rest.split('/').some(s=>s.startsWith('.'));
    if(low.startsWith('snippets/')) return selected.includes('snippets') && low.endsWith('.css') && !rest.split('/').some(s=>s.startsWith('.'));
    return false;
  }
  return !parts.some(p=>p.startsWith('.') || p.toLowerCase()==='thumbs.db' || p.toLowerCase()==='desktop.ini');
}
export function validate(op,key){
  if(!op || op.v!==1 || !UUID.test(op.id) || !UUID.test(op.file) || !UUID.test(op.device) || (key && op.id!==key)
    || !Number.isSafeInteger(op.at) || op.at<0 || !Number.isSafeInteger(op.seq) || op.seq<1 || !validPath(op.path)
    || !['edit','move','delete'].includes(op.kind)
    || (op.kind==='edit' && (!HEX.test(op.hash) || (op.base!==null && !HEX.test(op.base)))))
    throw Error('操作日志无效，已停止同步');
  return op;
}
export function sorted(ops){
  const m=new Map();
  for(const op of ops){validate(op); if(m.has(op.id) && JSON.stringify(m.get(op.id))!==JSON.stringify(op)) throw Error('操作 ID 重复且内容不一致'); m.set(op.id,op);}
  const cmp=(a,b)=>a<b?-1:a>b?1:0;
  return [...m.values()].sort((a,b)=>a.at-b.at || cmp(a.device,b.device) || a.seq-b.seq || cmp(a.id,b.id));
}
export function mergeBytes(prior,base,next){
  if(Math.max(prior.byteLength,base.byteLength,next.byteLength)>512*1024) return {bytes:next,conflict:true};
  try {
    // Keep both newline style and final-newline state as data.
    const lines=(data)=>textDecoder.decode(data).match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || [];
    const arrays=[lines(prior),lines(base),lines(next)];
    if(Math.max(...arrays.map(x=>x.length))>20000) return {bytes:next,conflict:true};
    const groups=diff3Merge(...arrays,{excludeFalseConflicts:true});
    return {bytes:enc(groups.map(g=>(g.ok??g.conflict.b).join('')).join('')),conflict:groups.some(g=>g.conflict)};
  } catch {return {bytes:next,conflict:true};}
}
export async function materialize(input,getBlob,rememberBlob){
  const files=new Map();
  for(const op of sorted(input)){
    const f=files.get(op.file)??{id:op.file,path:op.path,alive:false,hash:null,history:[],conflicts:0};
    if(op.kind==='move') f.path=op.path;
    else if(op.kind==='delete') f.alive=false;
    else {
      f.history.push({at:op.at,hash:op.hash,device:op.device,id:op.id});
      let resolved=op.hash;f.merged=false;
      if(f.alive && f.hash && f.hash!==op.hash && f.hash!==op.base){
        if(op.base && /\.md$/i.test(f.path)){
          const [a,o,b]=await Promise.all([getBlob(f.hash),getBlob(op.base),getBlob(op.hash)]);
          const result=mergeBytes(a,o,b);f.merged=true;
          if(result.conflict) f.conflicts++;
          resolved=await hash(result.bytes);
          if(resolved!==op.hash && resolved!==f.hash && resolved!==op.base) await rememberBlob(resolved,result.bytes);
        }else f.conflicts++;
      }
      f.hash=resolved; f.alive=true;
    }
    files.set(op.file,f);
  }
  return files;
}
export const keyPath=p=>p.normalize('NFC').toLowerCase();

// Only cancel a contiguous chain on the same file. Never mutate an operation
// that might have been committed remotely before an interrupted response.
export function cancelNoOps(pending,attempted={}){
  const chains=new Map(),removed=new Set(),paths=[];
  const flush=id=>{
    const chain=chains.get(id);
    if(chain?.length>1 && chain[0].base!==null && chain.at(-1).hash===chain[0].base){
      for(const item of chain)removed.add(item.id);
      paths.push(chain.at(-1).path);
    }
    chains.delete(id);
  };
  for(const op of pending){
    if(op.kind!=='edit'||attempted[op.id]){flush(op.file);continue;}
    if(chains.has(op.file)&&chains.get(op.file).at(-1).hash!==op.base)flush(op.file);
    if(!chains.has(op.file))chains.set(op.file,[]);
    chains.get(op.file).push(op);
  }
  for(const id of [...chains.keys()])flush(id);
  return {ops:pending.filter(op=>!removed.has(op.id)),paths,removed:removed.size};
}

// Cache the resulting projection per file, not by "latest operation time".
// Delayed devices can append older timestamps, changing only that file's
// ordered operation IDs and forcing its full, deterministic replay.
export async function projectFiles(input,get,remember,previous={},stats){
  const groups=new Map();
  for(const op of sorted(input)){
    const list=groups.get(op.file);
    if(list)list.push(op);else groups.set(op.file,[op]);
  }
  const files=new Map(), next={};
  for(const [id,ops] of groups){
    const key=ops.map(op=>op.id).join('');
    const saved=previous[id];
    let value;
    if(saved?.key===key && saved.path && validPath(saved.path) && typeof saved.alive==='boolean' && (saved.hash===null?!saved.alive:HEX.test(saved.hash))){
      value={id,path:saved.path,alive:saved.alive,hash:saved.hash,merged:!!saved.merged};
      if(stats)stats.reused++;
    }else{
      const computed=(await materialize(ops,get,remember)).get(id);
      value={id,path:computed.path,alive:computed.alive,hash:computed.hash,merged:!!computed.merged};
      if(stats)stats.replayed++;
    }
    files.set(id,value);
    next[id]={...value,key};
  }
  return {files,next};
}
