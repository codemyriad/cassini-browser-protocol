import { popupState } from './popup-state.mjs';
import { copyDiagnostics } from './tab-evidence.mjs';

const element = id => document.getElementById(id);
// The dot uses the dark warning token in both schemes. Read the generated
// sheet once so the light warning text can still use its own role.
const tokens = document.querySelector('link[rel=stylesheet]').sheet;
const dark = [...(tokens?.cssRules || [])].find(rule => rule.conditionText === '(prefers-color-scheme: dark)');
const warning = dark?.cssRules[0].style.getPropertyValue('--cx-warn-ink');
if (warning) document.documentElement.style.setProperty('--warning-dot', warning);

const favicon = element('favicon');
function showIcon(loaded) {
  favicon.hidden = !loaded;
  element('globe').toggleAttribute('hidden', loaded);
}
favicon.addEventListener('load', () => showIcon(true));
favicon.addEventListener('error', () => showIcon(false));
const list = new Intl.ListFormat('en-GB');
function renderNames(names) {
  const sentence = element('participants');
  sentence.hidden = !names.length;
  sentence.replaceChildren();
  if (!names.length) return;
  for (const {type, value} of list.formatToParts(names)) {
    sentence.append(type === 'element' ? Object.assign(document.createElement('bdi'), {textContent: value}) : value);
  }
  sentence.append(names.length === 1 ? ' is in this call.' : ' are in this call.');
}

