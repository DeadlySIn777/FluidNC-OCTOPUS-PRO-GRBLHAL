// Real parser / native program-contract integration with a DOM-only view.
// No browser process, controller connection, network request or motion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { parseGcodeProgram } from '../src/gcode-program.js';
import { prepareProgram } from '../service/native-controller.mjs';
import { mountFirstRunJob, describeFirstRunJob, projectFirstRunJob, projectJobPoint, FIRST_RUN_JOB_VIEWS } from '../src/first-run-job.js';

const CUT = ['G90 G94','G17','G21','G40 G49 G80','M5 M9','G53 G0 Z-2','T1','M0','S2000 M3','G54',
  'G0 X2 Y3','G0 Z5','G1 Z-1 F100','G1 X12 Y3 F200','G2 X12 Y13 I0 J5','G1 X2 Y13','G1 X2 Y3',
  'G0 Z5','M5 M9','G53 G0 Z-2','M30'].join('\n');
const AIR = CUT.replace('S2000 M3','M5');
const hash = source => createHash('sha256').update(source).digest('hex').toUpperCase();
const close = (value,expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} != ${expected}`);
const waitFor = async predicate => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Job view did not settle.');
    await new Promise(resolve => setTimeout(resolve,5));
  }
};
function setup(t) {
  const dom = new JSDOM('<main id="job"></main>', { url:'http://127.0.0.1:5174/start.html?native=1' });
  const root = dom.window.document.querySelector('#job'), changes = [];
  const state = { protocol:'mr1-native-control-v1', connected:true, port:'COM7', armed:false, busy:false,
    preflight:{ configurationFingerprint:'A'.repeat(64) }, program:null,
    status:{ position:{ wco:{x:0,y:0,z:0} }, tool:1, workCoordinateSystem:'G54' } };
  const ui = mountFirstRunJob({ root, getSnapshot:() => state, onReviewChange:change => changes.push(change) });
  const $ = selector => root.querySelector(selector);
  const click = selector => $(selector).click();
  const event = (selector,name = 'change') => $(selector).dispatchEvent(new dom.window.Event(name,{bubbles:true}));
  const approved = () => { $('#preview-reviewed').checked = true; event('#preview-reviewed'); };
  const nativeLoad = (source,name = 'fixture.nc',airRun = false) => {
    const program = prepareProgram(source,name,{airRun});
    state.program = { name:program.name, sha256:program.sha256, airRun:program.airRun, validation:program.validation };
    ui.render(state); return program;
  };
  const previewAndLoad = async (source = CUT, options = {}) => {
    const returned = await ui.loadPreview(source,options.name ?? 'fixture.nc',{airRun:options.airRun ?? false});
    assert.equal(returned,source); nativeLoad(returned,options.name ?? 'fixture.nc',options.airRun ?? false);
  };
  t.after(() => { ui.destroy(); dom.window.close(); });
  return { ui,state,changes,root,dom,$,click,event,approved,nativeLoad,previewAndLoad };
}

test('four projections use the actual XYZ coordinates, including vertical moves', () => {
  const p = {x:2,y:3,z:5};
  assert.deepEqual(projectJobPoint(p,'xy'),{u:2,v:-3});
  assert.deepEqual(projectJobPoint(p,'xz'),{u:2,v:-5});
  assert.deepEqual(projectJobPoint(p,'yz'),{u:3,v:-5});
  const iso = projectJobPoint(p,'iso');
  close(iso.u,-1 / Math.sqrt(2)); close(iso.v,5 / Math.sqrt(6) - 5 * Math.sqrt(2 / 3));
  assert.notDeepEqual(iso,projectJobPoint({...p,z:0},'iso'));
  assert.throws(() => projectJobPoint({...p,z:NaN}),/finite XYZ/);
  assert.throws(() => projectJobPoint(p,'unknown'),/supported view/);
});

test('every actual parser segment, including tessellated arcs, is drawn and fitted in every view', async () => {
  const job = parseGcodeProgram(CUT);
  assert.equal(job.stats.arcs,1); assert.ok(job.segments.length > 10);
  for (const view of Object.keys(FIRST_RUN_JOB_VIEWS)) {
    const drawing = await projectFirstRunJob(job,view);
    assert.equal(drawing.segmentCount,job.segments.length);
    assert.equal((drawing.paths.rapid.match(/M/g) ?? []).length,job.stats.rapids);
    assert.equal((drawing.paths.cut.match(/M/g) ?? []).length,job.stats.cuts);
    for (const segment of job.segments) for (const point of [segment.from,segment.to]) {
      const projected = projectJobPoint(point,view);
      assert.ok(projected.u >= drawing.fit.x && projected.u <= drawing.fit.x + drawing.fit.width);
      assert.ok(projected.v >= drawing.fit.y && projected.v <= drawing.fit.y + drawing.fit.height);
    }
  }
});

test('real parser ranges are metric for inch input; omissions and multiple offsets stay explicit', () => {
  const inchSource = 'G20 G90\nG54\nG0 X0 Y0 Z0.2\nG1 X1 Y0 Z-0.1 F10\nG1 Y1';
  const inchJob = parseGcodeProgram(inchSource), inch = describeFirstRunJob(inchSource,inchJob);
  assert.equal(inch.sourceUnits,'G20 inches'); close(inchJob.span.x,25.4); close(inchJob.bounds.min.z,-2.54);
  assert.ok(inch.zMotion.descending > 0 && inch.zMotion.rising > 0);
  const job = parseGcodeProgram(CUT), detail = describeFirstRunJob(CUT,job);
  assert.deepEqual(detail.omitted.map(item => item.line),[6,11,20]);
  assert.match(detail.omitted[0].targets,/Z-2 mm/);
  assert.match(detail.omitted[1].reason,/first work reposition/);
  assert.equal(detail.zMotion.sourceLines,3);
  close(detail.zMotion.totalTravelMm,17);
  const multiple = 'G21 G90\nG54\nG0 X0 Y0 Z5\nG1 X10 F100\nG55\nG0 X20\nG1 Y10';
  assert.deepEqual(describeFirstRunJob(multiple,parseGcodeProgram(multiple)).workOffsets,['G54','G55']);
  const mixed = `${inchSource}\nG21\nG1 X30`;
  assert.equal(describeFirstRunJob(mixed,parseGcodeProgram(mixed)).sourceUnits,'Mixed G20 inches / G21 mm');
});

test('review preserves CRLF source/hash and matches the real native program contract before approval', async t => {
  const f = setup(t), exact = CUT.replaceAll('\n','\r\n') + '\r\n';
  assert.equal(f.ui.getReviewedSource(),null);
  const returned = await f.ui.loadPreview(exact,'exact-source.nc');
  assert.equal(returned,exact);
  assert.equal(f.$('#program-source').textContent,exact);
  assert.equal(f.ui.getReviewState().sourceSha256,hash(exact));
  assert.equal(f.$('#preview-reviewed').disabled,true);
  f.approved(); assert.equal(f.ui.getReviewedSource(),null);
  const prepared = f.nativeLoad(returned,'exact-source.nc');
  assert.equal(prepared.sha256.toUpperCase(),hash(exact));
  assert.equal(f.$('#preview-reviewed').disabled,false);
  assert.equal(f.ui.getReviewedSource(),null);
  f.approved(); assert.equal(f.ui.getReviewedSource(),exact);
  assert.equal(f.changes.at(-1).reviewed,true);
  assert.equal(f.$('[data-job-range="z"] [data-min]').textContent,'-1');
  assert.equal(f.$('[data-job-range="z"] [data-max]').textContent,'5');
  assert.equal(f.$('[data-job-range="z"] [data-span]').textContent,'6');
  assert.match(f.$('[data-job-units]').textContent,/G21 mm.*ranges in mm/);
  assert.equal(f.$('[data-job-omissions]').hidden,false);
  assert.equal(f.root.querySelectorAll('[data-job-omitted-lines] li').length,3);
  assert.ok(f.root.querySelectorAll('#preview-warnings li').length >= 2);
  assert.equal(Number(f.$('#path-preview').dataset.segmentCount),parseGcodeProgram(exact).segments.length);
});

test('view selection, fit, keyboard/buttons, wheel and pointer pan change the camera without dropping segments', async t => {
  const f = setup(t); await f.previewAndLoad();
  const svg = f.$('#path-preview'), allSegments = Number(svg.dataset.segmentCount);
  for (const view of ['xz','yz','iso','xy']) {
    f.click(`[data-job-view="${view}"]`);
    await waitFor(() => svg.dataset.projection === view && !f.ui.getReviewState().drawing);
    assert.equal(f.$(`[data-job-view="${view}"]`).getAttribute('aria-pressed'),'true');
    assert.equal(Number(svg.dataset.segmentCount),allSegments);
  }
  const fit = svg.getAttribute('viewBox'), baseWidth = Number(fit.split(' ')[2]);
  f.click('[data-job-camera="in"]'); assert.ok(Number(svg.getAttribute('viewBox').split(' ')[2]) < baseWidth);
  f.click('[data-job-pan="right"]'); const afterPan = svg.getAttribute('viewBox');
  svg.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));
  assert.notEqual(svg.getAttribute('viewBox'),afterPan);
  svg.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'f',bubbles:true,cancelable:true}));
  assert.equal(svg.getAttribute('viewBox'),fit);
  svg.getBoundingClientRect = () => ({left:0,top:0,width:960,height:520});
  const wheel = new f.dom.window.WheelEvent('wheel',{deltaY:-100,clientX:480,clientY:260,bubbles:true,cancelable:true});
  svg.dispatchEvent(wheel); assert.equal(wheel.defaultPrevented,true);
  assert.ok(Number(svg.getAttribute('viewBox').split(' ')[2]) < baseWidth);
  const pointer = (type,x,y) => {
    const event = new f.dom.window.MouseEvent(type,{button:0,clientX:x,clientY:y,bubbles:true,cancelable:true});
    Object.defineProperty(event,'pointerId',{value:1}); svg.dispatchEvent(event);
  };
  const beforeDrag = svg.getAttribute('viewBox'); pointer('pointerdown',200,200); pointer('pointermove',260,220); pointer('pointerup',260,220);
  assert.notEqual(svg.getAttribute('viewBox'),beforeDrag);
  f.click('[data-job-camera="fit"]'); assert.equal(svg.getAttribute('viewBox'),fit);
  assert.equal(Number(f.$('[data-job-path="rapid"]').dataset.segmentCount) + Number(f.$('[data-job-path="cut"]').dataset.segmentCount),allSegments);
});

test('source line inspection selects actual arc and Z segments and links omitted moves to exact source', async t => {
  const f = setup(t); await f.previewAndLoad();
  const field = f.$('[data-job-line]'); field.value = '15'; f.event('[data-job-line]','input');
  assert.equal(f.$('[data-job-line-source]').textContent,'G2 X12 Y13 I0 J5');
  assert.equal(f.root.querySelectorAll('[data-job-highlight] line').length,parseGcodeProgram(CUT).segments.filter(segment => segment.sourceLine === 15).length);
  field.value = '13'; f.event('[data-job-line]','input');
  assert.match(f.$('[data-job-line-detail]').textContent,/Z 5 → -1 mm/);
  f.click('[data-job-omitted-lines] [data-job-source-line="6"]');
  assert.equal(field.value,'6');
  assert.equal(f.$('[data-job-line-source]').textContent,'G53 G0 Z-2');
  assert.match(f.$('[data-job-line-detail]').textContent,/not drawn/);
  assert.equal(f.root.querySelectorAll('[data-job-highlight] line').length,0);
});

test('a valid multi-offset program prominently discloses the shared drawing origin', async t => {
  const f = setup(t);
  const source = CUT.replace('G0 Z5\nM5 M9\nG53 G0 Z-2\nM30',
    'G0 Z5\nM5 M9\nG53 G0 Z-2\nG55\nG0 X2 Y3\nG0 Z5\nS2000 M3\nG1 X5 F100\nM5 M9\nG53 G0 Z-2\nM30');
  await f.previewAndLoad(source);
  assert.equal(f.$('[data-job-multiple-wcs]').hidden,false);
  assert.match(f.$('[data-job-multiple-wcs]').textContent,/one shared origin.*physical separation is unknown/);
  assert.match(f.$('[data-job-units]').textContent,/G54, G55/);
});

test('native blockers remain visible with usable source feedback and cannot be approved by a matching hash', async t => {
  const f = setup(t), invalid = CUT.replace('G53 G0 Z-2','G53 G0 Z-20');
  await assert.rejects(f.ui.loadPreview(invalid,'bad-retract.nc'),/Correct the NC source/);
  assert.equal(f.$('#program-source').textContent,invalid);
  assert.equal(Number(f.$('#path-preview').dataset.segmentCount),parseGcodeProgram(invalid).segments.length);
  assert.ok(f.root.querySelectorAll('[data-job-blockers] li').length > 0);
  assert.match(f.$('[data-job-validation]').textContent,/controller blocker/);
  f.state.program = {sha256:hash(invalid).toLowerCase(),airRun:false}; f.ui.render(f.state);
  f.approved(); assert.equal(f.ui.getReviewedSource(),null);
  assert.equal(f.$('#preview-reviewed').disabled,true);
  f.click('[data-job-blockers] [data-job-source-line="6"]');
  assert.equal(f.$('[data-job-line-source]').textContent,'G53 G0 Z-20');
  const unsupported = CUT.replace('G1 X12 Y3 F200','G41 G1 X12 Y3 F200');
  await assert.rejects(f.ui.loadPreview(unsupported,'unsupported-comp.nc'),/Compensation Type = In Computer/);
  assert.equal(f.$('#program-source').textContent,unsupported);
  assert.equal(f.$('#path-preview').dataset.segmentCount,'0');
  assert.match(f.$('[data-job-error]').textContent,/G41/);
  assert.equal(f.ui.getReviewedSource(),null);
});

test('new hash, connection, configuration, tool and work-zero changes invalidate exact-source review', async t => {
  const f = setup(t); await f.previewAndLoad();
  for (const mutate of [
    () => { f.state.program.sha256 = 'F'.repeat(64); },
    () => { f.state.connected = false; },
    () => { f.state.preflight.configurationFingerprint = 'C'.repeat(64); },
    () => { f.state.status.position.wco.z = -4; },
    () => { f.state.status.tool = 2; },
    () => { f.state.linkLost = true; },
  ]) {
    f.state.connected = true; f.state.linkLost = false; f.nativeLoad(CUT); f.approved();
    assert.equal(f.ui.getReviewedSource(),CUT);
    mutate(); // getReviewedSource rechecks even if the caller did not render.
    assert.equal(f.ui.getReviewedSource(),null);
    assert.equal(f.$('#preview-reviewed').checked,false);
  }
});

test('changing the air-run selector clears approval and requires matching loaded source mode', async t => {
  const f = setup(t); await f.previewAndLoad(); f.approved();
  f.ui.setMode(true);
  assert.equal(f.ui.getReviewedSource(),null);
  assert.equal(f.$('#preview-reviewed').checked,false);
  assert.match(f.$('[data-job-review-state]').textContent,/Reload this file/);
  f.ui.setMode(false); assert.equal(f.ui.getReviewedSource(),null);
  f.approved(); assert.equal(f.ui.getReviewedSource(),CUT);
  f.state.program.airRun = true;
  assert.equal(f.ui.getReviewedSource(),null);
  await f.previewAndLoad(AIR,{airRun:true}); f.approved();
  assert.equal(f.ui.getReviewedSource(),AIR);
  assert.equal(f.ui.getReviewState().airRun,true);
});

test('a newer file supersedes an in-flight parse and failed imports never inherit old approval', async t => {
  const f = setup(t); await f.previewAndLoad(); f.approved();
  const obsolete = f.ui.loadPreview(CUT,'obsolete.nc').catch(error => error);
  const replacement = CUT.replace('F200','F210');
  const latest = f.ui.loadPreview(replacement,'latest.nc');
  assert.equal(f.ui.getReviewedSource(),null);
  assert.equal(await latest,replacement);
  assert.equal((await obsolete).name,'AbortError');
  assert.equal(f.$('[data-job-name]').textContent,'latest.nc');
  assert.equal(f.$('#program-source').textContent,replacement);
  assert.equal(f.ui.getReviewState().sourceSha256,hash(replacement));
  f.nativeLoad(replacement,'latest.nc'); f.approved();
  await assert.rejects(f.ui.loadPreview('','empty.nc'),/No supported motion/);
  assert.equal(f.ui.getReviewedSource(),null);
  assert.equal(f.$('#preview-reviewed').checked,false);
});

test('new job preparation refuses armed or busy state before parsing or loading', async t => {
  const f = setup(t); await f.previewAndLoad(); f.approved();
  f.state.armed = true;
  await assert.rejects(f.ui.loadPreview(CUT,'replacement.nc'),/Disarm/);
  assert.equal(f.ui.getReviewedSource(),null);
  f.state.armed = false; f.state.busy = true;
  await assert.rejects(f.ui.loadPreview(CUT,'replacement.nc'),/finish the current operation/);
});

test('large real-parser jobs retain every segment and projection cancellation stays explicit', async () => {
  const source = ['G21 G90','G0 X0 Y0 Z1','G1 X1 F100',...Array.from({length:20020},(_,index) => `G1 X${index % 2 ? 1 : 0} Y${Math.floor(index / 2) % 5}`)].join('\n');
  const job = parseGcodeProgram(source);
  assert.ok(job.segments.length > 20000);
  const drawing = await projectFirstRunJob(job,'iso');
  assert.equal(drawing.segmentCount,job.segments.length);
  assert.equal((`${drawing.paths.rapid} ${drawing.paths.cut}`.match(/M/g) ?? []).length,job.segments.length);
  const cancellation = new AbortController();
  const pending = projectFirstRunJob(job,'xz',{signal:cancellation.signal});
  cancellation.abort(); await assert.rejects(pending,{name:'AbortError'});
});
