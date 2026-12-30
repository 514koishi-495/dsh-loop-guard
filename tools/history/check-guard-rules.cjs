// Read-only rule audit: installed files + current config + native prompt assembly.
// Does not submit a message, start a task, or touch the running application's state.
const fs=require('node:fs'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),settings=JSON.parse(fs.readFileSync(path.join(root,'shared-toolbox/config.local.json'),'utf8'));
const base=path.join(settings.dshInstall,'resources/app.asar/dsh/node_modules/@deepseek-ai');
const profile=path.join(settings.dshHome,'profiles','desktop');
const installed=path.join(profile,'node_modules/dsh-loop-guard');
const auditDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const reportPath=path.join(__dirname,'runs/guard-rules-'+auditDate.replaceAll('-','')+'.json');
process.env.DSH_LOOP_GUARD_NO_PERSIST='1';process.env.DSH_LOOP_GUARD_LOG='0';
process.on('uncaughtException',error=>{console.error(error.message);process.exitCode=1});
(async()=>{
 const {parseEntryYaml,applyEntryPatches}=require(path.join(base,'cordis-plugin-include/lib/index.js'));
 const {Context}=require(path.join(base,'cordis'));
 const {SystemPrompt,renderContextSnapshot}=require(path.join(base,'dsh-system-prompt'));
 const pkg=JSON.parse(fs.readFileSync(path.join(profile,'package.json'),'utf8'));
 const layers=[];
 for(const name of pkg.dsh.profile.bundles){
  const dir=[path.join(profile,'node_modules',name),path.join(base,'..',name)].find(p=>fs.existsSync(path.join(p,'package.json')));
  if(!dir)throw Error('Missing bundle '+name);
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
  const patches=meta.dsh?.bundle?.patch??[];
  for(const file of Array.isArray(patches)?patches:[patches])layers.push(...parseEntryYaml(fs.readFileSync(path.resolve(dir,file),'utf8')));
 }
 layers.push(...parseEntryYaml(fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8')));
 const entries=applyEntryPatches([],structuredClone(layers),()=>{}).data;
 let selected;
 function visit(rows,parentDisabled=false){for(const row of rows){const disabled=parentDisabled||row.disabled===true;if(row.name==='dsh-loop-guard')selected={disabled,config:row.config||{}};if(row.group&&Array.isArray(row.config))visit(row.config,disabled)}}
 visit(entries);
 if(!selected||selected.disabled||selected.config.executionGuard===0)throw Error('Execution guard is disabled in composed profile');
 const {apply}=await import(pathToFileURL(path.join(installed,'lib/index.js')));
 const nativeCtx=new Context();
 const prompt=new SystemPrompt(nativeCtx,{includeHarnessIdentity:false,personaPrefix:{get:()=>''},personaSuffix:{get:()=>''}});
 const disposers=[]; let registeredContext;
 const ctx={on(){return()=>{}},logger:{info(){},warn(){}},effect(fn){const cleanup=fn();if(typeof cleanup==='function')disposers.push(cleanup)},tools:{guard(){return()=>{}}},systemPrompt:{context(options){if(options.name==='loop-guard:execution-boundaries')registeredContext=options;return prompt.context(options)}},webServer:{register(){return()=>{}}}};
 try{
  apply(ctx,{...selected.config,persist:0,cost:0,log:0,backgroundHealth:0});
  const assembly=await prompt.assemble({agent:{session:{id:'isolated-guard-rule-audit'}}});
  const context=assembly.contexts.find(x=>x.name==='loop-guard:execution-boundaries');
  const text=renderContextSnapshot(assembly);
  const checks={
   fixedDirectory:text.includes(JSON.stringify('D:\\Program files\\DSH-gongju')),
   searchBeforeCreate:text.includes('Before creating any auxiliary script')&&text.includes('search the shared auxiliary-tool directory'),
   reuseExisting:text.includes('reuse a suitable existing tool instead of writing a duplicate'),
   perToolSubfolder:text.includes('<shared-directory>/<tool-name>/'),
   projectSourceAndTestsStay:text.includes('Project source code, formal project tests'),
   fallbackAndPermission:text.includes('never silently fall back')&&text.includes('existing approvals, execution limits and stop rules still apply'),
   quietDebugging:text.includes('Keep the user desktop undisturbed')&&text.includes('non-primary monitor working area')
  };
  const required=registeredContext?.required===true;
  const report={date:auditDate,ok:!!context&&required&&Object.values(checks).every(Boolean),
   version:JSON.parse(fs.readFileSync(path.join(installed,'package.json'),'utf8')).version,
   profileEnabled:true,helperToolsDirectory:selected.config.helperToolsDirectory,
   context:context?{name:context.name,required,order:registeredContext?.order}:null,
   checks,verification:'Installed plugin with current composed configuration, isolated native DSH SystemPrompt assembly; no model call',
   ruleText:text};
  fs.mkdirSync(path.dirname(reportPath),{recursive:true});fs.writeFileSync(reportPath,JSON.stringify(report,null,2));
  const {ruleText,...summary}=report;console.log(JSON.stringify(summary));
  if(!report.ok)process.exitCode=1;
 }finally{for(const cleanup of disposers.reverse())cleanup();if(typeof nativeCtx.dispose==='function')await nativeCtx.dispose()}
})().catch(error=>{console.error(error.message);process.exitCode=1});


