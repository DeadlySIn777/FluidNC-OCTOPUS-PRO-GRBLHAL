import { COMMISSIONING_CHECKS, evaluateCommissioningRecord } from './commissioning-record.js';

const GROUPS = [
  { id:'prepare', title:'Power & identity', description:'Finish the controller, power, stop circuit and cable checks before enabling a motor.',
    stages:['baseline','identity','safety','controller'],
    ids:['octopus_connector_fit','cl57t_alarm_static','stock_limit_harness','cl57t_power_domains'], tool:'wire', stage:'uncoupled' },
  { id:'motors', title:'Motor response', description:'Use the bounded uncoupled test to check direction and response before coupling the axes.',
    ids:['cl57t_interface_scope','cl57t_alarm_truth','gpio_scope','x_uncoupled','z_uncoupled','y_independent'], stage:'uncoupled', tool:'motion' },
  { id:'home', title:'Home & square', description:'Check each home input, then verify Z, X and both Y sides through the reviewed homing stage.',
    ids:['x_home_limit','z_home_limit','y_auto_square','y_mismatch_abort'], stage:'homing', tool:'inputs' },
  { id:'travel', title:'Travel & calibration', description:'Measure actual X, Y and Z travel. Apply a reviewed scale correction only when the measurement calls for it.',
    ids:['x_scale','z_scale','y_coupled_scale','x_fault_thermal','z_fault_thermal','y_fault_thermal'], stage:'motion', tool:'calibration' },
  { id:'probe', title:'Probe & setter', description:'Check sensor response and repeatability before using automatic contact or tool-setting cycles.',
    stages:['probing'], ids:['hw399_identity','stock_sensor_harness','sensor_isolation','probe_truth'], stage:'probing', tool:'motion' },
  { id:'spindle', title:'Spindle & coolant', description:'Verify the drive identity, output circuit and actual speed before a cutting trial.',
    stages:['spindle'], ids:['spindle_identity'], stage:'spindle', tool:'outputs' },
  { id:'job', title:'Work zero & air run', description:'Review the work reference and clearances, then run the reviewed program with cutting outputs off.',
    stages:['table','sender'], ids:['air_run'], stage:'air-run', tool:'cut' },
  { id:'production', title:'After the first cut', description:'Keep the remaining release and acceptance checks separate from the prerequisites for a first controlled trial.',
    stage:'cut-trial', tool:'cut', remaining:true },
];
const SPECIAL = new Set(GROUPS.filter(group=>group.id!=='prepare').flatMap(group=>group.ids??[]));
const titleCase = title => title.charAt(0) + title.slice(1).toLowerCase();
const CHECK_IDS = new Set(COMMISSIONING_CHECKS.map(check=>check.id));
const SHA256 = /^[0-9a-f]{64}$/i;
const list = value => Array.isArray(value) ? value : [];
const knownIds = value => Array.isArray(value) && value.length > 0 && value.every(id=>CHECK_IDS.has(id)) && new Set(value).size === value.length;

function nativeStageReport(stage, definitions) {
  const definition = definitions.find(item=>item?.id===stage?.id);
  if (!definition || !knownIds(definition.prerequisites) || !knownIds(stage?.prerequisites)
    || definition.prerequisites.length!==stage.prerequisites.length || definition.prerequisites.some(id=>!stage.prerequisites.includes(id))
    || !Array.isArray(stage.issues) || !Array.isArray(stage.missingChecks) || typeof stage.eligible!=='boolean'
    || stage.missingChecks.some(check=>!stage.prerequisites.includes(check?.id) || !Array.isArray(check.issues))
    || new Set(stage.missingChecks.map(check=>check.id)).size!==stage.missingChecks.length
    || stage.eligible!==(stage.issues.length===0 && stage.missingChecks.length===0)) return null;
  return stage;
}

