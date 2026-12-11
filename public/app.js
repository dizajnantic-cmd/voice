'use strict';

const $ = id => document.getElementById(id);
const joinPanel = $('joinPanel');
const voicePanel = $('voicePanel');

let ws = null;
let sessionToken = null;
let myId = null;

// Keep the real microphone input separate from the audio sent through WebRTC.
// The analyser always reads the live microphone; the outgoing stream is gated by VAD.
let micInputStream = null;
let outgoingStream = null;
let audioContext = null;
let analyser = null;
let micSource = null;
let voiceGain = null;
let raf = 0;

let peers = new Map();
let peerData = new Map();
let pendingIce = new Map();

let loggedIn = false;
let currentUsername = '';
let organizationId = 0;
let voiceMode = 'local';
let contacts = [];

let rtcConfig = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
  ]
};

const send = data => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
};

const contactStorageKey = () => `mkrp_voice_contacts_${currentUsername.toLowerCase()}`;
const modeStorageKey = () => `mkrp_voice_mode_${currentUsername.toLowerCase()}`;
const validNick = value => /^[A-Za-z0-9_\[\]()@$.-]{1,24}$/.test(value);

function loadPreferences() {
  try {
    const savedContacts = JSON.parse(localStorage.getItem(contactStorageKey()) || '[]');
    contacts = Array.isArray(savedContacts)
      ? [...new Set(savedContacts.filter(n =>
          typeof n === 'string' &&
          validNick(n) &&
          n.toLowerCase() !== currentUsername.toLowerCase()
        ))].slice(0, 30)
      : [];

    const savedMode = localStorage.getItem(modeStorageKey());
    voiceMode = ['local', 'org', 'hybrid'].includes(savedMode) ? savedMode : 'local';
  } catch {
    contacts = [];
    voiceMode = 'local';
  }

  if (voiceMode === 'org' && organizationId <= 0) voiceMode = 'local';

  document.querySelectorAll('input[name="voiceMode"]').forEach(input => {
    input.checked = input.value === voiceMode;
  });

  renderContacts();
  updateContactTools();

  $('orgMode').disabled = organizationId <= 0;
  $('orgModeHint').textContent = organizationId > 0
    ? `Твоја организација: #${organizationId}`
    : 'Оваа опција е достапна само за членови/лидери на организација.';
}

function savePreferences() {
  try {
    localStorage.setItem(contactStorageKey(), JSON.stringify(contacts));
    localStorage.setItem(modeStorageKey(), voiceMode);
  } catch {
    $('contactMessage').textContent = 'Browser-от не дозволува зачувување на поставките.';
  }
}

function sendMode() {
  send({ type: 'set-mode', mode: voiceMode, contacts });
}

function updateContactTools() {
  $('contactTools').classList.toggle('hidden', voiceMode !== 'hybrid');
}

function renderContacts() {
  const root = $('contacts');
  root.replaceChildren();

  if (!contacts.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Немаш додадено контакти.';
    root.append(p);
    return;
  }

  for (const nick of contacts) {
    const item = document.createElement('div');
    item.className = 'contact';

    const name = document.createElement('b');
    name.textContent = nick;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'ОТСТРАНИ';
    remove.addEventListener('click', () => {
      contacts = contacts.filter(value => value.toLowerCase() !== nick.toLowerCase());
      savePreferences();
      renderContacts();
      sendMode();
    });

    item.append(name, remove);
    root.append(item);
  }
}

function addContact() {
  const input = $('contactNick');
  const nick = input.value.trim();
  $('contactMessage').textContent = '';

  if (!validNick(nick)) {
    $('contactMessage').textContent = 'Внеси валиден Nickname (1–24 знаци).';
    return;
  }
  if (nick.toLowerCase() === currentUsername.toLowerCase()) {
    $('contactMessage').textContent = 'Не можеш да го додадеш сопствениот Nickname.';
    return;
  }
  if (contacts.some(value => value.toLowerCase() === nick.toLowerCase())) {
    $('contactMessage').textContent = 'Овој играч веќе е во листата.';
    return;
  }
  if (contacts.length >= 30) {
    $('contactMessage').textContent = 'Можеш да додадеш најмногу 30 контакти.';
    return;
  }

  contacts.push(nick);
  input.value = '';
  savePreferences();
  renderContacts();
  sendMode();
  $('contactMessage').textContent = 'Контактот е додаден. Ќе се поврзе кога ќе биде online.';
}

