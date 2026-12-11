
'use strict';

const $ = id => document.getElementById(id);

const joinPanel = $('joinPanel');
const voicePanel = $('voicePanel');

let ws = null;
let sessionToken = null;
let myId = null;

let localStream = null;
let audioContext = null;
let analyser = null;
let source = null;
let raf = 0;

let peers = new Map();
let peerData = new Map();

let loggedIn = false;
let currentUsername = '';
let organizationId = 0;
let voiceMode = 'local';
let contacts = [];

let rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' }
  ]
};

const send = data => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
};

const contactStorageKey = () =>
  `mkrp_voice_contacts_${currentUsername.toLowerCase()}`;

const modeStorageKey = () =>
  `mkrp_voice_mode_${currentUsername.toLowerCase()}`;

const validNick = value =>
  /^[A-Za-z0-9_\[\]()@$.-]{1,24}$/.test(value);


/* =========================================================
   PREFERENCES
========================================================= */

function loadPreferences() {
  try {
    const savedContacts = JSON.parse(
      localStorage.getItem(contactStorageKey()) || '[]'
    );

    contacts = Array.isArray(savedContacts)
      ? [...new Set(
          savedContacts.filter(n =>
            typeof n === 'string' &&
            validNick(n) &&
            n.toLowerCase() !== currentUsername.toLowerCase()
          )
        )].slice(0, 30)
      : [];

    const savedMode = localStorage.getItem(modeStorageKey());

    voiceMode = ['local', 'org', 'hybrid'].includes(savedMode)
      ? savedMode
      : 'local';

  } catch {
    contacts = [];
    voiceMode = 'local';
  }

  if (voiceMode === 'org' && organizationId <= 0) {
    voiceMode = 'local';
  }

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
    localStorage.setItem(
      contactStorageKey(),
      JSON.stringify(contacts)
    );

    localStorage.setItem(modeStorageKey(), voiceMode);

  } catch {
    $('contactMessage').textContent =
      'Browser-от не дозволува зачувување на поставките.';
  }
}


function sendMode() {
  send({
    type: 'set-mode',
    mode: voiceMode,
    contacts
  });
}


function updateContactTools() {
  $('contactTools').classList.toggle(
    'hidden',
    voiceMode !== 'hybrid'
  );
}


/* =========================================================
   CONTACTS
========================================================= */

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
      contacts = contacts.filter(
        value => value.toLowerCase() !== nick.toLowerCase()
      );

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
    $('contactMessage').textContent =
      'Внеси валиден Nickname (1–24 знаци).';
    return;
  }

  if (nick.toLowerCase() === currentUsername.toLowerCase()) {
    $('contactMessage').textContent =
      'Не можеш да го додадеш сопствениот Nickname.';
    return;
  }

  if (contacts.some(
    value => value.toLowerCase() === nick.toLowerCase()
  )) {
    $('contactMessage').textContent =
      'Овој играч веќе е во листата.';
    return;
  }

  if (contacts.length >= 30) {
    $('contactMessage').textContent =
      'Можеш да додадеш најмногу 30 контакти.';
    return;
  }

  contacts.push(nick);

  input.value = '';

  savePreferences();
  renderContacts();
  sendMode();

  $('contactMessage').textContent =
    'Контактот е додаден. Ќе се поврзе кога ќе биде online.';
}


/* =========================================================
   SERVER STATUS
========================================================= */

async function refreshServerStatus() {
  try {
    const response = await fetch('/api/status', {
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error('Status request failed');
    }

    const status = await response.json();

    $('serverStatus').textContent = status.integrationOnline
      ? `MKRP bridge: ONLINE • ${status.onlinePlayers} поврзани играчи`
      : 'MKRP bridge: WAITING • стартувај го SA-MP GameMode со Voice bridge';

    $('serverStatus').classList.toggle(
      'ok',
      !!status.integrationOnline
    );

  } catch {
    $('serverStatus').textContent =
      'Node серверот не е достапен.';
  }
}


/* =========================================================
   PLAYER LIST
========================================================= */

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

  for (const player of items) {
    const div = document.createElement('div');
    div.className = 'player';

    const left = document.createElement('div');

    const name = document.createElement('b');
    name.textContent = player.name;

    const sub = document.createElement('small');
    sub.textContent = `Level ${player.level}`;

    left.append(name, sub);

    const right = document.createElement('span');

    right.className =
      'status' + (player.talking ? ' talking' : '');

    right.textContent = player.talking
      ? `ЗБОРУВА • ${player.channel || 'VOICE'}`
      : (player.channel || 'ПОВРЗАН');

    div.append(left, right);

    $('players').append(div);
  }
}


