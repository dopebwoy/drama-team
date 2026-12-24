import test from 'node:test';
import assert from 'node:assert/strict';
import siteAdmin from '../netlify/functions/site-admin.mjs';
import managerLogin from '../netlify/functions/manager-login.mjs';
import { verifyManagerSession } from '../netlify/manager-session.mjs';

const keys=['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','DEV_MASTER_KEY','DEVICE_TOKEN_SECRET','MANAGER_SESSION_SECRET','UMUKOMITE_PASSWORD'];
const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
let previousFetch;
const settings=new Map([['site_paused',false],['umukomite_password','initial-fallback-password'],['umukomite_session_version',0]]);

function rowsForQuery(parsed) {
  const key = parsed.searchParams.get('key') || '';
  const exact = key.match(/^eq\.(.+)$/)?.[1];
  const set = key.match(/^in\.\((.*)\)$/)?.[1]?.split(',') || [];
  const keys = exact ? [exact] : set;
  return [...settings].filter(([name]) => !keys.length || keys.includes(name)).map(([key, value]) => ({ key, value }));
}

test('password updates bump the session version and invalidate previously issued manager tokens',async()=>{
  process.env.SUPABASE_URL='https://password-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY='test-service-key';
  process.env.DEV_MASTER_KEY='local-test-developer-key';
  process.env.DEVICE_TOKEN_SECRET='device-test-secret-value-with-32-chars';
  process.env.MANAGER_SESSION_SECRET='session-test-secret-value-with-32-chars';
  process.env.UMUKOMITE_PASSWORD='initial-fallback-password';
  previousFetch=globalThis.fetch;
  globalThis.fetch=async(url,options={})=>{
    const parsed=new URL(String(url));
    if(parsed.pathname.endsWith('/site_activity_logs'))return new Response(null,{status:204});
    assert.match(parsed.pathname,/\/rest\/v1\/site_settings$/);
    if(options.method==='POST'){
      const body=JSON.parse(options.body);
      const rows=Array.isArray(body)?body:[body];
      for(const row of rows) settings.set(row.key,row.value);
      return new Response(JSON.stringify(rows),{status:201});
    }
    return new Response(JSON.stringify(rowsForQuery(parsed)),{status:200});
  };
  try {
    const originalLogin=await managerLogin(new Request('http://localhost/.netlify/functions/manager-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Original manager',password:'initial-fallback-password'})}));
    assert.equal(originalLogin.status,200);
    const oldToken=(await originalLogin.json()).sessionToken;
    assert.equal((await verifyManagerSession(oldToken))?.sessionVersion,0);

    const login=await siteAdmin(new Request('http://localhost/.netlify/functions/site-admin',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer placeholder'},body:JSON.stringify({action:'developer-login',developerKey:process.env.DEV_MASTER_KEY})}));
    const {token}=await login.json();
    const updated=await siteAdmin(new Request('http://localhost/.netlify/functions/site-admin',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({action:'developer-setting',key:'umukomite_password',value:'new-custom-password-2026'})}));
    assert.equal(updated.status,200);
    assert.ok(Number(settings.get('umukomite_session_version')) > 0);
    assert.equal(await verifyManagerSession(oldToken),null);
    const rejectedSession=await siteAdmin(new Request('http://localhost/.netlify/functions/site-admin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'manager-state',sessionToken:oldToken})}));
    assert.equal(rejectedSession.status,401);

    const invalid=await managerLogin(new Request('http://localhost/.netlify/functions/manager-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Original manager',password:'initial-fallback-password'})}));
    assert.equal(invalid.status,401);
    const response=await managerLogin(new Request('http://localhost/.netlify/functions/manager-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'New manager',password:'new-custom-password-2026'})}));
    assert.equal(response.status,200);
    const newToken=(await response.json()).sessionToken;
    assert.equal((await verifyManagerSession(newToken))?.sessionVersion,settings.get('umukomite_session_version'));
  } finally {
    globalThis.fetch=previousFetch;
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});
