import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DOMParser} from '@xmldom/xmldom';
import {strongTag} from '../mirror.mjs';
import {FORMAT_KEY,FORMAT_MARK,META_PREFIX,suggestBucket,removeDesktopEmpty} from '../layout.mjs';
import {READ_OP_CONCURRENCY} from '../remote.mjs';
import {VaultBoundary} from '../boundary.mjs';
import {enc,raw,hash,allowed,validPath,materialize,LOCAL_LOG} from '../engine.mjs';
globalThis.DOMParser=DOMParser;
class DesktopAdapter{}
class F{constructor(path){this.path=path;}}
class D extends F{}
class N{static all=[];constructor(s){this.s=s;this.messages=[s];this.css=[];this.containerEl={classList:{add:c=>this.css.push(c)}};this.messageEl={classList:{add:c=>this.css.push(c)}};N.all.push(this);}setMessage(s){this.s=s;this.messages.push(s);}hide(){this.hidden=true;}}
class MockNode{
  constructor(tag='root',text=''){this.tag=tag;this.text=text;this.children=[];}
  createEl(tag,opt){const node=new MockNode(tag,opt?.text);this.children.push(node);return node;}
  setText(t){this.text=t;}
  empty(){this.children=[];this.settings=[];}
  flatten(){return [this.text,...this.children.flatMap(c=>c.flatten())];}
}
class Modal{
  static all=[];
  constructor(){Modal.all.push(this);this.titleEl=new MockNode();this.contentEl=new MockNode();}
  open(){this.onOpen?.();}
}
class Suggest extends Modal{setPlaceholder(){}}
class Plugin{
  async loadData(){return structuredClone(this.stored);}
  async saveData(d){this.stored=structuredClone(d);}
  addCommand(c){this.commands[c.id]=c;}
  registerEvent(){}
  addSettingTab(tab){this.settingsTab=tab;}
  addRibbonIcon(){}
  registerDomEvent(node,evt,fn){node.events[evt]=fn;}
  addStatusBarItem(){return this.barStub={text:'',attrs:{},events:{},classList:{add(){}},setText(v){this.text=v;},setAttribute(k,v){this.attrs[k]=v;}};}
}
const dec=new TextDecoder();
const xmlEscape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
class MockSetting {
  constructor(root){this.root=root;(root.settings??=[]).push(this);}
  setName(name){this.name=name;return this;}
  setDesc(desc){this.desc=desc;return this;}
  input(kind,fn){
    const t={inputEl:{},setValue(v){this.value=v;return this;},setPlaceholder(){return this;},setDisabled(){return this;},setButtonText(v){this.text=v;return this;},addOptions(v){this.options=v;return this;},onChange(f){this.change=f;return this;},onClick(f){this.click=f;return this;}};
    (this.widgets??=[]).push(t);t.kind=kind;fn(t);return this;
  }
  addText(fn){return this.input('text',fn);}
  addToggle(fn){return this.input('toggle',fn);}
  addDropdown(fn){return this.input('dropdown',fn);}
  addButton(fn){return this.input('button',fn);}
}
const ob={Plugin,PluginSettingTab:class{constructor(){this.containerEl=new MockNode();}},Setting:MockSetting,Notice:N,Modal,FuzzySuggestModal:Suggest,TFile:F,TFolder:D,FileSystemAdapter:DesktopAdapter,Platform:{isMobile:false,isDesktopApp:true},requestUrl:x=>server.handle(x)};
let server;
const original=Module._load;
const require=createRequire(import.meta.url);
let Built;
const editorOpens=[];
let fixtureNative;
try{Module._load=function(k,...args){return k==='obsidian'?ob:k==='electron'?{shell:{openPath:async file=>{editorOpens.push(file);return '';}}}:original.call(this,k,...args);}; Built=require(process.env.SYNC_PLUGIN_BUNDLE||'../main.js').default;}finally{Module._load=original;}
Module._load=function(k,...args){return k==='electron'?{shell:{openPath:async file=>{editorOpens.push(file);return '';}}}:k==='node:fs/promises'&&fixtureNative?fixtureNative:original.call(this,k,...args);};
function fakeS3(){
  const objects=new Map();let failSuffix='',failOnce=false;
  const listPaths=[], requests=[];
  return {objects,listPaths,requests,fail(suffix){failSuffix=suffix;failOnce=true;},handle:async req=>{
    const url=new URL(req.url);
    assert.equal(url.hostname,'s3.test');
    assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 Credential=TEST\//);
    assert.match(req.headers['x-amz-date'],/^\d{8}T\d{6}Z$/);
    assert.match(url.pathname,/^\/bucket\//);
    const key=decodeURIComponent(url.pathname.slice('/bucket/'.length));
    requests.push({key,method:req.method});
    const resp=(status,data=enc(''),headers={})=>({status,arrayBuffer:raw(data),headers});
    const old=objects.get(key), oldTag=old?String.fromCharCode(34)+(await hash(old)).slice(0,32)+String.fromCharCode(34):null;
    if(failOnce && (!failSuffix||key.includes(failSuffix)) && req.method==='PUT'){failOnce=false;return resp(503);}
    if(req.method==='PUT'){
      assert.ok(req.headers['if-none-match']==='*'||req.headers['if-match']);
      assert.equal(req.headers['x-amz-content-sha256'],await hash(req.body));
      const latest=objects.get(key);
      const latestTag=latest?'"'+(await hash(latest)).slice(0,32)+'"':null;
      const bytes=new Uint8Array(req.body), nextTag='"'+(await hash(bytes)).slice(0,32)+'"';
      if(objects.get(key)!==latest || (latest&&req.headers['if-none-match']==='*')||(req.headers['if-match']&&req.headers['if-match']!==latestTag))return resp(412);
      objects.set(key,bytes);return resp(200,enc(''),{ETag:nextTag});
    }
    if(url.searchParams.has('list-type')){
      const p=url.searchParams.get('prefix'), start=Number(url.searchParams.get('continuation-token')||0);
      listPaths.push(p);
      const entries=[...objects.keys()].filter(x=>x.startsWith(p)).sort();
      const n=Number(url.searchParams.get('max-keys')||2), more=start+n<entries.length;
      return resp(200,enc('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>'+more+'</IsTruncated>'+
        (more?'<NextContinuationToken>'+(start+n)+'</NextContinuationToken>':'')+(await Promise.all(entries.slice(start,start+n).map(async k=>'<Contents><Key>'+xmlEscape(k)+'</Key><ETag>&quot;'+(await hash(objects.get(k))).slice(0,32)+'&quot;</ETag></Contents>'))).join('')+'</ListBucketResult>'));
    }
    if(req.method==='DELETE'){objects.delete(key);return resp(204);}
    if(old){if(req.headers['if-match']&&req.headers['if-match']!==oldTag)return resp(412);return resp(200,req.method==='HEAD'?enc(''):old,{etag:oldTag});}
    return resp(404);
  }};
}
async function device(seed={},stored,{store=new Map(),root='/test/vault',credentialsReads=[],configDir='.obsidian',initialFolders=[],vaultName=''}={}){
  const stamps=new Map();let tick=1;
  class Disk extends Map {
    set(k,v){stamps.set(k,++tick);return super.set(k,v);}
    delete(k){stamps.delete(k);return super.delete(k);}
  }
  const data=new Disk(Object.entries(seed).map(([k,v])=>[k,typeof v==='string'?enc(v):v]));
  const reads=[];let opened;
  const leaves=[];const links=new Set();
  const folders=new Set([configDir,configDir+'/plugins',configDir+'/plugins/s3-journal-sync','',...initialFolders]);
  for(const k of [...data.keys(),...folders]){
    const parts=k.split('/');parts.pop();
    while(parts.length){folders.add(parts.join('/'));parts.pop();}
  }
  const trash=new Map(), callbacks={};
  const stat=async p=>data.has(p)?{type:'file',size:data.get(p).byteLength,mtime:stamps.get(p),ctime:stamps.get(p)}:folders.has(p)?{type:'folder'}:null;
  const read=async p=>{if(!data.has(p))throw Error('not found: '+p);reads.push(p);return raw(data.get(p));};
  const send=(evt,f,old)=>callbacks[evt]?.forEach(fn=>fn(f,old));
  const adapter=Object.assign(new DesktopAdapter(),{
    getBasePath:()=>root,stat,exists:async p=>!!await stat(p),readBinary:read,
    async write(p,b){data.set(p,enc(b));},
    async writeBinary(p,b){data.set(p,new Uint8Array(b));},
    async mkdir(p){folders.add(p);},
    async rmdir(p,recursive){
      assert.equal(recursive,false);
      if([...data.keys(),...folders].some(k=>k.startsWith(p+'/')))throw Error('ENOTEMPTY');
      folders.delete(p);send('delete',new D(p));
    },
    async rename(a,b){data.set(b,data.get(a));data.delete(a);},
    async trashLocal(p){trash.set(p,data.get(p));data.delete(p);},
    async list(p){return {files:[...data.keys()].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/')),folders:[...folders].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/'))};}
  });
  const vault={
    configDir,adapter,getName:()=>vaultName,
    getAllLoadedFiles(){return [...folders].map(p=>new D(p)).concat(this.getFiles());},
    on(evt,fn){(callbacks[evt]??=[]).push(fn);},
    getFiles(){return [...data.keys()].filter(p=>!p.startsWith('.')).map(p=>new F(p));},
    getAbstractFileByPath(p){return data.has(p)?new F(p):folders.has(p)?new D(p):null;},
    async readBinary(f){return read(f.path);},
    async createFolder(p){folders.add(p);send('create',new D(p));},
    async createBinary(p,b){if(data.has(p))throw Error('exists');data.set(p,new Uint8Array(b));send('create',new F(p));},
    async modifyBinary(f,b){data.set(f.path,new Uint8Array(b));send('modify',f);},
    async rename(f,p){
      const old=f.path;
      if(f instanceof D){
        for(const k of [...data.keys()])if(k.startsWith(old+'/'))await adapter.rename(k,p+k.slice(old.length));
        for(const k of [...folders])if(k===old||k.startsWith(old+'/')){folders.delete(k);folders.add(p+k.slice(old.length));}
      }else await adapter.rename(old,p);
      f.path=p;send('rename',f,old);
    },
    async trash(f){
      if(f instanceof D){
        for(const k of [...data.keys()])if(k.startsWith(f.path+'/'))await adapter.trashLocal(k);
        for(const k of [...folders])if(k===f.path||k.startsWith(f.path+'/'))folders.delete(k);
      }else await adapter.trashLocal(f.path);
      send('delete',f);
    }
  };
  const p=new Built();Object.assign(p,{stored,commands:{},app:{vault,workspace:{getLeaf:()=>({openFile:async f=>{opened=f.path;}}),getLeavesOfType:()=>leaves},loadLocalStorage:k=>store.get(k),saveLocalStorage:(k,v)=>store.set(k,v),secretStorage:{getSecret:k=>{credentialsReads.push(k);return k.endsWith('-access')?'TEST':k.endsWith('-secret')?'test-only-secret':null;}}},manifest:{dir:configDir+'/plugins/s3-journal-sync'}});
  const realRoot=path.resolve(root);
  const rel=x=>path.relative(realRoot,x).split(path.sep).join('/');
  const statNative=async x=>{
    const k=rel(x);const s=await stat(k);
    if(!s&&!links.has(k))throw Object.assign(Error('no such path'),{code:'ENOENT'});
    return {isDirectory:()=>s?.type==='folder',isSymbolicLink:()=>links.has(k)};
  };
  fixtureNative={lstat:statNative,realpath:async x=>{await statNative(x);return x;},rmdir:x=>adapter.rmdir(rel(x),false)};
  try{await p.onload();}finally{fixtureNative=undefined;}

  Object.assign(p.state.config,{endpoint:'https://s3.test',bucket:vaultName?p.state.config.bucket:'bucket'});
  const sync=async()=>{const r=await p.remoteForSync();const plan=await p.plan(r,false);await p.apply(plan,r);await p.tail;return plan;};
  const at=async(ms,fn)=>{
    const old=Date.now;Date.now=()=>ms;
    try{await fn();await p.tail;}finally{Date.now=old;}
  };
  return {p,data,trash,sync,vault,adapter,store,leaves,links,credentialsReads,reads,folders,get opened(){return opened;},text:k=>data.has(k)?dec.decode(data.get(k)):undefined,
    set:(t,p,v)=>at(t,()=>data.has(p)?vault.modifyBinary(new F(p),raw(enc(v))):vault.createBinary(p,raw(enc(v)))),
    del:(t,p)=>at(t,()=>vault.trash(new F(p))),
    move:(t,a,b)=>at(t,()=>vault.rename(new F(a),b)),
    mkdir:(t,p)=>at(t,()=>vault.createFolder(p)),
    rmdir:(t,p)=>at(t,()=>vault.trash(new D(p))),
    moveDir:(t,a,b)=>at(t,()=>vault.rename(new D(a),b))
  };
}
const FUTURE=Date.now()+1000000;
test('via plugin: first preview writes neither S3 nor vault; initialization and attachment download',async()=>{
  server=fakeS3();const a=await device({'A.md':'first\n','figure.png':new Uint8Array([0,255,13]),'.obsidian/secret.json':'secret'});
  const checked=await a.p.plan(a.p.remote(),false);
  assert.equal(checked.pending.length,2);assert.equal(server.objects.size,0);assert.equal(a.p.state.bound,false);
  await a.sync();const b=await device();await b.sync();
  assert.equal(b.text('A.md'),'first\n');assert.deepEqual([...b.data.get('figure.png')],[0,255,13]);assert.equal(b.data.has('.obsidian/secret.json'),false);
});
test('earlier edit uploads later: deletion wins, original version still recoverable',async()=>{
  server=fakeS3();const a=await device({'A.md':'base\n'});await a.sync();const b=await device();await b.sync();
  await b.set(FUTURE+1,'A.md','offline edit\n');await a.del(FUTURE+2,'A.md');
  await a.sync();await b.sync();await a.sync();
  assert.equal(a.text('A.md'),undefined);assert.equal(b.text('A.md'),undefined);assert.ok(b.trash.has('A.md'));assert.equal(b.p.state.pending.length,0);
  await b.p.history();const list=Modal.all.at(-1).rows;
  assert.equal(list.length,2);
  const clock=Date.now;Date.now=()=>FUTURE+3;try{await b.p.restore(list[0]);}finally{Date.now=clock;}
  await b.sync();await a.sync();
  assert.equal(b.text('A.md'),'offline edit\n');assert.equal(a.text('A.md'),'offline edit\n');
});
test('later edit uploads earlier than deletion: later edit still wins',async()=>{
  server=fakeS3();const a=await device({'A.md':'base\n'});await a.sync();const b=await device();await b.sync();
  await a.del(FUTURE+1,'A.md');await b.set(FUTURE+2,'A.md','later edit\n');
  await b.sync();await a.sync();await b.sync();
  assert.equal(a.text('A.md'),'later edit\n');assert.equal(b.text('A.md'),'later edit\n');
});
test('late path edit follows identity and later of two moves wins',async()=>{
  server=fakeS3();const a=await device({'A.md':'base\n'});await a.sync();const b=await device();await b.sync();
  await a.move(FUTURE+1,'A.md','Dir1/A.md');await b.set(FUTURE+2,'A.md','phone\n');await b.move(FUTURE+3,'A.md','Dir2/A.md');
  await b.sync();await a.sync();await b.sync();
  for(const d of [a,b]){assert.equal(d.text('Dir2/A.md'),'phone\n');assert.equal(d.text('A.md'),undefined);assert.equal(d.text('Dir1/A.md'),undefined);}
  const fresh=await device({'A.md':'base\n'});await assert.rejects(fresh.sync(),/未登记/);assert.equal(fresh.text('A.md'),'base\n');
});
test('Markdown preserves non-conflicting sections and later conflicting hunk; both originals retained',async()=>{
  server=fakeS3();const base='one\nseparator\ntwo\nspacer\nthree\n';
  const a=await device({'A.md':base});await a.sync();const b=await device();await b.sync();
  await a.set(FUTURE+1,'A.md','early one\nseparator\nearly two\nspacer\nthree\n');
  await b.set(FUTURE+2,'A.md','one\nseparator\nlater two\nspacer\nlater three\n');
  await b.sync();await a.sync();await b.sync();
  assert.equal(a.text('A.md'),'early one\nseparator\nlater two\nspacer\nlater three\n');
  assert.equal(a.text('A.md'),b.text('A.md'));
  await b.p.history();assert.equal(Modal.all.at(-1).rows.length,3);
  assert.equal(server.listPaths.filter(x=>x.endsWith('ops/')).length,0);
});
test('interrupted operation publication retries without duplication or note loss',async()=>{
  server=fakeS3();const a=await device({'A.md':'draft'});server.fail('/ops/');
  await assert.rejects(a.sync(),/503/);assert.equal(a.text('A.md'),'draft');assert.equal(a.p.state.pending.length,1);
  await a.sync();await a.sync();assert.equal([...server.objects.keys()].filter(k=>k.includes('/ops/')).length,1);
  const b=await device();await b.sync();assert.equal(b.text('A.md'),'draft');
});
test('S3 history unexpectedly missing stops sync; direct second-device missing file does not delete cloud',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.sync();const b=await device();await b.sync();
  b.data.delete('A.md');await b.sync();assert.equal(b.text('A.md'),'base');
  const key=[...server.objects.keys()].find(k=>k.includes('/ops/'));server.objects.delete(key);
  await b.p.commands['deep-sync'].callback();assert.match(b.p.state.logs[0].error,/日志缺失/);assert.equal(b.text('A.md'),'base');
});
test('existing different file at target blocks remote move without overwrite',async()=>{
  server=fakeS3();const a=await device({'A.md':'source'});await a.sync();const b=await device();await b.sync();
  await a.move(FUTURE+1,'A.md','B.md');await a.sync();b.data.set('B.md',enc('different'));
  await assert.rejects(b.sync(),/未覆盖/);assert.equal(b.text('A.md'),'source');assert.equal(b.text('B.md'),'different');
});
test('configuration allow list excludes plugin credentials and prevents traversal',()=>{
  assert.equal(allowed('.obsidian/bookmarks.json','.obsidian',[]),false);
  assert.equal(allowed('.obsidian/bookmarks.json','.obsidian',['bookmarks']),true);
  assert.equal(allowed('.obsidian/plugins/keys/data.json','.obsidian',['bookmarks','themes','snippets']),false);
  assert.equal(allowed('.obsidian/workspace.json','.obsidian',['bookmarks','themes','snippets']),false);
  assert.equal(validPath('../escape'),false);assert.equal(validPath('A\\escape'),false);
  assert.equal(validPath('A/con.txt'),false);assert.equal(validPath('A/a b.md'),true);
});
test('remote prefix with unrelated existing objects is never initialized',async()=>{
  server=fakeS3();server.objects.set('测试-v1/not-ours.md',enc('untouched'));
  const a=await device({'A.md':'base'});await assert.rejects(a.sync(),/桶非空/);assert.equal(server.objects.size,1);
});
test('untouched offline device cannot resurrect a deletion; repeated sync has no duplicate operation',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.sync();const b=await device();await b.sync();
  await a.del(FUTURE+1,'A.md');await a.sync();await b.sync();await b.sync();
  assert.equal(b.text('A.md'),undefined);assert.ok(b.trash.has('A.md'));
  const ops=[...server.objects.keys()].filter(k=>k.includes('/ops/')).map(k=>JSON.parse(dec.decode(server.objects.get(k))));
  assert.deepEqual(ops.map(o=>o.kind).sort(),['delete','edit']);
});
test('second first-device plan detects concurrent initialization',async()=>{
  server=fakeS3();const a=await device({'A.md':'a'}),b=await device({'B.md':'b'});
  const ra=await a.p.remoteForSync(),rb=await b.p.remoteForSync(), pa=await a.p.plan(ra,false),pb=await b.p.plan(rb,false);
  await a.p.apply(pa,ra);
  await assert.rejects(b.p.apply(pb,rb),/另一台设备刚初始化/);
  assert.equal(b.p.state.bound,false);assert.equal(b.text('B.md'),'b');
  await b.sync();assert.equal(b.text('A.md'),'a');assert.equal(b.text('B.md'),'b');
});
test('manual sync has no confirmation; read-only status and local history file',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});
  assert.match(a.p.barStub.text,/未同步/);
  const modals=Modal.all.length;
  await a.p.commands.sync.callback();
  assert.equal(Modal.all.length,modals);assert.equal(a.p.state.bound,true);
  assert.match(N.all.at(-1).s,/^同步完成/);assert.ok(N.all.at(-1).css.includes('journal-sync-notice'));assert.match(a.p.barStub.text,/上次成功/);
  assert.deepEqual(N.all.at(-1).messages,['正在同步…','同步完成：1 项有变更']);
  assert.equal(a.p.barStub.events.click,undefined);
  assert.equal(a.p.barStub.events.keydown,undefined);
  assert.equal(a.p.barStub.tabIndex,undefined);
  await a.p.queue(()=>a.p.openLogs());
  const opened=editorOpens.at(-1);
  assert.ok(opened.startsWith(os.tmpdir()+path.sep));
  assert.equal(path.basename(opened),'同步历史.txt');
  assert.equal(a.text(LOCAL_LOG),undefined);
  const log=await fs.readFile(opened,'utf8');
  assert.match(log,/实际上传正文 1 份/);
  assert.match(log,/本地检查与计划/);
  assert.doesNotMatch(log,/test-only-secret/);
  await a.p.sync(false);
  assert.equal([...server.objects.keys()].some(k=>k.includes('同步历史')),false);
  assert.equal(a.p.state.logs[0].result,'success');
  assert.equal(a.p.state.logs[1].uploaded,1);
  assert.ok(a.p.state.logs[1].rows.some(s=>s.includes('A.md')));
});
test('successful preview uses only the preview dialog; failed preview still notifies',async()=>{
  server=fakeS3();const a=await device({'A.md':'new'});
  const before=N.all.length;
  await a.p.commands.preview.callback();
  assert.equal(Modal.all.at(-1).titleEl.text,'同步预览');
  assert.equal(a.p.state.logs[0].result,'preview');
  assert.equal(N.all.length,before);
  server.objects.set('other.md',enc('unmanaged'));
  await a.p.commands.preview.callback();
  assert.equal(N.all.length,before+1);
  assert.match(N.all.at(-1).s,/^预览失败：.*桶非空/);
  assert.equal(server.objects.size,1);
});
test('unpublished edit survives restart with its original operation time',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.sync();
  await a.set(FUTURE+42,'A.md','pending');
  const restarted=await device(Object.fromEntries(a.data),a.p.stored,{store:a.store});
  assert.equal(restarted.p.state.pending[0].at,FUTURE+42);
  await restarted.sync();
  const b=await device();await b.sync();assert.equal(b.text('A.md'),'pending');
});
test('read-only connection test does one list, no GET object, no PUT, no binding',async()=>{
  server=fakeS3();const a=await device();await a.p.testConnection();
  assert.deepEqual(server.requests,[{key:'',method:'GET'}]);
  assert.equal(a.p.state.bound,false);
  assert.match(N.all.at(-1).s,/连接成功.*空桶.*未验证写入权限/);
  assert.deepEqual(N.all.at(-1).css,['journal-sync-notice','journal-sync-notice-message']);
});
test('connection test explains an unrecognized nonempty bucket and does not touch any object',async()=>{
  server=fakeS3();server.objects.set('已有资料/手记.md',enc('stay'));
  const a=await device({'本地.md':'local'});await a.p.testConnection();
  assert.match(N.all.at(-1).s,/连接成功.*暂不能同步.*桶非空.*不会导入、覆盖或删除/);
  assert.equal(dec.decode(server.objects.get('已有资料/手记.md')),'stay');
  assert.equal(server.objects.size,1);assert.equal(a.p.state.bound,false);
  assert.ok(server.requests.every(x=>x.method==='GET'));
  assert.equal(server.requests.filter(x=>x.key==='').length,1);
});
test('connection test recognizes an existing journal, and warns if the bound head is lost',async()=>{
  server=fakeS3();const a=await device({'A.md':'hello'});await a.p.sync(false);
  const b=await device();let start=server.requests.length;
  await b.p.testConnection();
  assert.match(N.all.at(-1).s,/已识别此插件的同步记录，可加入同步/);
  assert.equal(b.p.state.bound,false);
  assert.ok(server.requests.slice(start).every(x=>x.method==='GET'));
  server.objects.delete(META_PREFIX+'head-v3.json');
  start=server.requests.length;
  await a.p.testConnection();
  assert.match(N.all.at(-1).s,/暂不能同步.*已绑定的桶缺少远端索引/);
  assert.ok(server.requests.slice(start).every(x=>x.method==='GET'));
  assert.equal(a.p.state.bound,true);
});
test('edits reverted before syncing produce no new operation and no body upload',async()=>{
  server=fakeS3();const a=await device({'A.md':'hello world'});await a.p.sync(false);
  await a.set(FUTURE+1,'A.md','helloworld');await a.set(FUTURE+2,'A.md','hello world');
  const start=server.requests.length;
  assert.equal(a.p.state.pending.length,2);
  await a.p.sync(false);
  assert.equal(a.p.state.pending.length,0);
  assert.equal(server.requests.slice(start).some(r=>r.method==='PUT'),false);
  assert.equal(a.p.state.logs[0].uploaded,0);
  assert.equal(a.p.state.logs[0].skipped,1);
  assert.match(a.p.state.logs[0].rows.join(' '),/改回原样/);
});
test('restore a body previously synchronized: publish only version reference, no body PUT',async()=>{
  server=fakeS3();const a=await device({'A.md':'hello world'});await a.p.sync(false);
  await a.set(FUTURE+1,'A.md','helloworld');await a.p.sync(false);
  await a.set(FUTURE+2,'A.md','hello world');
  const start=server.requests.length;
  await a.p.sync(false);
  assert.equal(server.requests.slice(start).filter(r=>r.method==='PUT'&&r.key.includes('/blobs/')).length,0);
  assert.equal(server.requests.slice(start).filter(r=>r.method==='PUT'&&r.key.includes('/ops/')).length,1);
  assert.equal(a.p.state.logs[0].uploaded,0);assert.ok(a.p.state.logs[0].referenced>=1);
  const b=await device();await b.p.sync(false);assert.equal(b.text('A.md'),'hello world');
});
test('same bytes in a modify event produce no pending edit, no PUT, and no content GET',async()=>{
  server=fakeS3();const a=await device({'A.md':'hello world'});await a.p.sync(false);
  await a.set(FUTURE+1,'A.md','hello world');
  assert.equal(a.p.state.pending.length,0);
  const start=server.requests.length;
  await a.p.sync(false);
  assert.ok(server.requests.slice(start).every(r=>r.method!=='PUT'&&!r.key.includes('/blobs/')));
});
test('copying v2 plugin data into another vault gives blank connection and cannot touch old secrets or S3',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.p.sync(false);
  const moved=await device({},a.p.stored,{root:'/another/vault',store:a.store});
  assert.notEqual(moved.p.state.device,a.p.state.device);
  assert.equal(moved.p.state.bound,false);
  assert.deepEqual(moved.credentialsReads,[]);
  moved.p.state.config.endpoint='';moved.p.state.config.bucket='';
  const start=server.requests.length;
  await moved.p.sync(false);
  assert.equal(server.requests.length,start);
  assert.ok(moved.credentialsReads.every(k=>!k.includes(a.p.state.device)));
  assert.equal(moved.p.state.logs[0].result,'failed');
});
test('v1 settings are never silently loaded; upgrade preserves v1 JSON separately',async()=>{
  server=fakeS3();
  const old={v:1,device:crypto.randomUUID(),config:{endpoint:'https://private-fake.test',prefix:'original'},pending:[{op:'legacy'}],bound:true};
  const a=await device({},old);
  assert.equal(a.p.state.bound,false);assert.notEqual(a.p.state.device,old.device);
  assert.deepEqual(a.credentialsReads,[]);
  await a.p.save();
  assert.deepEqual(JSON.parse(a.text('.obsidian/plugins/s3-journal-sync/previous-v1-data.json')),old);
});
test('large delete is blocked before writes, without confirmation, and prior success remains visible',async()=>{
  server=fakeS3();
  const a=await device(Object.fromEntries(Array.from({length:10},(_,i)=>['A'+i+'.md','test'])));
  a.p.state.config.deleteLimit=9; // exercise a user's explicitly configured lower limit
  await a.p.sync(false);const last=a.p.state.lastSuccess;
  for(let i=0;i<10;i++)await a.del(FUTURE+i,'A'+i+'.md');
  const start=server.requests.length,modal=Modal.all.length;
  await a.p.sync(false);
  assert.equal(server.requests.slice(start).filter(r=>r.method==='PUT').length,0);
  assert.equal(Modal.all.length,modal);assert.equal(a.p.state.logs[0].result,'blocked');
  assert.equal(a.p.state.lastSuccess,last);assert.match(a.p.barStub.text,/同步失败/);
  await a.p.sync(true);assert.equal(Modal.all.length,modal+1);
  assert.equal(a.p.state.logs[0].result,'preview');assert.equal(a.p.state.lastSuccess,last);
});
test('lost publish response preserves pending operation, so it cannot be coalesced with a later reversal',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.p.sync(false);
  await a.set(FUTURE+1,'A.md','changed');
  const handle=server.handle;let fail=true;
  server.handle=async req=>{const r=await handle(req);if(fail&&req.method==='PUT'&&req.url.includes('/ops/')){fail=false;throw Error('response lost');}return r;};
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'failed');assert.equal(a.p.state.pending.length,1);
  const saved=a.p.state.pending[0];
  assert.equal(a.p.state.attempted[saved.id],true);
  await a.set(FUTURE+2,'A.md','base');await a.p.sync(false);
  assert.equal(a.p.state.pending.length,0);
  assert.equal([...server.objects.keys()].filter(k=>k.includes('/ops/')).length,3);
  const b=await device();await b.p.sync(false);assert.equal(b.text('A.md'),'base');
});
test('connection failure logs only a safe hint, not a server error body or secret values',async()=>{
  server=fakeS3();
  server.handle=async()=>({status:403,arrayBuffer:raw(enc('<Error><Code>SignatureDoesNotMatch</Code><Message>secret-value and untrusted info</Message></Error>'))});
  const a=await device();await a.p.testConnection();
  assert.match(N.all.at(-1).s,/签名无效/);assert.doesNotMatch(N.all.at(-1).s,/secret-value|untrusted info/);
});
test('bucket mirror exposes real names, keeps content journal separate; move/delete update only active view',async()=>{
  server=fakeS3();const a=await device({'技术/网络.md':'正文\n','图片.png':new Uint8Array([0,255,12])});
  assert.equal(a.p.state.config.region,'auto');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success');
  assert.equal(dec.decode(server.objects.get('技术/网络.md')),'正文\n');
  assert.deepEqual([...server.objects.get('图片.png')],[0,255,12]);
  assert.ok(server.objects.has(META_PREFIX+'head-v3.json'));
  await a.move(FUTURE+1,'技术/网络.md','归档/网络.md');await a.del(FUTURE+2,'图片.png');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success');
  assert.deepEqual([...server.objects.keys()].filter(k=>!k.startsWith(META_PREFIX)),['技术/','归档/网络.md']);
  assert.equal([...server.objects.keys()].filter(k=>k.includes('/blobs/')).length,3);
  assert.ok(server.requests.filter(x=>x.method==='DELETE').every(x=>!x.key.startsWith(META_PREFIX)));
  const b=await device();await b.p.sync(false);assert.equal(b.text('归档/网络.md'),'正文\n');
});
test('new device refuses a legacy bucket and never writes into it',async()=>{
  server=fakeS3();
  server.objects.set('.obsidian-sync/format-v1.txt',enc('s3-journal-v1\n'));
  server.objects.set('vault/A.md',enc('legacy notes'));
  const a=await device({'A.md':'local notes'});await a.p.sync(false);
  assert.equal(a.p.state.bound,false);
  assert.match(a.p.state.logs[0].error,/桶非空/);
  assert.equal(dec.decode(server.objects.get('vault/A.md')),'legacy notes');
  assert.equal(server.objects.size,2);
  assert.ok(server.requests.every(x=>x.method==='GET'));
});
test('unowned nonempty root is preserved on first sync',async()=>{
  server=fakeS3();
  server.objects.set('existing.md',enc('other content'));
  const a=await device();await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'failed');assert.match(a.p.state.logs[0].error,/桶非空/);
  assert.ok(server.requests.every(x=>x.method==='GET'));
});
test('foreign mirror path and externally overwritten mirror are not destroyed by view updates',async()=>{
  server=fakeS3();const a=await device({'A.md':'core'});
  const r=await a.p.remoteForSync();const p=await a.p.plan(r,false);await a.p.apply(p,r);
  server.objects.set('foreign.md',enc('leave me'));await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'warning');assert.equal(dec.decode(server.objects.get('foreign.md')),'leave me');
  server.objects.delete('foreign.md');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success');assert.equal(dec.decode(server.objects.get('A.md')),'core');
  server.objects.set('A.md',enc('edited in console'));await a.del(FUTURE+1,'A.md');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'warning');assert.equal(dec.decode(server.objects.get('A.md')),'edited in console');
  const b=await device();await b.sync();assert.equal(b.text('A.md'),undefined);
});
test('failed mirror write retries from checkpoint without changing old journal data',async()=>{
  server=fakeS3();const a=await device({'A.md':'first'});await a.p.sync(false);
  await a.set(FUTURE+1,'A.md','second');
  const old=server.handle;let drop=true;
  server.handle=async req=>{const r=await old(req);if(drop&&req.method==='PUT'&&req.url.endsWith('/bucket/A.md')){drop=false;throw Error('reply lost');}return r;};
  await a.p.sync(false);assert.equal(a.p.state.logs[0].result,'warning');
  await a.p.sync(false);assert.equal(a.p.state.logs[0].result,'success');
  assert.equal(dec.decode(server.objects.get('A.md')),'second');
  assert.equal(server.requests.filter(x=>x.method==='PUT'&&x.key==='A.md').length,2);
});
test('settings has auto region and no configuration sync, prefix or path-style controls',async()=>{
  server=fakeS3();const a=await device();const tab=a.p.settingsTab;tab.display();
  const rows=tab.containerEl.settings;
  assert.equal(rows.find(r=>r.name==='区域').widgets[0].value,'auto');
  assert.equal(rows.some(r=>r.name.includes('前缀')||r.name.includes('寻址')),false);
  assert.equal(rows.flatMap(r=>r.widgets).filter(w=>w.kind==='toggle').length,0);
  assert.ok(rows.some(r=>r.widgets.some(w=>w.text==='同步历史')));
  assert.ok(rows.some(r=>r.name==='存储桶名称'));
  assert.match(rows.find(r=>r.name==='单轮删除上限').desc,/文件和文件夹.*99/);
});
test('when another device holds the mirror lock, main sync stays available with a clear warning',async()=>{
  server=fakeS3();const a=await device({'A.md':'first'});await a.p.sync(false);
  const key='.obsidian-sync/view-lock-v1.json';
  server.objects.set(key,enc(JSON.stringify({v:1,id:crypto.randomUUID(),busy:true})));
  await a.set(FUTURE+1,'A.md','second');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'warning');
  assert.match(a.p.state.logs[0].mirrorError,/另一台设备/);
  assert.equal(dec.decode(server.objects.get('A.md')),'first');
  const b=await device();await b.sync();assert.equal(b.text('A.md'),'second');
});
test('fast no-change run reads zero note bodies and replays zero files',async()=>{
  server=fakeS3();
  const a=await device(Object.fromEntries(Array.from({length:25},(_,i)=>['p'+i+'.md','sample line '+i])));
  await a.p.sync(false);a.reads.length=0;const start=server.requests.length;
  await a.p.sync(false);
  const run=a.p.state.logs[0];
  assert.equal(run.result,'success');assert.equal(run.cache.reads,0);assert.equal(run.cache.replayed,0);
  assert.equal(run.cache.remoteFetched,0);assert.equal(a.reads.filter(p=>p.endsWith('.md')).length,0);
  assert.ok(run.cache.hits>=25);assert.equal(run.cache.reused,25);
  assert.ok(server.requests.slice(start).every(x=>x.method==='GET'&&!x.key.includes('/blobs/')&&!x.key.includes('view-')));
  assert.ok(['local','remote','transfer','mirror','total'].every(k=>typeof run.ms[k]==='number'));
});
test('old-timestamp remote arrival replays only the affected file and still merges the right content',async()=>{
  server=fakeS3();const a=await device({'A.md':'one\nseparator\ntwo\n','B.md':'untouched'});
  await a.p.sync(false);const b=await device();await b.p.sync(false);await b.p.sync(false);
  await b.set(FUTURE+1,'A.md','from phone\nseparator\ntwo\n');
  await a.set(FUTURE+2,'A.md','one\nseparator\nfrom desktop\n');
  await a.p.sync(false);await b.p.sync(false);await a.p.sync(false);
  assert.equal(a.text('A.md'),'from phone\nseparator\nfrom desktop\n');
  const run=a.p.state.logs[0];
  assert.equal(run.cache.remoteFetched,1);assert.equal(run.cache.replayed,1);assert.equal(run.cache.reused,1);
  assert.equal(a.text('B.md'),'untouched');
});
test('full check catches a same-size change with unchanged stats and does not delete or overwrite',async()=>{
  server=fakeS3();const a=await device({'A.md':'one'});await a.p.sync(false);
  Map.prototype.set.call(a.data,'A.md',enc('two')); // simulate an external edit that spoofs metadata
  await a.p.sync(false);assert.equal(a.p.state.logs[0].result,'success');
  const start=server.requests.length;
  await a.p.commands['deep-sync'].callback();
  assert.equal(a.p.state.logs[0].result,'failed');assert.match(a.p.state.logs[0].error,/未登记的改动/);
  assert.equal(a.text('A.md'),'two');assert.ok(server.requests.slice(start).every(x=>x.method!=='PUT'&&x.method!=='DELETE'));
});
test('destructive local application verifies actual bytes even with a valid-looking cache fingerprint',async()=>{
  server=fakeS3();const a=await device({'A.md':'one'});await a.p.sync(false);const b=await device();await b.p.sync(false);await b.p.sync(false);
  Map.prototype.set.call(b.data,'A.md',enc('two'));
  await a.del(FUTURE+1,'A.md');await a.p.sync(false);
  await b.p.sync(false);assert.equal(b.p.state.logs[0].result,'failed');
  assert.match(b.p.state.logs[0].error,/执行前变了/);assert.equal(b.text('A.md'),'two');assert.equal(b.trash.has('A.md'),false);
});
test('timer settings expose 1/10/30 minutes, do not overlap, and a quiet run does not toast',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});
  const tab=a.p.settingsTab;tab.display();
  const select=tab.containerEl.settings.find(r=>r.name==='定时同步').widgets[0];
  assert.deepEqual(Object.keys(select.options),['0','1','10','30']);assert.equal(select.value,'0');
  await select.change('1');assert.notEqual(a.p.autoHandle,undefined);assert.equal(a.p.timerTick(),undefined); // no first sync by timer
  await a.p.sync(false);
  const noteCount=N.all.length, logCount=a.p.state.logs.length;
  const tick=a.p.timerTick();assert.ok(tick);assert.equal(a.p.timerTick(),undefined);
  await tick;
  assert.equal(a.p.state.logs.length,logCount+1);assert.equal(a.p.state.logs[0].source,'timer');
  assert.equal(N.all.length,noteCount);
  await select.change('30');assert.equal(a.p.state.config.autoMinutes,30);
  await select.change('0');assert.equal(a.p.autoHandle,undefined);
  a.p.onunload();
});
test('a user-edited history file is never overwritten, and stays excluded from sync',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.p.sync(false);
  await a.set(FUTURE+1,LOCAL_LOG,'my own notes');
  await a.p.openLogs();
  assert.equal(a.text(LOCAL_LOG),'my own notes');
  assert.ok(editorOpens.at(-1).startsWith(os.tmpdir()+path.sep));
  await a.p.sync(false);
  assert.ok(!a.p.state.logs[0].rows.some(r=>r.includes('同步历史.md')));
  assert.equal(allowed(LOCAL_LOG,'.obsidian'),false);
});

