#!/usr/bin/env python3
"""Teamwork weekly athlete database.  Python 3.9+, nothing to install.

    python3 teamwork_sync.py --init      make the private data folder and templates (once)
    python3 teamwork_sync.py             weekly run
    python3 teamwork_sync.py --add-members   also add new ZenPlanner members to the roster

What a run does
  1. Reads every CSV in the inbox (TeamBuildr, ZenPlanner, Hawkin, typed-in results, athlete check-ins)
     and, when a key is set, pulls new jumps straight from Hawkin Cloud.
  2. Stores raw rows in teamwork.db. Running twice never makes duplicates.
  3. Matches names to your roster. Exact name, listed alias or ZenPlanner ID only. Anything else goes
     to review.csv for a person to sort out. Names are never guessed.
  4. Writes out/dashboard.html (open it), out/athletes.json, two CSVs for the Teamwork Hub,
     and out/sports.csv (head count per sport, no names).

The data folder holds minors' records. It lives outside this code folder and is never uploaded.
"""
import argparse, csv, json, os, re, sqlite3, sys, time, unicodedata, urllib.error, urllib.parse, urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("America/Indiana/Indianapolis")
except Exception:                                   # Windows without tzdata: use the computer's own zone
    TZ = None

HERE = Path(__file__).resolve().parent
KG_LB, N_PER_KG = 2.2046226218, 9.80665

# ---- Things you may need to edit ------------------------------------------------------------------
COACHES = ["Rod", "Seth", "Madde"]
# First match in the ZenPlanner groups wins, so the narrow track events sit before Track, and General Fitness is last.
SPORTS = ["Football", "Volleyball", "Baseball", "Softball", "Basketball", "Soccer", "Cross Country", "Distance", "Throws", "Track", "Swimming", "Wrestling", "Tennis", "Golf", "Lacrosse", "Hockey", "Gymnastics", "Cheer", "Dance", "Rowing",
          "Figure Skating", "Roller Derby", "HYROX", "General Fitness"]
MEMBER_AGES = (10, 23)                              # ZenPlanner members outside these ages are not athletes to track
# Exercise names in TeamBuildr -> dashboard lift. SKIP words keep variations from counting as the main lift.
LIFTS = [("frontsquat", r"\bfront squat"), ("gobletsquat", r"\bgoblet squat"), ("backsquat", r"\b(back|barbell) squat|^squat$"),
         ("trapbar", r"\b(trap|hex) ?bar (dead ?lift|dl)"), ("bench", r"\bbench press|^bench$")]
SKIP = r"incline|decline|dumb|\bdb\b|split|single|\b1 ?arm|close|floor|band|chain|pin|jump|tempo|iso|eccentric|box|pause|partial"
# Hawkin labels, first match wins. Compared without spaces, case or punctuation.
HAWKIN = {
    "height_m": ["Jump Height(m)"], "height_in": ["Jump Height(in)"], "height_cm": ["Jump Height(cm)"],
    "rsimod": ["mRSI", "mRSI(m/s)", "RSI-modified(m/s)", "RSI-modified", "RSImod"],
    "takeoff": ["Time To Takeoff(s)", "Time to Takeoff"],
    "braking": ["Braking Net Impulse(N.s)", "Braking Impulse(N.s)", "Eccentric Braking Impulse(N.s)"],
    "asym": ["L|R Avg. Braking Force(%)", "L|R Braking Impulse Index(%)", "L|R Avg. Propulsive Force(%)", "L|R Propulsive Impulse Index(%)"],
    "depth_m": ["Countermovement Depth(m)"], "depth_cm": ["Countermovement Depth(cm)"], "depth_in": ["Countermovement Depth(in)"],
    "brake_pct": ["Avg. Relative Braking Force(%)", "Avg. Relative Braking Force(%BW)"], "brake_n": ["Avg. Braking Force(N)"], "brake_vel": ["Peak Braking Velocity(m/s)"],
    "bw_lb": ["Body Weight(lb)"], "bw_kg": ["Body Weight(kg)"], "bw_n": ["System Weight(N)", "Body Weight(N)"],
}
CMJ_TYPE_ID = "7nNduHeM5zETPjHxvm7s"
TESTS = {"splits", "sprint10", "sprint25", "sprint40", "vertical", "standvert", "rsimod", "takeoff", "braking", "asym", "broad", "weight", "lean", "height",
         "cod505", "proagility", "medball", "calfraise", "hop105", "clubspeed", "run3015", "erg2k"} | {k for k, _ in LIFTS}
HEART = {"subhr", "hrr60", "dist"}                 # conditioning tests: stay on the coach page, never in the shared page, the tables or the Hub file
TEXT = ("proto", "pace", "units", "hr_from")       # what makes two of them comparable
UNITS = {"sprint10": "s", "sprint25": "s", "sprint40": "s", "vertical": "in", "standvert": "in", "height": "in", "momentum": "kg.m/s", "broad": "in", "rsimod": "m/s", "takeoff": "s", "braking": "N.s", "asym": "%",
         "cod505": "s", "proagility": "s", "calfraise": "reps", "run3015": "km/h", "erg2k": "s"}      # type erg2k in seconds
ROSTER_COLS = ["name", "aliases", "zenplanner_id", "birth_date", "age", "sex", "sport", "position", "school", "grad_year", "school_teams", "club_teams", "groups", "coach", "member_since", "phase", "next_test",
               "goal_40", "goal_10", "goal_25", "goal_vertical", "goal_standing", "goal_broad", "goal_weight", "membership", "waiver", "body_opt_in", "checkin_ok", "pick_test", "pick_target", "pick_by", "pick_why", "level_power", "level_squat", "level_hinge", "focus", "focus_2", "notes", "parent_note", "active"]
