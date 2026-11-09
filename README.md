# tidepost

Schedule Instagram posts from your own Cloudflare account. No subscription, no third party holding your photos or your Instagram login.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/trebeljahr/tidepost)

- **Plan**: a queue and a month calendar of everything that is scheduled, drafted, published or failed.
- **Prepare**: drop in up to 20 photos, crop each one to 4:5, 1:1 or 1.91:1 in the browser, reorder them and add alt text. tidepost keeps a copy of each photo (1350 px on the short side, enough for a full 1080 px crop in every shape) until the post is published, so you can move a crop or change the shape later without picking the files again. The published JPEG is cut from the full-size photo, scaled with a Lanczos filter in background workers and encoded once, while you crop and write alt text.
- **Check**: see the post as it will look in the feed, and see where it lands on your profile grid among your real posts.
- **Approve**: nothing goes out until you approve it. Any edit after approval removes the approval.
- **Tag people**: tap a photo where someone is and type or pick their username. Each photo of a carousel has its own tags. Suggestions come from the people you tagged or @mentioned before, newest and most frequent first.
- **Avoid repeats**: tidepost warns when a photo looks like one you already queued or posted.
- **Stay within limits**: the caption editor counts characters (2,200), hashtags (30) and @mentions (20) and blocks approval past them.
- **Get suggestions (optional, off by default)**: a review of your caption, alt text from the photos, or a draft. You choose who runs the model: your own Anthropic key, Chrome's on-device model, Ollama on your computer, or a paired helper that uses your Claude Code login. A suggestion appears next to your text and changes nothing until you take it.

One deploy serves one person. There is no sign-up page; you sign in with a passkey.

## What it costs

Nothing on Cloudflare's free plan, and no card is needed. A busy month (60 posts, 300 photos) uses:

| Free-plan limit | tidepost's use |
|---|---|
| Workers: 100,000 requests/day | about 1,500 (one publisher run per minute plus your own clicks); the page itself is free static assets |
| Cron Triggers: 5 per account | 1 |
| D1: 5 million rows read, 100,000 written per day | a few thousand |
| KV: 1,000 writes/day, 1 GB | about 20 writes per post; photos and their originals are deleted right after they are published |

If you hit a free limit, Cloudflare pauses that part until midnight UTC; nothing is billed. tidepost then retries on the next run.

tidepost also sets its own limits, so a leaked API token or a bug cannot fill the account: 500 MB of photos and 200 unpublished posts. Past either, new photos or posts are refused with a clear message; nothing is deleted. Settings → Photo storage shows how much is used, and `GET /api/due` reports it for monitoring. Change the limits with the Worker variables `STORAGE_LIMIT_MB` and `MAX_OPEN_POSTS`. Once a day, the cron deletes photos that no post points to any more.

## Set up

### 1. Deploy

Click **Deploy to Cloudflare** above. Cloudflare copies this repository to your GitHub account, creates the database (D1) and photo store (KV) and deploys the Worker.

The form asks for one secret, `SETUP_CODE`: a long phrase (at least 12 characters) that you type once on your first visit. Keep a copy.

From a terminal instead:

```bash
git clone https://github.com/trebeljahr/tidepost && cd tidepost
pnpm install
npx wrangler login
npx wrangler secret put SETUP_CODE
pnpm run deploy
```

### Use your own domain (optional)

The domain's zone must be in the same Cloudflare account. Then either add it in the dashboard (Workers & Pages → tidepost → Domains → Add domain), or, when you deploy from a terminal, put it in a `.deploy.env` file next to `package.json`:

```bash
echo "TIDEPOST_DOMAIN=posts.example.com" > .deploy.env
pnpm run deploy
```

Register your passkey on the address you will use: a passkey only works on the host name it was created on.

### 2. Sign in

Open your Worker's address (shown after the deploy, `https://tidepost.<your-subdomain>.workers.dev`). Type the setup code, and your device creates a passkey. From then on you sign in with the passkey. Passkeys synced by your password manager (iCloud Keychain, Google Password Manager, 1Password) work on your other devices too; Settings → Passkeys adds more. If you lose every passkey, change `SETUP_CODE` in Cloudflare (Workers & Pages → tidepost → Settings → Variables and Secrets) and register again.

### 3. Connect Instagram

