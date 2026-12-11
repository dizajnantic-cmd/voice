MKRP VOICE — RENDER DEPLOY
==========================

Овој пакет е целосна замена за root на постојниот GitHub репозиториум dizajnantic-cmd/sampfinal. Ги задржува WebRTC, локалното радио, организациското радио, приватните контакти и optional TURN credentials. Најавата е сменета на MKRP Username + Password; нема /voicecode.

1) Замени ги repo root server.js, package.json, package-lock.json, config.json и целата public/ папка со овие од пакетот.
2) Render Build Command: npm install; Start Command: npm start.
3) Environment variables: VOICE_SERVER_TOKEN = свеж 64-hex token; SERVER_ID = mkrp-br9lo-8424; TRUST_PROXY=true; REQUIRE_HTTPS=true. Render PORT автоматски се користи.
4) Optional WebRTC TURN: STUN_URLS (default is Google STUN), TURN_URLS and TURN_SHARED_SECRET. Without TURN, some NATs may block audio.
5) Deploy. GET /api/status should show integrationOnline=false until Br9lo starts sending heartbeats, then true.

НЕ ставај VOICE_SERVER_TOKEN во GitHub. Render receives only the existing Pawn udb_hash verifier for logged-in players over HTTPS; it does not store plaintext passwords. The legacy udb_hash is weak and should be migrated to a modern password hash in a separate planned account-system migration.
