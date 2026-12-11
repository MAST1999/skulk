# Moving from the `mr-watch` stopgap to `skulk mr`

This is a hand-over note for one session's owner. The stopgap is `~/.local/bin/mr-watch`: a Python script run by the systemd user timer `mr-watch.timer`, with its state in `~/.local/state/mr-watch/`:

| File | Holds |
| --- | --- |
| `allowlist.json` | the MRs to watch, `{ "<repo>": [<iid>, …] }`, every repo under the group `giatec360/resdev` |
| `requested.json` | MRs whose review was requested, `{ "<key>": { "at": …, "reminded": … } }` |
| `pending.json` | events the stopgap found that nobody has cleared yet |

**The migration is done by the owner of the session whose MRs these are.** skulk itself, and whoever maintains skulk, never edits, stops or disables the stopgap or its state: the owner runs both side by side and turns the stopgap off when satisfied. Until then nothing below changes the stopgap.

## 1. Put the daemon on code that knows review watches

`skulk mr watch` refuses to run while the daemon was started from older code (it would misread a review watch). Restart it, then check:

```sh
systemctl --user restart skulk        # macOS: launchctl kickstart -k gui/$(id -u)/dev.kitlangton.skulk
skulk status
```

## 2. Turn the allowlist into refs

```sh
refs=$(jq -r 'to_entries[] | .key as $repo | .value[] | "giatec360/resdev/\($repo)!\(.)"' ~/.local/state/mr-watch/allowlist.json)
echo "$refs"
```

Each line is a ref such as `giatec360/resdev/<repo>!42`. A watch takes at most 25; split a longer list across sessions, or drop merged MRs first.

Look at `requested.json` to see which MRs had a review request recorded (`jq 'keys' ~/.local/state/mr-watch/requested.json`). If any did, add `--remind-after 2h` below. Two differences from the stopgap: the reminder setting covers the whole watch (every MR without an approval), and its clock starts when the MR is registered with skulk, not at the stopgap's recorded request time.

## 3. Start the watch from the owning session

Run this inside the OpenCode session that owns the MRs (so `$OPENCODE_SESSION_ID` is that session), or pass `--session ses_…`:

```sh
skulk mr watch $refs --remind-after 2h \
  --do "Review activity on my MRs: address comments and failed pipelines, and tell me which MRs are ready to merge."
skulk mr status
```

The first check of each MR is a silent baseline: anything the stopgap already reported is not reported again.

## 4. Run both side by side

Leave the timer running for a day or so and compare: each stopgap report should have a matching `skulk mr pending` entry. Two deliberate differences: skulk ignores comments written by the account `glab` is logged in as (pass `--keep-own-comments` to include them), and it reports only finished pipelines.

While both run, acknowledge skulk events with `skulk mr ack --through N`, and acknowledge or clear the stopgap's `pending.json` the way you normally do, so neither keeps re-reporting.

## 5. Turn the stopgap off (owner only)

When skulk's reports match:

```sh
systemctl --user disable --now mr-watch.timer
```

Keep `~/.local/state/mr-watch/` and the script until you are sure; re-enabling the timer (`systemctl --user enable --now mr-watch.timer`) is the rollback. `skulk mr stop` ends the skulk side.