/** This is a view of native eligibility and actual local records, not a grant. */
export function buildSetupPlan(snapshot, record, context = {}) {
  const definitions = list(snapshot?.commissioning?.definitions);
  const trial = definitions.find(stage=>stage?.id==='cut-trial' && knownIds(stage.prerequisites));
  const relevant = trial ? new Set(trial.prerequisites) : null;
  const evaluated = evaluateCommissioningRecord(record ?? {}, context ?? {});
  const fingerprint = snapshot?.preflight?.commissioningBaselineFingerprint ?? snapshot?.preflight?.configurationFingerprint;
  const artifact = snapshot?.firmwareArtifact;
  const nativeReady = trial && snapshot?.protocol==='mr1-native-control-v1' && snapshot.connected===true
    && !snapshot.linkLost && !snapshot.serviceStopped && !snapshot.fault && !snapshot.connecting && !snapshot.disconnecting
    && snapshot.preflight?.preflightPassed===true && snapshot.preflight.simulated===false
    && snapshot.preflight.counts?.warnings===0 && snapshot.preflight.counts?.blockers===0
    && context?.controllerSimulated===false && typeof fingerprint==='string' && SHA256.test(fingerprint)
    && fingerprint.toUpperCase()===context.controllerFingerprint?.toUpperCase?.()
    && artifact?.verificationScope==='bundled-file-only' && typeof artifact.sha256==='string' && SHA256.test(artifact.sha256)
    && artifact.sha256.toUpperCase()===context.firmwareSha256?.toUpperCase?.()
    && snapshot.commissioning?.evidenceLoaded===true && /^MR1-[A-Z0-9-]{8,90}$/.test(snapshot.commissioning.machineId)
    && snapshot.commissioning.machineId===context?.machineId
    && snapshot.commissioning.access?.protocol==='mr1-staged-commissioning-v1';
  const reports = nativeReady ? list(snapshot.commissioning.access.stages).map(stage=>nativeStageReport(stage,definitions)) : [];
  const access = reports.length===definitions.length && reports.every(Boolean)
    && new Set(reports.map(stage=>stage.id)).size===definitions.length ? reports : [];
  const accepted = new Set();
  const missingAnywhere = new Set(access.flatMap(stage=>stage.missingChecks.map(check=>check.id)));
  for (const stage of access) if (stage.issues.length===0) {
    for (const id of stage.prerequisites) if (!missingAnywhere.has(id)) accepted.add(id);
  }
  const assigned = new Set();
  const groups = GROUPS.map(group => {
    const checks = COMMISSIONING_CHECKS.filter(check => {
      if (group.remaining) return !assigned.has(check.id);
      if (relevant && !relevant.has(check.id)) return false;
      const matches = group.ids?.includes(check.id) || group.stages?.includes(check.stageId);
      return matches && !assigned.has(check.id) && (group.id!=='prepare' || !SPECIAL.has(check.id));
    }).map(check => {
      assigned.add(check.id);
      const saved = evaluated.record.records[check.id];
      const localValid = evaluated.bindingIssues.length===0 && evaluated.checks[check.id]?.complete === true;
      // A new local failure must remain visible even when an older imported
      // native record still reports acceptance. No local change grants access.
      const state = saved?.result === 'fail' ? 'failed' : accepted.has(check.id) ? 'accepted' : localValid ? 'saved' : saved ? 'stale' : 'pending';
      return { ...check, label:titleCase(check.title), state, nativeAccepted:accepted.has(check.id), issues:evaluated.checks[check.id]?.issues ?? [] };
    });
    const stageAccess = access.find(stage=>stage.id===group.stage);
    return { ...group, checks, accepted:checks.filter(check=>check.state==='accepted').length,
      recorded:checks.filter(check=>['accepted','saved'].includes(check.state)).length,
      eligible:stageAccess?.eligible === true, missing:stageAccess?.missingChecks?.length ?? null };
  });
  const next = groups.filter(group=>!group.remaining).find(group=>group.checks.some(check=>check.state!=='accepted')) ?? groups.at(-1);
  return { groups, recommendedGroup:next.id, trialEligible:access.find(stage=>stage.id==='cut-trial')?.eligible === true,
    total:groups.filter(group=>!group.remaining).reduce((sum,group)=>sum+group.checks.length,0),
    accepted:groups.filter(group=>!group.remaining).reduce((sum,group)=>sum+group.accepted,0),
    scope:relevant ? 'First controlled cut prerequisites' : 'Local setup checklist; native eligibility unavailable' };
}

