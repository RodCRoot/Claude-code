# Parent check-in

A 2 minute form for parents of athletes who are under 18 or still in high school, about once a month. It tells coaches what happens at home, and gives parents a way to see progress and help.

## What we ask, and why

| Question | Why |
|---|---|
| Hours of sleep, nights to bed on time | Sleep is when training pays off. The advice is 9 to 12 hours at ages 6 to 12, and 8 to 10 at 13 to 18 ([sleep experts, 2016](https://doi.org/10.5664/jcsm.5866)). |
| Nights on a phone in bed | Kids who use a device at bedtime had about twice the odds of too little sleep ([review of 20 studies](https://doi.org/10.1001/jamapediatrics.2016.2341)). |
| Protein times a day | Muscle needs it. The cutoff (2 or fewer) is our choice. |
| Sweets and sugary drinks | The American Heart Association suggests 25 grams of added sugar a day or less for kids ([2017](https://doi.org/10.1161/CIR.0000000000000439)). |
| Confidence, mood, progress, changes noticed | Shows the impact outside the gym. |
| What to back them up on, want a call, note | Gives parents a real say. |

Most study links here were read through PubMed.

## What coaches see

Under **Coach only**, then **From home**: anything that stands out, words to use with the athlete, and whether the parent's story matches the athlete's. A request for a call raises a flag.

With 5 or more families answering, **Team view** shows a topic for the whole group, like bedtime. No names. This is the best way to bring something up.

## Rules for coaches

1. **Never say a parent told you.** Ask the question you would ask anyone, or raise it with the whole group. If a kid finds out, the kid stops trusting you and the parent stops answering.
2. **Do not treat it as proof.** In one study, parents thought their teens slept more than they did ([308 teens](https://doi.org/10.2147/NSS.S38369)). A mismatch is a reason to track lights out for 3 nights.
3. **Add food. Do not ban food, and never mention weight.** In one large study, strict food rules at home went along with unhealthy weight control in teens, most clearly in boys ([2,231 teens](https://doi.org/10.1002/eat.22189)). It does not prove cause, but it is a good reason to go easy.
4. **Skipped meals, hiding food, fear of food or fast weight change:** tell the parent to call their doctor. Do not coach it.
5. **Safety comes first.** If something suggests harm or abuse, the promise to keep it quiet does not apply. See "When someone asks to talk" in [CHECKINS.md](CHECKINS.md).

## What parents get

- **On the printed report:** one way to help at home each month. It is the same tip for every family, so the report never gives a parent away.
- **An update to send:** in **From home**, open **Update to send this parent**. It lists real gains, any rise in the confidence they rated, and one thing to try. Read it, change it, copy it and send it. The dashboard never sends anything itself.

A bedtime set by a parent is a good first ask. Teens who had one slept more on school nights ([385 teens](https://doi.org/10.5665/SLEEP.1052)).

## Set it up

1. Paste `sync/make_forms.gs` into script.google.com. Run `createCheckInForms` for all four forms, or `createParentFormOnly` if you already made the athlete forms. It has not been tried on a real Google account, so send yourself a test answer first.
2. Copy the PARENT link (on the form, Send then Shorten URL gives a short one) into `parentForm` under `CONFIG` in `index.html`. It then shows on parent reports and in the update.
3. Send the link to parents by text or email, not on the gym wall.
4. Put the answers file in `teamwork-data/inbox` and run the weekly sync, like the other check-ins.

On the phone with a parent? Use **Enter a parent's answers** in **From home**.

## Privacy

- Coaches only. Never on the parent report, gym TV, shared page or Hub files.
- **Close Coach only before an athlete looks at the screen.** `dashboard.html` has no password, so do not send it out.
- Under 18, or still in high school. Seniors who are 18 or 19 stay in until July 1 after they graduate, as long as `grad_year` is filled in on the roster. After that the sync drops the answers from the page and its database. Delete the Google sheet and inbox copies by hand.
- An 18 year old is legally an adult. Tell them their parent gets this form, and stop if they say no.
- If a roster says `no` to athlete check-ins, a parent can still fill in this form. It is their own.
- If two parents answer on the same day, the later one replaces the first.
