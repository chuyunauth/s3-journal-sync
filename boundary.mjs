import {validPath,keyPath} from './engine.mjs';

const code=(name,message)=>Object.assign(Error(message),{code:name});
const inside=(root,absolute,p)=>{const rel=p.relative(root,absolute);return !!rel&&rel!=='..'&&!rel.startsWith('..'+p.sep)&&!p.isAbsolute(rel);};
export class VaultBoundary {
  static async create(base,fs,p){
    if(typeof base!=='string'||!p.isAbsolute(base))throw code('UNSAFE_PATH','无法确认笔记库根路径');
    return new VaultBoundary(base,await fs.realpath(base),fs,p);
  }
  constructor(base,root,fs,p){Object.assign(this,{base,root,fs,p});}
  async check(relative){
    if(!validPath(relative))throw code('UNSAFE_PATH','不允许的笔记库相对路径');
    if(this.p.relative(this.root,await this.fs.realpath(this.base))!=='')throw code('UNSAFE_PATH','笔记库根路径已变化，请重新加载插件');
    const parts=relative.split('/');
    let current=this.root;
    for(const [i,segment] of parts.entries()){
      current=this.p.resolve(current,segment);
      if(!inside(this.root,current,this.p))throw code('UNSAFE_PATH','路径超出笔记库：'+relative);
      let st;
      try{st=await this.fs.lstat(current);}
      catch(e){if(e.code==='ENOENT')return;throw e;}
      if(st.isSymbolicLink())throw code('SYMLINK','路径包含符号链接或联接点：'+relative);
      if(i<parts.length-1&&!st.isDirectory())throw code('ENOTDIR','父目录被文件占用：'+relative);
      if(i===parts.length-1&&this.p.relative(current,await this.fs.realpath(current))!=='')throw code('UNSAFE_PATH','路径实际位置不匹配：'+relative);
    }
  }
  wrap(adapter,active){
    const methods=['stat','exists','readBinary','writeBinary','write','mkdir','list','rmdir','trashLocal','rename'];
    const surface={};
    for(const method of methods){
      surface[method]=async (first,...rest)=>{
        active();await this.check(first);
        if(method==='rename')await this.check(rest[0]);
        if(method==='trashLocal')await this.check('.trash');
        active();
        return adapter[method](first,...rest);
      };
    }
    return Object.freeze(surface);
  }
}
export function dirtyMarkdown(workspace,relative,bytes){
  if(!relative||!/\.md$/i.test(relative))return false;
  const views=(workspace.getLeavesOfType?.('markdown')??[]).map(l=>l.view)
    .filter(v=>typeof v?.file?.path==='string'&&keyPath(v.file.path)===keyPath(relative));
  if(!views.length)return false;
  const normalize=t=>t.replace(/\r\n?/g,'\n');
  let disk=null;
  if(bytes)try{disk=normalize(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{}
  return views.some(v=>{
    if(v.getMode?.()==='preview')return false;
    if(disk===null||typeof v.editor?.getValue!=='function')return true;
    try{return normalize(v.editor.getValue())!==disk;}catch{return true;}
  });
}
