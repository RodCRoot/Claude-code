/**
 * Teamwork athlete check-ins: makes the Daily, Weekly and End of block Google Forms and one private responses spreadsheet.
 *
 * How to use it (once):
 *   1. Go to script.google.com, choose New project, delete what is there and paste in this whole file.
 *   2. Pick createCheckInForms next to Run, press Run and allow access.
 *   3. Open the Execution log. It shows the three links to send out and the private spreadsheet link.
 * Every run makes NEW forms, so run it only once.
 *
 * NOT YET TESTED on a real Google account. Open all three links in a private window and send one test answer before sharing them.
 *
 * Do not reword the questions. The weekly sync finds answers by the exact titles, which match CHECKINS in teamwork_sync.py.
 * The name is typed, not picked from a list, so the link never shows who trains here. Email addresses are not collected.
 */
var NAME_QUESTION = 'Your full name';
var FORM_NOTE = 'Your Teamwork coaches read this. Be honest, there are no wrong answers. Coaches may not see it right away. ' +
  'If you are in danger or thinking about hurting yourself, call 911, or call or text 988 any time.';

// [title, type, ...]   number: lowest, highest.   scale: lowest, highest, low label, high label.   choice: the answers.   text: longest answer, always optional.
var DAILY = [
  ['How many hours did you sleep last night?', 'number', 0, 16],
  ['How well did you sleep?', 'scale', 1, 5, 'Very badly', 'Very well'],
  ['How is your energy?', 'scale', 1, 5, 'Worn out', 'Full of energy'],
  ['How do your muscles feel?', 'scale', 1, 5, 'Very sore', 'Fresh'],
  ['How is your mood?', 'scale', 1, 5, 'Very low', 'Great'],
  ['How stressed do you feel?', 'scale', 1, 5, 'Very stressed', 'Relaxed'],
  ['Does anything hurt? Pain, not just sore.', 'choice', ['No', 'Yes']]
];
var WEEKLY = [
  ['On a normal night this week, how many hours did you sleep?', 'number', 0, 16],
  ['How many team practices did you have?', 'number', 0, 20],
  ['How many games, meets, matches or performances?', 'number', 0, 20],
  ['About how many hours did you train or play in total, counting Teamwork?', 'number', 0, 60],
  ['How hard was your week?', 'scale', 0, 10, 'Easy', 'Hardest ever'],
  ['How many full rest days did you take?', 'number', 0, 7],
  ['Did you eat and drink enough to train well?', 'scale', 1, 5, 'Hardly ever', 'Every day'],
  ['How recovered do you feel now?', 'scale', 1, 5, 'Not at all', 'Fully'],
  ['How much did you enjoy your sport?', 'scale', 1, 5, 'Not at all', 'A lot'],
  ['How were things outside sport, like school, work, home or friends?', 'scale', 1, 5, 'Very hard', 'Great'],
  ['How did you feel overall this week?', 'scale', 1, 5, 'Very low', 'Great'],
  ['Did pain or illness change your training?', 'choice', ['No', 'It bothered me, but I did it all', 'I cut back', 'I missed training']],
  ['Would you like a coach to check in with you?', 'choice', ['No', 'Yes']],
  ['Anything you want your coach to know? (optional)', 'text', 300]
];
var BLOCK = [
  ['Which training block is this? (optional)', 'text', 60],
  ['How much did you enjoy this block?', 'scale', 1, 5, 'Not at all', 'Loved it'],
  ['Is this block making you better?', 'scale', 1, 5, 'Not at all', 'A lot'],
  ['How hard was the training?', 'choice', ['Too easy', 'About right', 'Too hard']],
  ['Which exercises did you love?', 'text', 300],
  ['Which exercises did you not like?', 'text', 300],
  ['Which exercises do you feel are helping you most?', 'text', 300],
  ['What would you like more of next block?', 'text', 300]
];

function createCheckInForms() {
  var sheet = SpreadsheetApp.create('Teamwork check-in responses (private)');
  sheet.setSpreadsheetTimeZone('America/Indiana/Indianapolis');
  var daily = buildForm_('Teamwork daily check-in', '', DAILY, sheet);
  var weekly = buildForm_('Teamwork weekly check-in', 'Think about the last 7 days.', WEEKLY, sheet);
  var block = buildForm_('Teamwork end of block review', '', BLOCK, sheet);
  Logger.log('DAILY link to send:  ' + daily.getPublishedUrl());
  Logger.log('WEEKLY link to send: ' + weekly.getPublishedUrl());
  Logger.log('BLOCK link to send:  ' + block.getPublishedUrl());
  Logger.log('Answers, coaches only, do not share: ' + sheet.getUrl());
}

function buildForm_(title, intro, questions, sheet) {
  var form = FormApp.create(title);
  form.setTitle(title).setDescription(FORM_NOTE);
  form.setCollectEmail(false).setLimitOneResponsePerUser(false).setAllowResponseEdits(false);
  form.setPublishingSummary(false);                     // athletes must never see each other's answers
  // These two are not offered on every account, so a failure here is logged and the rest still runs.
  try { form.setRequireLogin(false); } catch (e) { Logger.log('Sign-in setting not changed (normal on a personal account).'); }
  try { form.setPublished(true); } catch (e) { Logger.log('Could not publish "' + title + '" from here. If the link is closed, open the form and press Publish.'); }

  form.addTextItem().setTitle(NAME_QUESTION).setHelpText('First and last name.').setRequired(true);
  if (intro) form.addSectionHeaderItem().setTitle(intro);
  questions.forEach(function (q) { addQuestion_(form, q); });
  form.setDestination(FormApp.DestinationType.SPREADSHEET, sheet.getId());
  return form;
}

function addQuestion_(form, q) {
  var title = q[0], type = q[1];
  if (type === 'number') {
    var help = 'A number from ' + q[2] + ' to ' + q[3] + '.';
    form.addTextItem().setTitle(title).setHelpText(help).setRequired(true)
      .setValidation(FormApp.createTextValidation().setHelpText(help).requireNumberBetween(q[2], q[3]).build());
  } else if (type === 'scale') {
    form.addScaleItem().setTitle(title).setBounds(q[2], q[3]).setLabels(q[4], q[5]).setRequired(true);
  } else if (type === 'choice') {
    form.addMultipleChoiceItem().setTitle(title).setChoiceValues(q[2]).setRequired(true);
  } else {
    form.addTextItem().setTitle(title).setRequired(false)
      .setValidation(FormApp.createTextValidation().setHelpText('Keep it under ' + q[2] + ' characters.').requireTextLengthLessThanOrEqualTo(q[2]).build());
  }
}
