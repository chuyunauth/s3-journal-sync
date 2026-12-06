import {enc,hash,HEX,UUID,validPath,keyPath,allowed} from './engine.mjs';
import {dirOK,relDir,stableID} from './extras.mjs';
import {META_PREFIX} from './layout.mjs';

const decoder=new TextDecoder();
const LOCK='view-lock-v1.json';
const INDEX='view-index-v1.json';
const INDEX_BATCH='view-index-v2.json';
const VIEW='';
const mirrorPathOK=p=>typeof p==='string'&&validPath(p.endsWith('/')?p.slice(0,-1):p)&&p.split('/')[0].toLowerCase()!==META_PREFIX.slice(0,-1);
const BLANK={v:1,rows:[],pending:null,revision:null};
export function strongTag(input){
  if(typeof input!=='string')return null;
  const value=input.trim();
  if(value.startsWith('W/')||value==='*')return null;
  const core=value.startsWith('"')&&value.endsWith('"')?value.slice(1,-1):value;
  // Normalize a header whose quotes were stripped. Refuse weak tags,
  // lists, controls, embedded quotes, and values from unrelated headers.
  if(!/^[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]{1,128}$/.test(core))return null;
  return '"'+core+'"';
}
const tag=r=>strongTag(r.headers?.etag);
function condition(e){return e?{'if-match':e}:{'if-none-match':'*'};}
function checkedPath(p){
  if(!mirrorPathOK(p)||enc(VIEW+p).byteLength>1024)throw Error('路径不能安全映射到存储对象：'+p);
  return p;
}
function type(p){
  if(/\.md$/i.test(p))return 'text/markdown; charset=utf-8';
  if(/\.json$/i.test(p))return 'application/json';
  if(/\.css$/i.test(p))return 'text/css; charset=utf-8';
  if(/\.png$/i.test(p))return 'image/png';
  if(/\.jpe?g$/i.test(p))return 'image/jpeg';
  if(/\.webp$/i.test(p))return 'image/webp';
  if(/\.pdf$/i.test(p))return 'application/pdf';
  return 'application/octet-stream';
}
export class Mirror {
  constructor(remote,configDir){this.r=remote;this.configDir=configDir;}
  indexName(){return this.r.protocol===3?INDEX_BATCH:INDEX;}
  async verifyVersion(key,expected,label){
    // If the original response did not have a usable ETag, verify the
    // exact expected bytes before adopting an ETag from another response.
    const head=await this.r.req('HEAD',key);
    this.r.status(head,label+'（核对对象信息）');
    const headTag=tag(head)??strongTag(await this.r.listObjectTag(key));
    const r=await this.r.req('GET',key,null,undefined,headTag?{'if-match':headTag}:undefined);
    this.r.status(r,label+'（核对对象内容）');
    const readTag=tag(r);
    if(readTag&&headTag&&readTag!==headTag)throw Error(label+'：对象在核对时已变化');
    if(await hash(r.bytes)!==await hash(expected))throw Error(label+'：对象内容与预期不一致');
    const found=readTag??headTag;
    if(!found)throw Error(label+'：响应头和对象清单都没有可验证的 ETag');
    return found;
  }
  async currentTag(key,head,label){
    const direct=tag(head);
    if(direct)return direct;
    const r=await this.r.req('GET',key);this.r.status(r,label+'（读取对象信息）');
    return tag(r)??await this.verifyVersion(key,r.bytes,label);
  }
  async json(name){
    const key=this.r.prefix+name,r=await this.r.req('GET',key);
    if(r.status===404)return null;
    this.r.status(r,'读取镜像状态');
    if(r.bytes.byteLength>32*1024*1024)throw Error('镜像状态文件过大');
    let value;try{value=JSON.parse(decoder.decode(r.bytes));}catch{throw Error('镜像状态格式无效，未覆盖任何对象');}
    return {value,etag:tag(r)??await this.verifyVersion(key,r.bytes,'读取镜像状态 '+name)};
  }
  async set(name,value,etag,cleanup=false){
    const key=this.r.prefix+name,bytes=enc(JSON.stringify(value));
    const r=await this.r.req('PUT',key,null,bytes,{...condition(etag),'content-type':'application/json'},cleanup);
    this.r.status(r,r.status===412?'镜像状态被另一台设备更新':'写入镜像状态',[200,201,204]);
    return tag(r)??await this.verifyVersion(key,bytes,'写入镜像状态 '+name);
  }
  validLock(old){
    if(old&&(old.value?.v!==1||!UUID.test(old.value.id??'')||typeof old.value.busy!=='boolean'))throw Error('镜像锁格式无效，未修改任何对象');
  }
  async clearStaleLock(){
    const current=await this.json(LOCK);
    this.validLock(current);
    if(!current?.value.busy)return false;
    await this.set(LOCK,{v:1,id:crypto.randomUUID(),busy:false},current.etag);
    return true;
  }
  async publish(revision,load,blob,verify=false){
    if(!HEX.test(revision))throw Error('镜像版本校验失败');
    const current=await this.json(this.indexName());
    if(!verify&&current?.value?.revision===revision&&current.value.pending===null){
      this.validateIndex(current.value);
      return {written:0,removed:0};
    }
    const old=await this.json(LOCK);
    this.validLock(old);
    if(old?.value.busy)throw Error('另一台设备正在更新 云端文件目录，或上次意外中断。若持续提示，请确认所有设备停止同步后再解除目录锁');
    const id=crypto.randomUUID();
    const locked=await this.set(LOCK,{v:1,id,busy:true},old?.etag);
    try{const latest=await load();return await this.update(latest.files,blob,latest.revision,verify);}
    finally{await this.set(LOCK,{v:1,id:crypto.randomUUID(),busy:false},locked,true);}
  }
  validateIndex(state){
    if(!state||state.v!==(this.r.protocol===3?2:1)||!Array.isArray(state.rows))throw Error('云端文件目录索引无效');
    const m=new Map();
    for(const row of state.rows){
      if(!Array.isArray(row)||row.length!==3||!mirrorPathOK(row[0])||!HEX.test(row[1])||!strongTag(row[2])||strongTag(row[2])!==row[2]||m.has(row[0]))throw Error('云端文件目录索引项无效');
      m.set(row[0],{h:row[1],etag:row[2]});
    }
    if(state.revision!==null&&!HEX.test(state.revision))throw Error('云端文件目录版本无效');
    const valid=x=>Array.isArray(x)&&x.length===2&&mirrorPathOK(x[0])&&(x[1]===null||HEX.test(x[1]));
    if(state.pending!==null){
      if(state.v===1&&!valid(state.pending))throw Error('云端文件目录恢复点无效');
      if(state.v===2&&(!Array.isArray(state.pending)||!state.pending.every(valid)||new Set(state.pending.map(x=>x[0])).size!==state.pending.length))throw Error('云端文件目录批量恢复点无效');
    }
    return m;
  }
  async update(files,blob,revision,verify=false){
    const target=new Map(), seen=new Set();
    for(const f of files.values()){
      if(!f.alive)continue;
      const folder=relDir(f.path);
      if(folder!==null){
        if(!dirOK(folder,this.configDir)||f.id!==await stableID(f.path))continue;
        if(f.hash!==await hash(enc('')))throw Error('目录标记内容不正确：'+folder);
      }else if(!allowed(f.path,this.configDir,[]))continue;
      const p=checkedPath(folder!==null?folder+'/':f.path), k=keyPath(folder??p);
      if(seen.has(k))throw Error('两个文件在 云端文件目录里会同名，未更新目录：'+p);
      if(!HEX.test(f.hash))throw Error('镜像正文哈希无效');
      seen.add(k);target.set(p,f.hash);
    }
    if(this.r.protocol===3)return this.updateBatched(target,blob,revision,verify);
    const saved=await this.json(this.indexName());
    const state=saved?.value??structuredClone(BLANK);
    const entries=this.validateIndex(state);
    state.revision=null;
    let etag=saved?.etag;
    const record=async pending=>{
      state.rows=[...entries].map(([path,v])=>[path,v.h,v.etag]);state.pending=pending;
      etag=await this.set(INDEX,state,etag);
    };
    const visible=(await this.r.list(VIEW)).filter(key=>!key.startsWith(META_PREFIX));
    for(const k of visible){
      const path=k.slice(VIEW.length);
      if(!entries.has(path)&&state.pending?.[0]!==path)throw Error('存储桶根目录有非插件管理的对象，未覆盖：'+path);
    }
    if(!saved)await record(null);
    if(state.pending){
      const [path,h]=state.pending, current=await this.r.req('HEAD',VIEW+checkedPath(path));
      if(current.status===404){
        entries.delete(path);
      }else{
        this.r.status(current,'核对未完成的镜像操作');
        const e=await this.currentTag(VIEW+path,current,'核对未完成的镜像操作'), previous=entries.get(path);
        if(previous?.etag!==e){
          if(!h)throw Error('未完成删除的镜像对象已被修改，未继续');
          const actual=await this.r.req('GET',VIEW+path,null,undefined,{'if-match':e});
          this.r.status(actual,'复核镜像正文');
          if((tag(actual)&&tag(actual)!==e)||await hash(actual.bytes)!==h)throw Error('镜像路径包含外部修改，未覆盖：'+path);
          entries.set(path,{h,etag:e});
        }
      }
      await record(null);
    }
    let written=0,removed=0;
    const visibleSet=new Set(visible);
    // Create or update before removing old path copies. Neither view operation
    // reads, changes, or deletes the journal or content-addressed originals.
    for(const [path,h] of target){
      const known=entries.get(path);
      if(!verify&&known?.h===h&&visibleSet.has(VIEW+path))continue;
      const key=VIEW+path;
      const head=await this.r.req('HEAD',key);
      if(head.status!==404){
        this.r.status(head,'核对镜像文件');
        if(!known||await this.currentTag(key,head,'核对镜像文件')!==known.etag)throw Error('云端文件目录文件被外部修改，未覆盖：'+path);
        if(known.h===h)continue;
      }
      const body=await blob(h);
      if(await hash(body)!==h)throw Error('镜像正文校验失败：'+path);
      await record([path,h]);
      const reply=await this.r.req('PUT',key,null,body,{...condition(head.status===404?null:known.etag),'content-type':type(path)});
      this.r.status(reply,'写入 云端文件目录文件',[200,201,204]);
      entries.set(path,{h,etag:tag(reply)??await this.verifyVersion(key,body,'写入 云端文件目录文件 '+path)});await record(null);written++;
    }
    for(const [path,known] of [...entries]){
      if(target.has(path))continue;
      const key=VIEW+checkedPath(path), head=await this.r.req('HEAD',key);
      if(head.status!==404){
        this.r.status(head,'核对待移除的镜像文件');
        if(await this.currentTag(key,head,'核对待移除的镜像文件')!==known.etag)throw Error('云端文件目录文件被外部修改，未移除：'+path);
        await record([path,null]);
        const reply=await this.r.req('DELETE',key);
        this.r.status(reply,'移除旧路径的镜像副本',[200,204,404]);removed++;
      }
      entries.delete(path);await record(null);
    }
    state.revision=revision;await record(null);
    return {written,removed};
  }
  async updateBatched(target,blob,revision,verify){
    const saved=await this.json(INDEX_BATCH);
    const state=saved?.value??{v:2,rows:[],pending:null,revision:null};
    const entries=this.validateIndex(state);
    const recovering=new Map(state.pending??[]);
    let etag=saved?.etag;
    const record=async (pending,version)=>{
      const rows=[...entries].map(([p,val])=>[p,val.h,val.etag]);
      etag=await this.set(INDEX_BATCH,{v:2,rows,pending,revision:version},etag);
    };
    const visible=new Set((await this.r.list('')).filter(k=>!k.startsWith(META_PREFIX)));
    for(const key of visible)if(!entries.has(key)&&!recovering.has(key))throw Error('存储桶根目录有非插件管理的对象，未覆盖：'+key);
    // Adopt only results that match the persisted intent. Don't overwrite
    // third-party modifications when resuming a partially applied batch.
    for(const [key,h] of recovering){
      const head=await this.r.req('HEAD',checkedPath(key));
      if(head.status===404){entries.delete(key);visible.delete(key);continue;}
      this.r.status(head,'核对上一轮的镜像操作');
      const current=await this.currentTag(key,head,'核对上一轮的镜像操作');
      if(current===entries.get(key)?.etag)continue;
      if(h===null)throw Error('待移除镜像有外部修改，未继续：'+key);
      const got=await this.r.req('GET',key,null,undefined,{'if-match':current});
      this.r.status(got,'验证已写入的镜像正文');
      if((tag(got)&&tag(got)!==current)||await hash(got.bytes)!==h)throw Error('镜像内容不符合上次写入意图：'+key);
      entries.set(key,{h,etag:current});
    }
    const actions=[];
    for(const [key,h] of target){
      const prior=entries.get(key);
      if(!verify&&prior?.h===h&&visible.has(key))continue;
      const head=await this.r.req('HEAD',checkedPath(key));
      let prev=null;
      if(head.status!==404){
        this.r.status(head,'核对 云端展示对象');
        prev=await this.currentTag(key,head,'核对 云端展示对象');
        if(!prior||prev!==prior.etag)throw Error('云端文件目录文件被外部修改，未覆盖：'+key);
        if(prior.h===h)continue;
      }
      actions.push({key,h,prev});
    }
    for(const [key,prior] of [...entries]){
      if(target.has(key))continue;
      const head=await this.r.req('HEAD',checkedPath(key));
      if(head.status===404){entries.delete(key);continue;}
      this.r.status(head,'核对待移除的展示对象');
      const prev=await this.currentTag(key,head,'核对待移除的展示对象');
      if(prev!==prior.etag)throw Error('云端文件目录文件被外部修改，未移除：'+key);
      actions.push({key,h:null,prev});
    }
    if(actions.length)await record(actions.map(a=>[a.key,a.h]),null);
    let written=0,removed=0;
    for(const {key,h,prev} of actions){
      if(h!==null){
        const body=await blob(h);
        if(await hash(body)!==h)throw Error('镜像正文校验失败：'+key);
        const r=await this.r.req('PUT',key,null,body,{...condition(prev),'content-type':type(key)});
        this.r.status(r,'写入 云端展示文件',[200,201,204]);
        entries.set(key,{h,etag:tag(r)??await this.verifyVersion(key,body,'核对已写的展示文件 '+key)});
        written++;
      }else{
        const latest=await this.r.req('HEAD',key);
        if(latest.status!==404){
          this.r.status(latest,'核对待删除的镜像副本');
          if(await this.currentTag(key,latest,'核对待删除的镜像副本')!==prev)throw Error('云端文件目录文件被外部修改，未移除：'+key);
          const r=await this.r.req('DELETE',key);
          this.r.status(r,'移除旧路径的镜像副本',[200,204,404]);
          removed++;
        }
        entries.delete(key);
      }
    }
    await record(null,revision);
    return {written,removed};
  }

}