test('R2 mirror tolerates a PUT response without ETag by verifying HEAD and conditional GET',async()=>{
  server=fakeS3();const orig=server.handle;
  server.handle=async req=>{
    const r=await orig(req);
    if(req.method==='PUT'&&r.status===200)r.headers={};
    return r;
  };
  const a=await device({'A.md':'notes'});
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success',a.p.state.logs[0].mirrorError);
  assert.equal(dec.decode(server.objects.get('A.md')),'notes');
  assert.ok(server.requests.some(r=>r.key==='A.md'&&r.method==='HEAD'));
});
test('R2 mirror normalizes unquoted strong ETags in native Headers',async()=>{
  server=fakeS3();const orig=server.handle;
  server.handle=async req=>{
    const r=await orig(req);
    const h=r.headers.ETag??r.headers.etag;
    if(h)r.headers=new Headers({'ETag':h.slice(1,-1)});
    return r;
  };
  const a=await device({'A.md':'notes'});
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success',a.p.state.logs[0].mirrorError);
  await a.set(FUTURE+1,'A.md','changed');
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success',a.p.state.logs[0].mirrorError);
  assert.equal(dec.decode(server.objects.get('A.md')),'changed');
  assert.equal(strongTag('W/"abc"'),null);
  assert.equal(strongTag('"abc", "def"'),null);
  assert.equal(strongTag('abc-3'),'"abc-3"');
});
test('R2 mirror uses exact-key listed ETag if the transport strips every ETag header',async()=>{
  server=fakeS3();const orig=server.handle;
  server.handle=async req=>{const r=await orig(req);r.headers={};return r;};
  const a=await device({'A.md':'notes'});
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success',a.p.state.logs[0].mirrorError);
  await a.del(FUTURE+1,'A.md');await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'success',a.p.state.logs[0].mirrorError);
  assert.equal(server.objects.has('A.md'),false);
});
test('missing PUT ETag cannot adopt content changed by another client',async()=>{
  server=fakeS3();const orig=server.handle;
  server.handle=async req=>{
    const r=await orig(req);
    if(req.method==='PUT'&&r.status===200&&req.url.endsWith('/bucket/A.md')){
      server.objects.set('A.md',enc('external content'));
      r.headers={};
    }
    return r;
  };
  const a=await device({'A.md':'notes'});
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'warning');
  assert.match(a.p.state.logs[0].mirrorError,/对象内容与预期不一致/);
  assert.equal(dec.decode(server.objects.get('A.md')),'external content');
  assert.equal(a.text('A.md'),'notes');
  assert.equal([...server.objects.keys()].filter(k=>k.includes('/ops/')).length,1);
});
test('explicit directory unlock writes only the existing mirror lock, not any journal or note',async()=>{
  server=fakeS3();const a=await device({'A.md':'notes'});await a.p.sync(false);
  const lock='.obsidian-sync/view-lock-v1.json';
  server.objects.set(lock,enc(JSON.stringify({v:1,id:crypto.randomUUID(),busy:true})));
  const start=server.requests.length;
  assert.equal(await a.p.repairMirrorLock(),true);
  assert.equal(JSON.parse(dec.decode(server.objects.get(lock))).busy,false);
  assert.deepEqual(server.requests.slice(start).filter(x=>['PUT','DELETE'].includes(x.method)),[{key:lock,method:'PUT'}]);
  assert.equal(a.text('A.md'),'notes');assert.equal(dec.decode(server.objects.get('A.md')),'notes');
  assert.equal(await a.p.repairMirrorLock(),false);
});
test('conditional directory unlock refuses if somebody changed the lock after it was read',async()=>{
  server=fakeS3();const a=await device({'A.md':'notes'});await a.p.sync(false);
  const lock='.obsidian-sync/view-lock-v1.json', newID=crypto.randomUUID();
  server.objects.set(lock,enc(JSON.stringify({v:1,id:crypto.randomUUID(),busy:true})));
  const orig=server.handle;
  server.handle=async req=>{
    if(req.method==='PUT'&&req.url.endsWith('/view-lock-v1.json'))server.objects.set(lock,enc(JSON.stringify({v:1,id:newID,busy:true})));
    return orig(req);
  };
  await assert.rejects(a.p.repairMirrorLock(),/412/);
  assert.deepEqual(JSON.parse(dec.decode(server.objects.get(lock))),{v:1,id:newID,busy:true});
});

