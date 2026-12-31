# Teamwork Athlete Dashboard

Open `index.html` in any browser. The eight athletes in it are made up.

**Never commit real athlete data here. This repository is public.** The weekly sync refuses to use a data folder inside it.

## Screens

| Button | What it does |
|---|---|
| Testing day | One athlete, or **Enter a whole group** for everyone in the current filter. Both use the same outlier check. |
| Conditioning | Live heart rate from one Bluetooth strap, or typed from a watch. Three tests, compared only with the same test at the same pace, and a training timer for intervals and HICT. See [CONDITIONING.md](CONDITIONING.md). |
| Team view | New bests, rankings and a sortable table. Follows the search, group and coach filters. |
| Plan today's group | In Team view. Tick who is here and get 3 versions of each move, weights and last-block stations. |
| Parent report | One page per athlete. **All in this filter** prints a stack. |
| Gym TV | Full screen, changes every 14 seconds. Click or use the arrow keys to move, Escape to leave. |

Gym TV shows first name, last initial, results, sport and streaks. It never shows flags, bodyweight, recovery, missed sessions or notes.

## On each profile

- **Jump check** compares the latest force plate day with the athlete's own normal: height, and how they got it. Coaches get a flag only when it is 3 days old or less. Why and how: [JUMP_FATIGUE.md](JUMP_FATIGUE.md).
- **My goal** is one goal the athlete picks with a coach. It also prints on the parent report. A goal typed on screen stays on that device. For every device, use `pick_test`, `pick_target`, `pick_by` and `pick_why` in `athletes.csv`.
- **Since you started** compares the first result of each test with the latest one, not the best. The parent report shows up to four gains the three wins do not already cover.
- **Before vs since an injury** sits behind the coach-only button. It compares the best result in the year before with the latest one after. The 90% line is `returnPct` in `CONFIG`. It is a starting point, not a medical clearance.
- **Body check** lets an athlete tap where it is sore (once) or painful (twice). Marks stay on that device, and coaches read them behind the coach-only button. The flag never names the body part. Download or clear them under Data.
- **Check-ins** are three short forms: today (30 seconds), my week (2 minutes) and end of block (what they loved, what they did not, what they feel is helping). Press Check-in at the top for a list of names on the gym tablet. Answers sit behind the coach-only button, never on the parent report or gym TV. Under 13 needs a parent's OK first. How to collect them at home, and why each question is there: [CHECKINS.md](CHECKINS.md).
- **My plan** shows the athlete's level on power, squat and hinge, a first weight, what earns the next level, and a last block that fits their goal. Coaches sign off levels behind the coach-only button. Rules and sources: [PLAN.md](PLAN.md).
- **Sport profile** shows the 4 to 6 tests that matter for that sport and position. From 14 to 29 it can be a radar chart (first test to goal). From 16 it can also compare with athletes of the same sex and level, once 30 have tested. Everyone else gets bars. Dance, gymnastics, skating and distance never show bodyweight or strength for size.
- **From home** is a 2 minute form for parents of athletes under 18 or still in high school: sleep, phones, protein, sweets, confidence and changes they notice. Coaches only, with words to use that never give the parent away, and an update to send back. See [PARENTS.md](PARENTS.md).
- **Due for a retest** is in Team view: 8 weeks or more since the last jump, 10-yard sprint or squat. Change `retestDays` or `retestTests` in `CONFIG`.
- **Growth notes** sit behind the coach-only button: height gained, a heads-up above 7.2 cm (2.8 in) a year, and weight changes of 5% or more. They are never flags. Measure standing height every 3 months.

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

**Easy way.** Double-click `Weekly Sync (Mac).command` or `Weekly Sync (Windows).bat`. The first time, it makes the folder and opens the inbox. After that, it updates and opens the dashboard. On a Mac, the first time, right-click it and choose Open.

**Or type it:**

```
python3 sync/teamwork_sync.py --init     # once: makes ~/teamwork-data
python3 sync/teamwork_sync.py            # every week
```

