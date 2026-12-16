import { post } from '../api/client.js';

const MESSAGES = {
  spectate_unavailable: 'This PC is not set up for watching yet. The owner needs to run "nexus-host-agent spectate setup" on it once.',
  watching_off: 'The player turned watching off for this session.',
  session_not_ready: 'The player is not streaming right now. Try again in a moment.',
  nobody_playing: 'Nobody is playing on this PC right now.',
};

/** Opens someone else's stream in a new tab, view only. */
export async function watchStream(hostId, toast) {
  // Open the tab synchronously (popup blockers), then point it at the PC once the ticket arrives.
  const win = window.open('about:blank', `nexus-watch-${hostId}`);
  try {
    const t = await post(`/api/hosts/${hostId}/watch/ticket`, {});
    if (win) { win.opener = null; win.location.replace(t.connectUrl); } else location.assign(t.connectUrl);
    return true;
  } catch (e) {
    win?.close();
    toast(MESSAGES[e.code] ?? e.message, 'error');
    return false;
  }
}
