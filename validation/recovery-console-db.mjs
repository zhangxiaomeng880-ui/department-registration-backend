import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
if(process.env.AINATIVE_ISOLATED_TEST!=='1'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='ainative_recovery_ci'||process.env.DATABASE_URL||process.env.MYSQL_URL)throw new Error('ISOLATED_CI_DATABASE_REQUIRED');
const phase=process.argv[2];
if(!['write','verify','cleanup'].includes(phase))throw new Error('WRITE_VERIFY_OR_CLEANUP_REQUIRED');
const root=fileURLToPath(new URL('../',import.meta.url)),tempRoot=await realpath(tmpdir());
const stateFile=resolve(process.env.AINATIVE_RECOVERY_STATE||join(tempRoot,'.recovery-state.json'));
if(await realpath(dirname(stateFile))!==tempRoot||basename(stateFile)!=='.recovery-state.json')throw new Error('PRIVATE_TEMP_STATE_PATH_REQUIRED');
const runtime='http://127.0.0.1:43800',origin='http://127.0.0.1:43801',workspaceId='00000000-0000-4000-8000-000000000102';
const report=[],children=[],secret=()=>randomBytes(32).toString('hex');
let state,pool,completed=false,stage='INITIALIZE';
async function cleanup(){
 if(state?.sessionDir){
  const p=resolve(state.sessionDir);
  if(dirname(p)!==tempRoot||!/^ainative-recovery-session-[a-zA-Z0-9]+$/.test(basename(p)))throw new Error('UNSAFE_SESSION_CLEANUP_PATH');
  await rm(p,{recursive:true,force:true});
 }
 await rm(stateFile,{force:true});
}
async function request(base,path,status,options={}){
 const r=await fetch(base+path,{...options,signal:AbortSignal.timeout(15000),headers:{...options.headers,connection:'close'}});
 const body=await r.json();
 // Response bodies and submitted credentials are deliberately never logged.
 assert.equal(r.status,status,'HTTP_STATUS '+path);report.push({path,status:r.status});return {r,body};
}
async function start(code,env,label,url){
 const child=spawn(process.execPath,['--input-type=module','-e',code],{cwd:root,env,stdio:'ignore'});
 children.push(child);let spawnError=false;child.on('error',()=>{spawnError=true;});
 const deadline=Date.now()+30000;
 while(Date.now()<deadline){
  if(spawnError||child.exitCode!==null||child.signalCode!==null)throw new Error(label+'_PROCESS_FAILED');
  try{const r=await fetch(url,{signal:AbortSignal.timeout(1000)});if(r.ok)return child.pid;}catch{}
  await new Promise(r=>setTimeout(r,200));
 }
 throw new Error(label+'_START_TIMEOUT');
}
async function stopChildren(){
 await Promise.all(children.map(async child=>{
  if(child.exitCode!==null||child.signalCode!==null||!child.pid)return;
  await new Promise(done=>{
   const timer=setTimeout(()=>child.kill('SIGKILL'),5000);timer.unref();
   child.once('exit',()=>{clearTimeout(timer);done();});child.kill('SIGTERM');
  });
 }));
}
async function assertProject(base,headers){
 const {body}=await request(base,'/api/runtime/projects?workspaceId='+workspaceId+'&offset=0&limit=100',200,{headers});
 assert.equal(Array.isArray(body.data?.items),true,'PROJECT_LIST_CONTRACT');
 const item=body.data.items.find(x=>x.id===state.project.id);
 assert.equal(Boolean(item),true,'PERSISTED_PROJECT_ID_REQUIRED');
 for(const key of Object.keys(state.project))assert.equal(item[key],state.project[key],'RUNTIME_BFF_FIELD_'+key);
}
try{
 if(phase==='write'){
  state={version:1,sessionDir:await mkdtemp(join(tempRoot,'ainative-recovery-session-')),runtimeToken:secret(),initialPassword:secret(),nextPassword:secret(),sessionKey:secret(),
   project:{projectKey:'recovery-ci-'+randomUUID(),name:'Synthetic persistence '+randomUUID(),projectType:'PRODUCT_DEVELOPMENT',workspaceId,status:'ACTIVE'}};
 }else{
  try{state=JSON.parse(await readFile(stateFile,'utf8'));}catch(e){if(phase==='cleanup'&&e.code==='ENOENT'){completed=true;}else throw e;}
  if(state&&(state.version!==1||!state.project?.id||!state.cookie))throw new Error('INVALID_RECOVERY_STATE');
 }
 if(phase==='cleanup'){await cleanup();completed=true;}
 else{
  stage='START_SERVICES';
  const env={...process.env,NODE_ENV:'test',RUNTIME_REQUIRE_AUTH:'true',RUNTIME_API_TOKEN:state.runtimeToken};
  // No inherited provider secrets/endpoints or Console settings.
  for(const key of Object.keys(env))if(/OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|AZURE|DEEPSEEK|MISTRAL|MODEL_|PROVIDER_|CONSOLE_|^RUNTIME_API_BASE_URL$/i.test(key))delete env[key];
  const backendPid=await start("const {server}=await import('./src/server.mjs');server.listen(43800,'127.0.0.1');",env,'BACKEND',runtime+'/health');
  const bffEnv={...env,RUNTIME_API_BASE_URL:'http://localhost:43800',CONSOLE_ALLOW_HTTP_LOCAL:'true',CONSOLE_ALLOW_SHARED_ADMIN_LOGIN:'true',CONSOLE_ALLOW_CREDENTIAL_ADMIN_LOGIN:'false',CONSOLE_ALLOW_WRITES:'false',CONSOLE_ADMIN_PASSWORD:state.initialPassword,CONSOLE_SESSION_KEY:state.sessionKey,CONSOLE_SESSION_DIR:state.sessionDir};
  const bffPid=await start("const {createConsoleServer}=await import('./.recovery-admin/apps/ai-native-console/server.mjs');createConsoleServer().listen(43801,'127.0.0.1');",bffEnv,'BFF',origin+'/healthz');
  stage='READINESS';
  const ready=await request(runtime,'/ready',200);
  assert.equal(ready.body.components.database.ready,true);assert.equal(ready.body.status,'degraded');assert.equal(ready.body.components.modelProvider.configured,false);
  await request(runtime,'/api/runtime/projects',401);await request(origin,'/api/runtime/projects',401);
  pool=mysql.createPool({host:'127.0.0.1',port:Number(process.env.DB_PORT||3306),database:'ainative_recovery_ci',user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionLimit:1});
  const [[version]]=await pool.query('SELECT VERSION() AS version');
  const auth={authorization:'Bearer '+state.runtimeToken,'content-type':'application/json'};
  stage='SQL_RUNTIME_PROJECT';
  if(phase==='write'){
   const created=await request(runtime,'/api/runtime/projects',201,{method:'POST',headers:auth,body:JSON.stringify(state.project)});
   assert.equal(typeof created.body.data?.id,'string');state.project.id=created.body.data.id;
  }
  const [rows]=await pool.execute('SELECT id,project_key AS projectKey,name,project_type AS projectType,workspace_id AS workspaceId,status FROM projects WHERE id=?',[state.project.id]);
  assert.equal(rows.length,1);
  for(const key of Object.keys(state.project))assert.equal(rows[0][key],state.project[key],'SQL_FIELD_'+key);
  await assertProject(runtime,auth);
  stage='SESSION_PASSWORD';
  const login=password=>request(origin,'/auth/login',200,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({password})});
  if(phase==='write'){
   const initial=await login(state.initialPassword);state.cookie=initial.r.headers.get('set-cookie')?.split(';')[0];
   assert.match(state.cookie||'',/^ain_session=[a-f0-9]{64}$/);
   await request(origin,'/auth/change-password',200,{method:'POST',headers:{cookie:state.cookie,origin,'content-type':'application/json'},body:JSON.stringify({currentPassword:state.initialPassword,newPassword:state.nextPassword})});
  }
  // Verify the original cookie before making any new session.
  const session=await request(origin,'/auth/session',200,{headers:{cookie:state.cookie}});
  assert.equal(session.body.authenticated,true);assert.equal(session.body.mode,'owner');
  await assertProject(origin,{cookie:state.cookie});
  if(phase==='verify'){
   const fresh=await login(state.nextPassword);assert.equal(fresh.body.authenticated,true);
   const newCookie=fresh.r.headers.get('set-cookie')?.split(';')[0];assert.match(newCookie||'',/^ain_session=[a-f0-9]{64}$/);
   await assertProject(origin,{cookie:newCookie});
  }else await writeFile(stateFile,JSON.stringify(state),{mode:0o600,flag:'wx'});
  completed=true;
  console.log(JSON.stringify({result:'PASS',phase,harnessPid:process.pid,backendPid,bffPid,mysqlVersion:version.version,projectId:state.project.id,checks:report,sqlRuntimeBffSameProject:'PASS',originalCookie:phase==='verify'?'PASS_AFTER_RESTART':'PASS',changedPassword:phase==='verify'?'PASS_AFTER_RESTART':'WRITTEN',mysqlRestart:phase==='verify'?'EXTERNAL_WORKFLOW_STEP_REQUIRED':'NOT_YET',processes:'FRESH_BACKEND_AND_BFF',model:'NOT_CONFIGURED',browserQA:'NOT_RUN',physicalPhoneQA:'NOT_RUN'},null,2));
 }
}catch{
 // Do not leak arbitrary DB/provider/assertion messages or secrets.
 console.error(JSON.stringify({result:'FAIL',phase,stage,error:'ISOLATED_PERSISTENCE_ACCEPTANCE_FAILED'}));process.exitCode=1;
}finally{
 await stopChildren();if(pool)await pool.end();
 if(phase!=='write'||!completed)await cleanup();
}
