import copy
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import app as game


class FakeDatabaseReference:
    def __init__(self, store, path):
        self.store = store
        self.path = path

    def get(self):
        return copy.deepcopy(self.store.get(self.path))

    def set(self, value):
        self.store[self.path] = copy.deepcopy(value)

    def update(self, value):
        current = self.store.setdefault(self.path, {})
        current.update(copy.deepcopy(value))

    def transaction(self, update_function):
        current = copy.deepcopy(self.store.get(self.path))
        updated = update_function(current)
        self.store[self.path] = copy.deepcopy(updated)
        return copy.deepcopy(updated)


class OnlineArenaTests(unittest.TestCase):
    def setUp(self):
        self.accounts_by_email = {}
        self.accounts_by_id = {}
        self.firebase_app = object()
        self.firebase_data = {"/arena/current": copy.deepcopy(game.INITIAL_MATCH)}
        self.save_player_profile = game.save_player_profile

        self.config_patch = patch.object(game, "firebase_configured", return_value=True)
        self.config_patch.start()
        self.addCleanup(self.config_patch.stop)

        self.firebase_patch = patch.object(game, "get_firebase_app", return_value=self.firebase_app)
        self.firebase_patch.start()
        self.addCleanup(self.firebase_patch.stop)

        self.database_patch = patch.object(
            game.db,
            "reference",
            side_effect=lambda path, app: FakeDatabaseReference(self.firebase_data, path),
        )
        self.database_patch.start()
        self.addCleanup(self.database_patch.stop)

        self.profile_patch = patch.object(
            game,
            "save_player_profile",
            side_effect=self.save_fake_profile,
        )
        self.profile_patch.start()
        self.addCleanup(self.profile_patch.stop)

        self.auth_request_patch = patch.object(
            game,
            "firebase_auth_request",
            side_effect=self.fake_auth_request,
        )
        self.auth_request_patch.start()
        self.addCleanup(self.auth_request_patch.stop)

        self.update_user_patch = patch.object(
            game.firebase_auth,
            "update_user",
            side_effect=self.update_fake_user,
        )
        self.update_user_patch.start()
        self.addCleanup(self.update_user_patch.stop)

        self.get_user_patch = patch.object(
            game.firebase_auth,
            "get_user",
            side_effect=self.get_fake_user,
        )
        self.get_user_patch.start()
        self.addCleanup(self.get_user_patch.stop)

        self.create_cookie_patch = patch.object(
            game.firebase_auth,
            "create_session_cookie",
            side_effect=lambda token, **_kwargs: token.replace("id-token", "session"),
        )
        self.create_cookie_patch.start()
        self.addCleanup(self.create_cookie_patch.stop)

        self.verify_cookie_patch = patch.object(
            game.firebase_auth,
            "verify_session_cookie",
            side_effect=self.verify_fake_cookie,
        )
        self.verify_cookie_patch.start()
        self.addCleanup(self.verify_cookie_patch.stop)

        with game.match_lock:
            game.match.clear()
            game.match.update(copy.deepcopy(game.INITIAL_MATCH))

    def fake_auth_request(self, operation, payload):
        email = payload["email"]
        if operation == "signUp":
            if email in self.accounts_by_email:
                raise game.FirebaseAuthError("An account with that email already exists. Sign in instead.")
            user_id = f"uid-{len(self.accounts_by_email)}"
            account = {
                "id": user_id,
                "email": email,
                "password": payload["password"],
                "name": email.split("@", 1)[0],
            }
            self.accounts_by_email[email] = account
            self.accounts_by_id[user_id] = account
        else:
            account = self.accounts_by_email.get(email)
            if account is None or account["password"] != payload["password"]:
                raise game.FirebaseAuthError("Email or password is incorrect.")
            user_id = account["id"]
        return {"localId": user_id, "idToken": f"id-token::{user_id}"}

    def save_fake_profile(self, user_id, name, is_new=False):
        self.accounts_by_id[user_id]["name"] = name
        return name

    def update_fake_user(self, user_id, display_name, app=None):
        self.accounts_by_id[user_id]["name"] = display_name
        return SimpleNamespace(uid=user_id, display_name=display_name)

    def get_fake_user(self, user_id, app=None):
        account = self.accounts_by_id[user_id]
        return SimpleNamespace(display_name=account["name"], email=account["email"])

    def verify_fake_cookie(self, session_cookie, check_revoked=False, app=None):
        user_id = session_cookie.split("::", 1)[1]
        return {
            "uid": user_id,
            "email": self.accounts_by_id[user_id]["email"],
        }

    def create_account(self, index):
        browser = game.app.test_client()
        response = browser.post(
            "/auth",
            data={
                "mode": "signup",
                "name": f"Rival{index}",
                "email": f"rival{index}@example.com",
                "password": "safe-test-pass",
            },
        )
        self.assertEqual(response.status_code, 302)
        self.assertIn("HttpOnly", response.headers["Set-Cookie"])
        return browser

    def test_missing_firebase_configuration_is_reported(self):
        with patch.object(game, "firebase_configured", return_value=False):
            page = game.app.test_client().get("/")
            self.assertIn(b"Firebase is not configured yet", page.data)
            response = game.app.test_client().post(
                "/auth",
                data={"mode": "login", "email": "player@example.com", "password": "password"},
                follow_redirects=True,
            )
        self.assertIn(b"Follow FIREBASE_SETUP.md", response.data)

    def test_pwa_files_are_served_with_a_root_scoped_service_worker(self):
        client = game.app.test_client()
        manifest = client.get("/static/manifest.webmanifest")
        worker = client.get("/service-worker.js")
        offline = client.get("/offline.html")

        self.assertEqual(manifest.status_code, 200)
        self.assertEqual(json.loads(manifest.data)["display"], "standalone")
        self.assertEqual(worker.status_code, 200)
        self.assertEqual(worker.headers["Service-Worker-Allowed"], "/")
        self.assertEqual(offline.status_code, 200)
        manifest.close()
        worker.close()
        offline.close()

    def test_unenabled_firebase_auth_provider_shows_setup_guidance(self):
        config_error = game.firebase_auth.ConfigurationNotFoundError("CONFIGURATION_NOT_FOUND")
        with patch.object(game, "firebase_auth_request", side_effect=config_error):
            response = game.app.test_client().post(
                "/auth",
                data={"mode": "login", "email": "player@example.com", "password": "password"},
                follow_redirects=True,
            )
        self.assertIn(b"Enable Email/Password", response.data)

    def test_vercel_oidc_credentials_use_workload_identity_federation(self):
        with patch.dict(
            "os.environ",
            {
                "GCP_PROJECT_NUMBER": "123456789",
                "GCP_SERVICE_ACCOUNT_EMAIL": "vercel@example.iam.gserviceaccount.com",
                "GCP_WORKLOAD_IDENTITY_POOL_ID": "vercel-pool",
                "GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID": "vercel-provider",
            },
        ):
            credentials_instance = SimpleNamespace(
                _audience=(
                    "//iam.googleapis.com/projects/123456789/locations/global/"
                    "workloadIdentityPools/vercel-pool/providers/vercel-provider"
                ),
                _credential_source={"format": {"type": "text"}},
            )
            with patch.object(
                game.identity_pool,
                "Credentials",
                return_value=credentials_instance,
            ) as credentials_factory:
                credentials = game.create_vercel_credentials()
        self.assertIn(
            "workloadIdentityPools/vercel-pool/providers/vercel-provider",
            credentials._audience,
        )
        self.assertEqual(credentials._credential_source["format"]["type"], "text")
        self.assertEqual(
            credentials_factory.call_args.kwargs["scopes"],
            [
                "https://www.googleapis.com/auth/cloud-platform",
                "https://www.googleapis.com/auth/firebase.database",
                "https://www.googleapis.com/auth/userinfo.email",
            ],
        )

    def test_firebase_app_normalizes_database_url_trailing_slash(self):
        self.firebase_patch.stop()
        firebase_app = object()
        with patch.object(game, "_firebase_app", None):
            with patch.object(game, "FIREBASE_DATABASE_URL", "https://example.firebaseio.com/"):
                with patch.object(game, "firebase_configured", return_value=True):
                    with patch.dict(os.environ, {"VERCEL": "1"}):
                        with patch.object(
                            game,
                            "create_vercel_credentials",
                            return_value=object(),
                        ):
                            with patch.object(
                                game.firebase_admin,
                                "initialize_app",
                                return_value=firebase_app,
                            ) as initialize_app:
                                self.assertIs(game.get_firebase_app(), firebase_app)

        self.assertEqual(
            initialize_app.call_args.args[1]["databaseURL"],
            "https://example.firebaseio.com",
        )

    def test_vercel_oidc_exchange_error_shows_provider_setup_guidance(self):
        with patch.object(game, "get_firebase_app", side_effect=game.OAuthError("issuer mismatch")):
            response = game.app.test_client().post(
                "/auth",
                data={
                    "mode": "signup",
                    "name": "Rival",
                    "email": "rival@example.com",
                    "password": "safe-test-pass",
                },
                follow_redirects=True,
            )
        self.assertIn(b"Check the Workload Identity Provider issuer and allowed audience", response.data)

    def test_vercel_oidc_request_token_is_written_to_private_temp_file(self):
        with tempfile.TemporaryDirectory() as directory:
            token_path = Path(directory) / "oidc-token"
            with patch.dict(os.environ, {"VERCEL": "1"}):
                with patch.object(game, "VERCEL_OIDC_TOKEN_PATH", str(token_path)):
                    response = game.app.test_client().get(
                        "/",
                        headers={"x-vercel-oidc-token": "test-token"},
                    )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(token_path.read_text(encoding="utf-8"), "test-token")

    def test_rest_join_input_fire_and_state_share_firebase_match(self):
        browsers = [self.create_account(index) for index in range(4)]
        joined = [
            browser.post("/api/join", json={})
            for browser in browsers[:3]
        ]
        self.assertTrue(all(response.status_code == 200 for response in joined))
        self.assertEqual(joined[-1].json["state"]["status"], "playing")
        self.assertEqual(len(joined[-1].json["state"]["players"]), 3)

        input_response = browsers[0].post(
            "/api/input",
            json={"left": True, "right": False, "jump": True},
        )
        self.assertEqual(input_response.status_code, 200)
        player_id = "uid-0"
        self.assertEqual(
            self.firebase_data["/arena/current"]["players"][player_id]["input"],
            {"left": True, "right": False, "jump": True},
        )

        fire_response = browsers[0].post("/api/fire", json={"kind": "bomb"})
        self.assertEqual(fire_response.status_code, 200)
        self.assertTrue(fire_response.json["fired"])
        self.assertEqual(
            self.firebase_data["/arena/current"]["projectiles"][0]["kind"],
            "bomb",
        )

        previous_y = self.firebase_data["/arena/current"]["players"][player_id]["y"]
        state_response = browsers[0].get("/api/state")
        self.assertEqual(state_response.status_code, 200)
        self.assertEqual(state_response.headers["Cache-Control"], "no-store")
        self.assertEqual(state_response.json["player_id"], player_id)
        self.assertGreater(
            state_response.json["state"]["revision"],
            joined[-1].json["state"]["revision"],
        )
        self.assertEqual(
            self.firebase_data["/arena/current"]["players"][player_id]["y"],
            previous_y,
        )

        full_response = browsers[3].post("/api/join", json={})
        self.assertEqual(full_response.status_code, 409)

    def test_rest_arena_endpoints_require_login_and_validate_input(self):
        client = game.app.test_client()
        self.assertEqual(client.post("/api/join", json={}).status_code, 401)

        browser = self.create_account(0)
        self.assertEqual(browser.post("/api/join", json={}).status_code, 200)
        invalid_input = browser.post(
            "/api/input",
            json={"left": "true", "right": False, "jump": False},
        )
        self.assertEqual(invalid_input.status_code, 400)

    def test_solo_player_can_start_match_with_two_bots(self):
        browser = self.create_account(0)
        self.assertEqual(browser.post("/api/join", json={}).status_code, 200)
        response = browser.post("/api/join", json={"bots": True})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["state"]["status"], "playing")
        players = response.json["state"]["players"]
        self.assertEqual(len(players), 3)
        self.assertEqual(sum(player["is_bot"] for player in players), 2)
        self.assertEqual(self.firebase_data["/arena/current"]["projectiles"], [])

    def test_host_sync_publishes_local_physics_and_queues_remote_fire(self):
        browser = self.create_account(0)
        browser.post("/api/join", json={})
        joined = browser.post("/api/join", json={"bots": True}).json
        snapshot = joined["state"]
        snapshot["players"][0]["x"] += 12

        response = browser.post(
            "/api/sync",
            json={
                "input": {"left": False, "right": True, "jump": False},
                "state": {
                    "status": "playing",
                    "winner": None,
                    "players": snapshot["players"],
                    "projectiles": [],
                    "explosions": [],
                    "next_projectile_id": 1,
                    "processed_fire_ids": [],
                },
                "fire": "rocket",
            },
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.firebase_data["/arena/current"]["players"]["uid-0"]["x"], snapshot["players"][0]["x"])
        self.assertEqual(response.json["state"]["fire_requests"][0]["kind"], "rocket")

        synced_state = response.json["state"]
        acknowledged = browser.post(
            "/api/sync",
            json={
                "input": {"left": False, "right": True, "jump": False},
                "state": {
                    "status": synced_state["status"],
                    "winner": synced_state["winner"],
                    "players": synced_state["players"],
                    "projectiles": synced_state["projectiles"],
                    "explosions": synced_state["explosions"],
                    "next_projectile_id": synced_state["next_projectile_id"],
                    "processed_fire_ids": [1],
                },
            },
        )
        self.assertEqual(acknowledged.status_code, 200)
        self.assertEqual(acknowledged.json["state"]["fire_requests"], [])

    def test_only_host_can_publish_physics_snapshots(self):
        browsers = [self.create_account(index) for index in range(2)]
        joined = [browser.post("/api/join", json={}) for browser in browsers]
        self.assertTrue(all(response.status_code == 200 for response in joined))
        snapshot = joined[-1].json["state"]

        response = browsers[1].post(
            "/api/sync",
            json={
                "input": {"left": False, "right": False, "jump": False},
                "state": {
                    "status": "playing",
                    "players": snapshot["players"],
                    "projectiles": [],
                    "explosions": [],
                },
            },
        )

        self.assertEqual(response.status_code, 403)

    def test_state_poll_removes_players_inactive_for_ten_seconds(self):
        browsers = [self.create_account(index) for index in range(3)]
        for browser in browsers:
            self.assertEqual(browser.post("/api/join", json={}).status_code, 200)

        self.firebase_data["/arena/current"]["players"]["uid-0"]["last_seen"] = (
            int(time.time() * 1000) - game.INACTIVE_PLAYER_MS - 1
        )
        response = browsers[1].get("/api/state")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["state"]["status"], "waiting")
        self.assertEqual(len(response.json["state"]["players"]), 2)
        self.assertNotIn("uid-0", self.firebase_data["/arena/current"]["players"])

    def test_player_profile_and_live_state_use_realtime_database_paths(self):
        profile_ref = Mock()
        profile_ref.get.return_value = None
        with patch.object(game, "get_firebase_app", return_value=self.firebase_app):
            with patch.object(game.db, "reference", return_value=profile_ref) as reference:
                name = self.save_player_profile("firebase-uid", "Hilltopper", is_new=True)
                self.assertEqual(name, "Hilltopper")
                reference.assert_called_with("/players/firebase-uid", app=self.firebase_app)
                self.assertEqual(profile_ref.set.call_args.args[0]["name"], "Hilltopper")

    def test_match_mutations_commit_to_the_shared_firebase_node(self):
        def set_waiting_winner():
            game.match["winner"] = "Shared state"
            return True

        committed = game.mutate_match_state(set_waiting_winner)
        self.assertEqual(committed["winner"], "Shared state")
        self.assertEqual(self.firebase_data["/arena/current"]["winner"], "Shared state")


if __name__ == "__main__":
    unittest.main()
