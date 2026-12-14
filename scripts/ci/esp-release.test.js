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
  const ctx={tag:'pe20261209-01'},target={id:'ble-relay',target:'esp-idf-esp32c5',version:'0.5.0'};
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

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');

// Exercise the actual phase handoffs without invoking GitHub, a compiler or a signer.
function fixture(t, {s3Version='1.2.3', c5Version='1.2.3', previous=[], draft=[], boards=['esp32s3','esp32c5']}={}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'esp-worker-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
  const ctx = {root,channel:'plugin-firmware',tag:'pe20261209-02',product:{sourceTag:'t20261209-02'},
    file:path.join(root,'context'),contextSha256:sha256('context'),stateFile:path.join(root,'state.json')};
  fs.writeFileSync(ctx.file,'context');
  const plugins = [
    {id:'thread',displayName:'Thread',firmwareTargets:boards},
    {id:'ble-relay',displayName:'BLE Relay',firmwareTargets:['esp32c5']},
  ];
  const versions = {'esp-idf-esp32s3':s3Version,'esp-idf-esp32c5':c5Version};
  for(const plugin of plugins) {
    plugin.directory = path.join(root,plugin.id);
    for(const platform of plugin.firmwareTargets) {
      const dir = path.join(plugin.directory,platform);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,'target.json'),JSON.stringify({platform}));
    }
  }
  const asset = name => ({name,state:'uploaded',digest:'sha256:'+sha256(name)});
  const releases = [{tag_name:'pe20261209-01',draft:false,assets:previous.map(p=>asset(p.name))}];
  if(draft.length)releases.push({tag_name:ctx.tag,draft:true,assets:draft.map(asset)});
  const checks=[], builds=[], signatures=[], uploads=[];
  function execute(command,args) {
    const arg = flag => args[args.indexOf(flag)+1];
    if(command==='npm'||command==='minisign')return '';
    if(command==='gh') {
      if(args[0]==='api')return releases.map(r=>JSON.stringify(r)).join('\n');
      if(args[1]==='create')releases.push({tag_name:ctx.tag,draft:true,assets:[]});
      else if(args[1]==='download')fs.writeFileSync(arg('--output'),arg('--pattern'),{flag:'wx'});
      else if(args[1]==='upload') {
        const name=path.basename(args.at(-1));
        uploads.push(name);
        releases.at(-1).assets.push(asset(name));
      } else if(args[1]==='edit')releases.at(-1).draft=false;
      else assert.fail(args.join(' '));
      return '';
    }
    if(command==='curl')return fs.writeFileSync(arg('--output'),path.basename(args.at(-1)),{flag:'wx'});
    assert.equal(command,'python3');
    if(args[0]==='-c') {
      if(args[1].includes('source_digest'))return 'a'.repeat(64);
      const name=fs.readFileSync(args.at(-1),'utf8');
      const {platform,version,digest}=previous.find(p=>p.name===name);
      const manifest=JSON.stringify({kind:'meow.node.firmware-manifest',pluginId:'thread',platform,version,
        nodeMetadata:{build:{sourceSha256:digest}}});
      return JSON.stringify({schemaVersion:1,kind:'meow.node.firmware-manifest-bundle',manifest,signature:'fixture'});
    }
    if(args[1]==='sign')signatures.push(arg('--bundle'));
    else if(args.includes('--build-dir'))builds.push([arg('--build-dir'),arg('--manifest-bundle')]);
    else if(args[1]==='pack')fs.writeFileSync(arg('--archive'),path.basename(arg('--archive')),{flag:'wx'});
    else assert.equal(args[1],'verify');
    return '';
  }
  const stubs = {
    'node:child_process':{execFileSync:execute},
    './prepare-plugin-sources':{preparePluginSources:()=>({plugin_dir:root,source_tag:ctx.product.sourceTag,plugin_revision:'abc'})},
    './prepare-matter-sources':{git:(_dir,cmd)=>cmd==='status'?'':'abc',assertSnapshot:()=>{}},
    [path.join(root,'scripts/lib/plugins')]:{loadPlugins:()=>plugins,loadPlugin:id=>plugins.find(p=>p.id===id)},
    [path.join(root,'scripts/lib/plugin-versions')]:{
      versionSourcePath:(dir,name)=>path.join(dir,name,'target.json'),
      resolvePluginTarget:(plugin,coordinate)=>({version:plugin.id==='thread'?versions[coordinate]:'0.5.0'}),
    },
    [path.join(root,'scripts/release/check-feature-line-readiness')]:{
      verifyCi:({plugin,target,previousVersion})=>checks.push([plugin.id,target,previousVersion]),
    },
  };
  const sandbox = {module:{},Buffer,process:{env:{}},require:id=>stubs[id]||require(id)};
  vm.runInNewContext(fs.readFileSync(require.resolve('./esp-release'),'utf8'),sandbox);
  const worker = sandbox.module.exports;
  ctx.orchestrator='abc';
  return {root,checks,signatures,builds,uploads,
    prepare() {worker.prepare(ctx);return JSON.parse(fs.readFileSync(ctx.stateFile));},
    finish(state) {
      sandbox.process.env.PLUGIN_CATALOG_PRIVATE_KEY_B64=Buffer.from('fixture').toString('base64');
      worker.sign(ctx,state); worker.build(ctx,state); worker.publish(ctx,state);
    }};
}

