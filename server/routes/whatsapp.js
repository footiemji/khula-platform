const express = require('express');
const crypto = require('crypto');
const db = require('../lib/db');
const { sendWhatsAppMessage } = require('../lib/whatsappSender');
const { createApplication, signApplication, getPublicAppUrl } = require('../lib/applicationEngine');
const { isValidSAIdChecksum, findExistingApplication } = require('../lib/hardGates');
const { matchBankName } = require('../lib/bankCodes');
const { sendWhatsAppList, sendWhatsAppButtons, sendWhatsAppCtaUrl, sendWhatsAppDocument } = require('../lib/whatsappSender');

const router = express.Router();

// Serializes processing per phone number. Without this, two messages
// arriving close together from the same person (someone typing quickly,
// or a retry from Meta) can interleave — both webhook calls read the
// session before either has finished writing its update, so the second
// message gets processed against stale state instead of the first
// message's result. Different phone numbers still process fully in
// parallel; only messages from the SAME conversation are forced to wait
// their turn.
const sessionQueues = new Map();

function runSerialized(phone, task) {
  const previous = sessionQueues.get(phone) || Promise.resolve();
  const next = previous.then(task, task); // run task regardless of whether the previous one threw
  sessionQueues.set(phone, next.catch(() => {})); // don't let one failure jam the queue for future messages
  return next;
}

const TOTAL_SECTIONS = 6;
const SECTION_TITLES = {
  1: 'Personal details',
  2: 'About you',
  3: 'Employment & income',
  4: 'Loan details',
  5: 'Banking details for payout',
  6: 'Review & declarations',
};
function sectionBanner(num) {
  return `SECTION ${num} OF ${TOTAL_SECTIONS} — ${SECTION_TITLES[num].toUpperCase()}`;
}

const MARITAL_LABELS = {
  single: 'Single',
  married_in_community: 'Married in community of property',
  married_out_of_community: 'Married out of community of property',
  divorced_widowed: 'Divorced / widowed',
};
const RESIDENTIAL_LABELS = {
  own_bonded: 'Own home (bond)',
  own_paid_off: 'Own home (paid off)',
  renting: 'Renting',
  living_with_family: 'Living with family',
};
const EMPLOYMENT_LABELS = {
  formal_permanent: 'Permanent employee',
  formal_contract: 'Contract employee',
  self_employed: 'Self-employed',
  informal: 'Informal / piece work',
  unemployed: 'Unemployed',
};

function fmtR(n) {
  const num = Number(n) || 0;
  return `R${num.toLocaleString('en-ZA')}`;
}

// ---------------------------------------------------------------------------
// GET /api/whatsapp/webhook — Meta's verification handshake.
// When you register this URL in the Meta App Dashboard, it calls this with
// hub.mode / hub.verify_token / hub.challenge and expects the challenge back.
// ---------------------------------------------------------------------------
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ---------------------------------------------------------------------------
// Verifies Meta's X-Hub-Signature-256 header before anything in this
// webhook is trusted. Without this, this POST endpoint's URL is the ONLY
// thing standing between the internet and this entire WhatsApp
// conversation engine: /api/whatsapp/webhook is public (has to be, for
// Meta to reach it) and predictable, so anyone who finds it can POST a
// forged payload claiming to be an inbound message from any phone number —
// including someone else's. The whole reason OTP verification is skipped
// on the WhatsApp channel (see server/lib/otp.js's header comment) is that
// "this message arrived via WhatsApp" is treated as proof the sender
// controls that number. That assumption is only true if this webhook
// actually only accepts traffic from Meta — which, until this check
// existed, it did not. Meta signs every webhook POST body with your app's
// secret (App Dashboard → Settings → Basic → App Secret, NOT the page
// access token) using HMAC-SHA256; this recomputes that signature over
// the exact raw bytes received (see index.js's express.json `verify`
// callback for why it has to be the raw bytes, not the re-serialized
// JSON) and rejects anything that doesn't match.
function verifyMetaSignature(req, res, next) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) {
    // No secret configured — most likely local/dev testing before a real
    // Meta app exists. Loud and unmissable rather than a silent gap, since
    // this is the one setting that, left unset in production, undoes the
    // entire point of this function.
    console.warn('[WhatsApp webhook] WHATSAPP_APP_SECRET is not set — skipping signature verification. This is NOT safe in production: set it before going live.');
    return next();
  }

  const signatureHeader = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.alloc(0)).digest('hex');

  const sigBuf = Buffer.from(signatureHeader);
  const expectedBuf = Buffer.from(expected);
  // timingSafeEqual throws on mismatched lengths rather than just
  // returning false — a missing/malformed header must not crash the
  // request, it must be rejected, so the length check comes first.
  const valid = sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);

  if (!valid) {
    console.error('[WhatsApp webhook] Rejected: invalid or missing X-Hub-Signature-256 — this request did not come from Meta.');
    return res.sendStatus(403);
  }
  return next();
}

