// Wire format used by the official Feishu long-connection client. Preserve the
// original 64-bit IDs (including IDs above Number.MAX_SAFE_INTEGER) for replies.
const utf8 = new TextEncoder(), decode = new TextDecoder();
function concat(...parts) {
  const bytes = new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
  let offset=0;
  for(const part of parts) { bytes.set(part,offset); offset+=part.length; }
  return bytes;
}
function uint(value) {
  const bytes=[];
  let n=BigInt(value);
  if(n<0n || n>0xffffffffffffffffn) throw Error("bad_integer");
  do { bytes.push(Number(n&127n) | (n>127n?128:0)); n>>=7n; } while(n);
  return Uint8Array.from(bytes);
}
function fields(bytes) {
  let pos=0;
  const values=[];
  const read=()=>{
    let x=0n;
    for(let i=0n;i<70n && pos<bytes.length;i+=7n) {
      const b=bytes[pos++]; x|=BigInt(b&127)<<i;
      if(b<128)return x;
    }
    throw Error("invalid_integer");
  };
  while (pos<bytes.length) {
    const tag=Number(read()), field=tag>>>3;
    if (!field || values.length>100) throw Error("bad_frame");
    if ((tag&7)===0) values.push([field,read()]);
    else if ((tag&7)===2) {
      const n=Number(read());
      if(pos+n>bytes.length)throw Error("truncated_frame");
      values.push([field,bytes.subarray(pos,pos+n)]);pos+=n;
    } else throw Error("unsupported_frame");
  }
  return values;
}
function block(field,value) {
  const bytes=typeof value==="string"?utf8.encode(value):value;
  return concat(uint(field*8+2),uint(bytes.length),bytes);
}
export function encodeFrame({seq=0n,log=0n,service,method,headers,payload,logNew}) {
  return concat(uint(8),uint(seq),uint(16),uint(log),uint(24),uint(service),uint(32),uint(method),
    ...Object.entries(headers).map(([key,value])=>block(5,concat(block(1,key),block(2,value)))),
    payload?block(8,payload):new Uint8Array(), logNew?block(9,logNew):new Uint8Array());
}
export function decodeFrame(data) {
  const items=fields(new Uint8Array(data));
  const obj=Object.fromEntries(items), headers=Object.create(null);
  for (const [n,b] of items) if(n===5) {
    const h=Object.fromEntries(fields(b));headers[decode.decode(h[1])]=decode.decode(h[2]);
  }
  return {seq:obj[1],log:obj[2],service:Number(obj[3]),method:Number(obj[4]),headers,payload:obj[8],logNew:obj[9]};
}
export class Fragments {
  groups=new Map();
  merge({headers,payload},now=Date.now()) {
    const count=Number(headers.sum??1), index=Number(headers.seq??0), id=headers.message_id;
    if (!Number.isInteger(count) || count<1 || count>64 || !Number.isInteger(index) || index<0 ||
        index>=count || !payload || payload.length>512*1024) throw Error("invalid_fragment");
    if(count===1) return JSON.parse(decode.decode(payload));
    for(const [k,g] of this.groups)if(now-g.at>60000)this.groups.delete(k);
    if(!id || (!this.groups.has(id) && this.groups.size>=16)) throw Error("fragment_limit");
    const group=this.groups.get(id)??{at:now,parts:Array(count).fill(null)};
    if(group.parts.length!==count)throw Error("fragment_mismatch");
    group.parts[index]=payload;
    if(group.parts.reduce((n,p)=>n+(p?.length??0),0)>512*1024)throw Error("event_size");
    if(group.parts.includes(null)){this.groups.set(id,group);return null;}
    this.groups.delete(id);
    return JSON.parse(decode.decode(concat(...group.parts)));
  }
}

export function ping(service) { return encodeFrame({service,method:0,headers:{type:"ping"}}); }
export function ack(frame,ok,ms) {
  return encodeFrame({...frame,headers:{...frame.headers,biz_rt:String(ms)},
    payload:utf8.encode(JSON.stringify({code:ok?200:500}))});
}
