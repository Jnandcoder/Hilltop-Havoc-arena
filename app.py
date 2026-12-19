import copy
import math
import os
import json
import secrets
import threading
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import timedelta
from pathlib import Path

import firebase_admin
from firebase_admin import auth as firebase_auth
from firebase_admin import credentials, db
from firebase_admin.exceptions import FirebaseError
from dotenv import load_dotenv
from flask import Flask, flash, get_flashed_messages, jsonify, redirect, render_template, request, send_from_directory, session, url_for
from flask_socketio import SocketIO, emit
from google.auth import identity_pool
from google.auth.exceptions import DefaultCredentialsError, OAuthError
from requests.exceptions import RequestException


load_dotenv(Path(__file__).resolve().with_name(".env"))

app = Flask(__name__, template_folder=".")
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_SECURE"] = os.environ.get("COOKIE_SECURE") == "1"

socketio = SocketIO(app, async_mode="threading")


@app.before_request
def capture_vercel_oidc_token():
    if os.environ.get("VERCEL") != "1":
        return
    oidc_token = request.headers.get("x-vercel-oidc-token")
    if not oidc_token:
        return
    with _oidc_token_lock:
        descriptor = os.open(
            VERCEL_OIDC_TOKEN_PATH,
            os.O_CREAT | os.O_WRONLY | os.O_TRUNC,
            0o600,
        )
        with os.fdopen(descriptor, "w", encoding="utf-8") as token_file:
            token_file.write(oidc_token)


FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "")
FIREBASE_DATABASE_URL = os.environ.get("FIREBASE_DATABASE_URL", "")
FIREBASE_WEB_API_KEY = os.environ.get("FIREBASE_WEB_API_KEY", "")
FIREBASE_SERVER_TIMESTAMP = {".sv": "timestamp"}
FIREBASE_AUTH_ERRORS = {
    "CONFIGURATION_NOT_FOUND": "Enable Email/Password under Firebase Console → Authentication → Sign-in method.",
    "EMAIL_EXISTS": "An account with that email already exists. Sign in instead.",
    "INVALID_EMAIL": "Enter a valid email address.",
    "WEAK_PASSWORD": "Choose a stronger password with at least 8 characters.",
    "EMAIL_NOT_FOUND": "Email or password is incorrect.",
    "INVALID_PASSWORD": "Email or password is incorrect.",
    "INVALID_LOGIN_CREDENTIALS": "Email or password is incorrect.",
    "USER_DISABLED": "This account is disabled. Contact the site administrator.",
    "TOO_MANY_ATTEMPTS_TRY_LATER": "Too many attempts. Wait a while and try again.",
    "OPERATION_NOT_ALLOWED": "Email and password sign-in is disabled in Firebase.",
    "API_KEY_INVALID": "The Firebase Web API key is invalid.",
}

_firebase_app = None
_firebase_app_lock = threading.Lock()
_oidc_token_lock = threading.Lock()
VERCEL_OIDC_TOKEN_PATH = os.path.join(tempfile.gettempdir(), "hilltop-havoc-vercel-oidc-token")


class FirebaseConfigurationError(RuntimeError):
    pass


class FirebaseAuthError(RuntimeError):
    pass


class FirebaseUnavailableError(RuntimeError):
    pass


def create_vercel_credentials():
    project_number = os.environ.get("GCP_PROJECT_NUMBER", "")
    service_account_email = os.environ.get("GCP_SERVICE_ACCOUNT_EMAIL", "")
    pool_id = os.environ.get("GCP_WORKLOAD_IDENTITY_POOL_ID", "")
    provider_id = os.environ.get("GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID", "")
    if not all((project_number, service_account_email, pool_id, provider_id)):
        raise FirebaseConfigurationError(
            "Configure Vercel OIDC and the GCP_PROJECT_NUMBER, GCP_SERVICE_ACCOUNT_EMAIL, "
            "GCP_WORKLOAD_IDENTITY_POOL_ID, and GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID "
            "environment variables. See FIREBASE_SETUP.md."
        )

    audience = (
        f"//iam.googleapis.com/projects/{project_number}/locations/global/"
        f"workloadIdentityPools/{pool_id}/providers/{provider_id}"
    )
    service_account = urllib.parse.quote(service_account_email, safe="@.")
    return identity_pool.Credentials(
        audience=audience,
        subject_token_type="urn:ietf:params:oauth:token-type:jwt",
        token_url="https://sts.googleapis.com/v1/token",
        credential_source={
            "file": VERCEL_OIDC_TOKEN_PATH,
            "format": {"type": "text"},
        },
        service_account_impersonation_url=(
            "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"
            f"{service_account}:generateAccessToken"
        ),
        scopes=[
            "https://www.googleapis.com/auth/firebase.database",
            "https://www.googleapis.com/auth/userinfo.email",
            "https://www.googleapis.com/auth/cloud-platform",
        ],
    )


def firebase_configured():
    return all((FIREBASE_PROJECT_ID, FIREBASE_DATABASE_URL, FIREBASE_WEB_API_KEY))


