# Athlete check-ins

Three short forms help coaches spot a rough week early, start a conversation and plan the next block. On every 1 to 5 question, 5 is the good end.

**This is not a medical or mental health screening.** It does not diagnose anything, and nobody watches it around the clock. In danger, or thinking about self-harm: call 911, or call or text 988 any time.

## The questions, and why

**Daily (7 questions, before training)**

| Question | Why we ask |
|---|---|
| How many hours did you sleep last night? How well did you sleep? | Short or poor sleep can make training feel harder. |
| How is your energy? How do your muscles feel? | Helps a coach adjust today's work. |
| How is your mood? How stressed do you feel? | Life outside the gym counts too. |
| Does anything hurt? Pain, not just sore. | Ask before loading it. |

**Weekly (14 questions, about the last 7 days)**

| Question | Why we ask |
|---|---|
| Hours of sleep on a normal night | Shows the habit, not one bad night. |
| Team practices, games, total hours, how hard the week was | We only see the Teamwork part. This shows the whole load. |
| Full rest days, eating and drinking enough, how recovered you feel | Shows if the athlete is getting a chance to recover. |
| Enjoying the sport, things outside sport, how you felt overall | A drop over a few weeks is a reason to ask. |
| Did pain or illness change your training? | Catches problems nobody mentioned. |
| Would you like a coach to check in with you? | An easy way to ask for a talk. |
| Anything you want your coach to know? (optional) | Their own words, up to 300 characters. |

**End of block (8 questions, when a training block ends)**

| Question | Why we ask |
|---|---|
| Which training block is this? (optional) | Ties the answers to the right program. |
| How much did you enjoy this block? Is this block making you better? | Athletes work harder at training they like and believe in. |
| How hard was the training? | Too easy, about right or too hard. |
| Exercises you loved, did not like, and feel are helping most | Shows what to keep, swap or explain better. |
| What would you like more of next block? | Gives the athlete a say. |

The coach still decides the program. But answer back: tell the athlete what stays, what changes, and why.

Keep the exact wording. The sync finds answers by the question titles, listed in `sync/make_forms.gs`.

## Three ways to collect them

1. **Gym tablet.** Use the check-in screen in the dashboard, then download the check-ins file. Do not leave an athlete alone with the coach dashboard, because it shows everyone.
2. **Google Form at home.** Paste `sync/make_forms.gs` into script.google.com and run `createCheckInForms` once. It logs all four links, one for parents ([PARENTS.md](PARENTS.md)), and a private responses sheet. It has not been tried on a real account yet, so send yourself a test answer first. Athletes type their name, so the link never shows the roster.
3. **TeamBuildr.** Make a questionnaire with the same questions, word for word.

## Get the answers in

1. Google Form: open the responses sheet, click a tab (one per form), then File, Download, CSV. Do each tab that has new answers. TeamBuildr: export the Questionnaire report. Tablet: use the downloaded file.
2. Put the files in `teamwork-data/inbox` and run the weekly sync.
3. Read `out/review.csv`. It lists names that did not match and answers that could not be used, but never the answers.

Running it twice adds nothing twice. If someone sends two on the same day, the later one replaces the first. A form with a time on it beats one with only a date.

## Who can see them

- Coaches, in `out/dashboard.html` and `out/athletes.json`. Neither has a password, so do not send them out. The page shows the last 120 days.
- They are not on the gym TV or shared page, or in the Hub files.
- Raw answers also sit in the private database, the inbox files and the Google sheet. Share that sheet only with coaches who need it, and delete inbox files once they are read.

## Parent OK

- **Under 13:** get a parent's OK before the athlete fills one in. Then enter `yes` under `checkin_ok` in `athletes.csv` (add the column if it is missing). Until then, the sync leaves the answers out, removes them from its database and writes "Parent OK needed" in the review file.
- **Any age:** `no` keeps that person's check-ins out.
- The sync cannot remove answers from the inbox file, the Google sheet or TeamBuildr. Delete those by hand.
- **Tell the parents of every minor** what you ask, why, and who reads it. Teamwork should check its own legal duties; this page is not legal advice.

## When someone asks to talk

1. Check for this every time new answers come in. Reach out the same day you see it.
2. Talk somewhere others can see you but not hear you. Start with "You asked for a check-in. How are things going?"
3. Listen. Do not promise to keep a secret about safety.
4. Pain or illness: involve a parent, and send them to a doctor or athletic trainer when needed.
5. If you hear about self-harm, abuse or danger, act now. Stay with them, call 911 or 988, and tell the owner. In Indiana, any adult who suspects child abuse or neglect must report it right away: 1-800-800-5556. Tell a parent too, unless that could put the athlete at risk.

## Suggested routine

- **Daily:** only on training days, just before training. Look before the warm-up.
- **Weekly:** Sunday, then run the sync and read it before Monday.
- **End of block:** in the last session of each block. Read it before writing the next one, then answer back.
- Compare athletes with their own normal, not with each other. One low day is a reason to ask, not a verdict.
- Never punish or tease anyone over an answer. That ends the honesty.

## Research

Most of these were found through PubMed.

- **Asking works.** A review of 56 studies found that how athletes say they feel tracks training load better than many lab-style measures ([Saw 2016](https://doi.org/10.1136/bjsports-2015-094758)).
- **Hours times effort** is a sound way to size up training in teens. A pooled look at youth studies found a strong link with heart rate measures ([Liu 2023](https://doi.org/10.1186/s13102-023-00712-5)).
- **Pain and illness** follows the idea of a widely used weekly sports health survey ([Clarsen 2020](https://doi.org/10.1136/bjsports-2019-101337)). Ours is one shortened question, so it is not that survey.
- **Sleep** advice is 9 to 12 hours at ages 6 to 12, and 8 to 10 hours at ages 13 to 18 ([sleep experts, 2016](https://doi.org/10.5664/jcsm.5866)). For adults 18 to 60 it is 7 or more ([2015](https://doi.org/10.5665/sleep.4716)).
- **Rest** advice is at least one or two days off a week, and no more training hours a week than the athlete's age ([healthychildren.org](https://www.healthychildren.org/English/health-issues/injuries-emergencies/sports-injuries/Pages/Preventing-Overuse-Injuries.aspx)). That is a rule of thumb.
- **Giving athletes a say.** In 17 young hockey players, picking their own exercise order did not hurt power, and did not raise enjoyment either ([Watson 2020](https://doi.org/10.7717/peerj.10361)). So the end of block review rests mostly on good coaching experience, not strong studies.
- **Our own choices.** The short wording, the 1 to 5 scales and the points where a coach gets a flag are ours. They have not been tested in a study. Keep an eye on whether they are useful and change them.
- Under 13: US rules on collecting information from children online ask for a parent's consent ([FTC](https://www.ftc.gov/business-guidance/resources/childrens-online-privacy-protection-rule-not-just-kids-sites)). Whether that covers a gym form is a question for a lawyer.
