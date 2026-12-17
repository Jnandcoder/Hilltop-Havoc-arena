import copy
import os
import json
import math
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
from google.auth import identity_pool
from google.auth.exceptions import DefaultCredentialsError, OAuthError
from requests.exceptions import RequestException


load_dotenv(Path(__file__).resolve().with_name(".env"))

app = Flask(__name__, template_folder=".")
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_SECURE"] = os.environ.get("COOKIE_SECURE") == "1"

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
            "https://www.googleapis.com/auth/cloud-platform",
            "https://www.googleapis.com/auth/firebase.database",
            "https://www.googleapis.com/auth/userinfo.email",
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
                        "databaseURL": FIREBASE_DATABASE_URL.rstrip("/"),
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
INACTIVE_PLAYER_MS = 10_000

match_lock = threading.RLock()
INITIAL_MATCH = {
    "status": "waiting",
    "players": {},
    "projectiles": [],
    "explosions": [],
    "winner": None,
    "host_id": None,
    "next_projectile_id": 1,
    "next_fire_request_id": 1,
    "pending_fire_requests": [],
}
match = copy.deepcopy(INITIAL_MATCH)

AMMUNITION = {
    "snowball": {"speed": 10, "damage": 18, "radius": 9, "life": 2.5, "cooldown": 0.6},
    "bomb": {"speed": 6, "damage": 38, "radius": 85, "life": 1.25, "cooldown": 1.0},
    "rocket": {"speed": 13, "damage": 28, "radius": 7, "life": 1.5, "cooldown": 0.85},
}


def match_reference():
    return db.reference("/arena/current", app=get_firebase_app())


def load_match_state(state):
    normalized = copy.deepcopy(INITIAL_MATCH)
    if isinstance(state, dict) and isinstance(state.get("players"), dict):
        normalized.update(state)
    match.clear()
    match.update(normalized)


def public_state(state=None):
    if state is None:
        with match_lock:
            state = copy.deepcopy(match)
    return {
        "status": state.get("status", "waiting"),
        "winner": state.get("winner"),
        "host_id": state.get("host_id"),
        "revision": state.get("revision", 0),
        "next_projectile_id": state.get("next_projectile_id", 1),
        "fire_requests": copy.deepcopy(state.get("pending_fire_requests", [])),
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
                "is_bot": player.get("is_bot", False),
                "vx": round(player.get("vx", 0), 2),
                "vy": round(player.get("vy", 0), 2),
                "on_ground": player.get("on_ground", False),
                "input": player.get("input", {"left": False, "right": False, "jump": False}),
                "cooldown_until": player.get("cooldown_until", 0),
                "ai_ticks": player.get("ai_ticks", 0),
            }
            for player in sorted(state.get("players", {}).values(), key=lambda item: item["slot"])
        ],
        "projectiles": [
            {
                key: round(value, 1) if isinstance(value, float) else value
                for key, value in item.items()
            }
            for item in state.get("projectiles", [])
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
            revision = current.get("revision", 0) if isinstance(current, dict) else 0
            updated["revision"] = int(revision) + 1
        return updated

    committed = match_reference().transaction(update_state)
    with match_lock:
        load_match_state(committed)
    return committed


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
            ai_ticks=0,
        )


def start_match():
    reset_players()
    match["projectiles"].clear()
    match["explosions"].clear()
    match["pending_fire_requests"] = []
    match["winner"] = None
    match["status"] = "playing"


def cleanup_inactive_players(now_ms):
    stale_ids = [
        player_id
        for player_id, player in match["players"].items()
        if not player.get("is_bot")
        and now_ms - player.get("last_seen", 0) > INACTIVE_PLAYER_MS
    ]
    if not stale_ids:
        return False

    for player_id in stale_ids:
        match["players"].pop(player_id, None)

    if match.get("host_id") in stale_ids:
        humans = [
            player for player in match["players"].values()
            if not player.get("is_bot")
        ]
        match["host_id"] = humans[0]["id"] if humans else None

    if not any(not player.get("is_bot") for player in match["players"].values()):
        match["players"] = {
            player_id: player
            for player_id, player in match["players"].items()
            if not player.get("is_bot")
        }

    match["status"] = "waiting"
    match["winner"] = None
    match["projectiles"].clear()
    match["explosions"].clear()
    match["pending_fire_requests"] = []
    reset_players()
    return True


def create_player(player_id, name, slot, now_ms, is_bot=False):
    return {
        "id": player_id,
        "name": name,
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
        "last_seen": now_ms,
        "is_bot": is_bot,
        "ai_ticks": 0,
    }


