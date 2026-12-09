'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {validVersion,compare,planFirmware,selectRelease,assetFor,retryRead,previousFirmware}=require('./esp-release');
test('strict ESP versions and per-target input/version advancement',()=>{
  for(const v of ['01.2.3','1.2.3-dev','1.2.'+'3'.repeat(28),'1.2.3\n',undefined])assert.equal(validVersion(v),false,String(v));
  assert.equal(compare('1.2.10','1.2.9'),1);
  const target={version:'1.2.3',sourceDigest:'a'.repeat(64)},same={version:'1.2.3',sourceDigest:target.sourceDigest};
  assert.deepEqual(planFirmware(target,undefined),{skip:false});
  assert.deepEqual(planFirmware(target,same),{skip:true});
  assert.deepEqual(planFirmware(target,same,{}),{skip:false});
  assert.throws(()=>planFirmware(target,{...same,sourceDigest:'b'.repeat(64)}),/without a target version bump/);
  assert.throws(()=>planFirmware({...target,version:'1.2.4'},same),/without a build input change/);
  assert.throws(()=>planFirmware({...target,version:'1.2.2'},same),/backwards/);
});
test('current public firmware tag is never its own feature-line baseline',()=>{
  const ctx={tag:'pe20261209-01'},target={id:'ble-relay',version:'0.5.0'};
  // A regression would attempt a network download here instead of returning no baseline.
  assert.equal(previousFirmware(ctx,{},target,[{tag_name:ctx.tag,draft:false,assets:[{name:'meowlink-ble-relay-esp32c5-0.5.0.tar.gz'}]}]),undefined);
});
test('immutable assets and bounded read-after-write verification',()=>{
  const name='firmware.tar.gz',asset={name,state:'uploaded',digest:'sha256:'+'a'.repeat(64)},releases=[{tag_name:'old',draft:false,assets:[asset]}];
  assert.throws(()=>selectRelease(releases,'new',name),/advance/);
  assert.throws(()=>assetFor({assets:[asset,asset]},name),/Duplicate/);
  let calls=0;const delays=[];
  assert.equal(retryRead(()=>++calls,x=>x===3,x=>delays.push(x)),3);assert.deepEqual(delays,[2000,4000]);
  assert.throws(()=>retryRead(()=>{throw new Error('offline');},()=>true,()=>{}),/offline/);
});
