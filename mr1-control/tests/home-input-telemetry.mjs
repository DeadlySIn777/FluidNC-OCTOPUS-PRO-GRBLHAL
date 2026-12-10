import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseControllerLine, parseGrblStatus, parseHomeInputs } from '../src/telemetry/grbl-status.js';

const receivedAt = '2026-10-12T10:00:00.000Z';
const expected = mask => ({ version:1, rawHighMask:mask,
  high:{ x:!!(mask&1), yl:!!(mask&2), z:!!(mask&4), yr:!!(mask&8) } });

test('MR1H v1 status and standalone decoding preserve all 16 electrical patterns and the independent MR1F mask', () => {
  for (let mask=0; mask<=15; mask++) {
    const value='1,'+mask;
    assert.deepEqual(parseHomeInputs(value),expected(mask));
    const query='[MR1H:'+value+']';
    assert.deepEqual(parseControllerLine(query),{type:'home-inputs',inputs:expected(mask),raw:query});
    const raw='<Alarm|MPos:1,2,3|FS:0,0|Pn:Y|MR1F:1,'+(15-mask)+'|MR1H:'+value+'|Other:present>';
    const event = parseControllerLine(raw,null,{receivedAt});
    assert.equal(event.type,'status');
    assert.equal(event.status.receivedAt,receivedAt);
    assert.equal(event.status.raw,raw);
    assert.deepEqual(event.status.homeInputs,expected(mask));
    assert.deepEqual(event.status.driveFaultInputs,expected(15-mask));
    assert.deepEqual(event.status.pins.limits,{y:true});
    assert.deepEqual(event.status.extra,{Other:'present'});
  }
});

test('unsupported versions, bad formatting and out-of-range masks stay unknown, never coerced to low', () => {
  for (const value of [null,undefined,{},['1,1'],0,false]) assert.equal(parseHomeInputs(value),null);
  for (const value of ['', '1', '0,1', '2,4', '1,-1', '1,16', '1,255', '1,01', '1,+1', '1, 0', ' 1,0', '1,0 ', '1,0.0', '1,1,0', '1,0x2']) {
    assert.equal(parseHomeInputs(value),null,value);
    const event=parseControllerLine('[MR1H:'+value+']');
    assert.equal(event.type,'home-inputs');
    assert.equal(event.inputs,null,value);
  }
});

test('new frames never carry forward MR1H on missing, malformed or duplicate reports; standalone data is not an inline update', () => {
  const previous=parseGrblStatus('<Idle|MPos:1,2,3|MR1H:1,2|WCO:1,0,1>');
  for (const suffix of ['', '|MR1H:', '|MR1H:1,17', '|MR1H:2,8', '|MR1H:1,2|MR1H:1,2', '|MR1H:1,2|MR1H:1,8', '|MR1H:bad|MR1H:1,2']) {
    const next=parseControllerLine('<Idle|MPos:1,2,3|Pn:Y|MR1F:1,4'+suffix+'>',previous).status;
    assert.equal(next.homeInputs,null,suffix);
    assert.deepEqual(next.position.wco,{x:1,y:0,z:1});
    assert.deepEqual(next.driveFaultInputs,expected(4));
  }
  assert.deepEqual(parseControllerLine('[MR1H:1,8]',previous).inputs,expected(8));
  assert.deepEqual(previous.homeInputs,expected(2));
  assert.equal(parseGrblStatus('<Idle|Pn:Y>',previous).homeInputs,null);
});