def add_user_to_match(user, now_ms):
    if user["id"] in match["players"] or len(match["players"]) >= 3:
        return False
    occupied_slots = {player["slot"] for player in match["players"].values()}
    slot = next(index for index in range(3) if index not in occupied_slots)
    match["players"][user["id"]] = create_player(
        user["id"], user["name"], slot, now_ms
    )
    if match.get("host_id") is None:
        match["host_id"] = user["id"]
    return True


def add_bot_to_match(slot, now_ms):
    bot_id = f"bot-player-{slot}"
    match["players"][bot_id] = create_player(
        bot_id, f"Bot {slot}", slot, now_ms, is_bot=True
    )


def fire_player(player, kind, now_seconds=None):
    now = time.time() if now_seconds is None else now_seconds
    spec = AMMUNITION[kind]
    if not player["alive"] or now < player["cooldown_until"]:
        return False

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


def api_user():
    user = current_user()
    if user is None:
        return None, (jsonify({"error": "Sign in to join the arena."}), 401)
    return user, None


def api_mutate_match(operation):
    try:
        return mutate_match_state(operation), None
    except (FirebaseConfigurationError, FirebaseError, OAuthError, RequestException):
        app.logger.exception("Could not synchronize the arena with Firebase.")
        return None, (jsonify({"error": "The arena is temporarily unavailable."}), 503)


def api_state_response(state, user_id):
    response = jsonify({"player_id": user_id, "state": public_state(state)})
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/join", methods=["POST"])
def api_join():
    user, error = api_user()
    if error:
        return error

    data = request.get_json(silent=True)
    if data is None:
        if request.data:
            return jsonify({"error": "Send a JSON request body."}), 400
        data = {}
    if not isinstance(data, dict) or type(data.get("bots", False)) is not bool:
        return jsonify({"error": "Invalid join request."}), 400

    start_with_bots = data.get("bots", False)
    failure = {}

    def join():
        failure.clear()
        now_ms = int(time.time() * 1000)
        changed = cleanup_inactive_players(now_ms)
        player = match["players"].get(user["id"])
        if player is None:
            if not add_user_to_match(user, now_ms):
                failure["reason"] = "The arena is full."
                return changed
            changed = True
        else:
            player["last_seen"] = now_ms
            changed = True
        if match.get("host_id") is None:
            match["host_id"] = user["id"]
            changed = True

        if start_with_bots:
            bots = [player for player in match["players"].values() if player.get("is_bot")]
            humans = [player for player in match["players"].values() if not player.get("is_bot")]
            if len(bots) == 2 and len(match["players"]) == 3 and len(humans) == 1:
                pass
            elif (
                match["status"] == "waiting"
                and len(match["players"]) == 1
                and len(humans) == 1
                and humans[0]["id"] == user["id"]
            ):
                occupied_slots = {player["slot"] for player in match["players"].values()}
                for slot in range(3):
                    if slot not in occupied_slots:
                        add_bot_to_match(slot, now_ms)
                changed = True
            else:
                failure["reason"] = "Start a bot match while you are the only player waiting."
                return changed

        if match["status"] == "waiting" and len(match["players"]) == 3:
            start_match()
            changed = True
        return changed

    state, error = api_mutate_match(join)
    if error:
        return error
    if user["id"] not in state.get("players", {}):
        return jsonify({"error": failure.get("reason", "Could not join the arena.")}), 409
    if failure.get("reason"):
        return jsonify({"error": failure["reason"]}), 409
    return api_state_response(state, user["id"])


@app.route("/api/input", methods=["POST"])
def api_input():
    user, error = api_user()
    if error:
        return error

    data = request.get_json(silent=True)
    if not isinstance(data, dict) or any(
        type(data.get(key)) is not bool for key in ("left", "right", "jump")
    ):
        return jsonify({"error": "Movement input must include boolean left, right, and jump values."}), 400

    accepted = {"player": False}

    def update_input():
        accepted["player"] = False
        changed = cleanup_inactive_players(int(time.time() * 1000))
        player = match["players"].get(user["id"])
        if player is None:
            return changed
        player["last_seen"] = int(time.time() * 1000)
        if match["status"] == "playing" and player["alive"]:
            player["input"] = {
                key: data[key] for key in ("left", "right", "jump")
            }
        accepted["player"] = True
        return True

    _, error = api_mutate_match(update_input)
    if error:
        return error
    if not accepted["player"]:
        return jsonify({"error": "Join the arena before sending input."}), 409
    return jsonify({"ok": True})


