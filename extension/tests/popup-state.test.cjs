const test = require('node:test');
const assert = require('node:assert/strict');
const state = import('../popup-state.mjs');
const tab = {id: 7, title: 'Generated meeting', url: 'https://example.test/call/private'};
const status = (tabs = [], extra = {}) => ({browserHealth: {nativeControl: 'connected', filesOk: true, tabs}, ...extra});

test('healthy source transport and unknown call evidence explain the listen-only limitation',async()=>{
  const {popupState}=await state;
  const result=status([{tabId:7,state:'ready'}],{appRecording:'available',tabEvidence:{tabId:7,
    callEvidence:{state:'unknown',reason:'unverified'},captureCapability:{kind:'separated',assurance:'observed'}}});
  const view=popupState(result,tab);
  assert.equal(view.title,'Call found, one side silent');assert.match(view.description,/hasn't heard both sides.*muted on purpose/);
  // Teams sends no remote audio while nobody else speaks: never blame a microphone that may be sending.
  assert.doesNotMatch(view.description,/microphone is not sending/);
  assert.equal(view.reloadTabId,null);assert.equal(view.connected,true);
  result.tabEvidence.callEvidence={state:'active',reason:'activeCall'};
  assert.equal(popupState(result,tab).title,'Call found');
  result.recording=true;result.tabId=7;result.tracks=2;
  assert.equal(popupState(result,tab).title,'Recording this call','actual capture stays distinct from the evidence state');
});

test('a connected worker with no sources never claims that detection or recording works', async () => {
  const {popupState} = await state;
  const view = popupState(status(), tab);
  assert.equal(view.connected, true);
  assert.equal(view.title, 'No call on this tab');
  assert.match(view.description, /Join a call/);
  assert.equal(view.reloadTabId, null);
});
test('another tab needing repair cannot replace the current tab status or reload target', async () => {
  const {popupState} = await state;
  const result = status([{tabId: 4, state: 'reloadRequired'}, {tabId: 7, state: 'ready'}]);
  assert.equal(popupState(result, tab).title, 'Meeting sources detected');
  assert.equal(popupState(result, tab).reloadTabId, null);
  assert.equal(popupState(result, {...tab, id: 4}).reloadTabId, 4);
});
test('another tab recording is never presented as this tab recording', async () => {
  const {popupState} = await state;
  const view = popupState(status([], {recording: true, tabId: 8, tracks: 3}), tab);
  assert.equal(view.title, 'No call on this tab');
  assert.equal(view.fallback.enabled, true);
  assert.equal(view.record.action, 'start', 'another tab recording never offers Stop here');
});
test('recording controls and stream identities stay separate from capture availability', async () => {
  const {popupState} = await state;
  const view = popupState(status([{tabId: 7, state: 'ready'}]), tab);
  assert.equal(view.title, 'Meeting sources detected');
  assert.doesNotMatch(view.title + view.description, /is recording|participants|voices/);
  const empty = popupState(status([], {recording: true, tabId: 7, tracks: 0}), tab);
  assert.match(empty.description, /Nothing has been heard/);
  assert.equal(empty.title, 'Recording, no sound yet');
  const capture = popupState(status([], {recording: true, tabId: 7, tracks: 2}), tab);
  assert.equal(capture.title, 'Recording this call');
  assert.equal(capture.tone, 'rec');
});
test('an active capture suppresses reload even if page health suggests repair', async () => {
  const {popupState} = await state;
  const view = popupState(status([{tabId: 7, state: 'reloadRequired'}], {recording: true, stopping: true, tabId: 7, tracks: 1}), tab);
  assert.equal(view.title, 'Saving the recording…');
  assert.equal(view.reloadTabId, null);
});
test('health checking does not become a reload instruction or successful detection', async () => {
  const {popupState} = await state;
  const view = popupState(status([{tabId: 7, state: 'checking'}]), tab);
  assert.equal(view.title, 'Checking this tab…');
  assert.equal(view.reloadTabId, null);
});
test('file self-check remains diagnostic and missing health never implies readiness', async () => {
  const {popupState} = await state;
  const broken = status([{tabId: 7, state: 'ready'}]);broken.browserHealth.filesOk = false;
  assert.equal(popupState(broken, tab).title, 'Meeting sources detected');
  assert.equal(popupState(broken, tab).fileIssue, true);
  assert.equal(popupState({}, tab).title, 'Can\'t check this tab');
});
test('unsupported pages and absent tabs are described without diagnosing a broken meeting', async () => {
  const {popupState} = await state;
  for(const active of [undefined, {...tab, url:'chrome://extensions/'}, {...tab, url:'file:///meeting.html'}])
    assert.equal(popupState(status(), active).title, 'This page can\'t be recorded');
});
test('source failures remain visible during browser capture', async () => {
  const {popupState} = await state;
  const view = popupState(status([], {recording: true, tabId: 7, tracks: 2, failedSources:['source']}), tab);
  assert.equal(view.tone, 'warning');
  assert.match(view.description, /sources have a problem/);
});
test('meeting detection remains visible when the native connection is unavailable', async () => {
  const {popupState} = await state;
  const result = status([{tabId:7,state:'ready'}]);result.browserHealth.nativeControl = 'disconnected';
  const view = popupState(result,tab);
  assert.equal(view.connected,false);assert.equal(view.title,'Meeting sources detected');
  assert.match(view.description,/isn't connected/);
});

test('a pending Start is not active capture and cannot offer reload', async () => {
  const {popupState} = await state;
  const view = popupState(status([{tabId:7,state:'reloadRequired'}], {recording:false,starting:true,tabId:7}), tab);
  assert.equal(view.title,'Preparing browser capture…');
  assert.equal(view.reloadTabId,null);
  assert.match(view.note,/not yet confirmed/);
  const cancelling = popupState(status([{tabId:7,state:'reloadRequired'}], {recording:false,starting:true,stopping:true,tabId:7}), tab);
  assert.equal(cancelling.title,'Cancelling browser capture…');
  assert.equal(cancelling.reloadTabId,null);
});


test('post-reload guidance stays specific to the same tab until new evidence arrives',async()=>{
 const {popupState}=await state;
 const waiting=popupState(status(),tab,7);
 assert.equal(waiting.title,'Tab reloaded');assert.equal(waiting.reloadTabId,null);
 for(const readiness of ['checking','ready','reloadRequired'])
  assert.notEqual(popupState(status([{tabId:7,state:readiness}]),tab,7).title,waiting.title);
 for(const extra of [{recording:true,tabId:7,tracks:1},{recording:false,starting:true,tabId:7}])
  assert.notEqual(popupState(status([],extra),tab,7).title,waiting.title);
 assert.notEqual(popupState(status(),{...tab,id:8},7).title,waiting.title);
 assert.equal(popupState({},tab,7).title,'Can\'t check this tab');
});

test('popup record control: Start only with an opted-in app and a ready tab, with a reason otherwise', async () => {
  const {popupState} = await state;
  const ready = extra => status([{tabId: 7, state: 'ready'}], {tabId: 7, recording: false, starting: false, appRecording: 'available', ...extra});
  assert.deepEqual(popupState(ready(), tab).record, {action: 'start', enabled: true, hint: '', label: 'Start recording'});
  for (const appRecording of ['disconnected', 'unsupported', undefined]) {
    const control = popupState(ready({appRecording}), tab).record;
    assert.equal(control.enabled, false);
    assert.ok(control.hint, `expected reason for appRecording=${appRecording}`);
  }
  for (const tabs of [[], [{tabId: 4, state: 'ready'}], [{tabId: 7, state: 'checking'}]]) {
    const control = popupState(status(tabs, {appRecording: 'available'}), tab).record;
    assert.equal(control.enabled, false);
    assert.ok(control.hint, `expected reason for tabs=${JSON.stringify(tabs)}`);
  }
  for (const state of ['reloadRequired', 'unavailable'])
    assert.equal(popupState(status([{tabId: 7, state}], {appRecording: 'available'}), tab).record, null);
  // Manual Start stays available for an unverified (listen-only) call with sources.
  const unverified = ready({tabEvidence: {tabId: 7, callEvidence: {state: 'unknown', reason: 'unverified'}, captureCapability: {kind: 'separated', assurance: 'observed'}}});
  assert.equal(popupState(unverified, tab).title, 'Call found, one side silent');
  assert.equal(popupState(unverified, tab).record.enabled, true);
  for (const active of [undefined, {...tab, url: 'chrome://extensions/'}]) assert.equal(popupState(ready(), active).record, null);
  assert.equal(popupState({}, tab).record, null);
});

test('popup record control: Stop for this tab only, with saving and pending feedback', async () => {
  const {popupState} = await state;
  const active = extra => status([{tabId: 7, state: 'ready'}], {tabId: 7, recording: true, tracks: 2, appRecording: 'available', ...extra});
  assert.deepEqual(popupState(active(), tab).record, {action: 'stop', enabled: true, hint: 'Stop here or in Zirmeto.', label: 'Stop recording'});
  assert.deepEqual(popupState(active({recording: false, starting: true}), tab).record.action, 'stop', 'a preparing capture can be stopped');
  assert.deepEqual(popupState(active({stopping: true}), tab).record, {action: 'stop', enabled: false, hint: '', label: 'Saving…'});
  const offline = popupState(active({appRecording: 'disconnected'}), tab).record;
  assert.equal(offline.enabled, false); assert.match(offline.hint, /Stop it in the Zirmeto app/);
  assert.equal(popupState(active({tabId: 8}), tab).record.action, 'start', 'another tab’s capture never offers Stop here');
  const starting = popupState(active({recording: false, recordRequest: {action: 'start', state: 'pending'}}), tab);
  assert.deepEqual(starting.record, {action: 'start', enabled: false, hint: '', label: 'Starting…'});
  assert.equal(starting.title, 'Starting the recording…');
  assert.match(starting.description, /to confirm/);
  const stopping = popupState(active({recordRequest: {action: 'stop', state: 'accepted'}}), tab);
  assert.deepEqual(stopping.record, {action: 'stop', enabled: false, hint: '', label: 'Saving…'});
  assert.equal(stopping.title, 'Saving the recording…');
  assert.equal(popupState(active({tabId: 8, recordRequest: {action: 'stop', state: 'pending'}}), tab).record.label, 'Start recording');
});
test('without a health row, this tab’s reload/checking evidence reaches the record control; evidence-only ready does not enable Start', async () => {
  const {popupState} = await state;
  const evidence = page => status([], {tabId: 7, appRecording: 'available', tabEvidence: {tabId: 7, transport: {page},
    callEvidence: {state: 'unknown', reason: 'unverified'}, captureCapability: {kind: 'unknown', assurance: 'unknown'}}});
  let view = popupState(evidence('reloadRequired'), tab);
  assert.equal(view.title, 'Reload this tab to record');
  assert.equal(view.record, null);
  view = popupState(evidence('checking'), tab);
  assert.equal(view.title, 'Checking this tab…');
  assert.equal(view.record.enabled, false); assert.equal(view.record.hint, 'Ready in a moment.');
  view = popupState(evidence('ready'), tab);
  assert.equal(view.record.enabled, false);
  assert.equal(view.title, 'Not confirmed as a call');
  // Evidence for another tab never stands in for this tab.
  const other = evidence('reloadRequired'); other.tabEvidence.tabId = 8;
  assert.equal(popupState(other, tab).record.enabled, false);
});

test('a tab whose relay was injected after the page loaded asks for a reload instead of claiming only "unverified"',async()=>{
  const {popupState}=await state;
  const evidence=documentStart=>status([{tabId:7,state:'ready'}],{appRecording:'available',tabEvidence:{tabId:7,transport:{page:'ready',documentStart},
    callEvidence:{state:'unknown',reason:'unverified'},captureCapability:{kind:'separated',assurance:'observed'}}});
  const repaired=popupState(evidence(false),tab);
  assert.equal(repaired.title,'Reload to detect calls here');
  assert.equal(repaired.reloadTabId,7,'the popup offers the Reload button for this tab');
  assert.equal(repaired.tone,'warning');assert.match(repaired.description,/start it yourself/);
  for(const trusted of [true,null])assert.equal(popupState(evidence(trusted),tab).title,'Call found, one side silent',
    'a document-start relay with no two-way audio is genuinely listen-only');
  const active=evidence(false);active.tabEvidence.callEvidence={state:'active',reason:'activeCall'};
  assert.equal(popupState(active,tab).title,'Call found','verified active evidence is never replaced by the hint');
});

test('listen-only copy names the cause only when meeting sources are really there',async()=>{
  const {popupState}=await state;
  const evidence=tabs=>status(tabs,{tabEvidence:{tabId:7,callEvidence:{state:'unknown',reason:'unverified'},captureCapability:{kind:'unknown',assurance:'unknown'}}});
  assert.match(popupState(evidence([{tabId:7,state:'ready'}]),tab).description,/hasn't heard both sides/);
  assert.doesNotMatch(popupState(evidence([]),tab).description,/hasn't heard both sides/);
});

test('the whole-tab fallback is an explicit browser action offered beside Start, never during a capture',async()=>{
  const {popupState}=await state;
  const idle=popupState(status([]),tab);
  assert.equal(idle.fallback.enabled,true);assert.equal(idle.fallback.label,'Record the whole tab instead');
  assert.match(idle.fallback.hint,/Your voice won't be recorded/);
  assert.equal(popupState(status([]),{...tab,url:'chrome://extensions'}).fallback,null,'only web pages');
  assert.equal(popupState({},tab).fallback,null,'no worker answer, no action');
  for(const busy of [{recording:true,tabId:7,tracks:1},{starting:true,tabId:7},{recordRequest:{action:'start',state:'pending'},tabId:7}])
    assert.equal(popupState(status([],busy),tab).fallback,null);
  assert.equal(popupState(status([],{recording:true,tabId:8,tracks:1}),tab).fallback.enabled,true,'another tab capture does not hide it here');
});

test('a whole-tab capture started from the popup stops directly, even with no app link; a tracks capture still asks the app',async()=>{
  const {popupState}=await state;
  const wholeTab=popupState({browserHealth:{nativeControl:'disconnected',filesOk:true,tabs:[]},recording:true,tabId:7,tracks:1,mode:'tab',appRecording:'disconnected'},tab);
  assert.equal(wholeTab.record.action,'stop');assert.equal(wholeTab.record.enabled,true);assert.equal(wholeTab.record.direct,true);
  const tracks=popupState({browserHealth:{nativeControl:'disconnected',filesOk:true,tabs:[]},recording:true,tabId:7,tracks:1,mode:'tracks',appRecording:'disconnected'},tab);
  assert.equal(tracks.record.enabled,false);assert.equal(tracks.record.direct,undefined);
  const saving=popupState({browserHealth:{nativeControl:'connected',filesOk:true,tabs:[]},recording:true,stopping:true,tabId:7,tracks:1,mode:'tab'},tab);
  assert.equal(saving.record.enabled,false,'no second stop while saving');
});

test('D-1417: a whole-tab capture on a page with no call shows the capture, never "No call on this tab"',async()=>{
  const {popupState}=await state;
  const result=status([],{recording:true,tabId:7,tracks:1,mode:'tab',captureId:'capture-A',appRecording:'available',
    tabEvidence:{tabId:7,transport:{page:'ready',documentStart:true},callEvidence:{state:'inactive',reason:'noCall'},captureCapability:{kind:'unknown',assurance:'unknown'}}});
  const view=popupState(result,tab);
  assert.equal(view.title,'Browser capture is active');assert.equal(view.tone,'rec');
  assert.equal(view.record.direct,true);assert.equal(view.record.captureId,'capture-A');assert.equal(view.fallback,null);
});

// PR #108 review: the card follows what the worker really has for the tab.
const evidenceFor = (extra = {}) => ({tabEvidence: {tabId: 7, transport: {page: 'ready', documentStart: false}, callEvidence: {state: 'unknown', reason: 'unverified'}, captureCapability: {kind: 'separated', assurance: 'observed'}}, ...extra});

test('the repaired-tab reload prompt and the listen-only explanation need real meeting sources, not a bare relay handshake',async()=>{
  const {popupState}=await state;
  const bare=popupState(status([],evidenceFor()),tab);
  assert.equal(bare.reloadTabId,null,'no meeting row, no reload prompt');
  assert.doesNotMatch(bare.description,/hasn't heard both sides/);
  const sourced=popupState(status([{tabId:7,state:'ready'}],evidenceFor()),tab);
  assert.equal(sourced.reloadTabId,7);assert.equal(sourced.title,'Reload to detect calls here');
  const trusted=popupState(status([{tabId:7,state:'ready'}],{tabEvidence:{...evidenceFor().tabEvidence,transport:{page:'ready',documentStart:true}}}),tab);
  assert.match(trusted.description,/hasn't heard both sides/);
  const handshakeOnly=popupState(status([],{tabEvidence:{...evidenceFor().tabEvidence,transport:{page:'ready',documentStart:true}}}),tab);
  assert.doesNotMatch(handshakeOnly.description,/hasn't heard both sides/,'a relay handshake alone is not incoming audio');
});

test('no reload is offered while the app answers a Start or Stop ask',async()=>{
  const {popupState}=await state;
  for(const action of ['start','stop']){
    const view=popupState(status([{tabId:7,state:'ready'}],{...evidenceFor(),tabId:7,recordRequest:{action,state:'accepted'}}),tab);
    assert.equal(view.reloadTabId,null,action);
  }
});

test('the reload guidance survives the worker push that follows the click, and the old roster does not',async()=>{
  const {popupState}=await state;
  const afterClick=status([],{tabEvidence:{tabId:7,transport:{page:'unavailable'},callEvidence:{state:'unknown',reason:'unverified'},captureCapability:{kind:'unknown',assurance:'unknown'}}});
  assert.equal(popupState(afterClick,tab,7).title,'Tab reloaded','an evidence-only fallback row is not fresh meeting sources');
  assert.equal(popupState(status([{tabId:7,state:'ready'}],evidenceFor()),tab,7).title,'Reload to detect calls here','real sources end the waiting guidance');
});

test('names are shown only while the worker has meeting sources for this tab',async()=>{
  const {popupState}=await state;
  const withNames=tabs=>status(tabs,{...evidenceFor(),participants:['Hypatia']});
  assert.deepEqual(popupState(withNames([]),tab).participants,[]);
  assert.deepEqual(popupState(withNames([{tabId:7,state:'ready'}]),tab).participants,['Hypatia']);
});

test('the call verdict does not depend on the Zirmeto app being connected, open or running',async()=>{
  const {popupState}=await state;
  const make=(connection,call)=>{const result=status([{tabId:7,state:'ready'}],{appRecording:'disconnected',tabEvidence:{tabId:7,callEvidence:call,
    captureCapability:{kind:'separated',assurance:'observed'}}});result.browserHealth.nativeControl=connection;return popupState(result,tab)};
  for (const connection of ['connected','disconnected']) {
    const active=make(connection,{state:'active',reason:'activeCall'});
    assert.equal(active.title,'Call found');
    assert.equal(make(connection,{state:'unknown',reason:'unverified'}).title,'Call found, one side silent',connection);
  }
  const off=make('disconnected',{state:'active',reason:'activeCall'});
  assert.match(off.description,/isn't connected/);
  assert.doesNotMatch(off.title,/not connected|unavailable/i);
  // ...and says nothing about the app while it is connected.
  assert.doesNotMatch(make('connected',{state:'active',reason:'activeCall'}).description,/not connected/);
});
test('an ended call says no call is in progress instead of offering to record it',async()=>{
  const {popupState}=await state;
  for (const connection of ['connected','disconnected']) {
    const result=status([],{tabEvidence:{tabId:7,transport:{page:'ready'},callEvidence:{state:'inactive',reason:'callEnded'},
      captureCapability:{kind:'unknown',assurance:'unknown'}}});result.browserHealth.nativeControl=connection;
    const view=popupState(result,tab);
    assert.equal(view.title,'No call in progress',connection);assert.notEqual(view.tone,'good');
    assert.doesNotMatch(view.description,/start recording this tab/i);
  }
});

test('withheld site access explains the required setting and removes the reload action',async()=>{
 const {popupState}=await state;
 const view=popupState(status([{tabId:7,state:'reloadRequired'}],{siteAccess:false}),tab);
 assert.equal(view.reloadTabId,null);assert.match(view.title,/Allow Zirmeto/);
 assert.match(view.description,/Always allow on this site/);
});

test('an autoplay retry offers the meeting-page action and the fallback discloses microphone coverage',async()=>{
 const {popupState}=await state;
 const recording=status([],{recording:true,tabId:7,failedSources:['source'],audioBlocked:true});
 assert.match(popupState(recording,tab).description,/Click anywhere in the call/);
 assert.match(popupState(status([]),tab).fallback.hint,/Your voice won't be recorded/);
});

test('unverified outgoing audio explains the missing microphone provenance locally',async()=>{
 const {popupState}=await state;
 const result=status([{tabId:7,state:'ready'}],{tabEvidence:{tabId:7,unverifiedMicSenderObserved:true,
   callEvidence:{state:'unknown',reason:'unverified'},captureCapability:{kind:'separated',assurance:'observed'}}});
 const view=popupState(result,tab);
 assert.equal(view.title,"Your microphone isn't confirmed");
 assert.match(view.description,/Your voice may be missing/);
});

test('disabled Start explains the blocker and never invites a manual start', async () => {
  const {popupState} = await state;
  for (const appRecording of ['available', 'unsupported', 'disconnected']) {
    for (const row of [null, 'checking', 'ready']) {
      for (const verdict of ['active', 'unknown', 'inactive']) {
        for (const documentStart of [true, false]) {
          const result = status(row ? [{tabId: 7, state: row}] : [], {appRecording,
            tabEvidence: {tabId: 7, transport: {documentStart}, callEvidence: {state: verdict}}});
          if (appRecording === 'disconnected') result.browserHealth.nativeControl = 'disconnected';
          const view = popupState(result, tab);
          if (appRecording === 'disconnected') assert.match(view.description, /isn't connected/);
          assert.equal(view.record.enabled, appRecording === 'available' && row === 'ready');
          if (view.record.enabled) continue;
          assert.match(view.record.hint, appRecording === 'unsupported' ? /Update/ :
            appRecording === 'disconnected' ? /connection/ : row === 'checking' ? /moment/ : /audio/);
          assert.doesNotMatch(view.description, /start it|you can start/i);
          assert.notEqual(view.tone, 'good');
          if (verdict === 'active' && !row) assert.match(view.description, /call audio/i);
        }
      }
    }
  }
});

test('whole-tab silence and direct Stop refer to the tab with or without the app link', async () => {
  const {popupState} = await state;
  for (const nativeControl of ['connected', 'disconnected']) {
    const result = status([], {tabId: 7, recording: true, mode: 'tab', tracks: 0,
      appRecording: nativeControl === 'connected' ? 'available' : 'disconnected'});
    result.browserHealth.nativeControl = nativeControl;
    const silent = popupState(result, tab);
    assert.match(silent.description, /sound from this tab/);
    const stopping = popupState({...result, stopping: true}, tab);
    assert.match(stopping.title, /Stopping the whole-tab recording/);
    assert.doesNotMatch(stopping.description, /app|call/i);
    assert.equal(stopping.record.enabled, false);
  }
});