// ---------------------------------------------------------------------------
// POST /api/whatsapp/webhook — inbound messages land here.
// This is a minimal, dependency-free conversational state machine that walks
// a borrower through the same fields as the web widget, one WhatsApp message
// at a time. Swap `sendWhatsAppMessage` for real Graph API calls once you
// have WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID (see README).
// ---------------------------------------------------------------------------
router.post('/webhook', verifyMetaSignature, async (req, res) => {
  // Acknowledge immediately — Meta requires a fast 200 regardless of
  // processing outcome, or it will retry and duplicate messages.
  res.sendStatus(200);

  const entry = req.body?.entry?.[0];
  const change = entry?.changes?.[0]?.value;

  // Delivery status updates — sent/delivered/read/failed — arrive on this
  // SAME webhook, as a `statuses` array rather than `messages`. This is
  // the only place a real delivery failure reason actually shows up: the
  // send API call can return a message ID successfully (meaning Meta
  // accepted the request) while the message still never reaches the
  // phone — e.g. because the 24-hour customer-service window closed, or
  // the recipient isn't reachable on WhatsApp. Logging these is what
  // turns "message not received, no idea why" into an actual diagnosis
  // instead of a guess.
  const statuses = change?.statuses;
  if (statuses && statuses.length) {
    statuses.forEach((s) => {
      if (s.status === 'failed') {
        const errorDetail = (s.errors || []).map((e) => `${e.code}: ${e.title}${e.message ? ' — ' + e.message : ''}`).join('; ');
        console.error(`[WhatsApp DELIVERY FAILED -> ${s.recipient_id}] message ${s.id}: ${errorDetail || 'no error detail provided'}`);
      } else {
        console.log(`[WhatsApp STATUS -> ${s.recipient_id}] message ${s.id}: ${s.status}`);
      }
    });
  }

  const message = change?.messages?.[0];
  if (!message) return; // no inbound message on this webhook call (e.g. it was a status update, handled above)

  const from = message.from; // WhatsApp user's phone number (E.164, no +)
  // Tapping a list/button option comes back as message.interactive.*_reply.id
  // rather than a text body — extract whichever applies. Using the
  // semantic id (e.g. "single", "married_in_community") set when the list
  // was sent means the conversation handlers below don't need a separate
  // lookup table to interpret a tapped reply versus typed text.
  const text = (
    message.interactive?.list_reply?.id ||
    message.interactive?.button_reply?.id ||
    message.text?.body ||
    ''
  ).trim();

  runSerialized(from, async () => {
    const { session, isNew } = await getOrCreateSession(from);

    // A brand-new conversation during a pause gets told plainly, not left
    // to fill out a whole application before finding out at the end.
    // Existing conversations, AND anyone with an existing application
    // under this phone number even if this is their first WhatsApp
    // message about it (e.g. they applied via web, never messaged
    // WhatsApp before) are untouched — the pause is about blocking NEW
    // intake, not blocking people who already have something in progress.
    if (isNew) {
      const hasExistingApplication = await db.find('applications', (a) => a.phoneNumber === from);
      if (hasExistingApplication) {
        // Route straight to their real status, same as the 'done' case
        // does — a brand-new session shouldn't mean a brand-new person if
        // they already have an application under this number.
        const reply = await checkExistingOrOfferFresh(session);
        await sendReply(from, reply);
        return;
      }
      if (process.env.APPLICATIONS_PAUSED === 'true') {
        await sendWhatsAppMessage(from, "We're not accepting new applications right now — check back soon. Reply here anytime and we'll let you know when we reopen.");
        return;
      }
    }

    // Two independent safety nets against a stale, abandoned conversation
    // permanently intercepting every future message from that number —
    // this is exactly what happened when a session stuck mid-application
    // (e.g. at the ID-number step) kept swallowing "Hi" and "LOAN" weeks
    // later, since sessions never expired on their own.
    //
    // 1. An explicit, deliberate reset keyword — exact match only, never a
    //    substring, so someone genuinely answering "car loan repayment" as
    //    their loan purpose is never mistaken for wanting to start over.
    const RESET_KEYWORDS = ['loan', 'hi', 'hello', 'start'];
    const isResetKeyword = RESET_KEYWORDS.includes(text.toLowerCase().trim());

    // 2. A staleness timeout — if a session has sat untouched for a while,
    //    the safest assumption is that the person walked away and is
    //    starting fresh now, not continuing exactly where a much earlier
    //    attempt left off.
    const STALE_AFTER_MS = 30 * 60 * 1000; // 30 minutes
    const isStale = !isNew && Date.now() - new Date(session.updatedAt).getTime() > STALE_AFTER_MS;

    if (!isNew && session.step !== 'welcome' && session.step !== 'done' && (isResetKeyword || isStale)) {
      // Route through the SAME existing-application lookup the 'done'
      // case uses, rather than blindly wiping to a blank slate. This is
      // the fix for a real regression: without this check, someone who'd
      // already applied, been approved, and uploaded documents — then
      // came back later to check in — got reset to "what's your full
      // name?" instead of shown their actual status. A stuck/abandoned
      // session with no real application behind it (the original bug this
      // was built to fix) still correctly falls through to a fresh start,
      // since checkExistingOrOfferFresh finds nothing and offers exactly
      // that.
      const reply = await checkExistingOrOfferFresh(session);
      await sendReply(from, reply);
      return;
    }

    // If this is a brand-new conversation AND there's a recent, unverified
    // OTP request for this number, they almost certainly got here by
    // tapping the "message us first" link from the website — not by
    // deciding to apply natively on WhatsApp. Launching the full
    // application flow in that case is exactly what caused the reported
    // confusion: people end up mid-conversation on WhatsApp with no clear
    // signal to go back, so most just... stay. Redirect them explicitly
    // instead, while still leaving the door open to continue right here
    // if that's what they'd rather do.
    if (isNew && text.length > 0) {
      const recentOtp = await db.find(
        'otp_verifications',
        (o) => o.phone === from && !o.verified && Date.now() - new Date(o.createdAt).getTime() < 10 * 60 * 1000
      );
      if (recentOtp) {
        session.step = 'post_web_redirect';
        session.data.redirectedAt = new Date().toISOString();
        await saveSession(session);
        await sendWhatsAppMessage(
          from,
          "Thanks — you're all set! Head back to the website to continue your application.\n\nPrefer to finish here on WhatsApp instead? Just reply with your full name and we'll carry on right here."
        );
        return;
      }
    }

    const reply = await advanceConversation(session, text);
    await sendReply(from, reply);
  });
});

