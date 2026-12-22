// Only describe evidence exposed by the current worker. A native port, a page
// hook, a recording request, and confirmed saved audio are different things.
import { tabEvidenceView } from './tab-evidence.mjs';
import { cleanParticipants } from './participants.mjs';

// popup-record-v1: Start/Stop asks the connected Zirmeto app. The button only
// reflects this tab's own capture state and says why it is unavailable.
export function recordControl(result, tab, current) {
  if (!result?.browserHealth || !tab || !/^https?:/.test(tab.url || '')) return null;
  const mine = result.tabId === tab.id;
  const app = ['available', 'disconnected', 'unsupported'].includes(result.appRecording) ? result.appRecording : 'unsupported';
  const request = mine && ['start', 'stop'].includes(result.recordRequest?.action) ? result.recordRequest : null;
  if (request) return {action: request.action, enabled: false, hint: '', label: request.action === 'start' ? 'Starting…' : 'Saving…'};
  if (mine && (result.recording === true || result.starting === true)) {
    if (result.stopping === true) return {action: 'stop', enabled: false, hint: '', label: 'Saving…'};
    const hint = app === 'available' ? '' : app === 'disconnected' ?
      'Stop it in the Zirmeto app.' :
      'This version of Zirmeto cannot stop recordings from the browser. Stop it in the Zirmeto app.';
    return {action: 'stop', enabled: !hint, hint: hint || 'Stop here or in Zirmeto.', label: 'Stop recording'};
  }
  const hint = result.browserHealth.nativeControl !== 'connected' || app === 'disconnected' ?
    'Open Zirmeto and check the app connection.' :
    app === 'unsupported' ? 'Update Zirmeto to start recording here.' :
    current?.state === 'checking' ? 'Ready in a moment.' :
    current?.state !== 'ready' ? 'Wait for call audio before starting.' : '';
  return {action: 'start', enabled: !hint, hint, label: 'Start recording'};
}

// Whole-tab recording is always the person's explicit browser click: the app cannot obtain it.
// It records everything the tab plays, so it is offered next to, never instead of, Start recording.
function tabFallback(result, tab) {
  if (!result?.browserHealth || !tab || !/^https?:/.test(tab.url || '')) return null;
  if (result.tabId === tab.id && (result.recording === true || result.starting === true)) return null;
  if (result.recordRequest) return null;
  if (result.otherCapture === true) return {label: 'Record the whole tab instead', enabled: false,
    hint: 'Another recording is running. Stop it first.'};
  return {label: 'Record the whole tab instead', enabled: true,
    hint: "Your voice won't be recorded."};
}

export function popupState(result, tab, reloadedTabId = null) {
  const health = result?.browserHealth;
  const connected = health?.nativeControl === 'connected';
  const evidence = result?.tabEvidence?.tabId === tab?.id && tab ? tabEvidenceView(result, tab.id) : null;
  const row = health?.tabs?.find(item => item.tabId === tab?.id);
  // A relay handshake alone never enables Start.
  const page = evidence?.transport.page;
  const current = row || (['reloadRequired', 'checking'].includes(page) ? {state: page} : null);
  const record = recordControl(result, tab, current);
  const view = {connected, fileIssue: health?.filesOk === false, tone: 'neutral', reloadTabId: null,
    connection: !health ? 'Not checked' : !connected ? 'App disconnected' :
      result.appRecording === 'unsupported' ? 'App needs an update' : 'App connected',
    participants: row?.state === 'ready' && evidence ? cleanParticipants(result.participants) : [], record, fallback: tabFallback(result, tab)};
  if (!health) return {...view, tone: 'warning', title: "Can't check this tab",
    description: "The extension didn't answer. Close this and open it again."};
  if (!record) return {...view, title: "This page can't be recorded",
    description: 'Open this on the tab where your call is.'};

  const mine = result.tabId === tab.id;
  const request = mine && result.recordRequest?.action;
  if (request === 'start') return {...view, title: 'Starting the recording…',
    description: 'Waiting for the Zirmeto app to confirm.'};
  if (mine && result.mode === 'tab' && result.recording && result.stopping)
    return {...view, title: 'Stopping the whole-tab recording…', description: ''};
  if (request === 'stop' || (mine && result.recording && result.stopping))
    return {...view, title: 'Saving the recording…', description: 'Waiting for the Zirmeto app to finish.'};

  if (mine && (result.recording || result.starting)) {
    // A whole-tab Stop goes directly to the browser, even without the app.
    if (result.mode === 'tab' && !result.stopping) Object.assign(record, {
      enabled: true, direct: true, tabId: tab.id, hint: connected ? 'Stop here or in Zirmeto.' : '',
      captureId: typeof result.captureId === 'string' ? result.captureId : null});
    if (result.starting) return {...view,
      title: result.stopping ? 'Cancelling browser capture…' : 'Preparing browser capture…',
      description: result.stopping ? 'Waiting for the capture request to finish stopping.' :
        'Zirmeto has requested capture for this tab. Waiting for the browser to finish preparing it.',
      note: 'Audio capture is not yet confirmed'};
    if (result.failedSources?.length) return result.audioBlocked ?
      {...view, tone: 'warning', title: 'Click in the call to allow sound',
        description: "The browser is holding back this call's sound. Click anywhere in the call and Zirmeto tries again."} :
      {...view, tone: 'warning', title: result.tracks > 0 ? 'Browser capture is active' : 'Waiting for browser audio',
        description: 'Some browser audio sources have a problem. Check the meeting in Zirmeto.'};
    if (result.mode === 'tab' && !result.tracks) return {...view, tone: 'rec',
      title: 'Recording, no sound yet', description: 'Waiting for sound from this tab.'};
    if (result.mode === 'tab' && result.tracks > 0) return {...view, tone: 'rec', title: 'Browser capture is active',
      description: 'The extension is capturing audio for this tab. Check Zirmeto for the recording and its saved audio.'};
    if (!result.tracks) return {...view, tone: 'rec', title: 'Recording, no sound yet',
      description: 'Nothing has been heard from this call so far.'};
    return {...view, tone: 'rec', title: 'Recording this call',
      description: connected ? '' : "The Zirmeto app isn't connected to the browser right now."};
  }

  const verdict = callVerdict(result, tab, reloadedTabId, view, row, current, evidence);
  if (!connected) verdict.description = [verdict.description,
    "The app isn't connected, so the browser can't ask it to record."].filter(Boolean).join(' ');
  return verdict;
}