def get_firebase_app():
    global _firebase_app
    if not firebase_configured():
        raise FirebaseConfigurationError(
            "Set FIREBASE_PROJECT_ID, FIREBASE_DATABASE_URL, and FIREBASE_WEB_API_KEY."
        )

    with _firebase_app_lock:
        if _firebase_app is None:
            try:
                firebase_credentials = (
                    create_vercel_credentials()
                    if os.environ.get("VERCEL") == "1"
                    else credentials.ApplicationDefault()
                )
                _firebase_app = firebase_admin.initialize_app(
                    firebase_credentials,
                    {
                        "projectId": FIREBASE_PROJECT_ID,
                        "databaseURL": FIREBASE_DATABASE_URL,
                    },
                )
            except DefaultCredentialsError as error:
                raise FirebaseConfigurationError(
                    "Set GOOGLE_APPLICATION_CREDENTIALS locally, or configure Vercel OIDC "
                    "to Google Cloud as described in FIREBASE_SETUP.md."
                ) from error
            except ValueError as error:
                raise FirebaseConfigurationError(
                    "Firebase project ID or Realtime Database URL is invalid."
                ) from error

        firebase_app = _firebase_app

    return firebase_app


def firebase_auth_request(operation, payload):
    if not FIREBASE_WEB_API_KEY:
        raise FirebaseConfigurationError("Set FIREBASE_WEB_API_KEY to enable Firebase Authentication.")

    endpoint = f"https://identitytoolkit.googleapis.com/v1/accounts:{operation}"
    url = f"{endpoint}?{urllib.parse.urlencode({'key': FIREBASE_WEB_API_KEY})}"
    body = json.dumps({**payload, "returnSecureToken": True}).encode("utf-8")
    auth_request = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(auth_request, timeout=10) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            response_body = json.loads(error.read().decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            response_body = {}
        error_code = response_body.get("error", {}).get("message", "")
        message = FIREBASE_AUTH_ERRORS.get(error_code, "Firebase Authentication rejected the request.")
        raise FirebaseAuthError(message) from error
    except urllib.error.URLError as error:
        raise FirebaseUnavailableError("Firebase Authentication is unreachable. Try again shortly.") from error


def save_player_profile(user_id, name, is_new=False):
    firebase_app = get_firebase_app()
    profile_ref = db.reference(f"/players/{user_id}", app=firebase_app)
    existing_profile = profile_ref.get()
    if isinstance(existing_profile, dict):
        name = existing_profile.get("name") or name

    profile = {
        "name": name,
        "lastSignInAt": FIREBASE_SERVER_TIMESTAMP,
    }
    if is_new or existing_profile is None:
        profile["createdAt"] = FIREBASE_SERVER_TIMESTAMP
        profile_ref.set(profile)
    else:
        profile_ref.update(profile)
    return name


def current_user():
    session_cookie = request.cookies.get("__session")
    if not session_cookie or not firebase_configured():
        return None

    try:
        claims = firebase_auth.verify_session_cookie(
            session_cookie,
            check_revoked=False,
            app=get_firebase_app(),
        )
    except (firebase_auth.InvalidSessionCookieError, firebase_auth.RevokedSessionCookieError):
        session.pop("player_name", None)
        return None

    email = claims.get("email", "")
    name = session.get("player_name") or claims.get("name") or email.split("@", 1)[0] or "Player"
    return {"id": claims["uid"], "name": name, "email": email}


def make_authenticated_response(id_token, name):
    session_cookie = firebase_auth.create_session_cookie(
        id_token,
        expires_in=timedelta(days=5),
        app=get_firebase_app(),
    )
    session.clear()
    session["player_name"] = name
    session.permanent = True
    response = redirect(url_for("home"))
    response.set_cookie(
        "__session",
        session_cookie,
        max_age=5 * 24 * 60 * 60,
        httponly=True,
        secure=app.config["SESSION_COOKIE_SECURE"],
        samesite="Lax",
        path="/",
    )
    return response


WIDTH = 1000
FLOOR_Y = 458
TICK_SECONDS = 1 / 20
MIN_PLAYERS = 2
MAX_ROOM_PLAYERS = 6
PLATFORMS = ((265, 405, 365), (430, 570, 315), (595, 735, 365))
PLAYER_COLORS = ("#ff6b4a", "#ffd166", "#5de2a0")

match_lock = threading.RLock()
INITIAL_MATCH = {
    "status": "waiting",
    "players": {},
    "projectiles": [],
    "explosions": [],
    "winner": None,
    "next_projectile_id": 1,
}
match = copy.deepcopy(INITIAL_MATCH)
SERVER_INSTANCE_ID = secrets.token_urlsafe(18)
socket_players = {}
_instance_tasks_started = False
_instance_tasks_lock = threading.Lock()
LEASE_MS = 4000
LEASE_CHECK_SECONDS = 1

AMMUNITION = {
    "snowball": {"speed": 10, "damage": 18, "radius": 9, "life": 2.5, "cooldown": 0.6},
    "bomb": {"speed": 6, "damage": 38, "radius": 85, "life": 1.25, "cooldown": 1.0},
    "rocket": {"speed": 13, "damage": 28, "radius": 7, "life": 1.5, "cooldown": 0.85},
}
DASH_DISTANCE = 96
DASH_COOLDOWN_SECONDS = 3.0
DASH_INVULNERABILITY_SECONDS = 0.28


def match_reference():
    return db.reference("/arena/current", app=get_firebase_app())


def room_reference(room_code):
    return db.reference(f"/rooms/{room_code}", app=get_firebase_app())


def mutate_room_state(room_code, operation):
    def update_room(current):
        if not isinstance(current, dict):
            return current
        current.setdefault("players", {})
        if not isinstance(current["players"], dict):
            return current
        with match_lock:
            load_match_state(current)
            changed = operation()
            updated = {**copy.deepcopy(current), **copy.deepcopy(match)} if changed else copy.deepcopy(current)
        if changed:
            updated["updatedAt"] = int(time.time() * 1000)
        return updated

    committed = room_reference(room_code).transaction(update_room)
    if not isinstance(committed, dict):
        return None
    with match_lock:
        load_match_state(committed)
    return committed


def join_room_state(room_code, user):
    def add_player():
        return add_room_player(match, user)

    return mutate_room_state(room_code, add_player)


def add_room_player(room, user):
    players = room.setdefault("players", {})
    if user["id"] in players:
        return True
    if room.get("status") != "waiting" or len(players) >= MAX_ROOM_PLAYERS:
        return False
    slots = {player["slot"] for player in players.values()}
    slot = next(index for index in range(MAX_ROOM_PLAYERS) if index not in slots)
    players[user["id"]] = {
        "id": user["id"],
        "user_id": user["id"],
        "connection_id": user["id"],
        "name": user["name"],
        "slot": slot,
        "x": 80 + slot * 168,
        "y": FLOOR_Y,
        "vx": 0,
        "vy": 0,
        "facing": 1 if slot % 2 == 0 else -1,
        "health": 100,
        "alive": True,
        "on_ground": True,
        "rematch": False,
        "input": {"left": False, "right": False, "jump": False},
        "cooldown_until": 0,
        "dash_ready_at": 0,
        "invulnerable_until": 0,
        "newProjectiles": [],
    }
    return True


def dash_player(player, now=None):
    now = time.time() if now is None else now
    if not player.get("alive", True) or now < player.get("dash_ready_at", 0):
        return False

    direction = -1 if player.get("facing", 1) < 0 else 1
    player["x"] = max(24, min(WIDTH - 24, player["x"] + direction * DASH_DISTANCE))
    player["dash_ready_at"] = now + DASH_COOLDOWN_SECONDS
    player["invulnerable_until"] = now + DASH_INVULNERABILITY_SECONDS
    return True


def room_response_state(room, user):
    user_request = room.get("requests", {}).get(user["id"], {})
    return {
        "state": public_state(room, include_projectile_owner=True),
        "room": {
            "player_id": user["id"],
            "host": room.get("hostId") == user["id"],
            "host_name": room.get("players", {}).get(room.get("hostId"), {}).get("name", "Room Host"),
            "auto_accept": room.get("autoAccept") is True,
            "request_status": user_request.get("status"),
            "requests": [
                {"id": request_id, "name": item.get("name", "Player")}
                for request_id, item in room.get("requests", {}).items()
                if item.get("status") == "pending"
            ] if room.get("hostId") == user["id"] else [],
            "player_count": len(room.get("players", {})),
            "max_players": MAX_ROOM_PLAYERS,
        },
    }


def load_match_state(state):
    normalized = copy.deepcopy(INITIAL_MATCH)
    if isinstance(state, dict) and isinstance(state.get("players"), dict):
        normalized.update(state)
    match.clear()
    match.update(normalized)


def public_state(state=None, include_projectile_owner=False):
    if state is None:
        with match_lock:
            state = copy.deepcopy(match)
    projectiles = list(state.get("projectiles", []))
    if include_projectile_owner:
        for player in state.get("players", {}).values():
            player_projectiles = player.get("newProjectiles", [])
            if isinstance(player_projectiles, list):
                projectiles.extend(player_projectiles)
    return {
        "status": state.get("status", "waiting"),
        "winner": state.get("winner"),
        "players": [
            {
                "id": player["id"],
                "name": player["name"],
                "slot": player["slot"],
                "x": round(player["x"], 1),
                "y": round(player["y"], 1),
                "facing": player["facing"],
                "health": player["health"],
                "alive": player["alive"],
                "rematch": player["rematch"],
                "dashing": player.get("invulnerable_until", 0) > time.time(),
                **({
                    "vx": round(player.get("vx", 0), 1),
                    "vy": round(player.get("vy", 0), 1),
                    "on_ground": player.get("on_ground", False),
                    "dash_ready_at": player.get("dash_ready_at", 0),
                    "invulnerable_until": player.get("invulnerable_until", 0),
                    "cooldown_until": player.get("cooldown_until", 0),
                } if include_projectile_owner else {}),
            }
            for player in sorted(state.get("players", {}).values(), key=lambda item: item["slot"])
        ],
        "projectiles": [
            {key: round(value, 1) if isinstance(value, float) else value for key, value in item.items()
             if include_projectile_owner or key != "owner"}
            for item in projectiles
        ],
        "explosions": [
            {"x": round(item["x"], 1), "y": round(item["y"], 1), "radius": item["radius"], "life": item["life"]}
            for item in state.get("explosions", [])
        ],
    }


def mutate_match_state(operation):
    def update_state(current):
        with match_lock:
            load_match_state(current)
            changed = operation()
            updated = copy.deepcopy(match) if changed else copy.deepcopy(current or INITIAL_MATCH)
        if changed:
            updated["updatedAt"] = int(time.time() * 1000)
        return updated

    committed = match_reference().transaction(update_state)
    with match_lock:
        load_match_state(committed)
    return committed


def start_instance_tasks():
    global _instance_tasks_started
    with _instance_tasks_lock:
        if not _instance_tasks_started:
            _instance_tasks_started = True
            socketio.start_background_task(game_loop)


def reset_players():
    for player in match["players"].values():
        player.update(
            x=160 + player["slot"] * 340,
            y=FLOOR_Y,
            vx=0,
            vy=0,
            facing=1 if player["slot"] == 0 else -1,
            health=100,
            alive=True,
            on_ground=True,
            rematch=False,
            input={"left": False, "right": False, "jump": False},
            cooldown_until=0,
            dash_ready_at=0,
            invulnerable_until=0,
            newProjectiles=[],
        )


def start_match():
    reset_players()
    match["projectiles"].clear()
    match["explosions"].clear()
    match["winner"] = None
    match["status"] = "playing"


def finish_match():
    alive_players = [player for player in match["players"].values() if player["alive"]]
    match["winner"] = alive_players[0]["name"] if len(alive_players) == 1 else "Draw"
    match["status"] = "finished"


def explode(projectile):
    radius = AMMUNITION["bomb"]["radius"]
    match["explosions"].append(
        {"x": projectile["x"], "y": projectile["y"], "radius": radius, "life": 0.35}
    )
    for player in match["players"].values():
        if (
            not player["alive"]
            or player.get("invulnerable_until", 0) > time.time()
            or player["id"] == projectile["owner"]
        ):
            continue
        distance = ((player["x"] - projectile["x"]) ** 2 + (player["y"] - 26 - projectile["y"]) ** 2) ** 0.5
        if distance <= radius:
            player["health"] = max(0, player["health"] - AMMUNITION["bomb"]["damage"])
            player["vx"] += (1 if player["x"] >= projectile["x"] else -1) * 8
            if player["health"] == 0:
                player["alive"] = False


def update_game():
    scale = TICK_SECONDS * 60
    for player in match["players"].values():
        if not player["alive"]:
            continue

        old_y = player["y"]
        direction = int(player["input"]["right"]) - int(player["input"]["left"])
        if direction:
            player["x"] += direction * 4.5 * scale
            player["facing"] = direction
        player["x"] += player.get("vx", 0) * scale
        player["vx"] = player.get("vx", 0) * pow(0.82, scale)
        player["x"] = max(24, min(WIDTH - 24, player["x"]))

        if player["input"]["jump"] and player["on_ground"]:
            player["vy"] = -11
            player["on_ground"] = False
        player["vy"] += 0.48 * scale
        player["y"] += player["vy"] * scale
        player["on_ground"] = False

        for left, right, platform_y in PLATFORMS:
            if (
                player["vy"] >= 0
                and old_y <= platform_y
                and player["y"] >= platform_y
                and player["x"] + 18 >= left
                and player["x"] - 18 <= right
            ):
                player["y"] = platform_y
                player["vy"] = 0
                player["on_ground"] = True
                break

        if player["y"] >= FLOOR_Y:
            player["y"] = FLOOR_Y
            player["vy"] = 0
            player["on_ground"] = True

    active_projectiles = []
    for projectile in match["projectiles"]:
        projectile["age"] += TICK_SECONDS
        projectile["life"] -= TICK_SECONDS
        projectile["x"] += projectile["vx"] * scale
        projectile["y"] += projectile["vy"] * scale
        if projectile["kind"] == "bomb":
            projectile["vy"] += 0.25 * scale

        if projectile["kind"] == "bomb" and (
            projectile["life"] <= 0 or projectile["y"] >= FLOOR_Y
        ):
            explode(projectile)
            continue

        hit_player = None
        for player in match["players"].values():
            if (
                not player["alive"]
                or player.get("invulnerable_until", 0) > time.time()
                or player["id"] == projectile["owner"] and projectile["age"] < 0.3
            ):
                continue
            distance = ((player["x"] - projectile["x"]) ** 2 + (player["y"] - 26 - projectile["y"]) ** 2) ** 0.5
            if distance < projectile["radius"] + 17:
                hit_player = player
                break

        if hit_player is not None:
            if projectile["kind"] == "bomb":
                explode(projectile)
            else:
                hit_player["health"] = max(0, hit_player["health"] - projectile["damage"])
                hit_player["vx"] += (1 if hit_player["x"] >= projectile["x"] else -1) * 7
                if hit_player["health"] == 0:
                    hit_player["alive"] = False
            continue

        if projectile["life"] > 0 and 0 <= projectile["x"] <= WIDTH:
            active_projectiles.append(projectile)
    match["projectiles"] = active_projectiles

    for explosion in match["explosions"]:
        explosion["life"] -= TICK_SECONDS
    match["explosions"] = [item for item in match["explosions"] if item["life"] > 0]

    if len(match["players"]) >= MIN_PLAYERS and sum(player["alive"] for player in match["players"].values()) <= 1:
        finish_match()


def renew_leader_lease():
    now_ms = int(time.time() * 1000)

    def renew(current):
        if (
            not isinstance(current, dict)
            or current.get("owner") == SERVER_INSTANCE_ID
            or current.get("expiresAt", 0) <= now_ms
        ):
            return {"owner": SERVER_INSTANCE_ID, "expiresAt": now_ms + LEASE_MS}
        return current

    lease = db.reference("/arena/leader", app=get_firebase_app()).transaction(renew)
    return isinstance(lease, dict) and lease.get("owner") == SERVER_INSTANCE_ID


def run_match_tick():
    def tick():
        if match["status"] != "playing":
            return False
        update_game()
        return True

    return mutate_match_state(tick)


def game_loop():
    next_lease_check = 0.0
    next_tick = 0.0
    is_leader = False

    while True:
        now = time.monotonic()
        try:
            if now >= next_lease_check:
                is_leader = renew_leader_lease()
                next_lease_check = now + LEASE_CHECK_SECONDS
            if is_leader and now >= next_tick:
                state = run_match_tick()
                socketio.emit("game_state", public_state(state))
                next_tick = now + TICK_SECONDS
        except (FirebaseError, RequestException):
            is_leader = False
            app.logger.exception("Could not synchronize the multiplayer match with Firebase.")
            socketio.sleep(1)
            continue
        socketio.sleep(0.01)


@app.route("/")
def home():
    user = current_user()
    return render_template(
        "index.html",
        user=user,
        messages=list(get_flashed_messages()),
        firebase_configured=firebase_configured(),
    )


@app.route("/service-worker.js")
def service_worker():
    response = send_from_directory(app.root_path, "service-worker.js", mimetype="application/javascript")
    response.headers["Service-Worker-Allowed"] = "/"
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.route("/offline.html")
def offline_page():
    return send_from_directory(app.root_path, "offline.html")


def room_response_error(message, status):
    return jsonify({"error": message}), status


@app.post("/api/rooms")
def create_private_room():
    user = current_user()
    if user is None:
        return room_response_error("Sign in to create a private room.", 401)
    if not firebase_configured():
        return room_response_error("Private rooms require Firebase configuration.", 503)

    try:
        firebase_app = get_firebase_app()
        for _attempt in range(5):
            room_code = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(5))
            initial = copy.deepcopy(INITIAL_MATCH)
            initial.update(
                roomCode=room_code,
                hostId=user["id"],
                autoAccept=False,
                requests={},
                createdAt=int(time.time() * 1000),
                tickAt=time.time(),
            )
            reference = room_reference(room_code)
            created = reference.transaction(
                lambda current: initial if current is None else current
            )
            if isinstance(created, dict) and created.get("roomCode") == room_code:
                state = join_room_state(room_code, user)
                if state is None:
                    return room_response_error(
                        "Room creation failed: Firebase created the room but did not return state after adding the host.",
                        500,
                    )
                persisted = reference.get()
                players = persisted.get("players") if isinstance(persisted, dict) else None
                if (
                    not isinstance(persisted, dict)
                    or persisted.get("roomCode") != room_code
                    or not isinstance(players, dict)
                    or user["id"] not in players
                ):
                    return room_response_error(
                        "Room creation failed: Firebase did not persist the room code and host player.",
                        500,
                    )
                return jsonify({"room_code": room_code, **room_response_state(persisted, user)})
        return room_response_error("Could not reserve a unique room code. Try again.", 503)
    except (FirebaseError, RequestException, FirebaseConfigurationError):
        app.logger.exception("Could not create a Firebase private room.")
        return room_response_error("Private rooms are temporarily unavailable.", 503)


