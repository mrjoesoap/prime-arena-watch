# Prime Arena Watch

Checks https://www.primearenaholdings.com/ once a day (evening, Dublin time) and emails Mark about any change.
No change = no email.

## The pieces

| File | What it is |
|---|---|
| `scan.mjs` | The scanner. Downloads every page listed in the site's sitemaps, turns each into plain text, saves it in `state/`, and uses git to work out what changed. Writes `report.md`. No installs needed (plain Node). |
| `health.mjs` | The run log. Records whether each run's scan worked in `health.json` and decides when a problem, "working again" or monthly "still running" email is due. |
| `INSTRUCTIONS.md` | What the scheduled cloud agent does each run: scan (with retries), record the run, write and send the email, save the new state. Change the email style here. |
| `state/` | The "memory": the last good scan of every page. Saved to git (branch `claude/state`) after each run so the next run can compare. |
| `health.json` | Lives on the `claude/state` branch only: when the last good scan was, how many runs in a row have failed, recent run history. |
| `report.md` | Created by each scan, thrown away afterwards (not saved to git). |
| `test/` | Offline tests: `node --test test/run-tests.mjs` |

## What emails to expect

- **Changes found:** one email listing every change, with exact old and new wording.
- **Nothing changed:** no email.
- **Scan blocked or failed:** the agent retries twice over about 30 minutes. If it still fails, nothing is sent the
  first time (a one-off block is common and nothing is lost - the next good scan compares against the last good copy).
  From the second failed run in a row, a "scan problem" email is sent each run until it works again, followed by a
  short "working again" note.
- **First good scan of each month:** a one-line "still running" note with the last 30 days' success rate.

## Try it by hand

```powershell
node scan.mjs
node --test test/run-tests.mjs
```

- First ever run creates the baseline (`state/`) and says so.
- Later runs print "No changes" or a full report. (A local run compares against the last *committed* state.)

## Schedule

Set in the scheduled task as `CRON_TZ=Europe/Dublin 0 20 * * *`, so it follows Irish summer and winter time on its own.

## Known limits

- It can only see what is public and in the sitemap (no drafts, no password-protected pages, no unlisted pages).
- Images used as CSS backgrounds are only noticed if they are named in the page's own markup; pixel changes to an
  image that keeps the same file name are not detected.
- A daily scan can miss something that is published and removed again within the same day.
- The forms' hidden anti-spam "decoy" field (WPForms honeypot) is ignored on purpose: its label is random words that
  change on every page load. If WPForms changes how it hides that field, the form pages may start showing shuffled
  words as changes again - the fix belongs in `stripFormHoneypots()` in `scan.mjs`.
- The site's host (SiteGround) sometimes shows cloud servers a captcha. The scanner identifies itself honestly and
  never tries to get around it; it just waits and tries again later.