/* =========================================================
   WEBRTC PEERS
========================================================= */

function removePeer(id) {
  const entry = peers.get(id);

  if (!entry) return;

  try {
    entry.pc.ontrack = null;
    entry.pc.onicecandidate = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.close();
  } catch (error) {
    console.warn('Peer close error:', error);
  }

  try {
    entry.audio.pause();
    entry.audio.srcObject = null;
    entry.audio.remove();
  } catch (error) {
    console.warn('Audio cleanup error:', error);
  }

  peers.delete(id);
  peerData.delete(id);

  renderPlayers();
}


function makePeer(id) {
  if (peers.has(id)) {
    return peers.get(id);
  }

  const pc = new RTCPeerConnection(rtcConfig);

  if (localStream) {
    localStream.getAudioTracks().forEach(track => {
      pc.addTrack(track, localStream);
    });
  }

  const audio = document.createElement('audio');

  audio.autoplay = true;
  audio.playsInline = true;
  audio.controls = false;

  audio.muted = peerData.get(id)?.canHear !== true;

  $('audioBin').append(audio);

  const entry = {
    pc,
    audio,
    pendingCandidates: [],
    remoteDescriptionSet: false
  };

  peers.set(id, entry);

  pc.ontrack = event => {
    if (event.streams && event.streams[0]) {
      audio.srcObject = event.streams[0];

      audio.play().catch(error => {
        console.warn('Audio playback blocked:', error);
      });
    }
  };

  pc.onicecandidate = event => {
    if (event.candidate) {
      send({
        type: 'ice',
        to: id,
        candidate: event.candidate
      });
    }
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;

    console.log(
      `[MKRP Voice] Peer ${id} connection: ${state}`
    );

    if (state === 'failed' || state === 'closed') {
      removePeer(id);
    }
  };

  pc.oniceconnectionstatechange = () => {
    console.log(
      `[MKRP Voice] Peer ${id} ICE: ${pc.iceConnectionState}`
    );
  };

  return entry;
}


/* =========================================================
   ICE CANDIDATE QUEUE
========================================================= */

async function addRemoteCandidate(entry, candidate) {
  if (!candidate) return;

  if (!entry.remoteDescriptionSet) {
    entry.pendingCandidates.push(candidate);
    return;
  }

  try {
    await entry.pc.addIceCandidate(candidate);
  } catch (error) {
    console.warn('ICE candidate error:', error);
  }
}


async function flushRemoteCandidates(entry) {
  if (!entry.remoteDescriptionSet) return;

  const candidates = entry.pendingCandidates.splice(0);

  for (const candidate of candidates) {
    try {
      await entry.pc.addIceCandidate(candidate);
    } catch (error) {
      console.warn('Queued ICE candidate error:', error);
    }
  }
}


/* =========================================================
   WEBRTC NEGOTIATION
========================================================= */

async function negotiate(id) {
  const entry = makePeer(id);

  try {
    if (entry.pc.signalingState !== 'stable') {
      return;
    }

    const offer = await entry.pc.createOffer();

    await entry.pc.setLocalDescription(offer);

    send({
      type: 'offer',
      to: id,
      description: entry.pc.localDescription
    });

    console.log(
      `[MKRP Voice] Offer sent to ${id}`
    );

  } catch (error) {
    console.error(
      '[MKRP Voice] WebRTC offer failed:',
      error
    );
  }
}


/* =========================================================
   MICROPHONE AND VOICE DETECTION
========================================================= */

