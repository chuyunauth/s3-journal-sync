import {AwsClient} from 'aws4fetch';
import {HEX,UUID,enc,raw,hash,validate} from './engine.mjs';
import {META_PREFIX,FORMAT_KEY,FORMAT_MARK,validBucket} from './layout.mjs';

const decode=new TextDecoder();
const HEAD='head-v3.json';
const headBytes=tail=>enc(JSON.stringify({format:'s3-journal-root-v3',tail}));
const writeTag=value=>{if(typeof value!=='string')return null;const v=value.trim().replace(/^"|"$/g,'');return /^[a-zA-Z0-9._-]{1,128}$/.test(v)?'"'+v+'"':null;};
const esc=s=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
export const READ_OP_CONCURRENCY=8;
const retryable=new Set([408,429,500,502,503,504]);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export class Remote {
  constructor(config,credentials,request,parse=(x)=>new DOMParser().parseFromString(x,'application/xml'),active=()=>{}){
    let u;try{u=new URL(config.endpoint);}catch{throw Error('请填写有效的 S3 终结点');}
    const bucket=config.bucket?.trim();
    if(u.protocol!=='https:' || u.username || u.password || u.search || u.hash || u.pathname!=='/') throw Error('S3 终结点必须是 HTTPS 服务根地址');
    if(!validBucket(bucket)) throw Error('存储桶名称无效：只用小写字母、数字和连字符，长度 3–63 位');
    if(!/^[a-z0-9-]{1,50}$/.test(config.region??'')) throw Error('区域无效');
    if(!credentials?.accessKeyId || !credentials?.secretAccessKey) throw Error('请先填写 S3 密钥');
    this.prefix=META_PREFIX;
    u.pathname='/'+esc(bucket)+'/';
    this.root=u.href;
    this.parse=parse; this.request=request; this.active=active;
    this.stats={uploaded:0,downloaded:0,referenced:0,classA:0,classB:0,free:0};
    this.confirmed=new Set();
    this.aws=new AwsClient({...credentials,region:config.region,service:'s3',retries:0});
  }
  async req(method,key='',query,bytes,headers={},cleanup=false){
    if(!cleanup)this.active();
    const url=new URL(this.root+key.split('/').map(esc).join('/'));
    for(const [k,v] of Object.entries(query??{})) url.searchParams.set(k,v);
    const body=bytes===undefined?undefined:raw(bytes);
    if(bytes) headers={...headers,'x-amz-content-sha256':await hash(bytes)};
    const signed=await this.aws.sign(url.href,{method,headers,body});
    const signedHeaders=Object.fromEntries([...signed.headers].filter(([name])=>name!=='host'&&name!=='content-length'));
    if(!cleanup)this.active();
    if(method==='PUT'||method==='POST'||query?.['list-type'])this.stats.classA++;
    else if(method==='GET'||method==='HEAD')this.stats.classB++;
    else if(method==='DELETE')this.stats.free++;
    let r;try{r=await this.request({method,url:signed.url,headers:signedHeaders,body,throw:false});}
    catch{throw Error('无法连接 S3 终结点，请检查地址、网络或 TLS 证书');}
    const pairs=r.headers&&typeof r.headers.entries==='function'?[...r.headers.entries()]:Object.entries(r.headers??{});
    const responseHeaders=Object.create(null);
    for(const [name,value] of pairs){
      const k=name.toLowerCase();
      if(Object.hasOwn(responseHeaders,k))responseHeaders[k]=null;
      else responseHeaders[k]=Array.isArray(value)&&value.length===1?value[0]:value;
    }
    return {status:r.status,bytes:new Uint8Array(r.arrayBuffer??new ArrayBuffer(0)),headers:responseHeaders};
  }
  status(r,what,ok=[200]){
    if(ok.includes(r.status))return;
    // Never show the server's full response or request URL: they can contain secrets.
    const code=decode.decode(r.bytes.slice(0,8192)).match(/<Code>([A-Za-z]+)<\/Code>/)?.[1];
    let help='';
    if(['InvalidAccessKeyId','SignatureDoesNotMatch','InvalidToken','ExpiredToken','InvalidSecurity'].includes(code)||r.status===401)help='：访问密钥、会话令牌或签名无效';
    else if(r.status===403)help='：访问被拒绝，请检查密钥和此前缀的权限';
    else if(r.status===404||code==='NoSuchBucket')help='：未找到资源，请检查存储桶和终结点';
    throw Error(what+'失败（S3 HTTP '+r.status+'）'+help);
  }
  async testConnection(bound=false,expected){
    const nonempty=(await this.list('',1)).length>0;
    const prefix='连接成功：';
    if(!nonempty&&!bound)return prefix+'空桶，可在首次同步时初始化；未验证写入权限';
    try{
      const exists=await this.inspect(bound,expected,nonempty);
      return prefix+(exists?'已识别此插件的同步记录，可加入同步；未验证写入权限':'空桶，可在首次同步时初始化；未验证写入权限');
    }catch(e){
      return prefix+'暂不能同步。'+e.message;
    }
  }
  async listObjectTag(key){
    const r=await this.req('GET','',{'list-type':'2',prefix:key,'max-keys':'2'});
    this.status(r,'读取对象版本号');
    const xml=this.parse(decode.decode(r.bytes));
    if(xml.documentElement?.localName!=='ListBucketResult'||xml.getElementsByTagName('parsererror').length)throw Error('S3 对象列表格式无效');
    const get=(root,name)=>root.getElementsByTagNameNS('*',name)[0]?.textContent;
    const matches=Array.from(xml.getElementsByTagNameNS('*','Contents')).filter(x=>get(x,'Key')===key);
    if(matches.length>1)throw Error('对象版本号不唯一');
    return matches.length?get(matches[0],'ETag'):null;
  }
  async list(prefix,max=0){
    const found=[]; let token=''; const seen=new Set();
    do {
      const query={'list-type':'2',prefix};
      if(max) query['max-keys']=String(max);
      if(token) query['continuation-token']=token;
      const r=await this.req('GET','',query);
      this.status(r,'列举对象');
      const xml=this.parse(decode.decode(r.bytes));
      if(xml.documentElement?.localName!=='ListBucketResult' || xml.getElementsByTagName('parsererror').length) throw Error('S3 列表返回无效，未应用同步');
      const get=(root,name)=>root.getElementsByTagNameNS('*',name)[0]?.textContent;
      for(const n of xml.getElementsByTagNameNS('*','Contents')){
        const key=get(n,'Key');
        if(!key?.startsWith(prefix)) throw Error('存储服务返回了请求范围以外的对象，已停止同步');
        found.push(key);
      }
      const more=get(xml,'IsTruncated');
      if(more!=='true' && more!=='false') throw Error('存储服务未返回完整的分页信息，已停止同步');
      if(max || more==='false') break;
      token=get(xml,'NextContinuationToken');
      if(!token || seen.has(token)) throw Error('S3 分页不完整，未应用同步');
      seen.add(token);
    } while(token);
    return found;
  }
  async readHead(){
    const r=await this.req('GET',this.prefix+HEAD);
    if(r.status===404)return null;
    this.status(r,'读取远端变更索引');
    if(r.bytes.byteLength>2048)throw Error('远端索引头格式无效');
    let value;try{value=JSON.parse(decode.decode(r.bytes));}catch{throw Error('远端索引头格式无效');}
    if(value?.format!=='s3-journal-root-v3'||!(value.tail===null||UUID.test(value.tail)))throw Error('远端索引头版本无效');
    return {...value,etag:writeTag(r.headers.etag),bytes:r.bytes};
  }
  async inspect(bound=false,expected,knownNonempty){
    if(expected!==2){
      this.head=await this.readHead();
      if(this.head){this.protocol=3;return true;}
      if(expected===3)throw Error('已绑定的桶缺少远端索引，已停止。不要清桶或补写标记，请先检查备份');
    }
    const r=await this.req('GET',this.prefix+FORMAT_KEY);
    if(r.status===404){
      if(bound)throw Error('已绑定的桶缺少同步标记，已停止。不要清桶或补写标记，请先检查备份');
      if(knownNonempty??((await this.list('',1)).length>0))throw Error('这个桶非空，但没有本插件的同步标记。不会导入、覆盖或删除现有对象；请新建一个专用空桶。');
      this.protocol=3;return false;
    }
    this.status(r,'读取同步标记');
    if(decode.decode(r.bytes)!==FORMAT_MARK)throw Error('桶的同步格式不兼容；没有修改任何对象');
    this.protocol=2;return true;
  }
  async init(){
    if(this.protocol===2)throw Error('不会在旧协议下初始化新桶');
    const r=await this.req('PUT',this.prefix+HEAD,null,headBytes(null),{'if-none-match':'*','content-type':'application/json'});
    if(r.status===412)return false;
    this.status(r,'初始化远端索引',[200,201,204]);
    this.head={tail:null,etag:writeTag(r.headers.etag),bytes:headBytes(null)};
    return true;
  }
  async put(key,bytes){
    const r=await this.req('PUT',this.prefix+key,null,bytes,{'if-none-match':'*','content-type':'application/octet-stream'});
    if(r.status===412){
      const old=await this.req('GET',this.prefix+key);
      this.status(old,'验证已有对象');
      if((await hash(old.bytes))!==(await hash(bytes))) throw Error('远程对象已存在且不一致，已停止同步');
      return false;
    }
    this.status(r,'写入对象',[200,201,204]);
    return true;
  }
  async getBlob(h){
    if(!HEX.test(h)) throw Error('非法内容哈希');
    const r=await this.req('GET',this.prefix+'blobs/'+h);
    this.status(r,'读取文件内容');
    if(await hash(r.bytes)!==h) throw Error('S3 文件内容校验未通过');
    this.stats.downloaded++;
    this.confirmed.add(h);
    return r.bytes;
  }
  async readOp(key,id){
    for(let attempt=0;;attempt++){
      let r;
      try{r=await this.req('GET',key);}
      catch(e){
        if(attempt>=2)throw e;
        await sleep(140*(2**attempt));continue;
      }
      if(retryable.has(r.status)&&attempt<2){
        const sec=Number(r.headers?.['retry-after']);
        const base=140*(2**attempt);
        await sleep(Math.max(base,Number.isFinite(sec)&&sec>0?Math.min(2000,sec*1000):0));
        continue;
      }
      this.status(r,'读取操作日志');
      if(r.bytes.byteLength>8192)throw Error('远程操作记录过大');
      let op;try{op=JSON.parse(decode.decode(r.bytes));}catch{throw Error('远程操作日志格式无效，未应用本次同步');}
      return validate(op,id);
    }
  }
  async fetchOps(pending,ops){
    let next=0, failure;
    const worker=async()=>{
      while(!failure&&next<pending.length){
        const {index,key,id}=pending[next++];
        try{ops[index]=await this.readOp(key,id);}
        catch(e){failure??=e;}
      }
    };
    // Wait for in-flight requests before finishing, including on failure.
    await Promise.all(Array.from({length:Math.min(READ_OP_CONCURRENCY,pending.length)},worker));
    if(failure)throw failure;
    return ops;
  }
  async readLegacyOps(cached){
    const p=this.prefix+'ops/', keys=await this.list(p);
    const ids=new Set(), ops=new Array(keys.length), pending=[];
    for(const [index,key] of keys.entries()){
      const id=key.slice(p.length);
      if(!UUID.test(id)||ids.has(id))throw Error('远程操作索引无效');
      ids.add(id);
      if(Object.hasOwn(cached,id))ops[index]=validate(cached[id],id);
      else pending.push({index,key,id});
    }
    for(const id of Object.keys(cached))if(!ids.has(id))throw Error('远程操作日志缺失，未应用本次同步');
    return this.fetchOps(pending,ops);
  }
  async readOps(cached,cursor=null,{refresh=false,audit=false}={}){
    if(this.protocol!==3)return this.readLegacyOps(cached);
    if(refresh)this.head=await this.readHead();
    if(!this.head)throw Error('远端索引缺失，未应用同步');
    if(cursor!==null&&!UUID.test(cursor))throw Error('本地同步游标无效');
    const target=this.head.tail, seen=new Set(), newIDs=new Set();
    let batch=target;
    while(batch!==cursor){
      if(batch===null||seen.has(batch)||seen.size>=100000)throw Error('远端索引链断开，未应用同步');
      seen.add(batch);
      const r=await this.req('GET',this.prefix+'batches/'+batch);
      this.status(r,'读取远端操作批次');
      if(r.bytes.byteLength>2*1024*1024)throw Error('远端操作批次过大');
      let value;try{value=JSON.parse(decode.decode(r.bytes));}catch{throw Error('远端操作批次无效');}
      if(value?.id!==batch||!(value.prev===null||UUID.test(value.prev))||!Array.isArray(value.ids)||!value.ids.length)throw Error('远端操作批次无效');
      for(const id of value.ids){
        if(!UUID.test(id)||newIDs.has(id))throw Error('远端操作编号重复或无效');
        newIDs.add(id);
      }
      batch=value.prev;
    }
    if(audit){
      const keys=new Set(await this.list(this.prefix+'ops/'));
      for(const id of [...Object.keys(cached),...newIDs])if(!keys.has(this.prefix+'ops/'+id))throw Error('远程操作日志缺失，未应用本次同步');
    }
    const ops=Object.entries(cached).map(([id,op])=>validate(op,id)), pending=[];
    for(const id of newIDs)if(!Object.hasOwn(cached,id))pending.push({index:ops.length+pending.length,key:this.prefix+'ops/'+id,id});
    return this.fetchOps(pending,ops);
  }
  async commitBatch(staged,cached,cursor){
    if(this.protocol!==3)throw Error('旧格式不使用提交索引');
    let used=cached, known=cursor;
    for(let attempt=0;attempt<6;attempt++){
      if(attempt){
        const current=await this.readOps(used,known,{refresh:true});
        used=Object.fromEntries(current.map(op=>[op.id,op]));known=this.head.tail;
      }
      const fresh=staged.filter(op=>!Object.hasOwn(used,op.id));
      if(!fresh.length)return {ops:Object.values(used),cursor:known};
      const head=this.head;
      if(!head||head.tail!==known)throw Error('索引与操作记录不一致，未提交');
      const tag=head.etag??writeTag(await this.listObjectTag(this.prefix+HEAD));
      if(!tag)throw Error('远端索引没有可验证的 ETag，未提交');
      if(!head.etag){
        const probe=await this.req('GET',this.prefix+HEAD,null,undefined,{'if-match':tag});
        if(probe.status===412)continue;
        this.status(probe,'核验远端索引');
        if(await hash(probe.bytes)!==await hash(head.bytes))continue;
      }
      let tail=known;
      // Bound individual JSON objects, even on a very large first upload.
      for(let i=0;i<fresh.length;i+=8192){
        const id=crypto.randomUUID();
        await this.put('batches/'+id,enc(JSON.stringify({id,prev:tail,ids:fresh.slice(i,i+8192).map(op=>op.id)})));
        tail=id;
      }
      const next=headBytes(tail);
      const r=await this.req('PUT',this.prefix+HEAD,null,next,{'if-match':tag,'content-type':'application/json'});
      if(r.status===412)continue;
      this.status(r,'提交远端变更索引',[200,201,204]);
      this.head={tail,etag:writeTag(r.headers.etag),bytes:next};
      return {ops:[...Object.values(used),...fresh],cursor:tail};
    }
    throw Error('其他设备正在更新远端索引，本次未提交；本地操作仍保留，请重试');
  }
  async ensureBlob(h,load){
    if(!HEX.test(h))throw Error('非法内容哈希');
    if(this.confirmed.has(h)){this.stats.referenced++;return;}
    const key='blobs/'+h;
    const existing=await this.req('HEAD',this.prefix+key);
    if(existing.status===404){
      if(await this.put(key,await load(h)))this.stats.uploaded++;
      else this.stats.referenced++;
    }else{
      this.status(existing,'检查已存在的正文');
      this.stats.referenced++;
    }
    this.confirmed.add(h);
  }
  async publish(op,blob){
    if(op.kind==='edit'){
      if(op.base) await this.ensureBlob(op.base,blob);
      await this.ensureBlob(op.hash,blob);
    }
    await this.put('ops/'+op.id,enc(JSON.stringify(op)));
  }
}