INJURY_COLS = ["athlete", "type", "what", "side", "date", "status", "in_training"]      # injuries.csv: type injury or surgery, status active or cleared
GRADE_GROUPS = [("Youth", 5), ("Middle School", 8), ("High School", 12), ("College", 99)]   # last grade in each. Keep the same as CONFIG.gradeGroups
SCHOOL_CUTOFF = (8, 1)                              # must be 5 by this date to start kindergarten. Used only to estimate a missing grad_year
RESULT_COLS = ["athlete_id", "athlete", "date", "test", "value", "weight", "reps", "t10", "t25", "run10", "run25", "start", "timing", "review"]
# Athlete check-ins: key -> (exact question, kind of answer, lowest, highest). The same titles are in make_forms.gs and the dashboard.
# On every 1 to 5 question, 5 is the good end.
CHECKINS = {
    "daily": {
        "sleep": ("How many hours did you sleep last night?", "number", 0, 16), "quality": ("How well did you sleep?", "scale", 1, 5), "energy": ("How is your energy?", "scale", 1, 5),
        "soreness": ("How do your muscles feel?", "scale", 1, 5), "mood": ("How is your mood?", "scale", 1, 5), "stress": ("How stressed do you feel?", "scale", 1, 5),
        "hurt": ("Does anything hurt? Pain, not just sore.", "yesno", 0, 1)},
    "weekly": {
        "sleep": ("On a normal night this week, how many hours did you sleep?", "number", 0, 16), "practices": ("How many team practices did you have?", "number", 0, 20),
        "games": ("How many games, meets, matches or performances?", "number", 0, 20), "hours": ("About how many hours did you train or play in total, counting Teamwork?", "number", 0, 60),
        "effort": ("How hard was your week?", "scale", 0, 10), "rest": ("How many full rest days did you take?", "number", 0, 7), "fuel": ("Did you eat and drink enough to train well?", "scale", 1, 5),
        "recover": ("How recovered do you feel now?", "scale", 1, 5), "fun": ("How much did you enjoy your sport?", "scale", 1, 5), "life": ("How were things outside sport, like school, work, home or friends?", "scale", 1, 5),
        "mood": ("How did you feel overall this week?", "scale", 1, 5), "health": ("Did pain or illness change your training?", "scale", 0, 3),
        "talk": ("Would you like a coach to check in with you?", "yesno", 0, 1), "note": ("Anything you want your coach to know? (optional)", "text", 0, 300)},
    "block": {                                      # end of a training block
        "block": ("Which training block is this? (optional)", "text", 0, 60), "enjoy": ("How much did you enjoy this block?", "scale", 1, 5), "better": ("Is this block making you better?", "scale", 1, 5),
        "level": ("How hard was the training?", "scale", 0, 2), "loved": ("Which exercises did you love?", "text", 0, 300), "hated": ("Which exercises did you not like?", "text", 0, 300),
        "helping": ("Which exercises do you feel are helping you most?", "text", 0, 300), "next": ("What would you like more of next block?", "text", 0, 300)},
    "parent": {                                     # filled in by a parent, for athletes under 18 or still in high school
        "who": ("Your name (parent or guardian)", "text", 0, 60),
        "sleep": ("On a school night, about how many hours do they sleep?", "number", 0, 16),
        "bed": ("How many of the last 7 nights did they get to bed on time?", "number", 0, 7),
        "screens": ("How many of the last 7 nights were they on a phone or screen in bed?", "number", 0, 7),
        "protein": ("How many times a day do they eat protein, like meat, fish, eggs, dairy, tofu or beans?", "number", 0, 10),
        "sweets": ("How often do they have sweets or sugary drinks?", "scale", 0, 3),
        "confidence": ("How is their confidence lately?", "scale", 1, 5),
        "home": ("How are their mood and energy at home?", "scale", 1, 5),
        "progress": ("How much progress have you seen since they started with us?", "scale", 1, 5),
        "change": ("What changes have you noticed, big or small?", "text", 0, 300),
        "help": ("What should we back you up on?", "scale", 0, 5),
        "call": ("Would you like a coach to call you?", "yesno", 0, 1),
        "note": ("Anything else you want us to know? (optional)", "text", 0, 300)}}
CHOICES = {"health": ["No", "It bothered me, but I did it all", "I cut back", "I missed training"], "level": ["Too easy", "About right", "Too hard"],
           "sweets": ["Hardly ever", "A few times a week", "About once a day", "Several times a day"], "help": ["Nothing right now", "Bedtime", "Screens", "Protein and meals", "Sweets and sugary drinks", "Effort or attitude"]}      # 0, 1, 2..., when the words come without the number
FOCUS = ("jump", "speed", "strength", "muscle", "engine", "healthy", "lean")   # same keys as FOCUS in index.html
PARENT_AGE = 18                                     # parent answers are kept for athletes younger than this, and for 18 and 19 year olds still in high school
CHECKIN_AGE = 13                                    # younger than this needs checkin_ok = yes in athletes.csv
# ---------------------------------------------------------------------------------------------------

squash = lambda s: re.sub(r"[^a-z0-9]", "", str(s or "").lower())
today = lambda: datetime.now(TZ).date()
ATHLETE_NAME = "Your athlete's full name"            # the name question on the parent form
ASK = {squash(q[0]): (kind, key) for kind, qs in CHECKINS.items() for key, q in qs.items()}
school_year = lambda d: d.year + (d.month >= 7)     # the year this school year ends; everyone moves up on July 1
def parent_ok(p):
    """Same rule as homeOk in index.html. A graduation year guessed from the birthday does not count."""
    senior = p["age"] < 20 and "gradYear" in p and not p.get("gradEstimated") and grade_group(p["gradYear"])[0] <= 12
    return p["age"] < PARENT_AGE or senior

def grade_group(grad):
    grade = 12 - (grad - school_year(today()))
    return grade, next(g for g, last in GRADE_GROUPS if grade <= last)
plural = lambda n, w: f"{n} {w}{'' if n == 1 else 's'}"

def name_key(s):
    s = str(s or "")
    if s.count(",") == 1:
        last, first = s.split(",")
        s = f"{first} {last}"
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return " ".join(re.sub(r"[^a-z0-9 ]", "", s.replace("-", " ")).split())

def num(v):
    m = re.fullmatch(r"\s*'?\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*[a-z%/]*\s*", str(v if v is not None else "").replace(",", ""), re.I)
    return float(m[1]) if m else None

def day(v):
    v = str(v or "").strip()
    for text in (v, v[:10], v.split(" ")[0]):
        for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%b %d, %Y", "%B %d, %Y"):
            try:
                return datetime.strptime(text, fmt).date().isoformat()
            except ValueError:
                pass
    return None

def stamp(v):
    """Date and time as sortable text. Just the date when there is no time, which sorts before any time that day."""
    v = re.sub(r"\s+(GMT\S*|[A-Z]{3,4})$", "", str(v or "").strip())
    if len(v) > 10:
        try:
            t = datetime.fromisoformat(re.sub(r"[Zz]$", "+00:00", v))
            return (t.astimezone(TZ) if t.tzinfo else t).replace(tzinfo=None).isoformat(timespec="seconds")
        except ValueError:
            pass
        for fmt in (f"{d} {t}" for d in ("%m/%d/%Y", "%Y/%m/%d") for t in ("%H:%M:%S", "%I:%M:%S %p", "%H:%M", "%I:%M %p")):
            try:
                return datetime.strptime(v, fmt).isoformat(timespec="seconds")
            except ValueError:
                pass
    return day(v)

def answer(kind, key, v):
    """One check-in answer as a number, True/False or text. None when it cannot be read or is out of range."""
    _, what, low, top = CHECKINS[kind][key]
    if what == "text":
        return " ".join(re.sub(r"^'(?=[=+@-])", "", v).split())[:top]
    if what == "yesno":
        m = re.match(r"(?:(yes|y|true|1)|no|n|false|0)\b", v, re.I)
        return bool(m[1]) if m else None
    words = [squash(c) for c in CHOICES.get(key, [])]
    if squash(v) in words:
        return words.index(squash(v))
    m = re.fullmatch(r"'?\s*(\d+\.?\d*|\.\d+)(?!\s*min)\D*", v, re.I)      # "4", "4 - Good", "7.5 hours". Not "7-8", "7:30" or "30 min"
    n = float(m[1]) if m else -1
    if not low <= n <= top or (what == "scale" and n != int(n)):
        return None
    return int(n) if n == int(n) else n

def pick(row, *names):
    for n in names:
        if row.get(squash(n)) not in (None, ""):
            return str(row[squash(n)]).strip()
    return ""

def read_csv(path):
    with open(path, newline="", encoding="utf-8-sig", errors="replace") as fh:
        for i, row in enumerate(csv.DictReader(fh), 2):
            yield i, {squash(k): v for k, v in row.items() if k}


