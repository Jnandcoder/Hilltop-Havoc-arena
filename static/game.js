(() => {
  const canvas = document.getElementById("arena");
  if (!canvas) return;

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

  const LOCAL_TICK_SECONDS = 1 / 60;
  const LOCAL_FLOOR_Y = 458;
  const LOCAL_PLATFORMS = [[265, 405, 365], [430, 570, 315], [595, 735, 365]];
  const LOCAL_AMMUNITION = {
    snowball: { speed: 10, damage: 18, radius: 9, life: 2.5, cooldown: 0.6 },
    bomb: { speed: 6, damage: 38, radius: 85, life: 1.25, cooldown: 1 },
    rocket: { speed: 13, damage: 28, radius: 7, life: 1.5, cooldown: 0.85 },
  };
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
    const waitingForPlayers = mode === "online" && state.status === "waiting";
    startMatchButton.hidden = !waitingForPlayers || (connected && state.players.length < 2);
    startMatchButton.disabled = connecting;
    startMatchButton.textContent = connected ? "Start Match Now" : "Join Online Arena";
  }

  function updateMessage() {
    message.hidden = mode === "bots" && state.status === "playing";
    const mine = state.players.find((player) => player.id === playerId);
    if (mode === "bots") {
      if (state.status === "finished") {
        message.textContent = localHuman && !localHuman.alive
          ? "You’re out! Start another bot match whenever you’re ready."
          : `${state.winner || "You"} wins the hill!`;
      } else {
        message.textContent = "Practice match · Bots can target each other too.";
      }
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
    touchControls.hidden = mode !== "bots" && state.status !== "playing";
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
      name.textContent = `${player.name}${player.id === playerId ? " (you)" : ""}${player.alive ? "" : " · out"}`;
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
      jump: heldKeys.has("Space") || heldKeys.has("ArrowUp") || heldKeys.has("KeyW"),
    };
    if (mode === "bots") {
      if (localHuman) localHuman.input = input;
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
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space", "KeyA", "KeyD", "KeyW"].includes(key)) {
      heldKeys.add(key);
      sendInput();
    }
    if (event.repeat) return;
    if (key === "Digit1") setAmmo("snowball");
    if (key === "Digit2") setAmmo("bomb");
    if (key === "Digit3") setAmmo("rocket");
    if (key === "KeyJ" || key === "Enter") fireSelectedWeapon();
  }

  function keyUp(event) {
    if (heldKeys.delete(event.code)) sendInput();
  }

  function fireSelectedWeapon() {
    if (mode === "bots") {
      if (localHuman) fireLocalProjectile(localHuman, selectedAmmo);
    } else if (connected && socket) {
      socket.emit("attack", { kind: selectedAmmo });
    }
  }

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
        fireSelectedWeapon();
      });
      button.addEventListener("click", (event) => {
        if (event.detail === 0) fireSelectedWeapon();
      });
    }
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
    startLocalBotMatch();
  });
  startMatchButton.addEventListener("click", () => {
    if (connected && socket && mode === "online") {
      socket.emit("start_match");
    } else if (mode === "online") {
      connectOnline();
    }
  });
  rematchButton.addEventListener("click", () => {
    if (mode === "bots") {
      startLocalBotMatch();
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
      isBot,
      nextThinkAt: 1.1 + Math.random() * 0.6,
      nextFireAt: 2 + Math.random() * 0.8,
      targetId: null,
    };
  }

  function startLocalBotMatch() {
    mode = "bots";
    connectionDot.classList.remove("online");
    connectionText.textContent = "Local practice";
    localTime = 0;
    localAccumulator = 0;
    heldKeys.clear();
    localHuman = makeLocalPlayer("local-human", "You", 0, 160, false);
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
    bot.nextThinkAt = localTime + 0.55 + Math.random() * 0.4;
    const target = nearestOpponent(bot);
    if (!target) {
      bot.input = { left: false, right: false, jump: false };
      return;
    }

    bot.targetId = target.id;
    const horizontalDistance = target.x - bot.x;
    bot.input.left = horizontalDistance < -105;
    bot.input.right = horizontalDistance > 105;
    bot.input.jump = target.y < bot.y - 42 && bot.on_ground && Math.random() < 0.45;

    if (localTime >= bot.nextFireAt) {
      const currentTarget = state.players.find((player) => player.id === bot.targetId && player.alive);
      if (currentTarget) {
        const kind = Math.random() < 0.8 ? "snowball" : "rocket";
        fireLocalProjectile(bot, kind, currentTarget, (Math.random() - 0.5) * 0.24);
      }
      bot.nextFireAt = localTime + 2.7 + Math.random() * 1.1;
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
  }

  function damageLocalPlayers(projectile, radius, centerX, centerY) {
    state.players.forEach((player) => {
      if (!player.alive || player.id === projectile.owner) return;
      const distance = Math.hypot(player.x - centerX, player.y - 26 - centerY);
      if (distance <= radius) {
        player.health = Math.max(0, player.health - projectile.damage);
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
      player.x = Math.max(24, Math.min(976, player.x));

      if (player.input.jump && player.on_ground) {
        player.vy = -11;
        player.on_ground = false;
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
      if (projectile.kind === "bomb") projectile.vy += 0.25 * scale;

      if (projectile.kind === "bomb" && (projectile.life <= 0 || projectile.y >= LOCAL_FLOOR_Y)) {
        explodeLocalProjectile(projectile);
        return;
      }

      const hitPlayer = state.players.find((player) => {
        if (!player.alive || (player.id === projectile.owner && projectile.age < 0.3)) return false;
        return Math.hypot(player.x - projectile.x, player.y - 26 - projectile.y) < projectile.radius + 17;
      });
      if (hitPlayer) {
        if (projectile.kind === "bomb") {
          explodeLocalProjectile(projectile);
        } else {
          hitPlayer.health = Math.max(0, hitPlayer.health - projectile.damage);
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
    state.players = state.players.filter((player) => !player.isBot || player.alive);

    const alivePlayers = state.players.filter((player) => player.alive);
    if (!localHuman.alive || alivePlayers.length <= 1) {
      state.status = "finished";
      state.winner = alivePlayers.length === 1
        ? alivePlayers[0].name
        : localHuman.alive ? "Draw" : "Bots";
      heldKeys.clear();
      localHuman.input = { left: false, right: false, jump: false };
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
    const colors = ["#ff6b4a", "#ffd166", "#5de2c2"];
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

    drawBackground();
    drawExplosions();
    state.projectiles.forEach(drawProjectile);
    const playersToDraw = mode === "online" && state.players.length === 0
      ? previewPlayers
      : state.players;
    playersToDraw.forEach(drawPlayer);
    if (state.status === "waiting" && state.players.length === 0) {
      ctx.fillStyle = "rgba(31,49,73,.72)";
      roundedRect(390, 236, 220, 54, 15);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 18px Trebuchet MS, Arial";
      ctx.textAlign = "center";
      ctx.fillText(connected ? "Waiting for rivals…" : "Connecting…", 500, 270);
    }
    requestAnimationFrame(draw);
  }

  draw();
})();
