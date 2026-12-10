// DOM interaction regression test. No browser process, server socket or serial device.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { COMMISSIONING_ACCESS_STAGES } from '../service/commissioning-policy.mjs';
import { parseGrblStatus } from '../src/telemetry/grbl-status.js';
import { NativeController } from '../service/native-controller.mjs';
import { profile } from './fixtures/native-wire.mjs';

const waitFor = async (condition, message) => {
  const end=Date.now()+6000;
  while(!condition()) { if(Date.now()>end) throw new Error(`Timed out: ${message}`); await new Promise(resolve=>setTimeout(resolve,20)); }
};
test('simple page uses explicit actions, real state gates, reviewed files and truthful errors', async () => {
  const dom=new JSDOM(await readFile(new URL('../start.html',import.meta.url),'utf8'),{url:'http://127.0.0.1:5174/start.html?native=1'});
  const previous=new Map();
  for(const key of ['window','document','location','localStorage','Option','navigator']) {
    previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true,writable:true});
  }
  dom.window.HTMLElement.prototype.scrollIntoView=function() {};
  // CSS and the native DOM do not require a rendered browser for these contracts.
  const hooks=registerHooks({load(url,context,next){return url.endsWith('.css')?{format:'module',source:'export {};',shortCircuit:true}:next(url,context);}});
  const requests=[],originalFetch=globalThis.fetch;
  let online=true,live=true;
  let state={...new NativeController({profile,portFactory:()=>{throw new Error('Never opens hardware');}}).snapshot(),
    journalReady:true,reconciliation:{reviewable:false},qualification:null,
    firmwareArtifact:{verificationScope:'synthetic-test-only',sha256:'A'.repeat(64)},
    commissioning:{definitions:COMMISSIONING_ACCESS_STAGES,evidenceLoaded:false,access:null,session:null,recovery:{required:false}}};
  const connected=()=>({...state,connected:true,port:'COM7',
    status:parseGrblStatus('<Idle|MPos:-100,-100,-20|WCO:0,0,0|FS:0,0|H:1,7|A:|Pn:|P:0>',null,{receivedAt:new Date().toISOString()}),
    preflight:{preflightPassed:true,simulated:false,status:'PASS',configurationFingerprint:'B'.repeat(64),
      settings:[{id:10,actual:511,status:'PASS'},{id:13,actual:0,status:'PASS'},{id:100,actual:320,status:'PASS'},{id:101,actual:320,status:'PASS'},{id:102,actual:533.333333,status:'PASS'}],
      counts:{settingsPassed:5,settingsExpected:5,warnings:0,blockers:0},issues:[]}});
  globalThis.fetch=async(path,options={})=>{
    const input=options.body?JSON.parse(options.body):null; requests.push({path,input});
    if(!online)throw new Error('Synthetic link loss');
    let body={};
    if(path==='/api/state'){if(live&&state.status)state.status.receivedAt=new Date().toISOString();body=structuredClone(state);}
    else if(path==='/api/ports')body=[{path:'COM7',manufacturer:'SYNTHETIC'}];
    else if(path==='/api/session')body={token:'a'.repeat(64)};
    else if(path==='/api/heartbeat')body={ok:true};
    else if(path==='/api/connect'){state=connected();body=state;}
    else if(path==='/api/disconnect'){state={...state,connected:false,armed:false,port:null,status:null,preflight:null};body=state;}
    else if(path==='/api/program'){state={...state,program:{name:input.name,sha256:createHash('sha256').update(input.source).digest('hex'),airRun:input.airRun},job:{state:'loaded',total:10,acknowledged:0}};body=state;}
    else if(path==='/api/command'){if(input.action==='arm')state.armed=true;if(['stop','disarm'].includes(input.action))state.armed=false;body=state;}
    else if(path==='/api/help/models')body={ok:false,available:false,status:'unavailable',message:'No local model installed.',models:[]};
    else if(path==='/api/commissioning/evidence')return Response.json({error:'SYNTHETIC evidence rejection'},{status:400});
    else if(path==='/api/shutdown')body={closing:true};
    else throw new Error(`Unexpected UI request ${path}`);
    return Response.json(body);
  };
  const $=selector=>dom.window.document.querySelector(selector);
  const event=(selector,name='change')=>$(selector).dispatchEvent(new dom.window.Event(name,{bubbles:true}));
  const click=selector=>$(selector).click();
  const field=(selector,value)=>{$(selector).value=value;event(selector);};
  const file=(selector,name,content)=>{Object.defineProperty($(selector),'files',{value:[new File([content],name)],configurable:true});event(selector);};
  try {
    await import('../src/start.js');
    await waitFor(()=>$('#service-state').textContent.includes('board disconnected'),'initial state');
    assert.ok(requests.every(r=>r.path==='/api/state'),'startup does not enumerate, connect, claim ownership or call AI');
    assert.equal(dom.window.document.querySelectorAll('#endstop-map tr').length,4);
    assert.equal($('#position-x').textContent,'—');assert.equal($('[data-command="arm"]').disabled,true);
    click('[data-refresh]'); await waitFor(()=>$('#native-port').options.length===2,'ports after explicit click');
    field('#native-port','COM7');click('[data-connect]');
    await waitFor(()=>$('#position-x').textContent==='-100.000','fresh ISO timestamp position');
    assert.equal($('[data-command="arm"]').disabled,true,'firmware check is not commissioning');
    click('[data-view="setup"]');assert.equal($('#scale-current').value,'320');
    field('#scale-commanded','10');field('#scale-measured','9.9');
    const before=requests.filter(r=>r.path==='/api/command').length;
    click('#calculate-scale');assert.match($('#scale-result').textContent,/323\.232323/);
    assert.equal(requests.filter(r=>r.path==='/api/command').length,before);
    assert.equal($('[data-evidence-result]').value,'');assert.equal($('[data-evidence-save-load]').disabled,true);
    live=false;state.status.receivedAt=new Date(Date.now()-3000).toISOString();
    await waitFor(()=>$('#position-x').textContent==='—','expired reading clears'); live=true;
    const stage=COMMISSIONING_ACCESS_STAGES.find(stage=>stage.id==='uncoupled');
    state.commissioning.session={...stage,stage:stage.id,active:true,axes:['x'],issuedAt:Date.now(),expiresAt:Date.now()+300000,remainingCommands:24,remainingJogMm:{x:2,y:2,z:2}};
    await waitFor(()=>$('#native-step').value==='0.25','stage step limit');
    assert.equal($('#native-feed').value,'50');state.armed=true;
    await waitFor(()=>$('[data-jog="x"]').disabled===false,'only selected axis enabled');
    assert.equal($('[data-jog="y"]').disabled,true);assert.equal($('[data-jog="z"]').disabled,true);
    state.armed=false;state.commissioning.session=null;state.motionQualified=true;
    click('[data-view="cut"]');
    file('#native-file','synthetic-air-run.nc','G21 G90 G94\nG17 G54\nG0 X0 Y0 Z5\nG1 X10 Y0 F100\nG1 X10 Y10\nG1 X0 Y10\nG1 X0 Y0\nM5\nM9\nM30');
    await waitFor(()=>$('.native-program').textContent.includes('synthetic-air-run.nc'),'preview uploaded');
    assert.equal(dom.window.document.querySelectorAll('#path-preview path').length,2);
    $('#native-clear').checked=true;click('[data-command="arm"]');
    await waitFor(()=>$('#service-state').textContent==='Controller armed','explicit arm');
    assert.equal($('[data-command="run"]').disabled,true);
    $('#preview-reviewed').checked=true;event('#preview-reviewed');assert.equal($('[data-command="run"]').disabled,false);
    click('[data-command="disarm"]');await waitFor(()=>$('#service-state').textContent.includes('disarmed'),'disarmed');
    click('#open-help');assert.equal(requests.some(r=>r.path.startsWith('/api/help')),false);
    click('#help-refresh');await waitFor(()=>$('#help-status').textContent==='No local model installed.','explicit AI lookup');
    assert.equal($('#help-answer').textContent,'');click('#close-help');
    // The following identity is deliberately synthetic and confined to this fixture.
    state.motionQualified=false;state.firmwareArtifact.verificationScope='bundled-file-only';
    click('[data-view="setup"]');await waitFor(()=>$('[data-evidence-save-load]').disabled===false,'synthetic evidence form');
    field('[data-evidence-result]','pass');field('[data-evidence-source]',$('[data-evidence-source]').options[1].value);
    field('[data-evidence-operator]','SYNTHETIC TEST ONLY');field('[data-evidence-value]','Fixture review only');field('[data-evidence-unit]','test');
    file('[data-evidence-artifact]','synthetic.txt','SYNTHETIC TEST ONLY. Not a machine acceptance record.');
    await waitFor(()=>$('[data-evidence-hash]').textContent.includes('synthetic.txt') && !$('[data-evidence-save-load]').disabled,'artifact digest');
    click('[data-evidence-save-load]');try { await waitFor(()=>$('[data-evidence-message]').textContent.includes('SYNTHETIC evidence rejection'),'server rejection propagated'); } catch(error) { throw new Error(`${error.message}: ${$('[data-evidence-message]').textContent}`); }
    assert.equal($('[data-evidence-message]').textContent.includes('Evidence loaded'),false);
    click('[data-disconnect]');await waitFor(()=>$('#service-state').textContent.includes('board disconnected'),'disconnected');assert.equal($('#scale-current').value,'');
    online=false;await waitFor(()=>$('#service-state').textContent==='Local service unavailable','link loss');assert.equal($('[data-command="stop"]').disabled,false);
    online=true;await waitFor(()=>$('#service-state').textContent.includes('board disconnected'),'link recovered');
    click('[data-shutdown]');await waitFor(()=>$('#service-state').textContent==='Local service closed','shutdown status');
    assert.equal($('#position-x').textContent,'—');
  } finally {
    dom.window.dispatchEvent(new dom.window.Event('beforeunload'));dom.window.close();hooks.deregister();globalThis.fetch=originalFetch;
    for(const [key,descriptor]of previous){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
  }
});
