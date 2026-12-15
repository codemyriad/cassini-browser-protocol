// Exercise site opt-in through the shipped extension with two local tabs.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {generateKeyPairSync} from 'node:crypto';
import {cp, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {connectReceiveSlots} from '../scenarios/product-topologies.mjs';
import {openPopupForTab} from './support/popup-check.mjs';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'cassini-site-scope-'));
const extension = path.join(temporary, 'extension');
const profile = path.join(temporary, 'profile');
await cp(fileURLToPath(new URL('../extension/', import.meta.url)), extension, {recursive:true});
const manifestFile = path.join(extension, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
manifest.key = generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'}).toString('base64');
await writeFile(manifestFile, JSON.stringify(manifest));
const server = createServer((_request, response) => response.end('<!doctype html><title>Call fixture</title>'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let context;
try {
  context = await chromium.launchPersistentContext(profile, {channel:'chromium', headless:true, args:[
    '--disable-audio-output', '--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection',
    '--disable-features=WebRtcHideLocalIpsWithMdns', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
  ]});
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const meeting = await context.newPage(), peer = await context.newPage();
  const address = `http://127.0.0.1:${server.address().port}`;
  await meeting.goto(address + '/meeting');
  await peer.goto(address + '/peer');
  const popup = await openPopupForTab(context, id, meeting.url());
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, meeting.url());
  const state = () => popup.evaluate(tabId => chrome.runtime.sendMessage({target:'background',type:'status',tabId}), tabId);
  const hooked = () => meeting.evaluate(() => Object.hasOwn(window, '__cassiniPageHook'));
  const enable = enabled => popup.evaluate(({enabled,tabId}) => chrome.runtime.sendMessage({
    target:'background', type:'detectSite', site:'http://127.0.0.1', tabId, enabled,
  }), {enabled,tabId});
  assert.equal((await state()).siteEnabled,false);
  assert.equal(await hooked(),false);
  assert.equal((await state()).browserHealth.tabs.some(tab => tab.tabId === tabId),false);

  await connectReceiveSlots(meeting,peer,[[440]]);
  assert.equal(await hooked(),false);
  assert.equal((await enable(true))?.error,undefined);
  await meeting.waitForFunction(() => Object.hasOwn(window, '__cassiniPageHook'));
  // An ordinary meeting stats read touches the existing peer after installation.
  await meeting.evaluate(async () => { await topologyPeer.getStats(); });
  await popup.waitForFunction(async tabId => {
    const status = await chrome.runtime.sendMessage({target:'background',type:'status',tabId});
    return status.siteEnabled && status.tabEvidence?.callEvidence.state === 'active';
  }, tabId);
  await meeting.evaluate(() => topologyPeer.close());
  await popup.waitForFunction(async tabId => {
    const status = await chrome.runtime.sendMessage({target:'background',type:'status',tabId});
    return status.tabEvidence?.callEvidence.state === 'inactive';
  }, tabId);

  assert.equal((await enable(false))?.error,undefined);
  await meeting.waitForFunction(() => !Object.hasOwn(window, '__cassiniPageHook'));
  await meeting.reload();
  assert.equal((await state()).siteEnabled,false);
  assert.equal(await hooked(),false);
  // A site may lock its WebRTC constructor before the user opts in. Late
  // installation must leave it alone. The next document gets the hook first.
  await meeting.evaluate(()=>Object.defineProperty(window,'RTCPeerConnection',{writable:false}));
  assert.equal((await enable(true))?.error,undefined);
  await popup.getByRole('heading',{name:'Separate tracks are unavailable on this tab'}).waitFor();
  assert.equal(await hooked(),false);
  const detail = async () => JSON.parse(await popup.locator('#diagnostics').textContent()).transport.detail;
  assert.equal((await detail()).relayAlive,true);
  assert.equal((await detail()).hookReady,false);
  assert.match(await popup.locator('#explanation').textContent(),/reload this tab after the call/);
  assert.equal(await popup.locator('#reload').isVisible(),false);
  await meeting.route(meeting.url(), route => route.fulfill({contentType:'text/html',
    body:'<script>Object.defineProperty(window,"RTCPeerConnection",{writable:false})</script>'}));
  await meeting.reload();
  await meeting.waitForFunction(()=>Object.hasOwn(window,'__cassiniPageHook'));
  await popup.getByRole('heading',{name:'No call detected',exact:true}).waitFor();
  await meeting.evaluate(()=>{window.dataPeer=new RTCPeerConnection();dataPeer.createDataChannel('test')});
  await popup.waitForFunction(()=>JSON.parse(document.querySelector('#diagnostics').textContent).transport.detail?.peers===1);
  assert.equal((await detail()).connectedPeers,0);
  assert.equal((await detail()).audioReceivers,0);
  assert.equal((await state()).tabEvidence.callEvidence.state,'inactive');
  await meeting.evaluate(()=>dataPeer.close());
  await connectReceiveSlots(meeting,peer,[[440]]);
  await popup.waitForFunction(async tabId=>{
    const s=await chrome.runtime.sendMessage({target:'background',type:'status',tabId});
    return s.tabEvidence?.transport.page==='ready' && s.tabEvidence.callEvidence.state==='active';
  },tabId);
  await popup.getByRole('heading',{name:'Interactive media session detected'}).waitFor();
  assert.equal((await detail()).hookReady,true);
  assert.equal((await detail()).connectedPeers,1);
  assert.equal((await detail()).audioReceivers,1);
  await meeting.evaluate(()=>topologyPeer.close());
  assert.equal((await enable(false))?.error,undefined);
  console.log('PASS late opt-in guidance and detection on the next document');
  // A local response on an HTTPS fixture origin exercises the actual built-in
  // Talk path matcher without opt-in, an audible update, or a fresh popup check.
  const talk = await context.newPage();
  await talk.route('https://talk.example.test/**', route => route.fulfill({
    contentType:'text/html', body:'<!doctype html><title>Talk</title>',
  }));
  await talk.goto('https://talk.example.test/apps/spreed/');
  assert.equal(await talk.evaluate(() => Object.hasOwn(window, '__cassiniPageHook')), false);
  const talkId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, talk.url());
  await talk.evaluate(() => history.pushState({}, '', '/call/x'));
  await talk.waitForFunction(() => Object.hasOwn(window, '__cassiniPageHook'));
  const startsBeforeJoin = (await state()).transitions.filter(event => event.event === 'callStarted').length;
  await connectReceiveSlots(talk,peer,[[660]]);
  await popup.waitForFunction(async ({tabId, startsBeforeJoin}) => {
    const status = await chrome.runtime.sendMessage({target:'background',type:'status',tabId});
    return status.builtin && status.tabEvidence?.callEvidence.state === 'active' &&
      status.transitions.filter(event => event.event === 'callStarted').length === startsBeforeJoin + 1;
  }, {tabId:talkId, startsBeforeJoin});
  console.log('PASS Talk history navigation installs the hook before joining a call');
  console.log('PASS site opt-in hooks an open tab, detects remote audio, and stops installing on new documents after opt-out');
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary,{recursive:true,force:true});
}