async function startMic() {
  if (!navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia) {
    throw new Error(
      'Овој browser не поддржува пристап до микрофон. Користи HTTPS и понов browser.'
    );
  }

  localStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  });

  const tracks = localStream.getAudioTracks();

  if (!tracks.length) {
    throw new Error('Не е пронајден аудио-микрофон.');
  }

  tracks.forEach(track => {
    track.enabled = false;

    console.log(
      '[MKRP Voice] Microphone track:',
      track.label,
      track.readyState
    );
  });

  const AudioContextClass =
    window.AudioContext || window.webkitAudioContext;

  if (!AudioContextClass) {
    throw new Error(
      'Browser-от не поддржува AudioContext.'
    );
  }

  audioContext = new AudioContextClass();

  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  source = audioContext.createMediaStreamSource(localStream);

  analyser = audioContext.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.15;

  source.connect(analyser);

  const samples = new Uint8Array(analyser.fftSize);

  let active = false;
  let above = 0;
  let below = 0;

  const threshold = 0.035;
  const hangover = 12;

  console.log('[MKRP Voice] Microphone and VAD initialized.');

  const loop = () => {
    if (!loggedIn || !analyser || !localStream) {
      raf = 0;
      return;
    }

    analyser.getByteTimeDomainData(samples);

    let sum = 0;

    for (const value of samples) {
      const n = (value - 128) / 128;
      sum += n * n;
    }

    const rms = Math.sqrt(sum / samples.length);

    $('meterFill').style.width =
      `${Math.min(100, rms * 260)}%`;

    if (rms > threshold) {
      above++;
      below = 0;
    } else {
      below++;
      above = 0;
    }

    if (!active && above >= 3) {
      active = true;

      localStream.getAudioTracks().forEach(track => {
        track.enabled = true;
      });

      send({
        type: 'talking',
        value: true
      });

      console.log('[MKRP Voice] Voice detected.');
    }

    if (active && below >= hangover) {
      active = false;

      localStream.getAudioTracks().forEach(track => {
        track.enabled = false;
      });

      send({
        type: 'talking',
        value: false
      });

      console.log('[MKRP Voice] Voice stopped.');
    }

    $('micStatus').textContent = active
      ? 'Говорот е детектиран'
      : 'Микрофонот чека говор';

    $('talkBadge').textContent = active
      ? 'ЗБОРУВАШ'
      : 'ТИШИНА';

    $('talkBadge').classList.toggle(
      'active',
      active
    );

    raf = requestAnimationFrame(loop);
  };

  // VAD започнува откако loggedIn е true.
  loop();
}


/* =========================================================
   PEER SYNCHRONIZATION
========================================================= */

function handlePeers(list) {
  const next = new Map(
    list.map(peer => [peer.id, peer])
  );

  for (const id of [...peers.keys()]) {
    if (!next.has(id)) {
      removePeer(id);
    }
  }

  peerData = next;

  for (const [id, entry] of peers) {
    entry.audio.muted =
      next.get(id)?.canHear !== true;
  }

  renderPlayers();

  for (const id of next.keys()) {
    if (!peers.has(id) && myId && myId < id) {
      negotiate(id);
    }
  }
}


/* =========================================================
   WEBSOCKET MESSAGE HANDLER
========================================================= */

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

    $('whoami').textContent =
      `Најавен како ${currentUsername} • MKRP Voice`;

    sendMode();

    console.log(
      '[MKRP Voice] Authenticated. Player ID:',
      myId
    );

    return;
  }


  if (m.type === 'peers') {
    handlePeers(m.peers || []);
    return;
  }


  if (m.type === 'mode-saved') {
    $('contactMessage').textContent =
      'Радио поставките се активни.';
    return;
  }


  if (m.type === 'revoke') {
    removePeer(m.id);
    return;
  }


  if (m.type === 'offer') {
    const entry = makePeer(m.from);

    try {
      await entry.pc.setRemoteDescription(
        m.description
      );

      entry.remoteDescriptionSet = true;

      await flushRemoteCandidates(entry);

      const answer = await entry.pc.createAnswer();

      await entry.pc.setLocalDescription(answer);

      send({
        type: 'answer',
        to: m.from,
        description: entry.pc.localDescription
      });

      console.log(
        `[MKRP Voice] Answer sent to ${m.from}`
      );

    } catch (error) {
      console.error(
        '[MKRP Voice] Offer handling failed:',
        error
      );
    }

    return;
  }


  if (m.type === 'answer') {
    const entry = peers.get(m.from);

    if (!entry) return;

    try {
      await entry.pc.setRemoteDescription(
        m.description
      );

      entry.remoteDescriptionSet = true;

      await flushRemoteCandidates(entry);

      console.log(
        `[MKRP Voice] Answer received from ${m.from}`
      );

    } catch (error) {
      console.error(
        '[MKRP Voice] Answer handling failed:',
        error
      );
    }

    return;
  }


  if (m.type === 'ice') {
    const entry = peers.get(m.from);

    if (!entry || !m.candidate) return;

    await addRemoteCandidate(
      entry,
      m.candidate
    );

    return;
  }
}


/* =========================================================
   WEBSOCKET CONNECTION
========================================================= */

