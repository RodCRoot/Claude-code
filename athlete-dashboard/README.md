# Teamwork Athlete Dashboard

Open `index.html` in any browser. The eight athletes in it are made up.

**Never commit real athlete data here. This repository is public.** The weekly sync refuses to use a data folder inside it.

## Put in real athletes

**Weekly sync (best).** See below. It makes a `dashboard.html` with your athletes already in it.

**By hand.** Copy `index.html` somewhere private, open it in a text editor and replace the entries in `ATHLETES` at the top. Every field is commented.

## Add a test type

Add one line to `TEST_TYPES`, then add results under that key in an athlete's `tests`:

```js
proagility: { name: 'Pro agility (5-10-5)', unit: 's', better: 'low', dec: 2, reviewPct: 8, kind: 'value', range: [3.8, 8] },
```

It shows up in Testing day with the outlier check. To rank it, add a row to `NORMS` and its key to `SPORT_PRIORITIES`. To import it weekly, add its key to `TESTS` in `sync/teamwork_sync.py`.

## Weekly database

Python 3.9 or newer. Nothing else to install.

```
python3 sync/teamwork_sync.py --init     # once: makes ~/teamwork-data
python3 sync/teamwork_sync.py            # every week
```

1. Fill in `~/teamwork-data/athletes.csv`, one row per athlete. Separate aliases and groups with `;`.
2. Drop exports in `~/teamwork-data/inbox`. File names do not matter; columns are recognised.
3. Run it. Open `out/dashboard.html`, then read `out/review.csv`.

| Source | How it gets in |
|---|---|
| Hawkin | Automatic when `HAWKIN_REFRESH_TOKEN` is set as an environment variable. A CSV export also works. |
| TeamBuildr | Raw data, Max and Questionnaire report CSVs. No public API, so a person or a scheduled FTP export drops the files. |
| ZenPlanner | Attendance report CSV: attended, missed (reserved, never came) or excused (canceled). |
| Sprints, broad jump, weight, lean mass | `inbox/tests.csv`, or Testing day, then Data, then Download results. |

- `teamwork.db` is SQLite with clean `athletes`, `results` and `attendance` tables. Running twice adds no duplicates.
- Names match on exact name, a listed alias or ZenPlanner ID. The rest wait in `review.csv`. Add an alias and past rows fill in on the next run.
- If Hawkin fails, the run says so and keeps the old data.
- Membership and waiver come from the roster file, not from ZenPlanner.

**Every Sunday at 7:40 pm** (Mac or Linux, `crontab -e`; the computer must be on):

```
40 19 * * 0 . $HOME/.teamwork-env && python3 /path/to/athlete-dashboard/sync/teamwork_sync.py >> $HOME/teamwork-data/sync.log 2>&1
```

Put `export HAWKIN_REFRESH_TOKEN=...` in `~/.teamwork-env` and run `chmod 600 ~/.teamwork-env`. On Windows use Task Scheduler.

## Moving to the Teamwork Hub

The sync also writes `hub_metrics.csv` (one row per number) and `hub_attendance.csv`. Estimated max (Epley), left/right difference and attendance use the Hub's own formulas, so numbers should not shift. The Hub import itself has not been tried yet.

## Tests

```
node tests/checklist.js                  # six acceptance checks, needs Playwright
python3 -m unittest discover -s tests    # weekly sync
```

Benchmarks and sources: [BENCHMARKS.md](BENCHMARKS.md)
