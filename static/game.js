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
  const botsButton = document.getElementById("bots-button");
  const heldKeys = new Set();
  const heldTouchControls = new Set();
  const activeTouchPointers = new Map();
  const touchButtons = document.querySelectorAll("[data-touch-control]");
  let state = { status: "waiting", players: [], projectiles: [], explosions: [] };
  let playerId = null;
  let isHost = false;
  let selectedAmmo = "snowball";
  let joined = false;
  let joinInProgress = false;
  let syncInProgress = false;
  let syncTimer = null;
  let lastRevision = -1;
  let nextSyncAt = 0;
  let syncRetryDelay = 0;
  let localBotMatch = false;
  let localProjectileId = 0;
  let pendingFireKinds = [];
  let handledFireRequestIds = new Set();
  let actionQueue = Promise.resolve();

  const SYNC_INTERVAL = 125;
  const WIDTH = 1000;
  const FLOOR_Y = 458;
  const PLATFORMS = [[265, 405, 365], [430, 570, 315], [595, 735, 365]];
  const AMMUNITION = {
    snowball: { speed: 10, damage: 18, radius: 9, life: 2.5, cooldown: 0.6 },
    bomb: { speed: 6, damage: 38, radius: 85, life: 1.25, cooldown: 1 },
    rocket: { speed: 13, damage: 28, radius: 7, life: 1.5, cooldown: 0.85 },
  };

  async function apiRequest(path, method = "GET", body) {
    const options = { method, cache: "no-store" };
    if (body !== undefined) {
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(body);
    }

    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "The arena request failed.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function setConnectionStatus(online, text) {
    connectionDot.classList.toggle("online", online);
    connectionText.textContent = text;
  }

  function acceptState(data) {
    const revision = Number.isFinite(data.state.revision)
      ? data.state.revision
      : lastRevision + 1;
    if (revision < lastRevision) return false;
    lastRevision = revision;
    playerId = data.player_id;
    state = data.state;
    state.projectiles ||= [];
    state.explosions ||= [];
    state.players.forEach((player) => {
      player.input ||= { left: false, right: false, jump: false };
    });
    isHost = state.host_id === playerId;
    joined = true;
    syncRetryDelay = 0;
    setConnectionStatus(true, "Connected");
    renderPlayers();
    updateMessage();
    return true;
  }

  function showRequestError(error) {
    if (error.status === 401 || error.status === 409) {
      joined = false;
    }
    setConnectionStatus(false, "Connection lost — retrying…");
    message.textContent = error.message || "The arena is temporarily unavailable.";
  }

  function currentInput() {
    return {
      left: heldTouchControls.has("left") || heldKeys.has("ArrowLeft") || heldKeys.has("KeyA"),
      right: heldTouchControls.has("right") || heldKeys.has("ArrowRight") || heldKeys.has("KeyD"),
      jump: heldTouchControls.has("jump") || heldKeys.has("Space") || heldKeys.has("ArrowUp") || heldKeys.has("KeyW"),
      fire: heldTouchControls.has("fire") || heldKeys.has("KeyJ") || heldKeys.has("Enter"),
    };
  }

  function serializeState() {
    return {
      status: state.status,
      winner: state.winner,
      players: state.players,
      projectiles: state.projectiles,
      explosions: state.explosions,
      next_projectile_id: state.next_projectile_id || 1,
      processed_fire_ids: Array.from(handledFireRequestIds),
    };
  }

  function mergeSyncedState(data) {
    const incoming = data.state;
    const revision = Number.isFinite(incoming.revision) ? incoming.revision : lastRevision + 1;
    if (revision < lastRevision) return;
    lastRevision = revision;
    const rosterChanged = incoming.players.length !== state.players.length
      || incoming.players.some((player) => !state.players.some((current) => current.id === player.id));
    if (rosterChanged || incoming.status !== state.status) {
      acceptState(data);
      return;
    }

    isHost = incoming.host_id === playerId;
    state.winner = incoming.winner;
    state.players.forEach((player) => {
      const synced = incoming.players.find((item) => item.id === player.id);
      if (!synced) return;
      player.input = synced.input || player.input;
      if (player.id === playerId) player.input = currentInput();
      player.rematch = synced.rematch;
      if (isHost && !player.is_bot) return;
      if (player.id === playerId) {
        player.health = synced.health;
        player.alive = synced.alive;
        return;
      }
      player.health = synced.health;
      player.alive = synced.alive;
      player.targetX = synced.x;
      player.targetY = synced.y;
    });

    if (!isHost) {
      incoming.projectiles.forEach((synced) => {
        const existing = state.projectiles.find((item) => item.id === synced.id)
          || state.projectiles.find((item) =>
            item.owner === synced.owner && item.kind === synced.kind
            && Math.abs(item.x - synced.x) < 70 && Math.abs(item.y - synced.y) < 70);
        if (existing) {
          existing.targetX = synced.x;
          existing.targetY = synced.y;
          Object.assign(existing, { ...synced, x: existing.x, y: existing.y });
        } else {
          state.projectiles.push({ ...synced, targetX: synced.x, targetY: synced.y });
        }
      });
      const remoteIds = new Set(incoming.projectiles.map((item) => item.id));
      state.projectiles = state.projectiles.filter((item) =>
        remoteIds.has(item.id) || String(item.id).startsWith("local-"));
      state.explosions = incoming.explosions.map((item) => ({ ...item }));
    }

    (incoming.fire_requests || []).forEach((fireRequest) => {
      if (handledFireRequestIds.has(fireRequest.id)) return;
      handledFireRequestIds.add(fireRequest.id);
      if (isHost && fireRequest.owner !== playerId) {
        const shooter = state.players.find((player) => player.id === fireRequest.owner);
        if (shooter) firePlayer(shooter, fireRequest.kind);
      }
    });
    setConnectionStatus(true, "Connected");
    renderPlayers();
    updateMessage();
  }

  async function syncState() {
    if (localBotMatch) return;
    if (!joined || syncInProgress || performance.now() < nextSyncAt) return;
    syncInProgress = true;
    const fire = pendingFireKinds.shift();
    const payload = { input: currentInput() };
    if (fire) payload.fire = fire;
    if (isHost && (state.status === "playing" || state.status === "finished")) {
      payload.state = serializeState();
    }
    try {
      mergeSyncedState(await apiRequest("/api/sync", "POST", payload));
      syncRetryDelay = 0;
      nextSyncAt = performance.now();
    } catch (error) {
      if (fire) pendingFireKinds.unshift(fire);
      showRequestError(error);
      syncRetryDelay = Math.min(syncRetryDelay ? syncRetryDelay * 2 : 250, 4000);
      nextSyncAt = performance.now() + syncRetryDelay;
    } finally {
      syncInProgress = false;
    }
  }

  async function joinArena(withBots = false) {
    if (withBots) {
      startLocalBotMatch();
      return;
    }
    if (joinInProgress) return;
    joinInProgress = true;
    botsButton.disabled = true;
    try {
      acceptState(await apiRequest("/api/join", "POST", { bots: withBots }));
      if (syncTimer === null) syncTimer = window.setInterval(syncState, SYNC_INTERVAL);
    } catch (error) {
      showRequestError(error);
      if (error.status !== 401 && error.status !== 409) {
        window.setTimeout(() => joinArena(withBots), 1000);
      }
    } finally {
      joinInProgress = false;
      botsButton.disabled = false;
    }
  }

  function startLocalBotMatch() {
    if (syncTimer !== null) {
      window.clearInterval(syncTimer);
      syncTimer = null;
    }
    localBotMatch = true;
    joined = true;
    joinInProgress = false;
    syncInProgress = false;
    isHost = true;
    playerId = "local-player";
    handledFireRequestIds = new Set();
    pendingFireKinds = [];
    state = {
      status: "playing",
      winner: null,
      host_id: playerId,
      revision: 0,
      next_projectile_id: 1,
      players: [
        {
          id: "local-player",
          name: "You",
          slot: 0,
          x: 160,
          y: FLOOR_Y,
          vx: 0,
          vy: 0,
          facing: 1,
          health: 100,
          alive: true,
          on_ground: true,
          rematch: false,
          is_bot: false,
          input: currentInput(),
          cooldown_until: 0,
          ai_ticks: 0,
        },
        {
          id: "bot-player-1",
          name: "Bot 1",
          slot: 1,
          x: 500,
          y: FLOOR_Y,
          vx: 0,
          vy: 0,
          facing: -1,
          health: 100,
          alive: true,
          on_ground: true,
          rematch: false,
          is_bot: true,
          input: { left: false, right: false, jump: false, fire: false },
          cooldown_until: 0,
          ai_ticks: 0,
        },
        {
          id: "bot-player-2",
          name: "Bot 2",
          slot: 2,
          x: 840,
          y: FLOOR_Y,
          vx: 0,
          vy: 0,
          facing: -1,
          health: 100,
          alive: true,
          on_ground: true,
          rematch: false,
          is_bot: true,
          input: { left: false, right: false, jump: false, fire: false },
          cooldown_until: 0,
          ai_ticks: 0,
        },
      ],
      projectiles: [],
      explosions: [],
    };
    botsButton.disabled = false;
    setConnectionStatus(true, "Local bot match");
    renderPlayers();
    updateMessage();
  }

  function enqueueAction(path, body) {
    if (!joined) return;
    actionQueue = actionQueue
      .then(() => apiRequest(path, "POST", body))
      .then((data) => {
        if (data.state) acceptState(data);
      })
      .catch(showRequestError);
  }

  function updateMessage() {
    const mine = state.players.find((player) => player.id === playerId);
    if (state.status === "waiting") {
      const count = state.players.length;
      message.textContent = count >= 3
        ? "The hill is ready — starting!"
        : `${count}/3 players joined · waiting for ${3 - count} more`;
    } else if (state.status === "playing") {
      message.textContent = mine && !mine.alive
        ? "You’re out! Watch the rest of the round."
        : "Last player standing wins!";
    } else {
      message.textContent = state.winner === "Draw"
        ? "It’s a draw! Ready for another round?"
        : `${state.winner || "A rival"} wins the hill!`;
    }

    const canRematch = state.status === "finished" && state.players.length === 3;
    rematchPanel.classList.toggle("visible", canRematch);
    botsButton.hidden = state.status !== "waiting" || state.players.length > 1;
    if (canRematch) {
      const readyCount = state.players.filter((player) => player.rematch).length;
      const isReady = mine && mine.rematch;
      rematchButton.disabled = Boolean(isReady);
      rematchButton.textContent = isReady ? "You’re ready ✓" : "Ready for a rematch";
      rematchStatus.textContent = `${readyCount}/3 players ready`;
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

  function firePlayer(player, kind) {
    const now = Date.now() / 1000;
    const spec = AMMUNITION[kind];
    if (!spec || !player.alive || now < (player.cooldown_until || 0)) return false;
    const facing = player.facing;
    const id = isHost
      ? (state.next_projectile_id = (state.next_projectile_id || 1) + 1) - 1
      : `local-${playerId}-${++localProjectileId}`;
    state.projectiles.push({
      id,
      owner: player.id,
      kind,
      x: player.x + facing * 25,
      y: player.y - 29,
      vx: facing * spec.speed,
      vy: kind === "bomb" ? -5 : kind === "snowball" ? -1 : 0,
      damage: spec.damage,
      radius: kind === "bomb" ? 8 : spec.radius,
      life: spec.life,
      age: 0,
    });
    player.cooldown_until = now + spec.cooldown;
    return true;
  }

  function updateBotInputs(now) {
    const players = state.players;
    players.forEach((bot) => {
      if (!bot.is_bot || !bot.alive) return;
      const opponents = players.filter((player) => player.id !== bot.id && player.alive);
      const humans = opponents.filter((player) => !player.is_bot);
      const targets = humans.length ? humans : opponents;
      if (!targets.length) {
        bot.input = { left: false, right: false, jump: false };
        return;
      }
      const target = targets.reduce((nearest, player) =>
        Math.abs(player.x - bot.x) < Math.abs(nearest.x - bot.x) ? player : nearest);
      const difference = target.x - bot.x;
      const direction = difference >= 0 ? 1 : -1;
      bot.facing = direction;
      bot.input.left = difference < -70;
      bot.input.right = difference > 70;
      bot.ai_ticks = (bot.ai_ticks || 0) + 1;
      bot.input.jump = bot.on_ground && bot.ai_ticks % 70 === bot.slot * 9;
      if (now >= (bot.cooldown_until || 0)) firePlayer(bot, "snowball");
    });
  }

  function explode(projectile) {
    state.explosions.push({
      x: projectile.x,
      y: projectile.y,
      radius: AMMUNITION.bomb.radius,
      life: 0.35,
    });
    state.players.forEach((player) => {
      if (!player.alive || player.id === projectile.owner) return;
      const distance = Math.hypot(player.x - projectile.x, player.y - 26 - projectile.y);
      if (distance <= AMMUNITION.bomb.radius) {
        player.health = Math.max(0, player.health - AMMUNITION.bomb.damage);
        if (player.health === 0) player.alive = false;
      }
    });
  }

  function stepSimulation(deltaSeconds) {
    if (state.status !== "playing") return;
    const delta = Math.max(0.001, Math.min(deltaSeconds, 0.05));
    const scale = delta * 60;
    const now = Date.now() / 1000;
    if (isHost) updateBotInputs(now);

    const mine = state.players.find((player) => player.id === playerId);
    if (mine && mine.alive && mine.input?.fire) {
      if (firePlayer(mine, selectedAmmo)) pendingFireKinds.push(selectedAmmo);
    }

    state.players.forEach((player) => {
      if (!player.alive) return;
      const oldY = player.y;
      const input = player.input || {};
      const direction = Number(Boolean(input.right)) - Number(Boolean(input.left));
      if (direction) {
        player.x += direction * 4.5 * scale;
        player.facing = direction;
      }
      player.x = Math.max(24, Math.min(WIDTH - 24, player.x));
      if (input.jump && player.on_ground) {
        player.vy = -11;
        player.on_ground = false;
      }
      player.vy = (player.vy || 0) + 0.48 * scale;
      player.y += player.vy * scale;
      player.on_ground = false;

      for (const [left, right, platformY] of PLATFORMS) {
        if (
          player.vy >= 0 && oldY <= platformY && player.y >= platformY
          && player.x + 18 >= left && player.x - 18 <= right
        ) {
          player.y = platformY;
          player.vy = 0;
          player.on_ground = true;
          break;
        }
      }
      if (player.y >= FLOOR_Y) {
        player.y = FLOOR_Y;
        player.vy = 0;
        player.on_ground = true;
      }
    });

    const activeProjectiles = [];
    state.projectiles.forEach((projectile) => {
      projectile.age += delta;
      projectile.life -= delta;
      projectile.x += projectile.vx * scale;
      projectile.y += projectile.vy * scale;
      if (projectile.kind === "bomb") projectile.vy += 0.25 * scale;
      if (projectile.kind === "bomb" && (projectile.life <= 0 || projectile.y >= FLOOR_Y)) {
        explode(projectile);
        return;
      }

      const hitPlayer = state.players.find((player) =>
        player.alive
        && !(player.id === projectile.owner && projectile.age < 0.3)
        && Math.hypot(player.x - projectile.x, player.y - 26 - projectile.y)
          < projectile.radius + 17);
      if (hitPlayer) {
        if (projectile.kind === "bomb") explode(projectile);
        else {
          hitPlayer.health = Math.max(0, hitPlayer.health - projectile.damage);
          if (hitPlayer.health === 0) hitPlayer.alive = false;
        }
        return;
      }
      if (projectile.life > 0 && projectile.x >= 0 && projectile.x <= WIDTH) {
        activeProjectiles.push(projectile);
      }
    });
    state.projectiles = activeProjectiles;
    state.explosions.forEach((explosion) => { explosion.life -= delta; });
    state.explosions = state.explosions.filter((explosion) => explosion.life > 0);

    if (state.players.length === 3 && state.players.filter((player) => player.alive).length <= 1) {
      const alive = state.players.filter((player) => player.alive);
      state.winner = alive.length === 1 ? alive[0].name : "Draw";
      state.status = "finished";
      renderPlayers();
      updateMessage();
    }

    if (!isHost) {
      state.players.forEach((player) => {
        if (player.id === playerId || !Number.isFinite(player.targetX)) return;
        const smoothing = Math.min(1, delta * 12);
        player.x += (player.targetX - player.x) * smoothing;
        player.y += (player.targetY - player.y) * smoothing;
      });
      state.projectiles.forEach((projectile) => {
        if (!Number.isFinite(projectile.targetX)) return;
        const smoothing = Math.min(1, delta * 12);
        projectile.x += (projectile.targetX - projectile.x) * smoothing;
        projectile.y += (projectile.targetY - projectile.y) * smoothing;
      });
    }
  }

  function sendInput() {
    const mine = state.players.find((player) => player.id === playerId);
    if (mine) mine.input = currentInput();
  }

  function fireSelectedAmmo() {
    const mine = state.players.find((player) => player.id === playerId);
    if (!mine || state.status !== "playing") return;
    if (firePlayer(mine, selectedAmmo)) pendingFireKinds.push(selectedAmmo);
  }

  function updateTouchButton(control) {
    const pressed = Array.from(activeTouchPointers.values()).includes(control);
    const button = Array.from(touchButtons).find((candidate) => candidate.dataset.touchControl === control);
    if (!button) return;
    button.classList.toggle("pressed", pressed);
    button.setAttribute("aria-pressed", String(pressed));
  }

  function releaseTouchPointer(event) {
    const control = activeTouchPointers.get(event.pointerId);
    if (!control) return;
    activeTouchPointers.delete(event.pointerId);
    if (!Array.from(activeTouchPointers.values()).includes(control)) {
      heldTouchControls.delete(control);
      sendInput();
      updateTouchButton(control);
    }
  }

  touchButtons.forEach((button) => {
    const control = button.dataset.touchControl;
    button.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      if (activeTouchPointers.has(event.pointerId)) return;
      activeTouchPointers.set(event.pointerId, control);
      button.setPointerCapture(event.pointerId);
      updateTouchButton(control);
      if (control === "fire") {
        heldTouchControls.add(control);
        sendInput();
        fireSelectedAmmo();
      } else {
        const alreadyHeld = heldTouchControls.has(control);
        heldTouchControls.add(control);
        if (!alreadyHeld) sendInput();
      }
    });
    button.addEventListener("pointerup", releaseTouchPointer);
    button.addEventListener("pointercancel", releaseTouchPointer);
    button.addEventListener("lostpointercapture", releaseTouchPointer);
  });

  function setAmmo(kind) {
    selectedAmmo = kind;
    document.querySelectorAll("[data-ammo]").forEach((button) => {
      button.classList.toggle("selected", button.dataset.ammo === kind);
    });
  }

  function keyDown(event) {
    const key = event.code;
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space"].includes(key)) event.preventDefault();
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space", "KeyA", "KeyD", "KeyW", "KeyJ", "Enter"].includes(key)) {
      const alreadyHeld = heldKeys.has(key);
      heldKeys.add(key);
      if (!alreadyHeld) sendInput();
    }
    if (event.repeat) return;
    if (key === "Digit1") setAmmo("snowball");
    if (key === "Digit2") setAmmo("bomb");
    if (key === "Digit3") setAmmo("rocket");
    if (key === "KeyJ" || key === "Enter") fireSelectedAmmo();
  }

  function keyUp(event) {
    if (heldKeys.delete(event.code)) sendInput();
  }

  window.addEventListener("keydown", keyDown);
  window.addEventListener("keyup", keyUp);
  window.addEventListener("blur", () => {
    heldKeys.clear();
    heldTouchControls.clear();
    activeTouchPointers.clear();
    touchButtons.forEach((button) => {
      button.classList.remove("pressed");
      button.setAttribute("aria-pressed", "false");
    });
    sendInput();
  });

  document.querySelectorAll("[data-ammo]").forEach((button) => {
    button.addEventListener("click", () => setAmmo(button.dataset.ammo));
  });
  botsButton.addEventListener("click", () => joinArena(true));
  rematchButton.addEventListener("click", () => {
    if (localBotMatch) {
      startLocalBotMatch();
    } else {
      enqueueAction("/api/rematch", {});
    }
  });

  joinArena();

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

  let lastFrameAt = performance.now();
  function draw(frameAt) {
    const delta = Math.min((frameAt - lastFrameAt) / 1000, 0.05);
    lastFrameAt = frameAt;
    stepSimulation(delta);
    drawBackground();
    drawExplosions();
    state.projectiles.forEach(drawProjectile);
    state.players.forEach(drawPlayer);
    if (state.status === "waiting" && state.players.length === 0) {
      ctx.fillStyle = "rgba(31,49,73,.72)";
      roundedRect(390, 236, 220, 54, 15);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 18px Trebuchet MS, Arial";
      ctx.textAlign = "center";
      ctx.fillText(joined ? "Waiting for rivals…" : "Connecting…", 500, 270);
    }
    requestAnimationFrame(draw);
  }

  requestAnimationFrame(draw);
})();
