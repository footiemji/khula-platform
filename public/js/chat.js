(() => {
  const chatBody = document.getElementById('chatBody');
  const input = document.getElementById('chatInput');
  const sendBtn = document.getElementById('sendBtn');
  const quickReplies = document.getElementById('quickReplies');

  const state = { step: 'welcome', data: {} };
  let cachedConfig = null;
  let cachedBanks = null;

  const TOTAL_SECTIONS = 6;
  const SECTION_TITLES = {
    1: 'Personal details',
    2: 'About you',
    3: 'Employment & income',
    4: 'Loan details',
    5: 'Banking details for payout',
    6: 'Review & declarations',
  };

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

  // Mirrors server/lib/hardGates.js's isValidSAIdChecksum exactly — this
  // copy only ever saves someone a round-trip for an obviously-mistyped ID
  // number; the server re-checks it authoritatively at submission, so a
  // mismatch here (or this function being out of date) can never let a bad
  // ID number through, only fail to catch it a message earlier.
  function isValidSAIdChecksum(idNumber) {
    const digits = String(idNumber || '').replace(/\s/g, '');
    if (!/^\d{13}$/.test(digits)) return false;
    const nums = digits.split('').map(Number);
    const oddSum = nums[0] + nums[2] + nums[4] + nums[6] + nums[8] + nums[10];
    const evenConcat = String(nums[1]) + nums[3] + nums[5] + nums[7] + nums[9] + nums[11];
    const doubledDigitSum = String(Number(evenConcat) * 2).split('').reduce((sum, d) => sum + Number(d), 0);
    const checkDigit = (10 - ((oddSum + doubledDigitSum) % 10)) % 10;
    return checkDigit === nums[12];
  }

  async function getConfig() {
    if (cachedConfig) return cachedConfig;
    try {
      const res = await fetch('/api/config');
      cachedConfig = await res.json();
    } catch {
      cachedConfig = { whatsappBusinessNumber: null };
    }
    return cachedConfig;
  }

  async function getBanks() {
    if (cachedBanks) return cachedBanks;
    try {
      const res = await fetch('/api/banks');
      cachedBanks = await res.json();
    } catch {
      cachedBanks = [];
    }
    return cachedBanks;
  }

  async function botSayBankDropdown() {
    const banks = await getBanks();
    if (!banks.length) {
      await botSay('Which bank is the account with?');
      return;
    }
    await botSay('Which bank is the account with?', banks.map((b) => ({ label: b.name, value: b.name })));
  }

  function addBubble(text, who = 'bot') {
    const el = document.createElement('div');
    el.className = `bubble ${who}`;
    el.textContent = text;
    chatBody.appendChild(el);
    chatBody.scrollTop = chatBody.scrollHeight;
  }

  function addPdfLink(href, label) {
    const wrap = document.createElement('div');
    wrap.className = 'bubble system';
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = `📄 ${label}`;
    a.style.color = 'inherit';
    a.style.textDecoration = 'underline';
    wrap.appendChild(a);
    chatBody.appendChild(wrap);
    chatBody.scrollTop = chatBody.scrollHeight;
  }

  function addLinkButton(href, label) {
    const wrap = document.createElement('div');
    wrap.className = 'bubble system';
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = label;
    a.style.color = 'var(--forest)';
    a.style.fontWeight = '600';
    a.style.textDecoration = 'underline';
    wrap.appendChild(a);
    chatBody.appendChild(wrap);
    chatBody.scrollTop = chatBody.scrollHeight;
  }

  async function checkStatus() {
    addSystem('Checking your status…');
    try {
      const res = await fetch(`/api/applications/${state.reference}`);
      const app = await res.json();
      if (!res.ok) { await botSay(`⚠️ ${app.error || 'Could not find that application.'}`); return; }

      if (app.status === 'pending_kyc') {
        const missing = app.kyc?.missingDocuments || [];
        if (missing.length > 0) {
          await botSay(`Still waiting on: ${missing.join(', ').replace(/_/g, ' ')}.`, [{ label: 'Check status', value: 'status' }]);
        } else {
          await botSay("All your documents are in and our team is reviewing them — usually within 1 business day. Check back soon!", [{ label: 'Check status', value: 'status' }]);
        }
      } else if (app.status === 'awaiting_signature') {
        state.step = 'awaiting_signature';
        await botSay("You're cleared! Reply 'sign' whenever you're ready.", [{ label: 'Sign now', value: 'sign' }]);
      } else if (app.status === 'active') {
        await botSay("This loan is already signed and active. Nothing more to do here!");
        state.step = 'done';
      } else if (app.status === 'declined') {
        await botSay("This application didn't move forward. If you think that's a mistake, please reach out to Khula directly.");
        state.step = 'done';
      } else {
        await botSay(`Current status: ${app.status.replace(/_/g, ' ')}.`);
      }
    } catch {
      await botSay('⚠️ Could not reach the Khula server.');
    }
  }

  function addSystem(text) {
    const el = document.createElement('div');
    el.className = 'bubble system';
    el.textContent = text;
    chatBody.appendChild(el);
    chatBody.scrollTop = chatBody.scrollHeight;
  }

  // A short, muted divider announcing the start of each section — the
  // single biggest thing missing compared to a real bank's loan
  // application: knowing roughly how much is left and what it's for,
  // rather than an undifferentiated string of ~25 questions in a row.
  async function announceSection(num, extra) {
    await botDelay(250);
    addSystem(`SECTION ${num} OF ${TOTAL_SECTIONS} — ${SECTION_TITLES[num].toUpperCase()}${extra ? ` · ${extra}` : ''}`);
  }

  function setQuickReplies(options) {
    quickReplies.innerHTML = '';
    options.forEach((opt) => {
      const btn = document.createElement('button');
      btn.className = 'quick-reply';
      btn.textContent = opt.label;
      btn.onclick = () => handleInput(opt.value);
      quickReplies.appendChild(btn);
    });
  }

  function clearQuickReplies() { quickReplies.innerHTML = ''; }

  async function botDelay(ms = 500) {
    return new Promise((res) => setTimeout(res, ms));
  }

  async function botSay(text, options) {
    await botDelay();
    addBubble(text, 'bot');
    if (options) setQuickReplies(options); else clearQuickReplies();
  }

  function firstName(full) { return (full || '').trim().split(' ')[0] || 'there'; }

  const STORAGE_KEY = 'khula_in_progress_application';

  function saveProgress() {
    if (!state.reference) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ reference: state.reference, savedAt: Date.now() }));
    } catch {
      // localStorage can throw in private browsing on some browsers — not
      // fatal, it just means this session won't be resumable later.
    }
  }

  function clearProgress() {
    try { localStorage.removeItem(STORAGE_KEY); } catch {}
  }

  function loadSavedReference() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      // Don't resume something abandoned weeks ago — a stale saved
      // reference pointing at a long-dead application isn't useful, and
      // silently reappearing is more confusing than just starting fresh.
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      if (Date.now() - (parsed.savedAt || 0) > THIRTY_DAYS_MS) return null;
      return parsed.reference || null;
    } catch {
      return null;
    }
  }

  function showChatUI() {
    document.getElementById('channelChoice').style.display = 'none';
    document.getElementById('chatBody').style.display = 'block';
    document.getElementById('chatInputRow').style.display = 'flex';
    document.getElementById('restartBtn').style.display = 'inline-block';
  }

  // Decides upfront whether there's anything to resume, or whether to show
  // the explicit "website or WhatsApp" choice. A saved in-progress
  // application skips the choice screen entirely — that's clearly someone
  // continuing, not picking a channel fresh.
  async function init() {
    const savedReference = loadSavedReference();
    if (savedReference) {
      // Resuming an existing application still works even if new intake
      // is paused — someone already partway through shouldn't get stuck
      // just because the front door is temporarily closed to new arrivals.
      showChatUI();
      const resumed = await tryResume(savedReference);
      if (!resumed) await start();
      return;
    }

    const config = await getConfig();
    if (config.applicationsPaused) {
      showChatUI();
      await botSay("We're not accepting new applications right now — check back soon. Message us here if you'd like to be notified when we reopen.");
      return;
    }

    document.getElementById('channelChoice').style.display = 'block';
  }

  async function start() {
    await botSay(
      "Welcome to Khula Financial Services 🌱 Grow. Thrive. Rise.\n\n" +
      "I'll take you through your application in 6 short sections — personal details, your situation, employment, the loan itself, your banking details, and a final review before you submit. It usually takes about 5 minutes.\n\n" +
      "Let's start with your full name, as it appears on your ID."
    );
    await announceSection(1);
    state.step = 'ask_name';
  }

  // Fetches the REAL current status from the server rather than trusting
  // anything cached locally — the application may well have moved on since
  // this browser last saw it (KYC reviewed, or even signed via WhatsApp,
  // as a customer can freely switch channels). Returns true if it
  // successfully resumed into a live conversation state, false if it
  // should fall through to starting a fresh application instead.
  async function tryResume(reference) {
    try {
      const res = await fetch(`/api/applications/${reference}`);
      if (!res.ok) { clearProgress(); return false; }
      const app = await res.json();

      state.reference = reference;
      state.data.fullName = app.fullName;

      await botSay(`Welcome back! Picking up your application ${reference}…`);

      switch (app.status) {
        case 'pending_kyc': {
          const missing = app.kyc?.missingDocuments || [];
          state.step = 'pending_kyc';
          if (missing.length > 0) {
            addLinkButton(`/upload.html?ref=${reference}`, '📄 Upload your documents');
            await botSay(`Still needed: ${missing.join(', ').replace(/_/g, ' ')}.`, [{ label: 'Check status', value: 'status' }]);
          } else {
            await botSay("All your documents are in — our team is reviewing them, usually within 1 business day.", [{ label: 'Check status', value: 'status' }]);
          }
          return true;
        }
        case 'awaiting_signature':
          state.step = 'awaiting_signature';
          await botSay("You're cleared to sign! Reply 'sign' whenever you're ready.", [{ label: 'Sign now', value: 'sign' }]);
          return true;
        case 'active':
          state.step = 'done';
          await botSay("This loan is already signed and active. Nothing more to do here!");
          return true;
        case 'completed':
          state.step = 'done';
          await botSay("This loan is fully paid off. 🎉 Thanks for being a Khula customer.");
          return true;
        case 'declined':
          clearProgress();
          state.step = 'done';
          await botSay("This application didn't move forward. If you'd like to try again, click \"Start over\" above.");
          return true;
        case 'manual_review':
          state.step = 'done';
          await botSay("Your application is still with our team for review — we'll be in touch within 1 business day.");
          return true;
        default:
          clearProgress();
          return false;
      }
    } catch {
      clearProgress();
      return false;
    }
  }

  async function handleInput(raw) {
    const text = (raw ?? input.value).trim();
    if (!text) return;
    addBubble(text, 'user');
    input.value = '';
    clearQuickReplies();
    await advance(text);
  }

  async function advance(text) {
    switch (state.step) {
      case 'ask_name':
        state.data.fullName = text;
        state.step = 'ask_id';
        await botSay(`Thanks ${firstName(text)}. What's your 13-digit South African ID number? This stays private and is only used to verify your identity.`);
        break;

      case 'ask_id': {
        const idCandidate = text.replace(/\s/g, '');
        if (!/^\d{13}$/.test(idCandidate)) {
          await botSay("That doesn't look like a valid 13-digit ID number. Please check and try again.");
          return;
        }
        if (!isValidSAIdChecksum(idCandidate)) {
          await botSay("That ID number doesn't look valid — please double-check the digits and try again.");
          return;
        }
        state.data.idNumber = idCandidate;
        state.step = 'ask_phone';
        await botSay('And the WhatsApp/cell number we should use to send your decision and agreement?');
        break;
      }

      case 'ask_phone': {
        state.data.phoneNumber = text;

        // Check for a duplicate/pending application HERE — right after
        // the two pieces of information needed to check (ID, phone) are
        // captured — rather than only at the very end after 15 more
        // questions. Nobody should fill out a whole application only to
        // be rejected for something checkable on message two.
        try {
          const res = await fetch(`/api/applications/check-existing?idNumber=${encodeURIComponent(state.data.idNumber)}&phoneNumber=${encodeURIComponent(text)}`);
          const check = await res.json();
          if (check.blocked) {
            await botSay(`⚠️ ${check.message}`);
            state.step = 'done';
            return;
          }
        } catch {
          // If the check itself fails (network blip), don't block a
          // genuine applicant over it — the same check runs again as a
          // hard gate at final submission regardless.
        }

        state.step = 'whatsapp_first';
        await promptWhatsAppFirst();
        break;
      }

      case 'whatsapp_first':
        // This is a recommendation, not a hard gate — any reply continues.
        // Forcing it would block anyone testing, or anyone who already
        // knows the drill. The buttons exist so most people can just tap
        // instead of typing anything at all.
        state.step = 'requesting_otp';
        await requestOtp();
        break;

      case 'awaiting_otp': {
        if (/^resend$/i.test(text)) {
          state.otpResendCount = (state.otpResendCount || 0) + 1;
          state.step = 'requesting_otp';
          await requestOtp();
          break;
        }
        if (/^change ?number$/i.test(text)) {
          state.step = 'ask_phone';
          state.otpResendCount = 0;
          await botSay('No problem — what\'s the correct WhatsApp/cell number?');
          break;
        }
        addSystem('Checking code…');
        try {
          const res = await fetch('/api/otp/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phoneNumber: state.data.phoneNumber, code: text }),
          });
          const data = await res.json();
          if (!res.ok) {
            const options = [{ label: 'Resend code', value: 'resend' }, { label: 'Change number', value: 'change number' }];
            await botSay(`⚠️ ${data.error}`, options);
            return;
          }
          state.phoneVerificationToken = data.verificationToken;
          state.step = 'ask_consent';
          await botSay("Number verified ✓\n\nBefore we go any further: do you consent to Khula processing your personal information under POPIA, to assess this application?", [
            { label: 'Yes, I consent', value: 'yes' },
            { label: 'No', value: 'no' },
          ]);
        } catch {
          await botSay('⚠️ Could not reach the Khula server. Check your connection and try again — your progress is still here.', [{ label: 'Resend code', value: 'resend' }, { label: 'Change number', value: 'change number' }]);
        }
        break;
      }

      case 'ask_consent':
        if (!/^y(es)?$/i.test(text)) {
          await botSay("We need your consent to process your information before we can continue — we can't legally assess an application without it. Reply 'yes' whenever you're ready.", [{ label: 'Yes, I consent', value: 'yes' }]);
          return;
        }
        state.data.popiaConsent = true;
        state.step = 'ask_marital_status';
        await announceSection(2);
        await botSay('What is your marital status?', [
          { label: 'Single', value: 'single' },
          { label: 'Married in community of property', value: 'married_in_community' },
          { label: 'Married out of community of property', value: 'married_out_of_community' },
          { label: 'Divorced / widowed', value: 'divorced_widowed' },
        ]);
        break;

      case 'ask_marital_status':
        state.data.maritalStatus = text;
        state.step = 'ask_residential_status';
        await botSay('And your living situation?', [
          { label: 'Own home (bond)', value: 'own_bonded' },
          { label: 'Own home (paid off)', value: 'own_paid_off' },
          { label: 'Renting', value: 'renting' },
          { label: 'Living with family', value: 'living_with_family' },
        ]);
        break;

      case 'ask_residential_status':
        state.data.residentialStatus = text;
        state.step = 'ask_debt_review';
        await botSay('One important question: are you currently under debt review?', [
          { label: 'No', value: 'no' },
          { label: 'Yes', value: 'yes' },
        ]);
        break;

      case 'ask_debt_review':
        state.data.underDebtReview = /^y(es)?$/i.test(text);
        if (state.data.underDebtReview) {
          await botSay("We're not able to proceed with an application while you're under debt review — this is a legal requirement, not a Khula policy choice. Once your debt review has ended, we'd be glad to help.");
          state.step = 'done';
          return;
        }
        state.step = 'ask_employment';
        await announceSection(3);
        await botSay('What best describes your employment?', [
          { label: 'Permanent employee', value: 'formal_permanent' },
          { label: 'Contract employee', value: 'formal_contract' },
          { label: 'Self-employed', value: 'self_employed' },
          { label: 'Informal / piece work', value: 'informal' },
          { label: 'Unemployed', value: 'unemployed' },
        ]);
        break;

      case 'ask_employment':
        state.data.employmentType = text;
        state.step = 'ask_employer_name';
        await botSay("What's your employer or business name? (Reply 'skip' if you're self-employed or do informal work with no fixed employer.)");
        break;

      case 'ask_employer_name':
        if (/^skip$/i.test(text.trim())) {
          state.data.employerName = null;
          state.data.employerPhone = null;
          state.step = 'ask_months_employed';
          await botSay('How many months have you been in your current job or business?');
        } else {
          state.data.employerName = text.trim();
          state.step = 'ask_employer_phone';
          await botSay("And their phone number? (Reply 'skip' if you don't have one.)");
        }
        break;

      case 'ask_employer_phone':
        state.data.employerPhone = /^skip$/i.test(text.trim()) ? null : text.trim();
        state.step = 'ask_months_employed';
        await botSay('How many months have you been in your current job or business?');
        break;

      case 'ask_months_employed': {
        const monthsMatch = text.match(/\d+/);
        if (!monthsMatch) { await botSay("Please reply with just the number of months, e.g. 18"); return; }
        state.data.monthsEmployed = parseInt(monthsMatch[0], 10);
        state.step = 'ask_salary_date';
        await botSay("What day of the month do you usually get paid? (e.g. 25, or reply 'last' if it's the last working day of the month)");
        break;
      }

      case 'ask_salary_date':
        state.data.salaryPaymentDate = text.trim();
        state.step = 'ask_income';
        await botSay("What's your average NET monthly income, after tax, in Rand? For example: 8500");
        break;

      case 'ask_income': {
        const income = Number(text.replace(/[^\d.]/g, ''));
        if (!income) { await botSay('Please reply with just the number, e.g. 8500'); return; }
        state.data.netMonthlyIncome = income;
        state.step = 'ask_commission';
        await botSay("Do you earn any regular commission or overtime? If so, reply with the average monthly Rand amount over the last 3 months — otherwise reply 0.");
        break;
      }

      case 'ask_commission': {
        const amount = Number(text.replace(/[^\d.]/g, ''));
        if (isNaN(amount)) { await botSay("Please reply with a number, or 0 if none."); return; }
        state.data.averageCommission3mo = amount;
        state.data.averageOvertime3mo = 0;
        state.step = 'ask_expenses';
        await botSay('What are your average monthly living expenses — rent, food, transport and similar? (Not including other loan repayments, which we\'ll ask about next.)');
        break;
      }

      case 'ask_expenses': {
        const expenses = Number(text.replace(/[^\d.]/g, ''));
        if (isNaN(expenses)) { await botSay('Please reply with just the number, e.g. 4200'); return; }
        state.data.monthlyExpenses = expenses;
        state.data.existingDebts = [];
        state.step = 'ask_debt_has_any';
        await botSay('Do you currently have any other loans or accounts you pay monthly — a personal loan, store card, vehicle finance, and so on?', [
          { label: 'No, none', value: 'none' },
          { label: 'Yes, add one', value: 'yes' },
        ]);
        break;
      }

      case 'ask_debt_has_any':
        if (/^none$/i.test(text.trim()) || /^no$/i.test(text.trim())) {
          await proceedToLoanDetails();
          return;
        }
        state._debtDraft = {};
        state.step = 'ask_debt_provider';
        await botSay('Who is it with? (e.g. Capfin, a store card, a family loan)');
        break;

      case 'ask_debt_provider':
        state._debtDraft.provider = text.trim();
        state.step = 'ask_debt_type';
        await botSay('What kind of debt is this?', [
          { label: 'Personal loan', value: 'Personal loan' },
          { label: 'Store or credit card', value: 'Store/credit card' },
          { label: 'Vehicle finance', value: 'Vehicle finance' },
          { label: 'Other', value: 'Other' },
        ]);
        break;

      case 'ask_debt_type':
        state._debtDraft.type = text.trim();
        state.step = 'ask_debt_balance';
        await botSay('Roughly how much do you still owe on it, in Rand?');
        break;

      case 'ask_debt_balance': {
        const balance = Number(text.replace(/[^\d.]/g, ''));
        if (isNaN(balance)) { await botSay('Please reply with just the number, e.g. 5000'); return; }
        state._debtDraft.balance = balance;
        state.step = 'ask_debt_instalment';
        await botSay("And what's the monthly instalment on it?");
        break;
      }

      case 'ask_debt_instalment': {
        const instalment = Number(text.replace(/[^\d.]/g, ''));
        if (isNaN(instalment)) { await botSay('Please reply with just the number, e.g. 800'); return; }
        state._debtDraft.instalment = instalment;
        state.data.existingDebts.push(state._debtDraft);
        state._debtDraft = null;
        state.step = 'ask_debt_another';
        await botSay(`Got it — added. Any other accounts to add? (${state.data.existingDebts.length} added so far)`, [
          { label: 'Yes, add another', value: 'yes' },
          { label: "No, that's all", value: 'no' },
        ]);
        break;
      }

      case 'ask_debt_another':
        if (/^y(es)?$/i.test(text)) {
          state._debtDraft = {};
          state.step = 'ask_debt_provider';
          await botSay('Who is it with?');
        } else {
          await proceedToLoanDetails();
        }
        break;

      case 'ask_amount': {
        const amount = Number(text.replace(/[^\d.]/g, ''));
        if (!amount) { await botSay('Please reply with just the number, e.g. 800'); return; }
        const config = await getConfig();
        if (amount < config.minLoanAmount || amount > config.maxLoanAmount) {
          await botSay(`We can currently offer between ${fmtR(config.minLoanAmount)} and ${fmtR(config.maxLoanAmount)}. Please choose an amount in that range.`);
          return;
        }
        // Salary advance — always due at month-end, no term to choose.
        state.data.requestedAmount = amount;
        state.data.termMonths = 1;
        state.step = 'ask_purpose';
        await botSay("What's the advance for? (e.g. emergency, school fees, medical, groceries)");
        break;
      }

      case 'ask_purpose':
        state.data.loanPurpose = text;
        state.step = 'ask_bank_holder';
        await announceSection(5);
        await botSay("This account must be in your own name, so we can pay your loan directly to you. What's the account holder's full name?");
        break;

      case 'ask_bank_holder':
        state.data.bankAccountHolder = text;
        state.step = 'ask_bank_name';
        await botSayBankDropdown();
        break;

      case 'ask_bank_name': {
        const banks = await getBanks();
        const matched = banks.find((b) => b.name === text);
        state.data.bankName = matched ? matched.name : text;
        if (matched && matched.branchCode) {
          state.data.branchCode = matched.branchCode;
          state.step = 'ask_account_number';
          await botSay(`${matched.name} — branch code ${matched.branchCode} filled in automatically. What's the account number?`);
        } else {
          state.step = 'ask_account_number';
          await botSay('What\'s the account number?');
        }
        break;
      }

      case 'ask_account_number': {
        const acc = text.replace(/\s/g, '');
        if (!/^\d{6,17}$/.test(acc)) { await botSay("That doesn't look like a valid account number. Please check and try again."); return; }
        state.data.accountNumber = acc;
        if (state.data.branchCode) {
          // Already auto-filled — skip straight to the review screen.
          await showReview();
        } else {
          state.step = 'ask_branch_code';
          await botSay('What\'s the branch code? (Reply \'skip\' if you don\'t have it handy.)');
        }
        break;
      }

      case 'ask_branch_code':
        state.data.branchCode = /^skip$/i.test(text.trim()) ? null : text.replace(/\s/g, '');
        await showReview();
        break;

      case 'ask_review':
        if (/^(confirm|submit|yes)$/i.test(text.trim())) {
          state.data.creditBureauConsent = true;
          state.data.declarationsAccepted = true;
          state.step = 'submitting';
          await submitApplication();
        } else if (/^(restart|start over)$/i.test(text.trim())) {
          clearProgress();
          location.reload();
        } else {
          await botSay("Please confirm the details above are correct, or start over if something needs to change.", [
            { label: 'Confirm & submit', value: 'confirm' },
            { label: 'Start over', value: 'restart' },
          ]);
        }
        break;

      case 'awaiting_signature':
        if (/^sign$/i.test(text)) {
          await signApplication();
        } else {
          await botSay("Reply 'sign' to sign your agreement and get your funds moving.", [{ label: 'Sign now', value: 'sign' }]);
        }
        break;

      case 'pending_kyc':
        if (/^status$/i.test(text)) {
          await checkStatus();
        } else {
          await botSay("Upload your documents using the link above, then reply 'status' to check where things stand.", [{ label: 'Check status', value: 'status' }]);
        }
        break;

      default:
        await botSay("This application has been completed. Refresh this page to start a new one.");
    }
  }

  async function proceedToLoanDetails() {
    state.step = 'ask_amount';
    const config = await getConfig();
    await announceSection(4);
    await botSay(`How much would you like to borrow? (Between ${fmtR(config.minLoanAmount)} and ${fmtR(config.maxLoanAmount)})`);
  }

  // The review screen: everything the applicant has entered, in one place,
  // with the consent declarations attached right at the end — exactly
  // where they belong in a normal bank application (next to the final
  // "submit", not buried in the middle of an unrelated section). This is
  // the one chance to catch a typo'd ID number or the wrong bank account
  // before it's actually submitted.
  async function showReview() {
    state.step = 'ask_review';
    await announceSection(6);
    const d = state.data;
    const debtsLine = (d.existingDebts && d.existingDebts.length)
      ? d.existingDebts.map((x) => `  • ${x.provider} (${x.type}) — owes ${fmtR(x.balance)}, ${fmtR(x.instalment)}/month`).join('\n')
      : '  • None';

    const summary =
      `Please check everything below before you submit:\n\n` +
      `PERSONAL\n` +
      `  Name: ${d.fullName}\n` +
      `  ID number: ${d.idNumber}\n` +
      `  Phone: ${d.phoneNumber}\n` +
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

    await botSay(summary);

    await botSay(
      "By submitting, you also confirm:\n\n" +
      "✓ You consent to a credit bureau check being run on your profile\n" +
      "✓ All information you've provided is true, accurate, and complete\n" +
      "✓ You haven't withheld anything that could affect this decision\n" +
      "✓ You authorise Khula to verify the information you've provided\n" +
      "✓ You understand this does not guarantee approval",
      [
        { label: 'Confirm & submit', value: 'confirm' },
        { label: 'Start over', value: 'restart' },
      ]
    );
  }

  async function promptWhatsAppFirst() {
    const config = await getConfig();

    // Once the Authentication template is configured, OTPs deliver
    // reliably regardless of any existing WhatsApp conversation — the
    // whole reason this detour exists (opening a 24-hour service window)
    // no longer applies. Skipping it here is what actually fixes "should
    // I stay on WhatsApp or go back", for the web channel at least: there's
    // nothing to go do on WhatsApp anymore.
    if (config.otpTemplateConfigured) {
      state.step = 'requesting_otp';
      await requestOtp();
      return;
    }

    const number = config.whatsappBusinessNumber;

    if (!number) {
      // Not configured yet — skip straight through rather than showing a
      // broken/dead-end step.
      state.step = 'requesting_otp';
      await requestOtp();
      return;
    }

    const waLink = `https://wa.me/${number}?text=${encodeURIComponent('Hi')}`;
    await botSay(
      "One quick thing before your code — WhatsApp needs you to message us first so we're allowed to send anything to your number. Takes 5 seconds:"
    );
    addWhatsAppButton(waLink, '💬 Open WhatsApp & say Hi');
    await botSay("Once you've sent it, tap below.", [
      { label: "I've sent it — continue", value: 'continue' },
      { label: 'Skip — I\'ve messaged Khula before', value: 'skip' },
    ]);
  }

  function addWhatsAppButton(href, label) {
    const wrap = document.createElement('div');
    wrap.className = 'bubble system';
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = label;
    a.style.display = 'inline-block';
    a.style.background = 'var(--forest)';
    a.style.color = 'var(--white)';
    a.style.padding = '9px 16px';
    a.style.borderRadius = '999px';
    a.style.fontWeight = '600';
    a.style.fontSize = '13px';
    a.style.textDecoration = 'none';
    wrap.appendChild(a);
    chatBody.appendChild(wrap);
    chatBody.scrollTop = chatBody.scrollHeight;
  }

  async function requestOtp() {
    addSystem('Sending a verification code to your WhatsApp…');
    try {
      const res = await fetch('/api/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: state.data.phoneNumber }),
      });
      const data = await res.json();
      if (!res.ok) {
        await botSay(`⚠️ ${data.error}`);
        state.step = 'ask_phone';
        return;
      }
      state.step = 'awaiting_otp';
      const resendCount = state.otpResendCount || 0;
      const hint = resendCount >= 2
        ? `Still not arrived at ${state.data.phoneNumber}? Double-check that's exactly right — a lot of stuck codes come down to one wrong digit.`
        : `We've sent a 6-digit code to ${state.data.phoneNumber} on WhatsApp. What is it?`;
      await botSay(hint, [{ label: 'Resend code', value: 'resend' }, { label: 'Change number', value: 'change number' }]);
    } catch {
      await botSay('⚠️ Could not reach the Khula server.');
    }
  }

  async function submitApplication() {
    addSystem('Checking affordability…');
    try {
      const res = await fetch('/api/applications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...state.data, channel: 'web', phoneVerificationToken: state.phoneVerificationToken }),
      });
      const data = await res.json();
      if (!res.ok) {
        await botSay(`⚠️ ${data.error || 'Something went wrong. Please try again, or start over if the problem continues.'}`);
        state.step = 'done';
        return;
      }
      state.reference = data.reference;
      saveProgress();
      await botSay(data.message);
      if (data.decision === 'approved') {
        state.step = 'pending_kyc';
        addPdfLink(`/api/applications/${data.reference}/pre-agreement.pdf`, 'View pre-agreement statement (PDF)');
        addLinkButton(`/upload.html?ref=${data.reference}`, '📄 Upload your documents');
        await botSay("Once you've uploaded your documents, our team reviews them — usually within 1 business day. Come back here any time and reply 'status' to check.", [{ label: 'Check status', value: 'status' }]);
      } else {
        state.step = 'done';
      }
    } catch (err) {
      await botSay('⚠️ Could not reach the Khula server. Please make sure you have a connection and try again.');
      state.step = 'done';
    }
  }

  async function signApplication() {
    addSystem('Recording your signature…');
    try {
      const res = await fetch(`/api/applications/${state.reference}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ typedFullName: state.data.fullName }),
      });
      const data = await res.json();
      if (!res.ok) { await botSay(`⚠️ ${data.error}`); return; }
      await botSay(data.message);
      state.step = 'done';
    } catch {
      await botSay('⚠️ Could not reach the Khula server.');
    }
  }

  sendBtn.addEventListener('click', () => handleInput());
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleInput(); });

  document.getElementById('checkStatusHeaderBtn').addEventListener('click', async () => {
    const ref = prompt('Enter your application reference (e.g. KHULA-ABC123XYZ):');
    if (!ref) return;
    const trimmed = ref.trim().toUpperCase();
    showChatUI();
    addSystem(`Looking up ${trimmed}…`);
    try {
      const res = await fetch(`/api/applications/${trimmed}`);
      const app = await res.json();
      if (!res.ok) { await botSay(`⚠️ ${app.error || 'Could not find that application.'}`); return; }
      state.reference = app.reference;
      state.data.fullName = app.fullName;
      saveProgress();
      const resumed = await tryResume(app.reference);
      if (!resumed) await botSay(`Current status: ${app.status.replace(/_/g, ' ')}.`);
    } catch {
      await botSay('⚠️ Could not reach the Khula server.');
    }
  });

  document.getElementById('restartBtn').addEventListener('click', () => {
    if (state.step !== 'welcome' && state.step !== 'ask_name' && !confirm('Start a new application? This clears everything you\'ve entered so far.')) {
      return;
    }
    clearProgress();
    location.reload();
  });

  document.getElementById('chooseWebBtn').addEventListener('click', async () => {
    showChatUI();
    await start();
  });

  document.getElementById('chooseWhatsAppBtn').addEventListener('click', async () => {
    const config = await getConfig();
    document.getElementById('chooseWebBtn').style.display = 'none';
    document.getElementById('chooseWhatsAppBtn').style.display = 'none';
    if (config.whatsappBusinessNumber) {
      document.getElementById('waTapLink').href = `https://wa.me/${config.whatsappBusinessNumber}?text=${encodeURIComponent('LOAN')}`;
      document.getElementById('whatsappChoicePanel').style.display = 'block';
    } else {
      document.getElementById('whatsappNotConfigured').style.display = 'block';
    }
  });

  document.getElementById('backToChoiceBtn').addEventListener('click', () => {
    document.getElementById('whatsappChoicePanel').style.display = 'none';
    document.getElementById('whatsappNotConfigured').style.display = 'none';
    document.getElementById('chooseWebBtn').style.display = 'flex';
    document.getElementById('chooseWhatsAppBtn').style.display = 'flex';
  });

  init();
})();
