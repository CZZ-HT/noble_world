import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestJSON,TransportError } from '../src/json-request.js';

test('HTTP error status survives HTML, empty and JSON bodies',async()=>{
  for(const status of [401,403,503])for(const body of ['','<h1>unavailable</h1>','{"error":"known error"}']){
    await assert.rejects(requestJSON('/test',{},async()=>new Response(body,{status})),e=>e.status===status&&!(e instanceof TransportError));
  }
});
test('only fetch transport rejection is marked; successful-body parse errors remain unknown',async()=>{
  const cause=new TypeError('connection failed');
  await assert.rejects(requestJSON('/test',{},async()=>{throw cause;}),e=>e instanceof TransportError&&e.cause===cause);
  const unknown=new TypeError('programming error');
  await assert.rejects(requestJSON('/test',{},async()=>({ok:true,json:async()=>{throw unknown;}})),e=>e===unknown);
  await assert.rejects(requestJSON('/test',{},async()=>new Response('<html>')),SyntaxError);
});