async function connectSocket() {
  return new Promise((resolve, reject) => {
    const protocol =
      location.protocol === 'https:' ? 'wss:' : 'ws:';

    ws = new WebSocket(
      `${protocol}//${location.host}/ws`
    );

    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(
          new Error('Истече времето за поврзување со Voice серверот.')
        );
      }
    }, 15000);

    ws.onopen = () => {
      send({
        type: 'auth',
        token: sessionToken
      });
    };

    ws.onmessage = async event => {
      try {
        await handleMessage(event);

        if (myId && !settled) {
          settled = true;
          clearTimeout(timeout);
          resolve();
        }

      } catch (error) {
        console.error(
          '[MKRP Voice] WebSocket message error:',
          error
        );
      }
    };

    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);

        reject(
          new Error('Не можам да се поврзам со Voice серверот.')
        );
      }
    };

    ws.onclose = event => {
      clearTimeout(timeout);

      if (!settled) {
        settled = true;

        reject(
          new Error('Voice серверот ја прекина конекцијата.')
        );
      }

      if (loggedIn) {
        loggedIn = false;

        stopMedia();

        $('connection').textContent = 'ПРЕКИНАТ';
        $('connection').classList.remove('connected');

        if (event.code === 4003) {
          $('loginError').textContent =
            'Voice дозволата е прекината: играчот е offline, mute-нат или повеќе не е најавен.';
        }

        joinPanel.classList.remove('hidden');
        voicePanel.classList.add('hidden');

        sessionToken = null;

        $('loginButton').disabled = false;
      }
    };
  });
}


/* =========================================================
   LOGIN
========================================================= */

async function doLogin(event) {
  event.preventDefault();

  $('loginError').textContent = '';
  $('loginButton').disabled = true;

  const username = $('username').value.trim();
  const password = $('password').value;

  currentUsername = username;

  try {
    const response = await fetch('/api/login', {
      method: 'POST',

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        username,
        password
      }),

      cache: 'no-store'
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.error || 'Најавата не успеа.'
      );
    }

    sessionToken = result.token;

    if (
      Array.isArray(result.iceServers) &&
      result.iceServers.length
    ) {
      rtcConfig = {
        iceServers: result.iceServers
      };
    }

    $('password').value = '';

    // ВАЖНО: loggedIn мора да биде true пред VAD loop().
    loggedIn = true;

    await startMic();

    await connectSocket();

    console.log(
      '[MKRP Voice] Login and microphone initialization successful.'
    );

  } catch (error) {
    console.error(
      '[MKRP Voice] Login error:',
      error
    );

    loggedIn = false;
    sessionToken = null;
    myId = null;

    stopMedia();

    $('loginError').textContent =
      error.message || 'Настана грешка при најава.';

    $('loginButton').disabled = false;
  }
}


/* =========================================================
   MEDIA CLEANUP
========================================================= */

function stopMedia() {
  if (raf) {
    cancelAnimationFrame(raf);
  }

  raf = 0;

  for (const id of [...peers.keys()]) {
    removePeer(id);
  }

  if (localStream) {
    localStream.getTracks().forEach(track => {
      track.stop();
    });
  }

  localStream = null;
  analyser = null;
  source = null;

  if (audioContext) {
    audioContext.close().catch(error => {
      console.warn('AudioContext close error:', error);
    });
  }

  audioContext = null;

  $('meterFill').style.width = '0%';
  $('micStatus').textContent = 'Микрофонот е исклучен';

  $('talkBadge').textContent = 'ТИШИНА';
  $('talkBadge').classList.remove('active');
}


/* =========================================================
   LOGOUT
========================================================= */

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

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        token
      })
    }).catch(error => {
      console.warn('Logout request error:', error);
    });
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


/* =========================================================
   EVENT LISTENERS
========================================================= */

document.querySelectorAll(
  'input[name="voiceMode"]'
).forEach(input => {
  input.addEventListener('change', () => {
    if (!input.checked) return;

    if (
      input.value === 'org' &&
      organizationId <= 0
    ) {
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


$('addContact').addEventListener(
  'click',
  addContact
);


$('contactNick').addEventListener(
  'keydown',
  event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addContact();
    }
  }
);


$('loginForm').addEventListener(
  'submit',
  doLogin
);


$('leave').addEventListener(
  'click',
  leave
);


window.addEventListener(
  'beforeunload',
  () => {
    if (ws) {
      ws.close();
    }
  }
);


/* =========================================================
   INITIALIZATION
========================================================= */

refreshServerStatus();

setInterval(
  refreshServerStatus,
  3000
);

console.log('[MKRP Voice] app.js loaded successfully.');
