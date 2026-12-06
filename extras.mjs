import {allowed,validPath,keyPath,enc,hash} from './engine.mjs';
export const DIR='.s3-journal-directories/';
export const dirOK=(p,c)=>validPath(p)&&p!=='_s3-journal-sync'&&!p.startsWith('_s3-journal-sync/')&&allowed(p+'/empty.txt',c,[]);
export const depth=p=>p.split('/').length;
export const relDir=p=>p.startsWith(DIR)?p.slice(DIR.length):null;
export async function stableID(p){
  const h=await hash(enc('journal-v5:'+keyPath(p)));
  return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20,32);
}
export async function deriveExtras(plugin,{state,files,remember}){
  state.dirsKnown??=[];
  const localFolders=new Set(plugin.localFolders());
  const journalFolders=new Map();
  for(const f of files.values()){
    const p=relDir(f.path);
    if(p!==null&&dirOK(p,plugin.configDir)&&f.id===await stableID(f.path))journalFolders.set(keyPath(p),{...f,p});
  }
  const tombstones=[...journalFolders.values()].filter(f=>!f.alive).map(f=>keyPath(f.p));
  const empty=enc(''), emptyHash=await hash(empty);
  for(const p of localFolders){
    const key=keyPath(p);
    if(journalFolders.has(key)||tombstones.some(t=>key.startsWith(t+'/')))continue;
    await plugin.guard(p);
    const path=DIR+p;
    if(!validPath(path))throw Error('目录路径超出同步范围：'+p);
    await remember(emptyHash,empty);
    plugin.make(state,await stableID(path),'edit',path,Date.now(),{hash:emptyHash,base:null});
    journalFolders.set(key,{p,alive:true});
  }
  const dirsMake=[],dirsRemove=[];
  const actualByKey=new Map([...localFolders].map(p=>[keyPath(p),p]));
  for(const [key,f] of journalFolders)if(f.alive&&!actualByKey.has(key))dirsMake.push(f.p);
  for(const p of localFolders){
    const key=keyPath(p);
    if(journalFolders.get(key)?.alive)continue;
    if(tombstones.some(t=>key===t||key.startsWith(t+'/')))dirsRemove.push(p);
  }
  dirsMake.sort((a,b)=>depth(a)-depth(b));dirsRemove.sort((a,b)=>depth(b)-depth(a));
  state.dirsKnown=[...localFolders];
  return {dirsMake,dirsRemove};
}