export function mountFirstRunSetup({ root, getSnapshot, getRecord, getContext, onCheck, onStage, onTool, onGroup = () => {} }) {
  const document = root.ownerDocument;
  let selected = null, selectedCheck = null, navSignature = null, checksSignature = null;
  root.innerHTML = `<div class="section-heading"><div><p class="eyebrow">GUIDED SETUP</p><h2>One task at a time.</h2><p data-setup-summary></p></div><button data-setup-next type="button">Show next required check</button></div>
    <div class="setup-layout"><nav data-setup-nav aria-label="Setup tasks"></nav><div class="setup-task">
      <div class="setup-task-heading"><span data-setup-number class="task-number"></span><div><h3 data-setup-title></h3><p data-setup-description></p></div></div>
      <div class="button-row"><button data-setup-tool type="button"></button><button data-setup-stage type="button">Open test controls</button></div>
      <p data-setup-access class="subtle"></p><div data-setup-checks class="setup-checks"></div>
      <details class="setup-record" data-setup-record><summary data-setup-record-title>Record the selected check</summary><div data-setup-evidence-slot></div></details>
    </div></div>`;
  const $ = selector => root.querySelector(selector);
  const plan = () => buildSetupPlan(getSnapshot(),getRecord(),getContext());
  function chooseCheck(id) {
    const p=plan(), group=p.groups.find(group=>group.checks.some(check=>check.id===id));
    if (!group) return false;
    selected=group.id;selectedCheck=id;
    onCheck(id);$('[data-setup-record]').open=true;render();onGroup(group.id);
    return true;
  }
  function selectGroup(id, { openRecord=false }={}) {
    const group=plan().groups.find(group=>group.id===id);if(!group)return false;
    selected=id;
    const check=group.checks.find(check=>check.state!=='accepted')??group.checks[0];
    if(check&&selectedCheck!==check.id){selectedCheck=check.id;onCheck(check.id);}
    $('[data-setup-record]').open=openRecord;render();onGroup(id);return true;
  }
  function render() {
    const p=plan();selected??=p.recommendedGroup;
    const group=p.groups.find(group=>group.id===selected)??p.groups[0];
    $('[data-setup-summary]').textContent=`${p.scope} · ${p.accepted}/${p.total} accepted by the controller service. Local records are shown separately.`;
    const nextNavSignature=JSON.stringify(p.groups.map(item=>[item.id,item.title,item.accepted,item.checks.length,item.remaining,item.id===selected]));
    if(nextNavSignature!==navSignature){
      const focused=document.activeElement?.closest?.('[data-setup-group]')?.dataset.setupGroup;
      $('[data-setup-nav]').replaceChildren(...p.groups.map((item,i)=>{
      const button=document.createElement('button');button.type='button';button.dataset.setupGroup=item.id;
      button.setAttribute('aria-current',item.id===selected?'step':'false');
      const number=document.createElement('span'),title=document.createElement('span'),count=document.createElement('small');
      number.textContent=String(i+1).padStart(2,'0');title.textContent=item.title;
      count.textContent=item.remaining?'Release checks':`${item.accepted}/${item.checks.length} accepted`;
      button.append(number,title,count);button.onclick=()=>selectGroup(item.id);return button;
      }));
      navSignature=nextNavSignature;
      if(focused)$(`[data-setup-group="${focused}"]`)?.focus({preventScroll:true});
    }
    $('[data-setup-number]').textContent=String(p.groups.indexOf(group)+1).padStart(2,'0');
    $('[data-setup-title]').textContent=group.title;
    $('[data-setup-description]').textContent=group.description;
    $('[data-setup-tool]').textContent=({wire:'Open wiring',inputs:'Check four home inputs',motion:'Open motion controls',calibration:'Open travel calibration',outputs:'Open output controls',cut:'Open job review'})[group.tool];
    $('[data-setup-tool]').onclick=()=>onTool(group.tool);
    $('[data-setup-stage]').onclick=()=>onStage(group.stage);
    $('[data-setup-stage]').textContent=group.eligible?'Review and start this test':'View test requirements';
    $('[data-setup-access]').textContent=group.eligible?'Prerequisites accepted. Starting the test still requires your physical preparation review.':group.missing===null?'Connect the controller, verify the profile and load saved evidence to see test eligibility.':group.missing===0?'Review the controller and evidence binding issues in test requirements.':`${group.missing} prerequisite checks remain for this test. Opening controls never starts motion.`;
    const nextChecksSignature=JSON.stringify(group.checks.map(check=>[check.id,check.label,check.state,check.id===selectedCheck]));
    if(nextChecksSignature!==checksSignature){
      const focused=document.activeElement?.closest?.('[data-setup-check]')?.dataset.setupCheck;
      $('[data-setup-checks]').replaceChildren(...group.checks.map(check=>{
      const button=document.createElement('button');button.type='button';button.dataset.setupCheck=check.id;button.dataset.state=check.state;
      button.setAttribute('aria-pressed',String(check.id===selectedCheck));
      const label=document.createElement('span'),state=document.createElement('small');label.textContent=check.label;
      state.textContent=({accepted:'Accepted',saved:'Saved · load for review',failed:'Failed · correct first',stale:'Needs current evidence',pending:'Record check'})[check.state];
      button.append(label,state);button.onclick=()=>chooseCheck(check.id);return button;
      }));
      checksSignature=nextChecksSignature;
      if(focused)$(`[data-setup-check="${focused}"]`)?.focus({preventScroll:true});
    }
    const check=group.checks.find(check=>check.id===selectedCheck);
    $('[data-setup-record-title]').textContent=check?`Record: ${check.label}`:'Choose a check to record its actual result';
  }
  // Walk locally unsaved records first, even between native uploads. Saved
  // records remain unaccepted until the live service evaluates the bundle.
  function nextRecord() {
    const p=plan(), checks=p.groups.filter(group=>!group.remaining).flatMap(group=>group.checks);
    const next=checks.find(check=>!['accepted','saved'].includes(check.state))
      ?? checks.find(check=>check.state==='saved');
    if (next) chooseCheck(next.id);
    else selectGroup(p.recommendedGroup,{openRecord:true});
    $('[data-setup-record]').scrollIntoView?.({behavior:'smooth',block:'start'});
  }
  $('[data-setup-next]').onclick=nextRecord;
  render();
  return { render, selectGroup, selectCheck:chooseCheck, nextRecord, getSelectedGroup:()=>selected,
    evidenceSlot:$('[data-setup-evidence-slot]'), recordDetails:$('[data-setup-record]') };
}
