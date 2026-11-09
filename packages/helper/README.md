# tidepost-helper

Answers the **Suggest** button of your [tidepost](https://github.com/trebeljahr/tidepost) with an AI command-line tool you are already signed in to. By default that is Claude Code (`claude -p`), so suggestions run on your own subscription and your photos go only to the model you chose.

```bash
npx tidepost-helper https://posts.example.com
```

On the first run it shows a code. In tidepost, open Settings → AI → Paired helper, type the code and click **Allow**. The token is saved in `~/.config/tidepost-helper/config.json` (readable only by you).

Options:

- `--cmd "<command>"`: use another CLI. It gets the prompt on stdin, runs in a temporary folder that holds the photos (`photo-1.jpg`, …, also listed in `$TIDEPOST_PHOTOS`), and prints its answer on stdout.
- `--name "<name>"`: the name shown in tidepost.
- `--once`: answer one request, then exit.
- `--forget`: delete the saved token.

The helper's token has only the `suggest` scope. It can take suggestion requests and send back one answer each. It cannot read your other posts, change a caption, approve or publish. The protocol is in tidepost's README under "Paired helpers".