// Dispatches an advanceConversation() result to the right WhatsApp send
// function. Most steps just return a plain string (sent as normal text};
// steps with a small, fixed set of options return a small descriptor
// object instead, so the customer gets a real tappable list/buttons
// rather than being asked to type a number — this is what actually fixes
// "reply with 1-4", not just clearer wording around it. A step that needs
// to send more than one message (e.g. a section banner followed by the
// actual question) returns an array, sent in order.
async function sendReply(to, reply) {
  if (Array.isArray(reply)) {
    for (const part of reply) {
      await sendReply(to, part);
    }
    return;
  }
  if (typeof reply === 'string') {
    return sendWhatsAppMessage(to, reply);
  }
  if (reply.interactive === 'list') {
    return sendWhatsAppList(to, reply.body, reply.buttonLabel || 'Select', reply.options);
  }
  if (reply.interactive === 'buttons') {
    return sendWhatsAppButtons(to, reply.body, reply.options);
  }
  if (reply.interactive === 'cta') {
    return sendWhatsAppCtaUrl(to, reply.body, reply.buttonLabel, reply.url);
  }
  return sendWhatsAppMessage(to, String(reply));
}

function getOrCreateSession(phone) {
  return (async () => {
    let session = await db.find('conversations', (c) => c.phone === phone);
    if (session) return { session, isNew: false };
    session = { phone, step: 'welcome', data: {}, updatedAt: new Date().toISOString() };
    await db.insert('conversations', session);
    return { session, isNew: true };
  })();
}

async function saveSession(session) {
  await db.update('conversations', (c) => c.phone === session.phone, () => ({ ...session, updatedAt: new Date().toISOString() }));
}