1. Build the roster. Drop a ZenPlanner people export in the inbox and run with `--add-members` (the double-click files do this). It adds members aged 10 to 23 and fills blank cells. It never changes a filled-in cell, and it keeps a backup. To drop someone, set `active` to `no`. If you delete the row, the next run adds them back. Or fill in `~/teamwork-data/athletes.csv` by hand. Separate aliases and groups with `;`.
2. Drop exports in `~/teamwork-data/inbox`. File names do not matter; columns are recognised.
3. Run it. Open `out/dashboard.html`, then read `out/review.csv`.

| Source | How it gets in |
|---|---|
| Hawkin | Automatic when `HAWKIN_REFRESH_TOKEN` is set as an environment variable. A CSV export also works. |
| TeamBuildr | Raw data, Max and Questionnaire report CSVs. No public API, so a person or a scheduled FTP export drops the files. |
| ZenPlanner people | Name, birth date, bar code, status, signup date, waiver, groups and instructor. Medical, contact and family columns are ignored, but they stay in the export file, so delete it from the inbox once it is read. |
| ZenPlanner attendance | Attendance report CSV: attended, missed (reserved, never came) or excused (canceled). |
| Sprints, broad jump, OVR standing vertical (`standvert`), weight, lean mass | `inbox/tests.csv`, or Testing day, then Data, then Download results. |

- `teamwork.db` is SQLite with clean `athletes`, `results` and `attendance` tables. Running twice adds no duplicates.
- Names match on exact name, a listed alias or ZenPlanner ID. The rest wait in `review.csv`. Add an alias and past rows fill in on the next run.
- Sprints count as electronic gates unless `timing` says `hand`.
- Weight and lean mass show only for athletes with `yes` under `body_opt_in`. The force plates still record weight for the strength math, and it is stored in the data files, so keep that folder private.
- **Grades and groups update themselves.** Enter the high school `grad_year` once. Grade and age group move up every July 1 (Youth to 5th, Middle School 6 to 8, High School 9 to 12, then College). Without `grad_year`, the grade is estimated from the birthday and shown as "About". `out/age_groups.csv` lists who to move in Hawkin, newest moves first. `out/sports.csv` counts athletes per sport, with no names.
- **Teams:** `school_teams` and `club_teams`, separated with `;`. `sport` is the main sport and picks the benchmarks.
- **Injuries and surgeries:** one row each in `injuries.csv`, next to `athletes.csv`. Blank status counts as active. Write only what a coach needs to train the athlete.
- **Two pages.** `out/dashboard.html` is for coaches. `out/dashboard-shared.html` is for the gym TV or a shared tablet: injuries, coach notes, lean mass and weight goals are removed from the file. Neither page has a password, so do not send either one out.
- If Hawkin fails, the run says so and keeps the old data.
- ZenPlanner does not export sex, so fill that column in. Without it, that athlete gets no percentiles. Group comes from age until you change it.
- Membership status comes from the roster file.

**Every Sunday at 7:40 pm** (Mac or Linux, `crontab -e`; the computer must be on):

```
40 19 * * 0 . $HOME/.teamwork-env && python3 /path/to/athlete-dashboard/sync/teamwork_sync.py >> $HOME/teamwork-data/sync.log 2>&1
```

Put `export HAWKIN_REFRESH_TOKEN=...` in `~/.teamwork-env` and run `chmod 600 ~/.teamwork-env`. On Windows use Task Scheduler.

## Moving to the Teamwork Hub

The sync also writes `hub_metrics.csv` (one row per number) and `hub_attendance.csv`. Estimated max (Epley), left/right difference and attendance use the Hub's own formulas, so numbers should not shift. The Hub import itself has not been tried yet.

## Tests

```
node tests/checklist.js                  # acceptance checks and extras, needs Playwright
node tests/checklist.js shots a          # or run parts a, b and c side by side to finish sooner
python3 -m unittest discover -s tests    # weekly sync
```

Benchmarks and sources: [BENCHMARKS.md](BENCHMARKS.md)
