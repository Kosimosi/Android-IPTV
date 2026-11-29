# RetroTV Cloudflare playlist API

## Architecture
- Private R2 bucket `retrotv-playlists`, object key `playlist.m3u`.
- D1 database stores account password hashes and up to three active device registrations per account.
- Worker issues 15-minute HMAC-signed bearer tokens. The signing secret remains in Worker secrets and is never shipped in the APK.
- The Android app must call `/auth/register` or `/auth/login`, refresh tokens at `/auth/refresh`, and call `/playlist` with the bearer token.
- `GET /devices` lists active devices. `DELETE /devices/{deviceId}` revokes another device. The current device cannot remove itself.

## Cloudflare setup
1. Create a D1 database named `retrotv-auth`.
2. In the Worker, add a D1 binding named `DB` to that database. Keep the existing R2 binding named `PLAYLISTS`.
3. Run `schema.sql` in the D1 console. If the database was already initialized before this update, also run `migrations/0002_enforce_device_limit.sql`.
4. Add Worker secret `TOKEN_SIGNING_SECRET` with a long random value (at least 32 random bytes).
5. Deploy `src/index.js` as the Worker code.
6. Remove the old `PLAYLIST_API_KEY` Worker secret after the new Worker is deployed and verified; it is no longer used.

## API
- `POST /auth/register`: JSON `{email,password,deviceId,deviceName}`; creates account and first device.
- `POST /auth/login`: same JSON; signs in and registers this device if fewer than three are active.
- `POST /auth/refresh`: Authorization Bearer token; returns a fresh 15-minute token.
- `GET /devices`: Authorization Bearer token; lists active devices.
- `DELETE /devices/{deviceId}`: Authorization Bearer token; revokes another device on the same account.
- `GET /playlist`: Authorization Bearer token; streams the private R2 object.

Password requirements: 10–128 characters. The Worker stores PBKDF2-SHA-256 hashes, not plaintext passwords.

## Important
This Worker source is the server component only. The Android client still needs its registration/sign-in screen, secure token storage, refresh handling, and device-management UI before the app can use this API. Do not put `TOKEN_SIGNING_SECRET` or the old shared API key in the APK. The playlist URLs inside the authorized M3U remain extractable by a determined user during playback.
