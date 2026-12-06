import {Plugin,PluginSettingTab,Setting,Notice,Modal,FuzzySuggestModal,TFile,TFolder,Platform,FileSystemAdapter,requestUrl} from 'obsidian';
import {allowed,enc,raw,hash,materialize,keyPath,HEX,UUID,cancelNoOps,projectFiles,LOCAL_LOG,validPath} from './engine.mjs';
import {Remote} from './remote.mjs';
import {Mirror} from './mirror.mjs';
import {LocalInspector,DEEP_INTERVAL} from './cache.mjs';
import {DIR,relDir,dirOK,stableID,deriveExtras} from './extras.mjs';
import {META_PREFIX,removeDesktopEmpty,describeDirectoryError} from './layout.mjs';
import {VaultBoundary,dirtyMarkdown} from './boundary.mjs';

const DEFAULT_PREFIX=META_PREFIX.slice(0,-1);
const defaults={endpoint:'',region:'auto',bucket:'',prefix:DEFAULT_PREFIX,pathStyle:true,deleteLimit:99,autoMinutes:0};
const INTERVALS=[0,1,10,30];
const own=(o,k)=>Object.hasOwn(o,k);
const pluginNotice=(message,duration)=>{
  const n=new Notice(message,duration);
  n.containerEl?.classList.add('journal-sync-notice');
  n.messageEl?.classList.add('journal-sync-notice-message');
  return n;
};
const fail=e=>pluginNotice('同步：'+(e?.message??'操作失败'),12000);
const clone=o=>JSON.parse(JSON.stringify(o));
const MAX=64*1024*1024;
const ANCHOR_KEY='s3-journal-sync-vault-anchor-v2';
const LOG_LIMIT=40, ROW_LIMIT=150;
const printable=e=>String(e?.message??'操作失败').replace(/[\u0000-\u001f]+/g,' ').slice(0,380);
const labels={edit:'发布版本记录',move:'移动',delete:'删除',update:'更新',download:'下载'};
const atLabel=ms=>new Date(ms).toLocaleString();
const runStatus={success:'成功',failed:'失败',blocked:'已停止',preview:'预览',running:'进行中',interrupted:'已中断',warning:'已同步，目录待更新',partial:'文件已同步，空目录清理未完成'};
const phaseNames={remote:'远端检查',local:'本地检查与计划',transfer:'传输与应用',mirror:'更新云端文件目录',total:'总耗时'};
const timingLabel=r=>r.ms?Object.entries(phaseNames).map(([k,name])=>name+' '+Math.round(r.ms[k]??0)+' 毫秒').join('，'):'';
const statsLabel=r=>'检查 '+r.checked+' 个，跳过 '+r.skipped+' 个；实际上传正文 '+r.uploaded+' 份，下载正文 '+r.downloaded+' 份，复用 '+r.referenced+' 次';


