import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { KNOWLEDGE_RELEASE_BYTES_VERSION, MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES, decodeReleaseBytesDescriptor, describeReleaseBytes, verifyReleaseBytes } from '../client/release-bytes.js';
const utf8 = (value: string) => new TextEncoder().encode(value);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('binary, empty and fractional JSON workflow bytes retain exact size and digest', async () => {
  for (const [media,bytes] of [['application/octet-stream',new Uint8Array([0,255,128,13,10])], ['text/plain',utf8('')], ['application/json',utf8('{"crop":0.125,"text":"😀"}')]] as const) {
    const descriptor = await describeReleaseBytes(media,bytes);
    assert.deepEqual(descriptor,{schemaVersion:KNOWLEDGE_RELEASE_BYTES_VERSION,mediaType:media,sizeBytes:bytes.length,sha256:hash(bytes)});
    assert.deepEqual((await verifyReleaseBytes(descriptor,bytes)).bytes,bytes);
  }
});
test('different formatting, corrupted bytes, truncation and missing bytes refuse',async()=>{
  const original=utf8('{"crop":0.125}');const d=await describeReleaseBytes('application/json',original);
  for(const bytes of [utf8('{"crop":0.126}'),utf8('{ "crop":0.125}'),original.slice(0,-1),new Uint8Array()]) await assert.rejects(verifyReleaseBytes(d,bytes),/release_object_bytes_mismatch/);
});
test('verification snapshots both caller descriptor and raw bytes before awaiting',async()=>{
  const original=utf8('selected bytes'),d=await describeReleaseBytes('text/plain',original), mutable={...d}, bytes=original.slice();
  const pending=verifyReleaseBytes(mutable,bytes);mutable.sha256='f'.repeat(64);bytes.fill(0);
  const result=await pending;assert.equal(result.sha256,d.sha256);assert.deepEqual(result.bytes,original);
});
test('descriptor is strict and cannot carry authority or execute accessors',async()=>{
  const d=await describeReleaseBytes('text/plain',utf8('data'));
  for(const x of [{...d,payer:'parent'}, {...d,sizeBytes:-0}, {...d,sizeBytes:0.5}, {...d,sizeBytes:MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES+1}, {...d,sha256:'sha256:'+d.sha256}, {...d,mediaType:'text/html'}, {...d,schemaVersion:'unknown'}, Object.create(d)]) assert.throws(()=>decodeReleaseBytesDescriptor(x),/release_object_bytes_mismatch/);
  let called=false;const accessor={...d};Object.defineProperty(accessor,'sha256',{enumerable:true,get(){called=true;return d.sha256;}});assert.throws(()=>decodeReleaseBytesDescriptor(accessor));assert.equal(called,false);
  const hidden={...d};Object.defineProperty(hidden,'credentials',{value:'test'});assert.throws(()=>decodeReleaseBytesDescriptor(hidden));
});
test('oversize bytes refuse before hashing',async()=>{
  const big=new Uint8Array(MAX_KNOWLEDGE_RELEASE_OBJECT_BYTES+1);await assert.rejects(describeReleaseBytes('application/octet-stream',big),/release_object_bytes_mismatch/);
});