// A tiny, readable state machine. Each step reads the user's last reply,
// stores it, and asks the next question. On the final step it calls the
// same engine (server/lib/applicationEngine.js) the web widget and agent
// console use — one shared path, so a hard gate or consent requirement
// added there applies here too, not just on the other channels.
//
// The ~25 questions are grouped into the same 6 sections as the web
// widget (announced with a short banner message at the start of each),
// and a final review-and-declarations step shows everything captured
// before anything is actually submitted — mirroring the web flow so a
// customer who switches channels mid-application sees the same shape of
// conversation either way.
async function advanceConversation(session, text) {
  switch (session.step) {
    case 'post_web_redirect': {
      // Someone who was told "head back to the website" and then messaged
      // again. If it's soon after (they're clearly choosing to continue
      // here instead), treat their message as the start of a native
      // WhatsApp application. If it's been a while, they probably went
      // back to the website, finished there, and are now messaging for an
      // unrelated reason (a status check, a question) — don't wrongly
      // swallow that as if it were their name.
      const redirectedAt = new Date(session.data.redirectedAt || 0);
      const minutesSinceRedirect = (Date.now() - redirectedAt.getTime()) / (1000 * 60);
      if (minutesSinceRedirect < 30) {
        session.data.fullName = text;
        session.step = 'ask_id';
        await saveSession(session);
        return `Thanks ${text.split(' ')[0]}. What's your 13-digit South African ID number? (This stays private and is only used to verify your identity.)`;
      }
      return await checkExistingOrOfferFresh(session);
    }

    case 'welcome':
      session.step = 'ask_name';
      await saveSession(session);
      return [
        "Welcome to Khula Financial Services 🌱 Grow. Thrive. Rise.\n\nI'll take you through your application in 6 short sections — personal details, your situation, employment, the loan itself, your banking details, and a final review before you submit. It usually takes about 5 minutes.",
        sectionBanner(1),
        "What's your full name, as it appears on your ID?",
      ];

    case 'ask_name':
      session.data.fullName = text;
      session.step = 'ask_id';
      await saveSession(session);
      return `Thanks ${text.split(' ')[0]}. What's your 13-digit South African ID number? (This stays private and is only used to verify your identity.)`;

    case 'ask_id': {
      const idCandidate = text.replace(/\s/g, '');
      if (!/^\d{13}$/.test(idCandidate)) {
        return "That doesn't look like a valid 13-digit ID number. Please try again.";
      }
      // Catches a mistyped or fabricated ID right here, on the same message
      // — same reasoning as the duplicate-application check just below:
      // this is also re-checked authoritatively in applicationEngine.js at
      // final submission, so this is a UX improvement, not the real gate.
      if (!isValidSAIdChecksum(idCandidate)) {
        return "That ID number doesn't look valid — please double-check the digits and try again.";
      }
      session.data.idNumber = idCandidate;

      // Check for a duplicate/pending application HERE — right after ID
      // is captured, with phone already known from the conversation
      // itself — rather than only at the very end after 15 more
      // questions. See server/lib/hardGates.js's findExistingApplication.
      const existing = await findExistingApplication(session.data.idNumber, session.phone);
      if (existing) {
        session.step = 'done';
        await saveSession(session);
        return `⚠️ You already have ${existing.status === 'active' ? 'an active loan' : 'a pending application'} with Khula (reference ${existing.reference}). Please wait for that to be resolved before applying again.`;
      }

      session.step = 'ask_marital_status';
      await saveSession(session);
      return [
        sectionBanner(2),
        {
          interactive: 'list',
          body: 'What is your marital status?',
          buttonLabel: 'Select',
          options: [
            { id: 'single', title: 'Single' },
            { id: 'married_in_community', title: 'Married in community' },
            { id: 'married_out_of_community', title: 'Married out of comm.' },
            { id: 'divorced_widowed', title: 'Divorced/widowed' },
          ],
        },
      ];
    }

    case 'ask_marital_status': {
      const valid = ['single', 'married_in_community', 'married_out_of_community', 'divorced_widowed'];
      if (!valid.includes(text)) {
        return { interactive: 'list', body: 'Please pick one from the list.', buttonLabel: 'Select', options: valid.map((v) => ({ id: v, title: v.replace(/_/g, ' ') })) };
      }
      session.data.maritalStatus = text;
      session.step = 'ask_residential_status';
      await saveSession(session);
      return {
        interactive: 'list',
        body: 'And your living situation?',
        buttonLabel: 'Select',
        options: [
          { id: 'own_bonded', title: 'Own home (bond)' },
          { id: 'own_paid_off', title: 'Own home (paid off)' },
          { id: 'renting', title: 'Renting' },
          { id: 'living_with_family', title: 'Living with family' },
        ],
      };
    }

    case 'ask_residential_status': {
      const valid = ['own_bonded', 'own_paid_off', 'renting', 'living_with_family'];
      if (!valid.includes(text)) {
        return { interactive: 'list', body: 'Please pick one from the list.', buttonLabel: 'Select', options: valid.map((v) => ({ id: v, title: v.replace(/_/g, ' ') })) };
      }
      session.data.residentialStatus = text;
      session.step = 'ask_debt_review';
      await saveSession(session);
      return {
        interactive: 'buttons',
        body: "One important question: are you currently under debt review?",
        options: [{ id: 'no', title: 'No' }, { id: 'yes', title: 'Yes' }],
      };
    }

    case 'ask_debt_review':
      session.data.underDebtReview = text === 'yes' || /^y(es)?$/i.test(text.trim());
      if (session.data.underDebtReview) {
        session.step = 'done';
        await saveSession(session);
        return "We're not able to proceed with an application while you're under debt review — this is a legal requirement, not a Khula policy choice. Once your debt review has ended, we'd be glad to help.";
      }
      session.step = 'ask_employment';
      await saveSession(session);
      return [
        sectionBanner(3),
        {
          interactive: 'list',
          body: 'What best describes your employment?',
          buttonLabel: 'Select',
          options: [
            { id: 'formal_permanent', title: 'Permanent employee' },
            { id: 'formal_contract', title: 'Contract employee' },
            { id: 'self_employed', title: 'Self-employed' },
            { id: 'informal', title: 'Informal/piece work' },
            { id: 'unemployed', title: 'Unemployed' },
          ],
        },
      ];

    case 'ask_employment': {
      const valid = ['formal_permanent', 'formal_contract', 'self_employed', 'informal', 'unemployed'];
      if (!valid.includes(text)) {
        return { interactive: 'list', body: 'Please pick one from the list.', buttonLabel: 'Select', options: valid.map((v) => ({ id: v, title: v.replace(/_/g, ' ') })) };
      }
      session.data.employmentType = text;
      session.step = 'ask_employer_name';
      await saveSession(session);
      return "What's your employer or business name? (Reply 'skip' if you're self-employed or do informal work with no fixed employer.)";
    }

    case 'ask_employer_name': {
      if (/^skip$/i.test(text.trim())) {
        session.data.employerName = null;
        session.data.employerPhone = null;
        session.step = 'ask_months_employed';
        await saveSession(session);
        return 'How many months have you been in your current job or business?';
      }
      session.data.employerName = text.trim();
      session.step = 'ask_employer_phone';
      await saveSession(session);
      return "And their phone number? (Reply 'skip' if you don't have one.)";
    }

    case 'ask_employer_phone':
      session.data.employerPhone = /^skip$/i.test(text.trim()) ? null : text.trim();
      session.step = 'ask_months_employed';
      await saveSession(session);
      return 'How many months have you been in your current job or business?';

    case 'ask_months_employed': {
      const monthsMatch = text.match(/\d+/);
      if (!monthsMatch) return 'Please reply with just the number of months, e.g. 18';
      session.data.monthsEmployed = parseInt(monthsMatch[0], 10);
      session.step = 'ask_salary_date';
      await saveSession(session);
      return "What day of the month do you usually get paid? (e.g. 25, or reply 'last' if it's the last working day of the month)";
    }

    case 'ask_salary_date':
      session.data.salaryPaymentDate = text.trim();
      session.step = 'ask_income';
      await saveSession(session);
      return "What's your average NET monthly income, after tax, in Rand? For example: 8500";

    case 'ask_income': {
      const income = Number(text.replace(/[^\d.]/g, ''));
      if (!income || income <= 0) return 'Please send just the number, e.g. 8500';
      session.data.netMonthlyIncome = income;
      session.step = 'ask_commission_overtime';
      await saveSession(session);
      return "Do you earn any regular commission or overtime? If so, reply with the average monthly Rand amount over the last 3 months — otherwise reply 0.";
    }

    case 'ask_commission_overtime': {
      const amount = Number(text.replace(/[^\d.]/g, ''));
      if (isNaN(amount)) return "Please reply with a number, or '0' if none.";
      session.data.averageCommission3mo = amount;
      session.data.averageOvertime3mo = 0;
      session.step = 'ask_expenses';
      await saveSession(session);
      return "What are your average monthly living expenses — rent, food, transport and similar? (Not including other loan repayments, which we'll ask about next.)";
    }

    case 'ask_expenses': {
      const expenses = Number(text.replace(/[^\d.]/g, ''));
      if (expenses == null || isNaN(expenses) || expenses < 0) return 'Please send just the number, e.g. 4200';
      session.data.monthlyExpenses = expenses;
      session.data.existingDebts = [];
      session.step = 'ask_debt_has_any';
      await saveSession(session);
      return {
        interactive: 'buttons',
        body: 'Do you currently have any other loans or accounts you pay monthly — a personal loan, store card, vehicle finance, and so on?',
        options: [{ id: 'none', title: 'No, none' }, { id: 'yes', title: 'Yes, add one' }],
      };
    }

    case 'ask_debt_has_any':
      if (text === 'none' || /^no(ne)?$/i.test(text.trim())) {
        return await startLoanDetailsSection(session);
      }
      session.data._debtDraft = {};
      session.step = 'ask_debt_provider';
      await saveSession(session);
      return 'Who is it with? (e.g. Capfin, a store card, a family loan)';

    case 'ask_debt_provider':
      session.data._debtDraft.provider = text.trim();
      session.step = 'ask_debt_type';
      await saveSession(session);
      return {
        interactive: 'list',
        body: 'What kind of debt is this?',
        buttonLabel: 'Select',
        options: [
          { id: 'Personal loan', title: 'Personal loan' },
          { id: 'Store/credit card', title: 'Store or credit card' },
          { id: 'Vehicle finance', title: 'Vehicle finance' },
          { id: 'Other', title: 'Other' },
        ],
      };

    case 'ask_debt_type':
      session.data._debtDraft.type = text.trim();
      session.step = 'ask_debt_balance';
      await saveSession(session);
      return 'Roughly how much do you still owe on it, in Rand?';

    case 'ask_debt_balance': {
      const balance = Number(text.replace(/[^\d.]/g, ''));
      if (isNaN(balance)) return 'Please reply with just the number, e.g. 5000';
      session.data._debtDraft.balance = balance;
      session.step = 'ask_debt_instalment';
      await saveSession(session);
      return "And what's the monthly instalment on it?";
    }

    case 'ask_debt_instalment': {
      const instalment = Number(text.replace(/[^\d.]/g, ''));
      if (isNaN(instalment)) return 'Please reply with just the number, e.g. 800';
      session.data._debtDraft.instalment = instalment;
      session.data.existingDebts.push(session.data._debtDraft);
      session.data._debtDraft = null;
      session.step = 'ask_debt_another';
      await saveSession(session);
      return {
        interactive: 'buttons',
        body: `Got it — added. Any other accounts to add? (${session.data.existingDebts.length} added so far)`,
        options: [{ id: 'yes', title: 'Yes, add another' }, { id: 'no', title: "No, that's all" }],
      };
    }

    case 'ask_debt_another':
      if (text === 'yes' || /^y(es)?$/i.test(text.trim())) {
        session.data._debtDraft = {};
        session.step = 'ask_debt_provider';
        await saveSession(session);
        return 'Who is it with?';
      }
      return await startLoanDetailsSection(session);

    case 'ask_amount': {
      const amount = Number(text.replace(/[^\d.]/g, ''));
      if (!amount) return 'Please send just the number, e.g. 800';
      const min = Number(process.env.MIN_LOAN_AMOUNT) || 500;
      const max = Number(process.env.MAX_LOAN_AMOUNT) || 1000;
      if (amount < min || amount > max) {
        return `We can currently offer between ${fmtR(min)} and ${fmtR(max)}. Please choose an amount in that range.`;
      }
      // Salary advance — always due at month-end, no term to choose.
      session.data.requestedAmount = amount;
      session.data.termMonths = 1;
      session.step = 'ask_purpose';
      await saveSession(session);
      return "What's the advance for? (e.g. emergency, school fees, medical, groceries)";
    }

    case 'ask_purpose':
      session.data.loanPurpose = text;
      session.step = 'ask_bank_holder';
      await saveSession(session);
      return [
        sectionBanner(5),
        "This account must be in your own name, so we can pay your loan directly to you. What's the account holder's full name?",
      ];

    case 'ask_bank_holder':
      session.data.bankAccountHolder = text;
      session.step = 'ask_bank_name';
      await saveSession(session);
      return {
        interactive: 'list',
        body: 'Which bank?',
        buttonLabel: 'Select bank',
        // WhatsApp lists cap out at 10 rows total — trimmed to the 9 most
        // commonly used banks plus "Other" rather than the full list the
        // web/agent dropdowns can show, which don't have that limit.
        options: [
          { id: 'Absa', title: 'Absa' },
          { id: 'African Bank', title: 'African Bank' },
          { id: 'Capitec', title: 'Capitec' },
          { id: 'Discovery Bank', title: 'Discovery Bank' },
          { id: 'FNB', title: 'FNB' },
          { id: 'Investec', title: 'Investec' },
          { id: 'Nedbank', title: 'Nedbank' },
          { id: 'Standard Bank', title: 'Standard Bank' },
          { id: 'TymeBank', title: 'TymeBank' },
          { id: 'Other', title: 'Other' },
        ],
      };

    case 'ask_bank_name': {
      if (text === 'Other') {
        session.step = 'ask_bank_name_other';
        await saveSession(session);
        return "No problem — please type your bank's name.";
      }
      session.data.bankName = text;
      const matched = matchBankName(text);
      session.step = 'ask_account_number';
      if (matched && matched.branchCode) {
        // Recognised bank — branch code is universal, so there's no need
        // to ask for it at all.
        session.data.branchCode = matched.branchCode;
        session.data.bankName = matched.name; // use the canonical name, not whatever variant they typed
        session.data.branchCodeAutoFilled = true;
        await saveSession(session);
        return `Got it — ${matched.name} (branch code ${matched.branchCode} filled in automatically). Account number?`;
      }
      await saveSession(session);
      return 'Account number?';
    }

    case 'ask_bank_name_other': {
      session.data.bankName = text;
      const matched = matchBankName(text);
      session.step = 'ask_account_number';
      if (matched && matched.branchCode) {
        session.data.branchCode = matched.branchCode;
        session.data.bankName = matched.name;
        session.data.branchCodeAutoFilled = true;
        await saveSession(session);
        return `Got it — ${matched.name} (branch code ${matched.branchCode} filled in automatically). Account number?`;
      }
      await saveSession(session);
      return 'Account number?';
    }

    case 'ask_account_number': {
      const acc = text.replace(/\s/g, '');
      if (!/^\d{6,17}$/.test(acc)) return "That doesn't look like a valid account number. Please try again.";
      session.data.accountNumber = acc;
      if (session.data.branchCodeAutoFilled) {
        // Already have the branch code — skip straight to the review.
        return await showReview(session);
      }
      session.step = 'ask_branch_code';
      await saveSession(session);
      return 'Branch code? (reply "skip" if you don\'t have it handy)';
    }

    case 'ask_branch_code':
      session.data.branchCode = /^skip$/i.test(text.trim()) ? null : text.replace(/\s/g, '');
      return await showReview(session);

    case 'ask_review':
      if (text === 'agree' || /^(agree|confirm|yes)$/i.test(text.trim())) {
        session.data.popiaConsent = true;
        session.data.creditBureauConsent = true;
        session.data.declarationsAccepted = true;
        session.step = 'done';
        await saveSession(session);
        return await finalizeApplication(session);
      }
      if (text === 'stop' || /^(stop|restart|start over)$/i.test(text.trim())) {
        session.step = 'welcome';
        session.data = {};
        await saveSession(session);
        return "No problem — reply START whenever you'd like to begin a new application.";
      }
      return {
        interactive: 'buttons',
        body: 'Please confirm the details above are correct, or start over if something needs to change.',
        options: [{ id: 'agree', title: 'Confirm & submit' }, { id: 'stop', title: 'Start over' }],
      };

    case 'done':
    default: {
      // Someone messaging after "done" almost always means they're
      // checking in on an application they already submitted — not
      // starting fresh. Blindly resetting here (the old behaviour) broke
      // the platform's own promise to "message us anytime to check your
      // status": there was no status check at all, just a silent restart.
      return await checkExistingOrOfferFresh(session);
    }

    case 'awaiting_sign_name': {
      if (!/^sign$/i.test(text.trim())) {
        // They typed something other than "SIGN" — treat it as their
        // typed-name signature directly, so "reply SIGN" isn't a hard
        // requirement if they just type their name straight away.
        const result = await signApplication(session.data.signingReference, text, null);
        session.step = 'welcome';
        session.data = {};
        await saveSession(session);
        if (!result.ok) return `${result.error} Message us here if you need help.`;
        return `Signed! Reference ${result.application.reference}. We'll send a debit order mandate request to your bank next — confirm it there, and your funds are released once that's confirmed. You can cancel at no cost until ${result.reconsiderationDeadline.toLocaleDateString('en-ZA')}.`;
      }
      return "Please type your full name exactly as it appears on your application — that's your signature.";
    }
  }
}

