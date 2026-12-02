import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, basename } from 'node:path';
const root = resolve(process.argv[2]);
const cli = resolve(root,'cli.mjs');
const read = (p) => readFileSync(p,'utf8'), parse = (p) => JSON.parse(read(p));
const sha = (x) => createHash('sha256').update(x).digest('hex');
const catalog = (dir) => Object.fromEntries(readdirSync(dir,{recursive:true,withFileTypes:true}).filter(d=>d.isFile())
  .map(d=>{const p=join(d.parentPath,d.name);return [p,sha(readFileSync(p))]}).sort(([a],[b])=>a.localeCompare(b)));
const run = (...args) => spawnSync(process.execPath,[cli,...args],{encoding:'utf8',cwd:root});
const expectStatus = (r, wanted, context) => assert.equal(r.status, wanted, context + ': ' + r.stderr);
const expectBlocked = (r, context) => {assert.notEqual(r.status,0,context);const o=JSON.parse(r.stderr);assert.ok(o.code || o.error?.code,context); return o.code??o.error.code;};
const fixture = (which, name) => resolve(root,'fixtures',which,name+'.json');
const tPlan=fixture('thermal','plan'), tEv=fixture('thermal','evidence');
const oPlan=fixture('trial-order','plan'), oEv=fixture('trial-order','evidence');
const baseline=catalog(root);
const work=mkdtempSync(join(tmpdir(),'xp-harness-v0-independent-'));
const actualT=parse(tPlan), actualE=parse(tEv);
const expectedCodes={};
let count=0;
function verify(test,f){ f(); count++; console.log('PASS '+test); }
function change(plan,evid){
  const p=structuredClone(actualT), e=structuredClone(actualE), pe=join(work,'plan.json'), ee=join(work,'evidence.json');
  plan?.(p); writeFileSync(pe,JSON.stringify(p)+'\n'); e.plan_sha256=sha(readFileSync(pe));
  evid?.(e); writeFileSync(ee,JSON.stringify(e)+'\n'); return {pe,ee};
}
try {
  verify('exact hash physical fixture',()=>{assert.equal(actualE.plan_sha256,sha(readFileSync(tPlan)));assert.equal(parse(oEv).plan_sha256,sha(readFileSync(oPlan)));});
  verify('the two base fixtures freeze',()=>{expectStatus(run('validate-plan',tPlan),0,'thermal');expectStatus(run('validate-plan',oPlan),0,'trial-order');});
  verify('draft rejected',()=>{const {pe}=change(p=>{p.state='draft';p.frozen_at=null});expectBlocked(run('validate-plan',pe),'draft');});
  for(const key of ['baseline','fixture','frozen_at','primary_metric','success_rule','required_test_ids']){
    verify('missing '+key,()=>{const {pe}=change(p=>delete p[key]);expectBlocked(run('validate-plan',pe),'missing '+key);});
  }
  verify('duplicate required ids',()=>{const {pe}=change(p=>p.required_test_ids.push(p.required_test_ids[0]));expectedCodes.planDupe=expectBlocked(run('validate-plan',pe),'duplicate list');});
  verify('invalid timestamp',()=>{const {pe}=change(p=>p.frozen_at='2026-02-30T11:00:00Z');expectBlocked(run('validate-plan',pe),'invalid calendar date');});
  verify('thermal validates without a human claim',()=>{expectStatus(run('validate-evidence',tPlan,tEv),0,'technical check');const out=run('render-review',tPlan,tEv);expectStatus(out,0,'thermal');assert.match(out.stdout,/未(確認|検証|測|判定)/);assert.match(out.stdout,/75/);assert.match(out.stdout,/20/);});
  verify('trial-order held and renderable',()=>{expectedCodes.hold=expectBlocked(run('validate-evidence',oPlan,oEv),'unverified required');const out=run('render-review',oPlan,oEv);expectStatus(out,0,'hold render');assert.match(out.stdout,/保留/);assert.match(out.stdout,/未(確認|検証|測|判定)/);});
  for(const invalid of ['skipped','unverified','fail','missing','pre-freeze']){
    verify('not pass '+invalid,()=>{
      const {pe,ee}=change(undefined,e=>{if(invalid==='missing')e.results=[];else if(invalid==='pre-freeze')e.results[0].observed_at='2000-01-01T00:00:00Z';else e.results[0].status=invalid;});
      expectBlocked(run('validate-evidence',pe,ee),invalid);
      const out=run('render-review',pe,ee);expectStatus(out,0,'held is renderable');assert.match(out.stdout,/保留/);
    });
  }
  verify('expected SHA pinned to raw bytes',()=>{const {pe,ee}=change(undefined,e=>e.plan_sha256='c'.repeat(64));expectedCodes.plan=expectBlocked(run('validate-evidence',pe,ee),'plan hash');expectBlocked(run('render-review',pe,ee),'render with bad plan hash');});
  verify('no reuse of OLD code evidence',()=>{const {pe,ee}=change(undefined,e=>e.results[0].tested_sha='f'.repeat(40));expectedCodes.tested=expectBlocked(run('validate-evidence',pe,ee),'tested hash');expectBlocked(run('render-review',pe,ee),'render old evidence');});
  verify('reject mismatched submitted candidate',()=>{const {pe,ee}=change(undefined,e=>e.submitted_sha='f'.repeat(40));expectBlocked(run('validate-evidence',pe,ee),'submitted hash');});
  verify('reject duplicate tuple',()=>{const {pe,ee}=change(undefined,e=>e.results.push({...e.results[0]}));expectedCodes.dupeTuple=expectBlocked(run('validate-evidence',pe,ee),'identical duplicated data');});
  verify('reject duplicated check under a new attempt',()=>{const {pe,ee}=change(undefined,e=>e.results.push({...e.results[0],attempt:e.results[0].attempt+1}));expectedCodes.dupeTest=expectBlocked(run('validate-evidence',pe,ee),'reused test id');});
  verify('reject missing artifact fingerprint',()=>{const {pe,ee}=change(undefined,e=>delete e.results[0].artifact_sha256);expectBlocked(run('validate-evidence',pe,ee),'missing evidence hash');});
  verify('reject ghost remote confirmation',()=>{const {pe,ee}=change(undefined,e=>{e.storage={status:'remote_verified',remote_sha:'a'.repeat(40)};});expectBlocked(run('validate-evidence',pe,ee),'remote SHA mismatch');});
  verify('reject remote data on a not-saved status',()=>{const {pe,ee}=change(undefined,e=>{e.storage={status:'not_saved',remote_sha:e.submitted_sha};});expectBlocked(run('validate-evidence',pe,ee),'storage contradiction');});
  verify('separate storage, preview, prod',()=>{const {pe,ee}=change(undefined,e=>{e.storage={status:'not_saved',remote_sha:null};e.preview.status='private';e.production.status='not_deployed';});const out=run('render-review',pe,ee);expectStatus(out,0,'independent state');assert.match(out.stdout,/未保存/);assert.match(out.stdout,/(本人限定|限定|非公開|private)/);assert.match(out.stdout,/(未配備|未公開|未デプロイ|not_deployed)/);});
  verify('reject raw duplicate JSON property (same spelling)',()=>{
    const {pe,ee}=change(undefined,undefined);
    writeFileSync(ee,read(ee).replace('"status":"pass"','"status":"unverified","status":"pass"'));
    assert.equal(expectBlocked(run('validate-evidence',pe,ee),'duplicated property'), 'DUPLICATE_JSON_KEY');
    expectBlocked(run('render-review',pe,ee),'invalid raw evidence not renderable');
  });
  verify('reject raw duplicate JSON property (escaped spelling)',()=>{
    const {pe,ee}=change(undefined,undefined);
    writeFileSync(ee,read(ee).replace('"status":"pass"','"st\\u0061tus":"unverified","status":"pass"'));
    assert.equal(expectBlocked(run('validate-evidence',pe,ee),'equivalent escaped property'), 'DUPLICATE_JSON_KEY');
  });
  verify('reject raw duplicate plan property',()=>{
    const {pe}=change(undefined,undefined);
    writeFileSync(pe,read(pe).replace('"state":"frozen"','"st\\u0061te":"draft","state":"frozen"'));
    assert.equal(expectBlocked(run('validate-plan',pe),'duplicate plan property'), 'DUPLICATE_JSON_KEY');
  });
  verify('embedded quotes, braces, JSON-like phrases are not duplicate keys',()=>{
    const {pe,ee}=change(p=>p.counterevidence='example: {"status": 1, "status": 3, "test": [{"]": "}"}]}',e=>e.unverified_summary='literal "quote": {"fake":"key","fake":"other"}; all plaintext');
    expectStatus(run('validate-evidence',pe,ee),0,'text containing lexical noise');
  });
  verify('wrong evidence kind cannot make human matched workflow pass',()=>{
    const ev=parse(oEv);
    const measured=ev.results.find(x=>x.test_id==='matched-workflow');
    assert(measured);
    measured.status='pass';
    const local=join(work,'order-evidence.json');
    for(const kind of ['synthetic','official','post']){
      measured.kind=kind; writeFileSync(local,JSON.stringify(ev));
      const blocked=run('validate-evidence',oPlan,local);
      assert.equal(expectBlocked(blocked,'not actual operation'), 'HOLD'); assert.match(blocked.stderr,/kind_mismatch/);
      const card=run('render-review',oPlan,local);
      expectStatus(card,0,'valid held mismatch');assert.match(card.stdout,/kind_mismatch/);
    }
    measured.kind='observed';writeFileSync(local,JSON.stringify(ev));
    expectStatus(run('validate-evidence',oPlan,local),0,'matching shape and submitted basis allowed');
  });
  verify('deterministic, local-readonly',()=>{const t1=run('render-review',tPlan,tEv),t2=run('render-review',tPlan,tEv);expectStatus(t1,0,'deterministic ref');assert.equal(t1.stdout,t2.stdout);const s=read(cli);const imports=[...s.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(x=>x[1]);assert.ok(imports.length);assert.ok(imports.every(m=>['node:fs','node:crypto','node:process','node:path','node:url','node:util'].includes(m)),JSON.stringify(imports));assert.doesNotMatch(s,/\b(fetch|writeFile|writeFileSync|appendFile|createWriteStream|spawn|spawnSync|exec|execSync)\s*\(/);assert.deepEqual(catalog(root),baseline);});
  assert.notEqual(expectedCodes.hold,expectedCodes.plan);
  assert.notEqual(expectedCodes.hold,expectedCodes.dupeTuple);
  console.log(JSON.stringify({independentPass:count,expectedCodes,unchanged:true}));
}finally{const safe=realpathSync(work);if(dirname(safe)===realpathSync(tmpdir())&&basename(safe).startsWith('xp-harness-v0-independent-'))rmSync(safe,{recursive:true,force:true});}