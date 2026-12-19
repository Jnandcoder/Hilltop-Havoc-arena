# Firebase setup

The app uses Firebase Authentication for email/password accounts and Firebase Realtime Database for player profiles and matches. The shared online arena uses `/arena/current`; private rooms are stored independently at `/rooms/{roomCode}`. Private-room clients poll state and patch only their own player node through authenticated HTTP at `/api/room/{roomCode}`, while room-management actions use transactions. Private rooms do not rely on WebSocket affinity, so they work across stateless Vercel function instances.

## 1. Create and configure a Firebase project

1. In Firebase Console, create or select a project.
2. Enable **Authentication → Sign-in method → Email/Password**. The project currently returns `CONFIGURATION_NOT_FOUND` for Firebase Authentication until this provider is enabled.
3. Create a **Realtime Database** and copy its database URL. The app removes trailing slashes from `FIREBASE_DATABASE_URL` when initializing the Admin SDK.
4. Copy the project ID and Web API key from **Project settings → General**.
5. Create a service-account key from **Project settings → Service accounts**. Save the JSON file outside this repository. Do not commit or send that file.

The app writes these paths:

- `/players/{uid}` — display name and Firebase server timestamps for account creation/sign-in.
- `/arena/current` — shared lobby and game state, transactionally updated by REST requests.
- `/rooms/{roomCode}` — private room state for an invite-only match, including its host, up to six approved players, auto-accept preference, and pending join requests; room codes are five characters.

The browser does not access RTDB directly. The Flask server uses the Admin SDK, so client-side database rules can deny direct access:

```json
{
  "rules": {
    ".read": false,
    ".write": false
  }
}
```

## 2. Configure local settings

Create a `.env` file in the project root using `.env.example` as a template. Fill in the project ID, database URL, Web API key, and the path where you saved the service-account JSON. Keep the service-account file outside this repository. The `.env` file is git-ignored.

The Firebase Web API key is part of the browser app configuration; it is not the Admin private key. Restrict its use in Google Cloud Console to the APIs needed by this app. Never put the service-account private key in `.env`, source code, browser code, or a chat message; only its local file path belongs in `GOOGLE_APPLICATION_CREDENTIALS`.

On Vercel, do **not** upload or store a service-account JSON key. Configure Vercel OIDC federation to Google Cloud using the [Vercel GCP OIDC guide](https://vercel.com/docs/oidc/gcp), grant the resulting service account the Firebase Admin roles this app needs, and add these environment variables to the Vercel project:

- `FIREBASE_PROJECT_ID`
- `FIREBASE_DATABASE_URL`
- `FIREBASE_WEB_API_KEY`
- `GCP_PROJECT_NUMBER`
- `GCP_SERVICE_ACCOUNT_EMAIL`
- `GCP_WORKLOAD_IDENTITY_POOL_ID`
- `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID`
- `SECRET_KEY` (generate a long random value)
- `COOKIE_SECURE=1`

In the Google Cloud OIDC provider, set **Issuer URL** to `https://oidc.vercel.com/<TEAM_SLUG>` (the issuer claim in the Vercel token) and set **Allowed audiences** to `https://vercel.com/<TEAM_SLUG>` (the default Vercel token audience). Replace `<TEAM_SLUG>` with the slug in your Vercel team URL. Do not use `https://vercel.com` as the issuer for a team-scoped token. For example, if the token's `iss` is `https://oidc.vercel.com/example-team`, the provider's Issuer URL must match that exact value. Map `google.subject` to `assertion.sub`. Vercel provides a short-lived OIDC token on requests; the app exchanges it for temporary Google credentials. No long-lived service-account key is sent to Vercel.

Install dependencies and run the app from PowerShell:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

For production behind HTTPS, set `COOKIE_SECURE=1` and provide a stable, randomly generated `SECRET_KEY`.

If Firebase settings are missing, the sign-in page explains what to configure and authentication is disabled; the app does not fall back to SQLite. The app was verified to write and read `/arena/current`; authentication still requires the console step above.

## Existing local accounts

The old SQLite account table is no longer used. Its Werkzeug password hashes cannot be imported directly into Firebase Authentication, so existing account holders must create a Firebase account again. The old `players.sqlite3` file is left untouched as a local backup.

## Hosting note

The authoritative match is stored in RTDB. Vercel function instances share the same state through Firebase transactions, and the browser uses stateless REST polling so players can connect through different instances. Private room guests remain pending until the host approves them, unless the host enables auto-accept. Private rooms support up to six approved players. A solo player can start a test match with two bots.

The website can be installed from a supported browser as a PWA. Offline mode only provides the app shell; sign-in and matches require a network connection.
