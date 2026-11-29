# Prime Arena Watch

Checks https://www.primearenaholdings.com/ twice a day (7am and 7pm Dublin time) and emails Mark about any change.
No change = no email.

## The pieces

| File | What it is |
|---|---|
| `scan.mjs` | The scanner. Downloads every page listed in the site's sitemaps, turns each into plain text, saves it in `state/`, and uses git to work out what changed. Writes `report.md`. No installs needed (plain Node). |
| `INSTRUCTIONS.md` | What the scheduled cloud agent does each run: scan, write the email, send it, save the new state. Change the email style here. |
| `state/` | The "memory": the last scan of every page. It is saved to git after each run so the next run can compare. |
| `report.md` | Created by each scan, thrown away afterwards (not saved to git). |

## Try it by hand

```powershell
node scan.mjs
```

- First ever run creates the baseline (`state/`) and says so.
- Later runs print "No changes" or a full report. (A local run compares against the last *committed* state.)

## Daylight saving

The cloud scheduler only understands UTC. Dublin is UTC+0 in winter and UTC+1 in summer, so the schedule has to be
moved twice a year:

| From | 7am Dublin | 7pm Dublin |
|---|---|---|
| now - Sun 28 Mar 2027 (winter) | 07:00 UTC (`0 7 * * *`) | 19:00 UTC (`0 19 * * *`) |
| 28 Mar 2027 - Sun 31 Oct 2027 (summer) | 06:00 UTC (`0 6 * * *`) | 18:00 UTC (`0 18 * * *`) |

## Known limits

- It can only see what is public and in the sitemap (no drafts, no password-protected pages, no unlisted pages).
- Images used as CSS backgrounds are only noticed if they are named in the page's own markup; pixel changes to an
  image that keeps the same file name are not detected.
- Twice-daily scans can miss something that is published and removed again in between.
