# Conditioning tests with one heart rate strap

Many of the ideas here come from coach Joel Jamieson. We used only his free articles, not his book. The app is not made or approved by him.

## What Joel Jamieson recommends

- **Conditioning is more than the heart.** It also means muscle endurance, good movement, skill and pacing ([2018](https://8weeksout.com/2018/08/16/how-to-pinpoint-your-biggest-conditioning-weaknesses-so-you-can-fix-them/)).
- **Heart rate at the same work.** Hold one speed or power for 3 to 5 minutes at about 70 to 80% of max heart rate. Use the average. Lower at the same work means fitter. His chart calls a drop of more than 5 beats meaningful ([2016](https://8weeksout.com/2016/10/07/how-to-track-conditioning/)).
- **Heart rate recovery.** See how far heart rate falls in 60 seconds after hard work. Use the same body position each time (same article).
- **A timed distance test.** 12 minutes, with average heart rate, then the 60 second drop. Less fit people use a bike or elliptical ([2017](https://8weeksout.com/2017/04/26/the-ultimate-guide-to-conditioning-for-non-athletes-how-to-write-a-simple-effective-conditioning-program-for-general-population-clients/)). An older article uses a 1.5 mile run.
- **Measure max heart rate.** He says 220 minus age can miss by 10 to 15 beats, and that max differs between running and seated work ([2022](https://8weeksout.com/2022/02/03/3-ways-to-fix-heart-rate-training/)).

| His method | Work and rest he gives |
|---|---|
| Cardiac output | 20 to 60 minutes at 120 to 150 bpm ([2011, on his site, author not checked](https://8weeksout.com/2011/10/10/research-review-energy-systems-interval-training-rsa/)) |
| Tempo intervals | 10 to 15 seconds at a moderate pace, about 60 seconds easy ([2011](https://8weeksout.com/2011/06/17/tempo-intervals-mma-fitness/), [2018](https://8weeksout.com/2018/06/10/the-ultimate-recovery-boosting-interval/)) |
| High resistance intervals | Up to 10 to 12 seconds against high resistance, rest until 130 to 140 bpm ([2008](https://8weeksout.com/2008/11/29/intervals-2/)) |
| Threshold | 10 to 20 minutes within 5 beats of threshold, 5 to 10 minutes rest (same 2011 review) |

These were written mostly for adults and fighters. They are not targets for kids.

## What studies say (found through PubMed)

- **Fixed pace heart rate is the best supported test here.** A review of many team sport studies found it repeats well and goes along with endurance ([Shushan 2023](https://doi.org/10.1186/s40798-023-00564-w)). It also repeated fairly well in 139 untrained kids aged 9 to 16 ([Póvoas 2018](https://doi.org/10.1123/pes.2017-0139)).
- **The 60 second drop is noisy.** One study of 15 men found it varied 15 to 32% from test to test ([Al Haddad 2011](https://doi.org/10.1055/s-0031-1275356)). A small study found kids recover faster than young adults ([Ohuchi 2000](https://doi.org/10.1203/00006450-200003000-00008)). Never compare two people.
- **Age formulas miss.** Across youth studies, 220 minus age read about 12 beats too high ([Cicone 2019](https://doi.org/10.1080/02701367.2019.1615605)). In kids 7 to 17, both common formulas missed by about 8 to 10 beats on average ([Mahon 2010](https://doi.org/10.1080/02701367.2010.10599707)). In older adults, 220 minus age tends to read too low ([Tanaka 2001](https://doi.org/10.1016/s0735-1097(00)01054-8)).
- **Safety.** Exercise screening looks at how active a person is now, symptoms or known disease, and how hard they plan to go ([Riebe 2015](https://doi.org/10.1249/MSS.0000000000000664)). Sudden hard exercise can briefly raise heart risk in unfit people who are prone to it ([Franklin 2020](https://doi.org/10.1161/CIR.0000000000000749)).

## The four tests we use

1. **Fixed pace, 4 minutes. Start here.** Result: average heart rate in the last minute. We call 5 beats or more a change.
2. **Heart rate recovery.** One hard effort, then sit still. Result: beats dropped in 60 seconds. We call 10 beats or more a change, because this test is noisy.
3. **Timed distance, 12 minutes.** Result: distance, with average and peak heart rate. We call 5% or more a change.
4. **Intervals.** 10 seconds of moderate work, 60 seconds easy, 8 rounds. This is training, not a score.

The 10 beat and 5% cutoffs are our own starting points, not study rules. Change them in `COND` in `index.html`. Test times and words are in `PROTOCOLS`. One odd result proves nothing, so test again.

Zones show only when a real highest heart rate has been typed in or saved from an all-out test. Without one you see beats per minute only. The 80% and 90% zone lines are rough guides. We found no good proof for exact zones in kids.

## Who should do the hard tests

- **Age 13 and under, and 40 and over:** use the fixed pace test first. These ages are our careful house rule, not a study number.
- **Adults new to hard exercise,** or with a known heart, lung, kidney or blood sugar condition: get a doctor's OK first.
- **Nobody** who is ill, dizzy, has chest pain or has a doctor's limit today. A child who has fainted or had chest pain with exercise needs to see a doctor before any hard test.
- **Stop right away** for chest pain, dizziness, feeling faint, breathing that feels wrong, or if they ask. If someone collapses, call 911 and get the AED.

The app does not check anyone's heart health.

## How to use the strap

1. Wet the pads. Wear it snug on the skin, just below the chest muscles. Wipe it between people.
2. Close other apps that use the strap. Many straps talk to only one or two devices at once.
3. Use Chrome or Edge on Windows, Mac or Android. iPhone and iPad browsers do not support it ([Mozilla](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API)). There you can type numbers from a watch.
4. Tap **Conditioning test**, pick the athlete and test, then **Connect strap**. Expect to pick the strap again after reloading the page.
5. Keep it the same each time: machine, pace, minutes, time of day, sitting or standing. Heat, poor sleep and stress raise heart rate.
6. If the signal drops, the app reconnects and leaves a gap. If there is no reading within 3 seconds of the 60 second mark, it says "not captured".

**Opening the file directly:** browsers need a secure page for Bluetooth. A file opened from a computer's own disk counts as secure ([Mozilla](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts)). We checked that Chromium on Linux does not block it for security, but had no Bluetooth there to finish the check. On an Android phone, opening the file from the Files app may not work. An https page is the safer choice there.

**Privacy:** heart rate stays in this browser unless you use **Download results**, which includes test results but not charts. The weekly sync puts those results on the coach page only, never on the shared page or in the Hub file. **Clear typed results** also deletes charts and saved highest heart rates. It is never on the parent report, gym TV or team view. The last 10 charts per athlete are kept.

## Not verified

- No real strap has been tried yet. Test yours on a coach first.
- His book, paid courses, and Morpheus app zones were not used or checked.
- His 2016 chart prints "less than 5 bpm" as a good gain in recovery. It looks like a typo, so we did not use it.
- We found no study that tells us how safe all-out gym tests are for healthy kids.
- The American Academy of Pediatrics' [2021 heart screening advice](https://pubmed.ncbi.nlm.nih.gov/34155130/) was seen only as a summary.
