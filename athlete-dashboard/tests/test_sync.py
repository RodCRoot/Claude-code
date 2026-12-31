"""python3 -m unittest discover -s athlete-dashboard/tests     All people here are made up."""
import contextlib, csv, io, json, os, re, sqlite3, sys, tempfile, threading, unittest
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sync"))
import teamwork_sync as ts

D = lambda n: (ts.today() - timedelta(days=n))
iso, us = lambda n: D(n).isoformat(), lambda n: D(n).strftime("%m/%d/%Y")
calls = []

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        u, auth = urlparse(self.path), self.headers["Authorization"]; q = {k: v[0] for k, v in parse_qs(u.query).items()}; calls.append(q)
        t = lambda i, name, h, active=True: {"id": i, "timestamp": 1790000000, "active": active, "testType": {"id": ts.CMJ_TYPE_ID, "name": "Countermovement Jump"}, "athlete": {"id": "x", "name": name},
             "Jump Height(m)": h, "mRSI": .5, "Time To Takeoff(s)": .8, "System Weight(N)": 800, "L|R Avg. Braking Force(%)": -11}
        code, body = 200, {"access_token": "short", "expires_at": 1}
        if u.path == "/v1":
            if auth != "Bearer short": code, body = 401, {}
            elif "syncFrom" in q: body = {"data": [t("j2", "Pat Sample", .50, False)], "hasMore": False}
            elif "cursor" in q: body = {"data": [t("j2", "Pat Sample", .50)], "hasMore": False}
            else: body = {"data": [t("j1", "Pat Sample", .40)], "hasMore": True, "nextCursor": "c"}
        elif auth != "Bearer long": code = 401
        self.send_response(code); self.end_headers(); self.wfile.write(json.dumps(body).encode())

