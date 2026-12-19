import copy
import json
import os
import tempfile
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
        self.clients = []
        self.firebase_app = object()
        self.firebase_data = {"/arena/current": copy.deepcopy(game.INITIAL_MATCH)}
        self.save_player_profile = game.save_player_profile

        self.config_patch = patch.object(game, "firebase_configured", return_value=True)
        self.config_patch.start()
        self.addCleanup(self.config_patch.stop)

        self.firebase_patch = patch.object(game, "get_firebase_app", return_value=self.firebase_app)
        self.firebase_patch.start()
        self.addCleanup(self.firebase_patch.stop)

        self.sync_patch = patch.object(game, "start_instance_tasks")
        self.sync_patch.start()
        self.addCleanup(self.sync_patch.stop)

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
            game.match.update(
                status="waiting",
                players={},
                projectiles=[],
                explosions=[],
                winner=None,
                next_projectile_id=1,
            )

    def tearDown(self):
        for client in self.clients:
            if client.is_connected():
                client.disconnect()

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
            credentials = game.create_vercel_credentials()
        self.assertIn(
            "workloadIdentityPools/vercel-pool/providers/vercel-provider",
            credentials._audience,
        )
        self.assertEqual(credentials._credential_source["format"]["type"], "text")
        self.assertEqual(
            credentials._scopes,
            [
                "https://www.googleapis.com/auth/firebase.database",
                "https://www.googleapis.com/auth/userinfo.email",
                "https://www.googleapis.com/auth/cloud-platform",
            ],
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

    def test_room_join_supports_both_route_formats_and_normalizes_room_code(self):
        browser = self.create_account(0)
        self.firebase_data["/rooms/94FUV"] = {"players": {}, "requests": {}}
        self.firebase_data["/rooms/AB123"] = {"players": {}, "requests": {}}

        path_response = browser.post("/api/room/94fuv")
        body_response = browser.post(
            "/api/room/join",
            json={"roomCode": "  ab123 "},
        )

        self.assertEqual(path_response.status_code, 200)
        self.assertEqual(path_response.json, {"ok": True, "status": "pending", "roomCode": "94FUV"})
        self.assertEqual(body_response.status_code, 200)
        self.assertEqual(body_response.json, {"ok": True, "status": "pending", "roomCode": "AB123"})
        self.assertIn("uid-0", self.firebase_data["/rooms/94FUV"]["requests"])
        self.assertIn("uid-0", self.firebase_data["/rooms/AB123"]["requests"])

    def test_room_join_reports_missing_and_full_rooms(self):
        browser = self.create_account(0)
        missing = browser.post("/api/room/join", json={"roomCode": "expired"})
        self.firebase_data["/rooms/FULL1"] = {
            "players": {f"player-{index}": {} for index in range(6)},
            "requests": {},
        }
        full = browser.post("/api/room/FULL1")

        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json, {"error": "Room not found or expired."})
        self.assertEqual(full.status_code, 409)
        self.assertEqual(full.json, {"error": "Room is full."})

    def test_room_join_adds_player_directly_when_auto_accept_is_enabled(self):
        browser = self.create_account(0)
        self.firebase_data["/rooms/AUTO1"] = {
            "autoAccept": True,
            "players": {},
            "requests": {},
        }

        response = browser.post("/api/room/AUTO1")

        self.assertEqual(response.status_code, 200)
        self.assertIn("uid-0", self.firebase_data["/rooms/AUTO1"]["players"])
        self.assertEqual(self.firebase_data["/rooms/AUTO1"]["requests"], {})

    def test_leader_lease_is_exclusive_and_expires(self):
        with patch.object(game, "SERVER_INSTANCE_ID", "first-instance"):
            self.assertTrue(game.renew_leader_lease())
        with patch.object(game, "SERVER_INSTANCE_ID", "second-instance"):
            self.assertFalse(game.renew_leader_lease())
            self.firebase_data["/arena/leader"]["expiresAt"] = 0
            self.assertTrue(game.renew_leader_lease())

    def test_two_accounts_can_start_match_and_late_join_is_rejected(self):
        landing = game.app.test_client().get("/")
        self.assertEqual(landing.status_code, 200)
        self.assertIn(b"Sign in", landing.data)

        browsers = [self.create_account(index) for index in range(3)]
        browsers[0].post("/logout")
        bad_login = browsers[0].post(
            "/auth",
            data={"mode": "login", "email": "rival0@example.com", "password": "wrong-pass"},
            follow_redirects=True,
        )
        self.assertIn(b"Email or password is incorrect", bad_login.data)
        good_login = browsers[0].post(
            "/auth",
            data={"mode": "login", "email": "rival0@example.com", "password": "safe-test-pass"},
        )
        self.assertEqual(good_login.status_code, 302)

        for browser in browsers[:2]:
            self.clients.append(game.socketio.test_client(game.app, flask_test_client=browser))

        self.assertTrue(all(client.is_connected() for client in self.clients))
        self.clients[-1].emit("request_state")
        initial_state = next(
            event["args"][0]
            for event in self.clients[-1].get_received()
            if event["name"] == "game_state"
        )
        self.assertEqual(initial_state["status"], "waiting")
        self.assertEqual(len(initial_state["players"]), 2)
        with game.match_lock:
            self.assertEqual(game.match["status"], "waiting")
            self.assertEqual(len(game.match["players"]), 2)
            self.assertEqual(len(game.match["projectiles"]), 0)

        self.clients[-1].emit("start_match")
        with game.match_lock:
            self.assertEqual(game.match["status"], "playing")
        self.clients[0].emit("attack", {"kind": "bomb"})
        self.assertEqual(
        self.firebase_data["/arena/current"]["projectiles"][0]["kind"],
        "bomb",
        )
        with game.match_lock:
            self.assertEqual(len(game.match["projectiles"]), 1)
            self.assertEqual(game.match["projectiles"][0]["kind"], "bomb")

        late_client = game.socketio.test_client(game.app, flask_test_client=browsers[2])
        self.assertFalse(late_client.is_connected())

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
