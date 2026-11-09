# tidepost-mcp

An [MCP](https://modelcontextprotocol.io) server for [tidepost](https://github.com/trebeljahr/tidepost). It lets an agent such as Claude Code turn local photos into tidepost drafts and attach caption suggestions.

It never writes a caption, never approves and never publishes. Its token has the scopes `read` and `drafts`, so tidepost would refuse those calls anyway.

## Set up

```bash
claude mcp add tidepost -- npx tidepost-mcp https://posts.example.com
# from a checkout: claude mcp add tidepost -- node /path/to/tidepost/packages/mcp/bin/tidepost-mcp.mjs https://posts.example.com
```

The first tool call answers with a link and a code. Open the link, check that tidepost shows the same code, and click **Allow**. Then ask the agent to call `connect` again. To pair in a terminal instead, run `npx tidepost-mcp https://posts.example.com --pair`.

The token is saved in `~/.config/tidepost-mcp/config.json` with permissions 0600. Revoke it in tidepost under Settings → Connected apps; `--forget` deletes the local copy.

## Tools

| Tool | What it does |
|---|---|
| `connect` | Pairs with tidepost once, or confirms the connection. |
| `list_posts` | Posts with status, caption, suggestion and photo count. Optional `status` filter. |
| `get_post` | One post with its photos and alt texts. |
| `create_draft` | One draft from local photo paths, in order. Optional `aspect`, `alt_texts`, `suggestion`. |
| `add_photos` | Appends photos to an existing draft, cropped to its shape. |
| `suggest_caption` | Sets the suggestion shown next to the caption field. The caption itself does not change. |
| `ingest_folder` | Drafts from a folder: one post per subfolder (default), the whole folder as one post (`group_by: "folder"`), one post per photo (`"each"`), or explicit `groups`. `dry_run` returns the plan only. |

Each photo goes through the same steps as in the tidepost editor:

- EXIF rotation applied, then a center crop to the post's shape: 4:5, 1:1 or 1.91:1. `aspect: "auto"` (the default) picks 1.91:1 when most photos of the post are landscape, otherwise 4:5.
- Resized to at most 1080 px wide and saved as JPEG of at most 8 MB.
- A dHash goes with the upload. Photos that look like one already in tidepost or on the profile are skipped (set `skip_duplicates: false` to add them anyway), so running the same ingest twice adds nothing.
- A copy with the short side at 1440 px goes up as the original, so the crop can still be moved in the editor.

Supported files: JPEG, PNG, WebP, AVIF and TIFF; HEIC where the installed sharp build can read it.
