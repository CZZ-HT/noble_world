import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workStore } from '../scripts/resident-work-store.js';

test('resident work store persists a per-day generation limit across reopen',t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-work-limit-')),path=join(dir,'state.sqlite');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let store=workStore(path,'town:resident:42');
  assert.equal(store.reserveDailyGeneration(2,'2026-12-09'),true);
  assert.equal(store.reserveDailyGeneration(2,'2026-12-09'),true);
  assert.equal(store.reserveDailyGeneration(2,'2026-12-09'),false);
  assert.equal(store.generationCount('2026-12-09'),2);store.close();
  store=workStore(path,'town:resident:42');
  assert.equal(store.reserveDailyGeneration(2,'2026-12-09'),false);
  assert.equal(store.reserveDailyGeneration(2,'2026-12-10'),true);
  assert.equal(store.generationCount('2026-12-10'),1);store.close();
});
