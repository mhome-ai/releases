// SPDX-License-Identifier: Apache-2.0
// Invocation-owned data is passed by file/arguments, never exported to children.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {resolveProductTag}=require('./resolve-product-tag');
function readContext(file,home=os.homedir()) {
  if(!path.isAbsolute(file||''))throw new Error('Absolute Plugin invocation file required');
  file=path.normalize(file);
  const c=JSON.parse(fs.readFileSync(file)),p=resolveProductTag(c.tag);
  if(c.schemaVersion!==1||p.channel!=='plugin'||c.channel!=='plugin'||c.workSuffix!==p.platform||typeof c.initializeCatalog!=='boolean'||
      path.dirname(c.root)!==path.join(home,'.mhome/work')||file!==path.join(c.root,'plugin-context.json')||!/^\d+-[a-z0-9-]+-\d+$/.test(path.basename(c.root))||
      !/^[a-f0-9]{40}$/.test(c.orchestrator||''))throw new Error('Invalid frozen Plugin invocation');
  const directory=path.join(c.root,'releases');
  const git=(...args)=>execFileSync('git',['-C',directory,...args],{encoding:'utf8'}).trim();
  if(git('rev-parse','HEAD')!==c.orchestrator||git('status','--porcelain','--untracked-files=all'))throw new Error('Frozen Plugin orchestrator changed');
  return {RELEASE_TAG:c.tag,RELEASE_CHANNEL:c.channel,WORK_SUFFIX:c.workSuffix,INITIALIZE_CATALOG:String(c.initializeCatalog),
    MHOME:path.join(home,'.mhome'),WORK_ID:path.basename(c.root),WORK_ROOT:c.root,RELEASES_DIR:directory,PLUGIN_HANDOFF:path.join(c.root,'plugin-handoff')};
}
module.exports={readContext};
if(require.main===module) {try {
  if(process.argv.length!==4||process.argv[2]!=='--context')throw new Error('Expected --context FILE');
  for(const [name,value]of Object.entries(readContext(process.argv[3]))) {
    if(/[\r\n\0]/.test(value))throw new Error('Invalid invocation value');
    console.log(name+'='+value);
  }
}catch(error){console.error(error.message);process.exitCode=1;}}