@app.post("/api/room/<room_code>")
@app.patch("/api/room/<room_code>")
@app.post("/api/room/join", defaults={"room_code": None})
def private_room_action(room_code):
    user = current_user()
    if user is None:
        return room_response_error("Sign in to join a private room.", 401)
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return room_response_error("Room actions must be a JSON object.", 400)
    if room_code is None:
        room_code = data.get("roomCode", "")
    if not isinstance(room_code, str) or not room_code.strip():
        return room_response_error("Enter a room code.", 400)
    room_code = room_code.strip().upper()
    legacy_join = "action" not in data
    if not room_code.isascii() or not room_code.isalnum():
        return room_response_error("Enter a valid room code.", 400)
    if not legacy_join and (
        len(room_code) not in (4, 5, 6)
    ):
        return room_response_error("Enter a valid 4–6 character room code.", 400)
    if not firebase_configured():
        return room_response_error("Private rooms require Firebase configuration.", 503)

    try:
        reference = room_reference(room_code)
        existing = reference.get()
        if not isinstance(existing, dict) or not any(key in existing for key in ("roomCode", "hostId")):
            return room_response_error("Room does not exist in database", 404)
        existing.setdefault("players", {})
        existing.setdefault("status", "waiting")

        if request.method == "PATCH":
            player = existing["players"].get(user["id"])
            if player is None:
                return room_response_error("Join this room before sending player state.", 403)
            if existing.get("status") != "playing":
                return room_response_error("The room match is not playing.", 409)
            if any(key not in data for key in ("x", "y", "vx", "vy", "hp", "facing", "alive", "newProjectiles")):
                return room_response_error("Player state is missing required values.", 400)

            number_bounds = {
                "x": (0, WIDTH),
                "y": (0, 540),
                "vx": (-100, 100),
                "vy": (-100, 100),
                "hp": (0, 100),
                "dashReadyIn": (0, 10),
                "invulnerableFor": (0, 2),
                "cooldownIn": (0, 5),
            }
            for key, (minimum, maximum) in number_bounds.items():
                value = data.get(key, 0)
                if (
                    not isinstance(value, (int, float))
                    or isinstance(value, bool)
                    or not minimum <= value <= maximum
                    or not math.isfinite(value)
                ):
                    return room_response_error(f"Player state contains an invalid {key} value.", 400)
            if (
                not isinstance(data["hp"], int)
                or isinstance(data["hp"], bool)
                or data.get("facing") not in (-1, 1)
                or isinstance(data.get("facing"), bool)
                or not isinstance(data.get("alive"), bool)
            ):
                return room_response_error("Player state contains invalid health, facing, or alive values.", 400)

            incoming_projectiles = data.get("newProjectiles")
            if not isinstance(incoming_projectiles, list) or len(incoming_projectiles) > 20:
                return room_response_error("Player state contains an invalid projectile list.", 400)
            projectiles = []
            projectile_bounds = {
                "x": (-500, WIDTH + 500),
                "y": (-500, 1000),
                "vx": (-100, 100),
                "vy": (-100, 100),
                "life": (0, 3),
                "age": (0, 5),
            }
            for projectile in incoming_projectiles:
                if not isinstance(projectile, dict):
                    return room_response_error("Player state contains an invalid projectile.", 400)
                kind = projectile.get("kind")
                spec = AMMUNITION.get(kind)
                projectile_id = projectile.get("id")
                if (
                    spec is None
                    or not isinstance(projectile_id, str)
                    or not projectile_id
                    or len(projectile_id) > 100
                    or projectile.get("owner") != user["id"]
                ):
                    return room_response_error("Player state contains an invalid projectile.", 400)
                for key, (minimum, maximum) in projectile_bounds.items():
                    value = projectile.get(key)
                    if (
                        not isinstance(value, (int, float))
                        or isinstance(value, bool)
                        or not minimum <= value <= maximum
                        or not math.isfinite(value)
                    ):
                        return room_response_error(f"Projectile contains an invalid {key} value.", 400)
                projectiles.append({
                    "id": projectile_id,
                    "owner": user["id"],
                    "kind": kind,
                    "x": projectile["x"],
                    "y": projectile["y"],
                    "vx": projectile["vx"],
                    "vy": projectile["vy"],
                    "damage": spec["damage"],
                    "radius": 8 if kind == "bomb" else spec["radius"],
                    "blastRadius": spec["radius"],
                    "life": projectile["life"],
                    "age": projectile["age"],
                })

            now = time.time()
            player_update = copy.deepcopy(player)
            player_update.update({
                "x": data["x"],
                "y": data["y"],
                "vx": data["vx"],
                "vy": data["vy"],
                "health": data["hp"],
                "facing": data["facing"],
                "alive": data["alive"],
                "on_ground": data.get("onGround") is True,
                "dash_ready_at": now + data.get("dashReadyIn", 0),
                "invulnerable_until": now + data.get("invulnerableFor", 0),
                "cooldown_until": now + data.get("cooldownIn", 0),
                "newProjectiles": projectiles,
            })
            player.update(player_update)
            reference.update({f"players/{user['id']}": player_update})

            alive_players = [item for item in existing["players"].values() if item.get("alive")]
            if len(existing["players"]) >= MIN_PLAYERS and len(alive_players) <= 1:
                existing.update(
                    status="finished",
                    winner=alive_players[0].get("name", "Player") if alive_players else "Draw",
                )
                reference.update({"status": existing["status"], "winner": existing["winner"]})
            return jsonify(room_response_state(existing, user))

        action = data.get("action", "join")
        if action not in {"join", "state", "input", "attack", "dash", "start", "rematch", "approve", "decline", "auto_accept"}:
            return room_response_error("Choose a valid room action.", 400)

        if action == "join":
            result = {"error": None, "status": 409}

            def submit_request(room):
                result["error"] = None
                result["status"] = 409
                if not isinstance(room, dict):
                    return room
                room.setdefault("players", {})
                room.setdefault("status", "waiting")
                requests = room.setdefault("requests", {})
                if room.get("status") == "finished":
                    result["error"] = "Room match already ended"
                    result["status"] = 410
                    return room
                if user["id"] in room["players"]:
                    return room
                old_request = requests.get(user["id"])
                if old_request and old_request.get("status") == "pending":
                    return room
                if room.get("status") != "waiting":
                    result["error"] = "That room's match has already started."
                    return room
                pending_count = sum(item.get("status") == "pending" for item in requests.values())
                if len(room["players"]) + pending_count >= MAX_ROOM_PLAYERS:
                    result["error"] = "That room is full."
                    return room
                if room.get("autoAccept") is True and add_room_player(room, user):
                    requests[user["id"]] = {"name": user["name"], "status": "accepted"}
                else:
                    requests[user["id"]] = {
                        "name": user["name"],
                        "status": "pending",
                        "requestedAt": int(time.time() * 1000),
                    }
                room["updatedAt"] = int(time.time() * 1000)
                return room

            state = reference.transaction(submit_request)
            if result["error"]:
                return room_response_error(result["error"], result["status"])
            if legacy_join:
                return jsonify({"ok": True, "status": "pending", "roomCode": room_code})
            return jsonify({"room_code": room_code, **room_response_state(state, user)})

        if action == "state":
            request_state = existing.get("requests", {}).get(user["id"], {}).get("status")
            if user["id"] not in existing["players"] and request_state is None:
                return room_response_error("Join this room before requesting its state.", 403)
            return jsonify(room_response_state(existing, user))

        if action in {"approve", "decline", "auto_accept"}:
            if existing.get("hostId") != user["id"]:
                return room_response_error("Only the room host can manage join requests.", 403)
            result = {"error": None}

            def manage_request(room):
                result["error"] = None
                requests = room.setdefault("requests", {})
                if action == "auto_accept":
                    room["autoAccept"] = data.get("enabled") is True
                    room["updatedAt"] = int(time.time() * 1000)
                    return room
                target_id = data.get("player_id")
                pending = requests.get(target_id)
                if not isinstance(target_id, str) or not pending or pending.get("status") != "pending":
                    result["error"] = "That join request is no longer pending."
                    return room
                if action == "approve":
                    if not add_room_player(room, {"id": target_id, "name": pending.get("name", "Player")}):
                        result["error"] = "The room is full or the match has already started."
                        return room
                    pending["status"] = "accepted"
                else:
                    pending["status"] = "declined"
                pending["resolvedAt"] = int(time.time() * 1000)
                room["updatedAt"] = int(time.time() * 1000)
                return room

            state = reference.transaction(manage_request)
            if result["error"]:
                return room_response_error(result["error"], 409)
            return jsonify(room_response_state(state, user))

        if user["id"] not in existing["players"]:
            return room_response_error("Join this room before sending game actions.", 403)
        if action == "start" and existing.get("hostId") != user["id"]:
            return room_response_error("Only the room host can start the match.", 403)

        dash_result = {"dashed": None}

        def action_operation():
            player = match["players"].get(user["id"])
            if player is None:
                return False
            if action == "state":
                now = time.time()
                if match.get("status") == "playing" and now - match.get("tickAt", 0) >= TICK_SECONDS:
                    update_game()
                    match["tickAt"] = now
                return True
            if action == "input":
                if match.get("status") != "playing" or not player["alive"]:
                    return False
                for key in ("left", "right", "jump"):
                    player["input"][key] = data.get(key) is True
                return True
            if action == "dash":
                if match.get("status") != "playing" or not player["alive"]:
                    return False
                dash_result["dashed"] = dash_player(player)
                return dash_result["dashed"]
            if action == "attack":
                kind = data.get("kind")
                now = time.time()
                if kind not in AMMUNITION or match.get("status") != "playing" or not player["alive"] or now < player["cooldown_until"]:
                    return False
                spec = AMMUNITION[kind]
                facing = player["facing"]
                match["projectiles"].append({
                    "id": match["next_projectile_id"],
                    "owner": player["id"],
                    "kind": kind,
                    "x": player["x"] + facing * 25,
                    "y": player["y"] - 29,
                    "vx": facing * spec["speed"],
                    "vy": -5 if kind == "bomb" else -1 if kind == "snowball" else 0,
                    "damage": spec["damage"],
                    "radius": 8 if kind == "bomb" else spec["radius"],
                    "life": spec["life"],
                    "age": 0,
                })
                match["next_projectile_id"] += 1
                player["cooldown_until"] = now + spec["cooldown"]
                return True
            if action == "start":
                if (
                    match["status"] != "waiting"
                    or len(match["players"]) < MIN_PLAYERS
                ):
                    return False
                start_match()
                match["tickAt"] = time.time()
                return True
            if action == "rematch":
                if match.get("status") != "finished":
                    return False
                player["rematch"] = True
                if len(match["players"]) >= MIN_PLAYERS and all(item["rematch"] for item in match["players"].values()):
                    start_match()
                    match["tickAt"] = time.time()
                return True
            return False

        state = mutate_room_state(room_code, action_operation)
        if not state:
            return room_response_error("That private room does not exist.", 404)
        if action == "dash" and not dash_result["dashed"]:
            return room_response_error("Dodge is recharging or unavailable.", 409)
        updated_room = reference.get() or state
        return jsonify(room_response_state(updated_room, user))
    except (FirebaseError, RequestException, FirebaseConfigurationError):
        app.logger.exception("Could not synchronize a Firebase private room.")
        return room_response_error("Private room is temporarily unavailable.", 503)