async function refreshServerStatus() {
  try {
    const r = await fetch('/api/status', { cache: 'no-store' });
    const s = await r.json();

    $('serverStatus').textContent = s.integrationOnline
      ? `MKRP bridge: ONLINE • ${s.onlinePlayers} поврзани играчи`
      : 'MKRP bridge: WAITING • стартувај го SA-MP GameMode со Voice bridge';

    $('serverStatus').classList.toggle('ok', !!s.integrationOnline);
  } catch {
    $('serverStatus').textContent = 'Node серверот не е достапен.';
  }
}

function renderPlayers() {
  const items = [...peerData.values()];
  $('players').replaceChildren();

  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = voiceMode === 'org'
      ? 'Нема други поврзани членови од твојата организација.'
      : 'Нема поврзани играчи за избраниот радио режим.';
    $('players').append(p);
    return;
  }

  for (const p of items) {
    const div = document.createElement('div');
    div.className = 'player';

    const left = document.createElement('div');
    const name = document.createElement('b');
    name.textContent = p.name;

    const sub = document.createElement('small');
    sub.textContent = `Level ${p.level}`;
    left.append(name, sub);

    const right = document.createElement('span');
    right.className = 'status' + (p.talking ? ' talking' : '');
    right.textContent = p.talking
      ? `ЗБОРУВА • ${p.channel || 'VOICE'}`
      : (p.channel || 'ПОВРЗАН');

    div.append(left, right);
    $('players').append(div);
  }
}

function removePeer(id) {
  const entry = peers.get(id);
  if (!entry) return;

  try {
    entry.pc.ontrack = null;
    entry.pc.onicecandidate = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.close();
  } catch {}

  try {
    entry.audio.pause();
    entry.audio.srcObject = null;
    entry.audio.remove();
  } catch {}

  peers.delete(id);
  pendingIce.delete(id);
  renderPlayers();
}

function makePeer(id) {
  if (peers.has(id)) return peers.get(id);

  const pc = new RTCPeerConnection(rtcConfig);

  if (outgoingStream) {
    outgoingStream.getAudioTracks().forEach(track => {
      pc.addTrack(track, outgoingStream);
    });
  }

  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.setAttribute('playsinline', '');
  audio.muted = peerData.get(id)?.canHear !== true;
  $('audioBin').append(audio);

  const entry = { pc, audio };
  peers.set(id, entry);
  pendingIce.set(id, []);

  pc.ontrack = event => {
    const remoteStream = event.streams && event.streams[0]
      ? event.streams[0]
      : new MediaStream([event.track]);

    audio.srcObject = remoteStream;
    audio.muted = peerData.get(id)?.canHear !== true;

    audio.play().then(() => {
      console.log(`[MKRP Voice] Remote audio playback started for ${id}.`);
    }).catch(error => {
      console.warn('[MKRP Voice] Browser blocked remote audio playback:', error);
      // A user interaction on the page will retry playback.
    });
  };

  pc.onicecandidate = event => {
    if (event.candidate) {
      send({ type: 'ice', to: id, candidate: event.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    console.log(`[MKRP Voice] Peer ${id} connection: ${pc.connectionState}`);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      removePeer(id);
    }
  };

  pc.oniceconnectionstatechange = () => {
    console.log(`[MKRP Voice] Peer ${id} ICE: ${pc.iceConnectionState}`);
  };

  return entry;
}

async function flushPendingIce(id, pc) {
  const queue = pendingIce.get(id) || [];
  pendingIce.set(id, []);

  for (const candidate of queue) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      console.warn('[MKRP Voice] Could not apply queued ICE candidate:', error);
    }
  }
}

async function negotiate(id) {
  const entry = makePeer(id);
  const pc = entry.pc;

  try {
    if (pc.signalingState !== 'stable') return;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'offer', to: id, description: pc.localDescription });
    console.log(`[MKRP Voice] Offer sent to peer ${id}.`);
  } catch (error) {
    console.error('[MKRP Voice] WebRTC offer failed:', error);
  }
}