async function startLoanDetailsSection(session) {
  session.step = 'ask_amount';
  await saveSession(session);
  const min = Number(process.env.MIN_LOAN_AMOUNT) || 500;
  const max = Number(process.env.MAX_LOAN_AMOUNT) || 1000;
  return [
    sectionBanner(4),
    `How much would you like to borrow? (Between ${fmtR(min)} and ${fmtR(max)})`,
  ];
}

// The review screen: everything the applicant has entered, in one message,
// with the consent declarations attached right at the end — exactly where
// they belong in a normal bank application (next to the final "submit",
// not bundled in mid-flow before employment is even asked about). This is
// the one chance to catch a typo'd ID number or the wrong bank account
// before it's actually submitted.
async function showReview(session) {
  session.step = 'ask_review';
  await saveSession(session);
  const d = session.data;
  const debtsLine = (d.existingDebts && d.existingDebts.length)
    ? d.existingDebts.map((x) => `  • ${x.provider} (${x.type}) — owes ${fmtR(x.balance)}, ${fmtR(x.instalment)}/month`).join('\n')
    : '  • None';

  const summary =
    `${sectionBanner(6)}\n\nPlease check everything below before you submit:\n\n` +
    `PERSONAL\n` +
    `  Name: ${d.fullName}\n` +
    `  ID number: ${d.idNumber}\n` +
    `  Marital status: ${MARITAL_LABELS[d.maritalStatus] || d.maritalStatus}\n` +
    `  Living situation: ${RESIDENTIAL_LABELS[d.residentialStatus] || d.residentialStatus}\n\n` +
    `EMPLOYMENT & INCOME\n` +
    `  Employment: ${EMPLOYMENT_LABELS[d.employmentType] || d.employmentType}\n` +
    `  Employer: ${d.employerName || 'Not provided'}\n` +
    `  Months employed: ${d.monthsEmployed}\n` +
    `  Pay day: ${d.salaryPaymentDate}\n` +
    `  Net monthly income: ${fmtR(d.netMonthlyIncome)}\n` +
    `  Commission/overtime (avg): ${fmtR(d.averageCommission3mo)}\n` +
    `  Monthly expenses: ${fmtR(d.monthlyExpenses)}\n` +
    `  Other accounts:\n${debtsLine}\n\n` +
    `LOAN\n` +
    `  Amount requested: ${fmtR(d.requestedAmount)}\n` +
    `  Purpose: ${d.loanPurpose}\n\n` +
    `BANKING\n` +
    `  Account holder: ${d.bankAccountHolder}\n` +
    `  Bank: ${d.bankName}\n` +
    `  Account number: ${d.accountNumber}\n` +
    `  Branch code: ${d.branchCode || 'Not provided'}`;

  const declarations =
    "By submitting, you also confirm:\n\n" +
    "✓ You consent to Khula processing your personal information under POPIA\n" +
    "✓ You consent to a credit bureau check being run on your profile\n" +
    "✓ All information you've provided is true, accurate, and complete\n" +
    "✓ You haven't withheld anything that could affect this decision\n" +
    "✓ You authorise Khula to verify the information you've provided\n" +
    "✓ You understand this does not guarantee approval";

  return [
    summary,
    {
      interactive: 'buttons',
      body: declarations,
      options: [{ id: 'agree', title: 'Confirm & submit' }, { id: 'stop', title: 'Start over' }],
    },
  ];
}