@app.route("/auth", methods=["POST"])
def authenticate():
    mode = request.form.get("mode", "login")
    name = request.form.get("name", "").strip()
    email = request.form.get("email", "").strip().lower()
    password = request.form.get("password", "")

    if not firebase_configured():
        flash("Firebase is not configured. Follow FIREBASE_SETUP.md before signing in.")
        return redirect(url_for("home"))
    if not email or len(email) > 254 or "@" not in email or len(password) > 256:
        flash("Enter a valid email address and password.")
        return redirect(url_for("home"))

    if mode == "signup" and (not 2 <= len(name) <= 20 or len(password) < 8):
        flash("Choose a name (2–20 characters) and a password with at least 8 characters.")
        return redirect(url_for("home"))
    if mode not in ("signup", "login"):
        flash("Choose sign in or create account.")
        return redirect(url_for("home"))

    try:
        firebase_app = get_firebase_app()
        if mode == "signup":
            user_payload = firebase_auth_request(
                "signUp",
                {"email": email, "password": password},
            )
            user_id = user_payload["localId"]
            id_token = user_payload["idToken"]
            firebase_auth.update_user(user_id, display_name=name, app=firebase_app)
            player_name = save_player_profile(user_id, name, is_new=True)
        else:
            user_payload = firebase_auth_request(
                "signInWithPassword",
                {"email": email, "password": password},
            )
            user_id = user_payload["localId"]
            id_token = user_payload["idToken"]
            firebase_user = firebase_auth.get_user(user_id, app=firebase_app)
            player_name = save_player_profile(
                user_id,
                firebase_user.display_name or email.split("@", 1)[0],
            )
        return make_authenticated_response(id_token, player_name)
    except FirebaseAuthError as error:
        flash(str(error))
    except (FirebaseConfigurationError, FirebaseUnavailableError) as error:
        flash(str(error))
    except firebase_auth.ConfigurationNotFoundError:
        flash("Enable Email/Password under Firebase Console → Authentication → Sign-in method.")
    except OAuthError:
        app.logger.exception("Google Cloud rejected the Vercel OIDC token.")
        flash(
            "Google Cloud rejected the Vercel OIDC token. Check the Workload Identity "
            "Provider issuer and allowed audience in FIREBASE_SETUP.md."
        )
    except (FirebaseError, RequestException):
        app.logger.exception("Firebase request failed during authentication.")
        flash("Firebase is temporarily unavailable. Try again shortly.")
    return redirect(url_for("home"))