async function startMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Овој browser не поддржува пристап до микрофон.');
  }

  micInputStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    },
    video: false
  });

  const micTrack = micInputStream.getAudioTracks()[0];
  if (!micTrack) throw new Error('Не е пронајдена активна микрофонска трака.');

  micTrack.enabled = true;
  console.log('[MKRP Voice] Microphone track:', micTrack.label, micTrack.readyState);

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error('Browser-от не поддржува Web Audio API.');

  audioContext = new AudioContextClass();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  micSource = audioContext.createMediaStreamSource(micInputStream);

  analyser = audioContext.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.15;

  voiceGain = audioContext.createGain();
  voiceGain.gain.value = 0;

  const destination = audioContext.createMediaStreamDestination();
  micSource.connect(analyser);
  micSource.connect(voiceGain);
  voiceGain.connect(destination);

  outgoingStream = destination.stream;

  console.log('[MKRP Voice] Microphone input and WebRTC outgoing audio initialized.');

  const samples = new Float32Array(analyser.fftSize);
  let active = false;
  let above = 0;
  let below = 0;
  let smoothedRms = 0;

  // Lower threshold makes normal speaking detectable on common USB microphones.
  const threshold = 0.018;
  const hangoverFrames = 18;

  const loop = () => {
    if (!loggedIn || !analyser || !audioContext) return;

    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }

    analyser.getFloatTimeDomainData(samples);

    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i] * samples[i];
    }

    const rms = Math.sqrt(sum / samples.length);
    smoothedRms = smoothedRms * 0.65 + rms * 0.35;

    const meter = $('meterFill');
    if (meter) {
      meter.style.width = `${Math.min(100, Math.max(0, smoothedRms * 900))}%`;
    }

    if (smoothedRms > threshold) {
      above++;
      below = 0;
    } else {
      below++;
      above = 0;
    }

    if (!active && above >= 3) {
      active = true;
      if (voiceGain) voiceGain.gain.setTargetAtTime(1, audioContext.currentTime, 0.025);
      send({ type: 'talking', value: true });
      console.log('[MKRP Voice] Voice activity detected; audio transmission ON.');
    }

    if (active && below >= hangoverFrames) {
      active = false;
      if (voiceGain) voiceGain.gain.setTargetAtTime(0, audioContext.currentTime, 0.06);
      send({ type: 'talking', value: false });
    }

    const micStatus = $('micStatus');
    const talkBadge = $('talkBadge');

    if (micStatus) micStatus.textContent = active ? 'Говорот е детектиран' : 'Микрофонот чека говор';
    if (talkBadge) {
      talkBadge.textContent = active ? 'ЗБОРУВАШ' : 'ТИШИНА';
      talkBadge.classList.toggle('active', active);
    }

    raf = requestAnimationFrame(loop);
  };

  // The loop starts after login sets loggedIn=true.
  window.__mkrpVoiceStartMeter = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(loop);
  };
}

function handlePeers(list) {
  const next = new Map(list.map(peer => [peer.id, peer]));

  for (const id of [...peers.keys()]) {
    if (!next.has(id)) removePeer(id);
  }

  peerData = next;

  for (const [id, entry] of peers) {
    entry.audio.muted = next.get(id)?.canHear !== true;
    if (!entry.audio.muted && entry.audio.srcObject) {
      entry.audio.play().catch(() => {});
    }
  }

  renderPlayers();

  // Exactly one side initiates each peer connection, avoiding offer glare.
  for (const id of next.keys()) {
    if (!peers.has(id) && myId && myId < id) {
      negotiate(id);
    }
  }
}

async function handleMessage(message) {
  const m = JSON.parse(message.data);

  if (m.type === 'welcome') {
    myId = m.id;
    organizationId = Number(m.organization || 0);
    loadPreferences();

    joinPanel.classList.add('hidden');
    voicePanel.classList.remove('hidden');

    $('connection').textContent = 'ПОВРЗАН';
    $('connection').classList.add('connected');
    $('whoami').textContent = `Најавен како ${currentUsername} • MKRP Voice`;

    sendMode();
  } else if (m.type === 'peers') {
    handlePeers(m.peers || []);
  } else if (m.type === 'mode-saved') {
    $('contactMessage').textContent = 'Радио поставките се активни.';
  } else if (m.type === 'revoke') {
    removePeer(m.id);
  } else if (m.type === 'offer') {
    const entry = makePeer(m.from);
    const pc = entry.pc;

    try {
      await pc.setRemoteDescription(m.description);
      await flushPendingIce(m.from, pc);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      send({ type: 'answer', to: m.from, description: pc.localDescription });
      console.log(`[MKRP Voice] Answer sent to peer ${m.from}.`);
    } catch (error) {
      console.error('[MKRP Voice] Failed to handle WebRTC offer:', error);
    }
  } else if (m.type === 'answer') {
    const entry = peers.get(m.from);
    if (entry) {
      try {
        await entry.pc.setRemoteDescription(m.description);
        await flushPendingIce(m.from, entry.pc);
      } catch (error) {
        console.error('[MKRP Voice] Failed to apply WebRTC answer:', error);
      }
    }
  } else if (m.type === 'ice') {
    const entry = peers.get(m.from);

    if (entry && m.candidate) {
      if (entry.pc.remoteDescription && entry.pc.remoteDescription.type) {
        try {
          await entry.pc.addIceCandidate(m.candidate);
        } catch (error) {
          console.warn('[MKRP Voice] Could not add ICE candidate:', error);
        }
      } else {
        const queue = pendingIce.get(m.from) || [];
        queue.push(m.candidate);
        pendingIce.set(m.from, queue);
      }
    }
  }
}

