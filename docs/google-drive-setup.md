# Setting up Google Drive sync

Vanilla Register syncs through each user's own Google Drive, in a hidden app-data folder only this app can see. It needs one OAuth client id from Google Cloud, set in `index.html`. Until one is set, the Google Drive Sync menu item says sync is not set up.

## 1. Create a Google Cloud project

1. Go to https://console.cloud.google.com/ and sign in with the account that should own the app.
2. Project picker (top bar) → **New project** → name it `Vanilla Register` → **Create**, then select it.

## 2. Turn on the Drive API

**APIs & Services → Library** → search **Google Drive API** → **Enable**.

## 3. Set up the consent screen

**APIs & Services → OAuth consent screen** (shown as **Google Auth Platform** in newer consoles):

1. **App name:** `Vanilla Register`. **User support email** and **developer contact:** your address.
2. **Audience:** External.
3. **Data access / Scopes → Add or remove scopes:** add `https://www.googleapis.com/auth/drive.appdata` ("See, create, and delete its own configuration data in your Google Drive"). It is a non-sensitive scope.
4. While the app is in **Testing**, only the Google accounts listed under **Test users** can connect: add yours. **Publish app** opens it to anyone.

## 4. Create the client id

**APIs & Services → Credentials → Create credentials → OAuth client ID**:

- **Application type:** Web application. **Name:** `Vanilla Register web`.
- **Authorized JavaScript origins:**
  - `https://tersesquirrel.com`
  - `http://localhost:8080` (for testing on your own machine)
- **Authorized redirect URIs:** leave empty.

**Create**, then copy the **Client ID** (it ends in `.apps.googleusercontent.com`). It is not a secret: it is meant to sit in the page.

## 5. Put it in the page

In `index.html`:

```html
<meta name="google-client-id" content="PASTE-CLIENT-ID-HERE">
```

## Limits

- Google only accepts `https://` origins and `localhost`. A LAN address such as `http://192.168.0.15:8080` cannot sign in.
- A browser-only app gets no refresh token. Google's access token lasts about an hour; after that, or on a newly opened page, the status bar shows **Tap to sync** and one tap carries on.
