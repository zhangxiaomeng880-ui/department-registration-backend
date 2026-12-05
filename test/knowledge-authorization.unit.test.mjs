import test from 'node:test';
import assert from 'node:assert/strict';
import {handleKnowledgeRoute} from '../src/knowledge-api.mjs';
import {server} from '../src/server.mjs';

test('legacy global knowledge denies missing and scoped principals before reading body or database',async()=>{
  for (const principal of [undefined,null,{type:'SCOPED',platformAdmin:false,permissions:new Set(['workspace:read','project:read'])}]) {
    for (const [method,path] of [['POST','sources'],['POST','sync-metadata'],['POST','retrievals'],['GET','retrievals/other-user'],['GET','documents?sourceKey=other-workspace']]) {
      let result;
      const handled=await handleKnowledgeRoute({method},{},new URL('http://localhost/api/runtime/knowledge/'+path),{
        principal,json:(_res,status,body)=>{result={status,body};},
        readBody:()=>{throw Error('Unauthorized request body must not be consumed');}
      });
      assert.equal(handled,true);
      assert.deepEqual(result,{status:403,body:{error:'KNOWLEDGE_ADMIN_REQUIRED'}});
    }
  }
});

test('knowledge authorization leaves unrelated routes to their own handlers',async()=>{
  assert.equal(await handleKnowledgeRoute({method:'GET'},{},new URL('http://localhost/api/runtime/projects'),{}),false);
});

test('server forwards authenticated admin principal to knowledge handler',async()=>{
  const saved={required:process.env.RUNTIME_REQUIRE_AUTH,token:process.env.RUNTIME_API_TOKEN};
  process.env.RUNTIME_REQUIRE_AUTH='true';process.env.RUNTIME_API_TOKEN='isolated-knowledge-unit-token';
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/runtime/knowledge/unknown',{
      headers:{authorization:'Bearer '+process.env.RUNTIME_API_TOKEN}
    });
    assert.equal(response.status,404);
    assert.equal((await response.json()).error,'KNOWLEDGE_ROUTE_NOT_FOUND');
  } finally {
    await new Promise(resolve=>server.close(resolve));
    for (const [key,value] of [['RUNTIME_REQUIRE_AUTH',saved.required],['RUNTIME_API_TOKEN',saved.token]]) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  }
});