async function connectSocket() {
  return new Promise((resolve, reject) => {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${location.host}/ws`);

    ws.onopen = () => send({ type: 'auth', token: sessionToken });

    ws.onmessage = async event => {
      try {
        await handleMessage(event);
        if (myId) resolve();
      } catch (error) {
        console.error('[MKRP Voice] WebSocket message handling failed:', error);
      }
    };

    ws.onerror = () => reject(new Error('Не можам да се поврзам со Voice серверот.'));

    ws.onclose = event => {
      if (loggedIn) {
        loggedIn = false;
        stopMedia();

        $('connection').textContent = 'ПРЕКИНАТ';
        $('connection').classList.remove('connected');

        if (event.code === 4003) {
          $('loginError').textContent = 'Voice дозволата е прекината: играчот е offline, mute-нат или повеќе не е најавен.';
        }

        joinPanel.classList.remove('hidden');
        voicePanel.classList.add('hidden');
        sessionToken = null;
      }
    };
  });
}

async function doLogin(event) {
  event.preventDefault();

  $('loginError').textContent = '';
  $('loginButton').disabled = true;

  const username = $('username').value.trim();
  const password = $('password').value;
  currentUsername = username;
  loadPreferences();

  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      cache: 'no-store'
    });

    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Најавата не успеа.');

    sessionToken = result.token;

    if (Array.isArray(result.iceServers) && result.iceServers.length) {
      rtcConfig = { iceServers: result.iceServers };
    }

    $('password').value = '';

    await startMic();
    loggedIn = true;
    if (window.__mkrpVoiceStartMeter) window.__mkrpVoiceStartMeter();

    await connectSocket();

    console.log('[MKRP Voice] Login and microphone initialization successful.');
  } catch (error) {
    console.error('[MKRP Voice] Login/audio initialization failed:', error);

    loggedIn = false;
    sessionToken = null;
    stopMedia();

    $('loginError').textContent = error.message;
    $('loginButton').disabled = false;
  }
}

function stopMedia() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;

  window.__mkrpVoiceStartMeter = null;

  for (const id of [...peers.keys()]) {
    removePeer(id);
  }

  if (micInputStream) {
    micInputStream.getTracks().forEach(track => track.stop());
  }
  if (outgoingStream) {
    outgoingStream.getTracks().forEach(track => track.stop());
  }

  micInputStream = null;
  outgoingStream = null;
  analyser = null;
  micSource = null;
  voiceGain = null;

  if (audioContext) {
    audioContext.close().catch(() => {});
  }
  audioContext = null;
  pendingIce.clear();
}

async function leave() {
  const token = sessionToken;
  loggedIn = false;

  if (ws) {
    ws.onclose = null;
    ws.close(1000, 'Logout');
    ws = null;
  }

  stopMedia();

  if (token) {
    fetch('/api/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    }).catch(() => {});
  }

  sessionToken = null;
  myId = null;
  peerData.clear();

  $('password').value = '';
  $('loginButton').disabled = false;
  $('connection').textContent = 'НЕПОВРЗАН';
  $('connection').classList.remove('connected');

  joinPanel.classList.remove('hidden');
  voicePanel.classList.add('hidden');
}

document.querySelectorAll('input[name="voiceMode"]').forEach(input => {
  input.addEventListener('change', () => {
    if (!input.checked) return;

    if (input.value === 'org' && organizationId <= 0) {
      input.checked = false;
      return;
    }

    voiceMode = input.value;
    savePreferences();
    updateContactTools();
    renderPlayers();
    sendMode();
  });
});

$('addContact').addEventListener('click', addContact);
$('contactNick').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addContact();
  }
});

$('loginForm').addEventListener('submit', doLogin);
$('leave').addEventListener('click', leave);

window.addEventListener('beforeunload', () => {
  if (ws) ws.close();
});

// A click anywhere on the page retries playback if the browser initially blocks it.
document.addEventListener('click', () => {
  for (const entry of peers.values()) {
    if (entry.audio.srcObject && entry.audio.muted === false) {
      entry.audio.play().catch(() => {});
    }
  }
});

refreshServerStatus();
setInterval(refreshServerStatus, 3000);

console.log('[MKRP Voice] app.js loaded successfully.');