async function checkExistingOrOfferFresh(session) {
  const existing = await db.find('applications', (a) => a.phoneNumber?.replace(/\D/g, '').endsWith(session.phone.replace(/\D/g, '').slice(-9)));
  if (existing && existing.status === 'awaiting_signature') {
    session.step = 'awaiting_sign_name';
    session.data.signingReference = existing.reference;
    await saveSession(session);
    return statusMessageFor(existing);
  }
  if (existing) {
    session.step = 'welcome';
    session.data = {};
    await saveSession(session);
    return statusMessageFor(existing);
  }

  session.step = 'welcome';
  session.data = {};
  await saveSession(session);
  return "Let's start a new application. What's your full name?";
}

// Builds a plain-language status update for an existing application —
// used both here and could be reused anywhere else a "what's going on
// with my loan" check happens.
function statusMessageFor(app) {
  const firstName = app.fullName.split(' ')[0];
  switch (app.status) {
    case 'pending_kyc': {
      const uploaded = (app.kyc?.documents || []).map((d) => d.type);
      const required = ['id_document', 'proof_of_address', 'proof_of_income', 'proof_of_bank_account'];
      const missing = required.filter((t) => !uploaded.includes(t));
      const base = getPublicAppUrl();
      if (missing.length > 0) {
        return {
          interactive: 'cta',
          body: `Hi ${firstName}, your application ${app.reference} is still waiting on documents: ${missing.join(', ').replace(/_/g, ' ')}.`,
          buttonLabel: 'Upload documents',
          url: `${base}/upload.html?ref=${app.reference}`,
        };
      }
      return `Hi ${firstName}, all your documents are in for ${app.reference} — our team is reviewing them, usually within 1 business day.`;
    }
    case 'awaiting_signature':
      return `Hi ${firstName}, you're cleared to sign! Reference ${app.reference}. Reply SIGN to complete it, or use the link we sent you earlier.`;
    case 'active':
      return `Hi ${firstName}, your loan (${app.reference}) is active. Message us here anytime if you have questions about your repayments.`;
    case 'completed':
      return `Hi ${firstName}, your loan (${app.reference}) is fully paid off. 🎉 Let us know if you'd like to apply again.`;
    case 'declined':
      return `Hi ${firstName}, your application (${app.reference}) didn't move forward. Reply START if you'd like to try again with different details.`;
    case 'manual_review':
      return `Hi ${firstName}, your application (${app.reference}) is still with our team for review — we'll be in touch within 1 business day.`;
    default:
      return `Hi ${firstName}, your application (${app.reference}) status is: ${app.status.replace(/_/g, ' ')}.`;
  }
}

