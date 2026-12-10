// Browser integration against synthetic HTTP state only. Never opens a serial port.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { preview } from 'vite';
import { importDependency } from '../tools/optional-dependencies.mjs';
import { COMMISSIONING_ACCESS_STAGES } from '../service/commissioning-policy.mjs';
import { parseGrblStatus } from '../src/telemetry/grbl-status.js';
import { NativeController } from '../service/native-controller.mjs';
import { profile } from './fixtures/native-wire.mjs';

const { chromium } = await importDependency('playwright');
const root = fileURLToPath(new URL('..',import.meta.url));
const server = await preview({ root, preview:{host:'127.0.0.1',port:0,strictPort:true,open:false} });
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch({ headless:true, executablePath:process.env.PLAYWRIGHT_CHROME || undefined });
const context = await browser.newContext({ viewport:{width:1440,height:1000} });
const page = await context.newPage();
const pageErrors=[], requests=[];
page.on('pageerror',error=>pageErrors.push(error.message));
const synthetic = new NativeController({profile,portFactory:()=>{throw new Error('A browser smoke test must never open a port');}}).snapshot();
let online=true, live=true;
let state={...synthetic,journalReady:true,reconciliation:{reviewable:false},qualification:null,
  firmwareArtifact:{verificationScope:'synthetic-test-only',sha256:'A'.repeat(64)},
  commissioning:{definitions:COMMISSIONING_ACCESS_STAGES,evidenceLoaded:false,access:null,session:null,recovery:{required:false}}};