@app.route("/logout", methods=["POST"])
def logout():
    session.clear()
    response = redirect(url_for("home"))
    response.delete_cookie(
        "__session",
        path="/",
        secure=app.config["SESSION_COOKIE_SECURE"],
        httponly=True,
        samesite="Lax",
    )
    return response


@socketio.on("connect")
def on_connect(auth=None):
    if auth is not None and not isinstance(auth, dict):
        return False
    user = current_user()
    if user is None:
        return False

    connection_id = secrets.token_urlsafe(16)

    def add_player():
        if (
            user["id"] in match["players"]
            or len(match["players"]) >= 3
            or match["status"] != "waiting"
        ):
            return False

        occupied_slots = {player["slot"] for player in match["players"].values()}
        slot = next(index for index in range(3) if index not in occupied_slots)
        match["players"][user["id"]] = {
            "id": user["id"],
            "user_id": user["id"],
            "connection_id": connection_id,
            "name": user["name"],
            "slot": slot,
            "x": 160 + slot * 340,
            "y": FLOOR_Y,
            "vx": 0,
            "vy": 0,
            "facing": 1 if slot == 0 else -1,
            "health": 100,
            "alive": True,
            "on_ground": True,
            "rematch": False,
            "input": {"left": False, "right": False, "jump": False},
            "cooldown_until": 0,
            "dash_ready_at": 0,
            "invulnerable_until": 0,
        }
        if len(match["players"]) == 3:
            start_match()
        return True

    state = mutate_match_state(add_player)
    player = state.get("players", {}).get(user["id"], {})
    if player.get("connection_id") != connection_id:
        return False

    socket_players[request.sid] = {"user_id": user["id"], "connection_id": connection_id}
    start_instance_tasks()
    emit("joined", {"player_id": user["id"]})
    socketio.emit("game_state", public_state(state))
    return True


