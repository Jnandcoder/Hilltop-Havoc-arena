(() => {
  const canvas = document.getElementById("arena");
  if (!canvas) return;

  const currentPlayerName = document.querySelector(".page").dataset.playerName;
  const ctx = canvas.getContext("2d");
  const message = document.getElementById("arena-message");
  const playersPanel = document.getElementById("players");
  const connectionDot = document.getElementById("connection-dot");
  const connectionText = document.getElementById("connection-text");
  const rematchPanel = document.getElementById("rematch-panel");
  const rematchButton = document.getElementById("rematch-button");
  const rematchStatus = document.getElementById("rematch-status");
  const botMatchButton = document.getElementById("bot-match-button");
  const startMatchButton = document.getElementById("start-match-button");
  const touchControls = document.getElementById("touch-controls");
  const joystick = document.getElementById("joystick");
  const joystickKnob = document.getElementById("joystick-knob");
  const showJoinRoomButton = document.getElementById("show-join-room-button");
  const joinRoomForm = document.getElementById("join-room-form");
  const joinRoomCode = document.getElementById("join-room-code");
  const joinRoomError = document.getElementById("join-room-error");
  const joinRoomSubmit = document.getElementById("join-room-submit");
  const scanRoomButton = document.getElementById("scan-room-button");
  const qrScannerModal = document.getElementById("qr-scanner-modal");
  const qrScannerVideo = document.getElementById("qr-scanner-video");
  const qrScannerStatus = document.getElementById("qr-scanner-status");
  const closeQrScannerButton = document.getElementById("close-qr-scanner-button");
  const botDifficultySelect = document.getElementById("bot-difficulty");
  const dashButton = document.getElementById("dash-button");
  const dashTouchButton = document.querySelector('[data-control="dash"]');
  const roomModal = document.getElementById("room-modal");
  const roomCodeLabel = document.getElementById("room-code");
  const roomDescription = document.getElementById("room-description");
  const roomQr = document.getElementById("room-qr");
  const openRoomModalButton = document.getElementById("open-room-modal-button");
  const roomCount = document.getElementById("room-count");
  const roomAdmin = document.getElementById("room-admin");
  const roomRequests = document.getElementById("room-requests");
  const autoAcceptToggle = document.getElementById("auto-accept-toggle");
  const roomStartButton = document.getElementById("room-start-button");
  const hubScreen = document.getElementById("hub-screen");
  const gameScreen = document.getElementById("game-screen");
  const howToModal = document.getElementById("how-to-modal");
  const muteToggle = document.getElementById("mute-toggle");
  const socketClientScript = document.currentScript && document.currentScript.dataset.socketClientSrc;
  const heldKeys = new Set();
  let state = { status: "waiting", players: [], projectiles: [], explosions: [] };
  let onlineState = state;
  let playerId = null;
  let mode = "online";
  let localHuman = null;
  let localTime = 0;
  let localAccumulator = 0;
  let lastFrameTime = performance.now();
  let selectedAmmo = "snowball";
  let connected = false;
  let connecting = false;
  let socket = null;
  let socketInitialization = null;
  let socketClientLoading = null;
  let roomCode = "";
  let roomInfo = null;
  let roomLocalPlayer = null;
  let lastRoomAdminSnapshot = "";
  let roomPollTimer = null;
  let lastRoomStatePollAt = 0;
  let roomPollPending = false;
  let roomPollFailures = 0;
  let roomProjectileSequence = 0;
  const roomConsumedProjectiles = new Set();
  let qrScannerStream = null;
  let qrScannerFrame = null;
  let qrScannerActive = false;
  let qrScannerSession = 0;
  let qrDetector = null;
  let qrScanPending = false;
  const qrScannerCanvas = document.createElement("canvas");
  const qrScannerContext = qrScannerCanvas.getContext("2d", { willReadFrequently: true });
  let afterHowTo = null;
  let joystickPointer = null;
  let muted = false;
  let audioContext = null;
  let particles = [];
  let damageNumbers = [];
  let powerups = [];
  let shake = 0;
  let nextPowerupAt = 12;
  let dashCooldownTimer = null;

  const LOCAL_TICK_SECONDS = 1 / 60;
  const ROOM_SYNC_INTERVAL_MS = 120;
  const DASH_COOLDOWN_SECONDS = 3;
  const DASH_INVULNERABILITY_SECONDS = 0.28;
  const BOT_DIFFICULTIES = {
    standard: { thinkMin: 0.65, thinkJitter: 0.3, fireMin: 2.2, fireJitter: 0.8, aim: 0.24, jump: 0.4, bomb: 0.12, dodge: 0 },
    hard: { thinkMin: 0.32, thinkJitter: 0.16, fireMin: 1.45, fireJitter: 0.55, aim: 0.12, jump: 0.62, bomb: 0.28, dodge: 0.32 },
    brutal: { thinkMin: 0.2, thinkJitter: 0.1, fireMin: 0.9, fireJitter: 0.35, aim: 0.055, jump: 0.78, bomb: 0.48, dodge: 0.8 },
  };
  const LOCAL_FLOOR_Y = 458;
  const LOCAL_PLATFORMS = [[265, 405, 365], [430, 570, 315], [595, 735, 365]];
  const LOCAL_AMMUNITION = {
    snowball: { speed: 10, damage: 18, radius: 9, life: 2.5, cooldown: 0.6 },
    bomb: { speed: 6, damage: 38, radius: 85, life: 1.25, cooldown: 1 },
    rocket: { speed: 13, damage: 28, radius: 7, life: 1.5, cooldown: 0.85 },
  };
  const AMMO_ORDER = ["snowball", "bomb", "rocket"];
  const TOUCH_DEVICE = matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;
  const savedDifficulty = localStorage.getItem("hilltop-havoc-difficulty");
  if (Object.prototype.hasOwnProperty.call(BOT_DIFFICULTIES, savedDifficulty)) {
    botDifficultySelect.value = savedDifficulty;
  }
  const previewPlayers = [
    makeLocalPlayer("preview-human", "You", 0, 160, false),
    makeLocalPlayer("preview-bot-1", "Bot 1", 1, 500, true),
    makeLocalPlayer("preview-bot-2", "Bot 2", 2, 840, true),
  ];

  function loadSocketClient() {
    if (typeof io === "function") return Promise.resolve(true);
    if (!socketClientScript) return Promise.resolve(false);
    if (!socketClientLoading) {
      socketClientLoading = new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = socketClientScript;
        script.onload = () => {
          const loaded = typeof io === "function";
          if (!loaded) socketClientLoading = null;
          resolve(loaded);
        };
        script.onerror = () => {
          socketClientLoading = null;
          resolve(false);
        };
        document.head.append(script);
      });
    }

    return socketClientLoading;
  }

  function showHowToBeforeStart(startAction) {
    if (startAction) afterHowTo = startAction;
    if (localStorage.getItem("hilltop-havoc-how-to-seen")) {
      const action = afterHowTo;
      afterHowTo = null;
      if (action) action();
      return;
    }
    howToModal.hidden = false;
  }

  function observeArcadeSnapshot(previous, next) {
    const oldPlayers = new Map((previous.players || []).map((player) => [player.id, player]));
    (next.players || []).forEach((player) => {
      const before = oldPlayers.get(player.id);
      if (!before || player.health >= before.health) return;
      const damage = before.health - player.health;
      damageNumbers.push({ x: player.x, y: player.y - 48, value: damage, life: 0.9 });
      spawnParticles(player.x, player.y - 28, "#fff3de", 12);
      shake = Math.max(shake, 5);
      playSound("hit");
    });
    const previousExplosions = previous.explosions || [];
    (next.explosions || []).forEach((explosion) => {
      const existed = previousExplosions.some((item) => Math.abs(item.x - explosion.x) < 1 && Math.abs(item.y - explosion.y) < 1);
      if (!existed) {
        spawnParticles(explosion.x, explosion.y, "#ffad4d", 28);
        shake = Math.max(shake, 10);
        playSound("explosion");
      }
    });
  }

  function spawnParticles(x, y, color, count, smoke = false) {
    for (let index = 0; index < count; index += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 1 + Math.random() * 4;
      particles.push({
        x, y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        color: smoke ? "#687589" : color,
        size: smoke ? 3 + Math.random() * 5 : 2 + Math.random() * 4,
        life: 0.35 + Math.random() * 0.55,
      });
    }
  }

  async function initializeSocket() {
    if (socket) return socket;
    if (socketInitialization) return socketInitialization;
    socketInitialization = (async () => {
      try {
        if (!(await loadSocketClient())) {
          connectionText.textContent = "Online arena unavailable";
          message.textContent = "Online arena unavailable. Practice vs Bots still works offline.";
          return null;
        }

        socket = io({ autoConnect: false, transports: ["websocket"] });
        socket.on("connect", () => {
          connected = true;
          connecting = false;
          connectionDot.classList.toggle("online", mode === "online");
          connectionText.textContent = mode === "bots" ? "Local practice" : "Connected";
          if (mode === "online") socket.emit("request_state");
          updateOnlineButton();
        });

        socket.on("joined", (data) => {
          playerId = data.player_id;
        });

        socket.on("disconnect", () => {
          if (mode === "room") return;
          connected = false;
          connecting = false;
          connectionDot.classList.remove("online");
          if (mode === "bots") {
            connectionText.textContent = "Local practice";
          } else {
            connectionText.textContent = "Connection lost — reconnecting…";
            message.textContent = "Reconnecting to the arena…";
          }
          updateOnlineButton();
        });

        socket.on("connect_error", () => {
          if (mode === "room") return;
          connected = false;
          connecting = false;
          connectionDot.classList.remove("online");
          connectionText.textContent = mode === "bots" ? "Local practice" : "Could not join";
          if (mode === "online") {
            message.textContent = "Online arena unavailable. Practice vs Bots still works offline.";
          }
          updateOnlineButton();
        });

        socket.on("game_state", (nextState) => {
          onlineState = nextState;
          if (mode === "online") {
            observeArcadeSnapshot(state, nextState);
            state = nextState;
            renderPlayers();
            updateMessage();
          }
        });

        socket.on("notice", (data) => {
          if (data && data.message) message.textContent = data.message;
        });

        window.setInterval(() => {
          if (connected && mode === "online") socket.emit("request_state");
        }, 150);
        return socket;
      } catch (error) {
        socket = null;
        connected = false;
        connectionDot.classList.remove("online");
        connectionText.textContent = "Online arena unavailable";
        message.textContent = "Online arena unavailable. Practice vs Bots still works offline.";
        console.warn("Hilltop Havoc online arena could not be initialized.", error);
        return null;
      }
    })();
    try {
      return await socketInitialization;
    } finally {
      socketInitialization = null;
    }
  }

  async function connectOnline() {
    if (connecting) return;
    connecting = true;
    updateOnlineButton();
    const onlineSocket = await initializeSocket();
    if (!onlineSocket || mode !== "online") {
      connecting = false;
      updateOnlineButton();
      return;
    }
    try {
      onlineSocket.connect();
    } catch (error) {
      connected = false;
      connecting = false;
      connectionText.textContent = "Could not join";
      message.textContent = "Online arena unavailable. Practice vs Bots still works offline.";
      console.warn("Hilltop Havoc could not connect to the online arena.", error);
      updateOnlineButton();
    }
  }

  function updateOnlineButton() {
    const waitingForPlayers = (mode === "online" || mode === "room") && state.status === "waiting";
    const canStart = mode === "room"
      ? Boolean(roomInfo && roomInfo.host && state.players.length >= 2)
      : connected && state.players.length >= 2;
    startMatchButton.hidden = !waitingForPlayers || !canStart;
    startMatchButton.disabled = connecting;
    startMatchButton.textContent = mode === "room" ? "Start Match" : connected ? "Start Match Now" : "Join Online Arena";
  }

  function updateMessage() {
    message.hidden = mode === "bots" && state.status === "playing";
    const mine = state.players.find((player) =>
      player.id === playerId ||
      (mode === "room" && (player.id === roomInfo.player_id || player.name === currentPlayerName))
    );
    if (mode === "bots") {
      if (state.status === "finished") {
        message.textContent = localHuman && !localHuman.alive
          ? "You’re out! Start another bot match whenever you’re ready."
          : `${state.winner || "You"} wins the hill!`;
      } else {
        message.textContent = `${botDifficultySelect.options[botDifficultySelect.selectedIndex].text} practice · Bots hunt the whole arena.`;
      }
    } else if (mode === "room" && roomInfo && roomInfo.request_status === "pending") {
      message.textContent = "Waiting for room host to approve...";
    } else if (mode === "room" && roomInfo && roomInfo.request_status === "declined") {
      message.textContent = "The room host declined your request.";
    } else if (state.status === "waiting") {
      const count = state.players.length;
      message.textContent = count >= 2
        ? `${count} players joined · start now or wait for a third.`
        : `${count}/2 players joined · waiting for ${2 - count} more`;
    } else if (state.status === "playing") {
      message.textContent = mine && !mine.alive
        ? "You’re out! Watch the rest of the round."
        : "Last player standing wins!";
    } else {
      message.textContent = state.winner === "Draw"
        ? "It’s a draw! Ready for another round?"
        : `${state.winner || "A rival"} wins the hill!`;
    }

    const canRematch = mode === "bots"
      ? state.status === "finished"
      : state.status === "finished" && state.players.length >= 2;
    updateOnlineButton();
    touchControls.hidden = !TOUCH_DEVICE || (mode !== "bots" && mode !== "room" && state.status !== "playing");
    if (mode === "room" && state.status === "waiting" && roomInfo && roomInfo.request_status !== "pending" && roomInfo.request_status !== "declined") {
      message.textContent = `${state.players.length}/${roomInfo.max_players} players approved · room ${roomCode}`;
    }
    rematchPanel.classList.toggle("visible", canRematch);
    if (canRematch) {
      if (mode === "bots") {
        rematchButton.disabled = false;
        rematchButton.textContent = "Play Again";
        rematchStatus.textContent = "Restart instantly with fresh bots.";
      } else {
        const readyCount = state.players.filter((player) => player.rematch).length;
        const isReady = mine && mine.rematch;
        rematchButton.disabled = Boolean(isReady);
        rematchButton.textContent = isReady ? "You’re ready ✓" : "Ready for a rematch";
        rematchStatus.textContent = `${readyCount}/${state.players.length} players ready`;
      }
    } else {
      rematchButton.disabled = false;
      rematchStatus.textContent = "";
    }
  }

  function renderPlayers() {
    playersPanel.replaceChildren();
    state.players.forEach((player) => {
      const card = document.createElement("div");
      card.className = `player-card${player.alive ? "" : " out"}`;
      const name = document.createElement("div");
      name.className = "player-name";
      const isCurrentPlayer = player.id === playerId ||
        (mode === "room" && (player.id === roomInfo.player_id || player.name === currentPlayerName));
      name.textContent = `${player.name}${isCurrentPlayer ? " (you)" : ""}${player.alive ? "" : " · out"}`;
      const track = document.createElement("div");
      track.className = "health-track";
      const bar = document.createElement("div");
      bar.className = "health-bar";
      bar.style.width = `${player.health}%`;
      bar.style.background = player.health <= 35 ? "#ff765f" : "#59d6a0";
      track.append(bar);
      card.append(name, track);
      playersPanel.append(card);
    });
  }

  function sendInput() {
    const input = {
      left: heldKeys.has("ArrowLeft") || heldKeys.has("KeyA"),
      right: heldKeys.has("ArrowRight") || heldKeys.has("KeyD"),
      jump: heldKeys.has("Space") || heldKeys.has("ArrowUp") || heldKeys.has("KeyW") || heldKeys.has("KeyS"),
    };
    if (mode === "bots") {
      if (localHuman) localHuman.input = input;
      return;
    }
    if (mode === "room") {
      if (roomLocalPlayer) roomLocalPlayer.input = input;
      return;
    }
    if (!connected || !socket) return;
    socket.emit("player_input", input);
  }

  function setAmmo(kind) {
    selectedAmmo = kind;
    document.querySelectorAll("[data-ammo]").forEach((button) => {
      button.classList.toggle("selected", button.dataset.ammo === kind);
    });
  }

  function keyDown(event) {
    const key = event.code;
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space"].includes(key)) event.preventDefault();
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space", "KeyA", "KeyD", "KeyW", "KeyS"].includes(key)) {
      heldKeys.add(key);
      sendInput();
    }
    if (event.repeat) return;
    if (key === "Digit1") setAmmo("snowball");
    if (key === "Digit2") setAmmo("bomb");
    if (key === "Digit3") setAmmo("rocket");
    if (key === "KeyQ") cycleAmmo(-1);
    if (key === "KeyE") cycleAmmo(1);
    if (key === "KeyF" || key === "KeyJ" || key === "Enter") fireSelectedWeapon();
    if (key === "ShiftLeft" || key === "ShiftRight" || key === "KeyK") fireDash();
  }

  function keyUp(event) {
    if (heldKeys.delete(event.code)) sendInput();
  }

  function fireSelectedWeapon() {
    if (mode === "bots") {
      if (localHuman) fireLocalProjectile(localHuman, selectedAmmo);
    } else if (mode === "room") {
      if (roomLocalPlayer) fireLocalProjectile(roomLocalPlayer, selectedAmmo);
    } else if (connected && socket) {
      playSound("throw");
      socket.emit("attack", { kind: selectedAmmo });
    }
  }

  function fireDash() {
    if (dashButton.disabled) return;
    if (mode === "bots") {
      if (!localHuman || !dashLocalPlayer(localHuman)) return;
      playSound("dash");
      startDashCooldown();
    } else if (mode === "room") {
      if (!roomLocalPlayer || !dashLocalPlayer(roomLocalPlayer)) return;
      playSound("dash");
      startDashCooldown();
    } else if (connected && socket) {
      socket.emit("dash", (dashed) => {
        if (!dashed) return;
        playSound("dash");
        startDashCooldown();
      });
    }
  }

  function startDashCooldown() {
    const readyAt = performance.now() + DASH_COOLDOWN_SECONDS * 1000;
    dashButton.disabled = true;
    dashTouchButton.disabled = true;
    if (dashCooldownTimer) window.clearTimeout(dashCooldownTimer);

    const updateCooldown = () => {
      const secondsLeft = Math.ceil((readyAt - performance.now()) / 1000);
      if (secondsLeft <= 0) {
        dashButton.disabled = false;
        dashButton.textContent = "Dash · Shift";
        dashTouchButton.disabled = false;
        dashCooldownTimer = null;
        return;
      }
      dashButton.textContent = `Dash · ${secondsLeft}s`;
      dashCooldownTimer = window.setTimeout(updateCooldown, 150);
    };
    updateCooldown();
  }

  function dashLocalPlayer(player, direction = 0) {
    if (!player || !player.alive || localTime < (player.dashReadyAt || 0)) return false;
    const inputDirection = Number(player.input.right) - Number(player.input.left);
    const dashDirection = direction || inputDirection || player.facing;
    player.facing = dashDirection < 0 ? -1 : 1;
    player.x = Math.max(24, Math.min(976, player.x + player.facing * 96));
    player.dashReadyAt = localTime + DASH_COOLDOWN_SECONDS;
    player.invulnerableUntil = localTime + DASH_INVULNERABILITY_SECONDS;
    spawnParticles(player.x - player.facing * 28, player.y - 20, "#b8e9ff", 14);
    shake = Math.max(shake, 3);
    return true;
  }

  function cycleAmmo(direction) {
    const index = AMMO_ORDER.indexOf(selectedAmmo);
    setAmmo(AMMO_ORDER[(index + direction + AMMO_ORDER.length) % AMMO_ORDER.length]);
  }

  function playSound(kind) {
    if (muted || (!window.AudioContext && !window.webkitAudioContext)) return;
    if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
    if (audioContext.state === "suspended") audioContext.resume();
    const now = audioContext.currentTime;
    const notes = { jump: [440, 660], throw: [260, 420], dash: [310, 620], hit: [180, 110], explosion: [120, 65], win: [523, 659, 784] };
    (notes[kind] || notes.hit).forEach((frequency, index) => {
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = kind === "explosion" ? "sawtooth" : "square";
      oscillator.frequency.setValueAtTime(frequency, now + index * 0.075);
      gain.gain.setValueAtTime(0.055, now + index * 0.075);
      gain.gain.exponentialRampToValueAtTime(0.001, now + index * 0.075 + 0.12);
      oscillator.connect(gain).connect(audioContext.destination);
      oscillator.start(now + index * 0.075);
      oscillator.stop(now + index * 0.075 + 0.13);
    });
  }

  function showRoomError(error) {
    message.textContent = error.message || "Could not join that room.";
  }

  function normalizeRoomCode(value) {
    const text = String(value || "").trim();
    if (!text) return "";

    let code = text;
    if (/[?&]room=/i.test(text) || /^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
      try {
        code = new URL(text, location.href).searchParams.get("room") || text;
      } catch (error) {
        code = text;
      }
    } else {
      const match = text.match(/[A-Z0-9]{4,6}/i);
      if (match) code = match[0];
    }
    return code.trim().toUpperCase();
  }

  function extractRoomCode(text) {
    const code = normalizeRoomCode(text);
    return /^[A-Z0-9]{4,6}$/.test(code) ? code : "";
  }

  function stopQrScanner() {
    qrScannerActive = false;
    qrScannerSession += 1;
    if (qrScannerFrame !== null) cancelAnimationFrame(qrScannerFrame);
    qrScannerFrame = null;
    if (qrScannerStream) {
      qrScannerStream.getTracks().forEach((track) => track.stop());
      qrScannerStream = null;
    }
    qrScannerVideo.pause();
    qrScannerVideo.srcObject = null;
    qrScannerModal.hidden = true;
  }

  async function readQrFrame() {
    if (qrDetector) {
      try {
        const [barcode] = await qrDetector.detect(qrScannerVideo);
        return barcode ? barcode.rawValue : null;
      } catch (error) {
        if (typeof window.jsQR !== "function") throw error;
        qrDetector = null;
      }
    }
    if (typeof window.jsQR !== "function" || !qrScannerContext) return null;
    const width = qrScannerVideo.videoWidth;
    const height = qrScannerVideo.videoHeight;
    if (!width || !height) return null;
    qrScannerCanvas.width = width;
    qrScannerCanvas.height = height;
    qrScannerContext.drawImage(qrScannerVideo, 0, 0, width, height);
    const frame = qrScannerContext.getImageData(0, 0, width, height);
    const result = window.jsQR(frame.data, width, height, { inversionAttempts: "attemptBoth" });
    return result ? result.data : null;
  }

  async function scanQrFrame(session) {
    if (!qrScannerActive || session !== qrScannerSession) return;
    if (qrScannerVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !qrScanPending) {
      qrScanPending = true;
      try {
        const text = await readQrFrame();
        if (!qrScannerActive || session !== qrScannerSession) return;
        if (text) {
          const code = extractRoomCode(text);
          if (code) {
            stopQrScanner();
            joinRoomCode.value = code;
            joinPrivateRoom(code).catch(showRoomJoinError);
            return;
          }
          qrScannerStatus.textContent = "That QR code does not contain a valid room code.";
        }
      } catch (error) {
        qrScannerStatus.textContent = error.message || "Could not read the QR code.";
      } finally {
        qrScanPending = false;
      }
    }
    if (qrScannerActive && session === qrScannerSession) {
      qrScannerFrame = requestAnimationFrame(() => scanQrFrame(session));
    }
  }

  async function openQrScanner() {
    stopQrScanner();
    qrScannerModal.hidden = false;
    qrScannerStatus.textContent = "Starting camera...";
    const session = ++qrScannerSession;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Camera access is not available in this browser.");
      }
      qrDetector = null;
      if ("BarcodeDetector" in window) {
        try {
          qrDetector = new window.BarcodeDetector({ formats: ["qr_code"] });
        } catch (error) {
          qrDetector = null;
        }
      }
      if (!qrDetector && (typeof window.jsQR !== "function" || !qrScannerContext)) {
        throw new Error("QR scanning is unavailable. Check your connection and try again.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      if (!qrScannerModal.hidden && session === qrScannerSession) {
        qrScannerStream = stream;
      } else {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      qrScannerVideo.srcObject = qrScannerStream;
      await qrScannerVideo.play();
      qrScannerActive = true;
      qrScannerStatus.textContent = "Point your camera at a room invite QR code.";
      scanQrFrame(session);
    } catch (error) {
      if (session !== qrScannerSession) return;
      stopQrScanner();
      qrScannerModal.hidden = false;
      qrScannerStatus.textContent = error.message || "Could not start the camera.";
    }
  }

  function showRoomJoinError(error) {
    const errorText = error.message || "Could not join that room.";
    joinRoomError.textContent = errorText;
    joinRoomError.hidden = false;
    showRoomError(error);
  }

  function initializeRoomLocalPlayer(player) {
    localTime = 0;
    localAccumulator = 0;
    const now = Date.now() / 1000;
    const remaining = (timestamp) => Math.max(0, Number(timestamp || 0) - now);
    return {
      ...player,
      input: { left: false, right: false, jump: false },
      on_ground: player.on_ground === true,
      cooldownUntil: remaining(player.cooldown_until),
      dashReadyAt: remaining(player.dash_ready_at),
      invulnerableUntil: remaining(player.invulnerable_until),
      knockback: 0,
    };
  }

  function applyRoomSnapshot(nextState) {
    const previousStatus = state.status;
    const previousPlayers = new Map(state.players.map((player) => [player.id, player]));
    const playerIdForRoom = roomInfo && roomInfo.player_id;
    const resetPlayer = nextState.status === "playing" && previousStatus !== "playing";
    state.status = nextState.status;
    state.winner = nextState.winner;
    state.players = (nextState.players || []).map((incoming) => {
      if (incoming.id === playerIdForRoom) {
        if (!roomLocalPlayer || resetPlayer) {
          roomLocalPlayer = initializeRoomLocalPlayer(incoming);
        } else {
          roomLocalPlayer.name = incoming.name;
          roomLocalPlayer.slot = incoming.slot;
          roomLocalPlayer.rematch = incoming.rematch;
        }
        return roomLocalPlayer;
      }

      const previous = previousPlayers.get(incoming.id);
      const now = Date.now() / 1000;
      return {
        ...incoming,
        x: previous ? previous.x : incoming.x,
        y: previous ? previous.y : incoming.y,
        targetX: incoming.x,
        targetY: incoming.y,
        invulnerableUntil: localTime + Math.max(0, Number(incoming.invulnerable_until || 0) - now),
      };
    });
    const incomingProjectiles = nextState.projectiles || [];
    const incomingProjectileIds = new Set(incomingProjectiles.map((projectile) => projectile.id));
    roomConsumedProjectiles.forEach((projectileId) => {
      if (!incomingProjectileIds.has(projectileId)) roomConsumedProjectiles.delete(projectileId);
    });
    state.projectiles = incomingProjectiles.filter((projectile) => !roomConsumedProjectiles.has(projectile.id));
    state.explosions = [
      ...state.explosions.filter((explosion) => explosion.life > 0),
      ...(nextState.explosions || []),
    ];
  }

  async function pushRoomPlayerState() {
    if (!roomLocalPlayer) return;
    const activeProjectiles = state.projectiles
      .filter((projectile) => projectile.owner === roomLocalPlayer.id)
      .map((projectile) => ({
        id: projectile.id,
        owner: projectile.owner,
        kind: projectile.kind,
        x: projectile.x,
        y: projectile.y,
        vx: projectile.vx,
        vy: projectile.vy,
        life: projectile.life,
        age: projectile.age,
      }));
    const response = await fetch(`/api/room/${encodeURIComponent(roomCode)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        x: roomLocalPlayer.x,
        y: roomLocalPlayer.y,
        vx: roomLocalPlayer.vx,
        vy: roomLocalPlayer.vy,
        hp: roomLocalPlayer.health,
        facing: roomLocalPlayer.facing,
        alive: roomLocalPlayer.alive,
        onGround: roomLocalPlayer.on_ground,
        dashReadyIn: Math.max(0, roomLocalPlayer.dashReadyAt - localTime),
        invulnerableFor: Math.max(0, roomLocalPlayer.invulnerableUntil - localTime),
        cooldownIn: Math.max(0, roomLocalPlayer.cooldownUntil - localTime),
        newProjectiles: activeProjectiles,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Room state sync failed.");
    if (payload.state) {
      roomInfo = payload.room || roomInfo;
      applyRoomSnapshot(payload.state);
      renderRoomAdmin();
      renderPlayers();
      updateMessage();
    }
  }

  async function roomRequest(action, data = {}) {
    const response = await fetch(`/api/room/${encodeURIComponent(roomCode)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ action, ...data }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Room request failed.");
    if (payload.state) {
      roomInfo = payload.room || roomInfo;
      observeArcadeSnapshot(state, payload.state);
      if (mode === "room") {
        applyRoomSnapshot(payload.state);
      } else {
        state = payload.state;
      }
      renderRoomAdmin();
      renderPlayers();
      updateMessage();
    }
    return payload;
  }

  async function joinPrivateRoom(code, create = false) {
    roomCode = normalizeRoomCode(code);
    const response = create
      ? await fetch("/api/rooms", { method: "POST", credentials: "same-origin" })
      : await fetch(`/api/room/${encodeURIComponent(roomCode)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "join" }),
      });
    const payload = await response.json();
    if (!response.ok) {
      if (!create) {
        console.error("Private room join failed", { code: roomCode, response: payload });
      }
      throw new Error(payload.error || "Could not create or join room.");
    }
    roomCode = payload.room_code || roomCode;
    mode = "room";
    openRoomModalButton.hidden = false;
    roomInfo = payload.room || null;
    if (socket) socket.disconnect();
    connected = true;
    connectionDot.classList.add("online");
    connectionText.textContent = `Private room ${roomCode}`;
    state = payload.state;
    roomLocalPlayer = null;
    applyRoomSnapshot(payload.state);
    hubScreen.hidden = true;
    gameScreen.hidden = false;
    renderPlayers();
    updateMessage();
    history.replaceState(null, "", `${location.pathname}?room=${roomCode}`);
    const inviteUrl = new URL(location.href);
    roomCodeLabel.textContent = roomCode;
    roomDescription.textContent = roomInfo && roomInfo.request_status === "pending"
      ? "Waiting for room host to approve..."
      : "Share this link or scan the code to join your private match.";
    roomQr.replaceChildren();
    if (typeof QRCode === "function") {
      new QRCode(roomQr, {
        text: inviteUrl.href,
        width: 174,
        height: 174,
        colorDark: "#111a2b",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.M,
      });
    } else {
      roomQr.textContent = "QR generator unavailable";
    }
    renderRoomAdmin();
    roomModal.hidden = false;
    showHowToBeforeStart();
    if (roomPollTimer) clearInterval(roomPollTimer);
    roomPollFailures = 0;
    lastRoomStatePollAt = 0;
    roomPollTimer = setInterval(() => {
      if (roomPollPending) return;
      const playing = state.status === "playing" && roomLocalPlayer;
      if (!playing && performance.now() - lastRoomStatePollAt < 500) return;
      roomPollPending = true;
      if (!playing) lastRoomStatePollAt = performance.now();
      const syncRequest = playing
        ? pushRoomPlayerState()
        : roomRequest("state");
      syncRequest
        .then(() => { roomPollFailures = 0; })
        .catch(() => {
          roomPollFailures += 1;
          if (roomPollFailures >= 5) showRoomError(new Error("Private room is temporarily unavailable."));
        })
        .finally(() => { roomPollPending = false; });
    }, ROOM_SYNC_INTERVAL_MS);
  }

  function renderRoomAdmin() {
    if (!roomInfo) return;
    roomAdmin.hidden = !roomInfo.host;
    roomCount.textContent = `${roomInfo.player_count}/${roomInfo.max_players} approved players`;
    autoAcceptToggle.checked = roomInfo.auto_accept;
    roomStartButton.disabled = roomInfo.player_count < 2;
    roomStartButton.hidden = state.status !== "waiting";
    const snapshot = JSON.stringify({ roomInfo, status: state.status });
    if (snapshot === lastRoomAdminSnapshot) return;
    lastRoomAdminSnapshot = snapshot;
    roomRequests.replaceChildren();
    if (!roomInfo.host) return;
    if (!roomInfo.requests.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No pending join requests.";
      roomRequests.append(empty);
      return;
    }
    roomInfo.requests.forEach((request) => {
      const row = document.createElement("div");
      row.className = "room-admin-row";
      const name = document.createElement("span");
      name.className = "player-name";
      name.textContent = request.name;
      const accept = document.createElement("button");
      accept.className = "secondary";
      accept.type = "button";
      accept.textContent = "Accept";
      accept.addEventListener("click", () => roomRequest("approve", { player_id: request.id }).catch(showRoomError));
      const decline = document.createElement("button");
      decline.className = "secondary";
      decline.type = "button";
      decline.textContent = "Decline";
      decline.addEventListener("click", () => roomRequest("decline", { player_id: request.id }).catch(showRoomError));
      row.append(name, accept, decline);
      roomRequests.append(row);
    });
  }

  document.getElementById("create-room-button").addEventListener("click", () => {
    joinPrivateRoom("", true).catch(showRoomError);
  });
  dashButton.addEventListener("click", fireDash);
  botDifficultySelect.addEventListener("change", () => {
    localStorage.setItem("hilltop-havoc-difficulty", botDifficultySelect.value);
    if (mode === "bots") {
      connectionText.textContent = `Local practice · ${botDifficultySelect.options[botDifficultySelect.selectedIndex].text}`;
      updateMessage();
    }
  });
  showJoinRoomButton.addEventListener("click", () => {
    joinRoomForm.hidden = !joinRoomForm.hidden;
    if (!joinRoomForm.hidden) joinRoomCode.focus();
  });
  joinRoomForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    joinRoomError.hidden = true;
    joinRoomError.textContent = "";
    joinRoomSubmit.disabled = true;
    joinRoomSubmit.textContent = "Joining...";
    try {
      await joinPrivateRoom(joinRoomCode.value);
    } catch (error) {
      showRoomJoinError(error);
    } finally {
      if (!hubScreen.hidden) {
        joinRoomSubmit.disabled = false;
        joinRoomSubmit.textContent = "Join";
      }
    }
  });
  scanRoomButton.addEventListener("click", openQrScanner);
  closeQrScannerButton.addEventListener("click", stopQrScanner);
  qrScannerModal.addEventListener("click", (event) => {
    if (event.target === qrScannerModal) stopQrScanner();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !qrScannerModal.hidden) stopQrScanner();
  });
  document.getElementById("close-room-button").addEventListener("click", () => { roomModal.hidden = true; });
  openRoomModalButton.addEventListener("click", () => { roomModal.hidden = false; });
  document.getElementById("copy-invite-button").addEventListener("click", async (event) => {
    try {
      await navigator.clipboard.writeText(location.href);
      event.currentTarget.textContent = "Invite Copied!";
    } catch (error) {
      showRoomError(new Error("Clipboard access is unavailable in this browser."));
    }
  });
  document.getElementById("share-invite-button").addEventListener("click", async () => {
    if (!navigator.share) return showRoomError(new Error("Sharing is not supported on this device."));
    try {
      await navigator.share({ title: "Hilltop Havoc", text: `Join my private room ${roomCode}`, url: location.href });
    } catch (error) {
      if (error.name !== "AbortError") showRoomError(error);
    }
  });
  autoAcceptToggle.addEventListener("change", () => {
    roomRequest("auto_accept", { enabled: autoAcceptToggle.checked }).catch(showRoomError);
  });
  const startPrivateMatch = () => showHowToBeforeStart(
    () => roomRequest("start").catch(showRoomError),
  );
  roomStartButton.addEventListener("click", startPrivateMatch);
  document.getElementById("help-button").addEventListener("click", () => { howToModal.hidden = false; });
  document.getElementById("dismiss-how-to-button").addEventListener("click", () => {
    localStorage.setItem("hilltop-havoc-how-to-seen", "1");
    howToModal.hidden = true;
    const action = afterHowTo;
    afterHowTo = null;
    if (action) action();
  });
  document.getElementById("open-game-button").addEventListener("click", () => {
    hubScreen.hidden = true;
    gameScreen.hidden = false;
    showHowToBeforeStart(connectOnline);
  });
  document.getElementById("back-to-hub-button").addEventListener("click", () => {
    gameScreen.hidden = true;
    hubScreen.hidden = false;
  });
  muteToggle.addEventListener("click", () => {
    muted = !muted;
    muteToggle.setAttribute("aria-pressed", String(muted));
    muteToggle.setAttribute("aria-label", muted ? "Enable sounds" : "Mute sounds");
    muteToggle.textContent = muted ? "🔇 Muted" : "🔊 Sound";
  });

  window.addEventListener("keydown", keyDown);
  window.addEventListener("keyup", keyUp);
  window.addEventListener("blur", () => {
    heldKeys.clear();
    sendInput();
  });

  document.querySelectorAll("[data-ammo]").forEach((button) => {
    button.addEventListener("click", () => setAmmo(button.dataset.ammo));
  });
  document.querySelectorAll("[data-control]").forEach((button) => {
    const control = button.dataset.control;
    const key = { left: "ArrowLeft", right: "ArrowRight", jump: "Space" }[control];
    if (key) {
      const release = () => {
        if (heldKeys.delete(key)) sendInput();
      };
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        if (button.setPointerCapture) button.setPointerCapture(event.pointerId);
        heldKeys.add(key);
        sendInput();
      });
      button.addEventListener("pointerup", release);
      button.addEventListener("pointercancel", release);
      button.addEventListener("lostpointercapture", release);
      button.addEventListener("contextmenu", (event) => event.preventDefault());
    } else if (control === "fire") {
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        fireSelectedWeapon();
      });
      button.addEventListener("click", (event) => {
        if (event.detail === 0) fireSelectedWeapon();
      });
    } else if (control === "ammo") {
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        cycleAmmo(1);
        button.textContent = selectedAmmo.toUpperCase();
      });
      button.addEventListener("pointerup", () => { button.textContent = "AMMO"; });
    } else if (control === "dash") {
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        fireDash();
      });
      button.addEventListener("click", (event) => {
        if (event.detail === 0) fireDash();
      });
    }
  });
  joystick.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    joystickPointer = event.pointerId;
    joystick.setPointerCapture(event.pointerId);
    updateJoystick(event);
  });
  joystick.addEventListener("pointermove", (event) => {
    if (event.pointerId === joystickPointer) updateJoystick(event);
  });
  const releaseJoystick = (event) => {
    if (event.pointerId !== joystickPointer) return;
    joystickPointer = null;
    joystickKnob.style.transform = "translate(-50%, -50%)";
    heldKeys.delete("ArrowLeft");
    heldKeys.delete("ArrowRight");
    heldKeys.delete("Space");
    sendInput();
  };
  joystick.addEventListener("pointerup", releaseJoystick);
  joystick.addEventListener("pointercancel", releaseJoystick);
  joystick.addEventListener("lostpointercapture", releaseJoystick);
  function updateJoystick(event) {
    const bounds = joystick.getBoundingClientRect();
    const radius = bounds.width * 0.32;
    const dx = Math.max(-1, Math.min(1, (event.clientX - (bounds.left + bounds.width / 2)) / radius));
    const dy = Math.max(-1, Math.min(1, (event.clientY - (bounds.top + bounds.height / 2)) / radius));
    joystickKnob.style.transform = `translate(calc(-50% + ${dx * radius}px), calc(-50% + ${dy * radius}px))`;
    heldKeys.delete("ArrowLeft");
    heldKeys.delete("ArrowRight");
    heldKeys.delete("Space");
    if (dx < -0.22) heldKeys.add("ArrowLeft");
    if (dx > 0.22) heldKeys.add("ArrowRight");
    if (dy < -0.62) heldKeys.add("Space");
    sendInput();
  }
  canvas.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button === 0) fireSelectedWeapon();
  });
  botMatchButton.addEventListener("click", () => {
    if (mode === "bots") {
      mode = "online";
      localHuman = null;
      state = { status: "waiting", players: [], projectiles: [], explosions: [] };
      onlineState = state;
      botMatchButton.textContent = "Practice vs Bots";
      renderPlayers();
      updateMessage();
      connectOnline();
      return;
    }
    showHowToBeforeStart(startLocalBotMatch);
  });
  startMatchButton.addEventListener("click", () => {
    if (mode === "room") {
      startPrivateMatch();
      return;
    }
    if (connected && socket && mode === "online") {
      socket.emit("start_match");
    } else if (mode === "online") {
      connectOnline();
    }
  });
  rematchButton.addEventListener("click", () => {
    if (mode === "bots") {
      startLocalBotMatch();
    } else if (mode === "room") {
      roomRequest("rematch").catch(showRoomError);
    } else if (connected && socket) {
      socket.emit("rematch");
    }
  });

  function makeLocalPlayer(id, name, slot, x, isBot) {
    return {
      id,
      name,
      slot,
      x,
      y: LOCAL_FLOOR_Y,
      vx: 0,
      vy: 0,
      facing: slot === 0 ? 1 : -1,
      health: 100,
      alive: true,
      on_ground: true,
      input: { left: false, right: false, jump: false },
      cooldownUntil: 0,
      dashReadyAt: 0,
      invulnerableUntil: 0,
      isBot,
      nextThinkAt: 0.3 + Math.random() * 0.2,
      nextFireAt: 1 + Math.random() * 0.6,
      targetId: null,
    };
  }

  function startLocalBotMatch() {
    mode = "bots";
    connectionDot.classList.remove("online");
    connectionText.textContent = `Local practice · ${botDifficultySelect.options[botDifficultySelect.selectedIndex].text}`;
    localTime = 0;
    localAccumulator = 0;
    heldKeys.clear();
    localHuman = makeLocalPlayer("local-human", "You", 0, 160, false);
    particles = [];
    damageNumbers = [];
    powerups = [];
    shake = 0;
    nextPowerupAt = 8 + Math.random() * 5;
    state = {
      status: "playing",
      winner: null,
      players: [
        localHuman,
        makeLocalPlayer("bot-1", "Bot 1", 1, 500, true),
        makeLocalPlayer("bot-2", "Bot 2", 2, 840, true),
      ],
      projectiles: [],
      explosions: [],
    };
    botMatchButton.textContent = "Return to Online Arena";
    lastFrameTime = performance.now();
    renderPlayers();
    updateMessage();
  }

  function nearestOpponent(player) {
    return state.players
      .filter((other) => other.alive && other.id !== player.id)
      .sort((first, second) => {
        const firstDistance = Math.hypot(first.x - player.x, first.y - player.y);
        const secondDistance = Math.hypot(second.x - player.x, second.y - player.y);
        return firstDistance - secondDistance;
      })[0];
  }

  function updateBot(bot) {
    if (localTime < bot.nextThinkAt) return;
    const difficulty = BOT_DIFFICULTIES[botDifficultySelect.value] || BOT_DIFFICULTIES.hard;
    bot.nextThinkAt = localTime + difficulty.thinkMin + Math.random() * difficulty.thinkJitter;
    const target = nearestOpponent(bot);
    if (!target) {
      bot.input = { left: false, right: false, jump: false };
      return;
    }

    bot.targetId = target.id;
    const horizontalDistance = target.x - bot.x;
    bot.input.left = horizontalDistance < -105;
    bot.input.right = horizontalDistance > 105;
    bot.input.jump = target.y < bot.y - 42 && bot.on_ground && Math.random() < difficulty.jump;

    const incoming = state.projectiles.find((projectile) =>
      projectile.owner !== bot.id &&
      Math.abs(projectile.y - (bot.y - 26)) < 58 &&
      Math.abs(projectile.x - bot.x) < 120 &&
      Math.sign(projectile.vx) === Math.sign(bot.x - projectile.x)
    );
    if (incoming && Math.random() < difficulty.dodge) {
      dashLocalPlayer(bot, incoming.x < bot.x ? 1 : -1);
    }

    if (localTime >= bot.nextFireAt) {
      const currentTarget = state.players.find((player) => player.id === bot.targetId && player.alive);
      if (currentTarget) {
        const distance = Math.hypot(currentTarget.x - bot.x, currentTarget.y - bot.y);
        const kind = distance < 260 && Math.random() < difficulty.bomb
          ? "bomb"
          : Math.random() < 0.65 ? "rocket" : "snowball";
        fireLocalProjectile(bot, kind, currentTarget, (Math.random() - 0.5) * difficulty.aim);
      }
      bot.nextFireAt = localTime + difficulty.fireMin + Math.random() * difficulty.fireJitter;
    }
  }

  function fireLocalProjectile(player, kind, target, aimVariance = 0) {
    const spec = LOCAL_AMMUNITION[kind];
    if (!spec || !player.alive || localTime < player.cooldownUntil) return;
    const startX = player.x + player.facing * 25;
    const startY = player.y - 29;
    let vx = player.facing * spec.speed;
    let vy = kind === "bomb" ? -5 : kind === "snowball" ? -1 : 0;

    if (target) {
      const angle = Math.atan2(target.y - 26 - startY, target.x - startX) + aimVariance;
      vx = Math.cos(angle) * spec.speed;
      vy = Math.sin(angle) * spec.speed;
    }

    state.projectiles.push({
      id: `${player.id}:${Date.now()}:${++roomProjectileSequence}`,
      owner: player.id,
      kind,
      x: startX,
      y: startY,
      vx,
      vy,
      damage: spec.damage,
      radius: kind === "bomb" ? 8 : spec.radius,
      blastRadius: spec.radius,
      life: spec.life,
      age: 0,
    });
    player.cooldownUntil = localTime + spec.cooldown;
    if (player.rapidUntil > localTime) player.cooldownUntil = localTime + spec.cooldown * 0.38;
    spawnParticles(startX, startY, kind === "rocket" ? "#ff875c" : "#efffff", 5, kind === "rocket");
    playSound("throw");
  }

  function damageLocalPlayers(projectile, radius, centerX, centerY) {
    state.players.forEach((player) => {
      if (!player.alive || player.id === projectile.owner || player.invulnerableUntil > localTime) return;
      const distance = Math.hypot(player.x - centerX, player.y - 26 - centerY);
      if (distance <= radius) {
        const damage = player.shieldUntil > localTime ? Math.ceil(projectile.damage / 2) : projectile.damage;
        player.health = Math.max(0, player.health - damage);
        player.knockback = (player.knockback || 0) + Math.sign(player.x - centerX || 1) * (player.megaUntil > localTime ? 13 : 8);
        damageNumbers.push({ x: player.x, y: player.y - 45, value: damage, life: 1 });
        spawnParticles(player.x, player.y - 25, "#ffbd66", 10);
        shake = Math.max(shake, 9);
        playSound("hit");
        if (player.health === 0) player.alive = false;
      }
    });
  }

  function explodeLocalProjectile(projectile) {
    state.explosions.push({
      x: projectile.x,
      y: projectile.y,
      radius: projectile.blastRadius,
      life: 0.35,
    });
    damageLocalPlayers(projectile, projectile.blastRadius, projectile.x, projectile.y);
    spawnParticles(projectile.x, projectile.y, "#ffad4d", 32);
    shake = Math.max(shake, 12);
    playSound("explosion");
  }

  function damageRoomLocalPlayer(damage, knockback, x, y) {
    if (
      !roomLocalPlayer ||
      !roomLocalPlayer.alive ||
      roomLocalPlayer.invulnerableUntil > localTime
    ) return;
    roomLocalPlayer.health = Math.max(0, roomLocalPlayer.health - damage);
    roomLocalPlayer.vx += knockback;
    damageNumbers.push({ x: roomLocalPlayer.x, y: roomLocalPlayer.y - 45, value: damage, life: 0.9 });
    spawnParticles(x, y, "#ffbd66", 10);
    shake = Math.max(shake, 6);
    playSound("hit");
    if (roomLocalPlayer.health === 0) roomLocalPlayer.alive = false;
  }

  function explodeRoomProjectile(projectile) {
    roomConsumedProjectiles.add(projectile.id);
    const radius = projectile.blastRadius || LOCAL_AMMUNITION.bomb.radius;
    state.explosions.push({ x: projectile.x, y: projectile.y, radius, life: 0.35 });
    if (roomLocalPlayer && roomLocalPlayer.id !== projectile.owner) {
      const distance = Math.hypot(
        roomLocalPlayer.x - projectile.x,
        roomLocalPlayer.y - 26 - projectile.y,
      );
      if (distance <= radius) {
        const knockback = Math.sign(roomLocalPlayer.x - projectile.x || 1) * 8;
        damageRoomLocalPlayer(projectile.damage, knockback, projectile.x, projectile.y);
      }
    }
    spawnParticles(projectile.x, projectile.y, "#ffad4d", 24);
    shake = Math.max(shake, 10);
    playSound("explosion");
  }

  function updateRoomGame(delta) {
    localTime += delta;
    const scale = delta * 60;
    state.players.forEach((player) => {
      if (player === roomLocalPlayer) return;
      const blend = Math.min(1, delta * 14);
      if (typeof player.targetX === "number") player.x += (player.targetX - player.x) * blend;
      if (typeof player.targetY === "number") player.y += (player.targetY - player.y) * blend;
    });

    if (state.status === "playing" && roomLocalPlayer && roomLocalPlayer.alive) {
      const player = roomLocalPlayer;
      const oldY = player.y;
      const direction = Number(player.input.right) - Number(player.input.left);
      if (direction) {
        player.x += direction * 4.5 * scale;
        player.facing = direction;
      }
      player.x += player.vx * scale;
      player.vx *= Math.pow(0.82, scale);
      player.x = Math.max(24, Math.min(976, player.x));
      if (player.input.jump && player.on_ground) {
        player.vy = -11;
        player.on_ground = false;
        playSound("jump");
      }
      player.vy += 0.48 * scale;
      player.y += player.vy * scale;
      player.on_ground = false;
      for (const [left, right, platformY] of LOCAL_PLATFORMS) {
        if (
          player.vy >= 0 &&
          oldY <= platformY &&
          player.y >= platformY &&
          player.x + 18 >= left &&
          player.x - 18 <= right
        ) {
          player.y = platformY;
          player.vy = 0;
          player.on_ground = true;
          break;
        }
      }
      if (player.y >= LOCAL_FLOOR_Y) {
        player.y = LOCAL_FLOOR_Y;
        player.vy = 0;
        player.on_ground = true;
      }
    }

    const activeProjectiles = [];
    state.projectiles.forEach((projectile) => {
      projectile.age += delta;
      projectile.life -= delta;
      projectile.x += projectile.vx * scale;
      projectile.y += projectile.vy * scale;
      if (projectile.kind === "rocket" && Math.random() < 0.8) {
        spawnParticles(projectile.x, projectile.y, "#ff875c", 1, true);
      }
      if (projectile.kind === "bomb") projectile.vy += 0.25 * scale;
      if (projectile.kind === "bomb" && (projectile.life <= 0 || projectile.y >= LOCAL_FLOOR_Y)) {
        explodeRoomProjectile(projectile);
        return;
      }
      const hitPlayer = state.players.find((player) =>
        player.alive &&
        player.id !== projectile.owner &&
        player.invulnerableUntil <= localTime &&
        Math.hypot(player.x - projectile.x, player.y - 26 - projectile.y) < projectile.radius + 17
      );
      if (hitPlayer) {
        roomConsumedProjectiles.add(projectile.id);
        if (projectile.kind === "bomb") {
          explodeRoomProjectile(projectile);
        } else if (hitPlayer.id === (roomLocalPlayer && roomLocalPlayer.id)) {
          damageRoomLocalPlayer(
            projectile.damage,
            Math.sign(projectile.vx || 1) * 7,
            hitPlayer.x,
            hitPlayer.y - 28,
          );
        }
        return;
      }
      if (projectile.life > 0 && projectile.x >= 0 && projectile.x <= 1000) {
        activeProjectiles.push(projectile);
      } else {
        roomConsumedProjectiles.add(projectile.id);
      }
    });
    state.projectiles = activeProjectiles;
    state.explosions.forEach((explosion) => { explosion.life -= delta; });
    state.explosions = state.explosions.filter((explosion) => explosion.life > 0);
    particles.forEach((particle) => {
      particle.x += particle.vx * scale;
      particle.y += particle.vy * scale;
      particle.vy += 0.08;
      particle.life -= delta;
    });
    particles = particles.filter((particle) => particle.life > 0);
    damageNumbers.forEach((item) => { item.y -= delta * 34; item.life -= delta; });
    damageNumbers = damageNumbers.filter((item) => item.life > 0);
    shake *= 0.9;
  }

  function updateLocalGame() {
    const scale = LOCAL_TICK_SECONDS * 60;
    localTime += LOCAL_TICK_SECONDS;

    state.players.filter((player) => player.isBot && player.alive).forEach(updateBot);
    state.players.filter((player) => player.alive).forEach((player) => {
      const oldY = player.y;
      const direction = Number(player.input.right) - Number(player.input.left);
      if (direction) {
        player.x += direction * 4.5 * scale;
        player.facing = direction;
      }
      player.x += (player.knockback || 0) * scale;
      player.knockback = (player.knockback || 0) * Math.pow(0.82, scale);
      player.x = Math.max(24, Math.min(976, player.x));

      if (player.input.jump && player.on_ground) {
        player.vy = -11;
        player.on_ground = false;
        if (player === localHuman) playSound("jump");
      }
      player.vy += 0.48 * scale;
      player.y += player.vy * scale;
      player.on_ground = false;

      for (const [left, right, platformY] of LOCAL_PLATFORMS) {
        if (
          player.vy >= 0 &&
          oldY <= platformY &&
          player.y >= platformY &&
          player.x + 18 >= left &&
          player.x - 18 <= right
        ) {
          player.y = platformY;
          player.vy = 0;
          player.on_ground = true;
          break;
        }
      }
      if (player.y >= LOCAL_FLOOR_Y) {
        player.y = LOCAL_FLOOR_Y;
        player.vy = 0;
        player.on_ground = true;
      }
    });

    const activeProjectiles = [];
    state.projectiles.forEach((projectile) => {
      projectile.age += LOCAL_TICK_SECONDS;
      projectile.life -= LOCAL_TICK_SECONDS;
      projectile.x += projectile.vx * scale;
      projectile.y += projectile.vy * scale;
      if (projectile.kind === "rocket" && Math.random() < 0.8) spawnParticles(projectile.x, projectile.y, "#ff875c", 1, true);
      if (projectile.kind === "bomb") projectile.vy += 0.25 * scale;

      if (projectile.kind === "bomb" && (projectile.life <= 0 || projectile.y >= LOCAL_FLOOR_Y)) {
        explodeLocalProjectile(projectile);
        return;
      }

      const hitPlayer = state.players.find((player) => {
        if (
          !player.alive ||
          player.invulnerableUntil > localTime ||
          player.id === projectile.owner && projectile.age < 0.3
        ) return false;
        return Math.hypot(player.x - projectile.x, player.y - 26 - projectile.y) < projectile.radius + 17;
      });
      if (hitPlayer) {
        if (projectile.kind === "bomb") {
          explodeLocalProjectile(projectile);
        } else {
          const damage = hitPlayer.shieldUntil > localTime ? Math.ceil(projectile.damage / 2) : projectile.damage;
          hitPlayer.health = Math.max(0, hitPlayer.health - damage);
          hitPlayer.knockback = (hitPlayer.knockback || 0) + Math.sign(projectile.vx) * (hitPlayer.megaUntil > localTime ? 12 : 7);
          spawnParticles(hitPlayer.x, hitPlayer.y - 28, projectile.kind === "snowball" ? "#eaffff" : "#ff9f45", 12);
          damageNumbers.push({ x: hitPlayer.x, y: hitPlayer.y - 45, value: damage, life: 0.9 });
          shake = Math.max(shake, 5);
          playSound("hit");
          if (hitPlayer.health === 0) hitPlayer.alive = false;
        }
        return;
      }

      if (projectile.life > 0 && projectile.x >= 0 && projectile.x <= 1000) {
        activeProjectiles.push(projectile);
      }
    });
    state.projectiles = activeProjectiles;

    state.explosions.forEach((explosion) => {
      explosion.life -= LOCAL_TICK_SECONDS;
    });
    state.explosions = state.explosions.filter((explosion) => explosion.life > 0);
    if (localTime >= nextPowerupAt && powerups.length < 1) {
      powerups.push({ x: 120 + Math.random() * 760, y: 430, kind: ["rapid", "shield", "mega", "health"][Math.floor(Math.random() * 4)], bob: 0 });
      nextPowerupAt = localTime + 14 + Math.random() * 10;
    }
    powerups.forEach((crate) => {
      crate.bob += LOCAL_TICK_SECONDS * 4;
      const collector = state.players.find((player) => player.alive && Math.abs(player.x - crate.x) < 28 && Math.abs(player.y - crate.y) < 45);
      if (collector) {
        const perk = { rapid: "Rapid Fire!", shield: "Shield!", mega: "Mega Knockback!", health: "Health Pack!" }[crate.kind];
        if (crate.kind === "rapid") collector.rapidUntil = localTime + 8;
        if (crate.kind === "shield") collector.shieldUntil = localTime + 8;
        if (crate.kind === "mega") collector.megaUntil = localTime + 8;
        if (crate.kind === "health") collector.health = Math.min(100, collector.health + 35);
        damageNumbers.push({ x: collector.x, y: collector.y - 60, value: perk, life: 1.2 });
        spawnParticles(crate.x, crate.y, "#ffe27a", 16);
        powerups = powerups.filter((item) => item !== crate);
        playSound("win");
      }
    });
    particles.forEach((particle) => {
      particle.x += particle.vx;
      particle.y += particle.vy;
      particle.vy += 0.08;
      particle.life -= LOCAL_TICK_SECONDS;
    });
    particles = particles.filter((particle) => particle.life > 0);
    damageNumbers.forEach((item) => { item.y -= 0.55; item.life -= LOCAL_TICK_SECONDS; });
    damageNumbers = damageNumbers.filter((item) => item.life > 0);
    shake *= 0.88;
    state.players = state.players.filter((player) => !player.isBot || player.alive);

    const alivePlayers = state.players.filter((player) => player.alive);
    if (!localHuman.alive || alivePlayers.length <= 1) {
      state.status = "finished";
      state.winner = alivePlayers.length === 1
        ? alivePlayers[0].name
        : localHuman.alive ? "Draw" : "Bots";
      heldKeys.clear();
      localHuman.input = { left: false, right: false, jump: false };
      if (state.winner === "You") playSound("win");
    }
  }

  function roundedRect(x, y, width, height, radius) {
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, radius);
    ctx.fill();
  }

  function drawBackground() {
    const sky = ctx.createLinearGradient(0, 0, 0, 540);
    sky.addColorStop(0, "#8bd5ee");
    sky.addColorStop(0.7, "#d8f2e8");
    sky.addColorStop(1, "#f7e5a5");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1000, 540);

    ctx.fillStyle = "#fff3c6";
    ctx.beginPath();
    ctx.arc(840, 94, 40, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,.62)";
    [[140, 108, 1], [505, 82, 0.72], [720, 175, 0.55]].forEach(([x, y, scale]) => {
      ctx.beginPath();
      ctx.ellipse(x, y, 42 * scale, 12 * scale, 0, 0, Math.PI * 2);
      ctx.ellipse(x + 24 * scale, y - 9 * scale, 24 * scale, 18 * scale, 0, 0, Math.PI * 2);
      ctx.ellipse(x - 20 * scale, y - 5 * scale, 22 * scale, 14 * scale, 0, 0, Math.PI * 2);
      ctx.fill();
    });

    ctx.fillStyle = "#92c9a6";
    ctx.beginPath();
    ctx.moveTo(0, 380);
    ctx.quadraticCurveTo(120, 310, 260, 382);
    ctx.quadraticCurveTo(405, 300, 555, 378);
    ctx.quadraticCurveTo(720, 295, 840, 377);
    ctx.quadraticCurveTo(930, 330, 1000, 365);
    ctx.lineTo(1000, 460);
    ctx.lineTo(0, 460);
    ctx.fill();

    ctx.fillStyle = "#6bba85";
    ctx.beginPath();
    ctx.moveTo(0, 420);
    ctx.quadraticCurveTo(145, 370, 300, 420);
    ctx.quadraticCurveTo(500, 365, 670, 420);
    ctx.quadraticCurveTo(850, 370, 1000, 415);
    ctx.lineTo(1000, 470);
    ctx.lineTo(0, 470);
    ctx.fill();

    ctx.fillStyle = "#a96f4a";
    ctx.fillRect(0, 458, 1000, 82);
    ctx.fillStyle = "#6bc568";
    ctx.fillRect(0, 451, 1000, 13);
    ctx.fillStyle = "#a8e875";
    for (let x = 12; x < 1000; x += 32) {
      ctx.fillRect(x, 448 + (x % 3) * 2, 11, 4);
    }

    [[265, 405, 365], [430, 570, 315], [595, 735, 365]].forEach(([left, right, y]) => {
      ctx.fillStyle = "#85543e";
      roundedRect(left, y, right - left, 16, 7);
      ctx.fillStyle = "#7bdd72";
      roundedRect(left, y - 5, right - left, 11, 6);
      ctx.fillStyle = "#b5f184";
      for (let x = left + 10; x < right; x += 27) ctx.fillRect(x, y - 6, 8, 3);
    });
  }

  function drawPlayer(player) {
    const colors = ["#ff6b4a", "#ffd166", "#5de2c2", "#b49aff", "#ff8fc7", "#83d9ff"];
    const color = colors[player.slot] || "#b49aff";
    const x = player.x;
    const bottom = player.y;
    const bob = player.alive ? Math.sin(performance.now() / 120 + player.slot) * 1.2 : 0;
    const top = bottom - 48 + bob;

    ctx.fillStyle = "rgba(31,49,49,.2)";
    ctx.beginPath();
    ctx.ellipse(x, bottom + 2, 25, 6, 0, 0, Math.PI * 2);
    ctx.fill();
    if (!player.alive) {
      ctx.globalAlpha = 0.5;
      ctx.save();
      ctx.translate(x, bottom - 22);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = color;
      roundedRect(-17, -17, 34, 34, 12);
      ctx.restore();
      ctx.globalAlpha = 1;
      return;
    }

    if (
      player.dashing ||
      (mode === "bots" || mode === "room") && player.invulnerableUntil > localTime
    ) {
      ctx.strokeStyle = "rgba(181, 232, 255, .9)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(x, bottom - 25, 30, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = "#34405b";
    roundedRect(x - 15, bottom - 8, 11, 10, 4);
    roundedRect(x + 4, bottom - 8, 11, 10, 4);
    ctx.fillStyle = color;
    roundedRect(x - 19, top + 13, 38, 34, 13);
    ctx.fillStyle = "#fff4d6";
    ctx.beginPath();
    ctx.arc(x, top + 12, 16, Math.PI, 0);
    ctx.fill();
    ctx.fillStyle = "#30354a";
    ctx.beginPath();
    ctx.arc(x + player.facing * 5, top + 14, 2.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = "bold 12px Trebuchet MS, Arial";
    ctx.textAlign = "center";
    ctx.fillText(player.name, x, top - 8);

    ctx.fillStyle = "rgba(31,49,49,.25)";
    roundedRect(x - 19, top - 2, 38, 5, 3);
    ctx.fillStyle = player.health <= 35 ? "#f15e58" : "#59bd72";
    roundedRect(x - 19, top - 2, 38 * player.health / 100, 5, 3);
  }

  function drawProjectile(projectile) {
    const colors = { snowball: "#f8ffff", bomb: "#403754", rocket: "#ff785f" };
    ctx.fillStyle = colors[projectile.kind] || "#fff";
    ctx.beginPath();
    ctx.arc(projectile.x, projectile.y, projectile.radius, 0, Math.PI * 2);
    ctx.fill();
    if (projectile.kind === "bomb") {
      ctx.fillStyle = "#ffb66d";
      ctx.beginPath();
      ctx.arc(projectile.x + 5, projectile.y - 7, 3, 0, Math.PI * 2);
      ctx.fill();
    } else if (projectile.kind === "rocket") {
      if (Math.random() < 0.45) spawnParticles(projectile.x - 12, projectile.y, "#ff875c", 1, true);
      ctx.fillStyle = "rgba(255,126,83,.55)";
      ctx.beginPath();
      ctx.moveTo(projectile.x - 12, projectile.y - 4);
      ctx.lineTo(projectile.x - 28, projectile.y);
      ctx.lineTo(projectile.x - 12, projectile.y + 4);
      ctx.fill();
    }
  }

  function drawExplosions() {
    state.explosions.forEach((explosion) => {
      const progress = 1 - explosion.life / 0.35;
      const radius = explosion.radius * (0.35 + progress * 0.65);
      ctx.globalAlpha = Math.max(0, 1 - progress);
      ctx.fillStyle = "#ff9f45";
      ctx.beginPath();
      ctx.arc(explosion.x, explosion.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fff1a8";
      ctx.beginPath();
      ctx.arc(explosion.x, explosion.y, radius * 0.52, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    });
  }

  function drawArcadeEffects() {
    particles.forEach((particle) => {
      ctx.globalAlpha = Math.max(0, Math.min(1, particle.life * 2));
      ctx.fillStyle = particle.color;
      ctx.beginPath();
      ctx.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
      ctx.fill();
    });
    damageNumbers.forEach((item) => {
      ctx.globalAlpha = Math.min(1, item.life * 2);
      ctx.fillStyle = "#fff2a8";
      ctx.strokeStyle = "rgba(35,42,58,.8)";
      ctx.lineWidth = 3;
      ctx.font = "bold 16px Trebuchet MS, Arial";
      ctx.textAlign = "center";
      ctx.strokeText(typeof item.value === "number" ? `-${item.value}` : item.value, item.x, item.y);
      ctx.fillText(typeof item.value === "number" ? `-${item.value}` : item.value, item.x, item.y);
    });
    powerups.forEach((crate) => {
      ctx.save();
      ctx.translate(crate.x, crate.y + Math.sin(crate.bob) * 4);
      ctx.fillStyle = "#ffcc58";
      roundedRect(-15, -15, 30, 30, 5);
      ctx.strokeStyle = "#fff2a8";
      ctx.lineWidth = 3;
      ctx.strokeRect(-10, -10, 20, 20);
      ctx.fillStyle = "#49345d";
      ctx.font = "bold 14px Trebuchet MS, Arial";
      ctx.textAlign = "center";
      ctx.fillText(({ rapid: "R", shield: "S", mega: "K", health: "+" })[crate.kind], 0, 5);
      ctx.restore();
    });
    ctx.globalAlpha = 1;
  }

  function draw() {
    const now = performance.now();
    const elapsed = Math.min((now - lastFrameTime) / 1000, 0.1);
    lastFrameTime = now;
    if (mode === "bots" && state.status === "playing") {
      localAccumulator += elapsed;
      let updated = false;
      while (localAccumulator >= LOCAL_TICK_SECONDS && state.status === "playing") {
        updateLocalGame();
        localAccumulator -= LOCAL_TICK_SECONDS;
        updated = true;
      }
      if (updated) {
        renderPlayers();
        updateMessage();
      }
    }
    if (mode === "room" && state.status === "playing") {
      localAccumulator += elapsed;
      while (localAccumulator >= LOCAL_TICK_SECONDS) {
        updateRoomGame(LOCAL_TICK_SECONDS);
        localAccumulator -= LOCAL_TICK_SECONDS;
      }
    }
    if (mode !== "bots" && mode !== "room") {
      particles.forEach((particle) => {
        particle.x += particle.vx * elapsed * 60;
        particle.y += particle.vy * elapsed * 60;
        particle.vy += 0.08;
        particle.life -= elapsed;
      });
      particles = particles.filter((particle) => particle.life > 0);
      damageNumbers.forEach((item) => { item.y -= elapsed * 34; item.life -= elapsed; });
      damageNumbers = damageNumbers.filter((item) => item.life > 0);
      shake *= 0.9;
    }

    ctx.save();
    if (shake > 0.2) ctx.translate((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake);
    drawBackground();
    drawExplosions();
    state.projectiles.forEach(drawProjectile);
    const playersToDraw = mode === "online" && state.players.length === 0
      ? previewPlayers
      : state.players;
    playersToDraw.forEach(drawPlayer);
    drawArcadeEffects();
    if (state.status === "waiting" && state.players.length === 0) {
      ctx.fillStyle = "rgba(31,49,73,.72)";
      roundedRect(390, 236, 220, 54, 15);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 18px Trebuchet MS, Arial";
      ctx.textAlign = "center";
      ctx.fillText(connected ? "Waiting for rivals…" : "Connecting…", 500, 270);
    }
    ctx.restore();
    requestAnimationFrame(draw);
  }

  draw();

  const pendingCode = sessionStorage.getItem("pending_room_code");
  if (pendingCode) {
    sessionStorage.removeItem("pending_room_code");
    hubScreen.hidden = true;
    gameScreen.hidden = false;
    joinPrivateRoom(pendingCode).catch((error) => {
      gameScreen.hidden = true;
      hubScreen.hidden = false;
      joinRoomForm.hidden = false;
      joinRoomCode.value = normalizeRoomCode(pendingCode);
      showRoomJoinError(error);
    });
  }
})();