function callVerdict(result, tab, reloadedTabId, view, row, current, evidence) {
  const {record} = view;
  if (reloadedTabId === tab.id && !row) return {...view, title: 'Tab reloaded',
    description: 'Rejoin your call and it shows up here.'};
  const late = row?.state === 'ready' && evidence?.callEvidence.state === 'unknown' &&
    evidence.transport.documentStart === false;
  if (current?.state === 'reloadRequired' || late) {
    if (result.siteAccess === false) return {...view, tone: 'warning', title: 'Allow Zirmeto on this site',
      record: {...record, hint: record.enabled ? '' : 'Allow site access first.'},
      description: 'In the browser\'s settings for this extension, choose "Always allow on this site". Then reload the tab and rejoin.'};
    if (late) return {...view, tone: 'warning', reloadTabId: tab.id, title: 'Reload to detect calls here',
      description: "This tab was open before Zirmeto started, so it can't detect calls here." +
        (record.enabled ? " Reload, or start it yourself." : "")};
    return {...view, tone: 'warning', reloadTabId: tab.id, record: null,
      title: 'Reload this tab to record', description: "Zirmeto can't reach this call yet. Check it is allowed on this site, then reload and rejoin. Reloading drops the call for a moment."};
  }
  if (row?.state === 'unavailable') return {...view, tone: 'warning', record: null,
    title: 'Whole-tab recording only', description: "Zirmeto can't reach the separate voices on this tab."};
  if (current?.state === 'checking') return {...view, title: 'Checking this tab…',
    description: 'Seeing whether Zirmeto can reach this call.'};
  if (evidence?.callEvidence.state === 'active') {
    return {...view, tone: record.enabled ? 'good' : 'warning', title: 'Call found',
      description: row?.state === 'ready' ? '' : "Call audio isn't available yet."};
  }
  if (evidence?.callEvidence.state === 'inactive') return {...view, title: 'No call in progress',
    description: 'Join a call and it shows up here.'};
  if (result.site && !result.builtin && !result.siteEnabled) return {...view, title: 'No call on this tab',
    description: "Zirmeto doesn't look for calls on this site yet. Turn it on if you hold calls here."};
  if (evidence?.callEvidence.state === 'unknown') {
    if (row?.state !== 'ready') return {...view, title: 'Not confirmed as a call',
      description: "Calls where you only listen aren't recorded automatically."};
    if (result.tabEvidence.unverifiedMicSenderObserved === true) return {...view, title: "Your microphone isn't confirmed",
      description: "Zirmeto hears the others and sees sound going out, but can't confirm it's your microphone. Your voice may be missing from the recording."};
    return {...view, title: 'Call found, one side silent',
      description: "Zirmeto hasn't heard both sides yet, so it won't start by itself." +
        (record.enabled ? " Start it here if the microphone is muted on purpose." : "")};
  }
  if (!evidence && row?.state === 'ready') return {...view, tone: record.enabled ? 'good' : 'neutral',
    title: 'Meeting sources detected', description: 'The extension can reach audio sources on this page.'};
  return {...view, title: 'No call on this tab', description: 'Join a call and it shows up here.'};
}
