import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setImmediate as nextTick } from 'node:timers/promises';
import { parseGrblStatus } from '../src/telemetry/grbl-status.js';
import { homeInputView, createHomeObservation, mountFirstRunInputs } from '../src/first-run-inputs.js';

const now = Date.parse('2026-10-15T12:00:00.000Z');
const iso = n => new Date(n).toISOString();
const observed = 'Y-right home switch held';
function snapshot(mask=8, {at=now, state='Alarm', feed='FS:0,0', outputs='', field='MR1H:1,'+mask}={}) {
  const raw='<'+state+'|MPos:0,0,0|WCO:0,0,0|'+feed+'|A:'+outputs+'|H:0,0|Pn:Y|MR1F:1,4|'+field+'>';
  return {protocol:'mr1-native-control-v1', connected:true, port:'TEST-ONLY', connectionId:'synthetic:1', armed:false, busy:false,
    status:parseGrblStatus(raw,null,{receivedAt:iso(at)}),
    preflight:{preflightPassed:true, simulated:false, configurationFingerprint:'a'.repeat(64),
      counts:{warnings:0,blockers:0}, capturedAt:iso(at-5000)},
    firmwareArtifact:{verificationScope:'bundled-file-only',sha256:'b'.repeat(64)}};
}
function unknown(s) {
  const view=homeInputView(s,now);
  assert.equal(view.available,false);
  assert.equal(view.mask,null);
  assert.deepEqual(view.channels.map(c=>c.high),[null,null,null,null]);
  assert.equal(view.canCapture,false);
  assert.throws(()=>createHomeObservation(s,observed,now),/fresh input data/);
}

test('all 16 electrical masks retain canonical pin order, independent of logical Pn:Y and drive alarm bits', () => {
  for(let mask=0; mask<16; mask++) {
    const view=homeInputView(snapshot(mask),now);
    assert.equal(view.mask,mask);
    assert.equal(view.canCapture,true);
    assert.deepEqual(view.channels.map(c=>[c.key,c.gpio,c.connector]),[
      ['x','PG6','DIAG0/STOP0'],['yl','PG9','DIAG1/STOP1'],['z','PG10','DIAG2/STOP2'],['yr','PG11','DIAG3/STOP3']
    ]);
    assert.deepEqual(view.channels.map(c=>c.high),[!!(mask&1),!!(mask&2),!!(mask&4),!!(mask&8)]);
  }
});

test('missing, malformed, duplicated and inconsistent home fields cannot present stale or invented levels', () => {
  unknown(null);
  for(const field of ['', 'MR1H:1,2|MR1H:1,8', 'MR1H:1,-1', 'MR1H:1,16', 'MR1H:2,1']) {
    const s=snapshot(8,{field});
    unknown(s);
    s.status.homeInputs=snapshot().status.homeInputs;
    unknown(s);
  }
  for(const mutate of [s=>s.status.homeInputs=null,s=>s.status.homeInputs.version=2,
    s=>s.status.homeInputs.high.yr=false,s=>s.status.homeInputs=snapshot(2).status.homeInputs,
    s=>s.status.homeInputs.high.x=0,s=>s.status.raw='[MR1H:1,8]']) {
    const s=snapshot();mutate(s);unknown(s);
  }
});

test('observations require a live native link and nonfuture ISO sample younger than 1500 ms', () => {
  const oldest=snapshot(0,{at:now-1499});
  assert.equal(homeInputView(oldest,now).canCapture,true);
  assert.equal(homeInputView(oldest,now).ageMs,1499);
  for(const age of [-1,1500,10000]) unknown(snapshot(0,{at:now-age}));
  for(const at of [null,now,'yesterday','2026-10-15 12:00:00']) {
    const s=snapshot();s.status.receivedAt=at;unknown(s);
  }
  for (const patch of [{protocol:'simulator'},{connected:false},{linkLost:true},{serviceStopped:true}]) unknown({...snapshot(),...patch});
});

test('viewing levels is read-only; capture requires a stopped, disarmed report with outputs off', () => {
  const cases=[];
  for (const patch of [{armed:true},{busy:true},{armed:undefined},{busy:undefined},{connecting:true},{disconnecting:true}]) {
    cases.push({...snapshot(),...patch});
  }
  for (const state of ['Run','Jog','Home','Hold:0']) cases.push(snapshot(8,{state}));
  for (const outputs of ['S','C','F','M']) cases.push(snapshot(8,{outputs}));
  for (const feed of ['F:0','','FS:0','FS:,0','FS:?,0','FS:0,0,','FS:0,0|FS:0,0','FS:1,0','FS:0,50','FS:0,0,900']) {
    cases.push(snapshot(8,{feed}));
  }
  for (const s of cases) {
    assert.equal(homeInputView(s,now).available,true);
    assert.throws(()=>createHomeObservation(s,observed,now),/stationary/,s.status.raw);
  }
  for (const state of ['Door:0','Idle','Alarm']) {
    assert.equal(homeInputView(snapshot(8,{state,feed:'FS:0.0,0,0'}),now).canCapture,true);
  }
});