class Lines extends Modal {
  constructor(app,title,lines,apply,button='确认恢复'){super(app);Object.assign(this,{title,lines,apply,button});}
  onOpen(){
    this.titleEl.setText(this.title);
    if(this.apply) this.contentEl.createEl('button',{text:this.button,cls:'mod-cta'}).onclick=()=>{this.close();this.apply();};
    const list=this.contentEl.createEl('ul');
    for(const line of this.lines.slice(0,250)) list.createEl('li',{text:line});
    if(this.lines.length>250) this.contentEl.createEl('p',{text:'另有 '+(this.lines.length-250)+' 项。'});
  }
}
class History extends FuzzySuggestModal {
  constructor(plugin,rows){super(plugin.app);this.plugin=plugin;this.rows=rows;this.setPlaceholder('搜索笔记路径或版本日期');}
  getItems(){return this.rows;}
  getItemText(x){return x.path+' · '+new Date(x.at).toLocaleString()+' · '+x.hash.slice(0,8);}
  onChooseItem(x){
    new Lines(this.app,'恢复版本',[this.getItemText(x),'恢复会记为一次新的编辑，并进入下一次同步。'],()=>this.plugin.queue(()=>this.plugin.restore(x)).catch(fail)).open();
  }
}
class Settings extends PluginSettingTab {
  constructor(plugin){super(plugin.app,plugin);this.p=plugin;}
  display(){
    const p=this.p, c=p.state.config;
    this.containerEl.empty();
    this.containerEl.createEl('h2',{text:'S3 Journal Sync'});
    this.containerEl.createEl('p',{text:'每个笔记库使用一个专用存储桶。其他设备连接同一个桶即可加入同步。文件按原路径显示在存储桶根目录，访问密钥仅保存在本机。'});
    for(const [key,label,placeholder] of [['endpoint','终结点 URL','https://s3.us-east-1.amazonaws.com'],['region','区域','Cloudflare R2：auto'],['bucket','存储桶名称','输入存储桶名称']]){
      new Setting(this.containerEl).setName(label).setDesc(key==='bucket'?'首次设置请使用专用空桶；添加设备时请填写已同步的存储桶名称。':'').addText(t=>t.setPlaceholder(placeholder).setValue(c[key]).setDisabled(p.state.bound||p.netBusy).onChange(v=>{if(p.state.bound||p.netBusy)return;p.state.config[key]=v.trim();p.queue(()=>p.save()).catch(fail);}));
    }
    this.containerEl.createEl('p',{text:'使用 Cloudflare R2 时，请填写为 S3 客户端提供的访问密钥 ID 和机密访问密钥，不要填写 Cloudflare API 令牌值。'});
    for(const [key,label] of [['access','访问密钥 ID'],['secret','机密访问密钥'],['token','会话令牌（可选）']]){
      new Setting(this.containerEl).setName(label).addText(t=>{
        t.inputEl.type='password';
        t.setValue(p.app.secretStorage.getSecret(p.secretKey(key))??'').onChange(v=>p.app.secretStorage.setSecret(p.secretKey(key),v.trim()));
      });
    }
    new Setting(this.containerEl).setName('定时同步')
      .setDesc('首次完成笔记库绑定后生效，仅在 Obsidian 运行时执行。')
      .addDropdown(d=>d.addOptions({'0':'关闭','1':'每 1 分钟','10':'每 10 分钟','30':'每 30 分钟'}).setValue(String(c.autoMinutes??0)).onChange(v=>p.queue(async()=>{
        const n=Number(v);if(!INTERVALS.includes(n))return;
        p.state.config.autoMinutes=n;await p.save();p.configureTimer();
      }).catch(fail)));
    new Setting(this.containerEl).setName('单轮删除上限').setDesc('每轮同步允许删除的文件和文件夹数量。默认为 99，可设为 1–5000；超过上限时不执行该轮同步。')
      .addText(t=>{t.inputEl.type='number';t.inputEl.min='1';t.inputEl.max='5000';t.setValue(String(c.deleteLimit)).onChange(v=>{
        const n=Number(v);if(Number.isInteger(n)&&n>=1&&n<=5000)p.queue(async()=>{p.state.config.deleteLimit=n;await p.save();}).catch(fail);
      });});
    new Setting(this.containerEl).setName('测试连接').setDesc('检查能否读取存储桶及其同步状态，不写入数据，也不更改绑定。').addButton(b=>b.setButtonText('测试连接').onClick(async()=>{
      b.setDisabled(true);try{await p.testConnection();}finally{b.setDisabled(false);}
    }));
    if(p.state.bound)new Setting(this.containerEl).setName('解除目录锁').setDesc('仅在云端文件目录持续提示被占用，且所有设备均已停止同步时使用。不会删除文件。')
      .addButton(b=>b.setButtonText('解除目录锁').onClick(()=>p.confirmUnlock()));
    new Setting(this.containerEl).setName('预览和同步历史').addButton(b=>b.setButtonText('预览同步').onClick(()=>p.sync(true)))
      .addButton(b=>b.setButtonText('同步历史').onClick(()=>p.queue(()=>p.openLogs()).catch(fail)));
  }
}
export default class S3Journal extends Plugin {
  async onload(){
    this.active=true;
    const adapter=this.app.vault.adapter;
    if(!Platform.isDesktopApp||typeof FileSystemAdapter!=='function'||!(adapter instanceof FileSystemAdapter))throw Error('此插件仅支持 Obsidian 桌面端。');
    this.nativeFS=require('node:fs/promises');
    this.nativePath=require('node:path');
    this.boundary=await VaultBoundary.create(adapter.getBasePath(),this.nativeFS,this.nativePath);
    this.scopedAdapter=this.boundary.wrap(adapter,()=>this.ensureActive());
    await this.guard(this.manifest.dir+'/data.json');
    const initial=await this.loadData();
    const anchor=await this.vaultFingerprint();
    const reuse=initial?.format===3&&initial.v===1&&initial.vaultAnchor===anchor&&UUID.test(initial.device);
    this.state=reuse?initial:{format:3,v:1,vaultAnchor:anchor,device:crypto.randomUUID(),seq:0,bound:false,config:{...defaults},local:{},pending:[],remote:{},attempted:{},logs:[],lastSuccess:null,lastResult:'never'};
    if(reuse&&this.state.logs[0]?.result==='running'){this.state.logs[0].result='interrupted';this.state.logs[0].error='上一次运行未正常结束';this.state.lastResult='failed';}
    // A v1 state has no provable vault identity. Preserve it for reference,
    // but never use its device token, configuration, or cached files.
    this.v1Backup=initial?.v===1&&!own(initial,'format')?initial:null;
    this.oldLayoutBackup=initial?.format===2&&!reuse?initial:null;
    if(initial&&!reuse)pluginNotice('未载入原有的同步绑定。请核对当前笔记库和存储桶。插件不会自动迁移或清空存储桶。',10000);
    this.tail=Promise.resolve();this.netBusy=false;this.suppressed=new Map();
    this.dirty=new Map();this.eventSeq=0;this.verifyOnNext=true;this.removedDirs=new Map();
    this.cacheDir=this.manifest.dir+'/sync-blobs-'+this.state.device;this.configDir=this.app.vault.configDir;
    // The configuration folder is excluded, even when an old version
    // had it enabled or had already queued uncommitted config changes.
    delete this.state.config.selected;
    delete this.state.config.calendarSettings;
    delete this.state.configBase;
    delete this.state.pluginCatalog;
    const pending=this.state.pending.filter(op=>op.path.startsWith(DIR)?dirOK(op.path.slice(DIR.length),this.configDir):this.inScope(op.path));
    const kept=new Set(pending.map(op=>op.id));
    this.state.pending=pending;
    for(const id of Object.keys(this.state.attempted))if(!kept.has(id))delete this.state.attempted[id];

    if(!Platform.isMobile){
      const bar=this.addStatusBarItem();
      this.bar=bar;this.updateBar();
    }
    this.addSettingTab(new Settings(this));
    this.addCommand({id:'preview',name:'预览同步',callback:()=>this.sync(true)});
    this.addCommand({id:'sync',name:'立即同步',callback:()=>this.sync(false)});
    this.addCommand({id:'deep-sync',name:'完整检查并同步',callback:()=>this.sync(false,'manual',true)});
    this.addCommand({id:'history',name:'查看和恢复版本历史',callback:()=>this.queue(()=>this.history()).catch(fail)});
    this.addRibbonIcon('refresh-cw','立即同步',()=>this.sync(false));
    const watch=()=>{
      for(const evt of ['create','modify','rename','delete']) this.registerEvent(this.app.vault.on(evt,(f,old)=>{
        const path=f.path, at=Date.now(), folder=f instanceof TFolder;
        if(folder&&(evt==='create'||evt==='rename'))this.removedDirs.delete(path);
        if(folder&&evt==='delete'){
          const receipt=this.removedDirs.get(path);
          if(receipt!==undefined){
            this.removedDirs.delete(path);
            if(Date.now()-receipt>=0&&Date.now()-receipt<30000)return;
          }
        }
        if(!this.state.bound || this.suppressed.has(path) || (old && this.suppressed.has(old)) || (folder&&evt==='modify')) return;
        if(folder?(!dirOK(path,this.configDir)&&!(old&&dirOK(old,this.configDir))):(!this.inScope(path)&&!(old&&this.inScope(old))))return;
        const version=++this.eventSeq;
        this.dirty.set(path,version);
        if(old)this.dirty.set(old,version);
        if(folder)for(const p of Object.keys(this.state.facts??{})){
          if(p.startsWith(path+'/')||(old&&p.startsWith(old+'/')))this.dirty.set(p,version);
        }
        const snapshot=!folder&&(evt==='create'||evt==='modify')?this.guarded([path],()=>this.app.vault.readBinary(f)).then(x=>({bytes:new Uint8Array(x)}),e=>({error:e})):null;
        this.queue(async()=>{
          if(folder)await this.directoryEvent({evt,path,old,at});
          if(!(folder&&evt==='create'))await this.event({evt,path,old,at,folder,snapshot});
        }).catch(fail);
      }));
    };
    if(this.app.workspace.onLayoutReady)this.app.workspace.onLayoutReady(watch);else watch();
    this.configureTimer();
  }
  queue(fn){const job=this.tail.then(fn);this.tail=job.catch(()=>{});return job;}
  async vaultFingerprint(){
    // Obsidian's App local storage is scoped to the currently opened vault.
    // Include the desktop root fingerprint in case copying files also copies
    // a vault ID through a separate application backup.
    let salt=this.app.loadLocalStorage(ANCHOR_KEY);
    if(!UUID.test(salt??'')){salt=crypto.randomUUID();this.app.saveLocalStorage(ANCHOR_KEY,salt);}
    if(this.app.loadLocalStorage(ANCHOR_KEY)!==salt)throw Error('无法安全绑定到当前笔记库，插件未启用');
    const path=this.app.vault.adapter.getBasePath?.()??'';
    return hash(enc(salt+'\0'+path));
  }
  async save(){
    await this.guard(this.manifest.dir+'/data.json');
    for(const [prop,name] of [['v1Backup','previous-v1-data.json'],['oldLayoutBackup','previous-v05-data.json']]){
      if(this[prop]){
        const target=this.manifest.dir+'/'+name;
        if(!await this.adapter().exists(target))await this.adapter().write(target,JSON.stringify(this[prop]));
        this[prop]=null;
      }
    }
    await this.saveData(this.state);
  }
  renderLogs(marker){
    const lines=[marker,'# 同步历史','','此文件只在本机生成，不会同步。要刷新，请在设置中再次打开「同步历史」。',''];
    if(!this.state.logs.length)lines.push('暂无同步记录。','');
    const inert=x=>'    '+String(x).replace(/[\r\n\u0000-\u001f]+/g,' ');
    for(const r of this.state.logs){
      const source=r.mode==='preview'?'预览':r.source==='timer'?'定时同步':'手动同步';
      lines.push('## '+atLabel(r.when)+' · '+(runStatus[r.result]??'未知')+' · '+source,'',inert(statsLabel(r)));
      if(r.ms)lines.push(inert(timingLabel(r)));
      if(r.cache)lines.push(inert('本地实读 '+r.cache.reads+' 个，哈希复用 '+r.cache.hits+' 次；新取远端操作 '+r.cache.remoteFetched+' 条，重放 '+r.cache.replayed+' 个文件'));
      if(r.error)lines.push(inert(r.error));
      if(r.mirrorError)lines.push(inert('云端文件目录未更新：'+r.mirrorError));
      if(r.folderIssues)lines.push(inert('空目录清理失败 '+r.folderIssues+' 个，见下方错误。'));
      if(r.draftIssues)lines.push(inert('有未保存改动暂缓应用 '+r.draftIssues+' 个。'));
      if(r.classA!==undefined)lines.push(inert('插件发出的 R2 请求：A 类 '+r.classA+'，B 类 '+r.classB+'，免费类 '+r.free+'（按发送计，包括重试；不等同账单）'));
      if(r.mirror)lines.push(inert('云端文件目录：写入 '+r.mirror.written+' 个，移除 '+r.mirror.removed+' 个旧副本'));
      for(const row of r.rows)lines.push(inert(row));
      if(r.more)lines.push(inert('另有 '+r.more+' 项略'));
      lines.push('');
    }
    return lines.join('\n')+'\n';
  }
  async openLogs(){
    const body=this.renderLogs('同步历史 · 本地临时副本');
    if(Platform.isMobile){
      // Mobile does not expose a general system editor for private OS temp files.
      new Lines(this.app,'同步历史',body.split('\n').filter(Boolean)).open();return;
    }
    const native=require('electron'), fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
    const shell=native.shell??native.remote?.shell;
    if(typeof shell?.openPath!=='function')throw Error('无法使用系统默认编辑器，本次没有在笔记库生成文件');
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'obsidian-sync-history-'));
    const file=path.join(dir,'同步历史.txt');
    await fs.writeFile(file,'\ufeff'+body,{encoding:'utf8',flag:'wx',mode:0o600});
    const error=await shell.openPath(file);
    if(error)throw Error('系统没有打开同步历史。请检查 .txt 的默认应用。');
  }
  confirmUnlock(){
    new Lines(this.app,'解除目录锁',[
      '请先暂停所有设备的定时同步，并确认没有设备正在运行手动同步。',
      '仅解除云端文件目录锁，不修改同步内容、标记或版本历史。',
    ],()=>this.repairMirrorLock().catch(fail),'确认所有设备已停止，解除锁').open();
  }
  async repairMirrorLock(){
    if(this.netBusy)throw Error('当前还有任务在运行，请等待结束后再解除目录锁');
    if(!this.state.bound)throw Error('笔记库尚未完成首次同步');
    this.netBusy=true;
    try{
      return await this.queue(async()=>{
        const r=this.remote();
        if(!await r.inspect())throw Error('找不到同步标记，未修改存储桶');
        const cleared=await new Mirror(r,this.configDir).clearStaleLock();
        delete this.state.mirrorConfirmed;
        await this.save();
        pluginNotice(cleared?'目录锁已解除。请选择「立即同步」。':'没有待解除的目录锁',9000);
        return cleared;
      });
    }finally{this.netBusy=false;}
  }
  configureTimer(){
    if(this.autoHandle!==undefined)clearInterval(this.autoHandle);
    this.autoHandle=undefined;
    const n=this.state.config.autoMinutes??0;
    if(INTERVALS.includes(n)&&n>0){
      this.autoHandle=setInterval(()=>{this.timerTick();},n*60*1000);
      this.autoHandle.unref?.();
    }
  }
  timerTick(){
    if(this.netBusy||!this.state.bound||globalThis.navigator?.onLine===false)return;
    return this.sync(false,'timer');
  }
  updateBar(working=false){
    if(!this.bar)return;
    const last=this.state.lastSuccess?atLabel(this.state.lastSuccess):'尚无';
    const when=this.state.lastSuccess?new Date(this.state.lastSuccess).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';
    this.bar.setText(working?'同步中…':this.state.lastResult==='failed'?'同步失败':this.state.lastResult==='warning'?'目录待更新':this.state.lastResult==='partial'?'同步部分完成':when?'上次成功 '+when:'未同步');
    this.bar.setAttribute('aria-label','同步状态；上次成功：'+last);
    this.bar.setAttribute('title','上次成功：'+last);
  }
  async testConnection(){
    if(this.netBusy)return pluginNotice('同步进行中，暂无法测试连接。');
    let message;
    try{message=await this.remote().testConnection(this.state.bound,this.state.config.cloudProtocol);}
    catch(e){message='连接失败：'+printable(e);}
    if(this.active)pluginNotice(message,8500);
  }
  dismissLater(notice,ms){
    const timer=setTimeout(()=>{this.noticeTimers?.delete(timer);notice.hide();},ms);
    this.noticeTimers??=new Set();this.noticeTimers.add(timer);
    timer.unref?.();
  }
  onunload(){
    this.active=false;
    if(this.autoHandle!==undefined)clearInterval(this.autoHandle);
    for(const t of this.noticeTimers??[])clearTimeout(t);
    this.currentNotice?.hide();
  }
  row(run,line){
    if(run.rows.length<ROW_LIMIT)run.rows.push(String(line).slice(0,750));else run.more++;
  }
  async record(run){
    this.state.logs=[run,...this.state.logs.filter(r=>r.id!==run.id)].slice(0,LOG_LIMIT);await this.save();
  }
  secretKey(k){return 's3-journal-'+this.state.device+'-'+k;}
  ensureActive(){if(!this.active)throw Error('插件已停止，不再执行同步');}
  async guard(path){this.ensureActive();await this.boundary.check(path);this.ensureActive();}
  async guarded(paths,fn){
    for(const path of paths.filter(Boolean))await this.guard(path);
    this.ensureActive();return fn();
  }
  adapter(){return this.scopedAdapter;}
  async draftIn(path,known){
    if(!path||!/\.md$/i.test(path))return false;
    const workspace=this.app.workspace;
    if(!(workspace.getLeavesOfType?.('markdown')??[]).some(l=>typeof l.view?.file?.path==='string'&&keyPath(l.view.file.path)===keyPath(path)))return false;
    return dirtyMarkdown(workspace,path,known===undefined?(await this.current(path))?.bytes:known?.bytes);
  }
  draftError(path){return Object.assign(Error('编辑器有未保存的改动：'+path),{code:'DIRTY_EDITOR',note:path});}
  async applyGuardedFile(path,expectedHash,extraPaths,fn){
    const latest=await this.current(path);
    if((latest?.hash??null)!==expectedHash)throw Error('写入前文件已变化，未覆盖：'+path);
    return this.guarded([path,...extraPaths],()=>{
      if(dirtyMarkdown(this.app.workspace,path,latest?.bytes))throw this.draftError(path);
      return fn();
    });
  }
  deferDraft(run,path){
    if(run){run.draftIssues=(run.draftIssues??0)+1;this.row(run,'暂缓应用 · '+path+' · 有尚未保存的编辑');}
  }
  inScope(p){return allowed(p,this.configDir,[]);}
  isConfig(p){return p.toLowerCase().startsWith(this.configDir.toLowerCase()+'/');}
  async localBlob(h){
    if(!HEX.test(h)) throw Error('无效的本地哈希');
    return new Uint8Array(await this.adapter().readBinary(this.cacheDir+'/'+h));
  }
  async keep(h,bytes){
    if(!HEX.test(h)||await hash(bytes)!==h) throw Error('本地内容校验失败');
    const a=this.adapter(), p=this.cacheDir+'/'+h;
    if(!await a.exists(this.cacheDir)) await a.mkdir(this.cacheDir);
    if(!await a.exists(p)) await a.writeBinary(p,raw(bytes));
  }
  async blob(h,r,write=true){
    const a=this.adapter();
    if(await a.exists(this.cacheDir+'/'+h)){
      const b=await this.localBlob(h);
      if(await hash(b)!==h) throw Error('本地缓存损坏，未应用同步');
      return b;
    }
    const b=await r.getBlob(h);if(write) await this.keep(h,b);return b;
  }
  remote(){
    const s=k=>this.app.secretStorage.getSecret(this.secretKey(k))||undefined;
    return new Remote(this.state.config,{accessKeyId:s('access'),secretAccessKey:s('secret'),sessionToken:s('token')},requestUrl,undefined,()=>this.ensureActive());
  }
  async remoteForSync(){
    const r=this.remote();
    return r;
  }
  make(state,file,kind,path,at,data={}){
    const op={v:1,id:crypto.randomUUID(),file,device:state.device,at,seq:++state.seq,kind,path,...data};
    state.pending.push(op);return op;
  }
  matching(path){return Object.entries(this.state.local).find(([,f])=>!f.deleted && f.path===path);}
  localFolders(){
    return (this.app.vault.getAllLoadedFiles?.()??[]).filter(f=>f instanceof TFolder&&dirOK(f.path,this.configDir)).map(f=>f.path);
  }
  async directoryEvent({evt,path,old,at}){
    const state=this.state;
    const known=new Set(state.dirsKnown??[]);
    const start=evt==='rename'?old:path;
    const empty=enc(''),h=await hash(empty);
    const add=new Set(),remove=new Set();
    if((evt==='rename'||evt==='delete')&&start&&dirOK(start,this.configDir)){
      remove.add(start);
      for(const p of known)if(p.startsWith(start+'/'))remove.add(p);
    }
    if((evt==='rename'||evt==='create')&&dirOK(path,this.configDir)){
      add.add(path);
      if(evt==='rename')for(const p of this.localFolders())if(p.startsWith(path+'/'))add.add(p);
    }
    for(const folder of add)await this.guard(folder);
    if(add.size)await this.keep(h,empty);
    // A case-only rename has the same ID; the later create updates its path.
    for(const p of remove){
      const k=DIR+p;if(!validPath(k))continue;
      this.make(state,await stableID(k),'delete',k,at);known.delete(p);
    }
    for(const p of add){
      const k=DIR+p;if(!validPath(k))continue;
      this.make(state,await stableID(k),'edit',k,at,{base:null,hash:h});known.add(p);
    }
    if(add.size||remove.size){state.dirsKnown=[...known];await this.save();}
  }
  async event({evt,path,old,at,folder,snapshot}){
    if(evt==='rename'||evt==='delete'){
      const start=evt==='rename'?old:path;
      if(typeof start!=='string') return;
      const entries=Object.entries(this.state.local).filter(([,f])=>!f.deleted && (folder? f.path.startsWith(start+'/'):f.path===start));
      let changed=false;
      for(const [id,f] of entries){
        if(!this.inScope(f.path)) continue;
        if(evt==='rename'){
          const dest=path+f.path.slice(start.length);
          if(!this.inScope(dest)){
            // An out-of-scope move is not permission to delete the other copies.
            f.outside=true;changed=true;continue;
          }
          this.make(this.state,id,'move',dest,at);f.path=dest;delete f.outside;
        }else{this.make(this.state,id,'delete',f.path,at);f.deleted=true;}
        changed=true;
      }
      if(changed){
        for(const p of Object.keys(this.state.facts??{})){
          if(p===start||(folder&&p.startsWith(start+'/')))delete this.state.facts[p];
        }
        await this.save();
      }
      return;
    }
    if(!this.inScope(path)) return;
    const result=await snapshot;
    if(result?.error){if(this.active)fail(result.error);return;}
    if(!result?.bytes) return; // A file observation may have raced a rename; never infer deletion.
    const bytes=result.bytes;
    if(bytes.byteLength>MAX) throw Error('附件超过 64 MiB 大小限制：'+path);
    const h=await hash(bytes), existing=this.matching(path);
    if(existing?.[1].hash===h) return;
    await this.keep(h,bytes);
    const id=existing?.[0]??crypto.randomUUID();
    this.make(this.state,id,'edit',path,at,{base:existing?.[1].hash??null,hash:h});
    this.state.local[id]={path,hash:h,deleted:false};
    await this.save();
  }
  async current(p){
    const stat=await this.adapter().stat(p);
    if(!stat) return null;
    if(stat.type!=='file') throw Error('路径已被文件夹占用：'+p);
    if(stat.size>MAX) throw Error('文件超过 64 MiB 大小限制：'+p);
    const bytes=new Uint8Array(await this.adapter().readBinary(p));
    return {bytes,hash:await hash(bytes)};
  }
  async candidates(){
    const names=new Set(this.app.vault.getFiles().map(f=>f.path).filter(p=>this.inScope(p)));
    return names;
  }
  async plan(r,write,diag,force=false){
    const scanStats=diag?.cache??{reads:0,hits:0,replayed:0,reused:0,remoteFetched:0};
    const startRemote=performance.now();
    const state=clone(this.state), payloads=new Map();
    let existing,ops;
    state.config.prefix=r.prefix.slice(0,-1);
    try{
      existing=await r.inspect(state.bound,state.config.cloudProtocol);
      state.config.cloudProtocol=r.protocol;
      if(!existing && (Object.keys(state.remote).length||Object.keys(state.local).length&&!state.pending.length)) throw Error('缺少云端同步标记，已停止同步。');
      ops=existing?await r.readOps(state.remote,state.cloudCursor??null,{audit:force}):[];
      if(r.protocol===3)state.cloudCursor=r.head?.tail??null;
      scanStats.remoteFetched=ops.filter(o=>!own(state.remote,o.id)).length;
    }finally{if(diag)diag.ms.remote+=performance.now()-startRemote;}
    const startLocal=performance.now();
    try{
      const now=Date.now(), last=state.lastDeep??0;
      const deep=force||this.verifyOnNext||now-last>=DEEP_INTERVAL||now<last;
      const inspector=new LocalInspector(this.adapter(),state.facts,this.dirty,{deep,max:MAX,stats:scanStats});
      const get=async h=>payloads.get(h)??await this.blob(h,r,write);
      const remember=async(h,b)=>{payloads.set(h,b);if(write) await this.keep(h,b);};
      const canceled=cancelNoOps(state.pending,state.attempted);state.pending=canceled.ops;
      const all=()=>ops.concat(state.pending);
      const oldPending=state.pending.length;
      let projection=await projectFiles(all(),get,remember,force?{}:state.projection,scanStats);
      let files=projection.files;
      const allByPath=new Map(), trackedPaths=new Map(), historicalPaths=new Set(all().map(o=>keyPath(o.path)));
      for(const f of files.values()) if(this.inScope(f.path)){
        const k=keyPath(f.path), list=allByPath.get(k)??[];list.push(f);allByPath.set(k,list);
      }
      for(const [id,f] of Object.entries(state.local)) if(!f.deleted&&!f.outside&&this.inScope(f.path)){
        const k=keyPath(f.path);
        if(trackedPaths.has(k)) throw Error('本机有名称冲突：'+f.path);
        trackedPaths.set(k,id);
      }
      const scanned=await this.candidates();
      for(const p of scanned){
        const k=keyPath(p), tracked=trackedPaths.get(k);
        const current=await inspector.scan(p);if(!current)continue;
        if(tracked){
          const f=state.local[tracked];
          if(f.path!==p) throw Error('检测到插件未记录的改名：'+p);
          if(f.hash!==current.hash){
            if(!this.isConfig(p)) throw Error('检测到未登记的改动：'+p+'。请在 Obsidian 内重新保存此文件再同步。');
            const full=current.bytes?current:await inspector.scan(p,true);
            if(full?.hash!==current.hash)throw Error('配置文件在检查中发生变化：'+p);
            await remember(full.hash,full.bytes);
            this.make(state,tracked,'edit',p,Date.now(),{base:f.hash,hash:current.hash});
            f.hash=current.hash;
          }
          continue;
        }
        const candidates=allByPath.get(k)??[], active=candidates.filter(x=>x.alive);
        if(active.length===1&&active[0].path===p&&active[0].hash===current.hash){
          state.local[active[0].id]={path:p,hash:current.hash,deleted:false};
          continue;
        }
        if(candidates.length||historicalPaths.has(k)) throw Error('发现同名、已移动或已删除路径上的未登记本地文件，未覆盖：'+p+'。可改名后导入，或用版本历史明确恢复。');
      
        const id=crypto.randomUUID();
        const full=current.bytes?current:await inspector.scan(p,true);
        if(full?.hash!==current.hash)throw Error('文件在检查中发生变化：'+p);
        await remember(full.hash,full.bytes);
        this.make(state,id,'edit',p,Date.now(),{base:null,hash:current.hash});
        state.local[id]={path:p,hash:current.hash,deleted:false};
      }
      const extra=await deriveExtras(this,{state,files,get,remember});
      if(state.pending.length!==oldPending){projection=await projectFiles(all(),get,remember,projection.next,scanStats);files=projection.files;}
      state.projection=projection.next;
      const livePaths=new Map(), targets=new Map();
      for(const f of files.values())if(f.alive&&this.inScope(f.path)){
        const k=keyPath(f.path);
        if(livePaths.has(k)) throw Error('有两篇不同的笔记使用同一个路径：'+f.path+'。未覆盖任何本地文件。');
        livePaths.set(k,f.id);targets.set(f.id,f);
      }
      for(const path of extra.dirsMake)if(livePaths.has(keyPath(path)))throw Error('同一路径既有文件又有目录：'+path);
      for(const f of targets.values()){
        const p=f.path.split('/');p.pop();
        while(p.length){if(livePaths.has(keyPath(p.join('/')))) throw Error('文件与目录路径冲突：'+f.path);p.pop();}
      }
      const actions=[];
      for(const [id,f] of Object.entries(state.local)){
        const remote=files.get(id);
        if(f.outside||!this.inScope(f.path)||!remote||!this.inScope(remote.path))continue;
        if(remote.alive)continue;
        if(!f.deleted){
          const from=await inspector.scan(f.path);
          if(from&&from.hash!==f.hash)throw Error('删除前发现文件已改动：'+f.path);
          actions.push({kind:'delete',id,from:f.path,old:from?.hash??null});
        }
      }
      for(const f of targets.values()){
        const prior=state.local[f.id];
        // A move out of a selected scope never moves/removes files on this device.
        if(prior?.outside)continue;
        const from=prior&&!prior.deleted&&this.inScope(prior.path)?prior.path:null;
        const local=from?await inspector.scan(from):null;
        if(local&&local.hash!==prior.hash)throw Error('文件在同步期间已改动：'+from);
        const toCurrent=from===f.path?local:await inspector.scan(f.path);
        if(toCurrent&&from!==f.path) throw Error('目标路径已被别的文件占用：'+f.path);
        if(from&&from!==f.path&&keyPath(from)===keyPath(f.path))throw Error('不支持仅改变文件名大小写的重命名：'+from);
        if(from===f.path&&local?.hash===f.hash)continue;
        const bytes=await get(f.hash);if(bytes.byteLength>MAX)throw Error('远程文件超过 64 MiB 大小限制：'+f.path);
        actions.push({kind:local&&from!==f.path?'move':local?'update':'download',id:f.id,from:local?from:null,to:f.path,old:local?.hash??null,hash:f.hash,merged:!!f.merged});
      }
      const pending=[...state.pending], lines=[...pending.map(o=>this.operationLabel(o)),...actions.map(a=>({delete:'移入回收站',move:'移动',update:'更新',download:'下载'}[a.kind]+'：'+(a.from??a.to)+(a.kind==='move'?' → '+a.to:'')))];
      lines.push(...extra.dirsMake.map(p=>'创建目录：'+p),...extra.dirsRemove.map(p=>'清理空目录（只在为空时）：'+p));
      const changed=new Set([...pending.map(o=>o.file),...actions.map(a=>a.id)]);
      const checked=new Set([...scanned].map(keyPath));
      for(const f of files.values())if(f.alive&&this.inScope(f.path))checked.add(keyPath(f.path));
      for(const o of pending)checked.add(keyPath(o.path));
      for(const a of actions)if(a.from||a.to)checked.add(keyPath(a.from??a.to));
      const unchanged=new Set([...checked]);
      for(const f of files.values())if(changed.has(f.id))unchanged.delete(keyPath(f.path));
      for(const a of actions){if(a.from)unchanged.delete(keyPath(a.from));if(a.to)unchanged.delete(keyPath(a.to));}
      state.facts=inspector.export();
      if(deep)state.lastDeep=now;
      return {existing,state,ops,payloads,get,pending,actions,lines,canceled,checked:checked.size,skipped:unchanged.size,inspector,extra};
    }finally{if(diag)diag.ms.local+=performance.now()-startLocal;}
  }
  operationLabel(o){
    const folder=relDir(o.path);
    if(folder!==null)return (o.kind==='delete'?'记录目录删除：':'记录目录：')+folder;
    return ({edit:'上传版本',move:'上传移动',delete:'上传删除'}[o.kind])+'：'+o.path;
  }
  sync(preview,source='manual',force=false){
    if(!this.active||this.netBusy)return this.tail;
    this.netBusy=true;
    const auto=source==='timer';
    let note;
    const show=(message)=>{note?.setMessage(message);};
    if(!auto){
      this.currentNotice?.hide();
      this.currentNotice=note=preview?undefined:pluginNotice('正在同步…',0);
    }
    if(!preview)this.updateBar(true);
    return this.queue(async()=>{
      let r,p,changed=0,summary='';
      const clock=performance.now();
      const run={id:crypto.randomUUID(),when:Date.now(),source,mode:preview?'preview':'sync',result:'running',error:'',checked:0,skipped:0,uploaded:0,downloaded:0,referenced:0,rows:[],more:0,
        ms:{local:0,remote:0,transfer:0,mirror:0,total:0},cache:{reads:0,hits:0,replayed:0,reused:0,remoteFetched:0}};
      const timed=async(phase,fn)=>{
        const start=performance.now();
        try{return await fn();}finally{run.ms[phase]+=performance.now()-start;}
      };
      try{
        // Write a start marker for a manual run; automatic zero-change runs
        // don't need this extra full state write.
        if(!auto)await this.record(run);
        r=await timed('remote',()=>this.remoteForSync());
        p=await this.plan(r,!preview,run,force);
        run.checked=p.checked;run.skipped=p.skipped;
        const deletes=new Set([...p.actions.filter(a=>a.kind==='delete').map(a=>a.from),...p.pending.filter(o=>o.kind==='delete').map(o=>relDir(o.path)??o.path),...p.extra.dirsRemove]);
        const limit=this.state.config.deleteLimit??99;
        const over=deletes.size>limit;
        for(const path of p.canceled.paths)this.row(run,'跳过：未同步的编辑已改回原样 · '+path);
        if(preview){
          for(const line of p.lines)this.row(run,'预计 '+line);
          const lines=p.lines.length?[...p.lines]:['没有需要同步的变更。'];
          if(over)lines.unshift('当前删除量超出安全上限。「立即同步」会停止。');
          new Lines(this.app,'同步预览',lines).open();
          run.result='preview';
        }else if(over){
          run.result='blocked';run.error='本轮涉及 '+deletes.size+' 个文件或目录的删除，超过上限 '+limit+'。请先预览核对；确认是你有意删除时，可在设置调整上限后再同步。';
          this.state.lastResult='failed';summary='已停止同步：'+run.error;show(summary);
        }else{
          await timed('transfer',()=>this.apply(p,r,run));
          this.state.lastSuccess=Date.now();this.state.lastResult='success';run.result='success';
          changed=new Set([...p.pending.map(o=>o.file),...p.actions.map(a=>a.id),...p.extra.dirsMake,...p.extra.dirsRemove]).size;
          try{
            await timed('mirror',async()=>{
              const opRevision=async ops=>hash(enc(ops.map(o=>o.id).sort().join('\n')));
              // This is the complete remote list already checked by the
              // planner plus operations just durably published by this run.
              const revision=await opRevision(Object.values(this.state.remote));
              const last=this.state.mirrorConfirmed;
              if(!force&&last?.revision===revision&&Date.now()>=last.when&&Date.now()-last.when<DEEP_INTERVAL){
                run.mirror={written:0,removed:0};return;
              }
              const mirror=new Mirror(r,this.configDir);
              const viewBlob=h=>this.blob(h,r,true);
              run.mirror=await mirror.publish(revision,async()=>{
                // Re-read only if the mirror needs actual work; the lock
                // prevents two projectors from publishing out of order.
                const all=await r.readOps(this.state.remote,this.state.cloudCursor??null,{refresh:r.protocol===3});
                const project=await projectFiles(all,viewBlob,(h,b)=>this.keep(h,b),this.state.projection);
                return {files:project.files,revision:await opRevision(all)};
              },viewBlob,force);
              this.state.mirrorConfirmed={revision,when:Date.now()};
            });
            summary=changed?'同步完成：'+changed+' 项有变更':'同步完成：没有变更';
          }catch(e){
            run.mirrorError=printable(e);run.result='warning';this.state.lastResult='warning';
            summary='文件已同步，云端文件目录未更新：'+run.mirrorError;
          }
          if(run.folderIssues||run.draftIssues){
            run.result='partial';this.state.lastResult='partial';
            const pending=[run.folderIssues?run.folderIssues+' 个空目录未能清理':'',run.draftIssues?run.draftIssues+' 个文件有未保存的编辑，已暂缓':'',run.mirrorError?'云端文件目录也未更新':''].filter(Boolean);
            summary='同步部分完成：'+pending.join('；')+'。详情见同步历史。';
          }
          show(summary);
        }
      }catch(e){
        run.result='failed';run.error=printable(e);
        if(!preview)this.state.lastResult='failed';
        summary=(preview?'预览':'同步')+'失败：'+run.error;show(summary);
      }finally{
        if(r)Object.assign(run,r.stats);
        run.ms.total=performance.now()-clock;
        if(!this.active){this.netBusy=false;return;}
        try{await this.record(run);}catch{
          run.result='failed';summary='无法保存本地同步日志，请检查笔记库写入权限';show(summary);
        }
        if(!this.active){this.netBusy=false;return;}
        this.updateBar();
        const issue=['failed','blocked','warning','partial'].includes(run.result);
        if(note)this.dismissLater(note,issue?12000:5500);
        else if(!auto&&issue&&summary)pluginNotice(summary,12000);
        if(auto&&summary){
          if(issue){
            const last=this.lastAutoIssue;
            if(!last||last.msg!==summary||Date.now()-last.at>=10*60*1000){
              this.lastAutoIssue={msg:summary,at:Date.now()};pluginNotice(summary,12000);
            }
          }else if(changed||(run.mirror?.written??0)||(run.mirror?.removed??0)){
            this.lastAutoIssue=undefined;pluginNotice(summary,5500);
          }else this.lastAutoIssue=undefined;
        }
        this.netBusy=false;
      }
    });
  }
  async protect(paths,fn){
    for(const p of paths.filter(Boolean))this.suppressed.set(p,true);
    try{return await fn();}finally{for(const p of paths.filter(Boolean))this.suppressed.delete(p);}
  }
  async ensureParent(path){
    const bits=path.split('/');bits.pop(); let p='';
    for(const b of bits){
      p=p?p+'/'+b:b;
      if(!await this.adapter().exists(p)){
        if(this.isConfig(p+'/'))await this.adapter().mkdir(p);
        else await this.guarded([p],()=>this.app.vault.createFolder(p));
      }
    }
  }
  async writeFile(path,bytes,replace,expectedHash){
    await this.ensureParent(path);
    if(this.isConfig(path)){await this.adapter().writeBinary(path,raw(bytes));return;}
    const f=this.app.vault.getAbstractFileByPath(path);
    const perform=fn=>expectedHash===undefined?this.guarded([path],fn):this.applyGuardedFile(path,expectedHash,[],fn);
    if(replace){if(!(f instanceof TFile))throw Error('要更新的文件已移动：'+path);await perform(()=>this.app.vault.modifyBinary(f,raw(bytes)));}
    else{if(f||await this.adapter().exists(path))throw Error('拒绝覆盖目标路径：'+path);await perform(()=>this.app.vault.createBinary(path,raw(bytes)));}
  }
  async ensureDirectory(path,run){
    if(!dirOK(path,this.configDir))throw Error('目录路径不在同步范围');
    const old=await this.adapter().stat(path);
    if(old){if(old.type!=='folder')throw Error('目录位置被已有文件占用：'+path);return;}
    const ancestors=path.split('/').map((_,i,all)=>all.slice(0,i+1).join('/'));
    await this.protect(ancestors,async()=>{
      await this.ensureParent(path+'/empty.txt');
    });
    if(run)this.row(run,'创建目录 · '+path);
  }
  async removeEmptyFolder(path,run){
    if(!dirOK(path,this.configDir))return;
    const adapter=this.adapter();
    const base=this.boundary.base;
    try{
      const stat=await adapter.stat(path);
      if(stat?.type!=='folder')return;
      const list=await adapter.list(path);
      if(list.files.length||list.folders.length){
        if(run)this.row(run,'保留非空目录 · '+path);return;
      }
      for(const [p,t] of this.removedDirs)if(Date.now()-t>30000)this.removedDirs.delete(p);
      this.removedDirs.set(path,Date.now());
      await this.protect([path],async()=>{
        await this.guard(path);
        return removeDesktopEmpty(base,path,this.nativeFS,this.nativePath);
      });
      if(run)this.row(run,'已清理空目录 · '+path);
    }catch(e){
      this.removedDirs.delete(path);
      if(e?.code==='ENOENT'){try{if(!await adapter.exists(path))return;}catch{}}
      if(run){
        run.folderIssues=(run.folderIssues??0)+1;
        this.row(run,'空目录清理失败 · '+path+' · '+describeDirectoryError(e,base));
      }else throw e;
    }
  }
  async apply(p,r,run){
    // Journal and cache remain durable if a network write only partly succeeds.
    for(const [h,b] of p.payloads)await this.keep(h,b);
    if(!p.existing && !await r.init()) throw Error('另一台设备刚初始化了此前缀，请重新预览');
    this.state=p.state;this.state.bound=true;
    if(run&&this.state.logs[0]?.id===run.id)this.state.logs[0]=run;
    for(const op of p.ops)this.state.remote[op.id]=op;
    if(run&&p.existing&&!p.pending.length&&!p.actions.length&&!p.extra.dirsMake.length&&!p.extra.dirsRemove.length){
      p.inspector.commit();this.verifyOnNext=false;return; // State is saved with the final run record.
    }
    await this.save();
    if(r.protocol===3&&p.pending.length){
      for(const op of p.pending)this.state.attempted[op.id]=true;
      await this.save();
      for(const op of p.pending)await r.publish(op,p.get);
      const committed=await r.commitBatch(p.pending,this.state.remote,this.state.cloudCursor??null);
      this.state.remote=Object.fromEntries(committed.ops.map(op=>[op.id,op]));
      this.state.cloudCursor=committed.cursor;
      const spent=new Set(p.pending.map(op=>op.id));
      this.state.pending=this.state.pending.filter(op=>!spent.has(op.id));
      for(const op of p.pending){
        delete this.state.attempted[op.id];
        if(run)this.row(run,'已同步 · '+this.operationLabel(op));
      }
      await this.save();
    }else{
    for(const op of p.pending){
      this.state.attempted[op.id]=true;await this.save();
      await r.publish(op,p.get);
      if(run)this.row(run,'已同步 · '+this.operationLabel(op));
      delete this.state.attempted[op.id];
      this.state.remote[op.id]=op;
      this.state.pending=this.state.pending.filter(x=>x.id!==op.id);
      await this.save();
    }
    }
    for(const path of p.extra.dirsMake)await this.ensureDirectory(path,run);
    for(const a of p.actions){
      try{
        if(a.from&&this.state.facts)delete this.state.facts[a.from];
        if(a.to&&this.state.facts)delete this.state.facts[a.to];
        const before=a.from?await this.current(a.from):null;
        if(before&&run)run.cache.reads++;
        if(await this.draftIn(a.from,before)){this.deferDraft(run,a.from);continue;}
        if(a.to&&a.to!==a.from&&await this.draftIn(a.to)){this.deferDraft(run,a.to);continue;}
        if((before?.hash??null)!==a.old) throw Error('文件在执行前变了，已停止：'+a.from);
        if(a.to&&a.to!==a.from&&await this.adapter().exists(a.to))throw Error('执行时目标已存在：'+a.to);
        if(before)await this.keep(before.hash,before.bytes);
        if(a.kind==='delete'){
          if(before){
            const f=this.app.vault.getAbstractFileByPath(a.from);
            if(f instanceof TFile)await this.protect([a.from],()=>this.applyGuardedFile(a.from,a.old,['.trash'],()=>this.app.vault.trash(f,false)));
            else if(this.isConfig(a.from))await this.protect([a.from],()=>this.adapter().trashLocal(a.from));
            else throw Error('文件尚未被 Obsidian 索引，未删除：'+a.from);
          }
          if(this.state.local[a.id])this.state.local[a.id].deleted=true;
          if(run)this.row(run,'本地回收站 · '+a.from);
          await this.save();continue;
        }
        const bytes=await p.get(a.hash);
        if(await this.draftIn(a.from)){this.deferDraft(run,a.from);continue;}
        if(a.to&&a.to!==a.from&&await this.draftIn(a.to)){this.deferDraft(run,a.to);continue;}
        if(a.kind==='move'){
          await this.ensureParent(a.to);
          const f=this.app.vault.getAbstractFileByPath(a.from);
          if(f instanceof TFile)await this.protect([a.from,a.to],()=>this.applyGuardedFile(a.from,a.old,[a.to],()=>{
            if(dirtyMarkdown(this.app.workspace,a.to))throw this.draftError(a.to);
            return this.app.vault.rename(f,a.to);
          }));
          else if(this.isConfig(a.from)&&this.isConfig(a.to))await this.protect([a.from,a.to],()=>this.adapter().rename(a.from,a.to));
          else throw Error('文件尚未被 Obsidian 索引，未移动：'+a.from);
          this.state.local[a.id]={path:a.to,hash:before.hash,deleted:false};
          await this.save();
        }
        if(a.kind!=='move'||before.hash!==a.hash)await this.protect(a.to.split('/').map((_,i,parts)=>parts.slice(0,i+1).join('/')),()=>this.writeFile(a.to,bytes,a.kind!=='download',a.old));
        this.state.local[a.id]={path:a.to,hash:a.hash,deleted:false};
        if(run)this.row(run,'本地'+labels[a.kind]+' · '+(a.kind==='move'?a.from+' → ':'')+a.to+(a.merged&&a.hash!==a.old?' · 已合并正文':''));
        await this.save();
      }catch(e){if(e?.code==='DIRTY_EDITOR'){this.deferDraft(run,e.note);continue;}throw e;}
    }
    for(const path of p.extra.dirsRemove)await this.removeEmptyFolder(path,run);
    this.state.dirsKnown=this.localFolders();
    await this.save();
    p.inspector.commit();this.verifyOnNext=false;
  }
  async history(){
    if(!this.state.bound) throw Error('请先初始化同步');
    const r=this.remote();
    const files=await materialize(Object.values(this.state.remote).concat(this.state.pending),h=>this.blob(h,r), (h,b)=>this.keep(h,b));
    const rows=[...files.values()].filter(f=>this.inScope(f.path)).flatMap(f=>f.history.map(v=>({...v,path:f.path,file:f.id}))).sort((a,b)=>b.at-a.at);
    if(!rows.length)return pluginNotice('暂无可恢复的版本。');
    new History(this,rows).open();
  }
  async restore(x){
    if(!this.inScope(x.path))throw Error('此文件已不在同步范围内');
    const current=await this.current(x.path), mem=this.state.local[x.file];
    if(await this.draftIn(x.path,current))throw Error('请先保存或关闭编辑器，再恢复此版本');
    if(current&&(!mem||mem.deleted||mem.path!==x.path||mem.hash!==current.hash))throw Error('目标已被别的文件占用，未覆盖');
    const b=await this.blob(x.hash,this.remote());
    const latest=await this.current(x.path);
    if((latest?.hash??null)!==(current?.hash??null)||await this.draftIn(x.path,latest))throw Error('恢复前文件已经变化，未写入');
    if(current)await this.keep(current.hash,current.bytes);
    await this.protect([x.path],async()=>{await this.writeFile(x.path,b,!!current,current?.hash??null);});
    this.make(this.state,x.file,'edit',x.path,Date.now(),{hash:x.hash,base:current?.hash??null});
    this.state.local[x.file]={path:x.path,hash:x.hash,deleted:false};
    await this.save();
    pluginNotice('版本已恢复，将在下次同步时上传。');
  }
}