You create your own small Meta app. It only posts to your own account, so Meta does not need to review it. The same steps are in the app under Settings → setup guide.

1. **Make your account professional.** Instagram app: Settings → Account type and tools → Switch to professional account. Creator or Business both work. The account must be public. No Facebook Page is needed.
2. **Create a Meta developer account** at [developers.facebook.com](https://developers.facebook.com/).
3. **Create an app.** My Apps → Create app. Use case: "Manage messaging & content on Instagram". If you don't see it, pick "Other", then app type "Business". Skip the business portfolio.
4. **Open "API setup with Instagram login".**
5. **Add your account.** Under "Generate access tokens", click Add account and log in to Instagram. If Instagram shows a tester invite, accept it (Settings → Apps and websites).
6. **Generate a token**, allow access and copy it.
7. **Paste it into tidepost** under Settings → Instagram.
8. **Skip webhooks and app review.** They are not needed to post to your own account.

The token lasts 60 days. tidepost renews it every day. If tidepost is off for more than 60 days, generate a new token (step 6).

#### Optional: a "Connect Instagram" button instead of pasting tokens

With this, you connect and reconnect from tidepost's Settings without opening Meta's dashboard again.

1. In "API setup with Instagram login", open **Set up Instagram business login** and enter the redirect URL `https://<your tidepost address>/api/instagram/callback`. Settings → Instagram in tidepost shows the exact value.
2. Under **Business login settings**, enter `https://<your tidepost address>/api/instagram/deauthorize` as the deauthorize callback URL and `https://<your tidepost address>/api/instagram/data-deletion` as the data deletion request URL. Removing the app in Instagram then makes tidepost forget your token.
3. Copy the **Instagram app ID** and **Instagram app secret** from the top of the same page into your Worker's secrets (Cloudflare: Workers & Pages → tidepost → Settings → Variables and Secrets), named `IG_APP_ID` and `IG_APP_SECRET`. From a terminal: `npx wrangler secret put IG_APP_ID`, then `npx wrangler secret put IG_APP_SECRET`.
4. Open Settings → Instagram in tidepost and click **Connect Instagram**.

tidepost serves a privacy page at `/privacy/` that you can give Meta if it asks for one.

## How it works

```
your browser ── crop, resize, JPEG, duplicate check (all on your device)
     │
     ▼
tidepost Worker (your Cloudflare account)
  ├─ static UI
  ├─ /api/*            passkey session or API token
  ├─ /media/<id>?sig   signed links that expire after 1 hour, for Meta to fetch photos
  └─ cron every minute publish due posts · renew the token daily · mirror your grid
        │
  D1 (posts, settings) · KV (photos until published)
        │
        ▼
graph.instagram.com (Instagram API with Instagram Login)
```

Publishing takes a few minutes for a carousel: tidepost creates one container per photo, waits until Instagram has processed them, creates the carousel and publishes it. It saves its progress after every step, so a post is never published twice.

A post that is more than 6 hours late (for example after a free-plan pause) goes back to "needs approval" instead of going out at a surprising time.

### Offline

tidepost opens without a connection on a device that has used it before. A service worker keeps the app and the photos you have seen; the browser keeps your last-seen posts and grid in IndexedDB.

Offline you can write new drafts, add photos and edit captions, times and alt text. Photos are cropped and saved as JPEG on the device. These changes wait on the device and upload in order when the connection is back. The top of the page lists what is waiting and what failed.

Each queued edit carries the post version it was made on. If the post changed on the server in the meantime, tidepost does not overwrite it: the edit shows as "Changed elsewhere", and you choose "Apply my edit anyway" or "Keep the server version". Approving and publishing always need a connection.

## Privacy

- The Worker talks only to Instagram's API and Instagram's image servers (for your grid preview). There is no analytics, no telemetry and no update check.
- AI suggestions are off until you pick a provider in Settings → AI, and the choice is saved in that browser only. With your own Anthropic key, the browser sends the caption and photos straight to api.anthropic.com; the key never reaches the Worker. Chrome's on-device model and Ollama run on your own device. A paired helper downloads the photos through links that expire after 1 hour.
- Photos stay in your KV until they are published, then they are deleted.
- `robots.txt` asks search engines to stay away.
- Offline copies (posts, grid, photos you have seen) stay in that browser. Signing out deletes them; changes that have not synced yet stay until they sync or you discard them.

## API

Scripts, helpers and other apps connect the way a TV app signs in: the app asks for access and shows a short code, you open its link, check the code and click Allow, and the app receives its own token. Nobody copies a key. Settings → Connected apps lists them, with Revoke. The protocol is the one under [Paired helpers](#paired-helpers); an app names the scopes it wants in `POST /api/pair/start` (`{"name": "My script", "scopes": ["drafts"]}`), and AI helpers that name none get `suggest`.

Scopes: `read` (see posts), `drafts` (create drafts, add photos, suggest a caption), `suggest` (answer Suggest requests) and `approve` (edit, approve and publish; for an app you host yourself, such as a private dashboard that embeds the tidepost editor). No app can change Instagram settings, passkeys or connected apps.

```bash
curl -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"caption":"Low tide"}' https://tidepost.example.workers.dev/api/posts
curl -H "Authorization: Bearer $TOKEN" -H "content-type: image/jpeg" \
  --data-binary @photo.jpg https://tidepost.example.workers.dev/api/posts/<id>/items
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"suggestion":"…"}' https://tidepost.example.workers.dev/api/posts/<id>/suggestion
```

A suggestion shows up in the editor next to your caption. It is only used if you take it.

People tags are part of `PATCH /api/posts/<id>` (`approve` scope): `{"tags": {"<item id>": [{"username": "ana", "x": 0.4, "y": 0.6}]}}` replaces that photo's tags. `x` and `y` run from 0 to 1, from the photo's top left, as Instagram expects. A photo holds 20 tags at most. Instagram refuses the post if a tagged username does not exist. Collaborators are not supported: Meta offers them only for the Instagram API with Facebook Login.

`GET /api/people` (`read`) lists the usernames this account tagged or @mentioned, ranked by how often and how recently. It reads only tidepost's own data and the captions of your own Instagram posts.

An app or helper that knows who was there (from its own calendar or notes, say) can suggest people: `PUT /api/posts/<id>/people-suggestion` with `{"people": ["ana", {"username": "ben", "itemId": "<item id>", "x": 0.5, "y": 0.4, "reason": "in your calendar"}]}` (`drafts` or `suggest` scope). The editor shows them as chips to place. Nobody is tagged until you tap.

### MCP server

`packages/mcp` is an [MCP](https://modelcontextprotocol.io) server, so an agent such as Claude Code can turn a folder of photos into drafts:

```bash
claude mcp add tidepost -- npx tidepost-mcp https://posts.example.com
# or from a checkout: node packages/mcp/bin/tidepost-mcp.mjs https://posts.example.com
```

It pairs like any other app (`read` and `drafts`), so you click Allow once. It crops each photo to 4:5, 1:1 or 1.91:1, resizes it to 1080 px wide, uploads it as JPEG with its dHash and skips photos tidepost already has. `ingest_folder` makes one draft per subfolder, or follows the grouping the agent passes. It can attach a caption suggestion. It never writes the caption, approves or publishes. Tools and options: [packages/mcp/README.md](packages/mcp/README.md).

## AI suggestions

Settings → AI has one switch with five positions: Off (the default), your Anthropic API key, Chrome's on-device model (shown only where Chrome offers it), Ollama, or a paired helper. The editor then shows a **Suggest** row under the caption with three modes:

- **Review my caption**: small fixes, shown as a word diff against your text.
- **Alt text from the photos**: a proposal under each photo's alt-text field.
- **Draft a caption**: a full draft from the photos and an optional note. You pick this mode yourself; it is never the default.

**Suggest on new photos** (Settings → AI, off by default, one switch for the whole instance) lets a paired helper work without a tap. When a draft gets photos, the Worker waits 8 seconds for more uploads, then queues one alt-text request and, for a draft that never had a caption suggestion, one caption request: a review when the draft has a caption by then, a draft when it has none. The editor shows "Suggesting…" until the answers are in. Drafts from API clients and the MCP server count too.

Rules that hold for every provider:

- A caption suggestion goes into the post's `suggestion` field; alt text appears next to the input. Your caption and alt text change only when you tap **Use this caption** or **Use**.
- Approving stays a separate tap. When the caption you approve is still the suggested text, unedited, the editor says so above the Approve button.
- A helper's token never approves or publishes. Only a token with the opt-in `approve` scope can, and pairing never creates one.

**Anthropic key.** The key stays in the browser's localStorage. Requests go from the browser to api.anthropic.com with the `anthropic-dangerous-direct-browser-access` header; anyone who can use that browser profile can read the key, so create one with a spending limit.

**Chrome on-device.** Uses Chrome's Prompt API (Gemini Nano, Chrome 148 and later on supported hardware). Chrome downloads the model once.

**Ollama.** Run a vision model (for example `ollama pull gemma3`) and allow your tidepost's address: `OLLAMA_ORIGINS=https://posts.example.com ollama serve`.

### Paired helpers

A helper is a program on a computer you control that answers Suggest requests with a model you are signed in to. The reference helper uses Claude Code:

```bash
npx tidepost-helper https://posts.example.com          # or: node packages/helper/bin/tidepost-helper.mjs <url>
npx tidepost-helper https://posts.example.com --cmd 'llm -m gpt-4o'   # any CLI: prompt on stdin, answer on stdout
```

The helper prints a code; type it under Settings → AI → Paired helper and click **Allow**. Anything that speaks these five calls can be a helper (a chat bot, a script on a home server):

| Call | Auth | What it does |
|---|---|---|
| `POST /api/pair/start` `{name}` | none | Returns `{deviceCode, userCode, verifyUrl, expiresIn, interval}`. Show `userCode` to the person; keep `deviceCode` secret. Pairings expire after 10 minutes. |
| `POST /api/pair/poll` `{deviceCode}` | none | `{status:"pending"}` until the person allows the code, then `{status:"allowed", token}` exactly once. 410 when expired or used. |
| `GET /api/suggest/next?wait=25` | `Bearer <token>` | Long-polls up to 25 s. 204 when nothing is waiting; otherwise a job: `{id, postId, mode, caption, note, system, prompt, schema, photos:[{id, altText, url}]}`. Photo URLs expire after 1 hour. |
| `POST /api/suggest/requests/<id>/result` | `Bearer <token>` | Send `{text}` (the model's raw answer, JSON inside is found), `{result:{caption, notes, alt, people}}`, or `{error}`. `people` is optional in every mode: usernames (or `{username, itemId, x, y, reason}`) the helper thinks were there; they become the post's people suggestion. Only the helper that took the job can answer it. |
| `POST /api/suggest/heartbeat` | `Bearer <token>` | Marks the helper online (the long-poll does this too). The UI shows a helper as online for 60 s after its last call. |

Alt text a helper sends is kept per photo (`altSuggestion` on each item) until it is used or dismissed (`PATCH /api/posts/<id>` with `{"dismissAlt": ["<item id>"]}`). Open requests show on the post as `suggesting: [{mode, status}]`. `GET`/`PUT /api/suggest/auto` `{on}` reads and sets the switch above (session or `approve` scope).

The token has only the `suggest` scope: it cannot list posts, write drafts, change captions, tag people, approve or publish. Remove a helper in Settings → AI to revoke it. Requests that no helper takes within an hour, or that a helper takes and does not answer within 5 minutes, are marked failed.

## Develop

```bash
pnpm install
cp .dev.vars.example .dev.vars          # set SETUP_CODE
pnpm run preview                        # build, migrate the local D1, wrangler dev
pnpm test                               # Worker tests run inside workerd with a fake Instagram API
```

Layout:

- `packages/worker`: the Worker (API, passkeys, publisher, token renewal) and D1 migrations
- `packages/ui`: the React UI as a package, so other apps can host it (`TidepostApp`, `setApiBase`)
- `packages/client`: the static Next.js page that hosts the UI
- `packages/shared`: Instagram limits shared by UI and Worker
- `site`: the public project page (static HTML, deployed on its own with `pnpm run site:deploy`; `SITE_DOMAIN` in `.deploy.env` sets its domain). Self-hosters do not need it.
- `packages/helper`: the reference paired helper (`tidepost-helper`), plain Node, no dependencies

## License

[AGPL-3.0-or-later](LICENSE). You can use, change and self-host tidepost freely. If you run a changed version for other people over a network, you must offer them its source code. Settings → About links to this repository. If you change the code, point `SOURCE_URL` in `packages/ui/src/components/settings.tsx` at your copy.