@app.route("/api/fire", methods=["POST"])
def api_fire():
    user, error = api_user()
    if error:
        return error

    data = request.get_json(silent=True)
    kind = data.get("kind") if isinstance(data, dict) else None
    if kind not in AMMUNITION:
        return jsonify({"error": "Choose a valid ammo type."}), 400

    result = {"player": False, "fired": False}

    def fire():
        result.update(player=False, fired=False)
        changed = cleanup_inactive_players(int(time.time() * 1000))
        player = match["players"].get(user["id"])
        if player is None:
            return changed
        player["last_seen"] = int(time.time() * 1000)
        result["player"] = True
        if match["status"] == "playing":
            result["fired"] = fire_player(player, kind)
        return True

    _, error = api_mutate_match(fire)
    if error:
        return error
    if not result["player"]:
        return jsonify({"error": "Join the arena before firing."}), 409
    return jsonify({"ok": True, "fired": result["fired"]})


@app.route("/api/state", methods=["GET"])
def api_state():
    user, error = api_user()
    if error:
        return error

    failure = {}

    def poll_state():
        failure.clear()
        now_ms = int(time.time() * 1000)
        changed = cleanup_inactive_players(now_ms)
        player = match["players"].get(user["id"])
        if player is None:
            if not add_user_to_match(user, now_ms):
                failure["reason"] = "The arena is full."
                return changed
            player = match["players"][user["id"]]
            changed = True
            if match["status"] == "waiting" and len(match["players"]) == 3:
                start_match()
        else:
            player["last_seen"] = now_ms
            changed = True

        return changed

    state, error = api_mutate_match(poll_state)
    if error:
        return error
    if user["id"] not in state.get("players", {}):
        return jsonify({"error": failure.get("reason", "Could not join the arena.")}), 409
    return api_state_response(state, user["id"])


def apply_host_snapshot(snapshot):
    if (
        not isinstance(snapshot, dict)
        or snapshot.get("status") not in ("playing", "finished")
        or not isinstance(snapshot.get("players"), list)
        or not isinstance(snapshot.get("projectiles"), list)
        or not isinstance(snapshot.get("explosions"), list)
        or len(snapshot["projectiles"]) > 100
        or len(snapshot["explosions"]) > 100
    ):
        return False

    incoming_players = {
        item.get("id"): item
        for item in snapshot["players"]
        if isinstance(item, dict)
    }
    if set(incoming_players) != set(match["players"]):
        return False

    numeric_fields = ("x", "y", "vx", "vy", "facing", "health", "cooldown_until", "ai_ticks")
    for player_id, player in match["players"].items():
        incoming = incoming_players[player_id]
        for field in numeric_fields:
            value = incoming.get(field)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                return False
        if (
            not 24 <= incoming["x"] <= WIDTH - 24
            or not 0 <= incoming["health"] <= 100
            or incoming["facing"] not in (-1, 1)
            or incoming["ai_ticks"] < 0
        ):
            return False
        if not isinstance(incoming.get("alive"), bool) or not isinstance(incoming.get("on_ground"), bool):
            return False
        if not isinstance(incoming.get("input"), dict) or any(
            type(incoming["input"].get(key)) is not bool for key in ("left", "right", "jump")
        ):
            return False

    for player_id, player in match["players"].items():
        incoming = incoming_players[player_id]
        for field in numeric_fields + ("alive", "on_ground"):
            player[field] = incoming[field]
        if player.get("is_bot"):
            player["input"] = {
                key: incoming["input"][key] for key in ("left", "right", "jump")
            }

    projectiles = []
    for item in snapshot["projectiles"]:
        if (
            not isinstance(item, dict)
            or item.get("owner") not in match["players"]
            or item.get("kind") not in AMMUNITION
            or isinstance(item.get("id"), bool)
            or not isinstance(item.get("id"), (int, str))
            or any(
                isinstance(item.get(field), bool)
                or not isinstance(item.get(field), (int, float))
                or not math.isfinite(item[field])
                for field in ("x", "y", "vx", "vy", "damage", "radius", "life", "age")
            )
            or item["radius"] <= 0
            or item["life"] < 0
        ):
            return False
        projectiles.append({
            key: item[key]
            for key in ("id", "owner", "kind", "x", "y", "vx", "vy", "damage", "radius", "life", "age")
        })

    explosions = []
    for item in snapshot["explosions"]:
        if (
            not isinstance(item, dict)
            or any(
                isinstance(item.get(field), bool)
                or not isinstance(item.get(field), (int, float))
                or not math.isfinite(item[field])
                for field in ("x", "y", "radius", "life")
            )
            or item["radius"] <= 0
            or item["life"] < 0
        ):
            return False
        explosions.append({key: item[key] for key in ("x", "y", "radius", "life")})

    match["projectiles"] = projectiles
    match["explosions"] = explosions
    match["status"] = snapshot["status"]
    match["winner"] = snapshot.get("winner")
    next_id = snapshot.get("next_projectile_id")
    if isinstance(next_id, int) and not isinstance(next_id, bool) and next_id > 0:
        match["next_projectile_id"] = next_id
    processed_fires = snapshot.get("processed_fire_ids", [])
    if isinstance(processed_fires, list):
        processed = {
            item for item in processed_fires
            if isinstance(item, int) and not isinstance(item, bool)
        }
        match["pending_fire_requests"] = [
            item for item in match.get("pending_fire_requests", [])
            if item.get("id") not in processed
        ]
    return True