async function finalizeApplication(session) {
  const d = session.data;

  const result = await createApplication(
    {
      fullName: d.fullName,
      idNumber: d.idNumber,
      phoneNumber: session.phone,
      maritalStatus: d.maritalStatus,
      residentialStatus: d.residentialStatus,
      underDebtReview: d.underDebtReview,
      popiaConsent: d.popiaConsent,
      creditBureauConsent: d.creditBureauConsent,
      declarationsAccepted: d.declarationsAccepted,
      employmentType: d.employmentType,
      employerName: d.employerName,
      employerPhone: d.employerPhone,
      monthsEmployed: d.monthsEmployed,
      salaryPaymentDate: d.salaryPaymentDate,
      netMonthlyIncome: d.netMonthlyIncome,
      averageCommission3mo: d.averageCommission3mo,
      averageOvertime3mo: d.averageOvertime3mo,
      monthlyExpenses: d.monthlyExpenses,
      existingDebts: d.existingDebts,
      requestedAmount: d.requestedAmount,
      termMonths: d.termMonths,
      loanPurpose: d.loanPurpose,
      bankAccountHolder: d.bankAccountHolder,
      bankName: d.bankName,
      accountNumber: d.accountNumber,
      branchCode: d.branchCode,
    },
    { channel: 'whatsapp', baseUrl: getPublicAppUrl() }
  );

  if (!result.ok) {
    return `Sorry, ${result.error} Message START to try again.`;
  }

  const { decision, reference, message } = result.response;

  if (decision === 'approved') {
    const base = getPublicAppUrl();
    // Deliberately neutral — no quote, no "you're approved" — see
    // server/lib/applicationEngine.js's messageForDecision for why: KYC,
    // employment/address verification, and the credit bureau check still
    // have to clear before anything is actually promised. The quote and
    // PDF only get sent once admin verifies KYC (server/routes/admin.js
    // kyc-decision's 'verify' branch calls sendApprovalQuoteReveal).
    return {
      interactive: 'cta',
      body: `Thanks ${d.fullName.split(' ')[0]}! To continue, we need 4 PDF documents: ID, proof of address, 3 months' bank statements (or latest payslip), and proof of your bank account. Our team reviews within 1 business day — message us here anytime to check your status.`,
      buttonLabel: 'Upload documents',
      url: `${base}/upload.html?ref=${reference}`,
    };
  }

  return message + '\n\nMessage us here anytime to check your status.';
}

module.exports = router;