test('initial preview and later folder events sync empty directories to another device and R2',async()=>{
  server=fakeS3();
  const a=await device({},undefined,{initialFolders:['已有空目录']});
  const pp=await a.p.plan(await a.p.remoteForSync(),false);
  assert.ok(pp.lines.some(line=>line.includes('已有空目录')));
  assert.equal(server.objects.size,0);
  await a.p.sync(false);
  await a.mkdir(FUTURE+1,'A 空目录');await a.mkdir(FUTURE+2,'A 空目录/子目录');
  await a.p.sync(false);
  const b=await device();await b.p.sync(false);
  assert.ok(b.folders.has('已有空目录'));assert.ok(b.folders.has('A 空目录/子目录'));
  assert.equal(server.objects.get('A 空目录/子目录/').byteLength,0);
  assert.ok(![...b.data.keys()].some(p=>p.endsWith('.keep')||p.endsWith('empty.txt')));
});
test('explicit nested directory deletion removes only the empty destination and its R2 marker',async()=>{
  server=fakeS3();const a=await device({'A/B/note.md':'notes'});await a.p.sync(false);
  const b=await device();await b.p.sync(false);
  await a.rmdir(FUTURE+1,'A');await a.p.sync(false);await b.p.sync(false);
  assert.equal(b.text('A/B/note.md'),undefined);assert.ok(b.trash.has('A/B/note.md'));
  assert.equal(b.folders.has('A/B'),false);assert.equal(b.folders.has('A'),false);
  assert.ok(![...server.objects.keys()].some(k=>k.startsWith('A/')));
  assert.ok(b.p.state.logs[0].rows.some(l=>l.includes('已清理空目录')));
});
test('explicit folder delete preserves unsynced hidden files and later edits on B',async()=>{
  server=fakeS3();const a=await device({'A/keep.md':'before','A/old.md':'remove'});
  await a.p.sync(false);const b=await device();await b.p.sync(false);
  b.data.set('A/.private',enc('do not sync'));
  await a.rmdir(FUTURE+1,'A');
  await b.set(FUTURE+2,'A/keep.md','edited in B after delete');
  await a.p.sync(false);await b.p.sync(false);
  assert.ok(b.folders.has('A'));assert.equal(b.text('A/.private'),'do not sync');
  assert.equal(b.text('A/keep.md'),'edited in B after delete');assert.equal(b.text('A/old.md'),undefined);
  assert.ok(b.p.state.logs[0].rows.some(l=>l.includes('保留非空目录')));
  assert.equal(dec.decode(server.objects.get('A/keep.md')),'edited in B after delete');
  assert.ok(![...server.objects.keys()].some(k=>k.includes('.private')));
});
test('folder rename with an empty confirmed child leaves no duplicate old empty folders',async()=>{
  server=fakeS3();const a=await device({},undefined,{initialFolders:['原目录','原目录/空子目录']});
  await a.p.sync(false);
  const b=await device();await b.p.sync(false);
  await a.moveDir(FUTURE+1,'原目录','新目录');await a.p.sync(false);await b.p.sync(false);
  assert.ok(b.folders.has('新目录/空子目录'));assert.equal(b.folders.has('原目录'),false);
  assert.equal(server.objects.has('原目录/空子目录/'),false);
  assert.equal(server.objects.has('新目录/空子目录/'),true);
});
test('root v3 has a unique format marker, filename at root, and reproduces files on an empty second vault',async()=>{
  server=fakeS3();
  const a=await device({'技术/笔记.md':'notes'},undefined,{initialFolders:['空目录']});await a.p.sync(false);
  assert.equal(JSON.parse(dec.decode(server.objects.get(META_PREFIX+'head-v3.json'))).format,'s3-journal-root-v3');
  assert.equal(dec.decode(server.objects.get('技术/笔记.md')),'notes');
  assert.equal(server.objects.get('空目录/').byteLength,0);
  assert.equal([...server.objects.keys()].some(k=>k.startsWith('vault/')),false);
  const b=await device();await b.p.sync(false);
  assert.equal(b.text('技术/笔记.md'),'notes');assert.ok(b.folders.has('空目录'));
});
test('a missing marker in an already bound empty bucket never silently initializes again',async()=>{
  server=fakeS3();const a=await device();await a.p.sync(false);assert.ok(a.p.state.bound);
  server.objects.clear();
  const start=server.requests.length;
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'failed');
  assert.match(a.p.state.logs[0].error,/已绑定的桶缺少远端索引/);
  assert.ok(server.requests.slice(start).every(x=>x.method==='GET'));
});
test('full sync reconstructs a missing root display without reuploading journal or overwriting external edits',async()=>{
  server=fakeS3();const a=await device({'A.md':'notes'});await a.p.sync(false);
  server.objects.delete('A.md');
  await a.p.commands['deep-sync'].callback();
  assert.equal(a.p.state.logs[0].result,'success');
  assert.equal(dec.decode(server.objects.get('A.md')),'notes');
  server.objects.set('A.md',enc('external'));
  await a.p.commands['deep-sync'].callback();
  assert.equal(a.p.state.logs[0].result,'warning');
  assert.match(a.p.state.logs[0].mirrorError,/外部修改/);
  assert.equal(dec.decode(server.objects.get('A.md')),'external');
  assert.equal(a.text('A.md'),'notes');
});
test('the bucket field starts blank even for a valid vault name',async()=>{
  assert.equal(suggestBucket('knowledge-base'),'knowledge-base');
  assert.equal(suggestBucket('ICT 知识库'),'ict');
  assert.equal(suggestBucket('知识库'),'');
  server=fakeS3();const a=await device({},undefined,{vaultName:'knowledge-base'});
  assert.equal(a.p.state.config.bucket,'');
  assert.equal(a.vault.getName(),'knowledge-base');
  const invalid=await device({},undefined,{vaultName:'我的库'});
  assert.equal(invalid.p.state.config.bucket,'');
  assert.equal(invalid.vault.getName(),'我的库');
});
test('cold 230-op pull is bounded to eight concurrent reads; second pull uses cached records',async()=>{
  server=fakeS3();
  const a=await device(Object.fromEntries(Array.from({length:230},(_,i)=>['sample-'+i+'.md','same body'])));
  await a.sync();
  const b=await device();
  const orig=server.handle;
  let active=0,peak=0,reads=0;
  server.handle=async req=>{
    if(req.method!=='GET'||!new URL(req.url).pathname.includes('/ops/'))return orig(req);
    active++;peak=Math.max(peak,active);reads++;
    try{await new Promise(resolve=>setTimeout(resolve,4));return await orig(req);}
    finally{active--;}
  };
  await b.sync();
  assert.equal(peak,READ_OP_CONCURRENCY);
  assert.equal(reads,230);
  assert.equal(b.text('sample-229.md'),'same body');
  await b.sync();assert.equal(reads,230);
});
test('brief 503 is retried; malformed operations abort before any local or remote writes',async()=>{
  server=fakeS3();const a=await device({'A.md':'notes'});await a.sync();
  const key=[...server.objects.keys()].find(k=>k.startsWith(META_PREFIX+'ops/'));
  const orig=server.handle;let count=0;
  server.handle=async req=>{
    if(req.method==='GET'&&req.url.endsWith('/'+key.split('/').at(-1))){
      count++;
      if(count===1)return {status:503,arrayBuffer:new ArrayBuffer(0),headers:{}};
    }
    return orig(req);
  };
  const b=await device();await b.sync();assert.equal(count,2);assert.equal(b.text('A.md'),'notes');
  server.objects.set(key,enc('malformed'));
  const c=await device();const start=server.requests.length;await c.p.sync(false);
  assert.equal(c.p.state.logs[0].result,'failed');
  assert.equal(c.text('A.md'),undefined);assert.equal(c.p.state.bound,false);
  assert.ok(server.requests.slice(start).every(x=>x.method==='GET'));
});
test('directory cleanup error records OS code and makes the run partial without losing synced edits',async()=>{
  server=fakeS3();const a=await device({'Dir/A.md':'old note','B.md':'old b'});await a.p.sync(false);
  const b=await device();await b.p.sync(false);
  b.adapter.rmdir=async()=>{throw Object.assign(Error('simulated access denied'),{code:'EPERM'});};
  await a.rmdir(FUTURE+1,'Dir');await a.set(FUTURE+2,'B.md','new b');await a.p.sync(false);await b.p.sync(false);
  assert.equal(b.p.state.logs[0].result,'partial');
  assert.equal(b.p.state.logs[0].folderIssues,1);
  assert.match(b.p.state.logs[0].rows.join('\n'),/EPERM.*access denied/);
  assert.equal(b.text('B.md'),'new b');assert.ok(b.folders.has('Dir'));
  assert.match(b.p.barStub.text,/同步部分完成/);
});
test('native cleanup removes a real empty directory only, rejecting symlinks and non-empty directories',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'journal-folder-test-'));
  try{
    await fs.mkdir(path.join(root,'parent','empty'),{recursive:true});
    await fs.mkdir(path.join(root,'with data'));
    await fs.writeFile(path.join(root,'with data','.hidden'),'keep');
    await fs.symlink(path.join(root,'with data'),path.join(root,'link'),'dir');
    await removeDesktopEmpty(root,'parent/empty',fs,path);
    await assert.rejects(fs.lstat(path.join(root,'parent','empty')),e=>e.code==='ENOENT');
    await assert.rejects(removeDesktopEmpty(root,'with data',fs,path),e=>['ENOTEMPTY','EEXIST'].includes(e.code));
    await assert.rejects(removeDesktopEmpty(root,'link',fs,path),e=>e.code==='SYMLINK');
    await assert.rejects(removeDesktopEmpty(root,'../escape',fs,path),e=>e.code==='UNSAFE_PATH');
    assert.equal(await fs.readFile(path.join(root,'with data','.hidden'),'utf8'),'keep');
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('new install defaults to blank bucket and 99 deletions; prior user-set limit survives',async()=>{
  server=fakeS3();const a=await device({},undefined,{vaultName:'knowledge-base'});
  assert.equal(a.p.state.config.bucket,'');
  assert.equal(a.p.state.config.deleteLimit,99);
  a.p.state.config.deleteLimit=17;
  await a.p.save();
  const a2=await device(Object.fromEntries(a.data),a.p.stored,{store:a.store});
  assert.equal(a2.p.state.config.deleteLimit,17);
});
test('a dirty Markdown editor is not overwritten or trashed; unrelated changes still apply',async()=>{
  server=fakeS3();const a=await device({'A.md':'baseline','B.md':'old'});
  await a.p.sync(false);const b=await device();await b.p.sync(false);
  const edit=b.leaves.push({view:{file:{path:'A.md'},editor:{getValue:()=> 'unsaved local draft'},getMode:()=> 'source'}});
  await a.del(FUTURE+1,'A.md');await a.set(FUTURE+2,'B.md','unrelated change');await a.p.sync(false);
  await b.p.sync(false);
  assert.equal(edit,1);assert.equal(b.text('A.md'),'baseline');assert.ok(!b.trash.has('A.md'));
  assert.equal(b.text('B.md'),'unrelated change');assert.equal(b.p.state.logs[0].draftIssues,1);
  assert.equal(b.p.state.logs[0].result,'partial');
  b.leaves.length=0;await b.p.sync(false);
  assert.equal(b.text('A.md'),undefined);assert.ok(b.trash.has('A.md'));
});
test('file boundary refuses symlinks for read, write, rename source and rename destination',async()=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'journal-boundary-'));
  const root=path.join(base,'vault'), outside=path.join(base,'outside');
  try{
    await fs.mkdir(root);await fs.mkdir(outside);
    await fs.writeFile(path.join(outside,'private.md'),'outside');
    await fs.symlink(outside,path.join(root,'link'),'dir');
    await fs.writeFile(path.join(root,'ok.md'),'inside');
    const boundary=await VaultBoundary.create(root,fs,path);
    let calls=0;
    const stub={readBinary(){calls++;},writeBinary(){calls++;},rename(){calls++;}};
    const adapter=boundary.wrap(stub,()=>{});
    for(const call of [
      ()=>adapter.readBinary('link/private.md'),()=>adapter.writeBinary('link/new.md',new Uint8Array()),
      ()=>adapter.rename('link/private.md','ok.md'),()=>adapter.rename('ok.md','link/out.md'),
      ()=>adapter.readBinary('../outside/private.md'),
    ]) await assert.rejects(call,/符号链接|相对路径/);
    await adapter.readBinary('ok.md');assert.equal(calls,1);
    assert.equal(await fs.readFile(path.join(outside,'private.md'),'utf8'),'outside');
  }finally{await fs.rm(base,{recursive:true,force:true});}
});
test('symlink-like entry in an observed vault never uploads an outside note',async()=>{
  server=fakeS3();const a=await device({'note.md':'outside private contents'});
  a.links.add('note.md');
  await a.p.sync(false);
  assert.equal(a.p.state.logs[0].result,'failed');
  assert.match(a.p.state.logs[0].error,/符号链接/);
  assert.equal(server.objects.size,0);
});
test('disable during network read stops subsequent requests and local writes',async()=>{
  server=fakeS3();const a=await device({'A.md':'notes'});await a.p.sync(false);
  const b=await device();const old=server.handle;
  let stop=false;
  server.handle=async req=>{
    const r=await old(req);
    if(!stop&&req.method==='GET'&&req.url.endsWith('/head-v3.json')){stop=true;b.p.onunload();}
    return r;
  };
  const start=server.requests.length;
  await b.p.sync(false);
  assert.ok(stop);
  assert.equal(b.text('A.md'),undefined);
  assert.deepEqual(server.requests.slice(start).map(x=>x.method),['GET']);
});
test('new vault no-change sync issues one B request and no A requests; mirror commits index in one batch',async()=>{
  server=fakeS3();const a=await device({'A.md':'one','B.md':'two','C.md':'three'});
  await a.p.sync(false);
  assert.equal(server.requests.filter(x=>x.method==='PUT'&&x.key.endsWith('view-index-v2.json')).length,2);
  const start=server.requests.length;
  await a.p.sync(false);
  assert.deepEqual(server.requests.slice(start),[{key:META_PREFIX+'head-v3.json',method:'GET'}]);
  const run=a.p.state.logs[0];
  assert.equal(run.classA,0);assert.equal(run.classB,1);assert.equal(run.free,0);
});
test('stable v2 bucket is not migrated and continues to read with listing fallback',async()=>{
  server=fakeS3();server.objects.set(META_PREFIX+FORMAT_KEY,enc(FORMAT_MARK));
  const a=await device({'A.md':'legacy note'});await a.p.sync(false);
  assert.equal(a.p.state.config.cloudProtocol,2);
  assert.equal(JSON.stringify([...server.objects.keys()].filter(k=>k.endsWith('head-v3.json'))),'[]');
  const b=await device();await b.p.sync(false);assert.equal(b.text('A.md'),'legacy note');
  assert.ok(server.listPaths.some(x=>x.endsWith('ops/')));
});
test('concurrent indexed writes are preserved when one compare-and-swap loses',async()=>{
  server=fakeS3();const a=await device({'base.md':'baseline'});await a.sync();
  const b=await device();await b.sync();
  await a.set(FUTURE+1,'from-a.md','device A');
  await b.set(FUTURE+1,'from-b.md','device B');
  await Promise.all([a.sync(),b.sync()]);
  const c=await device();await c.sync();
  assert.equal(c.text('from-a.md'),'device A');assert.equal(c.text('from-b.md'),'device B');
  assert.equal(Object.keys(c.p.state.remote).length,3);
});
test('a lost response after committing the indexed head does not duplicate operations',async()=>{
  server=fakeS3();const a=await device({'A.md':'base'});await a.sync();
  await a.set(FUTURE+1,'A.md','changed');
  const rawHandler=server.handle;
  let fault=true;
  server.handle=async req=>{
    const r=await rawHandler(req);
    if(fault&&req.method==='PUT'&&req.headers['if-match']&&req.url.endsWith('/head-v3.json')){
      fault=false;throw Error('reply interrupted');
    }
    return r;
  };
  await assert.rejects(a.sync(),/无法连接/);
  assert.equal(a.p.state.pending.length,1);
  await a.sync();
  assert.equal(a.p.state.pending.length,0);
  const b=await device();await b.sync();assert.equal(b.text('A.md'),'changed');
  assert.equal(Object.keys(b.p.state.remote).length,2);
});

