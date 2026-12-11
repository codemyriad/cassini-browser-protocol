export function siteKey(value) {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password)
      return url.protocol + '//' + url.hostname;
  } catch {}
  return null;
}

export function meetingSite(value, builtins, enabled) {
  const key = siteKey(value);
  if (!key) return null;
  const {protocol, hostname, pathname} = new URL(value);
  if (protocol === 'https:') for (const site of builtins) {
    for (const pattern of site.matches) {
      const [, host, path] = /^https:\/\/([^/]+)(.*)$/.exec(pattern);
      if (host !== '*' && host !== hostname &&
          !(host.startsWith('*.') && (hostname === host.slice(2) || hostname.endsWith(host.slice(1))))) continue;
      if (new RegExp('^' + path.split('*').map(piece => piece.replaceAll('.', '\\.')).join('.*') + '$').test(pathname))
        return site;
    }
  }
  return enabled.slice(0, 100).some(item => siteKey(item) === key) ? {site:key} : null;
}

export async function registerSites(scripting, builtins, enabled) {
  const patterns = [...new Set([...builtins.flatMap(site => site.matches), ...enabled.map(site => site + '/*')])];
  const registered = await scripting.getRegisteredContentScripts();
  for (const [world, file] of [['MAIN', 'page-hook.js'], ['ISOLATED', 'relay.js']]) {
    const id = 'cassini-' + world.toLowerCase();
    const script = {id, world, js:[file], matches:patterns, allFrames:true, runAt:'document_start'};
    if (registered.some(entry => entry.id === id)) await scripting.updateContentScripts([script]);
    else await scripting.registerContentScripts([script]);
  }
}