@socketio.on("start_match")
def on_start_match():
    connection = socket_players.get(request.sid)
    if connection is None:
        return

    def start_when_ready():
        player = match["players"].get(connection["user_id"])
        if (
            player is None
            or player.get("connection_id") != connection["connection_id"]
            or match["status"] != "waiting"
            or len(match["players"]) < MIN_PLAYERS
        ):
            return False
        start_match()
        return True

    state = mutate_match_state(start_when_ready)
    socketio.emit("game_state", public_state(state))


@socketio.on("request_state")
def on_request_state():
    if request.sid not in socket_players:
        return
    state = match_reference().get()
    if not isinstance(state, dict) or not isinstance(state.get("players"), dict):
        state = copy.deepcopy(INITIAL_MATCH)
    emit("game_state", public_state(state))


@socketio.on("disconnect")
def on_disconnect(reason=None):
    if reason:
        app.logger.debug("Socket disconnected: %s", reason)
    connection = socket_players.pop(request.sid, None)
    if connection is None:
        return

    def remove_player():
        player = match["players"].get(connection["user_id"])
        if player is None or player.get("connection_id") != connection["connection_id"]:
            return False
        match["players"].pop(connection["user_id"])
        match["status"] = "waiting"
        match["winner"] = None
        match["projectiles"].clear()
        match["explosions"].clear()
        reset_players()
        return True

    state = mutate_match_state(remove_player)
    socketio.emit("game_state", public_state(state))