class Sync:
    def __init__(self, folder):
        self.dir = Path(folder).expanduser().resolve()
        self.db = sqlite3.connect(self.dir / "teamwork.db")
        self.db.execute("pragma secure_delete=on")                 # removed check-ins are wiped from the file, not just unlisted
        self.db.executescript("""
          create table if not exists raw(source text, key text, person text, person_id text, date text, kind text, data text, primary key(source, key));
          create table if not exists meta(k text primary key, v text);""")
        self.review, self.errors, self.counts, self.unmapped, self.metric_labels = [], [], {}, {}, set()
        self.members, self.guessed = {}, 0

    def put(self, source, key, person, person_id, d, kind, data):
        self.db.execute("insert or replace into raw values(?,?,?,?,?,?,?)", (source, "|".join(map(str, key)), person, person_id or "", d, kind, json.dumps(data)))
        self.counts[source] = self.counts.get(source, 0) + 1

    def flag(self, source, who, d, what, fix):
        self.review.append((source, who, d or "", what, fix))

    # ---------------------------------------------------------------- inbox files
    def inbox(self):
        """Files are recognised by their column headings, so the file name does not matter."""
        for path in sorted((self.dir / "inbox").rglob("*.csv")):
            with open(path, newline="", encoding="utf-8-sig", errors="replace") as fh:
                cols = {squash(c) for c in next(csv.reader(fh), [])}
            reader = (self.checkin_form if "timestamp" in cols and cols & {"yourfullname", squash(ATHLETE_NAME)} and cols & set(ASK) else
                      self.checkin_rows if {"athlete", "date", "kind"} <= cols and "test" not in cols else
                      self.typed if {"athlete", "test", "date"} <= cols else
                      self.hawkin_csv if {"testid", "testtype", "timestamp"} <= cols else
                      self.maxes if {"athlete", "exercise", "max"} <= cols else
                      self.log if {"athlete", "exercise", "reps", "weight"} <= cols else
                      self.questions if {"athlete", "question", "response"} <= cols else
                      self.zen_people if {"firstname", "lastname", "barcode"} <= cols and "att" not in cols else
                      self.zen_grid if {"firstname", "lastname", "att"} <= cols else
                      self.zen_simple if {"name", "date", "status"} <= cols else None)
            if not reader:
                self.flag("inbox", path.name, "", "Column headings not recognised, file skipped", "Export it again, or ask for a new reader to be added")
                continue
            try:
                reader(path)
            except Exception as e:
                self.errors.append(f"{path.name}: {e}")

    def bad_row(self, path, line, who, what):
        self.flag(path.name, who, "", f"Row {line}: {what}", "Fix the row and run again")

    def lift(self, exercise):
        if not re.search(SKIP, exercise, re.I):
            for lift, pattern in LIFTS:
                if re.search(pattern, exercise.strip(), re.I):
                    return lift
        self.unmapped[exercise] = self.unmapped.get(exercise, 0) + 1

    def maxes(self, path):
        for line, r in read_csv(path):
            who, ex, d, v = pick(r, "Athlete"), pick(r, "Exercise"), day(pick(r, "Date")), num(pick(r, "Max"))
            lift = self.lift(ex)
            if not lift:
                continue
            if not d or not v or v <= 0:
                self.bad_row(path, line, who, "date or max is missing or not a number"); continue
            if pick(r, "Unit").lower().startswith("k"):
                v *= KG_LB
            est = bool(re.search(r"est|calc|proj", pick(r, "Type"), re.I))
            self.put("teambuildr_max", (name_key(who), lift, d, est), who, "", d, "lift", {"test": lift, "weight": round(v, 1), "reps": 1, "estimated": est})

    def log(self, path):
        seen = {}
        for line, r in read_csv(path):
            who, ex, d = pick(r, "Athlete"), pick(r, "Exercise"), day(pick(r, "Date"))
            lift, w, reps = self.lift(ex), num(pick(r, "Weight")), num(pick(r, "Reps"))
            if not lift or not w or not reps:                       # other lifts, bodyweight or skipped sets
                continue
            if not d or reps != int(reps) or not 1 <= reps <= 20 or w <= 0:
                self.bad_row(path, line, who, f"cannot use {ex} {pick(r, 'Weight')} x {pick(r, 'Reps')}"); continue
            if pick(r, "Unit").lower().startswith("k"):
                w *= KG_LB
            base = (name_key(who), d, squash(pick(r, "Workout")), squash(ex))
            seen[base] = seen.get(base, 0) + 1
            self.put("teambuildr_log", base + (pick(r, "Set") or f"n{seen[base]}",), who, "", d, "lift", {"test": lift, "weight": round(w, 1), "reps": int(reps)})

    # ---- Check-ins. PRIVACY: most of these athletes are minors. Answers go in the private raw table, out/dashboard.html and
    # out/athletes.json, and nowhere else: not the Hub files, the shared page, the results or athletes tables, review.csv or
    # the screen. Flags may name the question, never the answer.
    def checkin(self, path, line, who, pid, at, kind, given):
        """Keep one filled-in form. Same person, day and kind: the latest one replaces the earlier one whole."""
        given = {k: v for k, v in given.items() if v}
        if not (who or pid or given): return
        if not (who or pid): self.bad_row(path, line, "", "check-in has no name"); return
        if not at: self.bad_row(path, line, who, "check-in date not readable"); return
        if at[:10] > today().isoformat(): self.bad_row(path, line, who, "check-in date is in the future"); return
        if not given: return
        data = {k: answer(kind, k, v) for k, v in given.items()}
        lost = [CHECKINS[kind][k][0] for k, v in data.items() if v is None]
        if lost: self.bad_row(path, line, who, "check-in answer not readable or out of range, left out: " + " / ".join(lost))
        if any(CHECKINS[kind][k][1] == "text" and len(v) > CHECKINS[kind][k][3] for k, v in given.items()): self.bad_row(path, line, who, "check-in text was too long, so the end is cut off")
        key = (pid or name_key(who) or who, at[:10], kind)
        old = self.db.execute("select data from raw where source='checkin' and key=?", ("|".join(key),)).fetchone()
        if not old or json.loads(old[0])["at"] <= at:
            self.put("checkin", key, who, pid, at[:10], "checkin", {"at": at, "kind": kind, "answers": {k: v for k, v in data.items() if v is not None}})

    def checkin_form(self, path):
        """Responses sheet from the Google Forms that make_forms.gs builds. The headings say which form it is."""
        for line, r in read_csv(path):
            for kind, qs in CHECKINS.items():
                missing = [q[0] for q in qs.values() if squash(q[0]) not in r]
                if len(missing) == len(qs): continue
                if missing and line == 2: self.flag(path.name, "", "", f"Question missing or reworded in the {kind} form: " + " / ".join(missing), "Put the exact wording back. See CHECKINS.md")
                self.checkin(path, line, pick(r, ATHLETE_NAME if kind == "parent" else "Your full name"), "", stamp(pick(r, "Timestamp")), kind, {k: pick(r, q[0]) for k, q in qs.items()})

    def checkin_rows(self, path):
        """The dashboard's own check-in download."""
        for line, r in read_csv(path):
            who, pid, kind = pick(r, "athlete"), pick(r, "athlete_id"), pick(r, "kind").lower()
            if kind in CHECKINS: self.checkin(path, line, who, pid, stamp(pick(r, "date")), kind, {k: pick(r, k) for k in CHECKINS[kind]})
            elif who or pid or kind: self.bad_row(path, line, who, "kind must be daily, weekly, block or parent")

    def checkin_answers(self, path, asked):
        """TeamBuildr has one row per question, so put each athlete's day back together first."""
        for (_, d, kind), rows in asked.items():
            rows.sort(key=lambda x: x[0])                           # by time when there is one, otherwise the file's order stays
            order = [list(CHECKINS[kind]).index(x[3]) for x in rows]
            at, line, who = rows[-1][:3]
            if len(set(order)) < len(order):                        # sent more than once that day: keep only the last set
                if order != sorted(order): rows = rows[max(i for i in range(1, len(order)) if order[i] <= order[i - 1]):]
                if len(at) == 10: self.flag(path.name, who, d, "Check-in sent more than once this day, the last one is used", "Fine to ignore")
            self.checkin(path, line, who, "", at, kind, {x[3]: x[4] for x in rows})

    def questions(self, path):
        asked = {}
        for line, r in read_csv(path):
            who, d, q, v = pick(r, "Athlete"), day(pick(r, "Date")), pick(r, "Question"), num(pick(r, "Response"))
            if squash(q) in ASK:                                    # one of our check-in questions, so the looser matching below must not see it
                kind, key = ASK[squash(q)]; at = stamp(pick(r, "Date")) or ""
                asked.setdefault((name_key(who), at[:10], kind), []).append((at, line, who, key, pick(r, "Response"))); continue
            low = q.lower()
            field = ("weight" if re.search(r"body ?weight|weigh", low) else "soreness" if "sore" in low else "strain" if "strain" in low else
                     "recovery" if re.search(r"recover|readiness", low) else "sleep" if "sleep" in low and re.search(r"hour|hrs|how (long|much)", low) else None)
            if not field:
                continue
            if not d or v is None:
                self.bad_row(path, line, who, f"no number in the answer to \"{q}\""); continue
            five, ten = re.search(r"(1|0) ?(-|to) ?5\b|/ ?5\b", low), re.search(r"(1|0) ?(-|to) ?10\b|/ ?10\b", low)
            if field == "soreness" and five: v *= 2                 # dashboard shows soreness out of 10
            if field == "recovery" and ten: v *= 10                 # and recovery as a percent
            if field == "recovery" and five: v *= 20
            top = {"sleep": 16, "soreness": 10, "strain": 21, "recovery": 100, "weight": 450}[field]
            if not 0 <= v <= top or (field == "recovery" and v <= 10 and not (five or ten)):
                self.bad_row(path, line, who, f"\"{q}\" = {v:g} does not fit the expected scale"); continue
            self.put("teambuildr_checkin", (name_key(who), d, field), who, "", d, "body" if field == "weight" else "recovery", {field: v})
        self.checkin_answers(path, asked)

    def visit(self, who, zid, d, t, session, status):
        if status != "attended" and d >= today().isoformat():       # not over yet, so nobody has missed it
            return
        if status == "attended" and re.search(r"make ?-?up", session, re.I):
            status = "makeup"
        self.put("zenplanner", (zid or name_key(who), d, t, squash(session)), who, zid, d, "attendance", {"status": status, "time": t, "session": session})

    def zen_grid(self, path):
        for line, r in read_csv(path):
            who, d = f"{pick(r, 'First Name')} {pick(r, 'Last Name')}", day(pick(r, "Date"))
            yes = lambda c: pick(r, c).lower() in ("yes", "y", "true", "1", "x")
            if not d:
                self.bad_row(path, line, who, "date not readable"); continue
            status = "attended" if yes("Att.") else "excused" if yes("Canceled") else "missed" if yes("Rsvp") else None
            if status:
                self.visit(who, pick(r, "Bar Code", "Member ID"), d, pick(r, "Time"), pick(r, "Session Type", "Program"), status)

    def zen_simple(self, path):
        for line, r in read_csv(path):
            who, d, s = pick(r, "Name"), day(pick(r, "Date")), squash(pick(r, "Status"))
            status = ("excused" if re.search("cancel|excused", s) else "missed" if re.search("noshow|absent|missed", s) else
                      "makeup" if "makeup" in s else "attended" if re.search("attend|present|checkedin|signedin", s) else None)
            if not d or not status:
                self.bad_row(path, line, who, f"date or status \"{pick(r, 'Status')}\" not recognised"); continue
            self.visit(who, pick(r, "Member ID", "Bar Code"), d, pick(r, "Time"), pick(r, "Class"), status)

    def typed(self, path):
        """tests.csv kept by hand, and the file from the dashboard's "Download results" button."""
        for line, r in read_csv(path):
            who, d, test, review = pick(r, "athlete"), day(pick(r, "date")), pick(r, "test").lower(), pick(r, "review").lower()
            if not (who or d or test):
                continue
            n = {k: num(pick(r, k)) for k in ("value", "weight", "reps", "t10", "t25")}
            need = ("t10", "t25") if test == "splits" else ("weight", "reps") if test in dict(LIFTS) else ("value",)
            if test not in TESTS | HEART or not d or any(n[k] is None for k in need) or d > today().isoformat():
                self.bad_row(path, line, who, "test name, date or number not usable"); continue
            data = {"test": test, **{k: n[k] for k in need}}
            if "reps" in data: data["reps"] = int(data["reps"])
            if test == "splits":
                data.update({k: pick(r, k) for k in ("run10", "run25", "start", "timing")})
                data["timing"] = data["timing"] or "electronic"     # Teamwork times with electronic gates. Write "hand" when it was a stopwatch.
            if review in ("accept", "hold", "discard"): data["review"] = review
            if test in HEART: data.update({k: pick(r, k)[:60] for k in TEXT if pick(r, k)}, **{k: num(pick(r, k)) for k in ("minutes", "avg_hr", "peak_hr") if num(pick(r, k)) is not None})
            kind = "body" if test in ("weight", "lean") else "lift" if "reps" in data else "test"
            if kind == "body": data = {test: data["value"]}
            self.put("typed", (pick(r, "athlete_id") or name_key(who), test, d, *(n[k] for k in need), *(data.get(k) for k in ("proto", "pace", "minutes") if test in HEART)), who, pick(r, "athlete_id"), d, kind, data)

    def zen_people(self, path):
        """ZenPlanner person export. Only the fields used below are read. Medical notes, contact and family details are ignored."""
        for line, r in read_csv(path):
            name = " ".join(f"{pick(r, 'First Name')} {pick(r, 'Last Name')}".split())
            if name:
                self.members[pick(r, "Bar Code") or name_key(name)] = {"name": name, "zenplanner_id": pick(r, "Bar Code"), "birth_date": day(pick(r, "Birth Date")) or "", "status": pick(r, "Status"),
                    "groups": pick(r, "Groups"), "coach": pick(r, "Primary Instructor"), "member_since": day(pick(r, "Signup Date")) or "", "waiver": "signed" if "waiver" in pick(r, "Signed Documents").lower() else ""}

    def merge_members(self, add):
        """Compare the export with athletes.csv. Adds new members only with --add-members, and never changes a filled-in cell."""
        path = self.dir / "athletes.csv"
        with open(path, newline="", encoding="utf-8-sig") as fh:
            reader = csv.DictReader(fh); cols, rows = list(reader.fieldnames or ROSTER_COLS), list(reader)
        cols += [c for c in ROSTER_COLS if c not in cols]
        by_id = {(r.get("zenplanner_id") or "").strip(): r for r in rows if (r.get("zenplanner_id") or "").strip()}
        by_name, twins, new, filled = {}, {}, [], 0
        for r in rows:
            for n in [r.get("name"), *(r.get("aliases") or "").split(";")]:
                if name_key(n): by_name.setdefault(name_key(n), []).append(r)
        members = [m for m in self.members.values() if m["status"].lower() in ("member", "student", "active")]
        for m in members: twins[name_key(m["name"])] = twins.get(name_key(m["name"]), 0) + 1
        for m in members:
            k, row = name_key(m["name"]), by_id.get(m["zenplanner_id"])
            if not row and len(by_name.get(k, [])) == 1 and twins[k] == 1:
                match = by_name[k][0]
                row = match if (match.get("zenplanner_id") or "").strip() in ("", m["zenplanner_id"]) else None
            if row:                                                 # fill blanks only
                for c in ("zenplanner_id", "birth_date", "member_since", "waiver"):
                    if add and m[c] and not (row.get(c) or "").strip() and not (c == "birth_date" and (row.get("age") or "").strip()): row[c] = m[c]; filled += 1
                continue
            age = (today() - date.fromisoformat(m["birth_date"])).days / 365.2425 if m["birth_date"] else None
            if age is None or not MEMBER_AGES[0] <= int(age) <= MEMBER_AGES[1]:
                if age is None: self.flag("zenplanner", m["name"], "", "Member has no birth date in ZenPlanner", "Add it there, or add the athlete to athletes.csv by hand")
                continue
            if twins[k] > 1 or k in by_name:
                self.flag("zenplanner", m["name"], "", "Two people share this name", "Add this one to athletes.csv by hand with a middle initial and the ZenPlanner ID"); continue
            words = m["groups"].lower()
            groups = ["All Girls"] if "girl" in words else []         # the age group is worked out from the grade every week
            coach = next((c for c in COACHES if m["coach"].lower().startswith(c.lower())), "")
            new.append({"name": m["name"], "zenplanner_id": m["zenplanner_id"], "birth_date": m["birth_date"], "member_since": m["member_since"], "waiver": m["waiver"], "coach": coach,
                        "sport": next((s for s in SPORTS if re.search(r"\b" + s.lower(), words)), ""), "sex": "F" if "girl" in words else "", "groups": ";".join(groups)})
        gone = {i: m for i, m in self.members.items() if m["zenplanner_id"] in by_id and m["status"].lower() == "alumni"}
        for i, m in gone.items():
            if (by_id[m["zenplanner_id"]].get("active") or "").lower() not in ("no", "n", "false", "0"):
                self.flag("zenplanner", m["name"], "", "Now an alumnus in ZenPlanner", "Set active to no in athletes.csv")
        if add and (new or filled):
            (self.dir / f"athletes.backup-{datetime.now():%Y%m%d-%H%M%S}.csv").write_bytes(path.read_bytes())
            tmp = path.with_suffix(".tmp")
            with open(tmp, "w", newline="", encoding="utf-8") as fh:
                w = csv.DictWriter(fh, cols, restval="", extrasaction="ignore"); w.writeheader(); w.writerows(rows + new)
            os.replace(tmp, path)
            print(f"Roster: {plural(len(new), 'new athlete')} added, {plural(filled, 'blank')} filled. The old file was kept as a backup.")
        elif new:
            self.flag("zenplanner", f"{len(new)} members", "", "In ZenPlanner but not on the roster", "Run again with --add-members to add them")

    # ---------------------------------------------------------------- Hawkin
    def jump(self, tid, who, d, m):
        """m = {squashed label: value}. Keeps one row per jump; the best jump of the day is chosen later."""
        self.metric_labels |= {k for k in m if re.search("jumpheight|rsi|takeoff|braking|depth|^lr|weight", k)}
        g = {k: next((num(m[squash(c)]) for c in cands if num(m.get(squash(c))) is not None), None) for k, cands in HAWKIN.items()}
        inches = g["height_in"] or (g["height_m"] or (g["height_cm"] or 0) / 100) / 0.0254
        lb = g["bw_lb"] or (g["bw_kg"] or (g["bw_n"] or 0) / N_PER_KG) * KG_LB
        if inches:
            out = {"vertical": round(inches, 1), "rsimod": g["rsimod"], "takeoff": g["takeoff"], "braking": g["braking"], "asym": g["asym"], "weight": round(lb, 1) or None}
            deep = abs(g["depth_in"] or (g["depth_m"] or (g["depth_cm"] or 0) / 100) / 0.0254)       # Hawkin may give depth as a negative number
            out["depth"] = deep or None
            out["brake"] = g["brake_pct"] or (g["brake_n"] / (lb / KG_LB * N_PER_KG) * 100 if g["brake_n"] and lb else None)     # percent of bodyweight, so growing does not change it
            out["brakeVel"] = abs(g["brake_vel"] or 0) or None             # downward speed, so Hawkin may give it as a negative number
            if lb: out["momentum"] = round(lb / KG_LB * (2 * N_PER_KG * inches * 0.0254) ** .5, 1)      # body mass x takeoff speed
            self.put("hawkin", (tid,), who, "", d, "jump", {k: round(v, 3) for k, v in out.items() if v is not None})

    def hawkin_csv(self, path):
        for line, r in read_csv(path):
            if pick(r, "Trial").lower().startswith("av") or not re.search(r"counter ?movement|\bcmj\b", pick(r, "Test Type"), re.I):
                continue
            stamp = pick(r, "Timestamp")
            d = datetime.fromtimestamp(float(stamp), TZ).date().isoformat() if re.fullmatch(r"\d{10}(\.\d+)?", stamp) else day(stamp.replace("T", " "))
            if not d or not pick(r, "Test ID"):
                self.bad_row(path, line, pick(r, "Athlete"), "date or test ID missing"); continue
            self.jump(f"{pick(r, 'Test ID')}" + (f"-{pick(r, 'Trial')}" if pick(r, "Trial") else ""), pick(r, "Athlete"), d, r)

    def hawkin_api(self, key, base, days_back):
        def get(url, token):
            for attempt in range(4):
                try:
                    with urllib.request.urlopen(urllib.request.Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json", "User-Agent": "athlete-sync"}), timeout=60) as res:
                        return json.load(res)
                except urllib.error.HTTPError as e:
                    if e.code not in (429, 500, 502, 503, 504) or attempt == 3:
                        raise RuntimeError(f"Hawkin answered {e.code}" + (". Check the key." if e.code in (401, 403) else "")) from None
                except urllib.error.URLError as e:
                    if attempt == 3: raise RuntimeError(f"Hawkin not reachable ({e.reason})") from None
                time.sleep(2 ** attempt)
        started, token = int(time.time()), get(f"{base}/token", key)["access_token"]
        last = self.db.execute("select v from meta where k='hawkin_sync'").fetchone()
        if last:                                                    # weekly: everything changed since last time, with a one-day overlap
            windows = [{"syncFrom": int(last[0]) - 86400}]
        else:                                                       # first run: history in 30-day pieces
            begin = started - days_back * 86400
            windows = [{"from": a, "to": min(a + 30 * 86400, started)} for a in range(begin, started, 30 * 86400)]
        for w in windows:
            cursor = None
            while True:
                q = {**w, "paginate": "true", **({"cursor": cursor} if cursor else {})}
                page = get(f"{base}/v1?{urllib.parse.urlencode(q)}", token)
                for t in page.get("data", []):
                    kind = t.get("testType") or {}
                    if kind.get("id") != CMJ_TYPE_ID and "countermovement" not in str(kind.get("name")).lower():
                        continue
                    if t.get("active") is False:                    # deleted in Hawkin, so remove it here too
                        self.db.execute("delete from raw where source='hawkin' and key=?", (str(t["id"]),)); continue
                    d = datetime.fromtimestamp(t["timestamp"], TZ).date().isoformat()
                    self.jump(str(t["id"]), (t.get("athlete") or {}).get("name", ""), d, {squash(k): v for k, v in t.items() if not isinstance(v, (dict, list))})
                cursor = page.get("nextCursor")
                if not page.get("hasMore") or not cursor:
                    break
        self.db.execute("insert or replace into meta values('hawkin_sync',?)", (str(started),))

    # ---------------------------------------------------------------- roster and matching
    def roster(self):
        people, keys, ids = {}, {}, {}
        for line, r in read_csv(self.dir / "athletes.csv"):
            name = pick(r, "name")
            if not name or pick(r, "active").lower() in ("no", "n", "false", "0"):
                continue
            aid = re.sub(r"\s+", "-", name_key(name))
            if aid in people:
                self.flag("athletes.csv", name, "", f"Row {line}: two active athletes have this name", "Add a middle initial to one, and set aliases or zenplanner_id"); continue
            born, age = day(pick(r, "birth_date")), num(pick(r, "age"))
            if born:
                b, t = date.fromisoformat(born), today()
                age = t.year - b.year - ((t.month, t.day) < (b.month, b.day))
            sex = pick(r, "sex")[:1].upper()
            if age is None:
                self.flag("athletes.csv", name, "", "No age or birth date, so this athlete is left off", "Fill in the roster row"); continue
            if sex not in ("M", "F"):
                sex = ""; self.flag("athletes.csv", name, "", "Sex is blank, so there are no percentiles for this athlete", "Enter M or F in athletes.csv")
            goals = {k: num(pick(r, c)) for k, c in (("sprint40", "goal_40"), ("sprint10", "goal_10"), ("sprint25", "goal_25"), ("vertical", "goal_vertical"), ("standvert", "goal_standing"), ("broad", "goal_broad"), ("weight", "goal_weight"))}
            people[aid] = {"id": aid, "name": name, "age": int(age), "sex": sex, "sport": pick(r, "sport") or "Not set", "position": pick(r, "position"), "school": pick(r, "school"),
                           "group": [g.strip() for g in pick(r, "groups").split(";") if g.strip()], "coach": pick(r, "coach"), "memberSince": day(pick(r, "member_since")), "phase": pick(r, "phase"), "nextTest": day(pick(r, "next_test")),
                           "goals": {k: v for k, v in goals.items() if v is not None}, "membership": {"status": pick(r, "membership").lower(), "waiver": pick(r, "waiver").lower()},
                           "notes": pick(r, "notes"), "parentNote": pick(r, "parent_note"), "tests": {}, "attendance": [], "recovery": [], "body": []}
            p, grad = people[aid], num(pick(r, "grad_year"))
            if grad and not today().year - 40 < grad < today().year + 20:
                self.flag("athletes.csv", name, "", "grad_year does not look right", "Use the high school graduation year, like 2028"); grad = None
            if not grad and born:
                grad = b.year + (18 if (b.month, b.day) <= SCHOOL_CUTOFF else 19); p["gradEstimated"] = True; self.guessed += 1
            if grad:
                names = [g for g, _ in GRADE_GROUPS]; grade, now = grade_group(int(grad))
                p["gradYear"] = int(grad); p["group"] = [now] + [g for g in p["group"] if g not in names]
            if pick(r, "pick_test"):                                  # the one goal the athlete chose
                gt, gv = squash(pick(r, "pick_test")), num(pick(r, "pick_target"))
                if gt in TESTS | {"attendance"} and gv: p["goalCard"] = {"test": gt, "target": gv, "by": day(pick(r, "pick_by")) or "", "why": pick(r, "pick_why")}
                else: self.flag("athletes.csv", name, "", "pick_test or pick_target is not usable", "Use a test name like vertical, sprint10 or attendance, and a number")
            p["schoolTeams"], p["clubTeams"] = ([x.strip() for x in pick(r, c).split(";") if x.strip()] for c in ("school_teams", "club_teams"))
            opted = pick(r, "body_opt_in").lower() in ("yes", "y", "true", "1")
            if opted: people[aid]["bodyOptIn"] = True
            else: people[aid]["goals"].pop("weight", None)
            lv = {k: int(num(pick(r, "level_" + k))) for k in ("power", "squat", "hinge") if num(pick(r, "level_" + k)) in (1, 2, 3)}   # signed off by a coach
            if lv: p["levels"] = lv
            if pick(r, "focus").lower() in FOCUS:                    # the dashboard only shows "lean" for adults
                p["focus"] = {"first": pick(r, "focus").lower(), "second": pick(r, "focus_2").lower() if pick(r, "focus_2").lower() in FOCUS else None}
            elif pick(r, "focus"): self.flag("athletes.csv", name, "", "focus is not usable", "Use one of: " + ", ".join(FOCUS))
            ok = pick(r, "checkin_ok").lower()                      # anything other than a clear yes counts as no
            if ok: p["checkinOk"] = ok in ("yes", "y", "true", "1")
            for n in [name, *pick(r, "aliases").split(";")]:
                if name_key(n): keys.setdefault(name_key(n), set()).add(aid)
            if pick(r, "zenplanner_id"): ids.setdefault(pick(r, "zenplanner_id"), set()).add(aid)
        self.zen_ids = {next(iter(v)): k for k, v in ids.items() if len(v) == 1}
        return people, keys, ids

    def injuries(self, people, keys):
        """injuries.csv goes to the coach dashboard only. It is never put in the database, the Hub files or the shared page."""
        path = self.dir / "injuries.csv"
        if not path.exists(): return
        for line, r in read_csv(path):
            who, hits = pick(r, "athlete"), keys.get(name_key(pick(r, "athlete")), set())
            if not who: continue
            if len(hits) != 1:
                self.flag("injuries.csv", who, "", f"Row {line}: name not matched to one athlete, so it is NOT showing", "Fix the spelling to match athletes.csv"); continue
            status, kind = pick(r, "status").lower(), pick(r, "type").lower()
            people[next(iter(hits))].setdefault("history", []).append({"type": kind, "what": pick(r, "what"), "side": pick(r, "side").lower(), "date": day(pick(r, "date")) or "",
                "status": "cleared" if status in ("cleared", "healed", "done") else "active", "train": pick(r, "in_training")})    # blank or unknown stays active, to be safe

    def group_moves(self, athletes):
        """Who changed age group lately, so someone can move them in Hawkin."""
        self.db.execute("create table if not exists age_groups(athlete_id text primary key, grp text, was text, moved text)")
        rows, names = [], [g for g, _ in GRADE_GROUPS]
        for a in athletes:
            now = next((g for g in a["group"] if g in names), None)
            if not now: continue
            old = self.db.execute("select grp, was, moved from age_groups where athlete_id=?", (a["id"],)).fetchone() or (now, "", "")
            row = (now, old[0], today().isoformat()) if old[0] != now else old
            self.db.execute("insert or replace into age_groups values(?,?,?,?)", (a["id"], *row))
            recent = row[2] and row[2] >= (today() - timedelta(days=60)).isoformat()
            rows.append((a["name"], a.get("gradYear", ""), 12 - (a["gradYear"] - school_year(today())) if "gradYear" in a else "", now, row[1] if recent else "", row[2] if recent else ""))
        return sorted(rows, key=lambda x: (not x[5], names.index(x[3]), x[0]))

    def build(self):
        people, keys, ids = self.roster()
        lost, rows, barred, ask, grown = {}, {}, [], set(), set()
        for rid, source, person, pid, d, kind, data in self.db.execute("select rowid, source, person, person_id, date, kind, data from raw where date <= ? order by date, rowid", (today().isoformat(),)):
            hits = ids.get(pid) or ({pid} & set(people) if source in ("typed", "checkin") else set()) or keys.get(name_key(person), set())
            aid = next(iter(hits)) if len(hits) == 1 else None
            if aid and source == "zenplanner" and pid and self.zen_ids.get(aid, pid) != pid:
                aid = None                                          # same name, different ZenPlanner person
            if aid and kind == "checkin" and json.loads(data)["kind"] == "parent":
                if parent_ok(people[aid]): rows.setdefault(aid, []).append((source, d, kind, json.loads(data)))
                else: barred.append((rid,)); grown.add(people[aid]["name"])      # an adult out of high school: not shown and not kept
            elif aid and kind == "checkin" and not people[aid].get("checkinOk", people[aid]["age"] >= CHECKIN_AGE):
                barred.append((rid,))                               # no parent OK, or someone said no: not shown and not kept
                if "checkinOk" not in people[aid]: ask.add(people[aid]["name"])
            elif aid: rows.setdefault(aid, []).append((source, d, kind, json.loads(data)))
            else:
                k = (source, person, "Name matches more than one athlete" if len(hits) > 1 else "Name or ID not matched to the roster")
                n, latest = lost.get(k, (0, "")); lost[k] = (n + 1, max(latest, d))
        self.db.executemany("delete from raw where rowid=?", barred)
        for name in sorted(grown): self.flag("checkin", name, "", f"Parent answers removed, athlete is {PARENT_AGE} or older", "Still in high school? Add grad_year and run this again. If not, delete the answers from the inbox file and the Google sheet too")
        for name in sorted(ask): self.flag("checkin", name, "", "Parent OK needed", "Ask a parent, then enter yes or no under checkin_ok in athletes.csv")
        for (source, person, why), (n, latest) in sorted(lost.items()):
            self.flag(source, person, latest, f"{why} ({n} rows held back)", "Add to athletes.csv, or add this spelling to the athlete's aliases")
        if self.guessed: self.flag("athletes.csv", plural(self.guessed, "athlete"), "", "Grade is estimated from the birthday", "Enter grad_year for anyone who was held back, moved up or home schooled")
        self.injuries(people, keys)
        for aid, a in people.items():
            self.fill(a, rows.get(aid, []))
        for ex, n in sorted(self.unmapped.items(), key=lambda x: -x[1]):
            self.flag("teambuildr", "", "", f"Exercise \"{ex}\" is not tracked ({n} rows)", "Fine to ignore. To track it, add it to LIFTS")
        if self.metric_labels:
            for field in ("rsimod", "takeoff", "braking", "asym"):
                if not {squash(c) for c in HAWKIN[field]} & self.metric_labels:
                    self.flag("hawkin", "", "", f"No column found for {field}. Labels seen: {', '.join(sorted(self.metric_labels))}", "Add the right label to HAWKIN")
        return list(people.values())

    def fill(self, a, rows):
        tests, lifts, jumps, visits, rec, body, calls, every, checks = {}, {}, {}, {}, {}, {}, {}, {}, {}
        for source, d, kind, v in rows:
            if kind == "jump":
                every.setdefault(d, []).append(v)
                if v["vertical"] > jumps.get(d, {"vertical": 0})["vertical"]: jumps[d] = v
            elif kind == "attendance":                              # one mark per day; being there wins
                rank = ["excused", "missed", "makeup", "attended"]
                if d not in visits or rank.index(v["status"]) > rank.index(visits[d]): visits[d] = v["status"]
            elif kind == "recovery": rec.setdefault(d, {}).update(v)
            elif kind == "checkin":                                 # one per day and kind, even when sent under two spellings of the name
                if v["at"] >= checks.get((d, v["kind"]), v)["at"]: checks[(d, v["kind"])] = v
            elif kind == "body": body.setdefault(d, {}).update(v)
            else:
                v = dict(v); test = v.pop("test"); review = v.pop("review", None)
                mark = tuple(v.get(k) for k in ("value", "weight", "reps", "t10", "t25")) + (tuple(v.get(k) for k in ("proto", "pace", "minutes")) if test in HEART else ())
                if review: calls[(test, d, mark)] = review
                (lifts if kind == "lift" else tests).setdefault(test, {}).setdefault(d, {})[mark] = {"date": d, **v, "typed": source == "typed"}
        for d, j in jumps.items():
            for k in ("vertical", "momentum", "rsimod", "takeoff", "braking", "asym"):
                if k in j: tests.setdefault(k, {}).setdefault(d, {})[(j[k], None, None, None, None)] = {"date": d, "value": j[k]}
            if "weight" in j: body.setdefault(d, {}).setdefault("weight", j["weight"])
        # The jump check uses the day's average, which picks up tiredness better than the best jump
        mean = lambda js, k: (lambda x: round(sum(x) / len(x), 3) if x else None)([j[k] for j in js if j.get(k) is not None])
        a["jumpDays"] = [{"date": d, "height": mean(js, "vertical"), **{k: mean(js, k) for k in ("takeoff", "rsimod", "depth", "brake", "brakeVel")}, "jumps": len(js)} for d, js in sorted(every.items())][-60:]
        for lift, days in lifts.items():                            # best set of the day; sets over 10 reps only when that is all there is
            for d, sets in days.items():
                live = {m: s for m, s in sets.items() if calls.get((lift, d, m)) != "discard"}
                real = [s for s in live.values() if not s.get("estimated")] or list(live.values())
                pool = [s for s in real if s["reps"] <= 10 or s["typed"]] or real
                if pool:
                    top = max(pool, key=lambda s: s["weight"] * (1 if s["reps"] == 1 else 1 + s["reps"] / 30))
                    tests.setdefault(lift, {})[d] = {(None, top["weight"], top["reps"], None, None): top}
        for test, days in tests.items():
            out = []
            for d in sorted(days):
                for mark, row in days[d].items():
                    call = calls.get((test, d, mark))
                    if call == "discard": continue
                    row = {k: x for k, x in row.items() if k != "typed" and x not in (False, None)}
                    if call == "accept": row["verified"] = True
                    if call == "hold": row["hold"] = True
                    out.append(row)
            if out: a["tests"][test] = out
        a["attendance"] = [{"date": d, "status": s} for d, s in sorted(visits.items())]
        a["recovery"] = [{"date": d, **{k: v.get(k) for k in ("sleep", "recovery", "soreness", "strain")}} for d, v in sorted(rec.items())]
        a["checkins"] = [{"date": d, "kind": k, **v["answers"]} for (d, k), v in sorted(checks.items()) if v["answers"]]
        lean = a.get("bodyOptIn")                                    # lean mass leaves the database only with an opt-in
        if not lean and any(v.get("lean") for v in body.values()): self.flag("athletes.csv", a["name"], "", "Lean mass is on file but body_opt_in is not yes, so it is left out", "Ask the athlete and a parent, then enter yes")
        a["body"] = [{"date": d, "weight": v.get("weight"), "lean": v.get("lean") if lean else None} for d, v in sorted(body.items()) if v.get("weight") or lean]

    # ---------------------------------------------------------------- outputs
    def write(self, athletes):
        out = self.dir / "out"; out.mkdir(exist_ok=True)
        def save(name, text):                                       # write beside, then swap, so a crash never leaves half a file
            tmp = out / (name + ".tmp"); tmp.write_text(text, encoding="utf-8"); os.replace(tmp, out / name)
        def table(name, head, rows):
            import io
            safe = lambda v: "'" + v if isinstance(v, str) and v[:1] in "=+@-" and num(v) is None and v else v
            buf = io.StringIO(); w = csv.writer(buf, lineterminator="\n"); w.writerow(head); w.writerows([[safe(x) for x in r] for r in rows]); save(name, buf.getvalue())
        # Clean tables for anyone who wants to query the database directly
        self.db.executescript("""drop table if exists athletes; drop table if exists results; drop table if exists attendance;
          create table athletes(id text primary key, name text, age int, sex text, sport text, coach text, groups text);
          create table results(athlete_id text, date text, metric text, value real, unit text, detail text);
          create table attendance(athlete_id text, date text, status text);""")
        hub, visits, sports = [], [], {}                            # a["checkins"] is left out of every table and Hub file on purpose
        for a in athletes:
            self.db.execute("insert into athletes values(?,?,?,?,?,?,?)", (a["id"], a["name"], a["age"], a["sex"], a["sport"], a["coach"], ";".join(a["group"])))
            sports[a["sport"]] = sports.get(a["sport"], 0) + 1
            facts = []
            for test, rows in a["tests"].items():
                if test in HEART: continue
                for r in rows:
                    if r.get("hold"): continue
                    if test == "splits": facts += [(r["date"], "sprint10", r["t10"], "s", "split"), (r["date"], "sprint25", r["t25"], "s", "split")]
                    elif "reps" in r: facts.append((r["date"], test + "_est_1rm", round(r["weight"] * (1 if r["reps"] == 1 else 1 + r["reps"] / 30), 1), "lb", "TeamBuildr estimate" if r.get("estimated") else f"{r['weight']:g} x {r['reps']}"))
                    else: facts.append((r["date"], test, r["value"], UNITS.get(test, ""), ""))
            facts += [(b["date"], k, b[f], "lb", "") for b in a["body"] for k, f in (("bodyweight", "weight"), ("lean_mass", "lean")) if b[f] is not None]
            facts += [(r["date"], k, r[k], u, "") for r in a["recovery"] for k, u in (("sleep", "h"), ("recovery", "%"), ("soreness", "/10"), ("strain", "/21")) if r[k] is not None]
            self.db.executemany("insert into results values(?,?,?,?,?,?)", [(a["id"], *f) for f in facts])
            self.db.executemany("insert into attendance values(?,?,?)", [(a["id"], v["date"], v["status"]) for v in a["attendance"]])
            hub += [(f"{a['id']}|{m}|{d}|{v}", a["id"], a["name"], m, v, u, d) for d, m, v, u, _ in sorted(facts)]
            visits += [(a["name"], self.zen_ids.get(a["id"], ""), v["date"], "", "", {"attended": "Attended", "makeup": "Attended", "missed": "No Show", "excused": "Canceled"}[v["status"]]) for v in a["attendance"]]
        table("hub_metrics.csv", ["record_id", "athlete_id", "athlete_name", "metric", "value", "unit", "recorded_at"], hub)
        table("hub_attendance.csv", ["Name", "Member ID", "Date", "Time", "Class", "Status"], visits)
        table("sports.csv", ["sport", "athletes"], sorted(sports.items(), key=lambda x: (-x[1], x[0])))
        table("review.csv", ["source", "who", "date", "problem", "what to do"], self.review)
        keep = (today() - timedelta(days=120)).isoformat()          # the page needs recent days only; the database keeps everything
        keep_home = (today() - timedelta(days=400)).isoformat()     # parents answer about once a month, so a year shows the change
        slim = [{**a, "attendance": [v for v in a["attendance"] if v["date"] >= keep], "recovery": [v for v in a["recovery"] if v["date"] >= keep], "checkins": [v for v in a["checkins"] if v["date"] >= (keep_home if v["kind"] == "parent" else keep)]} for a in athletes]
        moves = self.group_moves(athletes)
        table("age_groups.csv", ["athlete", "grad_year", "grade", "group_now", "moved_from", "moved_on"], moves)
        moved = sum(1 for m in moves if m[5])
        if moved: print(f"{plural(moved, 'athlete')} changed age group in the last 60 days. They are at the top of out/age_groups.csv.")
        pack = lambda people: json.dumps({"generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "athletes": people}, indent=1, ensure_ascii=False)
        blob = pack(slim)
        save("athletes.json", blob)
        page, slot = (HERE.parent / "index.html").read_text(encoding="utf-8"), '<script type="application/json" id="synced-data">'
        if page.count(slot) != 1: raise RuntimeError("index.html has no synced-data slot")
        save("dashboard.html", page.replace(slot, slot + blob.replace("<", "\\u003c")))
        # Same page for the gym TV or a shared tablet, with the coach-only parts taken out of the file itself
        hide = ("history", "notes", "bodyOptIn", "jumpDays", "checkins", "checkinOk", "levels", "focus")
        shared = [{**{k: v for k, v in a.items() if k not in hide}, "tests": {k: v for k, v in a["tests"].items() if k != "height" and k not in HEART}, "body": [{**b, "lean": None} for b in a["body"]], "goals": {k: v for k, v in a["goals"].items() if k != "weight"}} for a in slim]
        save("dashboard-shared.html", page.replace(slot, slot + pack(shared).replace("<", "\\u003c")))


def init(folder):
    root = Path(folder).expanduser(); (root / "inbox").mkdir(parents=True, exist_ok=True); os.chmod(root, 0o700)
    for name, cols in (("athletes.csv", ROSTER_COLS), ("injuries.csv", INJURY_COLS), ("inbox/tests.csv", RESULT_COLS)):
        if not (root / name).exists():
            (root / name).write_text(",".join(cols) + "\n", encoding="utf-8")
    print(f"Ready: {root}\n1. Drop your exports in inbox. A ZenPlanner people export can build the roster for you.\n2. Run this again with --add-members instead of --init\n3. Check athletes.csv and fill in what is missing")

def main(argv=None):
    p = argparse.ArgumentParser(description="Teamwork weekly athlete database")
    p.add_argument("--data", default=os.environ.get("TEAMWORK_DATA", "~/teamwork-data"), help="private data folder (default ~/teamwork-data)")
    p.add_argument("--init", action="store_true", help="create the folder and templates")
    p.add_argument("--add-members", action="store_true", help="add new ZenPlanner members to athletes.csv")
    p.add_argument("--open", action="store_true", help="open the dashboard when done")
    p.add_argument("--no-hawkin", action="store_true", help="skip the Hawkin Cloud pull")
    p.add_argument("--hawkin-days", type=int, default=730, help="history to load on the first Hawkin pull")
    o = p.parse_args(argv)
    folder = Path(o.data).expanduser().resolve()
    if HERE.parents[1] == folder or HERE.parents[1] in folder.parents:
        print("Stopped: keep athlete data outside the code folder, because that folder is on public GitHub."); return 2
    if o.init: init(folder); return 0
    if not (folder / "athletes.csv").exists():
        print(f"No athletes.csv in {folder}. Run with --init first."); return 2
    s = Sync(folder); s.inbox(); s.db.commit()
    if s.members: s.merge_members(o.add_members)
    key = os.environ.get("HAWKIN_REFRESH_TOKEN")
    if key and not o.no_hawkin:
        try:
            s.hawkin_api(key, os.environ.get("HAWKIN_API_BASE", "https://cloud.hawkindynamics.com/api").rstrip("/"), o.hawkin_days); s.db.commit()
        except Exception as e:
            s.db.rollback(); s.errors.append(f"Hawkin: {e}")
    elif not o.no_hawkin:
        print("Hawkin Cloud skipped: HAWKIN_REFRESH_TOKEN is not set. CSV exports still work.")
    athletes = s.build()
    if not athletes:
        print("No usable athletes in athletes.csv, so the last dashboard was left alone."); return 1
    s.write(athletes); s.db.commit()
    print(f"{len(athletes)} athletes. Rows read: " + (", ".join(f"{k} {v}" for k, v in sorted(s.counts.items())) or "none") + (f". ZenPlanner people {len(s.members)}" if s.members else "") + f". To review: {len(s.review)}.")
    s.db.close()
    print(f"Open {folder / 'out' / 'dashboard.html'}")
    for e in s.errors: print("PROBLEM:", e)
    if o.open:
        import webbrowser; webbrowser.open((folder / "out" / "dashboard.html").as_uri())
    return 1 if s.errors else 0

if __name__ == "__main__":
    sys.exit(main())
