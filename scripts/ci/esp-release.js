"use strict";
// A shared firmware worker. The invocation file carries task paths; only sign
// receives a publisher secret, and prepare/publish receive GitHub credentials.
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),crypto=require("node:crypto");
const {execFileSync}=require("node:child_process");
const {parseArgs}=require("node:util");
const {resolveProductTag}=require("./resolve-product-tag");
const {prepareMatterSources,assertSnapshot,git}=require("./prepare-matter-sources");
const {preparePluginSources}=require("./prepare-plugin-sources");
const run=(command,args,options={})=>{const value=execFileSync(command,args,{encoding:"utf8",stdio:["ignore","pipe","inherit"],...options});return typeof value==="string"?value.trim():"";};
const json=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const digest=file=>crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sha=value=>typeof value==="string"&&/^[a-f0-9]{40}$/.test(value);
const validVersion=v=>typeof v==="string"&&v.length<=31&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v);
const compare=(a,b)=>{if(![a,b].every(validVersion))throw new Error("Invalid firmware version");const x=a.split(".").map(BigInt),y=b.split(".").map(BigInt);for(let i=0;i<3;++i)if(x[i]!==y[i])return x[i]>y[i]?1:-1;return 0;};
function context(file,home=os.homedir()) {
  if(!path.isAbsolute(file||""))throw new Error("An absolute invocation context file is required");
  const value=json(file),product=resolveProductTag(value.tag);
  if(value.schemaVersion!==1||!["matter","plugin-firmware"].includes(product.channel)||value.channel!==product.channel||
      !path.isAbsolute(value.root||"")||file!==path.join(value.root,"release-context.json")||value.orchestratorDirectory!==path.join(value.root,"releases")||
      !sha(value.orchestrator)||!sha(value.orchestratorTagObject)||!value.repo||value.repo!=="mhome-ai/releases")throw new Error("Invalid frozen firmware invocation context");
  if(path.dirname(value.root)!==path.join(home,".mhome/work"))throw new Error("Unexpected owned firmware work root");
  return {...value,home,file,product,stateFile:path.join(value.root,"esp-release.json"),contextSha256:digest(file)};
}
function listReleases(repo) {
  const query='.[] | select((.tag_name | startswith("mec5")) or (.tag_name | startswith("pe"))) | {tag_name,draft,assets:[.assets[]|{name,state,digest}]}';
  return run("gh",["api","--paginate",`repos/${repo}/releases?per_page=100`,"--jq",query],{maxBuffer:16*1024*1024}).split(/\r?\n/).filter(Boolean).map(JSON.parse);
}
function assetFor(release,name) {
  const assets=(release?.assets||[]).filter(x=>x.name===name);
  if(assets.length>1)throw new Error("Duplicate firmware archive assets");
  const asset=assets[0];if(asset&&(asset.state!=="uploaded"||!/^sha256:[a-f0-9]{64}$/.test(asset.digest||"")))throw new Error("Incomplete firmware upload; inspect the draft before retrying");
  return asset;
}
function selectRelease(releases,tag,name) {
  for(const release of releases)if(release.tag_name!==tag&&release.assets.some(a=>a.name===name))throw new Error(`Firmware version already belongs to ${release.tag_name}; advance the target source version`);
  return releases.find(r=>r.tag_name===tag);
}
function assertSource(ctx,state) {
  if(digest(ctx.file)!==state.contextSha256)throw new Error("Firmware invocation context changed");
  const sources=[[ctx.orchestratorDirectory,ctx.orchestrator],[state.source.directory,state.source.revision]];
  if(state.source.platform)sources.push([state.source.platform.directory,state.source.platform.revision]);
  for(const [directory,revision] of sources)if(git(directory,"rev-parse","HEAD")!==revision||git(directory,"status","--porcelain","--untracked-files=all"))throw new Error("Frozen firmware source/orchestrator changed");
  assertSnapshot(ctx.orchestratorDirectory,ctx.tag,ctx.orchestrator,ctx.orchestratorTagObject);
  assertSnapshot(state.source.directory,state.source.tag,state.source.revision,state.source.tagObject);
}
function packageArgs(ctx,state,target,action,archive=target.archive) {
  return [path.join(target.platform,"tools/package-firmware.py"),action,"--project",target.project,"--archive",archive,
    "--source-tag",state.source.tag,"--tag-object",state.source.tagObject,"--orchestrator",ctx.orchestrator,"--release-tag",ctx.tag];
}
function download(ctx,release,asset,destination) {
  run("gh",["release","download",release.tag_name,"--repo",ctx.repo,"--pattern",asset.name,"--output",destination]);
  if("sha256:"+digest(destination)!==asset.digest)throw new Error("Downloaded firmware differs from GitHub asset digest");
}
// target.platform is the ESP-IDF tools directory, not the board identifier.
const boards = new Map([
  ["esp-idf-esp32c5", {platform:"esp32c5", label:"ESP32-C5", flashMB:32, psramMB:8}],
  ["esp-idf-esp32s3", {platform:"esp32s3", label:"ESP32-S3", flashMB:16, psramMB:8}],
]);
function firmwareBoard(target) {
  const board=boards.get(target.target);
  if(!board||!validVersion(target.version))throw new Error("Unimplemented firmware build target/version");
  return board;
}
function firmwarePaths(ctx,source,target) {
  const {platform}=firmwareBoard(target);
  if(ctx.channel==="matter"&&platform!=="esp32c5")throw new Error("Matter firmware requires ESP32-C5");
  const stem=`meowlink-${target.id}-${platform}-${target.version}`;
  const artifacts=path.join(ctx.root,"firmware-artifacts");
  const assetName=stem+".tar.gz";
  return {
    assetName, archive:path.join(artifacts,assetName),
    bundle:path.join(artifacts,stem+"-manifest.json"),
    build:path.join(source.directory,"build/firmware-release",stem),
  };
}
function firmwareNote(target) {
  const {label,flashMB,psramMB}=firmwareBoard(target);
  return `MeowLink ${target.displayName} ${target.version}: ${label}, ${flashMB} MB flash, ${psramMB} MB PSRAM.`;
}
function previousFirmware(ctx,state,target,releases) {
  const {platform}=firmwareBoard(target);
  const prefix=`meowlink-${target.id}-${platform}-`,candidates=[];
  for(const release of releases.filter(r=>!r.draft&&r.tag_name!==ctx.tag))for(const asset of release.assets) {
    if(!asset.name.startsWith(prefix)||!asset.name.endsWith(".tar.gz"))continue;
    const version=asset.name.slice(prefix.length,-7);if(!validVersion(version))continue;
    candidates.push({release,asset:assetFor(release,asset.name),version});
  }
  candidates.sort((a,b)=>compare(b.version,a.version));if(!candidates.length)return undefined;
  const selected=candidates[0],archive=path.join(ctx.root,`previous-${prefix}${target.version}.tar.gz`);
  download(ctx,selected.release,selected.asset,archive);
  // Verify publisher-signed baseline identity without requiring an old archive
  // to match today's source version. Never extract untrusted paths to disk.
  const payload=run("python3",["-c",`import json,sys,tarfile\nwith tarfile.open(sys.argv[1],'r:gz') as a:\n m=[x for x in a if x.name=='manifest.bundle.json']\n if len(m)!=1 or not m[0].isfile() or m[0].size>1048576: raise ValueError('Invalid baseline manifest')\n print(a.extractfile(m[0]).read().decode())`,archive]);
  const bundle=JSON.parse(payload),manifest=JSON.parse(bundle.manifest);
  const temp=fs.mkdtempSync(path.join(ctx.root,"baseline-"));
  try {
    const file=path.join(temp,"manifest.json");fs.writeFileSync(file,bundle.manifest);fs.writeFileSync(file+".minisig",bundle.signature);
    run("minisign",["-Vm",file,"-x",file+".minisig","-P","RWRYOeUKAJoRKHErRMq59K1PBzASUXVUm+uTBCNiBV284935VePxRIel"]);
  }finally {fs.rmSync(temp,{recursive:true,force:true});}
  if(bundle.schemaVersion!==1||bundle.kind!=="meow.node.firmware-manifest-bundle"||manifest.kind!=="meow.node.firmware-manifest"||manifest.pluginId!==target.id||manifest.platform!==platform||manifest.version!==selected.version)throw new Error("Wrong signed firmware baseline identity");
  if(compare(target.version,selected.version)<0)throw new Error("Firmware version would move backwards");
  const sourceDigest=manifest.nodeMetadata?.build?.sourceSha256;
  if(sourceDigest!==undefined&&!/^[a-f0-9]{64}$/.test(sourceDigest))throw new Error("Invalid signed firmware input fingerprint");
  return {version:selected.version,sourceDigest,releaseTag:selected.release.tag_name};
}
function planFirmware(target,previous,existingAsset) {
  if(!/^[a-f0-9]{64}$/.test(target.sourceDigest||""))throw new Error("Missing current firmware input fingerprint");
  if(!previous)return {skip:false};
  const comparison=compare(target.version,previous.version);
  if(comparison<0)throw new Error("Firmware version would move backwards");
  if(comparison===0&&target.sourceDigest!==previous.sourceDigest)throw new Error("Firmware inputs changed without a target version bump, or baseline lacks a fingerprint");
  if(comparison>0&&target.sourceDigest===previous.sourceDigest)throw new Error("Firmware target version advanced without a build input change");
  return {skip:comparison===0&&!existingAsset};
}
function inputDigest(target) {
  const tool=path.join(target.platform,"tools/node-manifest.py");
  return run("python3",["-c","import importlib.util,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('firmware_source',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.ROOT=Path(sys.argv[2]);print(m.source_digest())",tool,target.project]);
}
function prepare(ctx) {
  if(fs.existsSync(ctx.stateFile))throw new Error("Firmware state already exists");
  let source,targets=[];
  if(ctx.channel==="matter") {
    source=prepareMatterSources({tag:ctx.product.sourceTag,workId:path.basename(ctx.root),home:ctx.home});
    targets=[{id:"matter",displayName:"Matter",project:source.directory,platform:path.join(source.platform.directory,source.platform.path),version:fs.readFileSync(path.join(source.directory,"version.txt"),"utf8").trim(),target:"esp-idf-esp32c5"}];
  }else {
    const prepared=preparePluginSources({tag:ctx.product.sourceTag,workId:path.basename(ctx.root),home:ctx.home});
    source={directory:prepared.plugin_dir,revision:prepared.plugin_revision,tag:prepared.source_tag,tagObject:git(prepared.plugin_dir,"rev-parse",`refs/tags/${prepared.source_tag}`)};
    run("npm",["ci","--ignore-scripts","--no-audit","--no-fund"],{cwd:source.directory,stdio:"inherit"});
    const {loadPlugins}=require(path.join(source.directory,"scripts/lib/plugins"));
    const {resolvePluginTarget,versionSourcePath}=require(path.join(source.directory,"scripts/lib/plugin-versions"));
    for(const plugin of loadPlugins())for(const name of plugin.firmwareTargets||[]) {
      const declaration=versionSourcePath(plugin.directory,name,"firmware target"),target=json(declaration),coordinate="esp-idf-"+target.platform;
      const selected=resolvePluginTarget(plugin,coordinate);
      targets.push({id:plugin.id,displayName:plugin.displayName,project:path.dirname(declaration),platform:path.join(source.directory,"platforms/esp-idf"),version:selected.version,target:coordinate});
    }
  }
  if(!targets.length)throw new Error("No supported firmware targets in the frozen source");
  const state={schemaVersion:1,contextSha256:ctx.contextSha256,source,targets};assertSource(ctx,state);
  const names=new Set();
  for(const target of targets) {
    Object.assign(target,firmwarePaths(ctx,source,target));
    if(names.has(target.assetName))throw new Error("Duplicate firmware target: "+target.assetName);
    names.add(target.assetName);
  }
  const releases=listReleases(ctx.repo),selected=releases.find(r=>r.tag_name===ctx.tag);
  fs.mkdirSync(path.join(ctx.root,"firmware-artifacts"));
  for(const target of targets) {
    const asset=assetFor(selected,target.assetName);
    target.sourceDigest=inputDigest(target);
    target.previous=previousFirmware(ctx,state,target,releases);
    target.skip=planFirmware(target,target.previous,asset).skip;
    if(target.skip)continue;
    selectRelease(releases,ctx.tag,target.assetName);
    if(asset) {download(ctx,selected,asset,target.archive);run("python3",packageArgs(ctx,state,target,"verify"));target.reuse=true;}
    else if(selected&&!selected.draft)throw new Error("Published firmware release lacks a declared archive");
  }
  state.targets=targets.filter(target=>!target.skip);
  if(selected?.assets.some(a=>!state.targets.some(t=>t.assetName===a.name)))throw new Error("Unexpected assets on the frozen firmware release");
  state.noChange=!state.targets.length;
  // Gate before signing and publication. GitHub CI logs are read-only evidence;
  // this step has neither publisher credentials nor authority to create tags.
  if(ctx.channel==="plugin-firmware") {
    const {loadPlugin}=require(path.join(source.directory,"scripts/lib/plugins"));
    const {verifyCi}=require(path.join(source.directory,"scripts/release/check-feature-line-readiness"));
    for(const target of state.targets)target.checks=verifyCi({plugin:loadPlugin(target.id),target:target.target,revision:source.revision,root:source.directory,previousVersion:target.previous?.version,token:process.env.SOURCE_READ_TOKEN});
  }
  fs.writeFileSync(ctx.stateFile,JSON.stringify(state,null,2)+"\n");
}
function sign(ctx,state) {
  const encoded=process.env.PLUGIN_CATALOG_PRIVATE_KEY_B64;delete process.env.PLUGIN_CATALOG_PRIVATE_KEY_B64;
  assertSource(ctx,state);if(state.targets.every(t=>t.reuse))return;
  if(!encoded)throw new Error("Missing existing production publisher credential");
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"esp-sign-")),key=path.join(temporary,"publisher.key");
  try {
    fs.writeFileSync(key,Buffer.from(encoded,"base64"),{mode:0o600});
    for(const target of state.targets.filter(t=>!t.reuse))run("python3",[path.join(target.platform,"tools/node-manifest.py"),"sign","--project-root",target.project,"--profile","prod","--bundle",target.bundle,"--secret-key",key]);
  }finally {fs.rmSync(temporary,{recursive:true,force:true});}
}
function build(ctx,state) {
  assertSource(ctx,state);
  for(const key of ["PLUGIN_CATALOG_PRIVATE_KEY_B64","GH_TOKEN","GITHUB_TOKEN","SOURCE_READ_TOKEN"])if(process.env[key])throw new Error("Unexpected credential in firmware build: "+key);
  for(const target of state.targets.filter(t=>!t.reuse)) {
    const args=["--build-dir",target.build,"--manifest-bundle",target.bundle,"--profile","prod","--mode","release"];
    if(ctx.channel==="matter")run("python3",[path.join(target.project,"scripts/build.py"),"--platform-source",target.platform,...args],{stdio:"inherit"});
    else run("python3",[path.join(target.platform,"tools/build.py"),"--project",target.project,...args],{stdio:"inherit"});
    assertSource(ctx,state);run("python3",[...packageArgs(ctx,state,target,"pack"),"--build",target.build,"--bundle",target.bundle]);
  }
}
function retryRead(read,ready,wait=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)) {
  let result,error;
  for(const delay of [0,2000,4000]) {
    if(delay)wait(delay);
    try {result=read();if(ready(result))return result;}catch(e){error=e;}
  }
  throw new Error("Firmware write could not be verified after bounded readback"+(error?`: ${error.message}`:""));
}
function releaseSnapshot(ctx,ready) {return retryRead(()=>listReleases(ctx.repo).find(r=>r.tag_name===ctx.tag),ready);}
function publish(ctx,state) {
  assertSource(ctx,state);
  if(state.noChange) {console.log("All firmware target versions/inputs are unchanged; nothing to publish");return;}
  for(const target of state.targets)run("python3",packageArgs(ctx,state,target,"verify"));
  let releases=listReleases(ctx.repo),release=releases.find(r=>r.tag_name===ctx.tag);
  for(const target of state.targets)selectRelease(releases,ctx.tag,target.assetName);
  if(!release) {
    const notes=path.join(ctx.root,"firmware-notes.md");
    fs.writeFileSync(notes,state.targets.map(firmwareNote).join("\n")+`\n\nSource ${state.source.tag} (${state.source.revision}), ESP-IDF 5.5.6.\nContains firmware, exact flash offsets, signed Node declaration, component lock, original licenses and SHA-256 provenance. Preserve identity and NVS when updating.\nNo automatic flashing or hardware acceptance is performed by publication.\n`);
    run("gh",["release","create",ctx.tag,"--repo",ctx.repo,"--verify-tag","--draft","--latest=false","--title","MeowLink ESP firmware "+ctx.product.version,"--notes-file",notes]);
    release=releaseSnapshot(ctx,r=>r?.draft);
  }
  if(release.assets.some(a=>!state.targets.some(t=>t.assetName===a.name)))throw new Error("Unexpected firmware release assets");
  for(const target of state.targets) {
    const asset=assetFor(release,target.assetName);
    if(asset) {if(asset.digest!=="sha256:"+digest(target.archive))throw new Error("Existing firmware differs; refusing overwrite");}
    else run("gh",["release","upload",ctx.tag,"--repo",ctx.repo,target.archive]);
  }
  release=releaseSnapshot(ctx,r=>r&&state.targets.every(t=>assetFor(r,t.assetName)));
  for(const target of state.targets) {
    const asset=assetFor(release,target.assetName);if(!asset)throw new Error("Uploaded firmware archive is missing");
    const file=path.join(ctx.root,"upload-verified-"+target.assetName);download(ctx,release,asset,file);
    if(digest(file)!==digest(target.archive))throw new Error("Uploaded firmware bytes differ");run("python3",packageArgs(ctx,state,target,"verify",file));
  }
  assertSource(ctx,state);if(release.draft)run("gh",["release","edit",ctx.tag,"--repo",ctx.repo,"--draft=false","--latest=false"]);
  release=releaseSnapshot(ctx,r=>r&&!r.draft);
  for(const target of state.targets) {
    const file=path.join(ctx.root,"public-verified-"+target.assetName);
    run("curl",["--fail","--location","--retry","3","--retry-delay","2","--retry-all-errors","--output",file,
      `https://github.com/${ctx.repo}/releases/download/${ctx.tag}/${target.assetName}`]);
    if(digest(file)!==digest(target.archive))throw new Error("Public firmware bytes differ");
    run("python3",packageArgs(ctx,state,target,"verify",file));
  }
}
function main(args=process.argv.slice(2)) {
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{context:{type:"string"}}});const ctx=context(values.context);
  if(positionals.length!==1)throw new Error("Expected one firmware release action");
  if(positionals[0]==="prepare")return prepare(ctx);
  const state=json(ctx.stateFile);if(state.schemaVersion!==1)throw new Error("Invalid firmware release state");
  const actions={sign,build,publish};if(!actions[positionals[0]])throw new Error("Expected prepare, sign, build or publish");actions[positionals[0]](ctx,state);
}
module.exports={main,context,prepare,sign,build,publish,assertSource,selectRelease,assetFor,packageArgs,planFirmware,compare,validVersion,previousFirmware,retryRead};
if(require.main===module){try{main();}catch(error){console.error(error.message);process.exitCode=1;}}