const s3='meowlink-thread-esp32s3-1.2.3.tar.gz', c5='meowlink-thread-esp32c5-1.2.3.tar.gz';
const relay='meowlink-ble-relay-esp32c5-0.5.0.tar.gz';
test('equal Thread board versions and BLE Relay have independent builds, notes and both readbacks',t=>{
  const f=fixture(t);
  const state=f.prepare();
  assert.deepEqual(state.targets.map(x=>x.assetName),[s3,c5,relay]);
  for(const key of ['build','bundle','archive'])assert.equal(new Set(state.targets.map(x=>x[key])).size,3);
  f.finish(state);
  assert.deepEqual(f.signatures,state.targets.map(x=>x.bundle));
  assert.deepEqual(f.builds,state.targets.map(x=>[x.build,x.bundle]));
  assert.deepEqual(f.uploads,[s3,c5,relay]);
  for(const name of f.uploads)for(const stage of ['upload','public'])
    assert.equal(fs.readFileSync(path.join(f.root,stage+'-verified-'+name),'utf8'),name);
  const notes=fs.readFileSync(path.join(f.root,'firmware-notes.md'),'utf8');
  assert.match(notes,/Thread 1\.2\.3: ESP32-S3, 16 MB flash, 8 MB PSRAM/);
  assert.match(notes,/Thread 1\.2\.3: ESP32-C5, 32 MB flash, 8 MB PSRAM/);
  assert.match(notes,/BLE Relay 0\.5\.0: ESP32-C5, 32 MB flash, 8 MB PSRAM/);
});
test('each board selects its own signed baseline, skips unchanged inputs and resumes a draft',t=>{
  const f=fixture(t,{s3Version:'1.2.4',previous:[
    {name:s3,platform:'esp32s3',version:'1.2.3',digest:'b'.repeat(64)},
    {name:c5,platform:'esp32c5',version:'1.2.3',digest:'a'.repeat(64)},
  ],draft:[relay]});
  const state=f.prepare();
  assert.deepEqual(f.checks,[['thread','esp-idf-esp32s3','1.2.3'],['ble-relay','esp-idf-esp32c5',undefined]]);
  assert.equal(state.targets[1].reuse,true);
  f.finish(state);
  assert.deepEqual(f.uploads,['meowlink-thread-esp32s3-1.2.4.tar.gz']);
  assert.deepEqual(f.builds,[[state.targets[0].build,state.targets[0].bundle]]);
});
test('rejects cross-board signed identities, duplicate coordinates and unsupported boards',t=>{
  assert.throws(()=>fixture(t,{previous:[{name:s3,platform:'esp32c5',version:'1.2.3'}]}).prepare(),/Wrong signed firmware baseline identity/);
  assert.throws(()=>fixture(t,{boards:['esp32s3','esp32s3']}).prepare(),/Duplicate firmware target/);
  assert.throws(()=>fixture(t,{boards:['esp32s2']}).prepare(),/Unimplemented firmware/);
});
test('unchanged S3 does not suppress a C5 patch or BLE Relay',t=>{
  const f=fixture(t,{c5Version:'1.2.5',previous:[
    {name:s3,platform:'esp32s3',version:'1.2.3',digest:'a'.repeat(64)},
    {name:c5,platform:'esp32c5',version:'1.2.3',digest:'c'.repeat(64)},
  ]});
  const state=f.prepare();
  f.finish(state);
  assert.deepEqual(f.uploads,['meowlink-thread-esp32c5-1.2.5.tar.gz',relay]);
  assert.doesNotMatch(fs.readFileSync(path.join(f.root,'firmware-notes.md'),'utf8'),/S3/);
});
