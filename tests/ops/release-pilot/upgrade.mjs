// On a fresh release-test runner only. Both revisions share the same fixture volumes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [phase, stateFile] = process.argv.slice(2);
const base = 'http://127.0.0.1:8080';
async function api(path, options = {}) {
  return fetch(base + path, { ...options, headers: { 'content-type': 'application/json', ...options.headers } });
}
async function push(key, requestKey) {
  const res = await api('/v1/messages/push', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'idempotency-key': requestKey },
    body: JSON.stringify({external_id:'pilot', title:'Test', body:'Synthetic delivery receipt'}),
  });
  assert.equal(res.status, 202, 'push accepted');
  return (await res.json()).message_id;
}
async function result(key, id) {
  for (let i = 0; i < 60; i++) {
    const res = await api('/v1/messages/' + id, {headers:{authorization:'Bearer ' + key}});
    assert.equal(res.status, 200);
    const row = await res.json();
    assert.equal(row.message_id, id);
    if (row.deliveries.length) {
      assert.equal(row.deliveries.length, 1);
      assert.equal(row.deliveries[0].status, 'failed');
      assert.equal(row.deliveries[0].failure_class, 'credential_missing');
      return row.deliveries[0].message_id;
    }
    await delay(1000);
  }
  throw Error('worker result was not visible within a minute');
}
if (phase === 'seed') {
  const res = await api('/v1/auth/signup', {method:'POST', body:JSON.stringify({
    email:'pilot@example.test', password:randomUUID(), name:'Pilot', tenant_name:'Pilot',
  })});
  assert.equal(res.status, 201);
  const {tenant_id:tenant, app_id:app, server_key:key} = await res.json();
  for (const id of [tenant, app]) assert.match(id, /^[0-9a-f-]{36}$/i);
  execFileSync('psql', ['postgres://nudgeon:nudgeon@127.0.0.1:5433/nudgeon', '-v', 'ON_ERROR_STOP=1'], { input:
    `WITH u AS (INSERT INTO users (tenant_id, app_id, external_id) VALUES ('${tenant}', '${app}', 'pilot') RETURNING id)
     INSERT INTO devices (tenant_id,app_id,user_id,platform,push_token,os_permission)
     SELECT '${tenant}','${app}',id,'android','synthetic-pilot-token','granted' FROM u;` });
  const requestKey = randomUUID();
  const id = await push(key, requestKey);
  let oldDelivery;
  for (let i=0; i<60; i++) {
    const query = `SELECT toString(message_id) FROM message_log WHERE tenant_id={tenant:UUID} AND app_id={app:UUID} AND campaign_ref={campaign:String} AND failure_class='credential_missing' LIMIT 1`;
    const params = new URLSearchParams({ database:'nudgeon', param_tenant:tenant, param_app:app, param_campaign:'direct:'+id });
    const res = await fetch('http://127.0.0.1:8123/?'+params, {method:'POST', headers:{authorization:'Basic '+Buffer.from('nudgeon:nudgeon').toString('base64')}, body:query});
    assert.equal(res.status,200);
    oldDelivery=(await res.text()).trim();
    if(oldDelivery) break;
    await delay(1000);
  }
  assert.match(oldDelivery,/^[0-9a-f-]{36}$/i);
  writeFileSync(stateFile, JSON.stringify({key, requestKey, id, oldDelivery}), {mode:0o600, flag:'wx'});
  console.log('PASS previous revision accepted a server request for a persisted user and device');
} else {
  assert.equal(phase, 'verify');
  const {key,requestKey,id,oldDelivery} = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(await push(key, requestKey), id);
  assert.equal(await result(key,id), oldDelivery);
  assert.notEqual(oldDelivery,id);
  const newId = await push(key, randomUUID());
  assert.equal(await result(key,newId), newId);
  console.log('PASS tenant, server key, device, prior idempotency key and per-device result survived upgrade');
  console.log('PASS new single-device message ID matches the real worker log; no provider credential configured');
}
