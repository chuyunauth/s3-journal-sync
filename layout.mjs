import {validPath} from './engine.mjs';

export const META_PREFIX='.obsidian-sync/';
export const FORMAT_KEY='format-v2.txt';
export const FORMAT_MARK='s3-journal-root-v2\n';
const bucketRE=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
export const validBucket=name=>typeof name==='string'&&bucketRE.test(name);
export function suggestBucket(vaultName){
  if(typeof vaultName!=='string')return '';
  if(validBucket(vaultName))return vaultName;
  const safe=vaultName.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,63).replace(/-+$/,'');
  return validBucket(safe)?safe:'';
}
const coded=(code,message)=>Object.assign(Error(message),{code});
export async function removeDesktopEmpty(base,relative,fs,path){
  if(!path.isAbsolute(base)||!validPath(relative))throw coded('UNSAFE_PATH','不是可验证的笔记库内目录');
  const root=await fs.realpath(base), parts=relative.split('/');
  let current=root;
  for(const part of parts){
    current=path.resolve(current,part);
    const local=path.relative(root,current);
    if(!local||local==='..'||local.startsWith('..'+path.sep)||path.isAbsolute(local))throw coded('UNSAFE_PATH','路径超出笔记库');
    const s=await fs.lstat(current);
    if(s.isSymbolicLink())throw coded('SYMLINK','目录包含符号链接或联接点，未删除');
    if(!s.isDirectory())throw coded('ENOTDIR','目标不是目录，未删除');
    const real=await fs.realpath(current);
    if(path.relative(current,real)!=='')throw coded('UNSAFE_PATH','目录实际位置与预期不符');
  }
  await fs.rmdir(current); // intentionally no recursive option
}

export function describeDirectoryError(error,base){
  const code=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{1,35}$/.test(error.code)?error.code:'';
  const hints={ENOTEMPTY:'目录仍有文件或子目录',EEXIST:'目录仍有内容',EBUSY:'目录正被占用',EPERM:'系统拒绝删除，可能是占用或权限',EACCES:'没有删除权限',ENOTDIR:'目标不是目录',SYMLINK:'目录是链接或经过链接',UNSAFE_PATH:'路径校验不通过'};
  let msg=typeof error?.message==='string'?error.message:'删除接口没有返回详情';
  if(typeof base==='string'&&base)msg=msg.split(base).join('[笔记库]');
  if(error?.path&&typeof error.path==='string')msg=msg.split(error.path).join('[该目录]');
  msg=msg.replace(/[\u0000-\u001f]+/g,' ').slice(0,200);
  return (code?code+' · ':'')+(hints[code]?hints[code]+'；':'')+msg;
}