function connectedState() {
  return {...state,connected:true,port:'COM7',status:parseGrblStatus('<Idle|MPos:-100,-100,-20|WCO:0,0,0|FS:0,0|H:1,7|A:|Pn:|P:0>',null,{receivedAt:new Date().toISOString()}),
    preflight:{preflightPassed:true,simulated:false,status:'PASS',configurationFingerprint:'B'.repeat(64),
      settings:[{id:10,actual:511,status:'PASS'},{id:13,actual:0,status:'PASS'},{id:100,actual:320,status:'PASS'},{id:101,actual:320,status:'PASS'},{id:102,actual:533.333333,status:'PASS'}],
      counts:{settingsPassed:5,settingsExpected:5,warnings:0,blockers:0},issues:[]}};
}
await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,input=req.method()==='POST'?req.postDataJSON():null;
  requests.push({path,input});
  if(!online) return route.abort();
  let body={};
  if(path==='/api/state') { if(live&&state.status) state.status.receivedAt=new Date().toISOString(); body=state; }
  else if(path==='/api/ports') body=[{path:'COM7',manufacturer:'SYNTHETIC UI FIXTURE'}];
  else if(path==='/api/session') body={token:'a'.repeat(64)};
  else if(path==='/api/heartbeat') body={ok:true};
  else if(path==='/api/connect') { state=connectedState(); body=state; }
  else if(path==='/api/disconnect') {state={...state,connected:false,port:null,status:null,preflight:null,armed:false};body=state;}
  else if(path==='/api/program') {state={...state,program:{name:input.name,sha256:createHash('sha256').update(input.source).digest('hex'),airRun:input.airRun},job:{state:'loaded',total:10,acknowledged:0}};body=state;}
  else if(path==='/api/command') {if(input.action==='arm')state.armed=true;if(['stop','disarm'].includes(input.action))state.armed=false;body=state;}
  else if(path==='/api/help/models') body={ok:false,available:false,status:'unavailable',message:'No local model installed.',models:[]};
  else if(path==='/api/commissioning/evidence') return route.fulfill({status:409,json:{error:'SYNTHETIC rejection: evidence is not accepted'}});
  else throw new Error(`Unexpected UI endpoint: ${path}`);
  await route.fulfill({status:200,json:body});
});
try {
  await page.goto(origin+'/start.html?native=1');
  await page.getByText('Local service ready · board disconnected',{exact:true}).waitFor();
  assert.equal(requests.some(r=>r.path!=='/api/state'),false,'page load must not enumerate ports, claim a session, or request AI');
  assert.equal(await page.locator('#endstop-map tr').count(),4);
  assert.equal(await page.locator('#position-x').textContent(),'—');
  assert.equal(await page.locator('[data-command="arm"]').isDisabled(),true);
  assert.equal(await page.locator('[data-command="stop"]').isVisible(),true);
  await mkdir(resolve(root,'screenshots'),{recursive:true});
  await page.screenshot({path:resolve(root,'screenshots/start-wire-desktop.png'),fullPage:true});
  await page.locator('[data-refresh]').click();
  await page.locator('#native-port').selectOption('COM7');
  await page.locator('[data-connect]').click();
  await page.getByText('Controller connected · disarmed',{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('#position-x').textContent==='-100.000');
  assert.equal(await page.locator('[data-command="arm"]').isDisabled(),true,'a passing firmware check alone grants no motion');
  await page.locator('[data-view="setup"]').click();
  await page.locator('[data-setup-group="travel"]').click();
  assert.equal(await page.locator('#scale-current').inputValue(),'320');
  await page.locator('#scale-commanded').fill('10'); await page.locator('#scale-measured').fill('9.9');
  const commandsBefore=requests.filter(r=>r.path==='/api/command').length;
  await page.locator('#calculate-scale').click();
  assert.match(await page.locator('#scale-result').textContent(),/323\.232323/);
  assert.equal(requests.filter(r=>r.path==='/api/command').length,commandsBefore,'calculator sends no settings or motion');
  assert.equal(await page.locator('[data-evidence-result]').inputValue(),'','no default passing evidence');
  assert.equal(await page.locator('[data-evidence-save-load]').isDisabled(),true,'synthetic artifact cannot produce a physical evidence binding');
  await page.screenshot({path:resolve(root,'screenshots/start-setup-desktop.png'),fullPage:true});
  live=false; state.status.receivedAt=new Date(Date.now()-3000).toISOString();
  await page.waitForFunction(()=>document.querySelector('#position-x').textContent==='—');
  live=true;
  state.motionQualified=true;
  await page.locator('[data-view="cut"]').click();
  await page.locator('#native-file').setInputFiles({name:'synthetic-cut.nc',mimeType:'text/plain',buffer:Buffer.from('G90 G94\nG17\nG21\nG40 G49 G80\nM5 M9\nG53 G0 Z-2\nT1\nM0\nS2000 M3\nG54\nG0 X2 Y3\nG0 Z5\nG1 Z-1 F100\nG1 X12 Y3 F200\nG2 X12 Y13 I0 J5\nG1 X2 Y13\nG1 X2 Y3\nG0 Z5\nM5 M9\nG53 G0 Z-2\nM30')});
  await page.waitForFunction(()=>!document.querySelector('#preview-reviewed').disabled);
  await page.waitForFunction(()=>document.querySelector('.native-program').textContent.includes('synthetic-cut.nc'));
  assert.equal(await page.locator('#path-preview path').count(),2);
  await page.locator('.motion-drawer > summary').click();
  await page.locator('#native-clear').check(); await page.locator('[data-command="arm"]').click();
  await page.getByText('Controller armed',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-command="run"]').isDisabled(),true,'arming never bypasses file review');
  await page.locator('#preview-reviewed').check();
  assert.equal(await page.locator('[data-command="run"]').isEnabled(),true);
  await page.screenshot({path:resolve(root,'screenshots/start-cut-desktop.png'),fullPage:true});
  await page.locator('#advanced-link').click(); assert.ok(page.url().includes('/start.html'));
  await page.locator('[data-command="disarm"]').click();
  await page.getByText('Controller connected · disarmed',{exact:true}).waitFor();
  await page.locator('#open-help').click();
  assert.equal(requests.some(r=>r.path.startsWith('/api/help')),false,'opening help does not start a model or lookup');
  await page.locator('#help-refresh').click(); await page.getByText('No local model installed.',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-command="stop"]').isVisible(),true);
  await page.locator('#close-help').click();
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-view="wire"]').click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'phone layout has no horizontal overflow');
  const stopBox=await page.locator('[data-command="stop"]').boundingBox();assert.ok(stopBox.y+stopBox.height<=844);
  await page.screenshot({path:resolve(root,'screenshots/start-wire-mobile.png'),fullPage:true});
  await page.locator('[data-disconnect]').click(); await page.getByText('Local service ready · board disconnected',{exact:true}).waitFor();
  await page.locator('[data-view="setup"]').click(); assert.equal(await page.locator('#scale-current').inputValue(),'');
  online=false;
  await page.getByText('Local service unavailable',{exact:true}).waitFor();
  assert.equal(await page.locator('#position-x').textContent(),'—');
  assert.equal(await page.locator('[data-command="stop"]').isEnabled(),true,'a lost link cannot hide a stop retry');
  assert.deepEqual(pageErrors,[]);
  console.log('PASS: simple UI — explicit connection, unknown/stale status, real gating, candidate-only scaling, reviewed preview, read-only local AI, persistent stop, mobile layout. Synthetic HTTP only; no hardware tested.');
} finally {
  await browser.close(); await new Promise(resolve=>server.httpServer.close(resolve));
}