let pending = false, actionPending = false, reloadTabId = null, reloadedTabId = null, diagnosticText = '';
let requestGeneration = 0;
// The meeting page is inspected once, when the popup opens; later refreshes reuse that roster.
let openCheckDone = false, roster = {tabId: null, names: []};
// A refresh asked for while a poll or action is outstanding runs once it ends.
let refreshQueued = false, lastResult = null, lastTab = null;
// The button's target is the tab and action displayed when it was rendered.
let recordTarget = null, recordError = null, tabTarget = null, directStop = null;
function boundedReply(promise, ms = 4000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The extension did not answer in time. Recording status is unverified; check Zirmeto.')), ms);
  })]).finally(() => clearTimeout(timer));
}
function showRecordError(message) {
  element('record-error').textContent = message;
  element('record-error').hidden = !message;
}
function renderRecord(record, tab) {
  // A refusal stays visible until this tab's offered action changes.
  if (recordError && (recordError.tabId !== tab?.id || recordError.action !== record?.action || !record?.enabled)) {
    recordError = null; showRecordError('');
  }
  recordTarget = record?.enabled ? {tabId: tab.id, action: record.action} : null;
  element('record').hidden = !record;
  element('record').disabled = !record?.enabled;
  element('record').textContent = record?.label || 'Start recording';
  element('record').dataset.action = record?.action || 'start';
  element('record-hint').textContent = record?.hint || '';
  element('record-hint').hidden = !record?.hint;
}
function showActionError(message) {
  element('action-error').textContent = message;
  element('action-error').hidden = !message;
}
function render(result, tab) {
  if (lastTab?.id !== tab?.id || !result.browserHealth) {
    element('site-error').hidden = element('tab-error').hidden = true;
  }
  lastResult = result; lastTab = tab;
  element("detect-site-label").hidden = !result.site || result.builtin;
  element("detect-site").checked = result.siteEnabled === true;
  const current = result.browserHealth?.tabs?.find(item => item.tabId === tab?.id);
  const capture = result.tabId === tab?.id && (result.recording === true || result.starting === true);
  if (tab?.id !== reloadedTabId || current || capture) reloadedTabId = null;
  const view = popupState(result, tab, reloadedTabId);
  reloadTabId = view.reloadTabId;
  if (reloadTabId === null) showActionError('');
  element('connection').textContent = view.connection;
  element('connection').dataset.connected = String(view.connected);
  element('tab-title').textContent = tab?.title || 'No meeting tab selected';
  const icon = /^(https?:|data:image\/)/i.test(tab?.favIconUrl) ? tab.favIconUrl : '';
  if (icon !== (favicon.getAttribute('src') || '')) {
    showIcon(false);
    if (icon) favicon.src = icon;
    else favicon.removeAttribute('src');
  }
  try { element('site').textContent = /^https?:/.test(tab.url) ? new URL(tab.url).hostname : 'Browser page'; }
  catch { element('site').textContent = ''; }
  element('card').dataset.tone = view.tone;
  element('status').textContent = view.title;
  element('explanation').textContent = view.description;
  element('explanation').hidden = !view.description;
  renderNames(view.participants);
  element('installation-warning').hidden = !view.fileIssue;
  element('reload').hidden = reloadTabId === null;
  element('divider').hidden = !view.fallback || (!view.record && reloadTabId === null);
  if (!view.fallback?.enabled) element('tab-error').hidden = true;
  renderRecord(view.record, tab);
  if (view.note) {
    element('record-hint').textContent = view.note;
    element('record-hint').hidden = false;
  }
  tabTarget = view.fallback?.enabled ? {tabId: tab.id} : null;
  element('record-tab').hidden = !view.fallback;
  element('record-tab').disabled = !view.fallback?.enabled;
  element('record-tab-hint').textContent = view.fallback?.hint || '';
  element('record-tab-hint').hidden = !view.fallback?.hint;
  directStop = view.record?.direct === true ? {tabId: view.record.tabId, captureId: view.record.captureId} : null;
  // Do not copy meeting URLs/titles or filesystem paths into the report.
  diagnosticText = JSON.stringify(copyDiagnostics(result, tab?.id), null, 2);
  element('diagnostics').textContent = diagnosticText;
  element('copy').disabled = false;
}
async function refresh() {
  if (pending || actionPending) { refreshQueued = true; return; }
  refreshQueued = false;
  pending = true;
  const generation = ++requestGeneration;
  let checkedTab;
  try {
    const {result, tab} = await boundedReply((async () => {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      checkedTab = tab;
      const fresh = !openCheckDone && Number.isSafeInteger(tab?.id) && tab.id >= 0;
      if (fresh) openCheckDone = true;
      const result = await chrome.runtime.sendMessage({target: 'background', type: 'status',
        ...(Number.isSafeInteger(tab?.id) && tab.id >= 0 ? {tabId: tab.id} : {}), ...(fresh ? {fresh: true} : {})});
      if (result && chrome.permissions?.contains && /^https?:/.test(tab?.url || '')) {
        const url = new URL(tab.url);
        result.siteAccess = await chrome.permissions.contains({origins:[url.protocol + '//' + url.hostname + '/*']}).catch(() => undefined);
      }
      if (fresh && result && !result.error) roster = {tabId: tab.id, names: result.participants || []};
      if (result && !result.error) result.participants = roster.tabId === tab?.id ? roster.names : [];
      return {result, tab};
    })());
    if (generation !== requestGeneration) return;
    if (!result || result.error) throw new Error(result?.error || 'No reply from the extension');
    render(result, tab);
  } catch (error) {
    if (generation !== requestGeneration) return;
    roster = {tabId: null, names: []};
    render({}, checkedTab);
    diagnosticText = JSON.stringify({schemaVersion:1,error:'statusUnavailable'});
    element('diagnostics').textContent = diagnosticText;
    element('copy').disabled = false;
  } finally {
    pending = false;
    if (refreshQueued && !actionPending) void refresh();
    else element('tab-status').setAttribute('aria-busy', 'false');
  }
}
function drainRefresh() {
  if (refreshQueued && !pending && !actionPending) void refresh();
}
element('reload').addEventListener('click', async () => {
  if (actionPending || reloadTabId === null) return;
  // Keep the action bound to the displayed tab even if an in-flight poll finishes.
  const tabId = reloadTabId;
  actionPending = true;
  ++requestGeneration;
  element('reload').disabled = true;
  showActionError('');
  try {
    const result = await chrome.runtime.sendMessage({target: 'background', type: 'reloadMeetingTab', tabId});
    if (!result || result.error) throw new Error(result?.error || 'The tab could not be reloaded');
    reloadedTabId = tabId; roster = {tabId: null, names: []};
    render({...lastResult, browserHealth: {...lastResult.browserHealth, tabs: []}, tabEvidence: null}, lastTab);
  } catch (error) { showActionError(error.message); }
  finally { actionPending = false; element('reload').disabled = false; drainRefresh(); }
});
// Whole-tab fallback: the person's own click, handled entirely in this browser.
element('record-tab').addEventListener('click', async () => {
  if (actionPending || tabTarget === null) return;
  const target = tabTarget;
  actionPending = true; ++requestGeneration; tabTarget = null; showRecordError('');
  element('tab-error').hidden = true;
  element('record-tab').disabled = true;
  try {
    const result = await boundedReply(chrome.runtime.sendMessage({target: 'background', type: 'start', mode: 'tab', tabId: target.tabId}), 15000);
    if (!result || result.error) throw new Error(result?.error || 'The tab could not be recorded.');
  } catch (error) {
    element('tab-error').textContent = error.message;
    element('tab-error').hidden = false;
  }
  finally { actionPending = false; refreshQueued = true; drainRefresh(); }
});
element('record').addEventListener('click', async () => {
  if (actionPending || recordTarget === null) return;
  if (directStop) {
    const target = directStop;
    actionPending = true; ++requestGeneration; recordError = null; showRecordError('');
    const confirmed = lastResult;
    render({...confirmed, stopping: true}, lastTab);
    lastResult = confirmed;
    try {
      const result = await boundedReply(chrome.runtime.sendMessage({target: 'background', type: 'stop', tabId: target.tabId, ...(target.captureId ? {captureId: target.captureId} : {})}), 45000);
      if (!result || result.error) throw new Error(result?.error || 'The recording could not be stopped.');
    } catch (error) {
      recordError = {tabId: target.tabId, action: 'stop'};
      render(confirmed, lastTab);
      showRecordError(error.message);
    }
    finally { actionPending = false; refreshQueued = true; drainRefresh(); }
    return;
  }
  // Never re-read the active tab here: the ask targets the tab the user saw.
  const {tabId, action} = recordTarget;
  actionPending = true;
  ++requestGeneration;
  recordTarget = null;
  recordError = null; showRecordError('');
  // Render the whole pending card (tone, text, note, button) through popupState.
  // recordTarget only exists after a render of this tab, so lastResult is its view.
  const confirmed = lastResult;
  render({...confirmed, tabId, recordRequest: {action, state: 'pending'}}, lastTab);
  lastResult = confirmed;
  try {
    const result = await boundedReply(chrome.runtime.sendMessage({target: 'background', type: 'recordRequest', action, tabId}), 15000);
    if (result?.code === 'timeout' && result.error) throw new Error("Zirmeto didn't answer in time. Check the app.");
    if (!result || result.error) throw new Error(result?.error || 'Zirmeto could not do that. Check the Zirmeto app.');
  } catch (error) {
    recordError = {tabId, action};
    // Nothing changed: restore the last confirmed card at once rather than
    // leaving Starting…/Saving… beside the refusal until the next poll.
    if (lastTab?.id === tabId) render(lastResult, lastTab);
    showRecordError(error.message);
  } finally {
    actionPending = false;
    // A poll invalidated by the click may still be outstanding; queue behind it.
    refreshQueued = true;
    drainRefresh();
  }
});
element('detect-site').addEventListener('change', async event => {
  const checkbox = event.currentTarget;
  checkbox.disabled = true;
  element('site-error').hidden = true;
  try {
    const result = await boundedReply(chrome.runtime.sendMessage({target:'background',type:'detectSite',
      tabId:lastTab.id,site:lastResult.site,enabled:checkbox.checked}));
    if (result?.error) throw new Error(result.error);
    openCheckDone = false;
  } catch (error) {
    checkbox.checked = !checkbox.checked;
    element('site-error').textContent = error.message;
    element('site-error').hidden = false;
  }
  finally { checkbox.disabled = false; void refresh(); }
});
element('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(diagnosticText);
    element('copy-result').textContent = 'Diagnostics copied.';
  } catch { element('copy-result').textContent = 'Could not copy. Select the connection details below to copy them manually.'; }
  element('copy-result').hidden = false;
});
// No timer: the worker pushes a change notice, and the person can ask for a fresh check.
// The meeting page itself is inspected only by the open check and by "Check again".
let notices = null, reconnects = 0;
function listen() {
  try {
    notices = chrome.runtime.connect({name: 'zirmeto-popup'});
    notices.onMessage.addListener(message => { if (message?.type === 'changed') void refresh(); });
    notices.onDisconnect.addListener(() => { notices = null; if (reconnects++ < 3) { listen(); void refresh(); } });
  } catch { notices = null; }
}
element('recheck').addEventListener('click', () => { openCheckDone = false; element('tab-status').setAttribute('aria-busy', 'true'); void refresh(); });
listen();
void refresh();