@app.route("/api/sync", methods=["POST"])
def api_sync():
    user, error = api_user()
    if error:
        return error

    data = request.get_json(silent=True)
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("input"), dict)
        or any(type(data["input"].get(key)) is not bool for key in ("left", "right", "jump"))
    ):
        return jsonify({"error": "Movement input must include boolean left, right, and jump values."}), 400

    snapshot = data.get("state")
    if snapshot is not None and not isinstance(snapshot, dict):
        return jsonify({"error": "Invalid arena snapshot."}), 400
    fire_kind = data.get("fire")
    if fire_kind is not None and fire_kind not in AMMUNITION:
        return jsonify({"error": "Choose a valid ammo type."}), 400
    result = {"player": False, "host": False, "snapshot": False}
    failure = {}

    def synchronize():
        failure.clear()
        result.update(player=False, host=False, snapshot=False)
        removed_inactive_player = cleanup_inactive_players(int(time.time() * 1000))
        player = match["players"].get(user["id"])
        if player is None:
            failure["reason"] = "Join the arena before synchronizing."
            return changed

        now_ms = int(time.time() * 1000)
        player["last_seen"] = now_ms
        if match["status"] == "playing" and player["alive"]:
            player["input"] = {
                key: data["input"][key] for key in ("left", "right", "jump")
            }
        result["player"] = True
        result["host"] = match.get("host_id") == user["id"]

        if snapshot is not None:
            if not result["host"]:
                failure["reason"] = "Only the arena host can publish match state."
                return True
            snapshot_players = snapshot.get("players")
            snapshot_ids = {
                item.get("id") for item in snapshot_players
                if isinstance(item, dict)
            } if isinstance(snapshot_players, list) else set()
            if (
                removed_inactive_player
                and isinstance(snapshot_players, list)
                and snapshot_ids != set(match["players"])
            ):
                result["snapshot"] = True
            else:
                result["snapshot"] = apply_host_snapshot(snapshot)
            if not result["snapshot"]:
                failure["reason"] = "The host sent an invalid arena snapshot."
                return True
            # Keep the host's newest input, while human opponents' inputs are owned
            # by their own sync requests.
            player["input"] = {
                key: data["input"][key] for key in ("left", "right", "jump")
            }
        if fire_kind is not None and match["status"] == "playing" and player["alive"]:
            match.setdefault("pending_fire_requests", []).append(
                {
                    "id": match.get("next_fire_request_id", 1),
                    "owner": user["id"],
                    "kind": fire_kind,
                }
            )
            match["next_fire_request_id"] = match.get("next_fire_request_id", 1) + 1
        return True

    state, error = api_mutate_match(synchronize)
    if error:
        return error
    if failure.get("reason"):
        status = 403 if "Only the arena host" in failure["reason"] else 400
        return jsonify({"error": failure["reason"]}), status
    if not result["player"]:
        return jsonify({"error": failure.get("reason", "Join the arena before synchronizing.")}), 409

    return api_state_response(state, user["id"])


@app.route("/api/rematch", methods=["POST"])
def api_rematch():
    user, error = api_user()
    if error:
        return error

    accepted = {"player": False}

    def set_rematch():
        accepted["player"] = False
        changed = cleanup_inactive_players(int(time.time() * 1000))
        player = match["players"].get(user["id"])
        if player is None:
            return changed
        player["last_seen"] = int(time.time() * 1000)
        if match["status"] != "finished":
            accepted["player"] = True
            return True
        player["rematch"] = True
        for bot in match["players"].values():
            if bot.get("is_bot"):
                bot["rematch"] = True
        accepted["player"] = True
        if len(match["players"]) == 3 and all(
            item["rematch"] for item in match["players"].values()
        ):
            start_match()
        return True

    state, error = api_mutate_match(set_rematch)
    if error:
        return error
    if not accepted["player"]:
        return jsonify({"error": "Join the arena before requesting a rematch."}), 409
    return api_state_response(state, user["id"])


if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "5000")),
        debug=os.environ.get("FLASK_DEBUG") == "1",
    )