test('a symlink at the trash location prevents deletion until the safe in-vault trash is available',async()=>{
  server=fakeS3();const a=await device({'A.md':'keep until secure'});
  await a.p.sync(false);
  const b=await device();await b.p.sync(false);
  b.links.add('.trash');
  await a.del(FUTURE+1,'A.md');await a.p.sync(false);
  await b.p.sync(false);
  assert.match(b.p.state.logs[0].error,/符号链接/);
  assert.equal(b.text('A.md'),'keep until secure');
  assert.equal(b.trash.has('A.md'),false);
  b.links.delete('.trash');await b.p.sync(false);
  assert.equal(b.text('A.md'),undefined);
  assert.ok(b.trash.has('A.md'));
});

test('previous configuration switches and queued config changes do not upload or alter the Obsidian config directory',async()=>{
  server=fakeS3();const a=await device({'note.md':'normal','.obsidian/app.json':'{"private":"do not upload"}'});
  await a.p.sync(false);
  a.p.state.config.selected=['themes','bookmarks','snippets'];a.p.state.config.calendarSettings=true;
  const id=crypto.randomUUID();a.p.state.pending.push({v:1,id,file:crypto.randomUUID(),device:a.p.state.device,at:Date.now(),seq:200,kind:'edit',path:'.s3-journal-config/app.json',base:null,hash:await hash(enc('must never send'))});
  a.p.state.attempted[id]=true;await a.p.save();
  const upgraded=await device(Object.fromEntries(a.data),a.p.stored,{store:a.store});
  assert.equal(upgraded.p.state.pending.length,0);
  assert.equal(upgraded.p.state.attempted[id],undefined);
  assert.equal(upgraded.p.state.config.selected,undefined);
  await upgraded.p.sync(false);
  assert.ok([...server.objects.keys()].every(k=>!k.includes(id)));
  assert.equal(upgraded.text('.obsidian/app.json'),'{"private":"do not upload"}');
  assert.ok([...server.objects.values()].every(b=>!dec.decode(b).includes('do not upload')));
});
test('legacy cloud configuration records remain untouched and never materialize to a receiving vault',async()=>{
  server=fakeS3();server.objects.set(META_PREFIX+FORMAT_KEY,enc(FORMAT_MARK));
  const from=await device();const r=from.p.remote();await r.inspect();
  const sample=enc('{"showLineNumber":true}'),h=await hash(sample);
  const op={v:1,id:crypto.randomUUID(),file:crypto.randomUUID(),device:from.p.state.device,at:Date.now(),seq:1,kind:'edit',path:'.s3-journal-config/app.json',base:null,hash:h};
  await r.publish(op,async()=>sample);
  const b=await device({'.obsidian-mobile/app.json':'{"showLineNumber":false}'},undefined,{configDir:'.obsidian-mobile'});
  await b.p.sync(false);
  assert.equal(b.p.state.logs[0].result,'success');
  assert.equal(b.text('.obsidian-mobile/app.json'),'{"showLineNumber":false}');
  assert.ok(server.objects.has(META_PREFIX+'ops/'+op.id));
  assert.ok(server.objects.has(META_PREFIX+'blobs/'+h));
});
