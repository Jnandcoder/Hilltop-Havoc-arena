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
  let selectedAmmo = "snowball";
  let joined = false;
  let polling = false;
  let joinInProgress = false;
  let lastRevision = -1;
  let pollRetryDelay = 0;
  let actionQueue = Promise.resolve();

  const STATE_TICK_INTERVAL = 50;
  const STATE_IDLE_POLL_INTERVAL = 1000;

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
    joined = true;
    pollRetryDelay = 0;
    setConnectionStatus(true, "Connected");
    renderPlayers();
    updateMessage();
    return true;
  }

  function showRequestError(error, stopPolling = false) {
    if (error.status === 401 || (stopPolling && error.status === 409)) {
      joined = false;
      polling = false;
    }
    setConnectionStatus(false, "Connection lost — retrying…");
    message.textContent = error.message || "The arena is temporarily unavailable.";
  }

  async function pollState() {
    if (!joined) {
      polling = false;
      return;
    }
    try {
      if (acceptState(await apiRequest("/api/state"))) pollRetryDelay = 0;
    } catch (error) {
      showRequestError(error, true);
      if (joined) {
        pollRetryDelay = Math.min(pollRetryDelay ? pollRetryDelay * 2 : 250, 4000);
      }
    }
    if (joined) {
      const humanCount = Math.max(1, state.players.filter((player) => !player.is_bot).length);
      const interval = state.status === "playing"
        ? STATE_TICK_INTERVAL * humanCount
        : STATE_IDLE_POLL_INTERVAL;
      window.setTimeout(pollState, Math.max(interval, pollRetryDelay));
    } else {
      polling = false;
    }
  }

  async function joinArena(withBots = false) {
    if (joinInProgress) return;
    joinInProgress = true;
    botsButton.disabled = true;
    try {
      acceptState(await apiRequest("/api/join", "POST", { bots: withBots }));
      if (!polling) {
        polling = true;
        pollState();
      }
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

  function sendInput() {
    enqueueAction("/api/input", {
      left: heldTouchControls.has("left") || heldKeys.has("ArrowLeft") || heldKeys.has("KeyA"),
      right: heldTouchControls.has("right") || heldKeys.has("ArrowRight") || heldKeys.has("KeyD"),
      jump: heldTouchControls.has("jump") || heldKeys.has("Space") || heldKeys.has("ArrowUp") || heldKeys.has("KeyW"),
    });
  }

  function fireSelectedAmmo() {
    enqueueAction("/api/fire", { kind: selectedAmmo });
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
      if (control !== "fire") {
        heldTouchControls.delete(control);
        sendInput();
      }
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
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "Space", "KeyA", "KeyD", "KeyW"].includes(key)) {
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
    enqueueAction("/api/rematch", {});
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

  function draw() {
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