test('capture retains raw data and connection provenance without attesting installed firmware, switch polarity or qualification', () => {
  const s=snapshot(9,{at:now-11});
  const row=createHomeObservation(s,'  '+observed+'  ',now);
  assert.equal(row.label,observed);
  assert.equal(row.observedAt,iso(now));
  assert.equal(row.controllerReceivedAt,iso(now-11));
  assert.equal(row.connectionId,s.connectionId);
  assert.equal(row.port,s.port);
  assert.equal(row.rawStatus,s.status.raw);
  assert.equal(row.rawHighMask,9);
  assert.deepEqual(row.levels,{x:'HIGH',yl:'LOW',z:'LOW',yr:'HIGH'});
  assert.equal(row.preflightPassed,true);
  assert.equal(row.preflightCapturedAt,s.preflight.capturedAt);
  assert.equal(row.configurationFingerprint,'A'.repeat(64));
  assert.equal(row.firmwareArtifactSha256,'B'.repeat(64));
  assert.equal(row.onDeviceFirmwareAttested,false);
  assert.equal(row.result,undefined);
  for (const label of [null,false,{},'', '  ', 'x\npushed', 'x'.repeat(121)]) {
    assert.throws(()=>createHomeObservation(s,label,now),/Label/);
  }
  s.preflight.simulated=true;
  delete s.firmwareArtifact.verificationScope;
  delete s.connectionId;
  const missing=createHomeObservation(s,observed,now);
  assert.equal(missing.preflightPassed,false);
  assert.equal(missing.firmwareArtifactSha256,null);
  assert.equal(missing.configurationFingerprint,null);
  assert.equal(missing.connectionId,null);
});

function mount(t,options={}) {
  const dom=new JSDOM('<section></section>');
  t.after(()=>dom.window.close());
  const root=dom.window.document.querySelector('section'), $=selector=>root.querySelector(selector);
  const current={snapshot:snapshot(8,{at:Date.now()})};
  const ui=mountFirstRunInputs({root,getSnapshot:()=>current.snapshot,...options});
  const label=$('[data-home-label]'),capture=$('[data-home-capture]'),download=$('[data-home-export]'),attach=$('[data-home-evidence]');
  const choose=()=>{label.value=observed;label.dispatchEvent(new dom.window.Event('change'));};
  return {ui,current,$,label,capture,download,attach,choose,result:()=>$('[data-home-result]').textContent};
}

test('capture rechecks freshness at click, clears stale UI, and never attaches without an explicit callback', t => {
  const {current,$,label,capture,download,attach,choose,result}=mount(t);
  assert.equal($('[data-home-level="yr"]').textContent,'HIGH');
  assert.equal($('[data-home-level="yl"]').textContent,'LOW');
  assert.ok(capture.disabled && download.disabled && attach.disabled);
  choose();
  assert.equal(capture.disabled,false);
  current.snapshot.status.receivedAt=iso(Date.now()-2000);
  capture.click();
  assert.match(result(),/requires fresh/);
  assert.equal($('[data-home-level="yr"]').textContent,'UNKNOWN');
  assert.equal($('[data-home-records]').children.length,0);
  current.snapshot=snapshot(8,{at:Date.now()});
  choose();capture.click();
  assert.equal(label.value,'');
  assert.equal($('[data-home-records]').children.length,1);
  assert.ok(capture.disabled && !download.disabled && attach.disabled);
});

test('export creates a labelled observation file only; explicit attachment freezes edits and awaits confirmation', async t => {
  const downloads=[],attachments=[];
  let confirm;
  const pending=new Promise(resolve=>{confirm=resolve;});
  const {current,label,capture,download,attach,choose,result}=mount(t,{
    downloadFile:file=>downloads.push(file),onUseEvidence:file=>{attachments.push(file);return pending;}
  });
  choose();capture.click();
  assert.equal(downloads.length+attachments.length,0);
  download.click();await nextTick();
  assert.equal(downloads.length,1);
  assert.equal(attachments.length,0);
  const file=downloads[0], text=await file.text(), bundle=JSON.parse(text);
  assert.equal(file.name,'mr1-home-input-observations.json');
  assert.equal(file.type,'application/json');
  assert.equal(bundle.protocol,'mr1-home-input-observations-v1');
  assert.equal(bundle.qualificationGranted,false);
  assert.equal(bundle.observations.length,1);
  assert.equal(bundle.observations[0].label,observed);
  assert.equal(bundle.observations[0].connectionId,current.snapshot.connectionId);
  assert.equal(bundle.observations[0].rawStatus,current.snapshot.status.raw);
  assert.equal(bundle.observations[0].result,undefined);
  attach.click();attach.click();
  assert.equal(attachments.length,1);
  assert.equal(await attachments[0].text(),text);
  assert.ok(label.disabled && attach.disabled && download.disabled && capture.disabled);
  assert.doesNotMatch(result(),/Log attached/);
  confirm({attached:true});await nextTick();
  assert.match(result(),/Log attached.*No result was selected or saved/);
  assert.ok(!attach.disabled && !label.disabled && !download.disabled);
});

test('unconfirmed and rejected attachment never report success; operator can retry', async t => {
  let attempts=0;
  const {capture,attach,choose,result}=mount(t,{onUseEvidence:async()=>{
    if(++attempts===1)return undefined;
    throw new Error('Artifact rejected by setup.');
  }});
  choose();capture.click();
  attach.click();await nextTick();
  assert.match(result(),/did not confirm/);
  assert.equal(attach.disabled,false);
  attach.click();await nextTick();
  assert.match(result(),/Artifact rejected/);
  assert.equal(attempts,2);
  assert.equal(attach.disabled,false);
});