class SyncTest(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory(); self.d = Path(self.t.name) / "data"; ts.init(self.d); os.environ.pop("HAWKIN_REFRESH_TOKEN", None)
        self.w("../athletes.csv", ts.ROSTER_COLS, [dict(name="Pat Sample", aliases="Patrick Sample;P. Sample", zenplanner_id="101", age=17, sex="M", sport="Football", groups="High School", coach="Rod", waiver="signed", goal_40="4.6"),
            dict(name="Jo Demo", age=15, sex="F", sport="Softball", groups="High School;All Girls", aliases="Jo D", waiver="signed"), dict(name="Joan Demo", aliases="Jo D", age=14, sex="F", sport="Soccer")])
    def tearDown(self): self.t.cleanup()
    def w(self, name, cols, rows):
        with open(self.d / "inbox" / name, "w", newline="") as fh:
            c = csv.DictWriter(fh, cols); c.writeheader(); c.writerows(rows)
    def run_sync(self, *a, code=0):
        self.assertEqual(ts.main(["--data", str(self.d), *a]), code)
        return {x["id"]: x for x in json.loads((self.d / "out/athletes.json").read_text())["athletes"]}
    def reviews(self): return list(csv.DictReader(open(self.d / "out/review.csv")))

    def fill(self):
        c = "Athlete,Email,Date,Workout,Exercise,Set,Reps,Weight,Unit,RPE,Notes".split(",")
        L = lambda who, ex, s, r, w, u="lb", n=3: dict(zip(c, [who, "", us(n), "Day 1", ex, s, r, w, u, "", ""]))
        self.w("log.csv", c, [L("Pat Sample", "Front Squat", 1, 5, 225), L("Sample, Patrick", "Barbell Front Squat", 2, 3, 245), L("Pat Sample", "Front Squat", 3, 15, 205), L("Pat Sample", "Hex Bar Deadlift", 1, 5, 180, "kg"),
            L("Pat Sample", "DB Incline Bench Press", 1, 8, 60), L("Pat Sampel", "Front Squat", 1, 5, 500), L("Jo D", "Goblet Squat", 1, 8, 50), L("Jo Demo", "Goblet Squat", 1, 8, 50)])
        c = "First Name,Last Name,Birth Date,Date,Time,Att.,Rsvp,Canceled,Session Type,Program,Location,Staff Member".split(",")
        A = lambda n, att, rsvp, can, s="HS Performance", f=us: dict(zip(c, ["Pat", "Sample", "", f(n), "4:00 PM", att, rsvp, can, s, "", "", ""]))
        self.w("att.csv", c, [A(2, "Yes", "Yes", "No"), A(4, "No", "Yes", "No", f=lambda n: D(n).strftime("%b %d, %Y")), A(6, "No", "Yes", "Yes"), A(8, "Yes", "No", "No", "Makeup"), A(9, "No", "No", "No"), A(0, "No", "Yes", "No"), A(-3, "No", "Yes", "No")])
        self.w("q.csv", "Athlete,Email,Date,Questionnaire,Question,Response".split(","), [dict(Athlete="Pat Sample", Date=us(1), Question=q, Response=r) for q, r in
            [("How many hours did you sleep?", "7.5 hours"), ("Soreness (1-5)", "2"), ("Recovery", "7")]])
        self.w("hk.csv", ["Test ID", "Athlete", "Test Type", "Timestamp", "Trial", "Jump Height(m)", "RSI-modified(m/s)", "Body Weight(kg)"], [dict(zip(["Test ID", "Athlete", "Test Type", "Timestamp", "Trial", "Jump Height(m)", "RSI-modified(m/s)", "Body Weight(kg)"], r)) for r in
            [("a", "Pat Sample", "Countermovement Jump", iso(5) + "T16:00:00", 1, .40, .60, 80), ("a", "Pat Sample", "Countermovement Jump", iso(5) + "T16:00:00", 2, .45, .48, 80), ("a", "Pat Sample", "Countermovement Jump", iso(5) + "T16:00:00", "Average", .9, .9, 80)]])

    def test_everything_lands_and_reruns_do_not_duplicate(self):
        self.fill(); a = self.run_sync("--no-hawkin"); self.assertEqual(a, self.run_sync("--no-hawkin")); p = a["pat-sample"]
        # 245 x 3 = 245 x 1.1 = 269.5 beats 225 x 5 = 262.5. The 15-rep set is not used when a lower-rep set exists.
        self.assertEqual(p["tests"]["frontsquat"], [{"date": iso(3), "weight": 245.0, "reps": 3}])
        self.assertEqual(p["tests"]["trapbar"][0]["weight"], 396.8)                     # 180 kg x 2.20462
        self.assertNotIn("bench", p["tests"])
        self.assertEqual(p["tests"]["vertical"], [{"date": iso(5), "value": 17.7}])      # 0.45 m / 0.0254, best jump, not the average row
        self.assertEqual(p["tests"]["rsimod"][0]["value"], .48)                          # from that same jump
        self.assertEqual([x["status"] for x in p["attendance"]], ["makeup", "excused", "missed", "attended"])
        self.assertEqual(p["recovery"], [{"date": iso(1), "sleep": 7.5, "recovery": None, "soreness": 4.0, "strain": None}])
        self.assertEqual(p["body"], [{"date": iso(5), "weight": 176.4, "lean": None}])
        self.assertEqual(len(a["jo-demo"]["tests"]["gobletsquat"]), 1)

    def test_unknown_and_shared_names_are_held_back(self):
        self.fill(); a = self.run_sync("--no-hawkin"); r = {x["who"]: x["problem"] for x in self.reviews()}
        self.assertIn("not matched", r["Pat Sampel"]); self.assertIn("more than one", r["Jo D"]); self.assertEqual(a["joan-demo"]["tests"], {})
        self.assertTrue(any("expected scale" in x["problem"] for x in self.reviews()))
        t = (self.d / "athletes.csv").read_text().replace("P. Sample", "Pat Sampel"); (self.d / "athletes.csv").write_text(t)
        self.assertEqual(self.run_sync("--no-hawkin")["pat-sample"]["tests"]["frontsquat"][0]["weight"], 500)   # adding the alias repairs history

    def test_same_name_different_zenplanner_id(self):
        self.w("z.csv", ["Name", "Member ID", "Date", "Time", "Class", "Status"], [dict(zip(["Name", "Member ID", "Date", "Time", "Class", "Status"], ["Pat Sample", i, iso(n), "", "", s])) for i, n, s in [("101", 2, "Attended"), ("999", 3, "No Show")]])
        self.assertEqual(self.run_sync("--no-hawkin")["pat-sample"]["attendance"], [{"date": iso(2), "status": "attended"}])

    def test_coach_decisions(self):
        R = lambda **k: k
        self.w("tests.csv", ts.RESULT_COLS, [R(athlete="Pat Sample", date=iso(9), test="sprint40", value=4.71), R(athlete="Pat Sample", date=iso(2), test="sprint40", value=4.26), R(athlete="Pat Sample", date=iso(3), test="splits", t10=1.7, t25=3.25, run10="A", run25="A"), R(athlete="Pat Sample", date=iso(3), test="nope", value=1)])
        a = self.run_sync("--no-hawkin")["pat-sample"]["tests"]; self.assertEqual(len(a["sprint40"]), 2); self.assertEqual(a["splits"][0]["timing"], "electronic")
        self.w("teamwork-results.csv", ts.RESULT_COLS, [R(athlete_id="pat-sample", athlete="Pat Sample", date=iso(2), test="sprint40", value=4.26, review="discard")])
        self.assertEqual([x["value"] for x in self.run_sync("--no-hawkin")["pat-sample"]["tests"]["sprint40"]], [4.71])

    def test_two_jumps_stay_apart(self):
        self.fill(); self.w("ovr.csv", ts.RESULT_COLS, [dict(athlete="Pat Sample", date=iso(5), test="standvert", value=23.5)])
        t = self.run_sync("--no-hawkin")["pat-sample"]["tests"]
        self.assertEqual((t["vertical"][0]["value"], t["standvert"][0]["value"]), (17.7, 23.5)); self.assertEqual(len(t["vertical"]), 1)

    def test_momentum_and_opt_in(self):
        self.fill(); self.w("lean.csv", ts.RESULT_COLS, [dict(athlete="Pat Sample", date=iso(4), test="lean", value=150)])
        p = self.run_sync("--no-hawkin")["pat-sample"]
        self.assertEqual(p["tests"]["momentum"][0]["value"], 237.7)                     # 80 kg x sqrt(2 x 9.80665 x 0.45 m) = 80 x 2.971
        self.assertTrue(all(b["lean"] is None for b in p["body"])); self.assertNotIn("bodyOptIn", p); self.assertTrue(any("body_opt_in" in x["problem"] for x in self.reviews()))
        rows = list(csv.DictReader(open(self.d / "athletes.csv"))); rows[0]["body_opt_in"] = "yes"
        with open(self.d / "athletes.csv", "w", newline="") as fh: w = csv.DictWriter(fh, list(rows[0])); w.writeheader(); w.writerows(rows)
        self.assertEqual([b["lean"] for b in self.run_sync("--no-hawkin")["pat-sample"]["body"]], [None, 150])

    def test_roster_from_zenplanner(self):
        c = ["First Name", "Last Name", "Birth Date", "Status", "Medications", "Primary Instructor", "Signup Date", "Signed Documents", "Groups", "Bar Code"]
        by = lambda years: (ts.today() - timedelta(days=int(years * 365.25))).strftime("%m/%d/%Y")
        P = lambda *v: dict(zip(c, v))
        self.w("people.csv", c, [P("Pat", "Sample", by(17.2), "Member", "secret", "", "01/05/2026", "Waiver", "", "101"), P("Nova", "Madeup", by(12.5), "Member", "secret", "Seth Coach", "02/01/2026", "Waiver", "Soccer; All Girls", "201"),
            P("Grown", "Up", by(45), "Member", "", "", "", "", "", "202"), P("Old", "Friend", by(18), "Alumni", "", "", "", "", "", "203"), P("Twin", "Name", by(15), "Member", "", "", "", "", "", "204"), P("Twin", "Name", by(16), "Member", "", "", "", "", "", "205")])
        a = self.run_sync("--no-hawkin"); self.assertEqual(len(a), 3); self.assertTrue(any("--add-members" in x["what to do"] for x in self.reviews()))
        a = self.run_sync("--no-hawkin", "--add-members"); self.assertEqual(set(a), {"pat-sample", "jo-demo", "joan-demo", "nova-madeup"}); n = a["nova-madeup"]
        self.assertEqual((n["age"], n["sex"], n["sport"], n["coach"], n["group"], n["membership"]["waiver"]), (12, "F", "Soccer", "Seth", ["Middle School", "All Girls"], "signed"))
        self.assertEqual(a["pat-sample"]["memberSince"], "2026-01-05"); self.assertEqual(a["pat-sample"]["goals"], {"sprint40": 4.6})
        before = (self.d / "athletes.csv").read_text(); self.run_sync("--no-hawkin", "--add-members"); self.assertEqual(before, (self.d / "athletes.csv").read_text())
        for f in self.d.glob("*.csv"): self.assertNotIn("secret", f.read_text())
        self.assertNotIn(b"secret", (self.d / "teamwork.db").read_bytes()); self.assertTrue(any("share this name" in x["problem"] for x in self.reviews()))

    def edit(self, i, **k):
        rows = list(csv.DictReader(open(self.d / "athletes.csv"))); rows[i].update(k)
        with open(self.d / "athletes.csv", "w", newline="") as fh: w = csv.DictWriter(fh, list(rows[0])); w.writeheader(); w.writerows(rows)

    def test_grades_and_groups_move_up_alone(self):
        real = ts.today
        try:
            ts.today = lambda: ts.date(2027, 6, 30); self.edit(1, grad_year="2031", school_teams="Softball (JV); Track", club_teams="Softball, Made Up Travel"); self.edit(2, birth_date="2012-09-15", age="")
            a = self.run_sync("--no-hawkin"); self.assertEqual((a["jo-demo"]["group"], a["jo-demo"]["schoolTeams"], a["jo-demo"]["clubTeams"]), (["Middle School", "All Girls"], ["Softball (JV)", "Track"], ["Softball, Made Up Travel"]))
            self.assertEqual((a["joan-demo"]["gradYear"], a["joan-demo"]["gradEstimated"]), (2031, True))          # turned 5 after August 1, 2017, so 2012 + 19
            self.assertEqual(a["pat-sample"]["group"], ["High School"])                    # no birthday or grad year: what was typed stays
            ts.today = lambda: ts.date(2027, 7, 1); self.assertEqual(self.run_sync("--no-hawkin")["jo-demo"]["group"], ["High School", "All Girls"])
            top = list(csv.DictReader(open(self.d / "out/age_groups.csv")))[0]; self.assertEqual((top["athlete"], top["grade"], top["moved_from"], top["group_now"]), ("Jo Demo", "9", "Middle School", "High School"))
            ts.today = lambda: ts.date(2027, 7, 8); self.run_sync("--no-hawkin"); self.assertEqual(list(csv.DictReader(open(self.d / "out/age_groups.csv")))[0]["moved_on"], "2027-07-01")
        finally: ts.today = real

    def test_injuries_stay_with_coaches(self):
        self.fill(); self.edit(0, notes="private words")
        with open(self.d / "injuries.csv", "w", newline="") as fh: w = csv.writer(fh); w.writerow(ts.INJURY_COLS); w.writerows([["Pat Sample", "Surgery", "Zebra repair", "Left", "3/4/2025", "", "Go easy"], ["Nobody Known", "injury", "Zebra", "", "", "", ""]])
        h = self.run_sync("--no-hawkin")["pat-sample"]["history"]; self.assertEqual(h, [{"type": "surgery", "what": "Zebra repair", "side": "left", "date": "2025-03-04", "status": "active", "train": "Go easy"}])
        self.assertTrue(any("NOT showing" in x["problem"] for x in self.reviews())); out = self.d / "out"
        for f in ("dashboard-shared.html", "hub_metrics.csv", "hub_attendance.csv", "age_groups.csv"): self.assertNotIn("Zebra", (out / f).read_text()); self.assertNotIn("private words", (out / f).read_text())
        self.assertNotIn(b"Zebra", (self.d / "teamwork.db").read_bytes()); self.assertIn("Zebra", (out / "dashboard.html").read_text())

    def test_page_is_safe_and_folder_guard(self):
        t = (self.d / "athletes.csv").read_text().replace("Softball", "</script><b>x"); (self.d / "athletes.csv").write_text(t); self.run_sync("--no-hawkin")
        self.assertNotIn("</script><b>x", (self.d / "out/dashboard.html").read_text())
        self.assertEqual(ts.main(["--data", str(ts.HERE / "data"), "--init"]), 2)
        self.assertEqual(sqlite3.connect(self.d / "teamwork.db").execute("select count(*) from athletes").fetchone()[0], 3)

    def test_hawkin_api(self):
        s = HTTPServer(("127.0.0.1", 0), Fake); threading.Thread(target=s.serve_forever, daemon=True).start()
        os.environ.update(HAWKIN_REFRESH_TOKEN="long", HAWKIN_API_BASE=f"http://127.0.0.1:{s.server_port}", no_proxy="127.0.0.1")
        try:
            a = self.run_sync("--hawkin-days", "45")["pat-sample"]
            self.assertEqual(a["tests"]["vertical"][0]["value"], 19.7); self.assertEqual(a["tests"]["asym"][0]["value"], -11); self.assertEqual(a["body"][0]["weight"], 179.8)   # 800 N / 9.80665 x 2.20462
            self.assertEqual(self.run_sync()["pat-sample"]["tests"]["vertical"][0]["value"], 15.7)       # j2 was deleted in Hawkin
            self.assertIn("syncFrom", calls[-1])
            os.environ["HAWKIN_REFRESH_TOKEN"] = "wrong"; self.assertEqual(len(self.run_sync(code=1)["pat-sample"]["tests"]["vertical"]), 1)   # failure is reported, old data kept
        finally: s.shutdown(); s.server_close(); os.environ.pop("HAWKIN_REFRESH_TOKEN"); os.environ.pop("HAWKIN_API_BASE")

    def test_jump_days_goal_and_shared_page(self):
        self.fill(); self.run_sync("--no-hawkin")
        cols = ["Test ID", "Athlete", "Test Type", "Timestamp", "Trial", "Jump Height(m)", "Time To Takeoff(s)", "Countermovement Depth(m)", "Avg. Braking Force(N)", "Peak Braking Velocity(m/s)", "Body Weight(kg)"]
        self.w("hk2.csv", cols, [dict(zip(cols, r)) for r in (["j1", "Pat Sample", "Countermovement Jump", iso(3) + " 10:00", 1, .40, .80, -.30, 1600, -1.40, 80], ["j2", "Pat Sample", "Countermovement Jump", iso(3) + " 10:01", 2, .44, .90, -.34, 1700, -1.50, 80])])
        a = self.run_sync("--no-hawkin")["pat-sample"]; d = next(x for x in a["jumpDays"] if x["date"] == iso(3))
        self.assertEqual((d["jumps"], d["takeoff"], d["brakeVel"]), (2, .85, 1.45))
        self.assertAlmostEqual(d["height"], .42 / .0254, 1); self.assertAlmostEqual(d["depth"], .32 / .0254, 1); self.assertAlmostEqual(d["brake"], 1650 / (80 * 9.80665) * 100, 0)
        self.assertAlmostEqual(next(x["value"] for x in a["tests"]["vertical"] if x["date"] == iso(3)), .44 / .0254, 1)       # tests keep the best jump, the jump check uses the average
        rows = lambda f: (self.d / "out" / f).read_text().count('"brakeVel": 1.45') + (self.d / "out" / f).read_text().count('"brakeVel":1.45')
        self.assertEqual((rows("dashboard.html") > 0, rows("dashboard-shared.html")), (True, 0))                             # coaches only

    # ---- check-ins
    def form(self, name, kind, rows):
        """A Google Form responses file. Each row: (timestamp, name, {key: answer})."""
        qs = ts.CHECKINS[kind]; cols = ["Timestamp", "Your full name", *(q[0] for q in qs.values())]
        self.w(name, cols, [{"Timestamp": t, "Your full name": who, **{qs[k][0]: v for k, v in a.items()}} for t, who, a in rows])
    def build(self, name, rows): self.w(name, "Athlete,Email,Date,Questionnaire,Question,Response".split(","), [dict(Athlete=who, Date=d, Question=q, Response=v) for who, d, q, v in rows])
    def gform(self, n, clock="15:04:05"): return f"{D(n).month}/{D(n).day}/{D(n).year} {clock}"          # 9/5/2026 15:04:05, no leading zeros
    DAILY = dict(sleep="7.5 hours", quality="4", energy="4 - Good", soreness="2", mood="5", stress="3", hurt="No")
    WEEKLY = dict(sleep="8", practices="3", games="1", hours="9.5", effort="0", rest="2", fuel="4", recover="3", fun="5", life="4", mood="4", health="I cut back", talk="Yes", note="Zebra words")
    BLOCK = dict(block="Fall 1", enjoy="4", better="5", level="About right", loved="Zebra squats", hated="Zebra runs", helping="Sleds", next="More jumps")

    def test_checkins_from_all_three_sources(self):
        self.form("d.csv", "daily", [(self.gform(2), "pat sample", self.DAILY)]); self.form("w.csv", "weekly", [(iso(3) + "T20:00:00", "Patrick Sample", self.WEEKLY)]); self.form("b.csv", "block", [(self.gform(4), "Pat Sample", self.BLOCK)])
        self.w("tablet.csv", ["athlete_id", "athlete", "date", "kind", "sleep", "mood", "hurt", "talk", "note", "level", "next"], [dict(athlete_id="jo-demo", athlete="Jo Demo", date=iso(1), kind="daily", sleep="8", mood="4", hurt="yes"),
            dict(athlete_id="jo-demo", athlete="Jo Demo", date=iso(1), kind="weekly", mood="3", talk="no", note="'-ok"), dict(athlete_id="jo-demo", athlete="Jo Demo", date=iso(1), kind="block", level="0", next="Sleds")])
        q = ts.CHECKINS; self.build("tb.csv", [("Joan Demo", us(1), q["daily"]["sleep"][0].upper(), "7.5 hours"), ("Joan Demo", us(1), q["daily"]["soreness"][0], "4 - Good"), ("Joan Demo", us(1), q["weekly"]["recover"][0], "3"),
            ("Joan Demo", us(1), q["weekly"]["health"][0], "1 It bothered me, but I did it all"), ("Joan Demo", us(1), q["block"]["level"][0], "2 - Too hard"), ("Joan Demo", us(1), "How many hours did you sleep?", "6")])
        a = self.run_sync("--no-hawkin"); self.assertEqual(a, self.run_sync("--no-hawkin"))
        self.assertEqual(a["pat-sample"]["checkins"], [dict(date=iso(4), kind="block", block="Fall 1", enjoy=4, better=5, level=1, loved="Zebra squats", hated="Zebra runs", helping="Sleds", next="More jumps"),
            dict(date=iso(3), kind="weekly", sleep=8, practices=3, games=1, hours=9.5, effort=0, rest=2, fuel=4, recover=3, fun=5, life=4, mood=4, health=2, talk=True, note="Zebra words"),
            dict(date=iso(2), kind="daily", sleep=7.5, quality=4, energy=4, soreness=2, mood=5, stress=3, hurt=False)])
        self.assertEqual(a["jo-demo"]["checkins"], [dict(date=iso(1), kind="block", level=0, next="Sleds"), dict(date=iso(1), kind="daily", sleep=8, mood=4, hurt=True), dict(date=iso(1), kind="weekly", mood=3, talk=False, note="-ok")])
        self.assertEqual(a["joan-demo"]["checkins"], [dict(date=iso(1), kind="block", level=2), dict(date=iso(1), kind="daily", sleep=7.5, soreness=4), dict(date=iso(1), kind="weekly", recover=3, health=1)])
        self.assertEqual(a["joan-demo"]["recovery"], [{"date": iso(1), "sleep": 6, "recovery": None, "soreness": None, "strain": None}])      # only the other wording lands here
        self.assertEqual(a["pat-sample"]["recovery"], []); self.assertFalse([x for x in self.reviews() if "check-in" in x["problem"]])

    def test_latest_checkin_wins_whole(self):
        self.form("a.csv", "daily", [(self.gform(2, "16:00:00"), "Pat Sample", dict(sleep="9", mood="2")), (self.gform(2, "9:30:00"), "Pat Sample", self.DAILY)])             # later row, earlier time
        self.form("z.csv", "daily", [(self.gform(2, "8:00:00 AM"), "Patrick Sample", self.DAILY)]); self.build("tb.csv", [("Joan Demo", us(1), ts.CHECKINS["weekly"][k][0], v) for k, v in
            [("sleep", "8"), ("mood", "1"), ("note", "stale"), ("sleep", "7"), ("mood", "4")]])
        self.w("jo.csv", ["athlete_id", "athlete", "date", "kind", "sleep", "mood"], [dict(athlete="Jo Demo", date=iso(1), kind="daily", sleep=8, mood=1), dict(athlete_id="jo-demo", athlete="Jo Demo", date=iso(1), kind="daily", sleep=6)])
        for _ in range(2):
            a = self.run_sync("--no-hawkin"); self.assertEqual(a["pat-sample"]["checkins"], [dict(date=iso(2), kind="daily", sleep=9, mood=2)])
            self.assertEqual(a["joan-demo"]["checkins"], [dict(date=iso(1), kind="weekly", sleep=7, mood=4)]); self.assertEqual(a["jo-demo"]["checkins"], [dict(date=iso(1), kind="daily", sleep=6)])

    def test_bad_checkin_answers_are_dropped_and_flagged_quietly(self):
        self.form("w.csv", "weekly", [(self.gform(2), "Pat Sample", {**self.WEEKLY, "mood": "Zebra", "sleep": "17", "effort": "3.5", "talk": "maybe"}), (self.gform(-2), "Pat Sample", self.WEEKLY), (self.gform(2), "Pat Sampel", self.WEEKLY),
            ("soon", "Jo Demo", self.WEEKLY), (self.gform(2), "", self.WEEKLY), ("", "", {})])
        self.form("b.csv", "block", [(self.gform(2), "Pat Sample", {**self.BLOCK, "level": "3", "loved": "Zebra " * 90})])
        b, w = self.run_sync("--no-hawkin")["pat-sample"]["checkins"]; self.assertEqual((set(ts.CHECKINS["weekly"]) - set(w), w["fun"]), ({"mood", "sleep", "effort", "talk"}, 5)); self.assertEqual((len(b["loved"]) <= 300, "level" in b), (True, False))
        text = (self.d / "out/review.csv").read_text(); self.assertNotIn("Zebra", text); self.assertNotIn("maybe", text)
        for words in ("out of range", "in the future", "not matched", "date not readable", "no name", "too long"): self.assertIn(words, text)
        for kind, key, v in [("daily", "sleep", x) for x in ("7-8", "7:30", "-3", "30 min", "lots")] + [("daily", "mood", x) for x in ("0", "6", "45")] + [("weekly", "health", "4"), ("daily", "hurt", "Not sure")]: self.assertIsNone(ts.answer(kind, key, v), v)
        cols = ["Timestamp", "Your full name", ts.CHECKINS["daily"]["sleep"][0]]; self.w("odd.csv", cols, [dict(zip(cols, [self.gform(1), "Jo Demo", "8"]))])
        self.assertEqual(self.run_sync("--no-hawkin")["jo-demo"]["checkins"], [dict(date=iso(1), kind="daily", sleep=8)]); self.assertTrue(any("missing or reworded" in x["problem"] for x in self.reviews()))

    def test_parent_form(self):
        qs = ts.CHECKINS["parent"]; A = dict(who="Zebra Mom", sleep="6.5 hours", bed="2", screens="7", protein="1", sweets="Several times a day", confidence="4", home="3", progress="5", change="Zebra change", help="Bedtime", call="Yes", note="Zebra note")
        def form(name, who, n=2): self.w(name, ["Timestamp", ts.ATHLETE_NAME, *(q[0] for q in qs.values())], [{"Timestamp": self.gform(n), ts.ATHLETE_NAME: w, **{qs[k][0]: v for k, v in A.items()}} for w in who])
        form("p.csv", ["pat sample", "Jo Demo"]); form("p2.csv", ["Pat Sample"], 200); self.edit(0, checkin_ok="no"); a = self.run_sync("--no-hawkin"); self.assertEqual(a, self.run_sync("--no-hawkin"))
        self.assertEqual([c["date"] for c in a["pat-sample"]["checkins"]], [iso(200), iso(2)])         # kept a year, and a "no" to athlete check-ins does not stop a parent
        self.assertEqual(a["jo-demo"]["checkins"], [dict(date=iso(2), kind="parent", who="Zebra Mom", sleep=6.5, bed=2, screens=7, protein=1, sweets=3, confidence=4, home=3, progress=5, change="Zebra change", help=1, call=True, note="Zebra note")]); self.assertEqual(self.reviews(), [x for x in self.reviews() if x["source"] != "checkin" and "check-in" not in x["problem"]])
        for f in (self.d / "out").iterdir(): self.assertEqual("Zebra" in f.read_text(), f.name in ("dashboard.html", "athletes.json"), f.name)
        Y = ts.school_year(ts.today()); self.edit(0, age="18", grad_year=str(Y)); self.assertEqual(len(self.run_sync("--no-hawkin")["pat-sample"]["checkins"]), 2)       # an 18 year old senior stays in
        self.edit(0, grad_year=str(Y - 1)); self.assertEqual(self.run_sync("--no-hawkin")["pat-sample"]["checkins"], [])                                            # graduated
        self.assertFalse(ts.parent_ok(dict(age=18, gradYear=Y, gradEstimated=True))); self.assertFalse(ts.parent_ok(dict(age=20, gradYear=Y)))
        self.edit(0, grad_year=""); a = self.run_sync("--no-hawkin"); self.assertEqual(a["pat-sample"]["checkins"], []); self.assertTrue(any("18 or older" in x["problem"] and x["who"] == "Pat Sample" for x in self.reviews()))

    def test_questions_match_everywhere(self):
        root = Path(ts.__file__).resolve().parent; form, page = (root / "make_forms.gs").read_text(), (root.parent / "index.html").read_text()
        for kind, qs in ts.CHECKINS.items():
            for q in qs.values(): self.assertIn(f"['{q[0]}'", form); self.assertIn(f"'{q[0]}'", page)
        for k, words in ts.CHOICES.items(): text = "[" + ", ".join(f"'{w}'" for w in words) + "]"; self.assertIn(text, form); self.assertIn(text, page)
        self.assertIn(f'"{ts.ATHLETE_NAME}"', form)

    def test_levels_and_focus(self):
        self.edit(0, level_power="3", level_squat="7", level_hinge="2", focus="Speed", focus_2="nonsense"); a = self.run_sync("--no-hawkin")["pat-sample"]
        self.assertEqual((a["levels"], a["focus"]), ({"power": 3, "hinge": 2}, {"first": "speed", "second": None}))
        self.edit(0, level_power="", level_squat="", level_hinge="2.5", focus="abs", focus_2=""); a = self.run_sync("--no-hawkin")["pat-sample"]
        self.assertNotIn("levels", a); self.assertNotIn("focus", a); self.assertTrue(any("focus is not usable" in x["problem"] for x in self.reviews())); self.assertIn("clubspeed", ts.TESTS)

    def test_conditioning(self):
        cols = [*ts.RESULT_COLS, "proto", "pace", "minutes", "units", "avg_hr", "peak_hr", "hr_from"]; R = lambda **k: {**dict.fromkeys(cols, ""), "athlete": "Pat Sample", "date": iso(2), "minutes": 4, "hr_from": "strap", **k}
        self.w("conditioning-results.csv", cols, [R(test="subhr", value=151, proto="pace", pace="Zebra bike, 100 watts"), R(test="subhr", value=151, proto="pace", pace="Row, 120 watts"), R(test="dist", value=2400, proto="dist", pace="Run", minutes=12, units="meters", avg_hr=171, peak_hr=188), R(test="hrr60", value="", proto="pace", pace="x")])
        t = self.run_sync("--no-hawkin")["pat-sample"]["tests"]; self.assertEqual(len(t["subhr"]), 2); self.assertNotIn("hrr60", t)
        self.assertEqual({k: t["dist"][0][k] for k in ("value", "pace", "minutes", "units", "avg_hr", "peak_hr", "hr_from")}, dict(value=2400, pace="Run", minutes=12, units="meters", avg_hr=171, peak_hr=188, hr_from="strap"))
        self.assertIn("Zebra bike", (self.d / "out/dashboard.html").read_text())
        for f in ("dashboard-shared.html", "hub_metrics.csv"): text = (self.d / "out" / f).read_text(); self.assertNotIn("Zebra bike", text); self.assertNotIn("|subhr|", text); self.assertNotIn('"subhr": [', text)

    def test_checkin_times(self):
        for v, want in [("9/5/2026 15:04:05", "2026-09-05T15:04:05"), ("2026/09/05 3:04:05 PM EST", "2026-09-05T15:04:05"), ("2026-09-05 15:04:05", "2026-09-05T15:04:05"), ("9/5/2026", "2026-09-05"), ("2026-09-05", "2026-09-05"), ("soon", None), ("", None)]: self.assertEqual(ts.stamp(v), want)
        if ts.TZ: self.assertEqual(ts.stamp("2026-09-05T02:00:00Z"), "2026-09-04T22:00:00")

    def test_checkins_stay_private(self):
        self.form("w.csv", "weekly", [(self.gform(2), "Pat Sample", self.WEEKLY)]); self.form("b.csv", "block", [(self.gform(2), "Pat Sample", self.BLOCK)]); self.edit(0, checkin_ok="yes"); said = io.StringIO()
        with contextlib.redirect_stdout(said): a = self.run_sync("--no-hawkin")
        self.assertIs(a["pat-sample"]["checkinOk"], True); self.assertNotIn("checkinOk", a["jo-demo"]); self.assertNotIn("Zebra", said.getvalue())
        for f in (self.d / "out").iterdir():
            coach = f.name in ("dashboard.html", "athletes.json"); self.assertEqual("Zebra" in f.read_text(), coach, f.name)
            if not coach: self.assertNotIn('"checkins": [', f.read_text()); self.assertNotIn('"checkinOk": ', f.read_text())
        self.assertNotIn("sleep", (self.d / "out/hub_metrics.csv").read_text()); db = sqlite3.connect(self.d / "teamwork.db")
        for (t,) in db.execute("select name from sqlite_master where type='table'").fetchall(): self.assertEqual("Zebra" in str(db.execute(f"select * from {t}").fetchall()), t == "raw", t)
        self.assertEqual(db.execute("select count(*) from results").fetchone()[0], 0); db.close()

    def test_parent_ok_for_checkins(self):
        young = dict(birth_date=(ts.today() - timedelta(days=int(12.5 * 365.25))).isoformat(), age=""); self.edit(1, **young); self.edit(0, checkin_ok="no"); f = self.d / "inbox/w.csv"
        self.form("w.csv", "weekly", [(self.gform(2), who, self.WEEKLY) for who in ("Pat Sample", "Jo Demo", "Joan Demo")]); a = self.run_sync("--no-hawkin")
        self.assertEqual([len(a[k]["checkins"]) for k in ("pat-sample", "jo-demo", "joan-demo")], [0, 0, 1]); self.assertIs(a["pat-sample"]["checkinOk"], False)
        self.assertEqual([(x["who"], x["date"]) for x in self.reviews() if x["problem"] == "Parent OK needed"], [("Jo Demo", "")])
        self.assertEqual(sqlite3.connect(self.d / "teamwork.db").execute("select count(*) from raw").fetchone()[0], 1)                  # not kept in the database either
        self.edit(1, checkin_ok="Yes"); self.assertEqual(len(self.run_sync("--no-hawkin")["jo-demo"]["checkins"]), 1)
        self.edit(1, checkin_ok="no"); f.unlink(); self.assertEqual(self.run_sync("--no-hawkin")["jo-demo"]["checkins"], []); self.assertEqual((self.d / "teamwork.db").read_bytes().count(b"Zebra words"), 1)      # only Joan's is left in the file

    def test_new_tests_sports_and_head_count(self):
        new = ["cod505", "proagility", "medball", "calfraise", "hop105", "run3015", "erg2k"]; self.w("tests.csv", ts.RESULT_COLS, [dict(athlete="Pat Sample", date=iso(2), test=t, value=20) for t in new])
        self.assertEqual(set(self.run_sync("--no-hawkin")["pat-sample"]["tests"]), set(new)); c = ["First Name", "Last Name", "Birth Date", "Status", "Groups", "Bar Code"]
        groups = {"Cross Country; Track": "Cross Country", "Track and Field": "Track", "Track - Throws": "Throws", "Figure Skating": "Figure Skating", "Roller Derby": "Roller Derby", "Hyrox": "HYROX", "General Fitness, Dance": "Dance", "Attendance": "Not set", "Track": "Track"}
        self.w("people.csv", c, [dict(zip(c, ["Made", f"Up{chr(97 + i)}", "2011-01-01" if ts.today().year < 2033 else iso(5000), "Member", g, str(500 + i)])) for i, g in enumerate(groups)])
        a = self.run_sync("--no-hawkin", "--add-members"); self.assertEqual([a[f"made-up{chr(97 + i)}"]["sport"] for i in range(len(groups))], list(groups.values()))
        rows = list(csv.reader(open(self.d / "out/sports.csv"))); self.assertEqual(rows[:2], [["sport", "athletes"], ["Track", "2"]]); self.assertEqual(sum(int(n) for _, n in rows[1:]), 12); self.assertNotIn("Up", str(rows))

    def test_forms_script_matches_the_sync(self):
        text = (ts.HERE / "make_forms.gs").read_text(); part = lambda k: re.search(rf"var {k.upper()} = \[(.*?)\n\];", text, re.S)[1]
        for kind, qs in ts.CHECKINS.items():
            asked = re.findall(r"^  \['([^']+)', '(\w+)', (.*)\],?$", part(kind), re.M); self.assertEqual([x[0] for x in asked], [q[0] for q in qs.values()])
            for (key, (_, what, low, top)), (_, shape, rest) in zip(qs.items(), asked):
                if shape == "choice": self.assertEqual([ts.answer(kind, key, c) for c in re.findall(r"'([^']+)'", rest)], [False, True] if what == "yesno" else list(range(top + 1)))
                else: self.assertEqual((shape, rest.split(", ")[:2 if what != "text" else 1]), (what, [str(low), str(top)] if what != "text" else [str(top)]))


if __name__ == "__main__": unittest.main()