@socketio.on("player_input")
def on_player_input(data):
    connection = socket_players.get(request.sid)
    if connection is None or not isinstance(data, dict):
        return

    def set_input():
        player = match["players"].get(connection["user_id"])
        if (
            player is None
            or player.get("connection_id") != connection["connection_id"]
            or match["status"] != "playing"
            or not player["alive"]
        ):
            return False
        for key in ("left", "right", "jump"):
            player["input"][key] = data.get(key) is True
        return True

    mutate_match_state(set_input)


@socketio.on("attack")
def on_attack(data):
    connection = socket_players.get(request.sid)
    kind = data.get("kind") if isinstance(data, dict) else None
    if connection is None or kind not in AMMUNITION:
        return

    def add_projectile():
        player = match["players"].get(connection["user_id"])
        now = time.time()
        if (
            player is None
            or player.get("connection_id") != connection["connection_id"]
            or match["status"] != "playing"
            or not player["alive"]
            or now < player["cooldown_until"]
        ):
            return False

        spec = AMMUNITION[kind]
        facing = player["facing"]
        match["projectiles"].append(
            {
                "id": match["next_projectile_id"],
                "owner": player["id"],
                "kind": kind,
                "x": player["x"] + facing * 25,
                "y": player["y"] - 29,
                "vx": facing * spec["speed"],
                "vy": -5 if kind == "bomb" else -1 if kind == "snowball" else 0,
                "damage": spec["damage"],
                "radius": 8 if kind == "bomb" else spec["radius"],
                "life": spec["life"],
                "age": 0,
            }
        )
        match["next_projectile_id"] += 1
        player["cooldown_until"] = now + spec["cooldown"]
        return True

    mutate_match_state(add_projectile)


