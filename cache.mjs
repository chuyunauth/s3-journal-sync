import {hash,HEX,validPath} from './engine.mjs';

export const DEEP_INTERVAL=12*60*60*1000;
function fingerprint(s){
  if(!s||s.type!=='file'||!Number.isFinite(s.mtime)||!Number.isFinite(s.ctime)||!Number.isFinite(s.size))return null;
  return s.size+':'+s.mtime+':'+s.ctime;
}

// Stores fingerprints for fast comparisons only. Payloads are read and
// verified again before publish when necessary; writes/deletes use a fresh read.
export class LocalInspector {
  constructor(adapter,stored,dirty,{deep,max,stats}){
    this.adapter=adapter;
    this.facts=new Map(Object.entries(stored??{}).filter(([p,f])=>validPath(p)&&f&&HEX.test(f.h??'')&&typeof f.stamp==='string'));
    this.dirty=dirty;
    this.deep=deep;this.max=max;this.stats=stats;
    this.currentRun=new Map();this.verified=new Map();this.seen=new Set();
  }
  async scan(path,needBytes=false){
    this.seen.add(path);
    const token=this.dirty.get(path);
    const before=await this.adapter.stat(path);
    if(!before){this.facts.delete(path);this.currentRun.delete(path);return null;}
    if(before.type!=='file')throw Error('路径已被文件夹占用：'+path);
    if(before.size>this.max)throw Error('文件超过 64 MiB 上限：'+path);
    const stamp=fingerprint(before);
    const now=this.currentRun.get(path);
    if(!needBytes&&stamp&&token===this.dirty.get(path)){
      if(now?.stamp===stamp&&now.token===token){
        this.stats.hits++;return {hash:now.h};
      }
      const known=this.facts.get(path);
      if(!this.deep&&token===undefined&&known?.stamp===stamp){
        this.stats.hits++;return {hash:known.h};
      }
    }
    const bytes=new Uint8Array(await this.adapter.readBinary(path));
    this.stats.reads++;
    const after=await this.adapter.stat(path);
    if(!after||after.type!=='file'||fingerprint(after)!==stamp||after.size!==bytes.byteLength||this.dirty.get(path)!==token){
      throw Error('文件在读取时发生变化，请再同步一次：'+path);
    }
    const h=await hash(bytes);
    if(this.dirty.get(path)!==token)throw Error('文件在校验时发生变化，请再同步一次：'+path);
    if(stamp){
      this.facts.set(path,{stamp,h});
      this.currentRun.set(path,{stamp,h,token});
    }else this.facts.delete(path);
    if(token!==undefined)this.verified.set(path,token);
    return {hash:h,bytes};
  }
  export(){
    return Object.fromEntries([...this.facts].filter(([p])=>this.seen.has(p)));
  }
  commit(){
    for(const [path,token] of this.verified)if(this.dirty.get(path)===token)this.dirty.delete(path);
  }
}