@socketio.on("dash")
def on_dash():
    connection = socket_players.get(request.sid)
    if connection is None:
        return False
    result = {"dashed": False}

    def perform_dash():
        player = match["players"].get(connection["user_id"])
        if (
            player is None
            or player.get("connection_id") != connection["connection_id"]
            or match["status"] != "playing"
        ):
            return False
        result["dashed"] = dash_player(player)
        return result["dashed"]

    state = mutate_match_state(perform_dash)
    socketio.emit("game_state", public_state(state))
    return result["dashed"]


@socketio.on("rematch")
def on_rematch():
    connection = socket_players.get(request.sid)
    if connection is None:
        return

    def set_rematch():
        player = match["players"].get(connection["user_id"])
        if (
            player is None
            or player.get("connection_id") != connection["connection_id"]
            or match["status"] != "finished"
        ):
            return False
        player["rematch"] = True
        if len(match["players"]) >= MIN_PLAYERS and all(item["rematch"] for item in match["players"].values()):
            start_match()
        return True

    state = mutate_match_state(set_rematch)
    socketio.emit("game_state", public_state(state))


if __name__ == "__main__":
    socketio.run(
        app,
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "5000")),
        debug=os.environ.get("FLASK_DEBUG") == "1",
        use_reloader=False,
        allow_unsafe_werkzeug=True,
    )
